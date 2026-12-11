// RPL-448 Lane C 핸드오프 소비 상세 기준 테스트 (PR #450 R1 N-01, 상세 기준 H·clientId 표). 가짜 DynamoDB와 계약 형식 레코드만 쓴다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { createDynamoReadStore, StorageUnavailableError } from "../oauth/dynamo-adapter.mjs";
import { createHandoffStore, HandoffRejectedError, judgeAfterConsume } from "../oauth/handoff-store.mjs";
import { DEV_AI_GRANTED } from "../oauth/account-policy.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { HANDOFF_SCHEMAS, HANDOFF_TABLE, makeHandoffRecord, seedHandoff } from "./oauth/fake-core.mjs";

const STATUS_TABLE = "detail-account-status";
const SCHEMAS = { ...HANDOFF_SCHEMAS, [STATUS_TABLE]: ["accountId"] };
const CLIENT = "claude-client";
const BINDING = "b".repeat(64);
const NONCE = "n".repeat(43);
const CREATED = 1_000_000;
const sha = (v) => crypto.createHash("sha256").update(v, "utf8").digest("hex");

function setup({ nonce = NONCE, status = { accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, version: 1 } } = {}) {
  const ddb = createFakeDynamo({ schemas: SCHEMAS });
  const rec = makeHandoffRecord({ nonce, accountId: "acct-1", clientId: CLIENT, bindingHash: BINDING, createdAt: CREATED, consentedAt: CREATED });
  seedHandoff(ddb, rec);
  ddb.rawPut(STATUS_TABLE, { accountId: "acct-1", ...status });
  const store = createHandoffStore({ client: ddb.client, commands, tableName: HANDOFF_TABLE });
  const stored = () => ddb.rawGet(HANDOFF_TABLE, { nonceHash: rec.nonceHash });
  return { ddb, store, rec, stored };
}

async function rejected(promise) {
  try { await promise; } catch (e) { return e; }
  assert.fail("거부되어야 한다");
}

describe("H-1·H-2: 성공 결과에는 accountId와 consumedAt이 있고, 재소비는 consumedAt을 바꾸지 않는다", () => {
  test("첫 소비는 accountId=A, consumedAt=t+10을 돌려준다", async () => {
    const { store } = setup();
    const out = await store.consume(NONCE, BINDING, CLIENT, CREATED + 10);
    assert.equal(out.accountId, "acct-1");
    assert.equal(out.consumedAt, CREATED + 10);
  });
  test("재소비는 일반형 HandoffRejectedError이고 저장된 consumedAt은 그대로다", async () => {
    const { store, stored } = setup();
    await store.consume(NONCE, BINDING, CLIENT, CREATED + 10);
    const err = await rejected(store.consume(NONCE, BINDING, CLIENT, CREATED + 20));
    assert.ok(err instanceof HandoffRejectedError);
    assert.equal(stored().consumedAt, CREATED + 10);
  });
});

