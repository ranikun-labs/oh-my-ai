// RPL-448 Lane C 핸드오프 소비 테스트(H-1~H-8, H-10, E행). 가짜 DynamoDB와 계약 형식의 가짜 Core 레코드만 쓴다. AWS를 호출하지 않는다.
// 라벨(H-n)은 lane-c-criteria.md 의 ID를 가리킨다. 상세 입력·기대는 기준 문서 원문과 대조해야 한다(보고 참고).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { StorageUnavailableError } from "../oauth/dynamo-adapter.mjs";
import { createHandoffStore, HandoffRejectedError, judgeAfterConsume } from "../oauth/handoff-store.mjs";
import { DEV_AI_GRANTED } from "../oauth/account-policy.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { HANDOFF_TABLE, makeHandoffRecord, seedHandoff } from "./oauth/fake-core.mjs";

const STATUS_TABLE = "test-account-status";
const CLIENT = "claude-client";
const BINDING = "b".repeat(64);
const NONCE = "n".repeat(43);
const CREATED = 1_000_000;

function setup({ consentedAt = CREATED, record = {} } = {}) {
  const ddb = createFakeDynamo();
  const rec = { ...makeHandoffRecord({ nonce: NONCE, accountId: "acct-1", clientId: CLIENT, bindingHash: BINDING, createdAt: CREATED, consentedAt }), ...record };
  seedHandoff(ddb, rec);
  ddb.rawPut(STATUS_TABLE, { accountId: "acct-1", accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, version: 1 });
  const store = createHandoffStore({ client: ddb.client, commands, tableName: HANDOFF_TABLE });
  return { ddb, store, rec };
}

async function rejects(promise) {
  try { await promise; } catch (e) { return e; }
  assert.fail("거부되어야 한다");
}

describe("H-1 정상 소비: 조건이 맞으면 한 번 소비하고 갱신된 항목을 돌려준다", () => {
  test("consume은 consumedAt을 쓰고 ALL_NEW 레코드를 돌려준다", async () => {
    const { store, ddb, rec } = setup();
    const out = await store.consume(NONCE, BINDING, CLIENT, CREATED + 5);
    assert.equal(out.consumedAt, CREATED + 5);
    assert.equal(out.nonceHash, rec.nonceHash);
    assert.equal(ddb.rawGet(HANDOFF_TABLE, { nonceHash: rec.nonceHash }).consumedAt, CREATED + 5);
  });
});

describe("H-2 재사용 거부: 두 번째 소비는 같은 일반 오류로 거부된다", () => {
  test("같은 nonce를 두 번 쓰면 두 번째는 HandoffRejectedError다", async () => {
    const { store } = setup();
    await store.consume(NONCE, BINDING, CLIENT, CREATED + 1);
    const err = await rejects(store.consume(NONCE, BINDING, CLIENT, CREATED + 2));
    assert.ok(err instanceof HandoffRejectedError);
  });
});

describe("H-3 만료 거부: expiresAt(createdAt+60) 이후는 거부한다", () => {
  test("now가 expiresAt과 같거나 크면 거부, 그 전이면 통과한다", async () => {
    const a = setup();
    assert.ok(await rejects(a.store.consume(NONCE, BINDING, CLIENT, CREATED + 60)) instanceof HandoffRejectedError);
    const b = setup();
    assert.ok(await b.store.consume(NONCE, BINDING, CLIENT, CREATED + 59));
  });
});

describe("H-4 바인딩 불일치 거부", () => {
  test("쿠키에서 다시 계산한 bindingHash가 다르면 거부한다", async () => {
    const { store } = setup();
    assert.ok(await rejects(store.consume(NONCE, "c".repeat(64), CLIENT, CREATED + 1)) instanceof HandoffRejectedError);
  });
});

describe("H-5 clientId 불일치 거부(clientId 최종 검증은 OAuth가 한다)", () => {
  test("요청의 client_id가 레코드와 다르면 거부한다", async () => {
    const { store } = setup();
    assert.ok(await rejects(store.consume(NONCE, BINDING, "other-client", CREATED + 1)) instanceof HandoffRejectedError);
  });
});

describe("H-6 동의 증거 없음 거부(consentedAt 속성이 없으면 소비하지 않는다)", () => {
  test("consentedAt이 없는 레코드는 거부한다", async () => {
    const { store, ddb, rec } = setup();
    ddb.rawDelete(HANDOFF_TABLE, { nonceHash: rec.nonceHash });
    const noConsent = { ...rec };
    delete noConsent.consentedAt;
    ddb.rawPut(HANDOFF_TABLE, noConsent, ["nonceHash"]);
    assert.ok(await rejects(store.consume(NONCE, BINDING, CLIENT, CREATED + 1)) instanceof HandoffRejectedError);
    assert.equal(ddb.rawGet(HANDOFF_TABLE, { nonceHash: rec.nonceHash }).consumedAt, undefined, "거부된 소비는 아무것도 쓰지 않는다");
  });
});

