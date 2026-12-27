// RPL-447 시험: (1) 사용자 A의 재동의·재사용이 사용자 B의 진행 중 AuthTx를 거부하지 않는다(B-PQ, A안).
// (2) 로그인 완료 콜백은 이전 브라우저 세션을 분리한 뒤에만 세션을 완료한다(계정 전환). Grant·Consent는 건드리지 않는다.
// 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다. 실제 oidc-provider 왕복(resume 303 뒤 Y 코드 발급)은 이 파일 범위 밖이며 NOT_RUN이다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createHandoffStep2 } from "../oauth/handoff-step2.mjs";
import { authTxKey, consentKey, clientEpochKey, continuationTxId } from "../oauth/consent-store.mjs";
import { pkFor, StorageUnavailableError, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { bindingHash, storedBindSecretHash } from "../oauth/bind.mjs";
import { createLoginInteractionHandler, clearBrowserSessionCookies, LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const STATE = "b-pq-state";
const CONS = "b-pq-consent";
const CLIENT = "b-pq-client";
const RES = "https://mcp.example.test/mcp";
const NOW = 1_900_000_000;
const HOUR = 3600;

const UID_A = "uid-b-pq-a";
const TX_A = "tx-b-pq-a-000001";
const UID_B = "uid-b-pq-b";
const TX_B = "tx-b-pq-b-000001";

// 두 사용자를 같은 클라이언트에 둔다. A는 기존 동의가 있고, B는 인가를 시작해 둔 상태(에폭 0)다.
function setup({ aConsentedAt = NOW - 100 } = {}) {
  const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID_A), scope: "mcp:read" });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID_B), scope: "mcp:read" });
  ddb.rawPut(CONS, { pk: authTxKey(TX_A), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
  ddb.rawPut(CONS, { pk: authTxKey(TX_B), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
  ddb.rawPut(CONS, {
    pk: consentKey("acct-a", CLIENT), accountId: "acct-a", clientId: CLIENT, resource: RES, scope: "mcp:read",
    consentRef: "ref-a-old", consentedAt: aConsentedAt, consentVersion: "v-a-old",
  });
  const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
  return { ddb, step2 };
}

function argsFor(uid, tx, accountId, over = {}) {
  return { cookieUid: uid, interactionUid: uid, transactionId: tx, accountId, clientId: CLIENT, consentedAt: NOW - 3, consentRef: sha256Hex(`nonce-${uid}`), resource: RES, scope: "mcp:read", now: NOW, ...over };
}

describe("B-PQ · 사용자 A의 재동의가 사용자 B의 AuthTx를 거부하지 않는다", () => {
  test("A가 재동의해도 클라이언트 에폭은 그대로이고, B의 2단계는 성공한다", async () => {
    const { ddb, step2 } = setup({ aConsentedAt: NOW - 9 * HOUR }); // 8시간 상한을 넘겨 재사용 불가 → 재동의 경로
    const a = await step2.commit(argsFor(UID_A, TX_A, "acct-a"));
    assert.equal(a.renewed, true, "A는 재동의 경로를 탄다");
    assert.notEqual(ddb.rawGet(CONS, { pk: consentKey("acct-a", CLIENT) }).consentVersion, "v-a-old", "A의 세대는 새 값이다");
    assert.equal(ddb.rawGet(CONS, { pk: clientEpochKey(CLIENT) }), undefined, "에폭 행을 만들거나 올리지 않는다");
    const b = await step2.commit(argsFor(UID_B, TX_B, "acct-b"));
    assert.equal(b.ok, true, "A의 재동의가 B의 진행 중 2단계를 거부하면 안 된다");
    assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX_B) }).closedAt, NOW);
  });

  test("A의 유효한 기존 동의는 재사용한다(A안): 행과 세대를 바꾸지 않고 AuthTx를 그 세대에 고정한다", async () => {
    const { ddb, step2 } = setup({ aConsentedAt: NOW - 100 });
    const a = await step2.commit(argsFor(UID_A, TX_A, "acct-a"));
    assert.equal(a.renewed, false, "재사용이면 재동의가 아니다");
    assert.equal(a.consentVersion, "v-a-old");
    assert.equal(a.consentRef, "ref-a-old");
    const row = ddb.rawGet(CONS, { pk: consentKey("acct-a", CLIENT) });
    assert.equal(row.consentVersion, "v-a-old", "기존 행은 바뀌지 않는다");
    assert.equal(row.consentRef, "ref-a-old");
    assert.equal(ddb.rawGet(CONS, { pk: clientEpochKey(CLIENT) }), undefined);
    const tx = ddb.rawGet(CONS, { pk: authTxKey(TX_A) });
    assert.equal(tx.boundVersion, "v-a-old");
    assert.equal(tx.closedAt, NOW);
  });

  test("재사용 조건을 벗어나면(resource 다름) 재사용하지 않고 재동의로 세대를 새로 만든다", async () => {
    const { ddb, step2 } = setup({ aConsentedAt: NOW - 100 });
    const a = await step2.commit(argsFor(UID_A, TX_A, "acct-a", { resource: "https://other.example.test/mcp" }));
    assert.equal(a.renewed, true);
    assert.notEqual(ddb.rawGet(CONS, { pk: consentKey("acct-a", CLIENT) }).consentVersion, "v-a-old");
  });
});

