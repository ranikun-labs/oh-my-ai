// 로그인 시작 G3 조립 시험 (RPL-447). 계약 platform-v2-auth-contract.md §10.2 G3·M-9·쿠키 규칙·로그인 콜백 계약.
// 실제 oidc-provider와 가짜 DynamoDB·Parameter만 쓴다. Identity는 가짜다(핸드오프를 직접 넣고 콜백을 호출한다).
// 로그인 시작(LoginInteraction 기록, __Host-devai_bind 발급, Identity로 302)은 조립 설정에서 만들어져야 한다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, loginDepsFromEnv, OAUTH_ENV_NAMES, OAUTH_OPTIONAL_ENV_NAMES } from "../oauth/assemble.mjs";
import { createClockMonitor } from "../oauth/clock-sync.mjs";
import { buildOAuthDeps, createOAuthLambdaEntry } from "../oauth/lambda-handler.mjs";
import { LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { BIND_COOKIE_NAME, bindingHash, storedBindSecretHash } from "../oauth/bind.mjs";
import { sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { createOAuthLambdaHandler } from "../oauth/lambda-entry.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "rpl447-g3-client";
const ACCOUNT = "acct-g3-1";
const TOKEN = "g3-token-table"; // OAUTH_TOKEN_TABLE(oidc Interaction과 LoginInteraction 레코드가 함께 있다)
const STATUS = "g3-status-table";
const CONSENT = "g3-consent-table";
const HANDOFF = "g3-handoff-table";
const JWK_PARAM = "g3-jwk";
const COOKIE_PARAM = "g3-cookie-keys";
const BASE = "/oauth-consent"; // OAUTH_CONSENT_PATH
const IDENTITY_LOGIN = "https://identity.example.test/login"; // OAUTH_IDENTITY_LOGIN_URL
const LOGIN_CB = "/oauth/login/callback"; // 계약 고정 콜백 경로
const now = () => Math.floor(Date.now() / 1000);

const fullEnv = {
  [OAUTH_ENV_NAMES.issuer]: ISSUER,
  [OAUTH_ENV_NAMES.resourceId]: RESOURCE,
  [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
  [OAUTH_ENV_NAMES.tokenTable]: TOKEN,
  [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
  [OAUTH_ENV_NAMES.consentTable]: CONSENT,
  [OAUTH_ENV_NAMES.providerJwkParam]: JWK_PARAM,
  [OAUTH_ENV_NAMES.cookieKeysParam]: COOKIE_PARAM,
  [OAUTH_OPTIONAL_ENV_NAMES.consentPath]: BASE,
  [OAUTH_OPTIONAL_ENV_NAMES.identityLoginUrl]: IDENTITY_LOGIN,
  [OAUTH_OPTIONAL_ENV_NAMES.handoffTable]: HANDOFF,
};

async function parameterStore() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "g3-kid", alg: "ES256", use: "sig" };
  const values = { [JWK_PARAM]: JSON.stringify(jwk), [COOKIE_PARAM]: JSON.stringify([crypto.randomBytes(32).toString("base64url")]) };
  return async (name) => values[name];
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const authQuery = (state) => new URLSearchParams({
  client_id: CLIENT_ID, response_type: "code", redirect_uri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
  resource: RESOURCE, code_challenge: b64u(crypto.createHash("sha256").update(`v-${state}`).digest()), code_challenge_method: "S256", state,
}).toString();
const uidOf = (loc) => new URL(loc, ISSUER).pathname.split("/").pop();
const pathOf = (loc) => { const u = new URL(loc, ISSUER); return `${u.pathname}${u.search}`; };
const codeOf = (loc) => { try { return new URL(loc).searchParams.get("code"); } catch { return null; } };

/** 환경변수에서 키를 뺀 설정으로 조립한다. 로그인 의존성은 운영과 같은 방식(loginDepsFromEnv)으로 만든다. */
async function setup({ drop = [], syncState = () => "synced" } = {}) {
  const ddb = createFakeDynamo({ schemas: { [TOKEN]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]), [CONSENT]: Object.freeze(["pk"]), [HANDOFF]: Object.freeze(["nonceHash"]) } });
  ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
  const env = { ...fullEnv };
  for (const k of drop) delete env[k];
  const deps = {
    getParameter: await parameterStore(), dynamoClient: ddb.client, commands, syncState, now,
    ...loginDepsFromEnv(env, { client: ddb.client, commands, now, syncState }),
  };
  const { handler, consentStore } = await assembleOAuthLambda(env, deps);
  return { ddb, handler, consentStore };
}

/** 쿠키 주머니가 있는 클라이언트. 받은 Set-Cookie 원문도 모두 남긴다(속성 검사용). */
function client(handler) {
  const jar = new Map();
  const setCookies = [];
  const call = async (method, path, { query = "", headers = {}, body: sent = "" } = {}) => {
    const res = await handler({
      rawPath: path, rawQueryString: query, headers, body: sent, isBase64Encoded: false,
      cookies: [...jar].map(([k, v]) => `${k}=${v}`),
      requestContext: { http: { method, sourceIp: "203.0.113.40" } },
    });
    for (const c of res.cookies ?? []) {
      setCookies.push(c);
      const pair = c.split(";")[0];
      const i = pair.indexOf("=");
      if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    let body = {};
    try { body = res.body ? JSON.parse(res.body) : {}; } catch { body = {}; }
    return { status: res.statusCode, location: res.headers?.location ?? "", headers: res.headers ?? {}, body };
  };
  return { call, setCookies, cookieValue: (name) => jar.get(name), setCookie: (name, value) => jar.set(name, value), dropCookie: (name) => jar.delete(name),
    snapshot: () => new Map(jar), restore: (saved) => { jar.clear(); for (const [k, v] of saved) jar.set(k, v); } };
}

describe("G3 로그인 시작: 필수 설정이 모두 있을 때", () => {
  test("동의 단계에서 로그인 프롬프트는 Identity 로그인 주소로 302하고, 쿼리는 4개뿐이며, 쿠키와 서버 레코드를 만든다", async () => {
    const { ddb, handler } = await setup();
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("g3-a") });
    assert.equal(started.status, 303, "/authorize는 상호작용 주소로 보낸다");
    const uid = uidOf(started.location);
    const step = await c.call("GET", pathOf(started.location));
    assert.equal(step.status, 302, "로그인 프롬프트는 Identity로 302한다");
    const loc = new URL(step.location);
    assert.equal(`${loc.origin}${loc.pathname}`, IDENTITY_LOGIN, "목적지는 설정값 하나뿐이다");
    assert.deepEqual([...loc.searchParams.keys()].sort(), ["bindingHash", "clientId", "interactionUid", "scope"], "쿼리는 네 개뿐이다(계약 #116 G3)");
    assert.equal(loc.searchParams.get("scope"), "mcp:read", "scope는 정규화된 interaction 저장값이다");
    assert.equal(loc.searchParams.get("clientId"), CLIENT_ID);
    assert.equal(loc.searchParams.get("interactionUid"), uid);
    const bind = c.cookieValue(BIND_COOKIE_NAME);
    assert.match(bind ?? "", /^[A-Za-z0-9_-]{43}$/, "__Host-devai_bind 쿠키가 발급된다");
    assert.equal(loc.searchParams.get("bindingHash"), bindingHash(bind, uid), "bindingHash는 쿠키와 uid로 계산한 값이다");
    const bindHeader = c.setCookies.find((s) => s.startsWith(`${BIND_COOKIE_NAME}=`));
    assert.match(bindHeader, /; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    assert.ok(!/Domain=/i.test(bindHeader), "Domain 속성이 없다");
    const rec = (await ddb.client.send(new commands.GetCommand({ TableName: TOKEN, Key: { pk: `LoginInteraction#${uid}` }, ConsistentRead: true })))?.Item;
    assert.ok(rec, "LoginInteraction 레코드가 생긴다");
    assert.equal(rec.purpose, "login");
    assert.equal(rec.uid, uid);
    assert.equal(rec.cid !== undefined && rec.cid !== "", true, "cid가 기록된다");
    assert.equal(rec.clientId, CLIENT_ID);
    assert.equal(rec.resource, RESOURCE);
    assert.equal(rec.scope, "mcp:read");
    assert.equal(rec.bindSecretHash, storedBindSecretHash(bind), "저장값은 쿠키 비밀의 해시뿐이다");
    assert.ok(rec.expiresAt > now() && rec.expiresAt <= now() + 600);
  });

  test("같은 상호작용 주소를 다시 열면 같은 쿠키일 때만 같은 결합값으로 다시 302한다", async () => {
    const { handler } = await setup();
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("g3-b") });
    const first = await c.call("GET", pathOf(started.location));
    const again = await c.call("GET", pathOf(started.location));
    assert.equal(again.status, 302);
    assert.equal(new URL(again.location).searchParams.get("bindingHash"), new URL(first.location).searchParams.get("bindingHash"));
    assert.equal(new URL(again.location).searchParams.get("scope"), new URL(first.location).searchParams.get("scope"), "재진입도 같은 scope를 보낸다");
    const other = client(handler);
    const denied = await other.call("GET", pathOf(started.location), { headers: {} });
    assert.equal(denied.status, 403, "쿠키 없는 다른 브라우저는 거부된다");
  });

  test("콜백 → 로그인 완료 → 동의 → code까지 이어진다(fake Identity가 핸드오프를 넣고 콜백을 호출한다)", async () => {
    const { ddb, handler } = await setup();
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("g3-c") });
    const uid = uidOf(started.location);
    await c.call("GET", pathOf(started.location));
    const bind = c.cookieValue(BIND_COOKIE_NAME);
    // Core 확정 API가 쓰는 핸드오프 모양(G2). 결합값은 쿠키와 uid로 계산한다.
    const nonce = crypto.randomBytes(32).toString("base64url");
    ddb.rawPut(HANDOFF, {
      nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(bind, uid),
      createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
    });
    // 계약 §10.2: 콜백 쿼리는 nonce 하나다. uid는 보내지 않는다(결합은 쿠키 uid와 bindingHash가 맡는다).
    const login = await c.call("GET", LOGIN_CB, { query: `?nonce=${nonce}` });
    assert.equal(login.status, 303, "콜백은 nonce를 소비하고 재개로 보낸다");
    assert.ok(!login.location.includes(nonce), "이동 주소에 nonce가 없다");
    const resumed = await c.call("GET", pathOf(login.location));
    assert.ok(resumed.location.startsWith(`${BASE}/`), "로그인 뒤 동의 프롬프트로 간다");
    // 로그인 핸드오프 2단계가 같은 쓰기에서 재개 인가 트랜잭션을 연다. 재개 주소로 그 트랜잭션의 동의 단계를 이어 간다(R5-m1 (ii)).
    const back = await c.call("GET", pathOf(resumed.location));
    assert.equal(back.status, 303);
    const done = await c.call("GET", pathOf(back.location));
    assert.ok(codeOf(done.location), "code가 나온다");
    assert.ok(done.location.startsWith(CLAUDE_CALLBACK_URI));
    // 재사용 방지: 같은 nonce로 콜백을 다시 치면 거부된다.
    const replay = await client(handler).call("GET", LOGIN_CB, { query: `?nonce=${nonce}` });
    assert.equal(replay.status, 403);
  });

  test("R5-m1 통합 · code를 받은 뒤 새 /authorize의 상호작용 GET은 Identity 로그인으로 302한다(로그인 검사 회귀 방지, A안)", async () => {
    const { ddb, handler } = await setup();
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("g3-d1") });
    const uid = uidOf(started.location);
    await c.call("GET", pathOf(started.location));
    const bind = c.cookieValue(BIND_COOKIE_NAME);
    const nonce = crypto.randomBytes(32).toString("base64url");
    ddb.rawPut(HANDOFF, {
      nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(bind, uid),
      createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
    });
    const login = await c.call("GET", LOGIN_CB, { query: `?nonce=${nonce}` });
    assert.equal(login.status, 303, "첫 로그인 콜백은 재개로 보낸다");
    const resumed = await c.call("GET", pathOf(login.location));
    const back = await c.call("GET", pathOf(resumed.location));
    const done = await c.call("GET", pathOf(back.location));
    assert.ok(codeOf(done.location), "첫 흐름은 code를 받는다(대조)");
    // 새 /authorize: 같은 기기·같은 세션이어도 재로그인을 거쳐야 한다. 로그인 검사를 우회하면 code나 동의 단계로 가서 이 단언이 깨진다.
    const again = await c.call("GET", "/authorize", { query: authQuery("g3-d2") });
    assert.equal(again.status, 303, "새 /authorize는 상호작용 주소로 보낸다");
    const prompt = await c.call("GET", pathOf(again.location));
    assert.equal(prompt.status, 302, "새 /authorize의 상호작용 GET은 Identity 로그인으로 302한다");
    const loc = new URL(prompt.location);
    assert.equal(`${loc.origin}${loc.pathname}`, IDENTITY_LOGIN, "목적지는 Identity 로그인 설정값이다");
    assert.equal(codeOf(prompt.location), null, "로그인 없이는 code가 없다");
  });

  test("쿼리 uid가 따로 와도 판정에 쓰지 않는다(쿠키 uid가 기준)", async () => {
    const { ddb, handler } = await setup();
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("g3-e") });
    const uid = uidOf(started.location);
    await c.call("GET", pathOf(started.location));
    const bind = c.cookieValue(BIND_COOKIE_NAME);
    const nonce = crypto.randomBytes(32).toString("base64url");
    ddb.rawPut(HANDOFF, {
      nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(bind, uid),
      createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
    });
    const login = await c.call("GET", LOGIN_CB, { query: `?nonce=${nonce}&uid=uid-from-query` });
    assert.equal(login.status, 303, "쿼리 uid는 무시하고 쿠키 uid로 진행한다");
  });

  // 쿠키 uid가 바뀌었거나 없으면 핸드오프를 소비하지 않는다(결합 강도 유지).
  for (const [label, mutate] of [
    ["쿠키 uid를 다른 값으로 바꾸면", (c) => c.setCookie("_interaction", "some-other-uid-000000")],
    ["_interaction 쿠키가 없으면", (c) => c.dropCookie("_interaction")],
  ]) {
    test(`${label} 403이고 핸드오프를 소비하지 않는다`, async () => {
      const { ddb, handler } = await setup();
      const c = client(handler);
      const started = await c.call("GET", "/authorize", { query: authQuery("g3-f") });
      const uid = uidOf(started.location);
      await c.call("GET", pathOf(started.location));
      const bind = c.cookieValue(BIND_COOKIE_NAME);
      const nonce = crypto.randomBytes(32).toString("base64url");
      ddb.rawPut(HANDOFF, {
        nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(bind, uid),
        createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
      });
      mutate(c);
      const login = await c.call("GET", LOGIN_CB, { query: `?nonce=${nonce}` });
      assert.equal(login.status, 403);
      const row = (await ddb.client.send(new commands.GetCommand({ TableName: HANDOFF, Key: { nonceHash: sha256Hex(nonce) }, ConsistentRead: true })))?.Item;
      assert.equal(row.consumedAt, undefined, "핸드오프는 소비되지 않는다");
    });
  }

  test("응답은 민감 캐시를 금지하고 Referrer를 막는다", async () => {
    const { handler } = await setup();
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("g3-d") });
    const step = await c.call("GET", pathOf(started.location));
    assert.equal(step.headers["cache-control"], "no-store");
    assert.equal(step.headers["referrer-policy"], "no-referrer");
  });
});

