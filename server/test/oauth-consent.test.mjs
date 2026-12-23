// RPL-448 Lane C 동의 기록 테스트 (PR #450 R1 M-01, MAJOR-01·02·03, MINOR-01, 정합화 반영). 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
// 기준 계약: harness-foundation-docs PR #98 HEAD 9be326f42a5602813630777e59ca20b029c4c40d, §10.2(f)(h)(i)(k)와 §10.2.a 전이표 S1–S7.
// 테스트 이름의 Sn은 §10.2.a 전이표의 번호다. 모듈 수준에서 재현할 수 없는 항목은 테스트를 만들지 않고 보고에서 NOT_RUN으로 남긴다.
// 테스트는 구현 상수를 import하지 않고 계약 값을 리터럴로 적는다(O-2 10초, 보관 8h+90d+10s, 신선도 70초, 재사용 8시간).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CONSENT_RETENTION_SECONDS, CONSENT_REUSE_WINDOW_SECONDS, DISCONNECT_FLOOR_OFFSET_SECONDS, W_MAX_SECONDS, W_WRITE_SECONDS, EPS_TTL_SECONDS, MARGIN_SECONDS, authTxKey, consentKey, consentTtl, createConsentStore, createGrantBacklink, isValidConsent, normalizeOldItem,
} from "../oauth/consent-store.mjs";
import { activeAccount, commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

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
// 해제 ttl 하한 = 해제 시각 + 80초 + W_max. W_max = 1200 + 10 + 90 = 1300초(DEV 검증 후보, Owner 결정, 활성화 승인 아님).
const W = 1300;
const FLOOR_OFF = 80 + W;
const REUSE = 8 * 60 * 60; // 재사용 상한 8시간
// 시계 동기화 상태 판독. 기존 픽스처는 정상 동기화 상태로 둔다(fail-closed 판정은 별도 테스트).
const SYNCED = () => "synced";
// 동의 기록 쓰기 입력(Consent# 키의 Update). 기록·해제는 에폭 증가와 한 TransactWrite로 묶여 쓰인다(RPL-448 R7 MAJOR-01, F110-R7M01).
function consentWrite(cmd) {
  if (cmd instanceof commands.UpdateCommand) return cmd.input;
  if (cmd instanceof commands.TransactWriteCommand) return cmd.input.TransactItems.map((t) => t.Update).find((u) => u && String(u.Key?.pk).startsWith("Consent#"));
  return undefined;
}
const cwValues = (cmd) => consentWrite(cmd)?.ExpressionAttributeValues;
// 쓰기 전 읽기(GetCommand) 응답 형태를 바꾼 저장소(RPL-448 R7: 해제 쓰기는 TransactWrite라 ALL_OLD를 받지 않는다).
// 형태 검사(normalizeOldItem)는 쓰기 전 읽기 결과에 그대로 적용되므로, 같은 실패 모드를 이 경로에서 검증한다.
// readShape: "plain"(기본) | "attribute-value"({N}·{S} 저수준 형태) | "unrecognized"(ttl을 알 수 없는 형태) | "omit"(읽기 결과 없음).
function sdkRead(readShape = "plain") {
  const ddb = createFakeDynamo();
  const key = consentKey(ACC, CLI);
  const client = {
    config: { maxAttempts: 1 },
    send: async (cmd) => {
      if (!(cmd instanceof commands.GetCommand) || cmd.input.Key?.pk !== key) return ddb.client.send(cmd);
      if (readShape === "omit") return {};
      const out = await ddb.client.send(cmd);
      if (!out?.Item || readShape === "plain") return out;
      const wire = {};
      for (const [k, v] of Object.entries(out.Item)) {
        if (readShape === "unrecognized" && k === "ttl") wire[k] = { BOOL: true };
        else if (readShape === "attribute-value" && typeof v === "number") wire[k] = { N: String(v) };
        else if (readShape === "attribute-value" && typeof v === "string") wire[k] = { S: v };
        else wire[k] = v;
      }
      return { ...out, Item: wire };
    },
  };
  const store = createConsentStore({ familyComplete: async () => true, client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED });
  return { ddb, store };
}

// 기본 OAuth 시계는 T1로 고정한다. 신선도 조건(now − 70초)이 모든 기존 동의 시각을 통과시키도록 한다.
function setup(now = () => T1) {
  const ddb = createFakeDynamo();
  const store = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, now, syncState: SYNCED });
  const rec = () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
  // 같은 consentedAt이면 같은 ref를 쓴다(같은 시도). 다른 시도를 흉내 내려면 ref를 넘긴다.
  const consent = (consentedAt, ref = `ref-${consentedAt}`) => store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt, consentRef: ref });
  const disconnect = (disconnectedAt) => store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt });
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
  const wrapped = { config: { maxAttempts: 1 }, send: async (cmd) => { sent.push(cmd); return ddb.client.send(cmd); } };
  const store = createConsentStore({ familyComplete: async () => true, client: wrapped, commands, tableName: TABLE, now, syncState: SYNCED });
  return { ddb, store, sent, rec: () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }) };
}