// 로그인 완료 콜백(계정 전환). 실제 provider 없이 주입 fake로 순서와 쿠키만 본다.
const BIND_SECRET = "test-only-bind-secret-b-pq".padEnd(43, "x");
const CB = "/interaction/login-callback";
const CB_UID = "uid-b-pq-cb";
function callbackHarness({ detach } = {}) {
  const order = [];
  const consumer = { consume: async () => ({ ok: true, accountId: "acct-y", clientId: CLIENT, consentedAt: NOW - 2, scope: "mcp:read" }) };
  const handler = createLoginInteractionHandler({
    consumer, callbackPath: CB, nonceParam: "bridge",
    loadInteraction: async () => ({ purpose: "login", uid: CB_UID, cid: TX_B, clientId: CLIENT, resource: RES, scope: "mcp:read", bindSecretHash: storedBindSecretHash(BIND_SECRET), expiresAt: NOW + 600 }),
    step2: { clockReady: () => true, commit: async () => { order.push("step2"); return { ok: true }; } },
    detachBrowserSession: detach ?? (async ({ uid }) => { order.push(`detach:${uid}`); }),
    finishInteraction: async ({ accountId }) => { order.push(`finish:${accountId}`); return { statusCode: 303, headers: { location: "/resume" }, cookies: ["_session=NEW; Path=/"] }; },
    now: () => NOW,
  });
  return { handler, order };
}
const cbInput = (cookie) => ({ path: CB, query: "?bridge=test-nonce-b-pq", headers: { cookie: `_interaction=${CB_UID}; __Host-devai_bind=${BIND_SECRET}${cookie ?? ""}` }, invokeNode: undefined });

