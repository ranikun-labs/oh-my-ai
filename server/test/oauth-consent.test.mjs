// RPL-448 Lane C 동의 기록 테스트 (PR #450 R1 M-01, MAJOR-01·02·03, MINOR-01, 정합화 반영). 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
// 기준 계약: harness-foundation-docs PR #98 HEAD 9be326f42a5602813630777e59ca20b029c4c40d, §10.2(f)(h)(i)(k)와 §10.2.a 전이표 S1–S7.
// 테스트 이름의 Sn은 §10.2.a 전이표의 번호다. 모듈 수준에서 재현할 수 없는 항목은 테스트를 만들지 않고 보고에서 NOT_RUN으로 남긴다.
// 테스트는 구현 상수를 import하지 않고 계약 값을 리터럴로 적는다(O-2 10초, 보관 8h+90d+10s, 신선도 70초, 재사용 8시간).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CONSENT_RETENTION_SECONDS, CONSENT_REUSE_WINDOW_SECONDS, consentKey, consentTtl, createConsentStore, isValidConsent,
} from "../oauth/consent-store.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const TABLE = "test-oauth-state";
const DAY = 24 * 60 * 60;
const ACC = "acct-c";
const CLI = "claude-client";
const RES = "https://mcp.example.test/mcp";
const T1 = 1_000_000;
const SKEW = 10; // O-2: 해제 마커 = 해제 시각 + 10초
const RET = 8 * 60 * 60 + 90 * DAY + 10; // 보관 기간: 기록 ttl·해제 ttl = 기준 시각 + 8h + 90일 + 10초
const FRESHNESS = 70; // 신선도: consentedAt > now − 70초
const LAMBDA_MAX = 900; // Lambda 최대 실행 시간(초). 쓰기 지연 상한의 한 축이다.
// 해제 ttl 하한 = 해제 시각 + 80초 + W. W는 계약 확정 전 임시값 1200초다(Owner 2026-12-14).
const W = 1200;
const FLOOR_OFF = 80 + W;
const REUSE = 8 * 60 * 60; // 재사용 상한 8시간