// 장애 주입 클라이언트. 쓰기는 적용 전 실패, 적용 뒤 타임아웃, 읽기 실패를 흉내 낸다.
function faultyClient(ddb, { failBeforeApply = false, applyThenTimeout = false, failReads = false }) {
  return {
    config: { maxAttempts: 1 },
    send: async (cmd) => {
      if (cmd instanceof commands.GetCommand) {
        if (failReads) throw Object.assign(new Error("read down"), { name: "ServiceUnavailable" });
        return ddb.client.send(cmd);
      }
      if (consentWrite(cmd)) {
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
    assert.equal(rec().ttl, T1 + 100 + RET, "기록이 없으면 tombstone 보관 기간");
    assert.deepEqual(await disconnect(T1 + 50), { markerOk: true, markerWritten: false }, "더 이른 해제는 멱등 성공이지만 아무것도 쓰지 않는다");
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW, "거부된 해제는 마커를 줄이지 않는다");
    assert.equal(rec().ttl, T1 + 100 + RET, "거부된 해제는 ttl을 줄이지 않는다");
    assert.deepEqual(await disconnect(T1 + 200), { markerOk: true, markerWritten: true });
    assert.equal(rec().disconnectedAt, T1 + 200 + SKEW);
    assert.equal(rec().ttl, T1 + 100 + RET, "tombstone ttl은 기존 값이 하한 이상이라 그대로 남는다(h1)");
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
  test("해제 마커의 ttl은 기록이 없으면 tombstone 보관 기간(해제 + 8h + 90일 + 10초)이다", async () => {
    const { disconnect, rec } = setup();
    await disconnect(T1 + 100);
    assert.equal(rec().ttl, T1 + 100 + RET);
    assert.ok(rec().ttl - (T1 + 100) >= 90 * DAY, "tombstone 수명은 90일 이상");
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

describe("해제 ttl = max(기존 ttl, 해제 + 80초 + W_max) · 세 분기 h1·h2·h3 (계약 (h), Owner 2026-12-14)", () => {
  // W_max는 DEV 검증 후보값(Owner 결정)이다. 검증할 수 없는 전제 P1이며 ④a 활성화 차단 조건이다.
  test("상수: W_max = W_write 1200 + ε_ttl 10 + m 90 = 1300이고, 하한 오프셋은 80초 + W_max = 1380이다", () => {
    assert.equal(W_WRITE_SECONDS, 1200);
    assert.equal(EPS_TTL_SECONDS, 10);
    assert.equal(MARGIN_SECONDS, 90);
    assert.equal(W_MAX_SECONDS, 1300, "1200을 W_max로 쓰지 않는다");
    assert.equal(DISCONNECT_FLOOR_OFFSET_SECONDS, 1380);
  });
  test("P1 경계: 기존 ttl이 +1379면 +1380으로 올리고, +1380 이상이면 줄이지 않는다", async () => {
    for (const [old, expected] of [[1379, 1380], [1380, 1380], [5000, 5000]]) {
      const { ddb, disconnect, rec } = setup();
      ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + 100 + old });
      assert.deepEqual(await disconnect(T1 + 100), { markerOk: true, markerWritten: true });
      assert.equal(rec().ttl, T1 + 100 + expected, `기존 ttl +${old} → +${expected}`);
    }
  });
  test("h1: 기존 ttl이 하한 이상이면 마커만 1회 쓰고 ttl은 그대로다(쓰기 전 기록 읽기 1회, 재조회 없음)", async () => {
    const { store, sent, rec } = setupRecorded();
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" });
    const before = rec().ttl;
    assert.ok(before >= T1 + 100 + FLOOR_OFF, "전제: 기존 ttl이 하한 이상");
    sent.length = 0;
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    const writes = sent.filter((c) => c instanceof commands.TransactWriteCommand);
    assert.equal(writes.length, 1, "쓰기는 에폭·동의 항목을 묶은 TransactWrite 1회다");
    assert.equal(sent.filter((c) => c instanceof commands.UpdateCommand).length, 0, "단독 UpdateCommand는 쓰지 않는다");
    const consentItem = consentWrite(writes[0]);
    assert.ok(consentItem.UpdateExpression.startsWith("SET #dc = :d, #did = :id"), "h1은 마커와 disconnectId(·버전 토큰)만 쓴다");
    assert.equal(consentItem.ReturnValuesOnConditionCheckFailure, undefined, "트랜잭션은 ALL_OLD를 주지 않는다. 분기는 쓰기 전 읽기로 고른다");
    assert.equal(sent.filter((c) => c instanceof commands.GetCommand && c.input.Key.pk === consentKey(ACC, CLI)).length, 1, "동의 기록 읽기 1회(분기 선택). 에폭 읽기는 별도다");
    assert.equal(rec().ttl, before, "기존 ttl을 줄이지도 바꾸지도 않는다");
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });
  test("h2: 기존 ttl이 하한보다 작으면 마커와 ttl을 하한(해제 + 80초 + W)으로 올린다", async () => {
    const { ddb, disconnect, rec } = setup();
    ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + 500 });
    assert.deepEqual(await disconnect(T1 + 100), { markerOk: true, markerWritten: true });
    assert.equal(rec().ttl, T1 + 100 + FLOOR_OFF, "기존 ttl(T1+500)이 하한보다 작으면 하한으로 올린다");
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });
  test("h3: 기록이 없으면 consentedAt 없는 tombstone을 만들고 ttl = 해제 + 8h + 90일 + 10초다", async () => {
    const { disconnect, rec } = setup();
    assert.deepEqual(await disconnect(T1 + 100), { markerOk: true, markerWritten: true });
    assert.equal(rec().ttl, T1 + 100 + RET);
    assert.equal(rec().consentedAt, undefined);
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });
  test("h1→h2 재선택: 분기 사이에 동의 기록이 끼어들어도 결과는 max(기존, 하한)이다(T8 나)", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + 500 });
    const other = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => T1 + 300 });
    let injected = false;
    const store = createConsentStore({
      client: {
        config: { maxAttempts: 1 },
        send: async (cmd) => {
          // h2 시도 직전에 동의 기록이 끼어든다. 기록 ttl은 consentedAt + 8h + 90일 + 10초다.
          if (consentWrite(cmd)?.UpdateExpression?.startsWith("SET #dc = :d, #did = :id, #ttl = :floor") && !injected) {
            injected = true;
            await other.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 300, consentRef: "in" });
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      syncState: SYNCED, now: () => T1 + 300,
    });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    assert.equal(injected, true, "전제: h2 사이에 동의가 끼어들었다");
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(rec.ttl, consentTtl(T1 + 300), "결과는 끼어든 동의 ttl(max)이다");
    assert.equal(rec.disconnectedAt, T1 + 100 + SKEW);
  });
  test("재선택 상한: 기존 항목이 세 번 바뀌어도 시도는 3회를 넘지 않고, 끝나지 않으면 실패를 돌려준다(T8 나, 비단조 가정 가드)", async () => {
    const ddb = createFakeDynamo();
    const key = { pk: consentKey(ACC, CLI) };
    ddb.rawPut(TABLE, { ...key, accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + 500 });
    // 계약은 ttl이 줄지 않는다고 가정한다. 여기서는 일부러 시도 사이에 ttl을 낮췄다 올렸다 해서 상한을 확인한다.
    const schedule = [T1 + 5000, T1 + 500, T1 + 5000]; // 쓰기 직전 값(읽은 뒤 바뀐 값)이 조건을 깨도록 번갈아 바꾼다
    let attempts = 0;
    const store = createConsentStore({
      client: {
        config: { maxAttempts: 1 },
        send: async (cmd) => {
          if (cwValues(cmd)?.[":d"] === T1 + 100 + SKEW) {
            const ttl = schedule[attempts] ?? schedule[schedule.length - 1];
            attempts += 1;
            ddb.rawPut(TABLE, { ...ddb.rawGet(TABLE, key), ttl });
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      syncState: SYNCED, now: () => T1,
    });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: false, markerWritten: false, reason: "unsettled" });
    assert.equal(attempts, 3, "UpdateItem 시도는 정확히 3회다");
    assert.equal(ddb.rawGet(TABLE, key).disconnectedAt, undefined, "실패 시 마커를 남기지 않는다");
  });
  test("[T8 나 타임아웃] 해제 타임아웃 뒤 쓰기가 적용되어도 같은 요청 재전송은 멱등 성공이고 ttl은 그대로다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + RET });
    let failedOnce = false;
    const store = createConsentStore({
      client: {
        config: { maxAttempts: 1 },
        send: async (cmd) => {
          if (!failedOnce && cwValues(cmd)?.[":d"] === T1 + 100 + SKEW) {
            failedOnce = true;
            await ddb.client.send(cmd); // 쓰기는 적용된다
            throw Object.assign(new Error("timeout after apply"), { name: "TimeoutError" });
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      syncState: SYNCED, now: () => T1,
    });
    await assert.rejects(store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), (err) => err.name === "StorageUnavailableError" || err.constructor.name === "StorageUnavailableError");
    const ttl = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).ttl;
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: false }, "재전송은 멱등 성공");
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).ttl, ttl, "재전송은 ttl을 바꾸지 않는다");
  });
  test("[T8 라] 시계 역전: OAuth 시계를 되돌린 해제는 마커도 ttl도 줄이지 않는다", async () => {
    const { ddb, disconnect, rec } = setup();
    ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + 500 });
    await disconnect(T1 + 100);
    const marker = rec().disconnectedAt;
    const ttl = rec().ttl;
    assert.deepEqual(await disconnect(T1 + 50), { markerOk: true, markerWritten: false });
    assert.equal(rec().disconnectedAt, marker, "마커는 줄지 않는다");
    assert.equal(rec().ttl, ttl, "ttl도 줄지 않는다");
  });
  test("[T8 사] 해제와 Grant 발급 경쟁: 해제 마커가 먼저 적용되면 Grant ConditionCheck가 실패한다", async () => {
    const { ddb, store, consent, disconnect } = setup();
    await consent(T1 + 100, "a");
    await disconnect(T1 + 100);
    await assert.rejects(
      ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "a", consentedAt: T1 + 100 })] })),
      (err) => err.name === "TransactionCanceledException",
    );
  });
  test("연속 해제 + 같은 요청 재전송: 마커와 ttl이 줄지 않고 마지막 해제의 하한을 넘지 않는다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + 500 });
    const store = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => T1 + 300 });
    const rec = () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
    const ttl = rec().ttl;
    for (let i = 0; i < 3; i += 1) await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
    assert.equal(rec().ttl, ttl, "같은 요청 재전송은 ttl을 바꾸지 않는다");
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 200 });
    assert.equal(rec().disconnectedAt, T1 + 200 + SKEW);
    assert.equal(rec().ttl, T1 + 200 + FLOOR_OFF, "늘어난 ttl은 마지막 해제의 하한(해제 + 80초 + W)을 넘지 않는다");
  });
  test("[범위 밖] 쓰기 지연이 W_max를 넘는 경우는 계약이 다룬다. 모듈이 보장하는 것은 하한 시각(해제 + 80초 + W_max)까지다", async () => {
    const ddb = createFakeDynamo();
    ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, ttl: T1 + 500 });
    await createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => T1 }).disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).ttl, T1 + 100 + 80 + W, "보장 구간의 끝");
  });
});

