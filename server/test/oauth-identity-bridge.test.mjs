// Identity Bridge login_bridge 핸드오프 소비 테스트 (RPL-448 2단계). 가짜 DynamoDB만 쓴다. AWS와 Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { StorageUnavailableError, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { createDisconnectHandoffConsumer, createLoginBridgeConsumer, createLoginInteractionHandler, DISCONNECT_PURPOSE, LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { bindingHash, storedBindSecretHash } from "../oauth/bind.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const HANDOFF = "assembly-identity-handoff";
const NOW = 1_800_000_000;
const NONCE = "test-only-nonce-0123456789abcdef0123456789abcdef";
const BINDING = "test-only-binding-hash";
const CLIENT_ID = "rpl448-bridge-client";
const ACCOUNT = "acct-bridge-1";

function setup({ purpose = LOGIN_BRIDGE_PURPOSE, expiresAt = NOW + 60, consented = true, consumedAt } = {}) {
  const ddb = createFakeDynamo({ schemas: { [HANDOFF]: Object.freeze(["nonceHash"]) } });
  const item = { nonceHash: sha256Hex(NONCE), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: BINDING, createdAt: NOW - 1, expiresAt };
  if (purpose !== null) item.purpose = purpose; // null이면 purpose 속성을 넣지 않는다
  if (consented) item.consentedAt = NOW - 2;
  if (consumedAt !== undefined) item.consumedAt = consumedAt;
  if (purpose === LOGIN_BRIDGE_PURPOSE) item.scope = "mcp:read";
  ddb.rawPut(HANDOFF, item);
  const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED" }) });
  return { ddb, consumer };
}

const DENIED = { ok: false, status: 403, error: "login_denied" };