// 기본 OAuth 시계는 T1로 고정한다. 신선도 조건(now − 70초)이 모든 기존 동의 시각을 통과시키도록 한다.
function setup(now = () => T1) {
  const ddb = createFakeDynamo();
  const store = createConsentStore({ client: ddb.client, commands, tableName: TABLE, now });
  const rec = () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
  // 같은 consentedAt이면 같은 ref를 쓴다(같은 시도). 다른 시도를 흉내 내려면 ref를 넘긴다.
  const consent = (consentedAt, ref = `ref-${consentedAt}`) => store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt, consentRef: ref });
  const disconnect = (disconnectedAt) => store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt });
  return { ddb, store, rec, consent, disconnect };
}
const opts = (over = {}) => ({ now: T1 + 60, accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", forReuse: false, ...over });
const storedRecord = (over) => ({ accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", ...over });

// TTL 만료 흉내: ttl이 지난 항목을 지운다(가짜 DynamoDB는 TTL을 자동으로 지우지 않는다).
function sweepExpired(ddb, clock) {
  const key = { pk: consentKey(ACC, CLI) };
  const r = ddb.rawGet(TABLE, key);
  if (r && typeof r.ttl === "number" && r.ttl <= clock()) ddb.rawDelete(TABLE, key);
}

// 기록 호출을 모두 가로채 명령 종류를 남긴다.
function setupRecorded(now = () => T1) {
  const ddb = createFakeDynamo();
  const sent = [];
  const wrapped = { send: async (cmd) => { sent.push(cmd); return ddb.client.send(cmd); } };
  const store = createConsentStore({ client: wrapped, commands, tableName: TABLE, now });
  return { ddb, store, sent, rec: () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }) };
}

// 장애 주입 클라이언트. 쓰기는 적용 전 실패, 적용 뒤 타임아웃, 읽기 실패를 흉내 낸다.
function faultyClient(ddb, { failBeforeApply = false, applyThenTimeout = false, failReads = false }) {
  return {
    send: async (cmd) => {
      if (cmd instanceof commands.GetCommand) {
        if (failReads) throw Object.assign(new Error("read down"), { name: "ServiceUnavailable" });
        return ddb.client.send(cmd);
      }
      if (cmd instanceof commands.UpdateCommand) {
        if (failBeforeApply) throw Object.assign(new Error("timeout before apply"), { name: "TimeoutError" });
        const out = await ddb.client.send(cmd);
        if (applyThenTimeout) throw Object.assign(new Error("timeout after apply"), { name: "TimeoutError" });
        return out;
      }
      return ddb.client.send(cmd);
    },
  };
}

describe("M-01 · S4 · S6 연결 해제 이전의 동의는 되살아나지 않는다", () => {
  test("해제 후 과거 동의 기록은 거부되고, 저장된 해제 마커는 보존된다", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1, "a");
    await disconnect(T1 + 100);
    const old = await consent(T1 + 50, "old"); // 해제 이전 시각의 동의 시도
    assert.deepEqual(old, { written: false, reason: "stale" });
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "해제 마커(해제 + 10초)는 그대로");
    assert.equal(rec().consentedAt, T1, "옛 동의도 그대로");
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
  test("같은 시각(consentedAt == 해제 마커)의 동의는 거부한다(엄격한 <)", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1, "a");
    await disconnect(T1 + 100);
    assert.deepEqual(await consent(T1 + 100 + SKEW, "same"), { written: false, reason: "stale" });
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });
  test("해제가 먼저 일어나고 기록이 없을 때 늦게 도착한 최초 동의는 거부한다", async () => {
    const { consent, disconnect, rec } = setup();
    assert.deepEqual(await disconnect(T1 + 100), { markerOk: true, markerWritten: true }, "기록이 없어도 마커를 만든다");
    assert.equal((await consent(T1 + 90, "early")).written, false, "해제보다 이른 최초 동의는 거부");
    assert.equal((await consent(T1 + 100, "same")).written, false, "같은 시각도 거부");
    assert.equal(rec().consentedAt, undefined, "거부된 동의는 아무것도 쓰지 않는다");
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });
  test("S6: 해제 뒤 새 명시적 재동의(해제 마커보다 뒤)는 성공하고 다시 유효하다", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1, "a");
    await disconnect(T1 + 100);
    assert.deepEqual(await consent(T1 + 300, "b"), { written: true, idempotent: false });
    assert.equal(rec().consentedAt, T1 + 300);
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "재동의가 해제 마커를 지우지 않는다");
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 400 })), true);
  });
  test("S4 반복 해제: 마커와 ttl은 늘어나기만 하고 줄지 않는다(거부된 해제는 아무것도 바꾸지 않는다)", async () => {
    const { disconnect, rec } = setup();
    assert.deepEqual(await disconnect(T1 + 100), { markerOk: true, markerWritten: true });
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
    assert.equal(rec().ttl, T1 + 100 + FLOOR_OFF);
    assert.deepEqual(await disconnect(T1 + 50), { markerOk: true, markerWritten: false }, "더 이른 해제는 멱등 성공이지만 아무것도 쓰지 않는다");
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "거부된 해제는 마커를 줄이지 않는다");
    assert.equal(rec().ttl, T1 + 100 + FLOOR_OFF, "거부된 해제는 ttl을 줄이지 않는다");
    assert.deepEqual(await disconnect(T1 + 200), { markerOk: true, markerWritten: true });
    assert.equal(rec().disconnectedAt, T1 + 200 + SKEW);
    assert.equal(rec().ttl, T1 + 200 + FLOOR_OFF);
  });
  test("S4 연속 해제: 같은 시각의 두 번째 해제는 멱등 성공이다(엄격한 <)", async () => {
    const { disconnect } = setup();
    assert.deepEqual(await disconnect(T1 + 100), { markerOk: true, markerWritten: true });
    assert.deepEqual(await disconnect(T1 + 100), { markerOk: true, markerWritten: false });
  });
});