describe("Consent 쓰기: SDK 자동 재시도 없음(시도 1회)과 앱 재시도의 :lower 재계산 (계약 (f) W 정의)", () => {
  test("클라이언트 설정이 maxAttempts 1이 아니면 저장소 생성을 거부한다. 1이면 허용하고, 미설정이면 거부한다", () => {
    assert.throws(() => createConsentStore({ familyComplete: async () => true, client: { send: async () => ({}), config: { maxAttempts: 3 } }, commands, tableName: TABLE }), /maxAttempts 1/);
    assert.doesNotThrow(() => createConsentStore({ familyComplete: async () => true, client: { send: async () => ({}), config: { maxAttempts: 1 } }, commands, tableName: TABLE }));
    assert.throws(() => createConsentStore({ familyComplete: async () => true, client: { send: async () => ({}) }, commands, tableName: TABLE }), /maxAttempts/, "미설정은 거부");
  });
  test("앱 재시도는 매번 :lower를 새로 계산한다: 첫 시도가 타임아웃으로 끝난 뒤 재시도 시각이 70초를 넘으면 명령을 보내지 않는다", async () => {
    const ddb = createFakeDynamo();
    let clock = T1 + 96;
    let updates = 0;
    const store = createConsentStore({
      client: {
        config: { maxAttempts: 1 },
        send: async (cmd) => {
          if (consentWrite(cmd)) {
            updates += 1;
            if (updates === 1) throw Object.assign(new Error("timeout before apply"), { name: "TimeoutError" }); // 적용 전 실패
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      syncState: SYNCED, now: () => clock,
    });
    const args = { accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 95, consentRef: "retry" };
    assert.deepEqual(await store.record(args), { written: false, reason: "write_unknown" }, "첫 시도는 실제 적용 여부를 모른다");
    clock = T1 + 200; // 앱 재시도: :lower(now − 70 = T1+130)를 새로 계산하면 T1+95는 거부된다
    assert.deepEqual(await store.record(args), { written: false, reason: "stale" });
    assert.equal(updates, 1, "재시도 시각에 신선도가 깨지면 명령을 보내지 않는다");
  });
});

describe("W_max 경계: 쓰기 지연이 하한 안에 있으면 해제 전 동의는 계속 거부된다", () => {
  test("지연이 하한 직전(1279초)이면 옛 동의는 거부된다", async () => {
    const ddb = createFakeDynamo();
    let clock = T1 + 96;
    const other = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => clock });
    const store = createConsentStore({
      client: {
        config: { maxAttempts: 1 },
        send: async (cmd) => {
          if (cwValues(cmd)?.[":new"] === T1 + 95) {
            await other.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
            clock = T1 + 96 + FLOOR_OFF - 1;
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      syncState: SYNCED, now: () => clock,
    });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 95, consentRef: "edge" }), { written: false, reason: "stale" });
  });
});

describe("쓰기 지연: W보다 짧으면 해제 전 동의는 계속 거부된다", () => {
  // 신선도 검사(now0 = T1+96) 뒤 쓰기 직전에 해제(T1+100)가 적용되고, 지연 delay초가 지난 뒤 옛 동의(T1+95)를 쓴다.
  async function staleAfterDelay(delay) {
    const ddb = createFakeDynamo();
    let clock = T1 + 96;
    const other = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => clock });
    const store = createConsentStore({
      client: {
        config: { maxAttempts: 1 },
        send: async (cmd) => {
          if (cwValues(cmd)?.[":new"] === T1 + 95) {
            await other.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
            clock = T1 + 96 + delay;
            sweepExpired(ddb, () => clock);
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      syncState: SYNCED, now: () => clock,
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
    const other = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => clock });
    const store = createConsentStore({
      client: {
        config: { maxAttempts: 1 },
        send: async (cmd) => {
          if (cwValues(cmd)?.[":new"] === T1 + 95) {
            await other.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
            clock = T1 + 190;
            sweepExpired(ddb, () => clock);
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      syncState: SYNCED, now: () => clock,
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
    const other = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => clock });
    const store = createConsentStore({
      client: {
        config: { maxAttempts: 1 },
        send: async (cmd) => {
          if (cwValues(cmd)?.[":new"] === T1 + 95) {
            await other.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
            clock = T1 + 396; // 재시도 백오프 등으로 300초 경과
            sweepExpired(ddb, () => clock);
          }
          return ddb.client.send(cmd);
        },
      },
      commands,
      tableName: TABLE,
      syncState: SYNCED, now: () => clock,
    });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 95, consentRef: "retry" }), { written: false, reason: "stale" });
  });
  test("S2 타임아웃 뒤에도 쓰기가 적용되었으면 재조회로 멱등 성공이다", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ familyComplete: async () => true, client: faultyClient(ddb, { applyThenTimeout: true }), commands, tableName: TABLE, syncState: SYNCED, now: () => T1 });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "t1" }), { written: true, idempotent: true });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).consentedAt, T1);
  });
  test("S2 타임아웃이 적용 전에 났고 재조회에도 없으면 실제 실패(write_unknown)다", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ familyComplete: async () => true, client: faultyClient(ddb, { failBeforeApply: true }), commands, tableName: TABLE, syncState: SYNCED, now: () => T1 });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "t2" }), { written: false, reason: "write_unknown" });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined);
  });
  test("S2 재조회 자체가 실패하면 실제 실패(read_failed)다. fail-closed", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ familyComplete: async () => true, client: faultyClient(ddb, { applyThenTimeout: true, failReads: true }), commands, tableName: TABLE, syncState: SYNCED, now: () => T1 });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "t3" }), { written: false, reason: "read_failed" });
  });
  test("S2 재조회: 같은 consentedAt이라도 consentRef가 다르면 실제 실패(stale)다", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => T1 });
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
      ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "a", consentedAt: T1 })] })),
      (err) => err.name === "TransactionCanceledException",
    );
  });
  test("S3 Grant ConditionCheck: 8시간 경계(now − 8h)는 거부하고 +1초는 통과한다", async () => {
    const ddb = createFakeDynamo();
    const at = (now) => createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => now });
    await at(T1).record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "g" });
    const check = (now) => ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [at(now).grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "g", consentedAt: T1 })] }));
    await assert.rejects(check(T1 + REUSE), (err) => err.name === "TransactionCanceledException", "consentedAt == now − 8h는 거부");
    await check(T1 + REUSE - 1); // now − 8h + 1초: consentedAt > now − 8h, 통과
  });
  test("S3 Grant ConditionCheck: 해제 마커가 consentedAt보다 늦으면 취소된다(해제 뒤 옛 동의)", async () => {
    const { ddb, store, consent, disconnect } = setup();
    await consent(T1 + 100, "a");
    await disconnect(T1 + 100); // 마커 T1+110 > consentedAt T1+100
    await assert.rejects(
      ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "a", consentedAt: T1 + 100 })] })),
      (err) => err.name === "TransactionCanceledException",
    );
  });
  test("S3 Grant ConditionCheck: 재동의 뒤 마커보다 늦은 동의는 통과한다", async () => {
    const { ddb, store, consent, disconnect } = setup();
    await disconnect(T1 + 100);
    await consent(T1 + 300, "b");
    await ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "b", consentedAt: T1 + 300 })] }));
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
  test("S2: 기록은 에폭과 동의를 묶은 TransactWrite 1회다. 쓰기 명령이 모두 조건식 있는 쓰기다(MINOR-01 검사 포함)", async () => {
    const { store, sent } = setupRecorded();
    const args = { accountId: ACC, clientId: CLI, resource: RES };
    await store.record({ ...args, consentedAt: T1, consentRef: "a" });
    await store.record({ ...args, consentedAt: T1 - 1, consentRef: "old" }); // 거부 경로(단조 증가)
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 50 }); // 거부 경로
    await store.get({ accountId: ACC, clientId: CLI });
    const writes = sent.filter((c) => !(c instanceof commands.GetCommand));
    assert.equal(writes.length, 3, "쓰기 명령 3회: 동의 2회 시도(두 번째는 조건 실패), 해제 1회(늦은 해제는 쓰기 전 읽기에서 멱등 성공이라 쓰지 않는다)");
    for (const c of writes) {
      assert.ok(c instanceof commands.TransactWriteCommand, `쓰기 명령은 TransactWriteCommand여야 한다: ${c.constructor.name}`);
      assert.equal(c.input.TransactItems.length, 2, "에폭과 동의 항목을 한 트랜잭션에 묶는다");
      const u = consentWrite(c);
      assert.equal(typeof u.ConditionExpression, "string");
      assert.notEqual(u.ConditionExpression.trim(), "");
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

// S3 결합(계약 §10.2.a S3·동의 결합): 인가는 근거 동의의 consentRef·consentedAt과 정확히 같을 때만 통과한다.
describe("S3 결합 · 인가는 근거 동의의 consentRef·consentedAt과 정확히 같을 때만 통과한다", () => {
  const grant = (ddb, check) => ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [check] }));
  const check = (store, consentRef, consentedAt) => store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef, consentedAt });

  test("S3 결합: 다른 consentRef는 취소되고 같은 값은 통과한다", async () => {
    const { ddb, store, consent } = setup();
    await consent(T1 + 100, "a");
    await assert.rejects(grant(ddb, check(store, "other", T1 + 100)), (err) => err.name === "TransactionCanceledException");
    await grant(ddb, check(store, "a", T1 + 100));
  });
  test("S3 결합: 다른 consentedAt는 취소되고 같은 값은 통과한다", async () => {
    const { ddb, store, consent } = setup();
    await consent(T1 + 100, "a");
    await assert.rejects(grant(ddb, check(store, "a", T1 + 99)), (err) => err.name === "TransactionCanceledException");
    await assert.rejects(grant(ddb, check(store, "a", T1 + 101)), (err) => err.name === "TransactionCanceledException");
    await grant(ddb, check(store, "a", T1 + 100));
  });
  test("S3 결합: 해제 뒤 재동의하면 옛 인가(이전 consentRef·consentedAt)는 취소되고 새 인가는 통과한다", async () => {
    const { ddb, store, consent, disconnect } = setup();
    await consent(T1 + 100, "a");
    await disconnect(T1 + 100);
    await consent(T1 + 300, "b");
    await assert.rejects(grant(ddb, check(store, "a", T1 + 100)), (err) => err.name === "TransactionCanceledException", "옛 인가");
    await grant(ddb, check(store, "b", T1 + 300));
  });
});

