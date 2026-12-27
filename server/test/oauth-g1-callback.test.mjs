// RPL-447 G1 콜백 통합 시험(계약 §10.2 G1, 발효본 4427d5c). 콜백 경로 전체를 본다: 쿠키 → uid → 1단계 소비 → 2단계 TransactWrite → 세션 완료 주입.
// 저장소는 가짜 DynamoDB다. 세션 완료(oidc-provider interactionFinished)는 주입 fake다. AWS와 Identity를 호출하지 않는다(실제 연결 NOT_RUN).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { createLoginBridgeConsumer, createLoginInteractionHandler, LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { createHandoffStep2 } from "../oauth/handoff-step2.mjs";
import { authTxKey, consentKey } from "../oauth/consent-store.mjs";
import { createClockMonitor } from "../oauth/clock-sync.mjs";
import { bindingHash, storedBindSecretHash } from "../oauth/bind.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const HANDOFF = "g1-cb-handoff";
const STATE = "g1-cb-state";
const CONS = "g1-cb-consent";
const CB = "/interaction/login-callback";
const NOW = 1_800_000_000;
const NONCE = "test-only-nonce-0123456789abcdef0123456789abcdef";
const CLIENT = "g1-cb-client";
const ACCOUNT = "acct-g1-cb";
const UID = "uid-g1-cb-1";
const TX = "tx-g1-cb-000000001";
const BIND_SECRET = "test-only-bind-secret-".padEnd(43, "x");
const COOKIE = `_interaction=${UID}; __Host-devai_bind=${BIND_SECRET}`;

// 저장소와 핸들러를 만든다. 옵션으로 상황(세대 고정·기존 동의)을 바꾼다.
// 핸드오프는 Core가 동의 화면 확정 뒤에만 기록한다(계약 §10.2 2단계, R2-3). 여기서는 그 확정 뒤 상태를 만든다.
function setup({ cookie = COOKIE, pinned = false, consentVersion, consentExtra = {}, account = {}, syncState = () => "synced" } = {}) {
  const ddb = createFakeDynamo({ schemas: { [HANDOFF]: Object.freeze(["nonceHash"]), [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
  ddb.rawPut(HANDOFF, {
    nonceHash: sha256Hex(NONCE), purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", accountId: ACCOUNT, clientId: CLIENT, interactionUid: UID,
    bindingHash: bindingHash(BIND_SECRET, UID), createdAt: NOW - 1, expiresAt: NOW + 60, consentedAt: NOW - 2,
  });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID), scope: "mcp:read", uid: UID });
  ddb.rawPut(CONS, {
    pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0,
    ...(pinned ? { boundRef: "ref-old", boundAt: NOW - 100, boundVersion: "v-old" } : {}),
  });
  if (consentVersion !== undefined) {
    ddb.rawPut(CONS, { pk: consentKey(ACCOUNT, CLIENT), accountId: ACCOUNT, clientId: CLIENT, consentRef: "ref-old", consentedAt: NOW - 100, consentVersion, ...consentExtra });
  }
  const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED", ...account }) });
  const step2 = createHandoffStep2({ syncState: (...args) => syncState(...args), client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
  const finished = [];
  const handler = createLoginInteractionHandler({
    consumer, callbackPath: CB, nonceParam: "bridge",
    // 서버 interaction 읽기: oidc Interaction의 uid와 cid(인가 트랜잭션 식별자, D6). 실제 로더는 NOT_RUN(주입 fake).
    loadInteraction: async () => ({ purpose: "login", uid: UID, cid: TX, clientId: CLIENT, resource: "https://mcp.example.test/mcp", scope: "mcp:read", bindSecretHash: storedBindSecretHash(BIND_SECRET), expiresAt: NOW + 600 }),
    step2,
    finishInteraction: async (ctx) => { finished.push(ctx); return { statusCode: 302, headers: { location: "/" } }; },
    now: () => NOW,
  });
  const req = (query = `?bridge=${NONCE}&uid=${UID}`) => ({ path: CB, query, headers: cookie === null ? {} : { cookie } });
  return { ddb, handler, req, finished };
}

const handoffRow = (ddb) => ddb.rawGet(HANDOFF, { nonceHash: sha256Hex(NONCE) });

describe("G1 콜백 통합 · 성공 경로", () => {
  test("쿠키·uid·1단계·2단계가 맞으면 세션 완료를 한 번 부르고, 동의 결합값(nonce 해시)을 Consent#·AuthTx·Interaction에 남긴다", async () => {
    const { ddb, handler, req, finished } = setup();
    const res = await handler(req());
    assert.equal(res.statusCode, 302);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].accountId, ACCOUNT);
    assert.equal(finished[0].uid, UID);
    const ref = sha256Hex(NONCE);
    const consent = ddb.rawGet(CONS, { pk: consentKey(ACCOUNT, CLIENT) });
    assert.equal(consent.consentRef, ref, "Consent#의 consentRef는 핸드오프 nonce 해시다");
    assert.equal(consent.consentedAt, NOW - 2, "consentedAt은 핸드오프 값이다");
    assert.equal(typeof consent.consentVersion, "string");
    const tx = ddb.rawGet(CONS, { pk: authTxKey(TX) });
    assert.equal(tx.closedAt, NOW);
    assert.equal(tx.boundRef, ref);
    assert.equal(tx.boundAt, NOW - 2);
    assert.equal(tx.boundVersion, consent.consentVersion);
    const it = ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) });
    assert.equal(it.handoffConsumedAt, NOW);
    assert.equal(it.accountId, ACCOUNT);
    assert.equal(it.consentRef, ref);
    assert.equal(handoffRow(ddb).consumedAt, NOW, "1단계 소비 표식이 남는다");
  });
});

