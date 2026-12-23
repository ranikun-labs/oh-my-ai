// 가짜 DynamoDB 자체의 정확성 테스트 (PR #450 R1 M-02). 조건식 우선순위·괄호, 미지원 식 거부, 키 스키마 위반 거부를 고정한다.
// 범용 에뮬레이터를 검증하는 것이 아니라, 이 저장소 테스트가 쓰는 식이 DynamoDB 의미대로 평가되는지 확인한다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertExpressionRefs, commands, createFakeDynamo, UnsupportedConditionError, __testing } from "./oauth/fake-dynamo.mjs";
import { createHandoffStep2 } from "../oauth/handoff-step2.mjs";
import { authTxKey, consentKey } from "../oauth/consent-store.mjs";
import { pkFor } from "../oauth/dynamo-adapter.mjs";

const { evalCondition } = __testing;
const has = (name) => (item) => item !== undefined && item[name] !== undefined;

describe("조건식 우선순위: AND가 OR보다 먼저 묶인다 (a OR b AND c = a OR (b AND c))", () => {
  const names = { "#a": "a", "#b": "b", "#c": "c" };
  const expr = "attribute_exists(#a) OR attribute_exists(#b) AND attribute_exists(#c)";
  const truth = [
    [{ a: 1 }, true],
    [{ b: 1 }, false],
    [{ b: 1, c: 1 }, true],
    [{ c: 1 }, false],
    [{}, false],
    [{ a: 1, b: 1 }, true],
  ];
  for (const [item, want] of truth) {
    test(`item=${JSON.stringify(item)} → ${want}`, () => {
      assert.equal(evalCondition(expr, item, names, {}), want);
    });
  }
  test("왼쪽에서 묶으면 틀리는 경우: a만 있을 때 (a OR b) AND c는 거짓인데 우선순위대로는 참이다", () => {
    assert.equal(evalCondition(expr, { a: 1 }, names, {}), true);
    assert.equal(evalCondition("(attribute_exists(#a) OR attribute_exists(#b)) AND attribute_exists(#c)", { a: 1 }, names, {}), false);
  });
});

describe("괄호: 괄호가 우선순위를 바꾼다", () => {
  const names = { "#a": "a", "#b": "b", "#c": "c" };
  test("(a OR b) AND c", () => {
    const e = "(attribute_exists(#a) OR attribute_exists(#b)) AND attribute_exists(#c)";
    assert.equal(evalCondition(e, { a: 1, c: 1 }, names, {}), true);
    assert.equal(evalCondition(e, { a: 1 }, names, {}), false);
    assert.equal(evalCondition(e, { b: 1, c: 1 }, names, {}), true);
  });
  test("중첩 괄호와 NOT 없는 부정 형태(attribute_not_exists)", () => {
    const e = "attribute_not_exists(#a) OR (attribute_exists(#b) AND (attribute_exists(#c) OR attribute_exists(#a)))";
    assert.equal(evalCondition(e, {}, names, {}), true);
    assert.equal(evalCondition(e, { a: 1, b: 1 }, names, {}), true);
    assert.equal(evalCondition(e, { a: 1 }, names, {}), false);
  });
  test("이 저장소가 쓰는 식: (attribute_not_exists(#ca) OR #ca < :new) AND (attribute_not_exists(#dc) OR #dc < :new)", () => {
    const names2 = { "#ca": "consentedAt", "#dc": "disconnectedAt" };
    const values = { ":new": 100 };
    const e = "(attribute_not_exists(#ca) OR #ca < :new) AND (attribute_not_exists(#dc) OR #dc < :new)";
    assert.equal(evalCondition(e, undefined, names2, values), true, "기록 없음");
    assert.equal(evalCondition(e, { consentedAt: 50 }, names2, values), true, "옛 동의 → 갱신");
    assert.equal(evalCondition(e, { consentedAt: 100 }, names2, values), false, "같은 시각 거부");
    assert.equal(evalCondition(e, { disconnectedAt: 100 }, names2, values), false, "같은 시각 해제 뒤 거부");
    assert.equal(evalCondition(e, { consentedAt: 50, disconnectedAt: 80 }, names2, values), true, "해제보다 뒤");
    assert.equal(evalCondition(e, { consentedAt: 50, disconnectedAt: 120 }, names2, values), false, "해제 뒤 거부");
  });
  test("tombstone 조건: attribute_not_exists(#dc) OR #dc < :at", () => {
    const names2 = { "#dc": "disconnectedAt" };
    const e = "attribute_not_exists(#dc) OR #dc < :at";
    assert.equal(evalCondition(e, undefined, names2, { ":at": 5 }), true);
    assert.equal(evalCondition(e, { disconnectedAt: 5 }, names2, { ":at": 5 }), false, "같은 값은 단조 증가가 아니다");
    assert.equal(evalCondition(e, { disconnectedAt: 4 }, names2, { ":at": 5 }), true);
  });
});