describe("written:false를 새 동의로 오인하지 않는다 · S2 재조회", () => {
  test("다른 시도(다른 consentRef)가 같은 consentedAt을 쓰려 하면 실제 실패(stale)다", async () => {
    const { consent } = setup();
    await consent(T1, "a");
    const other = await consent(T1, "b");
    assert.equal(other.written, false);
    assert.equal(other.reason, "stale");
    assert.equal("recorded" in other, false);
  });
  test("S2 재조회: 같은 시도(같은 consentRef·consentedAt)를 다시 보내면 멱등 성공이다", async () => {
    const { consent } = setup();
    await consent(T1, "a");
    assert.deepEqual(await consent(T1, "a"), { written: true, idempotent: true });
  });
  test("거부 뒤에도 저장된 동의는 이전 값이고 그 동의로 새 grant 근거가 생기지 않는다", async () => {
    const { consent, rec, disconnect } = setup();
    await consent(T1, "a");
    await disconnect(T1 + 100);
    await consent(T1 + 10, "late"); // 거부됨
    assert.equal(rec().consentedAt, T1);
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
});

describe("TTL: 새 동의와 해제 마커는 모두 8시간 + 90일 + 10초 기준이다", () => {
  test("기록의 ttl은 consentedAt + 8h + 90일 + 10초다", async () => {
    const { consent, rec } = setup();
    await consent(T1, "a");
    assert.equal(consentTtl(T1), T1 + 8 * 60 * 60 + 90 * DAY + 10);
    assert.equal(rec().ttl, consentTtl(T1));
  });
  test("해제 마커의 ttl 하한은 해제 시각 + 80초 + W다(기록이 없으면 하한이 그대로 쓰인다)", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal(rec().ttl, T1 + 100 + FLOOR_OFF);
    assert.ok(rec().ttl - (T1 + 100) >= LAMBDA_MAX + 80, "하한은 Lambda 최대 실행 시간보다 길다");
  });
  test("거부된 동의는 기존 ttl을 바꾸지 않는다", async () => {
    const { consent, rec, disconnect } = setup();
    await consent(T1, "a");
    const before = rec().ttl;
    assert.equal((await consent(T1 - 5, "older")).written, false);
    assert.equal(rec().ttl, before);
    await disconnect(T1 + 100);
    assert.equal((await consent(T1 + 50, "x")).written, false);
    assert.equal(rec().ttl, before, "거부된 동의는 ttl을 바꾸지 않는다(해제 하한이 기존 ttl보다 작아 기존 값이 유지된다)");
  });
  test("재사용 판정(isValidConsent)은 기록을 바꾸지 않는다", async () => {
    const { consent, rec } = setup();
    await consent(T1, "a");
    const before = JSON.stringify(rec());
    isValidConsent(rec(), {}, opts({ now: T1 + 10, forReuse: true }));
    assert.equal(JSON.stringify(rec()), before);
  });
  test("연결 해제 기록에는 consentedAt이 없고 판정에서 무효다(S1 tombstone)", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal(rec().consentedAt, undefined);
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
  });
});

describe("S7 · 동의 기록 ttl: 동의(f)의 ttl 규칙은 그대로다", () => {
  test("S7: consentTtl은 consentedAt + 8h + 90일 + 10초이고 해제 하한과 무관하다", () => {
    assert.equal(consentTtl(T1), T1 + CONSENT_RETENTION_SECONDS);
    assert.equal(CONSENT_RETENTION_SECONDS, 8 * 60 * 60 + 90 * DAY + 10);
  });
});

