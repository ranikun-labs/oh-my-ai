// RPL-448 Lane C 동의 기록 테스트 (PR #450 R1 M-01 반영). 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
// 불변식: 연결 해제 이전의 동의는 다시 살아나지 않는다. 같은 시각은 거부한다. 새 동의는 이전 값보다 뒤일 때만 쓴다.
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
  const rec = () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
  const consent = (consentedAt) => store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt });
  const disconnect = (disconnectedAt) => store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt });
  return { ddb, store, rec, consent, disconnect };
}
const opts = (over = {}) => ({ now: T1 + 60, accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", forReuse: false, ...over });

describe("M-01 연결 해제 이전의 동의는 되살아나지 않는다", () => {
  test("해제 후 과거 동의 기록은 거부되고, 저장된 disconnectedAt은 보존된다", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1);
    await disconnect(T1 + 100);
    const old = await consent(T1 + 50); // 해제 이전 시각의 동의 시도
    assert.deepEqual(old, { written: false, reason: "stale" });
    assert.equal(rec().disconnectedAt, T1 + 100, "해제 시각은 그대로");
    assert.equal(rec().consentedAt, T1, "옛 동의도 그대로");
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
  test("같은 시각(consentedAt == disconnectedAt)의 동의는 거부한다(엄격한 <)", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1);
    await disconnect(T1 + 100);
    assert.equal((await consent(T1 + 100)).written, false);
    assert.equal(rec().disconnectedAt, T1 + 100);
  });
  test("해제가 먼저 일어나고 기록이 없을 때 늦게 도착한 최초 동의(consentedAt ≤ disconnectedAt)는 거부한다", async () => {
    const { consent, disconnect, rec } = setup();
    assert.equal((await disconnect(T1 + 100)).disconnected, true, "기록이 없어도 tombstone을 만든다");
    assert.equal((await consent(T1 + 90)).written, false, "해제보다 이른 최초 동의는 거부");
    assert.equal((await consent(T1 + 100)).written, false, "같은 시각도 거부");
    assert.equal(rec().consentedAt, undefined, "거부된 동의는 아무것도 쓰지 않는다");
    assert.equal(rec().disconnectedAt, T1 + 100);
  });
  test("해제 뒤 새 명시적 재동의(해제보다 뒤)는 성공하고 다시 유효하다", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1);
    await disconnect(T1 + 100);
    assert.deepEqual(await consent(T1 + 300), { written: true });
    assert.equal(rec().consentedAt, T1 + 300);
    assert.equal(rec().disconnectedAt, T1 + 100, "재동의가 해제 표시를 지우지 않는다");
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 400 })), true);
  });
  test("disconnectedAt은 단조 증가만 한다(더 이른 해제는 무시)", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal((await disconnect(T1 + 50)).disconnected, false);
    assert.equal(rec().disconnectedAt, T1 + 100);
    assert.equal((await disconnect(T1 + 200)).disconnected, true);
    assert.equal(rec().disconnectedAt, T1 + 200);
  });
});