describe("H-7 형식 검사: 형식이 틀리면 저장소를 부르지 않는다", () => {
  for (const bad of ["short", "a".repeat(44), "a".repeat(42) + ":", "a".repeat(42) + "+", undefined]) {
    test(`nonce 형식 오류(${String(bad).length}자): 거부하고 DynamoDB 호출이 없다`, async () => {
      const { store, ddb } = setup();
      const before = ddb.client.calls.length;
      assert.ok(await rejects(store.consume(bad, BINDING, CLIENT, CREATED + 1)) instanceof HandoffRejectedError);
      assert.equal(ddb.client.calls.length, before);
    });
  }
});

describe("H-8 저장소 장애는 503 계열(StorageUnavailableError)이다", () => {
  test("스로틀과 기타 오류 모두 StorageUnavailableError로 감싼다", async () => {
    for (const name of ["ThrottlingError", "InternalServerError"]) {
      const { store, ddb } = setup();
      ddb.client.hook = (cmd) => { if (cmd === "UpdateCommand") throw Object.assign(new Error("injected"), { name }); };
      const err = await rejects(store.consume(NONCE, BINDING, CLIENT, CREATED + 1));
      assert.ok(err instanceof StorageUnavailableError, name);
      assert.ok(!(err instanceof HandoffRejectedError));
    }
  });
});

describe("H-10 실패 사유를 구분하지 않고, nonce 원문을 저장하지 않는다", () => {
  test("여러 거절 사유가 같은 오류 이름·메시지를 준다", async () => {
    const reasons = [
      () => setup().store.consume(NONCE, BINDING, CLIENT, CREATED + 60),
      () => setup().store.consume(NONCE, "c".repeat(64), CLIENT, CREATED + 1),
      () => setup().store.consume("short", BINDING, CLIENT, CREATED + 1),
    ];
    const seen = [];
    for (const r of reasons) {
      const e = await rejects(r());
      seen.push(`${e.name}:${e.message}`);
    }
    assert.equal(new Set(seen).size, 1, seen.join(" | "));
  });
  test("저장된 데이터 어디에도 nonce 원문이 없다", async () => {
    const { store, ddb } = setup();
    await store.consume(NONCE, BINDING, CLIENT, CREATED + 1);
    assert.ok(!JSON.stringify(ddb.dump()).includes(NONCE));
  });
});

describe("E행 (D1 경쟁): 회수와 재부여가 모두 소비 전에 일어나면 과거 동의로 발급하지 않는다", () => {
  const accountStore = (row) => ({ getAccountStatus: async () => row });

  test("동의(T1) 뒤 차단(T2 ≥ T1)이 있으면 judged가 거부한다. 상태는 재부여로 ACTIVE여도 거부", async () => {
    const T1 = 1_000;
    const row = { accountId: "a", accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, mcpRevokedAfter: 1_500 };
    const out = await judgeAfterConsume({ accountStore: accountStore(row), accountId: "a", consentedAt: T1 });
    assert.equal(out.stateOnly.ok, true, "상태만 보는 판정은 통과한다");
    assert.equal(out.judged.ok, false);
    assert.equal(out.allowed, false);
  });
  test("동의 시각이 차단보다 나중이면(재동의) 허용한다", async () => {
    const row = { accountId: "a", accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, mcpRevokedAfter: 1_500 };
    const out = await judgeAfterConsume({ accountStore: accountStore(row), accountId: "a", consentedAt: 1_600 });
    assert.equal(out.allowed, true);
  });
  test("같은 시각은 거부하고, 정수 초가 아닌 동의 시각은 차단 시각이 없어도 거부한다", async () => {
    const row = { accountId: "a", accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED };
    const judge = (r, consentedAt) => judgeAfterConsume({ accountStore: accountStore(r), accountId: "a", consentedAt });
    assert.equal((await judge({ ...row, mcpRevokedAfter: 1_500 }, 1_500)).allowed, false);
    assert.equal((await judge({ ...row, mcpRevokedAfter: 1_500 }, 1_501)).allowed, true);
    for (const bad of [undefined, null, "1600", 1_600.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal((await judge(row, bad)).allowed, false, String(bad));
    }
  });
  test("탈퇴 계정은 상태 검사에서 거부된다", async () => {
    const row = { accountId: "a", accountStatus: "WITHDRAWN", devAiAccess: DEV_AI_GRANTED };
    const out = await judgeAfterConsume({ accountStore: accountStore(row), accountId: "a", consentedAt: 1_600 });
    assert.equal(out.allowed, false);
  });
});