describe("해제 ttl = max(기존 ttl, 해제 + 80초 + W) · 1차 원자 쓰기와 2차 경로 (Owner 2026-12-14)", () => {
  test("기존 ttl이 하한보다 크면 ttl은 그대로 두고 마커만 기록된다", async () => {
    const { store, sent, rec } = setupRecorded();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" });
    const before = rec().ttl;
    assert.ok(before > T1 + 100 + FLOOR_OFF, "전제: 기존 ttl이 하한보다 크다");
    sent.length = 0;
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    assert.equal(rec().ttl, before, "기존 ttl이 더 크면 줄이지도 바꾸지도 않는다");
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });
  test("기존 ttl이 하한보다 작거나 기록이 없으면 ttl = 해제 + 80초 + W다", async () => {
    const none = setup();
    await none.disconnect(T1 + 100);
    assert.equal(none.rec().ttl, T1 + 100 + FLOOR_OFF, "기록 없음");

    const small = setup();
    small.ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + 500 });
    await small.disconnect(T1 + 100);
    assert.equal(small.rec().ttl, T1 + 100 + FLOOR_OFF, "기존 ttl(T1+500)이 하한보다 작으면 하한으로 올린다");
  });
  test("1차 조건 실패 뒤 2차 경로: 1차(원자 쓰기) 실패 → 재조회 → 마커만 쓰는 2차, 기존 ttl은 건드리지 않는다", async () => {
    const { store, sent, rec } = setupRecorded();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" });
    sent.length = 0;
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 });
    const updates = sent.filter((c) => c instanceof commands.UpdateCommand);
    const reads = sent.filter((c) => c instanceof commands.GetCommand);
    assert.equal(updates.length, 2, "1차 실패 + 2차 쓰기 두 번");
    assert.equal(reads.length, 1, "1차 실패 뒤 재조회 한 번");
    assert.equal(updates[1].input.UpdateExpression, "SET #dc = :d", "2차는 마커만 쓴다");
    assert.ok(rec().ttl > T1 + 100 + FLOOR_OFF, "ttl은 하한 이상으로 남는다");
  });
  test("1차 마커 조건 실패는 멱등: 그 사이 더 늦은 마커가 있으면 마커와 ttl을 건드리지 않는다", async () => {
    const ddb = createFakeDynamo();
    const other = createConsentStore({ client: ddb.client, commands, tableName: TABLE, now: () => T1 });
    const store = createConsentStore({
      client: {
        send: async (cmd) => {
          if (cmd instanceof commands.UpdateCommand && cmd.input.ExpressionAttributeValues?.[":d"] === T1 + 100 + SKEW) {
            await other.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 200 });
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      now: () => T1,
    });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: false });
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(rec.disconnectedAt, T1 + 200 + SKEW, "더 늦은 마커가 남는다");
    assert.equal(rec.ttl, T1 + 200 + FLOOR_OFF);
  });
  test("[경쟁] 해제와 동의 갱신: 두 순서 모두 최종 동의는 유효하고 ttl은 하한 이상이다", async () => {
    // 순서 A: 해제 → 재동의(동의가 해제보다 늦어 유효).
    const a = setup(() => T1 + 300);
    await a.disconnect(T1 + 100);
    assert.deepEqual(await a.consent(T1 + 300, "b"), { written: true, idempotent: false });
    // 순서 B: 재동의 → 해제(해제 마커가 동의보다 이르므로 동의는 유효). 1차는 ttl 때문에 실패, 2차는 마커만 쓴다.
    const b = setup(() => T1 + 300);
    await b.consent(T1 + 300, "b");
    assert.deepEqual(await b.disconnect(T1 + 100), { markerOk: true, markerWritten: true });
    for (const { rec } of [a, b]) {
      assert.equal(rec().consentedAt, T1 + 300);
      assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
      assert.ok(rec().ttl >= T1 + 100 + FLOOR_OFF, "ttl은 하한 이상");
      assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 400, forReuse: true })), true);
    }
  });
  test("반복 해제와 같은 요청 재전송: ttl과 마커가 줄지 않고, 시각이 지난 뒤에도 ttl ≤ now + 80초 + W를 넘지 않는다", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    const ttl = rec().ttl;
    for (let i = 0; i < 3; i += 1) await disconnect(T1 + 100); // 같은 요청 재전송
    assert.equal(rec().ttl, ttl, "같은 요청 재전송은 ttl을 바꾸지 않는다");
    await disconnect(T1 + 300);
    await disconnect(T1 + 200); // 늦게 도착한 옛 요청
    assert.equal(rec().disconnectedAt, T1 + 300 + SKEW, "옛 요청은 마커를 줄이지 않는다");
    assert.ok(rec().ttl <= (T1 + 300) + 80 + W, "ttl은 마지막 해제 시각 + 80초 + W를 넘지 않는다(무한 연장 없음)");
    assert.equal(rec().ttl, T1 + 300 + FLOOR_OFF);
  });
  test("[범위 밖] 쓰기 지연이 W를 넘는 경우는 계약이 다룬다. 모듈이 보장하는 것은 하한 시각까지다", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal(rec().ttl, T1 + 100 + 80 + W, "보장 구간의 끝은 해제 + 80초 + W다");
  });
});