describe("G3 로그인 시작: 필수 설정이 하나라도 없으면 503이고, 아무 것도 기록하지 않는다", () => {
  for (const key of [OAUTH_OPTIONAL_ENV_NAMES.consentPath, OAUTH_OPTIONAL_ENV_NAMES.identityLoginUrl, OAUTH_OPTIONAL_ENV_NAMES.handoffTable]) {
    test(`${key} 가 없으면 로그인 단계는 503이고 Identity로 가지 않으며 레코드·쿠키를 만들지 않는다`, async () => {
      const { ddb, handler } = await setup({ drop: [key] });
      const c = client(handler);
      const started = await c.call("GET", "/authorize", { query: authQuery(`g3-x-${key}`) });
      const uid = uidOf(started.location);
      const step = await c.call("GET", pathOf(started.location));
      assert.equal(step.status, 503);
      assert.ok(!new URL(step.location || "https://x.invalid/").href.startsWith(IDENTITY_LOGIN), "Identity로 가지 않는다");
      assert.equal(c.cookieValue(BIND_COOKIE_NAME), undefined, "bind 쿠키를 만들지 않는다");
      const rec = (await ddb.client.send(new commands.GetCommand({ TableName: TOKEN, Key: { pk: `LoginInteraction#${uid}` }, ConsistentRead: true })))?.Item;
      assert.equal(rec, undefined, "LoginInteraction 레코드를 만들지 않는다");
    });
  }
});