describe("미지원 식과 함수는 조용히 넘기지 않고 던진다", () => {
  const names = { "#a": "a" };
  for (const bad of [
    "#a <> :v", "#a IN (:v)", "NOT attribute_exists(#a)",
    "begins_with(#a, :v)", "contains(#a, :v)", "size(#a) > :v", "#a BETWEEN :v AND :v",
    "attribute_exists(#a) AND", "(attribute_exists(#a)", "attribute_exists(#a) XOR attribute_exists(#a)",
    "#a = :v extra", "a = :v",
  ]) {
    test(`거부: ${bad}`, () => {
      assert.throws(() => evalCondition(bad, { a: 1 }, names, { ":v": 1 }), (e) => e instanceof UnsupportedConditionError || e.name === "ValidationException");
    });
  }
  test("정의되지 않은 이름·값 자리표시자는 ValidationException이다", () => {
    assert.throws(() => evalCondition("#x = :v", {}, {}, { ":v": 1 }), (e) => e.name === "ValidationException");
    assert.throws(() => evalCondition("#a = :missing", {}, names, {}), (e) => e.name === "ValidationException");
  });
});

describe("키 스키마 위반은 거부한다(DynamoDB ValidationException)", () => {
  test("Get: 키 누락, 키 외 속성, 틀린 속성 이름을 모두 거부한다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("oauth-test-table", { pk: "p", v: 1 });
    const get = (Key) => ddb.client.send(new commands.GetCommand({ TableName: "oauth-test-table", Key, ConsistentRead: true }));
    await assert.rejects(get({}), (e) => e.name === "ValidationException");
    await assert.rejects(get({ pk: "p", extra: 1 }), (e) => e.name === "ValidationException");
    await assert.rejects(get({ accountId: "p" }), (e) => e.name === "ValidationException");
    assert.equal((await get({ pk: "p" })).Item.v, 1);
  });
  test("Update와 Delete: 키 스키마가 맞지 않으면 거부하고 아무것도 쓰지 않는다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("oauth-test-table", { pk: "p", v: 1 });
    await assert.rejects(ddb.client.send(new commands.UpdateCommand({ TableName: "oauth-test-table", Key: { pk: "p", x: 1 }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 2 } })), (e) => e.name === "ValidationException");
    await assert.rejects(ddb.client.send(new commands.DeleteCommand({ TableName: "oauth-test-table", Key: { accountId: "p" } })), (e) => e.name === "ValidationException");
    assert.equal(ddb.rawGet("oauth-test-table", { pk: "p" }).v, 1);
  });
  test("Put: 키 속성이 없는 Item을 거부한다", async () => {
    const ddb = createFakeDynamo();
    await assert.rejects(ddb.client.send(new commands.PutCommand({ TableName: "oauth-test-table", Item: { v: 1 } })), (e) => e.name === "ValidationException");
  });
  test("기본 표의 테이블은 표가 정한 키만 받는다(accountId, nonceHash)", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("harden-status-table", { accountId: "a", accountStatus: "ACTIVE" });
    ddb.rawPut("test-platform-identity-handoff", { nonceHash: "h", consentedAt: 1 });
    assert.equal(ddb.rawGet("harden-status-table", { accountId: "a" }).accountStatus, "ACTIVE");
    assert.equal(ddb.rawGet("test-platform-identity-handoff", { nonceHash: "h" }).consentedAt, 1);
    await assert.rejects(ddb.client.send(new commands.GetCommand({ TableName: "harden-status-table", Key: { pk: "a" }, ConsistentRead: true })), (e) => e.name === "ValidationException");
    await assert.rejects(ddb.client.send(new commands.GetCommand({ TableName: "test-platform-identity-handoff", Key: { pk: "h" }, ConsistentRead: true })), (e) => e.name === "ValidationException");
  });
});