describe("쓰기 지연: W보다 짧으면 해제 전 동의는 계속 거부된다", () => {
  // 신선도 검사(now0 = T1+96) 뒤 쓰기 직전에 해제(T1+100)가 적용되고, 지연 delay초가 지난 뒤 옛 동의(T1+95)를 쓴다.
  async function staleAfterDelay(delay) {
    const ddb = createFakeDynamo();
    let clock = T1 + 96;
    const other = createConsentStore({ client: ddb.client, commands, tableName: TABLE, now: () => clock });
    const store = createConsentStore({
      client: {
        send: async (cmd) => {
          if (cmd instanceof commands.UpdateCommand && cmd.input.ExpressionAttributeValues?.[":new"] === T1 + 95) {
            await other.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 });
            clock = T1 + 96 + delay;
            sweepExpired(ddb, () => clock);
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      now: () => clock,
    });
    return store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 95, consentRef: "d" + delay });
  }
  for (const delay of [81, 300, FLOOR_OFF - 1]) {
    test("지연 " + delay + "초: 옛 동의는 거부된다", async () => {
      assert.deepEqual(await staleAfterDelay(delay), { written: false, reason: "stale" });
    });
  }
});

describe("기록 규칙과 삭제 금지 · S2 (UpdateItem 1회, 삭제 없음)", () => {
  test("S2: 삭제 경로가 없다. 모듈 객체에 delete가 없고 DeleteCommand·PutCommand를 쓰지 않는다", async () => {
    const { ddb, store, consent, disconnect } = setup();
    assert.equal(typeof store.delete, "undefined");
    await consent(T1, "a");
    await disconnect(T1 + 5);
    assert.ok(!ddb.client.calls.includes("DeleteCommand"));
    assert.ok(!ddb.client.calls.includes("PutCommand"), "기록은 UpdateItem으로 쓴다");
  });
  test("키는 계정과 클라이언트를 함께 쓴다. 구분자 '#'이 들어간 값은 거부한다(키 충돌 방지)", () => {
    assert.equal(consentKey(ACC, CLI), `Consent#${ACC}#${CLI}`);
    assert.throws(() => consentKey("a#b", "c"));
    assert.throws(() => consentKey("a", "b#c"));
  });
  test("S2: consentRef가 없으면 기록을 시작하지 않는다(멱등 판정 근거가 없다)", async () => {
    const { store } = setup();
    await assert.rejects(store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "" }), /consentRef/);
  });
});

describe("유효 조건: 계정·클라이언트·리소스·scope, 회수, R(8시간)", () => {
  test("C-6: 다른 client 또는 다른 account는 무효", async () => {
    const { consent, rec } = setup();
    await consent(T1, "a");
    assert.equal(isValidConsent(rec(), {}, opts({ clientId: "other" })), false);
    assert.equal(isValidConsent(rec(), {}, opts({ accountId: "other" })), false);
    assert.equal(isValidConsent(rec(), {}, opts()), true);
  });
  test("C-7: 저장된 scope는 mcp:read만이고 mcp:write나 두 scope를 한꺼번에 요청하면 무효", async () => {
    const { consent, rec } = setup();
    await consent(T1, "a");
    assert.equal(isValidConsent(rec(), {}, opts({ scope: "mcp:write" })), false);
    assert.equal(isValidConsent(rec(), {}, opts({ scope: "mcp:read mcp:write" })), false);
    assert.equal(isValidConsent(rec(), {}, opts({ resource: "https://other.example/mcp" })), false);
  });
  test("동의 시각이 mcpRevokedAfter와 같으면 무효(부활 금지, 엄격한 >)", () => {
    const rec = storedRecord({ consentedAt: T1 });
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: T1 }, opts()), false);
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: T1 - 1 }, opts()), true);
  });
  test("R: 재사용에서 now < consentedAt + 8h는 통과, now == consentedAt + 8h는 무효", () => {
    const rec = storedRecord({ consentedAt: T1 });
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + REUSE - 1, forReuse: true })), true);
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + REUSE, forReuse: true })), false);
  });
  test("refresh 판정(forReuse=false)에는 R을 적용하지 않는다", () => {
    const rec = storedRecord({ consentedAt: T1 });
    assert.equal(isValidConsent(rec, {}, opts({ now: T1 + REUSE + 3600, forReuse: false })), true);
  });
  test("mcpRevokedAfter 값이 숫자가 아니면 fail-closed로 무효", () => {
    const rec = storedRecord({ consentedAt: T1 });
    assert.equal(isValidConsent(rec, { mcpRevokedAfter: "1" }, opts()), false);
  });
});

