// RPL-448 Lane C 동의 기록 테스트 (PR #450 R1 M-01, MAJOR-01·02·03, MINOR-01 반영). 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
// 불변식: 연결 해제 이전의 동의는 다시 살아나지 않는다. 같은 시각은 거부한다. 해제 마커는 해제 + 10초다.
// 해제 기록은 80초 뒤 TTL로 사라지므로, 그 뒤 늦게 도착한 옛 동의는 신선도 조건(now − 70초)이 막는다.
// 테스트는 구현 상수를 import하지 않고 계약 값(10·80·70초)을 리터럴로 적는다. 값이 바뀌면 테스트가 먼저 깨져야 한다.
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
const SKEW = 10; // O-2: 해제 마커 = 해제 시각 + 10초
const DISCONNECT_TTL = 80; // 해제 기록 TTL = 해제 시각 + 80초
const FRESHNESS = 70; // 신선도: consentedAt > now − 70초

// 기본 OAuth 시계는 T1로 고정한다. 신선도 조건(now − 70초)이 모든 기존 동의 시각을 통과시키도록 한다.
function setup(now = () => T1) {
  const ddb = createFakeDynamo();
  const store = createConsentStore({ client: ddb.client, commands, tableName: TABLE, now });
  const rec = () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
  const consent = (consentedAt) => store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt });
  const disconnect = (disconnectedAt) => store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt });
  return { ddb, store, rec, consent, disconnect };
}
const opts = (over = {}) => ({ now: T1 + 60, accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", forReuse: false, ...over });

describe("M-01 연결 해제 이전의 동의는 되살아나지 않는다", () => {
  test("해제 후 과거 동의 기록은 거부되고, 저장된 해제 마커는 보존된다", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1);
    await disconnect(T1 + 100);
    const old = await consent(T1 + 50); // 해제 이전 시각의 동의 시도
    assert.deepEqual(old, { written: false, reason: "stale" });
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "해제 마커(해제 + 10초)는 그대로");
    assert.equal(rec().consentedAt, T1, "옛 동의도 그대로");
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
  test("같은 시각(consentedAt == 해제 마커)의 동의는 거부한다(엄격한 <)", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1);
    await disconnect(T1 + 100);
    assert.equal((await consent(T1 + 100 + SKEW)).written, false);
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });
  test("해제가 먼저 일어나고 기록이 없을 때 늦게 도착한 최초 동의는 거부한다", async () => {
    const { consent, disconnect, rec } = setup();
    assert.equal((await disconnect(T1 + 100)).disconnected, true, "기록이 없어도 마커를 만든다");
    assert.equal((await consent(T1 + 90)).written, false, "해제보다 이른 최초 동의는 거부");
    assert.equal((await consent(T1 + 100)).written, false, "같은 시각도 거부");
    assert.equal(rec().consentedAt, undefined, "거부된 동의는 아무것도 쓰지 않는다");
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });
  test("해제 뒤 새 명시적 재동의(해제 마커보다 뒤)는 성공하고 다시 유효하다", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1);
    await disconnect(T1 + 100);
    assert.deepEqual(await consent(T1 + 300), { written: true });
    assert.equal(rec().consentedAt, T1 + 300);
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "재동의가 해제 마커를 지우지 않는다");
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 400 })), true);
  });
  test("disconnectedAt 마커는 단조 증가만 한다(더 이른 해제는 무시하고 ttl도 바꾸지 않는다)", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal((await disconnect(T1 + 50)).disconnected, false);
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
    assert.equal(rec().ttl, T1 + 100 + DISCONNECT_TTL, "거부된 해제는 ttl을 쓰지 않는다");
    assert.equal((await disconnect(T1 + 200)).disconnected, true);
    assert.equal(rec().disconnectedAt, T1 + 200 + SKEW);
    assert.equal(rec().ttl, T1 + 200 + DISCONNECT_TTL);
  });
  test("같은 시각의 해제를 두 번 해도 두 번째는 거부된다(엄격한 <)", async () => {
    const { disconnect } = setup();
    assert.equal((await disconnect(T1 + 100)).disconnected, true);
    assert.deepEqual(await disconnect(T1 + 100), { disconnected: false, reason: "already_later" });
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
  test("거부 뒤에도 저장된 동의는 이전 값이고 그 동의로 새 grant 근거가 생기지 않는다", async () => {
    const { consent, rec, disconnect } = setup();
    await consent(T1);
    await disconnect(T1 + 100);
    await consent(T1 + 10); // 거부됨
    assert.equal(rec().consentedAt, T1);
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
});

describe("TTL: 새 명시 동의만 계산하고 해제는 80초 ttl로 덮어쓴다", () => {
  test("기록의 ttl은 consentedAt + 8h + 90일 + 10초다", async () => {
    const { consent, rec } = setup();
    await consent(T1);
    assert.equal(consentTtl(T1), T1 + 8 * 60 * 60 + 90 * DAY + 10);
    assert.equal(rec().ttl, consentTtl(T1));
  });
  test("해제는 ttl을 해제 시각 + 80초로 덮어쓴다(if_not_exists를 쓰지 않는다)", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1);
    assert.equal(rec().ttl, consentTtl(T1), "해제 전 ttl은 8시간 기준이다");
    await disconnect(T1 + 100);
    assert.equal(rec().ttl, T1 + 100 + DISCONNECT_TTL, "해제 뒤 ttl은 80초 기준이다");
  });
  test("거부된 동의는 기존 ttl을 바꾸지 않는다", async () => {
    const { consent, rec, disconnect } = setup();
    await consent(T1);
    const before = rec().ttl;
    assert.equal((await consent(T1 - 5)).written, false);
    assert.equal(rec().ttl, before);
    await disconnect(T1 + 100);
    assert.equal((await consent(T1 + 50)).written, false);
    assert.equal(rec().ttl, T1 + 100 + DISCONNECT_TTL, "거부된 동의는 해제 ttl을 되돌리지 않는다");
  });
  test("재사용 판정(isValidConsent)은 기록을 바꾸지 않는다", async () => {
    const { consent, rec } = setup();
    await consent(T1);
    const before = JSON.stringify(rec());
    isValidConsent(rec(), {}, opts({ now: T1 + 10, forReuse: true }));
    assert.equal(JSON.stringify(rec()), before);
  });
  test("연결 해제 기록에는 consentedAt이 없고 판정에서 무효다", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal(rec().consentedAt, undefined);
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
});

describe("기록 규칙과 삭제 금지", () => {
  test("삭제 경로가 없다: 모듈 객체에 delete가 없고 DeleteCommand·PutCommand를 쓰지 않는다", async () => {
    const { ddb, store, consent, disconnect } = setup();
    assert.equal(typeof store.delete, "undefined");
    await consent(T1);
    await disconnect(T1 + 5);
    assert.ok(!ddb.client.calls.includes("DeleteCommand"));
    assert.ok(!ddb.client.calls.includes("PutCommand"), "기록은 UpdateItem으로 쓴다");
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

// 기록 호출을 모두 가로채 명령 종류를 남긴다(MINOR-01 검사용).
function setupRecorded(now = () => T1) {
  const ddb = createFakeDynamo();
  const sent = [];
  const wrapped = { send: async (cmd) => { sent.push(cmd); return ddb.client.send(cmd); } };
  const store = createConsentStore({ client: wrapped, commands, tableName: TABLE, now });
  return { ddb, store, sent, rec: () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }) };
}

describe("MAJOR-02 새 동의는 같은 UpdateItem에서 consentedAt과 ttl을 함께 쓰고 해제 마커는 보존한다", () => {
  test("최초 동의: consentedAt과 ttl(consentedAt+8h+90일+10초)이 기록되고 해제 마커는 없다", async () => {
    const { consent, rec } = setup();
    assert.deepEqual(await consent(T1), { written: true });
    assert.equal(rec().consentedAt, T1);
    assert.equal(rec().ttl, consentTtl(T1));
    assert.equal(rec().disconnectedAt, undefined);
  });
  test("동의 갱신: 더 늦은 동의가 consentedAt과 ttl을 모두 새 값으로 바꾼다", async () => {
    const { consent, rec } = setup();
    await consent(T1);
    assert.deepEqual(await consent(T1 + 500), { written: true });
    assert.equal(rec().consentedAt, T1 + 500);
    assert.equal(rec().ttl, consentTtl(T1 + 500), "ttl이 옛 동의 값에 남아 있으면 안 된다");
  });
  test("해제 후 재동의: ttl은 새 8시간 기준으로 바뀌고 해제 마커는 남는다", async () => {
    const { consent, disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal(rec().ttl, T1 + 100 + DISCONNECT_TTL);
    assert.deepEqual(await consent(T1 + 300), { written: true });
    assert.equal(rec().consentedAt, T1 + 300);
    assert.equal(rec().ttl, consentTtl(T1 + 300));
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "해제 마커는 남는다");
  });
});

describe("MAJOR-03 시계 오차: 해제 마커는 해제 시각 + 10초다", () => {
  test("경계: 해제 마커(해제+10) 이하의 동의는 거부하고 +11은 허용한다", async () => {
    const { consent, disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal((await consent(T1 + 110)).written, false, "해제 + 10초는 거부");
    assert.equal(rec().consentedAt, undefined);
    assert.deepEqual(await consent(T1 + 111), { written: true }, "해제 + 11초는 허용");
  });
  test("경계 판정: 저장된 기록에서 consentedAt이 해제+10이면 무효, 해제+11이면 유효", () => {
    const at = (consentedAt) => ({ accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt, disconnectedAt: T1 + 100 + SKEW });
    assert.equal(isValidConsent(at(T1 + 110), {}, opts()), false);
    assert.equal(isValidConsent(at(T1 + 111), {}, opts()), true);
  });
  test("Core 시계가 최대 10초 앞선 경우: 실제로 해제 전에 한 동의(Core 기준 해제+5)는 거부된다", async () => {
    // 실제 순서: 동의(실제 T1+95, Core 시계로 T1+105) → 해제(OAuth 시계 T1+100).
    const { consent, disconnect, rec } = setup();
    assert.deepEqual(await consent(T1 + 105), { written: true }, "해제 전에 기록된 동의");
    await disconnect(T1 + 100);
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false, "해제 이전 동의로 판정되어야 한다");
    assert.equal((await consent(T1 + 105)).written, false, "같은 값으로 다시 쓰는 것도 거부");
  });
});

describe("MAJOR-01 해제 기록은 80초 뒤 사라지므로 옛 동의는 신선도 조건(now − 70초)이 막는다", () => {
  test("해제 후 80초 TTL이 지나 기록이 없어진 뒤 늦게 도착한 옛 동의는 거부된다", async () => {
    // 기록이 사라진 상태를 새 가짜 DB로 재현한다. 해제 시각 T1+100, 지금은 T1+200(해제 + 100초).
    const { consent } = setup(() => T1 + 200);
    const r = await consent(T1 + 50);
    assert.deepEqual(r, { written: false, reason: "stale" });
  });
  test("신선도 경계(±1초): consentedAt == now − 70은 거부, now − 69는 허용", async () => {
    const { consent } = setup(() => T1 + 200);
    assert.equal((await consent(T1 + 200 - FRESHNESS)).written, false, "now − 70 정확히는 거부");
    assert.deepEqual(await consent(T1 + 200 - FRESHNESS + 1), { written: true }, "now − 69는 허용");
  });
  test("신선도 실패는 아무 명령도 보내지 않는다(함수 안에서 먼저 거부)", async () => {
    const { store, sent } = setupRecorded(() => T1 + 200);
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 200 - FRESHNESS });
    assert.deepEqual(r, { written: false, reason: "stale" });
    assert.equal(sent.length, 0);
  });
  test("해제 기록 ttl은 해제 시각 + 80초이고, 해제 자체는 신선도 검사를 받지 않는다", async () => {
    const { disconnect, rec } = setup(() => T1 + 9999);
    assert.deepEqual(await disconnect(T1 + 100), { disconnected: true });
    assert.equal(rec().ttl, T1 + 100 + DISCONNECT_TTL);
  });
});

describe("MINOR-01 동의 저장소는 Put·Delete·조건 없는 Update를 쓰지 않는다", () => {
  test("record·disconnect·거부 경로의 모든 쓰기 명령은 ConditionExpression을 가진 UpdateCommand다", async () => {
    const { store, sent } = setupRecorded();
    const args = { accountId: ACC, clientId: CLI, resource: RES };
    await store.record({ ...args, consentedAt: T1 });
    await store.record({ ...args, consentedAt: T1 - 1 }); // 거부 경로(단조 증가)
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 50 }); // 거부 경로
    await store.get({ accountId: ACC, clientId: CLI });
    const writes = sent.filter((c) => !(c instanceof commands.GetCommand));
    assert.equal(writes.length, 4);
    for (const c of writes) {
      assert.ok(c instanceof commands.UpdateCommand, `쓰기 명령은 UpdateCommand여야 한다: ${c.constructor.name}`);
      assert.equal(typeof c.input.ConditionExpression, "string");
      assert.notEqual(c.input.ConditionExpression.trim(), "");
    }
    assert.equal(sent.filter((c) => c instanceof commands.PutCommand || c instanceof commands.DeleteCommand).length, 0);
  });
});