describe("login_bridge 소비 (계약 §10.2 4단계, §17.2.b 조건식 + purpose)", () => {
  test("정상: 1회 소비하면 accountId를 돌려준다", async () => {
    const { consumer } = setup();
    const res = await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
    assert.equal(res.ok, true);
    assert.equal(res.accountId, ACCOUNT);
  });

  test("소비됨: 두 번째 소비는 거부이고 성공 응답과 구분되지 않는다", async () => {
    const { consumer } = setup();
    await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("만료: 만료 뒤에는 거부다", async () => {
    const { consumer } = setup({ expiresAt: NOW - 1 });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("purpose 불일치(disconnect 핸드오프를 login_bridge로): 거부다", async () => {
    const { consumer } = setup({ purpose: "disconnect" });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("purpose가 없는 기존 핸드오프는 거부다(fail-closed)", async () => {
    const { consumer } = setup({ purpose: null });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("결합값 또는 clientId가 다르면 거부다", async () => {
    const { consumer } = setup();
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: "other", clientId: CLIENT_ID }), DENIED);
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: "other-client" }), DENIED);
  });

  test("동의 기록(consentedAt)이 없으면 거부다", async () => {
    const { consumer } = setup({ consented: false });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("알 수 없는 nonce는 거부다", async () => {
    const { consumer } = setup();
    assert.deepEqual(await consumer.consume({ nonce: "no-such-nonce", bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("Identity·저장소 장애(스로틀)는 503 StorageUnavailable 오류다", async () => {
    const { ddb } = setup();
    const throttled = { config: ddb.client.config, send: async () => { throw Object.assign(new Error("t"), { name: "ProvisionedThroughputExceededException" }); } };
    const consumer = createLoginBridgeConsumer({ client: throttled, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED" }) });
    await assert.rejects(consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), (err) => err instanceof StorageUnavailableError);
  });

  test("nonce 원문이 없으면 저장소에 묻지 않고 거부다", async () => {
    const { consumer } = setup();
    assert.deepEqual(await consumer.consume({ nonce: "", bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });
});

describe("interactionHandler: uid·쿠키 게이트 → 소비 → 세션 완료 주입점 (성공은 finishInteraction 뒤에만)", () => {
  const UID = "test-only-interaction-uid";
  const CB = "/interaction/login-callback";
  const BIND_SECRET = "test-only-bind-secret-".padEnd(43, "x"); // 43자 base64url 형식
  const OTHER_SECRET = "other-browser-secret-".padEnd(43, "y");
  const interactionRec = (over = {}) => ({ purpose: "login", uid: UID, cid: "tx-bridge-000000001", clientId: CLIENT_ID, resource: "https://mcp.example.test/mcp", scope: "mcp:read", bindSecretHash: storedBindSecretHash(BIND_SECRET), expiresAt: NOW + 600, ...over });
  const COOKIE = `_interaction=${UID}; __Host-devai_bind=${BIND_SECRET}`;
  const okConsumer = (calls) => ({ consume: async (args) => { calls.n += 1; calls.args = args; return { ok: true, accountId: ACCOUNT, clientId: CLIENT_ID, consentedAt: NOW, interactionUid: UID, scope: "mcp:read" }; } });
  const make = (consumer, extra = {}) => createLoginInteractionHandler({
    consumer, callbackPath: CB, nonceParam: "bridge",
    loadInteraction: async () => interactionRec(),
    step2: { clockReady: () => true, commit: async () => ({ ok: true }) },
    now: () => NOW,
    ...extra,
  });
  const req = (query, cookie = COOKIE) => ({ path: CB, query, headers: cookie === null ? {} : { cookie } });

  test("설정(콜백 경로·nonce 파라미터)이 없으면 만들지 않는다", () => {
    const { consumer } = setup();
    assert.throws(() => createLoginInteractionHandler({ consumer, callbackPath: "", nonceParam: "n" }));
    assert.throws(() => createLoginInteractionHandler({ consumer, callbackPath: "/cb", nonceParam: "" }));
    assert.throws(() => createLoginInteractionHandler({ consumer, callbackPath: "/cb", nonceParam: "n", finishInteraction: "x" }));
  });

  test("다른 경로는 404다", async () => {
    const calls = { n: 0 };
    const handler = make(okConsumer(calls));
    assert.equal((await handler({ path: "/interaction/other", query: "", headers: {} })).statusCode, 404);
    assert.equal(calls.n, 0);
  });

  test("O472-M03: __Host-devai_bind 쿠키가 없으면 403이고 소비하지 않는다", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls))(req(`?bridge=${NONCE}&uid=${UID}`, `_interaction=${UID}`));
    assert.equal(res.statusCode, 403);
    assert.equal(calls.n, 0);
  });

  test("O472-M03: bind 쿠키 값이 저장된 해시와 다르면 403이고 소비하지 않는다", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls))(req(`?bridge=${NONCE}&uid=${UID}`, `_interaction=${UID}; __Host-devai_bind=${OTHER_SECRET}`));
    assert.equal(res.statusCode, 403);
    assert.equal(calls.n, 0);
  });

  test("O472-M03: 쿼리에 위조 bindingHash를 넣으면 403이고 소비하지 않는다(요청 값은 신뢰 근거가 아니다)", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls))(req(`?bridge=${NONCE}&uid=${UID}&bindingHash=${BINDING}`));
    assert.equal(res.statusCode, 403);
    assert.equal(calls.n, 0);
  });

  test("O472-M03: 서버 interaction 레코드가 없거나, purpose가 다르거나, 만료됐으면 403이고 소비하지 않는다", async () => {
    for (const load of [async () => undefined, async () => interactionRec({ purpose: "disconnect" }), async () => interactionRec({ expiresAt: NOW })]) {
      const calls = { n: 0 };
      const res = await make(okConsumer(calls), { loadInteraction: load })(req(`?bridge=${NONCE}&uid=${UID}`));
      assert.equal(res.statusCode, 403);
      assert.equal(calls.n, 0);
    }
  });

  test("O472-M03: 서버 interaction 읽기가 저장소 오류면 503이고 소비하지 않는다", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls), { loadInteraction: async () => { throw new StorageUnavailableError(new Error("throttle")); } })(req(`?bridge=${NONCE}&uid=${UID}`));
    assert.equal(res.statusCode, 503);
    assert.equal(calls.n, 0);
  });

  test("O472-M03: 정상 흐름은 서버가 재계산한 bindingHash와 레코드의 clientId로 소비한다", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls), { finishInteraction: async () => ({ statusCode: 302, headers: {} }) })(req(`?bridge=${NONCE}&uid=${UID}`));
    assert.equal(res.statusCode, 302);
    assert.equal(calls.n, 1);
    assert.equal(calls.args.bindingHash, bindingHash(BIND_SECRET, UID));
    assert.equal(calls.args.clientId, CLIENT_ID);
  });

  test("상호작용 쿠키가 없으면 403이고 소비하지 않는다", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls))(req(`?bridge=${NONCE}&uid=${UID}`, null));
    assert.equal(res.statusCode, 403);
    assert.equal(calls.n, 0);
  });

  // RPL-447 D1(Main 판단, 계약 §10.2 콜백 쿼리는 nonce 하나): 쿼리 uid는 판정에 쓰지 않는다. 쿠키 uid가 기준이다.
  test("쿼리 uid가 달라도 쿠키 uid로 판정하고 소비한다(finishInteraction이 없으니 503)", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls))(req(`?bridge=${NONCE}&uid=other-uid`));
    assert.equal(res.statusCode, 503);
    assert.equal(calls.n, 1);
    assert.equal(calls.args.bindingHash, bindingHash(BIND_SECRET, UID));
  });

  test("쿼리 uid가 없어도 쿠키 uid로 판정하고 소비한다(finishInteraction이 없으니 503)", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls))(req(`?bridge=${NONCE}`));
    assert.equal(res.statusCode, 503);
    assert.equal(calls.n, 1);
  });

  test("소비가 거부되면 403 login_denied이고 finishInteraction을 부르지 않는다", async () => {
    let finished = 0;
    const handler = make({ consume: async () => ({ ok: false, status: 403, error: "login_denied" }) }, { finishInteraction: async () => { finished += 1; return { statusCode: 302 }; } });
    const res = await handler(req(`?bridge=wrong&uid=${UID}`));
    assert.equal(res.statusCode, 403);
    assert.equal(JSON.parse(res.body).error, "login_denied");
    assert.equal(finished, 0);
  });

  test("소비 중 저장소 오류는 503 StorageUnavailable이고 finishInteraction을 부르지 않는다", async () => {
    let finished = 0;
    const handler = make({ consume: async () => { throw new StorageUnavailableError(new Error("throttle")); } }, { finishInteraction: async () => { finished += 1; return { statusCode: 302 }; } });
    const res = await handler(req(`?bridge=${NONCE}&uid=${UID}`));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, "StorageUnavailable");
    assert.equal(finished, 0);
  });

  test("소비에 성공해도 finishInteraction이 없으면 503 LoginUnavailable(세션 미연결, fail-closed)", async () => {
    const calls = { n: 0 };
    const res = await make(okConsumer(calls))(req(`?bridge=${NONCE}&uid=${UID}`));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, "LoginUnavailable");
    assert.equal(calls.n, 1);
  });

  test("소비 성공 시에만 finishInteraction을 uid·accountId와 함께 부르고, 그 응답을 낸다", async () => {
    let seen;
    const handler = make(okConsumer({ n: 0 }), { finishInteraction: async ({ invokeNode, ...rest }) => { seen = { rest, hasInvoke: typeof invokeNode }; return { statusCode: 302, headers: { location: "https://client.example.test/cb" } }; } });
    const res = await handler(req(`?bridge=${NONCE}&uid=${UID}`));
    assert.equal(res.statusCode, 302);
    assert.deepEqual(seen.rest, { uid: UID, accountId: ACCOUNT, clientId: CLIENT_ID });
  });
});