describe("기본 표에 없는 테이블은 추정하지 않고 실패한다", () => {
  test("표에 없는 테이블에 Put하면 ResourceNotFoundException이다(첫 Put으로 키를 추정하지 않는다)", async () => {
    const ddb = createFakeDynamo();
    await assert.rejects(ddb.client.send(new commands.PutCommand({ TableName: "not-declared", Item: { pk: "p", v: 1 } })), (e) => e.name === "ResourceNotFoundException");
    assert.equal(ddb.tableNames().includes("not-declared"), false);
  });
  test("schemas 옵션은 기본 표를 덮어쓴다", async () => {
    const ddb = createFakeDynamo({ schemas: { "oauth-test-table": ["accountId"] } });
    ddb.rawPut("oauth-test-table", { accountId: "a", v: 1 });
    assert.equal(ddb.rawGet("oauth-test-table", { accountId: "a" }).v, 1);
  });
});

describe("갱신식과 ALL_NEW, 조건부 쓰기 동작은 그대로다", () => {
  test("ALL_NEW는 갱신 뒤 항목을 돌려준다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("oauth-test-table", { pk: "p" });
    const out = await ddb.client.send(new commands.UpdateCommand({ TableName: "oauth-test-table", Key: { pk: "p" }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 7 }, ReturnValues: "ALL_NEW" }));
    assert.equal(out.Attributes.v, 7);
  });
  test("if_not_exists는 기존 값을 덮지 않는다(ttl 연장 금지 규칙의 근거)", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("oauth-test-table", { pk: "p", ttl: 100 });
    await ddb.client.send(new commands.UpdateCommand({ TableName: "oauth-test-table", Key: { pk: "p" }, UpdateExpression: "SET #t = if_not_exists(#t, :n)", ExpressionAttributeNames: { "#t": "ttl" }, ExpressionAttributeValues: { ":n": 999 } }));
    assert.equal(ddb.rawGet("oauth-test-table", { pk: "p" }).ttl, 100);
  });
  test("조건이 거짓이면 ConditionalCheckFailed이고 아무것도 쓰지 않는다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("oauth-test-table", { pk: "p", v: 1 });
    await assert.rejects(ddb.client.send(new commands.UpdateCommand({ TableName: "oauth-test-table", Key: { pk: "p" }, UpdateExpression: "SET #v = :v", ConditionExpression: "#v > :lo", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 2, ":lo": 5 } })), (e) => e.name === "ConditionalCheckFailedException");
    assert.equal(ddb.rawGet("oauth-test-table", { pk: "p" }).v, 1);
  });
  test("지원하지 않는 갱신식은 던진다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut("oauth-test-table", { pk: "p", v: 1 });
    await assert.rejects(ddb.client.send(new commands.UpdateCommand({ TableName: "oauth-test-table", Key: { pk: "p" }, UpdateExpression: "ADD #v :v", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 1 } })), UnsupportedConditionError);
  });
});

describe("핸드오프 소비 조건식(§17.2.b)이 실제 의미대로 평가된다", () => {
  const names = { "#nh": "nonceHash", "#ca": "consumedAt", "#ea": "expiresAt", "#bh": "bindingHash", "#cid": "clientId", "#cs": "consentedAt" };
  const cond = "attribute_exists(#nh) AND attribute_not_exists(#ca) AND #ea > :now AND #bh = :binding AND #cid = :clientId AND attribute_exists(#cs)";
  const good = { nonceHash: "h", expiresAt: 1060, bindingHash: "B", clientId: "C", consentedAt: 1000 };
  const values = { ":now": 1000, ":binding": "B", ":clientId": "C" };
  test("모든 조건이 맞으면 참", () => assert.equal(evalCondition(cond, good, names, values), true));
  test("만료(expiresAt == now)는 거짓", () => assert.equal(evalCondition(cond, { ...good, expiresAt: 1000 }, names, values), false));
  test("이미 소비됨(consumedAt 있음)은 거짓", () => assert.equal(evalCondition(cond, { ...good, consumedAt: 999 }, names, values), false));
  test("바인딩 불일치는 거짓", () => assert.equal(evalCondition(cond, good, names, { ...values, ":binding": "X" }), false));
  test("clientId 불일치는 거짓", () => assert.equal(evalCondition(cond, good, names, { ...values, ":clientId": "X" }), false));
  test("동의 증거(consentedAt) 없음은 거짓", () => assert.equal(evalCondition(cond, { ...good, consentedAt: undefined }, names, values), false));
  test("레코드 없음은 거짓", () => assert.equal(evalCondition(cond, undefined, names, values), false));
  test("has()로 만든 속성 존재 판정과 같은 결과", () => assert.equal(has("nonceHash")(good), true));
});

