// RPL-448 Lane C 동의 기록 테스트(C-6, 연결 해제, 부활 금지, refresh에 R 미적용, 계정·클라이언트 불일치). 가짜 DynamoDB만 쓴다.
// 라벨(C-6 등)은 lane-c-criteria.md 의 ID를 가리킨다. 상세 입력·기대는 기준 문서 원문과 대조해야 한다(보고 참고).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CONSENT_REUSE_WINDOW_SECONDS, consentKey, consentTtl, createConsentStore, isValidConsent,
} from "../oauth/consent-store.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const TABLE = "test-oauth-state";
const DAY = 24 * 60 * 60;
const ACC = "acct-c";
const CLI = "claude-client";
const RES = "https://mcp.example.test/mcp";
const T1 = 1_000_000;

function setup() {
  const ddb = createFakeDynamo();
  const store = createConsentStore({ client: ddb.client, commands, tableName: TABLE });
  return { ddb, store };
}
const opts = (over = {}) => ({ now: T1 + 60, accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", forReuse: false, ...over });

describe("C-6 기록 규칙: TTL 공식, 갱신 금지, 과거 동의 부활 금지", () => {
  test("TTL = consentedAt + 8h + 90일 + 10초", () => {
    assert.equal(consentTtl(T1), T1 + 8 * 60 * 60 + 90 * DAY + 10);
  });
  test("기록은 consentedAt과 ttl을 그대로 쓴다", async () => {
    const { store, ddb } = setup();
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 }), { recorded: true });
    const item = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(item.consentedAt, T1);
    assert.equal(item.ttl, consentTtl(T1));
  });
  test("같은 시각이나 더 오래된 값으로 다시 기록해도 바뀌지 않는다(조건 실패는 성공)", async () => {
    const { store, ddb } = setup();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 });
    assert.equal((await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 })).recorded, false);
    assert.equal((await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 - 500 })).recorded, false);
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).consentedAt, T1);
  });
  test("더 새 동의는 기록을 대체한다", async () => {
    const { store, ddb } = setup();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 });
    assert.equal((await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 100 })).recorded, true);
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).consentedAt, T1 + 100);
  });
  test("삭제 경로가 없다: 모듈 객체에 delete가 없고 DeleteCommand를 쓰지 않는다", async () => {
    const { store, ddb } = setup();
    assert.equal(typeof store.delete, "undefined");
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 5 });
    assert.ok(!ddb.client.calls.includes("DeleteCommand"));
  });
});

describe("연결 해제 뒤 재사용 거부, 새로 동의하면 허용", () => {
  test("disconnectedAt 뒤의 기록은 재사용되지 않는다", async () => {
    const { store, ddb } = setup();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 });
    assert.equal((await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 })).disconnected, true);
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + 200 })), false);
  });
  test("연결 해제 뒤 새 동의(consentedAt이 해제보다 나중)는 다시 유효하다", async () => {
    const { store, ddb } = setup();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 });
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 300 });
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + 400 })), true);
  });
  test("기록이 없는 계정에 연결 해제를 해도 아무것도 쓰지 않는다", async () => {
    const { store, ddb } = setup();
    assert.equal((await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 })).disconnected, false);
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined);
  });
});

describe("회수 뒤 과거 동의 부활 금지", () => {
  test("mcpRevokedAfter가 동의 시각 이후면 기록이 있어도 무효다", async () => {
    const { store, ddb } = setup();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 });
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: T1 + 1 }, opts()), false);
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: T1 - 1 }, opts()), true);
  });
  test("회수 뒤에 도착한 옛 동의(더 오래된 consentedAt)는 기록을 되살리지 못한다", async () => {
    const { store, ddb } = setup();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 50 });
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 }); // 늦게 온 옛 동의
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(rec.consentedAt, T1 + 50);
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: T1 + 60 }, opts()), false);
  });
});

describe("refresh 판정에는 R(8시간)을 적용하지 않는다", () => {
  test("consentedAt이 8시간을 넘어도 refresh(forReuse=false)는 통과한다", () => {
    const rec = { accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: T1 };
    const now = T1 + CONSENT_REUSE_WINDOW_SECONDS + 3600;
    assert.equal(isValidConsent(rec, {}, opts({ now, forReuse: false })), true);
    assert.equal(isValidConsent(rec, {}, opts({ now, forReuse: true })), false, "재사용(AS 세션)은 R을 넘으면 거부");
  });
  test("재사용에서 R 안쪽은 통과한다", () => {
    const rec = { accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: T1 };
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + CONSENT_REUSE_WINDOW_SECONDS - 1, forReuse: true })), true);
  });
});

describe("다른 계정·클라이언트·리소스·scope는 재사용하지 않는다", () => {
  test("accountId, clientId, resource, scope가 하나라도 다르면 거부한다", async () => {
    const { store, ddb } = setup();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 });
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(isValidConsent(rec, {}, opts({ accountId: "other" })), false);
    assert.equal(isValidConsent(rec, {}, opts({ clientId: "other" })), false);
    assert.equal(isValidConsent(rec, {}, opts({ resource: "https://other.example/mcp" })), false);
    assert.equal(isValidConsent(rec, {}, opts({ scope: "mcp:write" })), false);
    assert.equal(isValidConsent(rec, {}, opts()), true);
  });
  test("키는 계정과 클라이언트를 함께 쓴다. 구분자 '#'이 들어간 값은 거부한다(키 충돌 방지)", () => {
    assert.equal(consentKey(ACC, CLI), `Consent#${ACC}#${CLI}`);
    assert.throws(() => consentKey("a#b", "c"));
    assert.throws(() => consentKey("a", "b#c"));
  });
});
