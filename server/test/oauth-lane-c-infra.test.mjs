// RPL-448 Lane C 테스트 인프라(I-1, I-2)와 드리프트 검사. 가짜 DynamoDB·가짜 Core 레코드만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { HANDOFF_FIELDS, HANDOFF_TABLE, makeHandoffRecord, seedHandoff } from "./oauth/fake-core.mjs";

describe("I-1 fake-dynamo: 비교 조건(>, <), ALL_NEW, 키 속성, 단순 OR", () => {
  test("숫자 비교 > 와 < 를 지원한다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("t", { accountId: "a", n: 5 });
    const gt = await ddb.client.send(new commands.UpdateCommand({
      TableName: "t", Key: { accountId: "a" }, UpdateExpression: "SET #m = :v",
      ConditionExpression: "#n > :lo", ExpressionAttributeNames: { "#n": "n", "#m": "m" }, ExpressionAttributeValues: { ":lo": 4, ":v": 1 },
    }));
    assert.deepEqual(gt, {});
    await assert.rejects(ddb.client.send(new commands.UpdateCommand({
      TableName: "t", Key: { accountId: "a" }, UpdateExpression: "SET #m = :v",
      ConditionExpression: "#n < :lo", ExpressionAttributeNames: { "#n": "n", "#m": "m" }, ExpressionAttributeValues: { ":lo": 5, ":v": 2 },
    })), (e) => e.name === "ConditionalCheckFailedException");
  });

  test("속성이 없으면 비교는 거짓이다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("t", { accountId: "a" });
    await assert.rejects(ddb.client.send(new commands.UpdateCommand({
      TableName: "t", Key: { accountId: "a" }, UpdateExpression: "SET #m = :v",
      ConditionExpression: "#n > :lo", ExpressionAttributeNames: { "#n": "n", "#m": "m" }, ExpressionAttributeValues: { ":lo": 0, ":v": 1 },
    })), (e) => e.name === "ConditionalCheckFailedException");
  });

  test("ReturnValues: ALL_NEW면 갱신 뒤 항목을 돌려준다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("t", { nonceHash: "h1", clientId: "c" }, ["nonceHash"]);
    const out = await ddb.client.send(new commands.UpdateCommand({
      TableName: "t", Key: { nonceHash: "h1" }, UpdateExpression: "SET #ca = :now",
      ConditionExpression: "attribute_not_exists(#ca)", ExpressionAttributeNames: { "#ca": "consumedAt" }, ExpressionAttributeValues: { ":now": 99 },
      ReturnValues: "ALL_NEW",
    }));
    assert.equal(out.Attributes.consumedAt, 99);
    assert.equal(out.Attributes.nonceHash, "h1");
  });

  test("키 속성 구분: nonceHash 키 항목을 Get으로 찾고 accountId 키와 섞이지 않는다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("t", { nonceHash: "h2", v: 1 }, ["nonceHash"]);
    ddb.rawPut("t", { accountId: "h2", v: 2 });
    const got = await ddb.client.send(new commands.GetCommand({ TableName: "t", Key: { nonceHash: "h2" }, ConsistentRead: true }));
    assert.equal(got.Item.v, 1);
    const other = await ddb.client.send(new commands.GetCommand({ TableName: "t", Key: { accountId: "h2" }, ConsistentRead: true }));
    assert.equal(other.Item.v, 2);
  });

  test("단순 OR: 하나라도 참이면 통과한다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("t", { pk: "p1", a: 1 });
    await ddb.client.send(new commands.PutCommand({
      TableName: "t", Item: { pk: "p1", a: 2 },
      ConditionExpression: "attribute_not_exists(#pk) OR #a < :v",
      ExpressionAttributeNames: { "#pk": "pk", "#a": "a" }, ExpressionAttributeValues: { ":v": 3 },
    }));
    assert.equal(ddb.rawGet("t", { pk: "p1" }).a, 2);
  });
});

describe("I-2 드리프트: 핸드오프 레코드 필드 집합은 계약 §17.2.b와 같다", () => {
  test("makeHandoffRecord가 만드는 속성 집합이 고정 목록과 정확히 같다", () => {
    const rec = makeHandoffRecord({ nonce: "x".repeat(43), accountId: "a", clientId: "c", bindingHash: "h", createdAt: 1000 });
    assert.deepEqual(Object.keys(rec).sort(), [...HANDOFF_FIELDS].sort());
    assert.equal(rec.expiresAt, 1060, "expiresAt = createdAt + 60");
    assert.equal(rec.ttl, 1070, "ttl = createdAt + 70");
    assert.ok(!Object.values(rec).includes("x".repeat(43)), "nonce 원문은 레코드에 없다");
  });

  test("seedHandoff는 nonceHash를 키로 넣는다", () => {
    const ddb = createFakeDynamo();
    const rec = makeHandoffRecord({ nonce: "n".repeat(43), accountId: "a", clientId: "c", bindingHash: "h", createdAt: 1000 });
    seedHandoff(ddb, rec);
    assert.equal(ddb.rawGet(HANDOFF_TABLE, { nonceHash: rec.nonceHash }).clientId, "c");
  });
});