describe("written:false를 새 동의로 오인하지 않는다", () => {
  test("거부 결과는 written:false이고 reason이 stale이다(recorded 같은 긍정 키가 없다)", async () => {
    const { consent } = setup();
    await consent(T1);
    const same = await consent(T1);
    assert.equal(same.written, false);
    assert.equal(same.reason, "stale");
    assert.equal("recorded" in same, false);
  });
  test("거부 뒤에도 저장된 동의는 이전 값이고 그 동의로 새 grant 근거가 생기지 않는다(isValid는 저장값만 본다)", async () => {
    const { consent, rec, disconnect } = setup();
    await consent(T1);
    await disconnect(T1 + 100);
    await consent(T1 + 10); // 거부됨
    assert.equal(rec().consentedAt, T1);
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
});

describe("TTL: 새 명시 동의만 계산하고 다른 경로에서는 연장하지 않는다", () => {
  test("기록의 ttl은 consentedAt + 8h + 90일 + 10초다", async () => {
    const { consent, rec } = setup();
    await consent(T1);
    assert.equal(consentTtl(T1), T1 + 8 * 60 * 60 + 90 * DAY + 10);
    assert.equal(rec().ttl, consentTtl(T1));
  });
  test("거부된 동의와 해제는 기존 ttl을 바꾸지 않는다", async () => {
    const { consent, rec, disconnect } = setup();
    await consent(T1);
    const before = rec().ttl;
    await consent(T1 - 5);
    await disconnect(T1 + 100);
    assert.equal(rec().ttl, before, "해제가 ttl을 연장하지 않는다(if_not_exists)");
  });
  test("재사용 판정(isValidConsent)은 기록을 바꾸지 않는다", async () => {
    const { consent, rec } = setup();
    await consent(T1);
    const before = JSON.stringify(rec());
    isValidConsent(rec(), {}, opts({ now: T1 + 10, forReuse: true }));
    assert.equal(JSON.stringify(rec()), before);
  });
  test("연결 해제 tombstone에는 consentedAt이 없고 판정에서 무효다", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal(rec().consentedAt, undefined);
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
});

describe("기록 규칙과 삭제 금지", () => {
  test("삭제 경로가 없다: 모듈 객체에 delete가 없고 DeleteCommand를 쓰지 않는다", async () => {
    const { ddb, store, consent, disconnect } = setup();
    assert.equal(typeof store.delete, "undefined");
    await consent(T1);
    await disconnect(T1 + 5);
    assert.ok(!ddb.client.calls.includes("DeleteCommand"));
    assert.ok(!ddb.client.calls.includes("PutCommand"), "기록은 UpdateItem 1회로 쓴다");
  });
  test("키는 계정과 클라이언트를 함께 쓴다. 구분자 '#'이 들어간 값은 거부한다(키 충돌 방지)", () => {
    assert.equal(consentKey(ACC, CLI), `Consent#${ACC}#${CLI}`);
    assert.throws(() => consentKey("a#b", "c"));
    assert.throws(() => consentKey("a", "b#c"));
  });
});

describe("유효 조건: 계정·클라이언트·리소스·scope, 회수, R(8시간)", () => {
  test("C-6: 다른 client 또는 다른 account는 무효", async () => {
    const { consent, rec } = setup();
    await consent(T1);
    assert.equal(isValidConsent(rec(), {}, opts({ clientId: "other" })), false);
    assert.equal(isValidConsent(rec(), {}, opts({ accountId: "other" })), false);
    assert.equal(isValidConsent(rec(), {}, opts()), true);
  });
  test("C-7: 저장된 scope는 mcp:read만이고 mcp:write나 두 scope를 한꺼번에 요청하면 무효", async () => {
    const { consent, rec } = setup();
    await consent(T1);
    assert.equal(isValidConsent(rec(), {}, opts({ scope: "mcp:write" })), false);
    assert.equal(isValidConsent(rec(), {}, opts({ scope: "mcp:read mcp:write" })), false);
    assert.equal(isValidConsent(rec(), {}, opts({ resource: "https://other.example/mcp" })), false);
  });
  test("동의 시각이 mcpRevokedAfter와 같으면 무효(부활 금지, 엄격한 >)", () => {
    const rec = { accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: T1 };
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: T1 }, opts()), false);
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: T1 - 1 }, opts()), true);
  });
  test("R: 재사용에서 now < consentedAt + 8h는 통과, now == consentedAt + 8h는 무효", () => {
    const rec = { accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: T1 };
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + CONSENT_REUSE_WINDOW_SECONDS - 1, forReuse: true })), true);
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + CONSENT_REUSE_WINDOW_SECONDS, forReuse: true })), false);
  });
  test("refresh 판정(forReuse=false)에는 R을 적용하지 않는다", () => {
    const rec = { accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: T1 };
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + CONSENT_REUSE_WINDOW_SECONDS + 3600, forReuse: false })), true);
  });
  test("mcpRevokedAfter 값이 숫자가 아니면 fail-closed로 무효", () => {
    const rec = { accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: T1 };
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: "1" }, opts()), false);
  });
});