describe("계정 전환 · 로그인 완료 콜백은 이전 브라우저 세션을 분리한 뒤에만 세션을 완료한다", () => {
  test("정상: 2단계 뒤 세션 분리, 그다음 완료. 이전 세션 쿠키를 만료시키고 새 쿠키는 그대로 낸다", async () => {
    const { handler, order } = callbackHarness();
    const r = await handler(cbInput("; _session=OLD; _session.sig=OLDSIG"));
    assert.equal(r.statusCode, 303);
    assert.deepEqual(order, ["step2", `detach:${CB_UID}`, "finish:acct-y"], "분리는 2단계 뒤, 완료 전이다");
    const expired = clearBrowserSessionCookies();
    for (const c of expired) assert.ok(r.cookies.includes(c), "이전 세션 쿠키 만료 문자열이 있어야 한다");
    assert.ok(r.cookies.includes("_session=NEW; Path=/"));
    assert.ok(expired.every((c) => /Max-Age=0/.test(c) && /Path=\//.test(c) && /Secure/.test(c) && /HttpOnly/.test(c)));
  });

  test("분리 저장 실패: 세션을 완료하지 않고 재연결 안내(403, 브라우저면 HTML)로 닫는다(JSON 세션 없음, 이전 계정으로 코드 없음)", async () => {
    // 2단계는 이미 커밋됐으므로 503 재시도는 성공하지 못한다. 그래서 새 /authorize 재시작 안내(403)로 바꿨다(RPL-447 MINOR-6).
    const { handler, order } = callbackHarness({ detach: async () => { throw new StorageUnavailableError(new Error("throttled")); } });
    const r = await handler(cbInput("; _session=OLD"));
    assert.equal(r.statusCode, 403);
    assert.ok(!order.some((x) => x.startsWith("finish")), "분리 실패면 세션 완료 주입을 부르지 않는다");
  });

  test("이전 세션 쿠키가 없어도 분리 쓰기는 같은 순서로 한 번 한다(같은 계정 재로그인도 같은 경로)", async () => {
    const { handler, order } = callbackHarness();
    const r = await handler(cbInput());
    assert.equal(r.statusCode, 303);
    assert.deepEqual(order, ["step2", `detach:${CB_UID}`, "finish:acct-y"]);
  });
});

// 사용자별 변경 표식(ms): 흐름 자신이 남긴 쓰기는 제외하고, 다른 흐름의 쓰기는 판정한다(RPL-447 2차, 가 방식).
import { changedAfterStart, createConsentStore } from "../oauth/consent-store.mjs";
describe("사용자별 변경 표식 · 흐름 자신의 쓰기는 제외하고, 다른 흐름의 변경은 판정한다", () => {
  const TBL = "b-pq-marker-consent";
  const BASE_MS = 1_900_000_000_000;
  const SEC = 1_900_000_000;
  function setupStore() {
    const ddb = createFakeDynamo({ schemas: { [TBL]: Object.freeze(["pk"]) } });
    let ms = BASE_MS;
    const store = createConsentStore({ client: ddb.client, commands, tableName: TBL, now: () => SEC, nowMs: () => ms, syncState: () => "synced" });
    return { store, setMs: (v) => { ms = v; } };
  }
  const recordArgs = (consentRef, consentedAt, transactionId) => ({ accountId: "acct-m", clientId: CLIENT, resource: RES, scope: "mcp:read", consentedAt, consentRef, ...(transactionId ? { transactionId } : {}) });
  async function pinOf(store, tx, rec) {
    const t = await store.getAuthorizationTransaction(tx);
    return store.pinAuthorizationBinding({ transactionId: tx, accountId: "acct-m", clientId: CLIENT, consentRef: rec.consentRef, consentedAt: rec.consentedAt, version: rec.consentVersion, epochAtStart: t.epochAtStart, at: SEC });
  }

  test("같은 흐름의 기록은 그 흐름의 고정을 막지 않는다(자기 쓰기 제외)", async () => {
    const { store, setMs } = setupStore();
    await store.record(recordArgs("ref-m0", SEC - 10));
    setMs(BASE_MS + 10);
    await store.markAuthorizationStart({ transactionId: "tx-m-selfwrite01", clientId: CLIENT, startedAt: SEC, expiresIn: 300 });
    setMs(BASE_MS + 20);
    const w = await store.record(recordArgs("ref-m1", SEC - 5, "tx-m-selfwrite01"));
    assert.equal(w.written, true);
    const rec = await store.get({ accountId: "acct-m", clientId: CLIENT });
    assert.equal((await pinOf(store, "tx-m-selfwrite01", rec)).pinned, true, "자기 쓰기는 고정을 막지 않는다");
  });

  test("다른 흐름이 시작 뒤에 쓴 변경은 이 흐름의 고정을 막는다(같은 ms 포함)", async () => {
    const { store, setMs } = setupStore();
    await store.record(recordArgs("ref-m2", SEC - 10));
    setMs(BASE_MS + 10);
    await store.markAuthorizationStart({ transactionId: "tx-m-otherflow01", clientId: CLIENT, startedAt: SEC, expiresIn: 300 });
    setMs(BASE_MS + 20);
    await store.record(recordArgs("ref-m3", SEC - 5, "tx-m-someone-else01"));
    const rec = await store.get({ accountId: "acct-m", clientId: CLIENT });
    assert.equal((await pinOf(store, "tx-m-otherflow01", rec)).pinned, false, "다른 흐름의 시작 뒤 변경은 막는다");
  });

  test("같은 ms에 쓴 변경은 시작과 같은 시각으로 보고 거부한다(fail-closed)", async () => {
    const { store, setMs } = setupStore();
    await store.record(recordArgs("ref-m4", SEC - 10));
    setMs(BASE_MS + 50);
    await store.record(recordArgs("ref-m5", SEC - 5));
    await store.markAuthorizationStart({ transactionId: "tx-m-same-ms0001", clientId: CLIENT, startedAt: SEC, expiresIn: 300 });
    const rec = await store.get({ accountId: "acct-m", clientId: CLIENT });
    assert.equal((await pinOf(store, "tx-m-same-ms0001", rec)).pinned, false, "같은 ms는 거부한다");
  });
});

describe("RPL-557 · 동의 변경 판정은 인가 시작 시각에서 10초(O-2)를 뺀 값을 경계로 한다", () => {
  const START = NOW * 1000;
  const TBL = "o2-consent";
  for (const [offset, usable] of [[-10_001, true], [-10_000, false], [-9_999, false], [0, false], [1, false]]) {
    test(`표식이 시작 ${offset}ms면 ${usable ? "허용" : "거부"}: 판정, 2단계, 고정이 같은 결과다`, async () => {
      assert.equal(changedAfterStart({ changedAt: START + offset, changedBy: "" }, START, TX_A), !usable);

      const { ddb, step2 } = setup();
      const key = { pk: consentKey("acct-a", CLIENT) };
      ddb.rawPut(CONS, { ...ddb.rawGet(CONS, key), changedAt: START + offset, changedBy: "" });
      ddb.rawPut(CONS, { ...ddb.rawGet(CONS, { pk: authTxKey(TX_A) }), startedAtMs: START });
      const before = ddb.rawGet(CONS, key);
      if (usable) assert.equal((await step2.commit(argsFor(UID_A, TX_A, "acct-a"))).ok, true);
      else {
        await assert.rejects(step2.commit(argsFor(UID_A, TX_A, "acct-a")), { name: "Step2RejectedError" });
        assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX_A) }).closedAt, undefined);
      }
      assert.deepEqual(ddb.rawGet(CONS, key), before, "동의 기록과 표식은 바뀌지 않는다");

      const db = createFakeDynamo({ schemas: { [TBL]: Object.freeze(["pk"]) } });
      let ms = START + offset;
      const store = createConsentStore({ client: db.client, commands, tableName: TBL, now: () => NOW, nowMs: () => ms, syncState: () => "synced" });
      await store.record({ accountId: "acct-a", clientId: CLIENT, resource: RES, scope: "mcp:read", consentedAt: NOW - 20, consentRef: "ref-o2" });
      ms = START;
      await store.markAuthorizationStart({ transactionId: TX_A, clientId: CLIENT, startedAt: NOW, expiresIn: 300 });
      const rec = await store.get({ accountId: "acct-a", clientId: CLIENT });
      const { pinned } = await store.pinAuthorizationBinding({ transactionId: TX_A, accountId: "acct-a", clientId: CLIENT, consentRef: rec.consentRef, consentedAt: rec.consentedAt, version: rec.consentVersion, epochAtStart: 0 });
      assert.equal(pinned, usable);
    });
  }

  for (const [name, uid, tx, account, aConsentedAt] of [["새 동의", UID_B, TX_B, "acct-b", undefined], ["재동의", UID_A, TX_A, "acct-a", NOW - 9 * HOUR]]) {
    test(`앞선 읽기가 늦어져도 표식은 쓰기 직전 시각이다: ${name}`, async () => {
      const { ddb } = setup(aConsentedAt === undefined ? {} : { aConsentedAt });
      let ms = START;
      let sentAt;
      ddb.client.hook = async (command) => {
        if (command === "GetCommand") ms += 7_000; // 저장소 읽기 한 번마다 7초가 걸린다
        if (command === "TransactWriteCommand") sentAt = ms;
      };
      const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW, nowMs: () => ms });
      const r = await step2.commit(argsFor(uid, tx, account));
      assert.ok(sentAt >= START + 21_000, "전제: 읽기가 쓰기보다 먼저 늦어졌다");
      const row = ddb.rawGet(CONS, { pk: consentKey(account, CLIENT) });
      assert.equal(row.consentVersion, r.consentVersion);
      assert.equal(row.changedAt, sentAt);
      assert.equal(ddb.rawGet(CONS, { pk: authTxKey(continuationTxId(tx)) }).startedAtMs, sentAt, "재개 트랜잭션도 같은 시각에 시작한다");
    });
  }

  test("처음 연결과 자기 핸드오프로 기록한 동의는 막히지 않는다", async () => {
    const { ddb, step2 } = setup();
    ddb.rawPut(CONS, { ...ddb.rawGet(CONS, { pk: authTxKey(TX_B) }), startedAtMs: START });
    assert.equal((await step2.commit(argsFor(UID_B, TX_B, "acct-b"))).ok, true);
    const row = ddb.rawGet(CONS, { pk: consentKey("acct-b", CLIENT) });
    assert.equal(row.changedBy, TX_B);
    assert.equal(changedAfterStart(row, START, TX_B), false);
  });
});