describe("RPL-557 · 운영 진입점에서 로그인 콜백은 시계 판독을 거친다", () => {
  const tables = () => {
    const ddb = createFakeDynamo({ schemas: { [TOKEN]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]), [CONSENT]: Object.freeze(["pk"]), [HANDOFF]: Object.freeze(["nonceHash"]) } });
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    return ddb;
  };
  /** 콜드 스타트한 인스턴스 하나. 운영과 같은 조립(buildOAuthDeps)과 실제 시계 판독기를 쓴다. */
  const instance = (ddb, getParameter, clock = createClockMonitor()) => createOAuthLambdaEntry({
    env: fullEnv, clock, loadDeps: () => buildOAuthDeps(clock, fullEnv, { sdk: { client: ddb.client, commands }, getParameter }),
  });
  /** 로그인 시작까지 진행하고 핸드오프를 넣는다. */
  async function started(firstClock) {
    const ddb = tables();
    const getParameter = await parameterStore();
    let current = instance(ddb, getParameter, firstClock);
    const c = client((event) => current(event, {}));
    const begin = await c.call("GET", "/authorize", { query: authQuery("clk") });
    assert.equal(begin.status, 303, "콜드 스타트 첫 요청이 통과한다");
    await c.call("GET", pathOf(begin.location));
    const nonce = crypto.randomBytes(32).toString("base64url");
    ddb.rawPut(HANDOFF, {
      nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(c.cookieValue(BIND_COOKIE_NAME), uidOf(begin.location)),
      createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
    });
    return {
      c, use: (h) => { current = h; }, fresh: (clock) => instance(ddb, getParameter, clock),
      callback: () => c.call("GET", LOGIN_CB, { query: `?nonce=${nonce}` }), row: () => ddb.rawGet(HANDOFF, { nonceHash: sha256Hex(nonce) }),
    };
  }

  for (const prepared of [false, true]) {
    test(`새 인스턴스의 첫 요청이 콜백이어도 code까지 이어진다(${prepared ? "INIT 단계에서 미리 조립" : "첫 요청에서 조립"})`, async () => {
      const s = await started();
      const cold = s.fresh();
      if (prepared) await cold.prepare();
      s.use(cold);
      const login = await s.callback();
      assert.equal(login.status, 303);
      const resumed = await s.c.call("GET", pathOf(login.location));
      const back = await s.c.call("GET", pathOf(resumed.location));
      assert.ok(codeOf((await s.c.call("GET", pathOf(back.location))).location), "code가 나온다");
    });
  }

  test("같은 인스턴스가 몇 시간 쉰 뒤(벽시계는 지금, monotonic은 멈춤) 첫 콜백이 통과한다", async () => {
    let behind = 6 * 3_600_000; // 쉬기 전 벽시계는 6시간 앞선 때다. monotonic은 쉬는 동안 흐르지 않는다.
    const clock = createClockMonitor({ now: () => Date.now() - behind });
    const s = await started(clock);
    behind = 0;
    assert.equal((await s.callback()).status, 303);
    assert.ok(s.row().consumedAt);
    assert.equal(clock.state(), "synced");
  });

  test("같은 인스턴스가 몇 시간 쉰 뒤 첫 요청이 /authorize여도 시작된다", async () => {
    let behind = 6 * 3_600_000;
    const clock = createClockMonitor({ now: () => Date.now() - behind });
    const s = await started(clock);
    behind = 0;
    const r = await s.c.call("GET", "/authorize", { query: authQuery("clk-idle") });
    assert.equal(r.status, 303);
    assert.equal(clock.state(), "synced");
  });

  test("시계를 믿을 수 없는 인스턴스는 503이고 핸드오프가 남아, 다른 인스턴스에서 같은 요청이 통과한다", async () => {
    const s = await started();
    let shift = 0;
    const clock = createClockMonitor({ now: () => Date.now() + shift });
    const bad = s.fresh(clock);
    await bad.prepare();
    clock.beginInvocation();
    shift = -60_000;
    s.use(bad);
    const refused = await s.callback();
    assert.equal(refused.status, 503);
    assert.equal(s.row().consumedAt, undefined);
    s.use(s.fresh());
    assert.equal((await s.callback()).status, 303);
    assert.ok(s.row().consumedAt);
  });
});