describe("H-3: 같은 입력 동시 2건(Promise.allSettled) → 정확히 1건 성공", () => {
  test("두 소비가 동시에 시작하면 하나만 fulfilled, 하나는 rejected다", async () => {
    const { store } = setup();
    const results = await Promise.allSettled([
      store.consume(NONCE, BINDING, CLIENT, CREATED + 1),
      store.consume(NONCE, BINDING, CLIENT, CREATED + 1),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
    assert.ok(results.find((r) => r.status === "rejected").reason instanceof HandoffRejectedError);
  });
});

describe("H-4: 만료 경계 (expiresAt-1 성공, expiresAt 거부, expiresAt+5 거부). O-2 시계 여유는 판정에 쓰지 않는다", () => {
  const expiresAt = CREATED + 60;
  test("expiresAt-1은 성공", async () => {
    assert.ok(await setup().store.consume(NONCE, BINDING, CLIENT, expiresAt - 1));
  });
  test("expiresAt은 거부", async () => {
    assert.ok(await rejected(setup().store.consume(NONCE, BINDING, CLIENT, expiresAt)) instanceof HandoffRejectedError);
  });
  test("expiresAt+5는 거부(항목이 DynamoDB에 남아 있어도 expiresAt로 거부)", async () => {
    const { store, stored } = setup();
    assert.ok(await rejected(store.consume(NONCE, BINDING, CLIENT, expiresAt + 5)) instanceof HandoffRejectedError);
    assert.equal(stored().consumedAt, undefined, "거부된 소비는 쓰지 않는다");
  });
});

describe("H-5: 틀린 binding 뒤 올바른 binding은 성공한다", () => {
  test("첫 거부에서 consumedAt이 없고, 둘째 올바른 소비는 성공한다", async () => {
    const { store, stored } = setup();
    assert.ok(await rejected(store.consume(NONCE, "c".repeat(64), CLIENT, CREATED + 1)) instanceof HandoffRejectedError);
    assert.equal(stored().consumedAt, undefined);
    const ok = await store.consume(NONCE, BINDING, CLIENT, CREATED + 2);
    assert.equal(ok.consumedAt, CREATED + 2);
  });
});

describe("H-6: 빈 값·43자 미만·허용 밖 문자·과대 길이는 거부하고 DynamoDB를 부르지 않는다", () => {
  const bad = ["", "a".repeat(42), "a".repeat(44), "a".repeat(42) + ":", "a".repeat(42) + "+", "a".repeat(42) + " ", "가".repeat(43)];
  for (const v of bad) {
    test(`거부: 길이 ${v.length}, 문자 ${JSON.stringify(v.slice(-1))}`, async () => {
      const { store, ddb } = setup();
      const before = ddb.client.calls.length;
      assert.ok(await rejected(store.consume(v, BINDING, CLIENT, CREATED + 1)) instanceof HandoffRejectedError);
      assert.equal(ddb.client.calls.length, before);
    });
  }
});

describe("H-7: 원문 nonce는 저장소 호출 인자 어디에도 없고, Key는 sha256hex(nonce)다", () => {
  test("모든 호출 인자를 기록해 nonce 원문이 없음을 확인하고 Key를 검사한다", async () => {
    const { store, ddb } = setup();
    const inputs = [];
    ddb.client.hook = (_name, input) => inputs.push(input);
    await store.consume(NONCE, BINDING, CLIENT, CREATED + 1);
    ddb.client.hook = null;
    assert.ok(!JSON.stringify(inputs).includes(NONCE));
    assert.deepEqual(inputs[0].Key, { nonceHash: sha(NONCE) });
  });
});

describe("H-8: 소비 1회의 호출 목록은 핸드오프 테이블 UpdateCommand 정확히 1회, ALL_NEW, 조건식 전 항 포함", () => {
  test("Get·Put·Delete·Query가 0회이고 UpdateCommand가 1회다", async () => {
    const { store, ddb } = setup();
    await store.consume(NONCE, BINDING, CLIENT, CREATED + 1);
    const names = ddb.client.calls;
    assert.equal(names.filter((n) => n === "UpdateCommand").length, 1);
    for (const n of ["GetCommand", "PutCommand", "DeleteCommand", "QueryCommand"]) assert.equal(names.filter((x) => x === n).length, 0, n);
  });
  test("ReturnValues는 ALL_NEW이고 조건식에 여섯 항이 모두 있다", async () => {
    const { store, ddb } = setup();
    const inputs = [];
    ddb.client.hook = (_n, input) => inputs.push(input);
    await store.consume(NONCE, BINDING, CLIENT, CREATED + 1);
    ddb.client.hook = null;
    const cond = inputs[0].ConditionExpression;
    assert.equal(inputs[0].ReturnValues, "ALL_NEW");
    for (const term of ["attribute_exists", "attribute_not_exists(#ca)", "#ea > :now", "#bh = :binding", "#cid = :clientId", "attribute_exists(#cs)"]) {
      assert.ok(cond.includes(term), term);
    }
  });
});

describe("H-10: 기록 후 소비 전에 devAiAccess가 REVOKED가 되면 판정이 거부한다", () => {
  test("소비는 되지만 판정(judgeAfterConsume)이 거부한다(account_status는 한 번 읽는다)", async () => {
    const { store, ddb } = setup({ status: { accountStatus: "ACTIVE", devAiAccess: "REVOKED", version: 2 } });
    await store.consume(NONCE, BINDING, CLIENT, CREATED + 1);
    const readStore = createDynamoReadStore({ client: ddb.client, commands, tableName: "unused-token-table", accountStatusTable: STATUS_TABLE });
    const out = await judgeAfterConsume({ accountStore: readStore, accountId: "acct-1", consentedAt: CREATED });
    assert.equal(out.allowed, false);
  });
});

describe("clientId 불일치: 거부되고 소비되지 않는다", () => {
  test("다른 clientId는 거부되고, 이어서 올바른 clientId는 성공한다", async () => {
    const { store, stored } = setup();
    assert.ok(await rejected(store.consume(NONCE, BINDING, "other", CREATED + 1)) instanceof HandoffRejectedError);
    assert.equal(stored().consumedAt, undefined);
    assert.equal((await store.consume(NONCE, BINDING, CLIENT, CREATED + 2)).consumedAt, CREATED + 2);
  });
});

describe("판정: 소비 뒤 account_status 조회는 정확히 1회다", () => {
  test("judgeAfterConsume은 getAccountStatus를 한 번만 부른다", async () => {
    let reads = 0;
    const accountStore = { getAccountStatus: async () => { reads += 1; return { accountId: "a", accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED }; } };
    await judgeAfterConsume({ accountStore, accountId: "a", consentedAt: CREATED });
    assert.equal(reads, 1);
  });
});

describe("N-01: 소비 실패 원인이 저장소 장애면 StorageUnavailableError이고 재소비 경로를 열지 않는다", () => {
  test("UpdateCommand 스로틀은 StorageUnavailableError다", async () => {
    const { store, ddb } = setup();
    ddb.client.hook = (cmd) => { if (cmd === "UpdateCommand") throw Object.assign(new Error("x"), { name: "ThrottlingError" }); };
    const err = await rejected(store.consume(NONCE, BINDING, CLIENT, CREATED + 1));
    assert.ok(err instanceof StorageUnavailableError);
  });
});
