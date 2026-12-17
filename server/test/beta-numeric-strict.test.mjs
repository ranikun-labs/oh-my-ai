// RPL-447 m1: 숫자 비교 도우미가 원본 요청의 미사용 자리표시자를 가리지 않는지 본다.
// 도우미는 숫자 절을 떼어낸 뒤 식 엄격화를 맞춘다. 떼어내기 전 원본 요청 전체를 먼저 검사하지 않으면,
// 실제 베타 요청에 있던 미사용 값(운영에서는 ValidationException)이 테스트에서 조용히 통과한다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";

const T = "rpl447-numeric-table";

describe("RPL-447 m1 · 숫자 조건 도우미는 원본 요청의 미사용 자리표시자를 거부한다", () => {
  test("숫자 절이 있는 UpdateItem에 미사용 값이 있으면 ValidationException이고 아무것도 바꾸지 않는다", async () => {
    const fake = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    installNumericConditions(fake);
    fake.rawPut(T, { pk: "k1", status: "pending", expiresAt: 100, v: 1 });
    await assert.rejects(
      fake.client.send(new commands.UpdateCommand({
        TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v",
        ConditionExpression: "#status = :p AND #exp > :now",
        ExpressionAttributeNames: { "#v": "v", "#status": "status", "#exp": "expiresAt" },
        ExpressionAttributeValues: { ":v": 2, ":p": "pending", ":now": 50, ":unused": 9 },
      })),
      (err) => err?.name === "ValidationException",
    );
    assert.equal(fake.rawGet(T, { pk: "k1" }).v, 1, "거부된 쓰기는 아무것도 바꾸지 않는다");
  });
});