// 시계 fail-closed(계약 (k)·P2): 동기화 불명·역행이면 기록·해제·인가 판정을 하지 않는다.
describe("시계 fail-closed · 동기화 불명·역행이면 쓰기와 판정을 하지 않는다", () => {
  const recording = (ddb, sent) => ({ config: { maxAttempts: 1 }, send: async (cmd) => { sent.push(cmd); return ddb.client.send(cmd); } });
  const make = (ddb, sent, { now = () => T1, syncState } = {}) => createConsentStore({
    client: recording(ddb, sent), commands, tableName: TABLE, now, ...(syncState === undefined ? {} : { syncState }),
  });

  test("동기화 상태 판독이 없으면(UNKNOWN) record는 거부하고 명령을 보내지 않는다", async () => {
    const ddb = createFakeDynamo();
    const sent = [];
    const store = make(ddb, sent);
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" });
    assert.deepEqual(r, { written: false, reason: "clock_unknown" });
    assert.equal(sent.length, 0);
  });
  test("동기화 상태가 synced가 아니면 disconnect는 마커를 쓰지 않는다", async () => {
    const ddb = createFakeDynamo();
    const sent = [];
    const store = make(ddb, sent, { syncState: () => "drifting" });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 }), { markerOk: false, markerWritten: false, reason: "clock_unknown" });
    assert.equal(sent.length, 0);
  });
  test("동기화 상태 판독이 던지면 UNKNOWN으로 보고 쓰지 않는다", async () => {
    const ddb = createFakeDynamo();
    const sent = [];
    const store = make(ddb, sent, { syncState: () => { throw new Error("판독 실패"); } });
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" });
    assert.deepEqual(r, { written: false, reason: "clock_unknown" });
    assert.equal(sent.length, 0);
  });
  test("grant 판정도 UNKNOWN이면 ConditionCheck를 만들지 않고 던진다", () => {
    const store = make(createFakeDynamo(), [], { syncState: () => "unknown" });
    assert.throws(() => store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "a", consentedAt: T1 }), /clock_unknown/);
  });
  test("시계가 역행하면 record는 (f)를 쓰지 않는다. 같은 시각은 역행이 아니다", async () => {
    const ddb = createFakeDynamo();
    const sent = [];
    let clock = T1 + 100;
    const store = make(ddb, sent, { now: () => clock, syncState: () => "synced" });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }); // 관측 최대값 T1+100
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }); // 같은 시각: 역행 아님
    clock = T1 + 50;
    const before = sent.length;
    const r = await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 60, consentRef: "x" });
    assert.deepEqual(r, { written: false, reason: "clock_reversed" });
    assert.equal(sent.length, before, "역행 중에는 (f) 명령을 보내지 않는다");
  });
  test("역행 판정은 이 인스턴스가 본 최대값을 기준으로 한다(회복한 값으로 낮추지 않는다)", async () => {
    const ddb = createFakeDynamo();
    let clock = T1 + 100;
    const store = make(ddb, [], { now: () => clock, syncState: () => "synced" });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
    clock = T1 + 50;
    assert.throws(() => store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "a", consentedAt: T1 }), /clock_reversed/);
    clock = T1 + 80; // 아직 최대값 T1+100보다 작다
    assert.throws(() => store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "a", consentedAt: T1 }), /clock_reversed/);
    clock = T1 + 100;
    assert.doesNotThrow(() => store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "a", consentedAt: T1 }));
  });
  test("역행한 시계로 disconnect를 하면 마커를 쓰지 않는다", async () => {
    const ddb = createFakeDynamo();
    const sent = [];
    let clock = T1 + 100;
    const store = make(ddb, sent, { now: () => clock, syncState: () => "synced" });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 });
    clock = T1 + 10;
    const before = sent.length;
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 20 }), { markerOk: false, markerWritten: false, reason: "clock_reversed" });
    assert.equal(sent.length, before);
  });
});