describe("MAJOR-02 · S2 · S6 새 동의는 같은 UpdateItem에서 consentedAt·ttl·consentRef를 쓰고 해제 마커는 보존한다", () => {
  test("S2 최초 동의: consentedAt과 ttl이 기록되고 해제 마커는 없다", async () => {
    const { consent, rec } = setup();
    assert.deepEqual(await consent(T1, "a"), { written: true, idempotent: false });
    assert.equal(rec().consentedAt, T1);
    assert.equal(rec().ttl, consentTtl(T1));
    assert.equal(rec().consentRef, "a");
    assert.equal(rec().disconnectedAt, undefined);
  });
  test("S2 동의 갱신: 더 늦은 동의가 consentedAt·ttl·consentRef를 모두 새 값으로 바꾼다", async () => {
    const { consent, rec } = setup();
    await consent(T1, "a");
    assert.deepEqual(await consent(T1 + 500, "b"), { written: true, idempotent: false });
    assert.equal(rec().consentedAt, T1 + 500);
    assert.equal(rec().ttl, consentTtl(T1 + 500), "ttl이 옛 동의 값에 남아 있으면 안 된다");
    assert.equal(rec().consentRef, "b");
  });
  test("S6 해제 후 재동의: 재동의 ttl은 해제 마커 ttl 이상이고, 해제 마커는 남는다", async () => {
    const { consent, disconnect, rec } = setup();
    await disconnect(T1 + 100);
    const markerTtl = rec().ttl;
    assert.deepEqual(await consent(T1 + 300, "r"), { written: true, idempotent: false });
    assert.equal(rec().consentedAt, T1 + 300);
    assert.equal(rec().ttl, consentTtl(T1 + 300));
    assert.ok(rec().ttl >= markerTtl, "재동의 뒤 ttl이 마커 ttl보다 짧아지면 안 된다");
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "해제 마커는 남는다");
  });
});

describe("MAJOR-03 · S3 · S6 시계 오차: 해제 마커는 해제 시각 + 10초다", () => {
  test("S6 경계: 해제 마커(해제+10) 이하의 동의는 거부하고 +11은 허용한다", async () => {
    const { consent, disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal((await consent(T1 + 110, "x")).written, false, "해제 + 10초는 거부");
    assert.equal(rec().consentedAt, undefined);
    assert.deepEqual(await consent(T1 + 111, "y"), { written: true, idempotent: false }, "해제 + 11초는 허용");
  });
  test("경계 판정: 저장된 해제 마커가 해제+10이면 consentedAt 해제+10은 무효, 해제+11은 유효", () => {
    const at = (consentedAt) => storedRecord({ consentedAt, disconnectedAt: T1 + 100 + SKEW });
    assert.equal(isValidConsent(at(T1 + 110), {}, opts()), false);
    assert.equal(isValidConsent(at(T1 + 111), {}, opts()), true);
  });
  test("이중 적용 없음: 저장된 마커 값(해제+10)을 판정이 그대로 쓴다(해제+20이 되지 않는다)", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "저장 시 한 번만 더한다");
    assert.equal(isValidConsent(storedRecord({ consentedAt: T1 + 111, disconnectedAt: rec().disconnectedAt }), {}, opts()), true);
    assert.equal(isValidConsent(storedRecord({ consentedAt: T1 + 120, disconnectedAt: rec().disconnectedAt }), {}, opts()), true);
  });
  test("Core 시계가 최대 10초 앞선 경우: 실제로 해제 전에 한 동의(Core 기준 해제+5)는 거부된다", async () => {
    // 실제 순서: 동의(실제 T1+95, Core 시계로 T1+105) → 해제(OAuth 시계 T1+100).
    const { consent, disconnect, rec } = setup();
    assert.deepEqual(await consent(T1 + 105, "pre"), { written: true, idempotent: false }, "해제 전에 기록된 동의");
    await disconnect(T1 + 100);
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false, "해제 이전 동의로 판정되어야 한다");
    // 같은 시도를 다시 보내도 마커(T1+110)가 동의(T1+105)보다 늦어 적용 상태가 아니므로 실제 실패다.
    assert.deepEqual(await consent(T1 + 105, "pre"), { written: false, reason: "stale" });
  });
});