// 실패 안내 화면(RPL-447 2차): Origin·CSRF 판정은 그대로다. 브라우저 요청(Accept: text/html)에는 같은 상태 코드로 안내 화면을, 그 밖에는 기존 JSON을 준다.
import { createOAuthLambdaHandler } from "../oauth/lambda-entry.mjs";
import { RECONNECT_HTML } from "../oauth/user-guide.mjs";
describe("실패 안내 · 브라우저에는 재연결 안내 화면, 그 밖에는 기존 JSON(같은 상태 코드)", () => {
  const ISSUER = "https://oauth.example.test";
  const RESOURCE = "https://mcp.example.test/mcp";
  const evt = (headers) => ({ rawPath: "/token", rawQueryString: "", headers, body: "", isBase64Encoded: false, requestContext: { http: { method: "POST", sourceIp: "203.0.113.9" } } });

  test("Origin 403: Accept가 text/html이면 같은 403으로 안내 화면을 주고, 아니면 기존 JSON을 준다", async () => {
    const handler = createOAuthLambdaHandler({ service: { callback: async () => {} }, issuer: ISSUER, resourceId: RESOURCE });
    const html = await handler(evt({ origin: "https://evil.example", accept: "text/html,application/xhtml+xml" }));
    assert.equal(html.statusCode, 403);
    assert.match(html.headers["content-type"], /text\/html/);
    assert.equal(html.body, RECONNECT_HTML);
    assert.equal(html.headers["cache-control"], "no-store");
    const json = await handler(evt({ origin: "https://evil.example", accept: "application/json" }));
    assert.equal(json.statusCode, 403);
    assert.equal(JSON.parse(json.body).error, "origin_not_allowed", "브라우저가 아니면 기존 JSON을 그대로 준다");
  });

  test("login_denied: 쿠키가 없을 때 브라우저에는 같은 403 안내 화면, 그 밖에는 기존 JSON", async () => {
    const h = createLoginInteractionHandler({
      consumer: { consume: async () => ({ ok: false }) }, callbackPath: CB, nonceParam: "bridge",
      loadInteraction: async () => undefined, step2: { clockReady: () => true, commit: async () => ({ ok: true }) }, now: () => NOW,
    });
    const page = await h({ path: CB, query: "?bridge=x", headers: { accept: "text/html" }, invokeNode: undefined });
    assert.equal(page.statusCode, 403);
    assert.equal(page.body, RECONNECT_HTML);
    assert.equal(page.headers["referrer-policy"], "no-referrer");
    const json = await h({ path: CB, query: "?bridge=x", headers: { accept: "application/json" }, invokeNode: undefined });
    assert.equal(json.statusCode, 403);
    assert.equal(JSON.parse(json.body).error, "login_denied");
  });

  test("저장소 장애 503: 브라우저에는 같은 503 안내 화면과 retry-after를, 그 밖에는 기존 JSON을 준다", async () => {
    const h = createLoginInteractionHandler({
      consumer: { consume: async () => { throw new StorageUnavailableError(new Error("throttled")); } }, callbackPath: CB, nonceParam: "bridge",
      loadInteraction: async () => ({ purpose: "login", uid: CB_UID, cid: TX_B, clientId: CLIENT, resource: RES, scope: "mcp:read", bindSecretHash: storedBindSecretHash(BIND_SECRET), expiresAt: NOW + 600 }),
      step2: { clockReady: () => true, commit: async () => ({ ok: true }) }, now: () => NOW,
    });
    const page = await h({ path: CB, query: "?bridge=x", headers: { accept: "text/html", cookie: `_interaction=${CB_UID}; __Host-devai_bind=${BIND_SECRET}` }, invokeNode: undefined });
    assert.equal(page.statusCode, 503);
    assert.equal(page.body, RECONNECT_HTML);
    assert.equal(page.headers["retry-after"], "5");
    const json = await h({ path: CB, query: "?bridge=x", headers: { accept: "application/json", cookie: `_interaction=${CB_UID}; __Host-devai_bind=${BIND_SECRET}` }, invokeNode: undefined });
    assert.equal(json.statusCode, 503);
    assert.equal(JSON.parse(json.body).error, "StorageUnavailable");
  });
});