// P1 고정(계약 §10.2.a 활성화 차단 전제): W_max < 8시간 + 90일 + 10초 − 80초.
describe("P1 고정 · W_max 상한 전제는 테스트로 고정한다", () => {
  test("P1: W_max는 8시간+90일+10초−80초보다 작다(tombstone·재동의 ttl 안전 전제)", () => {
    const bound = 8 * 60 * 60 + 90 * 24 * 60 * 60 + 10 - 80;
    assert.equal(bound, 7_804_730);
    assert.ok(W_MAX_SECONDS < bound, `W_MAX_SECONDS=${W_MAX_SECONDS} 는 상한 ${bound} 미만이어야 한다`);
    assert.equal(DISCONNECT_FLOOR_OFFSET_SECONDS, 80 + W_MAX_SECONDS);
  });
});

// 계약 f85b449: consentRef·consentedAt이 없으면 조건식을 만들지 않고 발급을 거부한다.
describe("S3 입력 누락 · consentRef나 consentedAt이 없으면 ConditionCheck를 만들지 않는다", () => {
  test("S3: consentRef가 없거나 빈 값이면 던지고 식을 만들지 않는다", () => {
    const store = createConsentStore({ familyComplete: async () => true, client: createFakeDynamo().client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED });
    for (const consentRef of [undefined, null, ""]) {
      assert.throws(() => store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef, consentedAt: T1 }), /consentRef/);
    }
  });
  test("S3: consentedAt이 없거나 숫자가 아니면 던지고 식을 만들지 않는다", () => {
    const store = createConsentStore({ familyComplete: async () => true, client: createFakeDynamo().client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED });
    for (const consentedAt of [undefined, null, "1000000", NaN]) {
      assert.throws(() => store.grantConditionCheck({ accountId: ACC, clientId: CLI, consentRef: "a", consentedAt }), /consentedAt/);
    }
  });
});