// RPL-447: 식 자리표시자 엄격화. 실제 DynamoDB는 식에서 쓰지 않는 값(:lower 류)·정의되지 않은 참조·빈 맵을 ValidationException으로 거부한다.
describe("RPL-447 · 식 자리표시자 엄격화: 미사용·미정의·빈 맵은 ValidationException이고 아무것도 쓰지 않는다", () => {
  const T = "rpl447-table";
  const isValidation = (err) => err?.name === "ValidationException";
  const fresh = () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    ddb.rawPut(T, { pk: "k1", v: 1 });
    return ddb;
  };

  test("UpdateItem: 식에서 쓰지 않는 값(:lower)이면 거부하고 항목을 바꾸지 않는다", async () => {
    const ddb = fresh();
    await assert.rejects(
      ddb.client.send(new commands.UpdateCommand({ TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 2, ":lower": 1 } })),
      isValidation,
    );
    assert.equal(ddb.rawGet(T, { pk: "k1" }).v, 1, "거부된 쓰기는 아무것도 바꾸지 않는다");
  });

  test("UpdateItem·Query·Get: 쓰지 않는 이름, 정의되지 않은 참조, 빈 맵을 거부한다", async () => {
    const ddb = fresh();
    const bad = [
      new commands.UpdateCommand({ TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: { "#v": "v", "#unused": "x" }, ExpressionAttributeValues: { ":v": 2 } }),
      new commands.UpdateCommand({ TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 2, ":w": 3 } }),
      new commands.UpdateCommand({ TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 2, ":lower": 1 } }),
      new commands.UpdateCommand({ TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :missing", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 2 } }),
      new commands.UpdateCommand({ TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: {}, ExpressionAttributeValues: { ":v": 2 } }),
      new commands.UpdateCommand({ TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: {} }),
      new commands.GetCommand({ TableName: T, Key: { pk: "k1" }, ConsistentRead: true, ProjectionExpression: "#v", ExpressionAttributeNames: { "#v": "v", "#x": "x" } }),
    ];
    for (const cmd of bad) await assert.rejects(ddb.client.send(cmd), isValidation);
    assert.equal(ddb.rawGet(T, { pk: "k1" }).v, 1, "거부된 명령은 아무것도 바꾸지 않는다");
  });

  test("TransactWrite: 한 항목에 미사용 값이 있으면 다른 항목 조건이 참이어도 전체를 거부하고 아무것도 쓰지 않는다", async () => {
    const ddb = fresh();
    await assert.rejects(
      ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [
        { Put: { TableName: T, Item: { pk: "new1", v: 9 }, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } } },
        { Update: { TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v", ConditionExpression: "attribute_exists(#pk)", ExpressionAttributeNames: { "#v": "v", "#pk": "pk" }, ExpressionAttributeValues: { ":v": 2, ":lower": 1 } } },
      ] })),
      isValidation,
    );
    assert.equal(ddb.rawGet(T, { pk: "new1" }), undefined, "다른 항목도 쓰지 않는다(전체 원자성)");
    assert.equal(ddb.rawGet(T, { pk: "k1" }).v, 1);
  });

  test("strictExpressions:false 옵션은 미사용 값을 통과시킨다(임시 제외용, 기본값은 거부)", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) }, strictExpressions: false });
    ddb.rawPut(T, { pk: "k1", v: 1 });
    await ddb.client.send(new commands.UpdateCommand({ TableName: T, Key: { pk: "k1" }, UpdateExpression: "SET #v = :v", ExpressionAttributeNames: { "#v": "v" }, ExpressionAttributeValues: { ":v": 2, ":lower": 1 } }));
    assert.equal(ddb.rawGet(T, { pk: "k1" }).v, 2);
  });

  test("assertExpressionRefs: 식이 없고 값 맵도 없으면 통과하고, 맵만 있으면 거부한다", () => {
    assert.doesNotThrow(() => assertExpressionRefs({ expressions: [undefined, undefined] }));
    assert.throws(() => assertExpressionRefs({ expressions: [undefined], values: { ":a": 1 } }), isValidation);
  });
});