describe("G1 콜백 통합 · 실패 경로(세션을 만들지 않고, 새 /authorize 안내)", () => {
  test("쿠키 없음: 403, 핸드오프를 소비하지 않고 세션을 만들지 않는다", async () => {
    const { ddb, handler, req, finished } = setup({ cookie: null });
    const res = await handler(req());
    assert.equal(res.statusCode, 403);
    assert.equal(finished.length, 0);
    assert.equal(handoffRow(ddb).consumedAt, undefined);
    assert.equal(ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) }).handoffConsumedAt, undefined);
  });

  // RPL-447 D1(Main 판단): 쿼리 uid는 판정에 쓰지 않는다. 쿠키 uid가 기준이므로 쿼리 uid가 달라도 쿠키 uid로 진행한다.
  test("쿼리 uid가 쿠키 uid와 달라도 쿠키 uid로 진행한다(판정에 쓰지 않는다)", async () => {
    const { handler, req, finished } = setup();
    const res = await handler(req(`?bridge=${NONCE}&uid=uid-other`));
    assert.equal(res.statusCode, 302);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].uid, UID);
  });

  test("세대 불일치: 고정 세대가 저장된 동의와 다르면 2단계가 거부한다. 403과 새 /authorize 안내, 동의·AuthTx·Interaction은 그대로다", async () => {
    const { ddb, handler, req, finished } = setup({ pinned: true, consentVersion: "v-new" });
    const res = await handler(req());
    assert.equal(res.statusCode, 403);
    assert.match(res.body, /새 \/authorize/);
    assert.equal(finished.length, 0, "세션을 만들지 않는다");
    const consent = ddb.rawGet(CONS, { pk: consentKey(ACCOUNT, CLIENT) });
    assert.equal(consent.consentVersion, "v-new", "동의 세대를 바꾸지 않는다");
    assert.equal(consent.consentRef, "ref-old");
    assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX) }).closedAt, undefined, "인가 트랜잭션을 닫지 않는다(새 /authorize로만 복구)");
    assert.equal(ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) }).handoffConsumedAt, undefined);
  });
});

// 부록 P.6: 핸드오프의 consentedAt(NOW - 2)이 계정의 mcpRevokedAfter보다 뒤일 때만 진행한다.
describe("RPL-631 · 콜백은 동의 시각과 계정의 차단 시각을 비교한다", () => {
  for (const [name, mcpRevokedAfter] of [["같은 시각", NOW - 2], ["동의보다 뒤", NOW - 1], ["현재보다 뒤", NOW + 8]]) {
    test(`${name}: 403이고 동의 기록과 세션이 없다`, async () => {
      const { ddb, handler, req, finished } = setup({ account: { mcpRevokedAfter } });
      assert.equal((await handler(req())).statusCode, 403);
      assert.equal(finished.length, 0);
      assert.equal(ddb.rawGet(CONS, { pk: consentKey(ACCOUNT, CLIENT) }), undefined);
      assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX) }).closedAt, undefined);
    });
  }

  test("동의가 1초 뒤면 진행하고, 차단 시각보다 앞선 기존 동의는 새 동의로 바꾼다", async () => {
    const { ddb, handler, req, finished } = setup({
      account: { mcpRevokedAfter: NOW - 3 }, consentVersion: "v-old", consentExtra: { resource: "https://mcp.example.test/mcp", scope: "mcp:read" },
    });
    assert.equal((await handler(req())).statusCode, 302);
    assert.equal(finished.length, 1);
    const consent = ddb.rawGet(CONS, { pk: consentKey(ACCOUNT, CLIENT) });
    assert.equal(consent.consentedAt, NOW - 2);
    assert.notEqual(consent.consentVersion, "v-old");
  });
});