describe("S2 · S7 지연 쓰기와 재시도(계약 (f) 쓰기 지연, (i) 재조회)", () => {
  test("S7 신선도 검사를 통과한 뒤 쓰기가 81초 이상 지연되어도 해제 전 동의는 거부된다", async () => {
    // 실제 순서: 신선도 검사(now0 = T1+96, 동의 T1+95는 통과) → 그 사이 해제(T1+100) → 쓰기는 T1+190에 실행.
    // 해제 기록의 보관 기간이 짧았다면 이 시점에 항목이 사라질 수 있다. 보관 기간이 길어 마커가 남는다.
    const ddb = createFakeDynamo();
    let clock = T1 + 96;
    const other = createConsentStore({ client: ddb.client, commands, tableName: TABLE, now: () => clock });
    const store = createConsentStore({
      client: {
        send: async (cmd) => {
          if (cmd instanceof commands.UpdateCommand && cmd.input.ExpressionAttributeValues?.[":new"] === T1 + 95) {
            await other.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 });
            clock = T1 + 190;
            sweepExpired(ddb, () => clock);
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      now: () => clock,
    });
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 95, consentRef: "late" });
    assert.deepEqual(r, { written: false, reason: "stale" });
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(rec?.consentedAt, undefined, "옛 동의는 기록되지 않는다");
    assert.equal(rec?.disconnectedAt, T1 + 100 + SKEW, "해제 마커는 살아 있다");
  });
  test("S7 SDK 재시도로 300초가 지나도 해제 마커가 남아 옛 동의는 거부된다", async () => {
    const ddb = createFakeDynamo();
    let clock = T1 + 96;
    const other = createConsentStore({ client: ddb.client, commands, tableName: TABLE, now: () => clock });
    const store = createConsentStore({
      client: {
        send: async (cmd) => {
          if (cmd instanceof commands.UpdateCommand && cmd.input.ExpressionAttributeValues?.[":new"] === T1 + 95) {
            await other.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 });
            clock = T1 + 396; // 재시도 백오프 등으로 300초 경과
            sweepExpired(ddb, () => clock);
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      now: () => clock,
    });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 95, consentRef: "retry" }), { written: false, reason: "stale" });
  });
  test("S2 타임아웃 뒤에도 쓰기가 적용되었으면 재조회로 멱등 성공이다", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ client: faultyClient(ddb, { applyThenTimeout: true }), commands, tableName: TABLE, now: () => T1 });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "t1" }), { written: true, idempotent: true });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).consentedAt, T1);
  });
  test("S2 타임아웃이 적용 전에 났고 재조회에도 없으면 실제 실패(write_unknown)다", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ client: faultyClient(ddb, { failBeforeApply: true }), commands, tableName: TABLE, now: () => T1 });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "t2" }), { written: false, reason: "write_unknown" });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined);
  });
  test("S2 재조회 자체가 실패하면 실제 실패(read_failed)다. fail-closed", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ client: faultyClient(ddb, { applyThenTimeout: true, failReads: true }), commands, tableName: TABLE, now: () => T1 });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "t3" }), { written: false, reason: "read_failed" });
  });
  test("S2 재조회: 같은 consentedAt이라도 consentRef가 다르면 실제 실패(stale)다", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ client: ddb.client, commands, tableName: TABLE, now: () => T1 });
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "winner" });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "loser" }), { written: false, reason: "stale" });
  });
});