// I-M01: ALL_OLD 예외 Item이 SDK 저수준 형태({N:"..."})로 와도 정규화해 판정한다. 알 수 없는 형태면 성공하지 않는다.
describe("I-M01 · ALL_OLD 예외 Item의 SDK 저수준 형태 정규화와 fail-closed", () => {
  const seed = (ddb, extra) => ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, consentRef: "a", ...extra });

  test("AV h2: 저수준 형태의 오래된 마커와 ttl 하한 미만을 읽고 h2로 ttl을 하한까지 늘린다", async () => {
    const { ddb, store } = sdkRead("attribute-value");
    seed(ddb, { disconnectedAt: T1 + 5, ttl: T1 + 500 });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    const r = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(r.disconnectedAt, T1 + 100 + SKEW);
    assert.equal(r.ttl, T1 + 100 + DISCONNECT_FLOOR_OFFSET_SECONDS, "h2: ttl = 해제 + 80초 + W");
  });
  test("AV h3: 저수준 형태 항목에 ttl이 없으면 h3로 묘비 ttl을 쓴다", async () => {
    const { ddb, store } = sdkRead("attribute-value");
    seed(ddb, { disconnectedAt: T1 + 5 });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).ttl, T1 + 100 + RET, "h3: 묘비 ttl");
  });
  test("AV: 저수준 형태의 더 늦은 마커는 확인된 값이므로 멱등 성공(markerWritten:false)이다", async () => {
    const { ddb, store } = sdkRead("attribute-value");
    seed(ddb, { disconnectedAt: T1 + 200, ttl: T1 + RET });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: false });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).disconnectedAt, T1 + 200);
  });
  test("알 수 없는 형태의 ttl이면 성공을 내지 않고 unverified_old_item으로 실패하며 아무것도 바꾸지 않는다", async () => {
    const { ddb, store } = sdkRead("unrecognized");
    seed(ddb, { disconnectedAt: T1 + 5, ttl: T1 + 500 });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: false, markerWritten: false, reason: "unverified_old_item" });
    const r = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(r.disconnectedAt, T1 + 5);
    assert.equal(r.ttl, T1 + 500);
  });
  test("normalizeOldItem: N 문자열은 정수로, 일반 숫자는 그대로, 필요한 속성이 숫자가 아니면 거부한다", () => {
    assert.deepEqual(normalizeOldItem(undefined), { ok: true, item: undefined });
    assert.deepEqual(normalizeOldItem({ ttl: { N: "1500" }, disconnectedAt: { N: "1010" }, consentRef: { S: "x" } }), { ok: true, item: { ttl: 1500, disconnectedAt: 1010, consentRef: "x" } });
    assert.deepEqual(normalizeOldItem({ ttl: 1500 }), { ok: true, item: { ttl: 1500 } });
    assert.equal(normalizeOldItem({ ttl: { N: "1e3" } }).ok, false, "N이 정수 문자열이 아니면 거부");
    assert.equal(normalizeOldItem({ ttl: { BOOL: true } }).ok, false);
    assert.equal(normalizeOldItem({ disconnectedAt: { S: "1010" } }).ok, false, "필요한 속성이 문자열이면 거부");
    assert.equal(normalizeOldItem("not-an-object").ok, false);
  });
});

// I-M02: 실효 재시도 수를 판독한다. 함수 Provider는 await로 읽고, 판독할 수 없으면 쓰지 않는다.
describe("I-M02 · 실효 maxAttempts 판독: 숫자 1만 허용하고 함수·미설정·판독 실패는 거부한다", () => {
  const withConfig = (config) => {
    const ddb = createFakeDynamo();
    return { ddb, client: { ...ddb.client, config } };
  };
  const recordAt = (client) => createConsentStore({ familyComplete: async () => true, client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED })
    .record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" });

  test("숫자 1은 허용하고, 3은 생성 시 거부한다", async () => {
    const { ddb, client } = withConfig({ maxAttempts: 1 });
    assert.deepEqual(await recordAt(client), { written: true, idempotent: false });
    assert.ok(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }));
    assert.throws(() => createConsentStore({ familyComplete: async () => true, client: withConfig({ maxAttempts: 3 }).client, commands, tableName: TABLE }), /maxAttempts 1/);
  });
  test("함수 Provider가 1을 주면 첫 쓰기 전 판독해 허용한다", async () => {
    const { client } = withConfig({ maxAttempts: async () => 1 });
    assert.deepEqual(await recordAt(client), { written: true, idempotent: false });
  });
  test("함수 Provider가 3을 주면 쓰지 않고 client_unverified로 거부한다", async () => {
    const { ddb, client } = withConfig({ maxAttempts: async () => 3 });
    assert.deepEqual(await recordAt(client), { written: false, reason: "client_unverified" });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined);
  });
  test("함수 Provider가 던지면 쓰지 않고 client_unverified로 거부한다", async () => {
    const { ddb, client } = withConfig({ maxAttempts: async () => { throw new Error("판독 실패"); } });
    assert.deepEqual(await recordAt(client), { written: false, reason: "client_unverified" });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined);
  });
  test("미설정이면 생성 시 거부한다", () => {
    assert.throws(() => createConsentStore({ familyComplete: async () => true, client: withConfig({}).client, commands, tableName: TABLE }), /maxAttempts/);
  });
  test("disconnect도 함수 Provider 3이면 마커를 쓰지 않고 client_unverified로 거부한다", async () => {
    const { ddb, client } = withConfig({ maxAttempts: async () => 3 });
    const store = createConsentStore({ familyComplete: async () => true, client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: false, markerWritten: false, reason: "client_unverified" });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined);
  });
  test("retryStrategy의 실효 maxAttempts가 1이 아니면 거부한다(숫자는 생성 시, 함수는 쓰기 전)", async () => {
    assert.throws(() => createConsentStore({ familyComplete: async () => true, client: withConfig({ maxAttempts: 1, retryStrategy: { maxAttempts: 3 } }).client, commands, tableName: TABLE }), /retryStrategy/);
    const { client } = withConfig({ maxAttempts: 1, retryStrategy: async () => ({ maxAttempts: 3 }) });
    assert.deepEqual(await recordAt(client), { written: false, reason: "client_unverified" });
    const unknown = withConfig({ maxAttempts: 1, retryStrategy: {} });
    assert.deepEqual(await recordAt(unknown.client), { written: false, reason: "client_unverified" }, "판독 불가는 거부");
  });
});