describe("소비 뒤 account_status 재확인 (계약 §10.2 4단계)", () => {
  test("계정이 ACTIVE이고 devAiAccess가 GRANTED면 통과한다", async () => {
    const { ddb } = setup();
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED" }) });
    assert.equal((await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID })).ok, true);
  });

  test("탈퇴 등 ACTIVE가 아니면 거부다(세션을 만들지 않는다)", async () => {
    const { ddb } = setup();
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "WITHDRAWN", devAiAccess: "GRANTED" }) });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("devAiAccess가 GRANTED가 아니면 거부다", async () => {
    const { ddb } = setup();
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: null }) });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("계정 상태 읽기가 실패하면 503 오류다(없음으로 보지 않는다)", async () => {
    const { ddb } = setup();
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => { throw new Error("read failed"); } });
    await assert.rejects(consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), (err) => err instanceof StorageUnavailableError);
  });
});

describe("disconnect 핸드오프 소비 (계약 §10.2.b purpose = disconnect 조건식)", () => {
  function setupDisconnect({ purpose = DISCONNECT_PURPOSE, disconnectKey = "dk-test-1", withKey = true } = {}) {
    const ddb = createFakeDynamo({ schemas: { [HANDOFF]: Object.freeze(["nonceHash"]) } });
    const item = { nonceHash: sha256Hex(NONCE), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: BINDING, createdAt: NOW - 1, expiresAt: NOW + 60, purpose, interactionUid: "iuid-1" };
    if (withKey) item.disconnectKey = disconnectKey;
    if (purpose === LOGIN_BRIDGE_PURPOSE) item.scope = "mcp:read";
  ddb.rawPut(HANDOFF, item);
    return createDisconnectHandoffConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW });
  }

  test("정상: 1회 소비하면 accountId와 disconnectKey를 돌려준다", async () => {
    const consumer = setupDisconnect();
    const res = await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
    assert.equal(res.ok, true);
    assert.equal(res.accountId, ACCOUNT);
    assert.equal(res.disconnectKey, "dk-test-1");
  });

  test("재사용은 거부다", async () => {
    const consumer = setupDisconnect();
    await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("login_bridge 핸드오프를 disconnect로 소비하면 거부다(purpose 교차 거부)", async () => {
    const consumer = setupDisconnect({ purpose: LOGIN_BRIDGE_PURPOSE });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("disconnectKey가 없는 핸드오프는 거부다", async () => {
    const consumer = setupDisconnect({ withKey: false });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });
});

describe("scope 결합 (계약 §10.2 #116 G5, 미발효 · RPL-447)", () => {
  const UID = "test-only-interaction-uid";
  const CB = "/interaction/login-callback";
  const BIND_SECRET = "test-only-bind-secret-".padEnd(43, "x");
  const COOKIE = `_interaction=${UID}; __Host-devai_bind=${BIND_SECRET}`;
  const rec = (scope) => ({ purpose: "login", uid: UID, cid: "tx-bridge-000000001", clientId: CLIENT_ID, resource: "https://mcp.example.test/mcp", scope, bindSecretHash: storedBindSecretHash(BIND_SECRET), expiresAt: NOW + 600 });
  const run = async (handoffScope, interactionScope) => {
    const counts = { step2: 0, finish: 0 };
    const handler = createLoginInteractionHandler({
      consumer: { consume: async () => ({ ok: true, accountId: ACCOUNT, clientId: CLIENT_ID, consentedAt: NOW, interactionUid: UID, scope: handoffScope }) },
      callbackPath: CB, nonceParam: "bridge", loadInteraction: async () => rec(interactionScope),
      step2: { clockReady: () => true, commit: async () => { counts.step2 += 1; return { ok: true }; } },
      finishInteraction: async () => { counts.finish += 1; return { statusCode: 302, headers: {} }; },
      now: () => NOW,
    });
    const res = await handler({ path: CB, query: `?bridge=${NONCE}`, headers: { cookie: COOKIE } });
    return { res, counts };
  };
  test("scope가 같으면 통과한다(순서·중복이 달라도 정규화 후 같으면 통과)", async () => {
    assert.equal((await run("mcp:read", "mcp:read")).res.statusCode, 302);
    const r = await run("a:x b:y", "b:y a:x a:x");
    assert.equal(r.res.statusCode, 302);
  });
  test("scope가 다르면 restartDenied이고 step2(동의 세대·Grant 경로)와 세션 완료를 부르지 않는다", async () => {
    const { res, counts } = await run("mcp:read mcp:write", "mcp:read");
    assert.equal(res.statusCode, 403);
    assert.match(JSON.parse(res.body).error_description, /처음부터/);
    assert.deepEqual(counts, { step2: 0, finish: 0 });
  });
  test("핸드오프에 scope가 없으면 restartDenied이고 step2·세션 완료를 부르지 않는다", async () => {
    for (const hs of [undefined, "", "bad scope!"]) {
      const { res, counts } = await run(hs, "mcp:read");
      assert.equal(res.statusCode, 403);
      assert.deepEqual(counts, { step2: 0, finish: 0 });
    }
  });
  test("소비자는 핸드오프의 scope를 돌려주고, 없으면 undefined다", async () => {
    const { consumer } = setup();
    assert.equal((await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID })).scope, "mcp:read");
    const { ddb } = setup({ purpose: LOGIN_BRIDGE_PURPOSE });
    ddb.rawPut(HANDOFF, { nonceHash: sha256Hex(NONCE), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: BINDING, createdAt: NOW - 1, expiresAt: NOW + 60, purpose: LOGIN_BRIDGE_PURPOSE, consentedAt: NOW - 2 });
    const c2 = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED" }) });
    assert.equal((await c2.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID })).scope, undefined);
  });
  test("accountStatusOf 주입이 없으면 소비자 생성 단계에서 던진다(fail-closed)", () => {
    const ddb = createFakeDynamo({ schemas: { [HANDOFF]: Object.freeze(["nonceHash"]) } });
    assert.throws(() => createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF }), /계정 상태/);
    assert.throws(() => createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, accountStatusOf: "x" }), /계정 상태/);
  });
});