describe("RPL-557 · URL로 전달하는 1회용 연결값(Owner 조건부 승인)", () => {
  /** 한 브라우저가 로그인 시작까지 가고, Core가 그 거래에 묶인 연결값을 만든 상태. */
  async function pending(env, state) {
    const { ddb, handler } = env;
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery(state) });
    const uid = uidOf(started.location);
    const step = await c.call("GET", pathOf(started.location));
    const nonce = crypto.randomBytes(32).toString("base64url");
    ddb.rawPut(HANDOFF, {
      nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(c.cookieValue(BIND_COOKIE_NAME), uid),
      createdAt: now() - 1, expiresAt: now() + 60, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
    });
    return {
      c, uid, nonce, locations: [started.location, step.location],
      row: () => ddb.rawGet(HANDOFF, { nonceHash: sha256Hex(nonce) }),
      callback: (value = nonce, headers = {}) => c.call("GET", LOGIN_CB, { query: `?nonce=${value}`, headers }),
    };
  }

  test("(a) 같은 브라우저가 유효한 쿠키를 그대로 두고 콜백을 다시 부르면 재사용으로 거부된다", async () => {
    const env = await setup();
    const p = await pending(env, "url-a");
    const cookies = p.c.snapshot();
    assert.equal((await p.callback()).status, 303);
    const consumedAt = p.row().consumedAt;
    assert.ok(consumedAt);
    const before = env.ddb.dump();
    p.c.restore(cookies);
    let attempts = 0;
    let writes = 0;
    env.ddb.client.hook = async (name, input) => {
      if (name === "UpdateCommand" && input.TableName === HANDOFF) attempts += 1;
      if (name === "TransactWriteCommand") writes += 1;
    };
    const again = await p.callback();
    env.ddb.client.hook = null;
    assert.equal(again.status, 403);
    assert.equal(again.body.error, "login_denied");
    assert.equal(attempts, 1, "쿠키 확인을 통과해 소비를 시도했다");
    assert.equal(writes, 0, "1회 소비 조건에서 거부돼 동의 기록 단계로 가지 않는다");
    assert.equal(again.body.error_description, undefined, "소비 뒤 거부(새 /authorize 안내)가 아니다");
    assert.deepEqual(env.ddb.dump(), before, "아무 기록도 바뀌지 않는다");
  });

  test("(b) 자기 로그인 거래와 쿠키를 가진 다른 브라우저의 요청은 거부되고, 값은 소비되지 않아 원래 브라우저가 쓸 수 있다", async () => {
    const env = await setup();
    const owner = await pending(env, "url-b1");
    const other = await pending(env, "url-b2");
    const r = await other.callback(owner.nonce);
    assert.equal(r.status, 403);
    assert.equal(owner.row().consumedAt, undefined);
    assert.equal(other.row().consumedAt, undefined);
    assert.equal((await owner.callback()).status, 303);
  });

  // 콜백 결과별 상황. prepare는 콜백 직전에 부른다.
  const cancelled = () => Object.assign(new Error("cancelled"), { name: "TransactionCanceledException", CancellationReasons: ["None", "None", "None", "ConditionalCheckFailed"].map((Code) => ({ Code })) });
  const OUTCOMES = {
    "성공": { status: 303 },
    "재사용": { status: 403, prepare: async (env, p) => { const saved = p.c.snapshot(); await p.callback(); p.c.restore(saved); } },
    "쿠키 없음": { status: 403, prepare: (env, p) => p.c.dropCookie("_interaction") },
    "시계 확인 실패": { status: 503, prepare: (env) => { env.clock.state = "unknown"; } },
    "소비 중 저장소 장애": { status: 503, prepare: (env) => { env.ddb.client.hook = async (name, input) => { if (name === "UpdateCommand" && input.TableName === HANDOFF) throw new Error("down"); }; } },
    "소비 뒤 기록 거부": { status: 403, consumed: true, prepare: (env) => { env.ddb.client.hook = async (name) => { if (name === "TransactWriteCommand") throw cancelled(); }; } },
    "소비 뒤 저장소 장애": { status: 503, consumed: true, prepare: (env) => { env.ddb.client.hook = async (name) => { if (name === "TransactWriteCommand") throw new Error("down"); }; } },
    "소비 뒤 내부 오류": { status: 500, consumed: true, prepare: (env) => { let done = false; env.ddb.client.hook = async (name) => { if (done && name === "PutCommand") throw new Error("down"); if (name === "TransactWriteCommand") done = true; }; } },
    "Origin이 있는 요청": { status: 403, headers: { origin: "https://other.example.test" } },
  };
  async function outcome(o, headers = {}) {
    const clock = { state: "synced" };
    const env = { ...(await setup({ syncState: () => clock.state })), clock };
    const p = await pending(env, "url-c");
    await o.prepare?.(env, p);
    const res = await p.callback(p.nonce, { ...headers, ...o.headers });
    env.ddb.client.hook = null;
    assert.equal(res.status, o.status);
    if (o.consumed) assert.ok(p.row().consumedAt, "전제: 이미 소비됐다");
    return { res, p };
  }
  const sealed = (headers) => {
    assert.equal(headers["cache-control"], "no-store");
    assert.equal(headers["referrer-policy"], "no-referrer");
  };

  for (const [name, o] of Object.entries(OUTCOMES)) {
    for (const accept of ["application/json", "text/html"]) {
      test(`(c)(d) ${name}(${accept}): 캐시·Referer 금지 헤더가 있고, 콘솔과 응답에 연결값 원문이 없다`, async () => {
        const written = [];
        const names = ["log", "info", "warn", "error", "debug", "trace"];
        const originals = names.map((n) => console[n]);
        const stderr = process.stderr.write;
        const keep = (...args) => { written.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")); return true; };
        let out;
        try {
          for (const n of names) console[n] = keep;
          process.stderr.write = keep;
          out = await outcome(o, { accept });
        } finally {
          names.forEach((n, i) => { console[n] = originals[i]; });
          process.stderr.write = stderr;
        }
        sealed(out.res.headers);
        assert.ok(!written.join("\n").includes(out.p.nonce), "콘솔 출력에 원문이 없다");
        assert.ok(!JSON.stringify([out.res.location, out.res.headers, out.res.body, out.p.c.setCookies]).includes(out.p.nonce), "응답에 원문이 없다");
      });
    }
  }

  test("(c) 조립 실패와 응답 시간 초과도 같은 헤더를 낸다", async () => {
    const event = { rawPath: LOGIN_CB, rawQueryString: "nonce=x", headers: {}, body: "", isBase64Encoded: false, requestContext: { http: { method: "GET", sourceIp: "203.0.113.40" } } };
    const failed = await createOAuthLambdaEntry({ env: fullEnv, loadDeps: async () => { throw new Error("down"); } })(event, {});
    assert.equal(failed.statusCode, 503);
    sealed(failed.headers);
    const misconfigured = await assembleOAuthLambda({}, {});
    const closed = await misconfigured.handler(event, {});
    assert.equal(closed.statusCode, 503);
    sealed(closed.headers);
    const wrongOrigin = await assembleOAuthLambda({ ...fullEnv, OAUTH_ORIGIN: "not-a-url" }, {});
    const denied = await wrongOrigin.handler(event, {});
    assert.equal(denied.statusCode, 403);
    sealed(denied.headers);
    const slow = createOAuthLambdaHandler({ service: { callback: async () => {} }, issuer: ISSUER, resourceId: RESOURCE, loginCallbackPath: LOGIN_CB, interactionHandler: () => new Promise(() => {}), deadlineMs: 5 });
    const late = await slow(event);
    assert.equal(late.statusCode, 503);
    sealed(late.headers);
  });

  test("(e) 인가 시작부터 토큰 발급과 갱신 뒤 재연결까지 모든 이동 주소에 Access·Refresh Token이 없다", async () => {
    const env = await setup();
    const state = "url-e-".padEnd(44, "x");
    const p = await pending(env, state);
    const locations = [...p.locations];
    const go = async (path, options) => { const r = await p.c.call("GET", path, options); locations.push(r.location); return r; };
    const login = await p.callback();
    locations.push(login.location);
    const resumed = await go(pathOf(login.location));
    const back = await go(pathOf(resumed.location));
    const code = codeOf((await go(pathOf(back.location))).location);
    assert.ok(code);
    const token = (fields) => p.c.call("POST", "/token", { headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: CLIENT_ID, resource: RESOURCE, ...fields }).toString() });
    const issued = await token({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK_URI, code_verifier: `v-${state}` });
    assert.equal(issued.status, 200);
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: issued.body.refresh_token });
    assert.equal(refreshed.status, 200);
    locations.push(issued.location, refreshed.location);
    const again = await go("/authorize", { query: authQuery("url-e2") });
    await go(pathOf(again.location));
    for (const responseType of ["token", "id_token token", "code token"]) {
      const q = new URLSearchParams(authQuery("url-e3"));
      q.set("response_type", responseType);
      const r = await go("/authorize", { query: q.toString() });
      assert.equal(r.location ? codeOf(r.location) : null, null);
    }
    const secrets = [issued.body.access_token, issued.body.refresh_token, refreshed.body.access_token, refreshed.body.refresh_token];
    assert.ok(secrets.every((s) => typeof s === "string" && s.length > 20), "전제: 토큰 네 개를 받았다");
    const used = locations.filter((l) => l !== "");
    assert.ok(used.length >= 8, `이동 주소 ${used.length}개를 확인한다`);
    for (const l of used) {
      for (const s of secrets) assert.ok(!decodeURIComponent(l).includes(s), "이동 주소에 토큰 값이 없다");
      assert.ok(!/(access_token|refresh_token|id_token)=/.test(l), "이동 주소에 토큰 매개변수가 없다");
    }
  });
});