// I-M01 보강(후속 소범위): SDK 저수준 값의 경계, 속성 누락 분기, Item 누락.
describe("I-M01 보강 · 저수준 숫자 경계와 속성 누락 분기", () => {
  const seed = (ddb, extra) => ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: T1, consentRef: "a", ...extra });

  test("보강: 정수가 아닌 N 문자열(abc·1.5·빈 값·9e999)과 안전 정수 초과 N은 unverified_old_item이다", () => {
    for (const N of ["abc", "1.5", "", "9e999", "9007199254740993"]) {
      assert.equal(normalizeOldItem({ ttl: { N } }).ok, false, `N=${JSON.stringify(N)}`);
      assert.equal(normalizeOldItem({ disconnectedAt: { N } }).ok, false, `disconnectedAt N=${JSON.stringify(N)}`);
    }
    assert.equal(normalizeOldItem({ ttl: { N: "9007199254740991" } }).ok, true, "안전 정수 최댓값은 허용");
  });
  test("보강: 숫자 필드(ttl)에 S 문자열이 오면 unverified_old_item이며 아무것도 바꾸지 않는다", async () => {
    const { ddb, store } = sdkRead("plain");
    seed(ddb, { disconnectedAt: T1 + 5, ttl: "1500" });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: false, markerWritten: false, reason: "unverified_old_item" });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).disconnectedAt, T1 + 5);
  });
  test("보강: 저수준 형태에서 N 값이 깨지면(1.5) 정규화 실패로 unverified_old_item이다", async () => {
    const { ddb, store } = sdkRead("plain");
    seed(ddb, { disconnectedAt: T1 + 5, ttl: T1 + 500 });
    // ALL_OLD를 깨진 N 문자열로 바꾸는 대신, 정규화 입력 자체를 검증한다(fake는 plain 값만 준다).
    assert.equal(normalizeOldItem({ disconnectedAt: { N: "1.5" }, ttl: { N: "1500" } }).ok, false);
    assert.equal(normalizeOldItem({ disconnectedAt: { N: "1010" }, ttl: { N: "1.5" } }).ok, false);
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).ttl, T1 + 500);
  });
  test("보강 분기: disconnectedAt 누락 + ttl 하한 미만(저수준)이면 h2로 ttl을 하한까지 늘리고 마커를 쓴다", async () => {
    const { ddb, store } = sdkRead("attribute-value");
    seed(ddb, { ttl: T1 + 500 });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    const r = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(r.disconnectedAt, T1 + 100 + SKEW);
    assert.equal(r.ttl, T1 + 100 + DISCONNECT_FLOOR_OFFSET_SECONDS);
  });
  test("보강 분기: disconnectedAt 누락 + ttl 하한 이상(저수준)이면 h1로 마커만 쓰고 ttl은 그대로다", async () => {
    const { ddb, store } = sdkRead("attribute-value");
    seed(ddb, { ttl: T1 + RET });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    const r = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(r.disconnectedAt, T1 + 100 + SKEW);
    assert.equal(r.ttl, T1 + RET);
  });
  test("보강 분기: ttl 누락 + disconnectedAt 있음(저수준, 이른 마커)이면 h3 묘비로 쓴다", async () => {
    const { ddb, store } = sdkRead("attribute-value");
    seed(ddb, { disconnectedAt: T1 + 5 });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).ttl, T1 + 100 + RET);
  });
  test("보강: 항목이 있는데 쓰기 전 읽기 결과가 빠지면 성공하지 않고 unsettled로 실패하며 쓰지 않는다", async () => {
    const { ddb, store } = sdkRead("omit");
    seed(ddb, { disconnectedAt: T1 + 5, ttl: T1 + 500 });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: false, markerWritten: false, reason: "unsettled" });
    const r = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(r.disconnectedAt, T1 + 5);
    assert.equal(r.ttl, T1 + 500);
  });
});

// I-M02 보강(후속 소범위): Provider 반환값의 형태와 실패 캐시.
describe("I-M02 보강 · Provider 반환 값과 실패 캐시", () => {
  const withConfig = (config) => {
    const ddb = createFakeDynamo();
    return { ddb, client: { ...ddb.client, config } };
  };
  const recordAt = (client) => createConsentStore({ familyComplete: async () => true, client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED })
    .record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" });

  test("보강: Provider가 Promise reject, 문자열 \"1\", 0, NaN, 2를 주면 모두 client_unverified로 거부한다", async () => {
    const providers = [
      () => Promise.reject(new Error("reject")),
      async () => "1",
      async () => 0,
      async () => NaN,
      async () => 2,
    ];
    for (const p of providers) {
      const { ddb, client } = withConfig({ maxAttempts: p });
      assert.deepEqual(await recordAt(client), { written: false, reason: "client_unverified" }, p.toString());
      assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined, "쓰지 않는다");
    }
  });
  test("보강: 첫 판독이 실패하면 이후 판독이 1을 돌려줘도 계속 거부한다(실패를 캐시한다)", async () => {
    let calls = 0;
    const { ddb, client } = withConfig({ maxAttempts: async () => { calls += 1; if (calls === 1) throw new Error("첫 판독 실패"); return 1; } });
    const store = createConsentStore({ familyComplete: async () => true, client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED });
    const first = { accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" };
    assert.deepEqual(await store.record(first), { written: false, reason: "client_unverified" });
    assert.deepEqual(await store.record({ ...first, consentRef: "b" }), { written: false, reason: "client_unverified" });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-test", disconnectedAt: T1 + 100 }), { markerOk: false, markerWritten: false, reason: "client_unverified" });
    assert.equal(calls, 1, "판독은 한 번만 하고 실패를 캐시한다");
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined);
  });
});

