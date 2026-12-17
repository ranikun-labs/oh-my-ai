// RPL-447 시험: (1) 사용자 A의 재동의·재사용이 사용자 B의 진행 중 AuthTx를 거부하지 않는다(B-PQ, A안).
// (2) 로그인 완료 콜백은 이전 브라우저 세션을 분리한 뒤에만 세션을 완료한다(계정 전환). Grant·Consent는 건드리지 않는다.
// 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다. 실제 oidc-provider 왕복(resume 303 뒤 Y 코드 발급)은 이 파일 범위 밖이며 NOT_RUN이다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createHandoffStep2 } from "../oauth/handoff-step2.mjs";
import { authTxKey, consentKey, clientEpochKey } from "../oauth/consent-store.mjs";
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
  const step2 = createHandoffStep2({ client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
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
    step2: { commit: async () => { order.push("step2"); return { ok: true }; } },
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

  test("분리 저장 실패: 세션을 완료하지 않고 503으로 닫는다(JSON 세션 없음, 이전 계정으로 코드 없음)", async () => {
    const { handler, order } = callbackHarness({ detach: async () => { throw new StorageUnavailableError(new Error("throttled")); } });
    const r = await handler(cbInput("; _session=OLD"));
    assert.equal(r.statusCode, 503);
    assert.ok(!order.some((x) => x.startsWith("finish")), "분리 실패면 세션 완료 주입을 부르지 않는다");
  });

  test("이전 세션 쿠키가 없어도 분리 쓰기는 같은 순서로 한 번 한다(같은 계정 재로그인도 같은 경로)", async () => {
    const { handler, order } = callbackHarness();
    const r = await handler(cbInput());
    assert.equal(r.statusCode, 303);
    assert.deepEqual(order, ["step2", `detach:${CB_UID}`, "finish:acct-y"]);
  });
});