describe("RPL-557 · 콜백은 소비 전과 동의 기록 직전에 시계 판독을 확인한다", () => {
  /** 실제 판독기와 가짜 시계. ms(벽시계, monotonic)만큼 움직인다. */
  function monitor() {
    const c = { wall: 1_000_000, mono: 0n };
    const m = createClockMonitor({ now: () => c.wall, hrtime: () => c.mono });
    return { m, move: (wall, mono) => { c.wall += wall; c.mono += BigInt(mono) * 1_000_000n; } };
  }
  const BAD = {
    "역행": () => { const { m, move } = monitor(); m.beginInvocation(); return { m, spoil: () => move(-1, 0) }; },
    "불연속": () => { const { m, move } = monitor(); m.beginInvocation(); return { m, spoil: () => move(10_001, 0) }; },
    "판독기 예외": () => { let bad = false; return { m: { state: () => { if (bad) throw new Error("clock read failed"); return "synced"; } }, spoil: () => { bad = true; } }; },
  };
  const untouched = (ddb) => {
    assert.equal(ddb.rawGet(CONS, { pk: consentKey(ACCOUNT, CLIENT) }), undefined, "동의 기록이 없다");
    assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX) }).closedAt, undefined, "인가 트랜잭션이 그대로다");
    assert.equal(ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) }).handoffConsumedAt, undefined);
  };

  test("정상: 벽시계와 monotonic이 함께 가면 통과한다", async () => {
    const { m, move } = monitor();
    m.beginInvocation();
    move(8_000, 8_000);
    const { handler, req, finished } = setup({ syncState: () => m.state() });
    assert.equal((await handler(req())).statusCode, 302);
    assert.equal(finished.length, 1);
  });

  for (const [name, make] of Object.entries(BAD)) {
    test(`소비 전 ${name}: 503이고 핸드오프가 남아 같은 요청을 다시 쓸 수 있다`, async () => {
      const { m, spoil } = make();
      let read = () => m.state();
      const { ddb, handler, req, finished } = setup({ syncState: () => read() });
      spoil();
      const res = await handler(req());
      assert.equal(res.statusCode, 503);
      assert.equal(JSON.parse(res.body).error, "StorageUnavailable");
      assert.equal(res.headers["retry-after"], "5");
      assert.equal(finished.length, 0);
      assert.equal(handoffRow(ddb).consumedAt, undefined);
      untouched(ddb);
      read = () => "synced";
      assert.equal((await handler(req())).statusCode, 302);
    });

    test(`소비 뒤 ${name}: 동의 기록과 세션 없이 새 /authorize를 안내한다`, async () => {
      const { m, spoil } = make();
      const { ddb, handler, req, finished } = setup({ syncState: () => m.state() });
      ddb.client.hook = async (command, input) => { if (command === "GetCommand" && input.Key?.pk === authTxKey(TX)) spoil(); };
      const res = await handler(req());
      assert.equal(res.statusCode, 403);
      assert.match(res.body, /새 \/authorize/);
      assert.equal(finished.length, 0);
      assert.equal(handoffRow(ddb).consumedAt, NOW);
      untouched(ddb);
    });
  }

  test("요청 기준점이 없으면 소비하지 않는다", async () => {
    const { m } = monitor();
    const { ddb, handler, req } = setup({ syncState: () => m.state() });
    assert.equal((await handler(req())).statusCode, 503);
    assert.equal(handoffRow(ddb).consumedAt, undefined);
  });

  test("판독기가 없으면 2단계를, 시계 확인이 없는 2단계로는 콜백을 만들 수 없다", () => {
    const { ddb } = setup();
    assert.throws(() => createHandoffStep2({ client: ddb.client, commands, stateTable: STATE, consentTable: CONS }), /syncState/);
    assert.throws(() => createLoginInteractionHandler({
      consumer: {}, callbackPath: CB, nonceParam: "bridge", loadInteraction: async () => undefined, step2: { commit: async () => ({ ok: true }) }, finishInteraction: async () => ({}),
    }), /2단계/);
  });
});