// ---- 라운드 6: 해제 마커에 disconnectId를 함께 쓰고, Consent 쓰기 재시도 경로를 고정한다 ----

// 쓰기 1회 실패 뒤 다음 호출은 원래 클라이언트로 보낸다. 실패는 백링크 UpdateItem(:g) 첫 호출에만 낸다.
function flakyBacklinkClient(ddb) {
  let failed = false;
  const captured = [];
  return {
    captured,
    client: {
      config: { maxAttempts: 1 },
      send: async (cmd) => {
        if (cwValues(cmd)?.[":g"]) {
          captured.push(cmd);
          if (!failed) { failed = true; throw new Error("timeout"); }
        }
        return ddb.client.send(cmd);
      },
    },
  };
}

describe("라운드 6 · 해제 마커는 disconnectId를 함께 쓰고, 재시도는 :lower를 다시 계산한다", () => {
  test("해제 마커 SET은 disconnectId를 함께 쓴다(묘비 h3 → 기존 기록 h1)", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => T1 });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-tomb", disconnectedAt: T1 + 100 });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).disconnectId, "dx-tomb");
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 200, consentRef: "after" });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-h1", disconnectedAt: T1 + 300 });
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(rec.disconnectId, "dx-h1");
    assert.equal(rec.consentRef, "after", "마커 SET은 동의 값을 건드리지 않는다");
  });

  test("해제 마커가 동의보다 뒤면 새 동의는 실제 실패(stale)이고 기록을 바꾸지 않는다", async () => {
    const ddb = createFakeDynamo();
    const store = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => T1 });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-m", disconnectedAt: T1 + 100 });
    assert.deepEqual(await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "late" }), { written: false, reason: "stale" });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).consentRef, undefined);
  });

  test("앱 재시도: 백링크를 다시 부르면 :lower를 그 시점 시계로 다시 계산한다", async () => {
    const ddb = createFakeDynamo();
    await createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => T1 })
      .record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "r" });
    let clock = T1;
    const flaky = flakyBacklinkClient(ddb);
    const backlink = createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: flaky.client, commands, tableName: TABLE, now: () => clock });
    const bound = { consentRef: "r", consentedAt: T1 };
    // 발급 백링크의 인가 트랜잭션 전제(R7 MAJOR-02): 예약(issuedAt)됐고 닫히지 않았고 만료 전이며 고정된 동의 값·버전과 같다.
    const version = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).consentVersion;
    ddb.rawPut(TABLE, { pk: authTxKey("tx-backlink-0001"), boundRef: "r", boundAt: T1, boundVersion: version, issuedAt: T1, expiresAt: T1 + 3600 });
    const expected = { ...bound, transactionId: "tx-backlink-0001", version };
    await assert.rejects(backlink({ accountId: ACC, clientId: CLI, grantId: "g1", expected }));
    clock = T1 + 200;
    await backlink({ accountId: ACC, clientId: CLI, grantId: "g1", expected });
    assert.deepEqual(flaky.captured.map((c) => cwValues(c)[":lower"]), [T1 - REUSE, T1 + 200 - REUSE]);
    assert.deepEqual([...ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }).grantIds], ["g1"]);
  });
});

describe("라운드 7 · 해제 h2 분기: 기존 ttl이 하한보다 작으면 마커·ttl 하한·disconnectId를 함께 쓴다", () => {
  test("h2: disconnectId가 기록되고 ttl은 하한으로 올라간다", async () => {
    const ddb = createFakeDynamo();
    const floor = T1 + 100 + FLOOR_OFF;
    ddb.rawPut(TABLE, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, resource: RES, scope: "mcp:read", consentedAt: T1, consentRef: "old", ttl: T1 + 10 });
    const store = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands, tableName: TABLE, syncState: SYNCED, now: () => T1 });
    assert.deepEqual(await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-h2", disconnectedAt: T1 + 100 }), { markerOk: true, markerWritten: true });
    const rec = ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    assert.equal(rec.disconnectId, "dx-h2");
    assert.equal(rec.disconnectedAt, T1 + 100 + SKEW);
    assert.equal(rec.ttl, floor);
  });
});

describe("R8 MINOR · 쓰기 재시도는 신선도를 다시 판정한다(계약 §10.2(f))", () => {
  // 첫 시도는 에폭 조건 실패(적용 안 됨)로 돌려서 재시도를 강제한다. 재시도 전에 시계를 옮긴다.
  function raceSetup(advanceTo) {
    const ddb = createFakeDynamo();
    let clock = T1;
    let first = true;
    const client = {
      config: { maxAttempts: 1 },
      send: async (cmd) => {
        if (cmd instanceof commands.TransactWriteCommand && first) {
          first = false;
          clock = advanceTo;
          const err = new Error("cancelled");
          err.name = "TransactionCanceledException";
          err.CancellationReasons = [{ Code: "ConditionalCheckFailed" }, { Code: "None" }];
          throw err;
        }
        return ddb.client.send(cmd);
      },
    };
    const store = createConsentStore({ familyComplete: async () => true, client, commands, tableName: TABLE, now: () => clock, syncState: SYNCED });
    return { ddb, store };
  }
  const args = { accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "retry-fresh" };

  test("재시도 사이에 신선도 창(70초)을 벗어나면 옛 동의는 쓰지 않고 stale로 거부한다", async () => {
    const { ddb, store } = raceSetup(T1 + 200);
    assert.deepEqual(await store.record(args), { written: false, reason: "stale" });
    assert.equal(ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) }), undefined, "거부된 재시도는 기록을 남기지 않는다");
  });

  test("재시도 사이에도 신선도가 유지되면 재시도는 성공한다(회귀 방지)", async () => {
    const { store } = raceSetup(T1 + 30);
    assert.deepEqual(await store.record(args), { written: true, idempotent: false });
  });
});