describe("S4 · S3 경쟁: 해제와 동의·Grant 발급", () => {
  test("S4 경쟁(동의 먼저 적용): 해제가 뒤에 적용되면 동의는 무효가 된다", async () => {
    const { consent, disconnect, rec } = setup(() => T1 + 110);
    assert.equal((await consent(T1 + 105, "race")).written, true);
    assert.deepEqual(await disconnect(T1 + 100), { markerOk: true, markerWritten: true });
    assert.equal(isValidConsent(rec(), {}, opts({ now: T1 + 200 })), false);
    assert.equal(rec().disconnectedAt, T1 + 110, "마커는 해제 + 10초로 남는다");
  });
  test("S4 경쟁(해제 먼저 적용): 해제 뒤 같은 동의는 거부되고 기록이 남지 않는다", async () => {
    const { consent, disconnect, rec } = setup(() => T1 + 110);
    await disconnect(T1 + 100);
    assert.deepEqual(await consent(T1 + 105, "race"), { written: false, reason: "stale" });
    assert.equal(rec().consentedAt, undefined);
  });
  test("S3 Grant ConditionCheck: 동의가 없으면 취소된다", async () => {
    const { ddb, store } = setup();
    await assert.rejects(
      ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [store.grantConditionCheck({ accountId: ACC, clientId: CLI })] })),
      (err) => err.name === "TransactionCanceledException",
    );
  });
  test("S3 Grant ConditionCheck: 8시간 경계(now − 8h)는 거부하고 +1초는 통과한다", async () => {
    const ddb = createFakeDynamo();
    const at = (now) => createConsentStore({ client: ddb.client, commands, tableName: TABLE, now: () => now });
    await at(T1).record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "g" });
    const check = (now) => ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [at(now).grantConditionCheck({ accountId: ACC, clientId: CLI })] }));
    await assert.rejects(check(T1 + REUSE), (err) => err.name === "TransactionCanceledException", "consentedAt == now − 8h는 거부");
    await check(T1 + REUSE - 1); // now − 8h + 1초: consentedAt > now − 8h, 통과
  });
  test("S3 Grant ConditionCheck: 해제 마커가 consentedAt보다 늦으면 취소된다(해제 뒤 옛 동의)", async () => {
    const { ddb, store, consent, disconnect } = setup();
    await consent(T1 + 100, "a");
    await disconnect(T1 + 100); // 마커 T1+110 > consentedAt T1+100
    await assert.rejects(
      ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [store.grantConditionCheck({ accountId: ACC, clientId: CLI })] })),
      (err) => err.name === "TransactionCanceledException",
    );
  });
  test("S3 Grant ConditionCheck: 재동의 뒤 마커보다 늦은 동의는 통과한다", async () => {
    const { ddb, store, consent, disconnect } = setup();
    await disconnect(T1 + 100);
    await consent(T1 + 300, "b");
    await ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [store.grantConditionCheck({ accountId: ACC, clientId: CLI })] }));
  });
  test("S5 해제 결과는 마커 단계만 돌려준다. Family 폐기 완료 필드가 없다", async () => {
    const { disconnect } = setup();
    const r = await disconnect(T1 + 100);
    assert.deepEqual(Object.keys(r).sort(), ["markerOk", "markerWritten"]);
  });
});

describe("S4 · S1 · S2 대응: 전이표 항목을 한 번씩 확인한다", () => {
  test("S1: 동의 확정 전에는 기록이 없고 유효한 동의도 없다", async () => {
    const { rec, store } = setup();
    assert.equal(rec(), undefined);
    assert.equal(await store.get({ accountId: ACC, clientId: CLI }), undefined);
    assert.equal(isValidConsent(undefined, {}, opts()), false);
  });
  test("S2: 기록은 UpdateItem 1회다. 쓰기 명령이 모두 조건식 있는 UpdateCommand다(MINOR-01 검사 포함)", async () => {
    const { store, sent } = setupRecorded();
    const args = { accountId: ACC, clientId: CLI, resource: RES };
    await store.record({ ...args, consentedAt: T1, consentRef: "a" });
    await store.record({ ...args, consentedAt: T1 - 1, consentRef: "old" }); // 거부 경로(단조 증가)
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 100 });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: T1 + 50 }); // 거부 경로
    await store.get({ accountId: ACC, clientId: CLI });
    const writes = sent.filter((c) => !(c instanceof commands.GetCommand));
    assert.equal(writes.length, 5, "쓰기 명령 5회: 동의 2회 시도, 해제 1차 1회와 2차 1회, 늦은 해제 1차 1회(ttl 하한 때문에 2차 경로)");
    for (const c of writes) {
      assert.ok(c instanceof commands.UpdateCommand, `쓰기 명령은 UpdateCommand여야 한다: ${c.constructor.name}`);
      assert.equal(typeof c.input.ConditionExpression, "string");
      assert.notEqual(c.input.ConditionExpression.trim(), "");
    }
    assert.equal(sent.filter((c) => c instanceof commands.PutCommand || c instanceof commands.DeleteCommand).length, 0);
  });
  test("S4 · S2: 해제는 기존 레코드의 동의 필드(consentedAt·계정·consentRef)를 바꾸지 않고 마커와 ttl만 쓴다", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1, "keep");
    const before = rec();
    await disconnect(T1 + 100);
    const after = rec();
    for (const k of ["consentedAt", "accountId", "clientId", "resource", "scope", "consentRef"]) assert.equal(after[k], before[k], `${k} 불변`);
    assert.equal(after.disconnectedAt, T1 + 100 + SKEW);
  });
});