// RPL-447 회귀: 2단계(handoff-step2)가 SDK에 실제로 보내는 TransactWrite 입력을 잡아 식 자리표시자를 검사한다(합성 입력만 쓰지 않는다).
describe("RPL-447 회귀 · 2단계가 보내는 실제 TransactWrite 입력은 식 자리표시자가 정확히 맞다", () => {
  const STATE = "rpl447-oauth-state";
  const CONS = "rpl447-consent";
  const ACCT = "acct-rpl447-1";
  const CLIENT = "rpl447-client";
  const RES = "https://mcp.example.test/mcp";
  const UID = "uid-rpl447-1";
  const TX = "tx-rpl447-0000000001";
  const NOW = 1_000_000;

  // 2단계 시험 한 번을 돌리고, 보낸 TransactWrite 입력을 복사해 돌려준다(저장소 쓰기는 가짜가 실제로 한다).
  async function captureStep2(consentRow) {
    const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
    ddb.rawPut(STATE, { pk: pkFor("Interaction", UID), scope: "mcp:read" });
    ddb.rawPut(CONS, { pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
    if (consentRow) ddb.rawPut(CONS, consentRow);
    const sent = [];
    const send = ddb.client.send.bind(ddb.client);
    ddb.client.send = (cmd) => {
      if (cmd instanceof commands.TransactWriteCommand) sent.push(structuredClone(cmd.input));
      return send(cmd);
    };
    const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
    await step2.commit({
      cookieUid: UID, interactionUid: UID, transactionId: TX, accountId: ACCT, clientId: CLIENT,
      consentedAt: NOW - 3, consentRef: "ref-rpl447-new", resource: RES, scope: "mcp:read", now: NOW,
    });
    assert.equal(sent.length, 1, "2단계는 TransactWrite 한 번으로 쓴다");
    return sent[0];
  }
  const specOf = (op) => op.Update ?? op.Put ?? op.Delete ?? op.ConditionCheck;

  test("새 동의(행 부재) 경로의 실제 요청은 DynamoDB 규칙을 통과한다", async () => {
    const input = await captureStep2(undefined);
    for (const op of input.TransactItems) {
      const s = specOf(op);
      assert.doesNotThrow(() => assertExpressionRefs({ expressions: [s.UpdateExpression, s.ConditionExpression], names: s.ExpressionAttributeNames, values: s.ExpressionAttributeValues }));
    }
  });

  test("재동의(행 존재) 경로의 실제 요청은 DynamoDB 규칙을 통과하고, 미사용 :lower를 되살리면 거부된다", async () => {
    // 재사용 상한(8시간)을 넘긴 기존 동의여야 재동의 Update가 생긴다(유효 동의는 A안으로 재사용되어 Update가 없다).
    const row = { pk: consentKey(ACCT, CLIENT), accountId: ACCT, clientId: CLIENT, resource: RES, scope: "mcp:read", consentRef: "ref-rpl447-old", consentedAt: NOW - 9 * 3600, consentVersion: "v-rpl447-old" };
    const input = await captureStep2(row);
    const renew = input.TransactItems.map(specOf).find((s) => typeof s.ConditionExpression === "string" && s.ConditionExpression.includes(":ov"));
    assert.ok(renew, "재동의 Update가 요청에 있다");
    assert.doesNotThrow(() => assertExpressionRefs({ expressions: [renew.UpdateExpression, renew.ConditionExpression], names: renew.ExpressionAttributeNames, values: renew.ExpressionAttributeValues }));
    // 회귀 재현: 미사용 :lower를 다시 넣으면 같은 검사가 실패한다(FAIL 근거).
    const reintroduced = { ...renew, ExpressionAttributeValues: { ...renew.ExpressionAttributeValues, ":lower": NOW - 70 } };
    assert.throws(() => assertExpressionRefs({ expressions: [reintroduced.UpdateExpression, reintroduced.ConditionExpression], names: reintroduced.ExpressionAttributeNames, values: reintroduced.ExpressionAttributeValues }), (err) => err?.name === "ValidationException");
  });
});