describe("RPL-557 · 인가 시작 기록도 시계 판독을 따른다", () => {
  const authTxRows = (ddb) => ddb.dump().filter((r) => r.table === CONSENT && String(r.item.pk).startsWith("AuthTx#")).length;

  /** 등록된 클라이언트 주소로 오류와 state만 돌아가고 code는 없다. 오류 내용을 돌려준다. */
  const refusal = (r, state) => {
    assert.equal(r.status, 303);
    assert.ok(r.location.startsWith(CLAUDE_CALLBACK_URI));
    const q = new URL(r.location).searchParams;
    assert.equal(q.get("state"), state);
    assert.equal(q.get("code"), null);
    assert.ok(q.get("error"));
    return { error: q.get("error"), description: q.get("error_description") };
  };

  test("정상 최초 연결: 시작 기록을 남기고 상호작용 주소로 보낸다", async () => {
    const { ddb, handler } = await setup();
    const r = await client(handler).call("GET", "/authorize", { query: authQuery("start-ok") });
    assert.equal(r.status, 303);
    assert.ok(r.location.startsWith(`${BASE}/`));
    assert.equal(authTxRows(ddb), 1);
  });

  test("판독 이상이나 판독기 예외면 기록하지 않고, 저장 실패와 같은 오류로 클라이언트에 돌려보낸다", async () => {
    const broken = await setup();
    broken.ddb.client.hook = async (name, input) => { if (name === "UpdateCommand" && String(input.Key?.pk).startsWith("AuthTx#")) throw new Error("down"); };
    const failed = await client(broken.handler).call("GET", "/authorize", { query: authQuery("start-down") });
    const expected = refusal(failed, "start-down");
    assert.equal(expected.error, "server_error");
    for (const syncState of [() => "unknown", () => { throw new Error("clock read failed"); }]) {
      const { ddb, handler } = await setup({ syncState });
      const r = await client(handler).call("GET", "/authorize", { query: authQuery("start-bad") });
      assert.deepEqual(refusal(r, "start-bad"), expected);
      assert.equal(authTxRows(ddb), 0);
    }
  });

  test("시작 에폭을 읽는 사이에 판독이 나빠져도 기록하지 않는다", async () => {
    let state = "synced";
    const { ddb, handler } = await setup({ syncState: () => state });
    ddb.client.hook = async (name, input) => { if (name === "GetCommand" && String(input.Key?.pk).startsWith("ClientEpoch#")) state = "unknown"; };
    refusal(await client(handler).call("GET", "/authorize", { query: authQuery("start-mid") }), "start-mid");
    assert.equal(authTxRows(ddb), 0);
  });
});