describe("RPL-631 · 소비 뒤 판정은 핸드오프의 consentedAt을 기준으로 한다", () => {
  const consume = async (account, consentedAt = NOW - 2) => {
    const { ddb } = setup();
    ddb.rawPut(HANDOFF, { ...ddb.rawGet(HANDOFF, { nonceHash: sha256Hex(NONCE) }), consentedAt });
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED", ...account }) });
    return consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
  };
  test("같은 시각은 거부, 1초 뒤는 허용한다", async () => {
    assert.deepEqual(await consume({ mcpRevokedAfter: NOW - 2 }), DENIED);
    assert.equal((await consume({ mcpRevokedAfter: NOW - 3 })).ok, true);
  });
  test("형식이 깨진 값은 거부한다", async () => {
    for (const bad of [String(NOW - 3), "2027-01-15T08:00:00Z", Number.NaN, {}]) {
      assert.deepEqual(await consume({ mcpRevokedAfter: bad }), DENIED, `mcpRevokedAfter ${String(bad)}`);
    }
    assert.deepEqual(await consume({}, NOW - 2.5), DENIED, "정수가 아닌 consentedAt");
    assert.deepEqual(await consume({}, "2027-01-15T08:00:00Z"), DENIED, "문자열 consentedAt");
  });
  test("차단 시각이 없으면 지금처럼 허용한다", async () => {
    assert.equal((await consume({})).ok, true);
  });
});

describe("RPL-557 · 연결값의 만료 경계", () => {
  test("만료 시각과 같은 초면 거부하고 소비하지 않으며, 1초 전이면 허용한다", async () => {
    const at = setup({ expiresAt: NOW });
    assert.deepEqual(await at.consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
    assert.equal(at.ddb.rawGet(HANDOFF, { nonceHash: sha256Hex(NONCE) }).consumedAt, undefined);
    assert.equal((await setup({ expiresAt: NOW + 1 }).consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID })).ok, true);
  });
});
