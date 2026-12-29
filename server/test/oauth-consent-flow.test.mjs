// 동의 단계 통합 테스트 (RPL-448 2단계, Owner 최종 결정). 실제 oidc-provider 인스턴스를 조립 경로로 돌린다.
// 가짜 DynamoDB·가짜 Parameter만 쓴다. AWS와 Identity를 호출하지 않는다.
// 동의 기록은 Identity가 쓴다고 가정하고 테스트가 consentStore로 직접 넣는다(Identity 화면은 이 저장소 범위 밖이다).
// 고정 사실: code는 로그인 성공 + 유효한 동의 기록(계정 ACTIVE·GRANTED, 8시간 이내, 해제 안 됨, 요청 scope·resource 포함)이 모두 있어야 나온다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, OAUTH_ENV_NAMES, OAUTH_OPTIONAL_ENV_NAMES } from "../oauth/assemble.mjs";
import { createLoginBridgeConsumer, LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { createHandoffStep2 } from "../oauth/handoff-step2.mjs";
import { pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { bindingHash, storedBindSecretHash } from "../oauth/bind.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { revokeUpdateInput } from "../oauth/dynamo-adapter.mjs";
import { clientEpochKey, consentKey, createFamilyCompletion } from "../oauth/consent-store.mjs";
import { createBacklinkEnumerator } from "../oauth/backlink-proof.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const OTHER_RESOURCE = "https://other.example.test/mcp";
const CLIENT_ID = "rpl448-consent-client";
const ACCOUNT = "acct-consent-1";
const TABLE = "live-token-table";
const STATUS = "live-status-table";
const CONSENT = "consent-flow-consent-table";
const HANDOFF = "consent-flow-handoff-table";
const INTERACTION = "consent-flow-interaction-table"; // 서버 login interaction 레코드(로그인 시작이 쓴다고 가정)
const DDB_OF = new WeakMap(); // handler -> 가짜 저장소. 테스트가 같은 조립 핸들러로 로그인 시작을 흉내 낸다.
const JWK_PARAM = "consent-flow-jwk";
const COOKIE_PARAM = "consent-flow-cookie-keys";
const BASE = "/oauth-consent";
const LOGIN_CB = `${BASE}/login-callback`;
const RECONSENT = "https://identity.example.test/consent";
const NONCE = "test-only-login-nonce-0123456789abcdef";
const BINDING = "test-only-binding-hash"; // 핸드오프 기본 시드 값(실제 소비에는 쓰지 않는다. simulateLoginStart가 맞춘 값을 쓴다)
const BIND_SECRET = "consent-flow-bind-secret-".padEnd(43, "x"); // 로그인 시작이 발급하는 쿠키 값(43자 base64url)
const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
// RPL-447 시계 주입: 사용자별 변경 표식(ms)의 시계. 픽스처 기록은 인가 시작보다 앞(MS_SHIFT<0)으로 둬서 결정적으로 통과시킨다.
let MS_SHIFT = 0;
const nowMs = () => Date.now() + MS_SHIFT + ELAPSED_MS;
// 새 인가 시작 전에 흐른 시간. 동의 변경 판정은 시작 시각에서 10초(O-2)를 뺀 값과 비교하므로, 도우미는 그보다 긴 11초를 흘려보낸 뒤 시작한다.
let ELAPSED_MS = 0;
const elapse = () => { ELAPSED_MS += 11_000; };
// 같은 ms에 쓴 기록과 인가 시작은 같은 시각으로 보고 거부한다(fail-closed). 시험에서 앞뒤를 가르려면 2ms 기다린다.
const tick = () => new Promise((r) => setTimeout(r, 2));

const fullEnv = {
  [OAUTH_ENV_NAMES.issuer]: ISSUER,
  [OAUTH_ENV_NAMES.resourceId]: RESOURCE,
  [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
  [OAUTH_ENV_NAMES.tokenTable]: TABLE,
  [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
  [OAUTH_ENV_NAMES.consentTable]: CONSENT,
  [OAUTH_ENV_NAMES.providerJwkParam]: JWK_PARAM,
  [OAUTH_ENV_NAMES.cookieKeysParam]: COOKIE_PARAM,
  [OAUTH_OPTIONAL_ENV_NAMES.consentPath]: BASE,
};

function parameterStore() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "consent-kid", alg: "ES256", use: "sig" };
  const values = { [JWK_PARAM]: JSON.stringify(jwk), [COOKIE_PARAM]: JSON.stringify([crypto.randomBytes(32).toString("base64url")]) };
  return async (name) => values[name];
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");

/** 저장소와 조립 핸들러. 로그인 핸드오프 1건과 ACTIVE 계정을 넣는다. extraEnv로 재동의 경로 등을 더한다. */
async function setup({ extraEnv = {}, status = { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" }, clock = null } = {}) {
  const ddb = createFakeDynamo({ schemas: { [CONSENT]: Object.freeze(["pk"]), [HANDOFF]: Object.freeze(["nonceHash"]), [INTERACTION]: Object.freeze(["pk"]) } });
  ddb.rawPut(STATUS, status);
  // 서버 login interaction 읽기(O472-M03). 쿠키·레코드 발급은 로그인 시작 경로(Lambda 연결 PR) 몫이라 simulateLoginStart가 흉내 낸다.
  // 서버 로그인 레코드(LoginInteraction#uid)와 oidc Interaction(Interaction#uid, cid 보유)을 함께 읽는다(계약: 인가 트랜잭션 식별자는 oidc cid).
  const loginLoadInteraction = async (uid) => {
    const login = (await ddb.client.send(new commands.GetCommand({ TableName: INTERACTION, Key: { pk: `LoginInteraction#${uid}` }, ConsistentRead: true })))?.Item;
    if (!login) return undefined;
    const oidc = (await ddb.client.send(new commands.GetCommand({ TableName: TABLE, Key: { pk: pkFor("Interaction", uid) }, ConsistentRead: true })))?.Item;
    // oidc Interaction 행은 키가 Interaction#uid다. 행이 있으면 그 uid는 조회 키와 같다(실제 로더도 저장된 uid를 반환해야 한다).
    return oidc
      ? { ...login, uid, cid: oidc.payload?.cid, resource: oidc.payload?.params?.resource, scope: oidc.payload?.params?.scope }
      : { ...login, uid: undefined, cid: undefined, resource: undefined, scope: undefined };
  };
  ddb.rawPut(HANDOFF, {
    nonceHash: sha256Hex(NONCE), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: BINDING,
    createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
  });
  const loginBridge = createLoginBridgeConsumer({
    client: ddb.client, commands, tableName: HANDOFF, now, accountStatusOf: async () => status,
  });
  const { handler, consentStore, service } = await assembleOAuthLambda({ ...fullEnv, ...extraEnv }, {
    getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: clock ?? now, nowMs,
    loginBridge, loginCallbackPath: LOGIN_CB, loginNonceParam: "bridge",
    loginLoadInteraction, loginStep2: createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: INTERACTION, consentTable: CONSENT, nowMs, interactionKey: (uid) => `LoginInteraction#${uid}`,
      // 운영 loginDepsFromEnv와 같은 S6 확인기(열거 증명 + revoked 확인). 주입이 없으면 해제 마커가 있는 재동의는 거부된다(fail-closed).
      familyComplete: createFamilyCompletion({
        enumerate: createBacklinkEnumerator({ client: ddb.client, commands, grantTable: TABLE, consentTable: CONSENT }),
        confirmRevoked: async (grantId) => {
          const out = await ddb.client.send(new commands.GetCommand({ TableName: TABLE, Key: { pk: pkFor("Grant", grantId) }, ConsistentRead: true }));
          return !out?.Item || out.Item.revoked === true;
        },
      }) }),
  });
  DDB_OF.set(handler, ddb); globalThis.__dbgClient = ddb.client; globalThis.__dbgCmds = commands; globalThis.__dbgTable = CONSENT;
  return { ddb, handler, consentStore, service };
}

function parseJson(text) { try { return text ? JSON.parse(text) : {}; } catch { return {}; } }

/** 쿠키 주머니가 있는 간단한 클라이언트. Set-Cookie를 모아 다음 요청에 실어 보낸다. */
function client(handler) {
  const jar = new Map();
  const absorb = (res) => {
    for (const c of res.cookies ?? []) {
      const pair = c.split(";")[0];
      const i = pair.indexOf("=");
      if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  };
  const call = async (method, path, { query = "", body = "", headers = {}, cookies = true } = {}) => {
    const res = await handler({
      rawPath: path, rawQueryString: query, headers, body, isBase64Encoded: false,
      cookies: cookies ? [...jar].map(([k, v]) => `${k}=${v}`) : [],
      requestContext: { http: { method, sourceIp: "203.0.113.40" } },
    });
    absorb(res);
    return { status: res.statusCode, location: res.headers?.location ?? "", body: parseJson(res.body) };
  };
  const setCookie = (name, value) => { jar.set(name, value); };
  const api = { call, setCookie, handler, armAuthorize: true };
  return api;
}

const pathOf = (loc) => { const u = new URL(loc, ISSUER); return `${u.pathname}${u.search}`; };
const uidOf = (loc) => new URL(loc, ISSUER).pathname.split("/").pop();
const codeOf = (loc) => { try { return new URL(loc).searchParams.get("code"); } catch { return null; } };
const authQuery = (state, resource = RESOURCE) => new URLSearchParams({
  client_id: CLIENT_ID, response_type: "code", redirect_uri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
  resource, code_challenge: b64u(crypto.createHash("sha256").update(`v-${state}`).digest()), code_challenge_method: "S256", state,
}).toString();

/** 로그인 핸드오프(nonce)를 하나 더 넣는다. 한 번 쓴 nonce는 다시 쓸 수 없다. 결합값은 simulateLoginStart가 맞춘다. */
function seedHandoff(ddb, nonce) {
  ddb.rawPut(HANDOFF, {
    nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: BINDING,
    createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
  });
}

/**
 * 로그인 시작을 흉내 낸다(테스트 전용). 실제 로그인 시작 경로는 Lambda 연결 PR에서 만든다.
 * 서버 interaction 레코드(purpose login, bindSecret 해시)를 쓰고, 쿠키 __Host-devai_bind를 브라우저에 두고,
 * 같은 bindSecret·uid로 계산한 bindingHash를 핸드오프에 넣는다. 서버 검증은 이 값이 맞아야 통과한다.
 */
function simulateLoginStart(ddb, c, uid, nonce = NONCE, consentedAt = undefined) {
  // 픽스처 시각: 핸드오프는 기존 동의보다 엄격히 새것이어야 한다(계약 (f1) 단조 증가). 호출자가 시각을 주지 않으면 기존 행보다 1초 뒤로 맞춘다.
  if (consentedAt === undefined) {
    const row = ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) });
    consentedAt = typeof row?.consentedAt === "number" ? Math.max(now() + 1, row.consentedAt + 1) : now() + 1;
  }
  ddb.rawPut(INTERACTION, {
    pk: `LoginInteraction#${uid}`, purpose: "login", scope: "mcp:read", clientId: CLIENT_ID,
    bindSecretHash: storedBindSecretHash(BIND_SECRET), expiresAt: now() + 600,
  });
  ddb.rawPut(HANDOFF, {
    nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, interactionUid: uid, bindingHash: bindingHash(BIND_SECRET, uid),
    createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt,
  });
  c.setCookie("__Host-devai_bind", BIND_SECRET);
}

/**
 * 새 /authorize는 AS 세션이 있어도 Identity 로그인을 다시 거친다(RPL-447 R5-m1 (a), 1회 재사용 표식 폐지).
 * 로그인 단계 uid를 받은 뒤 로그인 콜백과 재개를 거쳐 동의 단계 uid를 돌려준다. 재개 주소를 따라간다.
 */
async function startConsentStep(c, state = "s-1", resource = RESOURCE, { consentedAt, nonce } = {}) {
  elapse();
  const started = await c.call("GET", "/authorize", { query: authQuery(state, resource) });
  assert.equal(started.status, 303, "/authorize는 로그인 단계로 보낸다");
  return loginThenResume(c, uidOf(started.location), { consentedAt, nonce });
}

/**
 * 새 /authorize 재시도: 재로그인 + Identity 명시 동의 확인 뒤 재개한다(Owner 2026-12-17 A안, R5-m1 (a)).
 * 재로그인 핸드오프는 명시 동의 시각(consentedAt)을 담는다. 재개 응답(동의 화면 또는 code)을 그대로 돌려준다.
 */
async function restartLogin(c, query, opts = {}) {
  elapse();
  const started = await c.call("GET", "/authorize", query);
  assert.equal(started.status, 303, "/authorize는 로그인 단계로 보낸다");
  const uid = uidOf(started.location);
  const n = opts.nonce ?? crypto.randomBytes(32).toString("base64url");
  simulateLoginStart(DDB_OF.get(c.handler), c, uid, n, opts.consentedAt);
  const login = await c.call("GET", LOGIN_CB, { query: `?bridge=${n}&uid=${uid}` });
  assert.equal(login.status, 303, "로그인 완료는 재개로 보낸다");
  return c.call("GET", pathOf(login.location));
}

/**
 * 재로그인하되 Identity 동의 확인이 없다(핸드오프 없음). 콜백은 거부돼야 하고, 동의 기록을 새로 만들지 않는다(R5-m1 (a), 명시 동의 필요).
 */
async function restartWithoutConsent(c, query) {
  const started = await c.call("GET", "/authorize", query);
  const uid = uidOf(started.location);
  const login = await c.call("GET", LOGIN_CB, { query: `?bridge=${crypto.randomBytes(32).toString("base64url")}&uid=${uid}` });
  return { started, login };
}

/** 로그인 시도 1회: 시도마다 새 nonce를 쓴다(nonce는 1회 소비). 콜백 뒤 재개 주소의 동의 단계 uid를 돌려준다. */
async function loginThenResume(c, uid, { consentedAt, nonce } = {}) {
  const n = nonce ?? crypto.randomBytes(32).toString("base64url");
  simulateLoginStart(DDB_OF.get(c.handler), c, uid, n, consentedAt);
  const login = await c.call("GET", LOGIN_CB, { query: `?bridge=${n}&uid=${uid}` });
  assert.equal(login.status, 303, "로그인 완료는 재개로 보낸다");
  const resumed = await c.call("GET", pathOf(login.location));
  assert.ok(resumed.location.startsWith(`${BASE}/`), "로그인 뒤 동의 단계로 간다");
  return uidOf(resumed.location);
}

/** /authorize → 로그인 콜백 → 재개까지 해서 동의 프롬프트에 도달한다. */
async function reachConsent(c, state = "s-1", resource = RESOURCE, nonce = undefined) {
  elapse();
  const started = await c.call("GET", "/authorize", { query: authQuery(state, resource) });
  assert.equal(started.status, 303);
  // 로그인 → 콜백 → 재개로 동의 단계에 도달한다(재개 뒤 새 /authorize 재사용은 없다, R5-m1 (a)).
  return loginThenResume(c, uidOf(started.location), { nonce });
}

/** 재개 주소를 따라가 클라이언트 콜백(또는 더 이상 redirect가 없는 곳)까지 간다. 최대 3홉. */
async function endOfFlow(c, loc) {
  let cur = loc;
  for (let i = 0; i < 3 && cur && !cur.startsWith(CLAUDE_CALLBACK_URI); i++) {
    const h = await c.call("GET", pathOf(cur));
    cur = h.location;
  }
  return cur;
}

/** 동의 단계를 처리하고 재개해서 code를 얻는다(없으면 null). */
async function finishConsent(c, uid) {
  const step = await c.call("GET", `${BASE}/${uid}`);
  if (step.status !== 303) return { code: null, location: "", step };
  const back = await c.call("GET", pathOf(step.location));
  return { code: codeOf(back.location), location: back.location, step };
}

/** Identity가 명시 동의를 받아 기록한 상태를 흉내 낸다. consentedAt은 기본적으로 지금이다. */
async function recordIdentityConsent(consentStore, overrides = {}) {
  // 기본: 인가 시작 이전에 쓰인 동의(표식을 11초 앞으로). beforeStart:false면 실제 시각(시작 뒤 변경을 흉내 낸다).
  const { beforeStart = true, ...rest } = overrides;
  MS_SHIFT = beforeStart ? -11_000 : 0;
  let r;
  try {
    r = await consentStore.record({
      accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read",
      consentedAt: now() - 1, consentRef: "ref-identity-1", ...rest, // 인가 요청 시작 이전의 동의로 둔다(O472-M01)
    });
  } finally {
    MS_SHIFT = 0;
  }
  assert.equal(r.written, true, `테스트용 동의 기록이 저장돼야 한다(reason=${r.reason ?? "-"})`);
}

describe("동의 단계: 로그인 + 유효한 기존 동의가 있어야만 code가 나온다 (실제 provider)", () => {
  test("로그인 + 기존 동의 반영 → code가 나오고, 발급한 grant가 동의 기록에 백링크된다", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const uid = await reachConsent(c);
    const { code, location } = await finishConsent(c, uid);
    assert.ok(code, "로그인과 유효한 동의가 있으면 code가 나온다");
    assert.ok(location.startsWith(CLAUDE_CALLBACK_URI));
    const rec = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    assert.equal(rec.grantIds?.size, 1, "grant가 동의 기록에 연결된다");
  });

  // 계약 흐름(무효 기록 → 재동의 303 → 명시 동의 핸드오프 → 새 /authorize → code). 첫 로그인 동의로 AS 세션을 만든 뒤 상태를 바꾼다.
  test("동의 기록이 없으면 재로그인해도 Identity 동의 확인 없이는 code가 없고 기록도 생기지 않는다", async () => {
    const { ddb, handler } = await setup();
    const c = client(handler);
    const uid = await reachConsent(c);
    assert.ok((await finishConsent(c, uid)).code, "첫 명시 동의로 code를 받는다(AS 세션 생성)");
    await ddb.client.send(new commands.DeleteCommand({ TableName: CONSENT, Key: { pk: consentKey(ACCOUNT, CLIENT_ID) } }));
    const r = await restartWithoutConsent(c, { query: authQuery("s-2") });
    assert.notEqual(r.login.status, 303, "동의 확인 없는 로그인은 재개로 가지 않는다");
    assert.equal(codeOf(r.login.location), null, "code가 없다");
    assert.equal(ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) }), undefined, "동의 기록을 만들지 않는다");
  });

  test("재동의 경로가 설정돼 있어도 동의 기록이 없으면 Identity 확인 없이는 code가 없다", async () => {
    const { ddb, handler } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid = await reachConsent(c);
    assert.ok((await finishConsent(c, uid)).code);
    await ddb.client.send(new commands.DeleteCommand({ TableName: CONSENT, Key: { pk: consentKey(ACCOUNT, CLIENT_ID) } }));
    const r = await restartWithoutConsent(c, { query: authQuery("s-3") });
    assert.notEqual(r.login.status, 303);
    assert.equal(codeOf(r.login.location), null);
  });

  // 요청 resource가 서버가 받는 resource가 아니면 oidc(resourceIndicators)가 먼저 거부한다(동의 단계에 닿지 않는다).
  // 범위 밖 동의 기록은 R12-3에서 검사한다.
  test("새 권한(요청 resource가 동의 범위 밖)이면 code를 주지 않는다", async () => {
    const { handler } = await setup();
    const c = client(handler);
    const uid = await reachConsent(c);
    assert.ok((await finishConsent(c, uid)).code);
    const r = await c.call("GET", "/authorize", { query: authQuery("s-2", OTHER_RESOURCE) });
    assert.equal(r.location ? codeOf(r.location) : null, null, "범위 밖 resource는 code 없이 끝난다");
  });

  test("V0.1에서 8시간 재동의 생략은 적용되지 않는다(DEC-168): 8시간 넘은 동의는 Identity 확인 없이 code를 주지 않는다", async () => {
    const { ddb, handler } = await setup();
    const c = client(handler);
    const uid = await reachConsent(c);
    assert.ok((await finishConsent(c, uid)).code);
    const key = { pk: consentKey(ACCOUNT, CLIENT_ID) };
    const row = ddb.rawGet(CONSENT, key);
    // 저장값을 한 번만 계산해 저장과 비교에 같이 쓴다(now()를 따로 읽으면 초가 넘어갈 때 어긋난다).
    const old = now() - 8 * HOUR - 120;
    ddb.rawPut(CONSENT, { ...row, consentedAt: old });
    const r = await restartWithoutConsent(c, { query: authQuery("s-2") });
    assert.equal(codeOf(r.login.location), null, "재로그인에 동의 확인이 없으면 code가 없다");
    assert.equal(ddb.rawGet(CONSENT, key).consentedAt, old, "옛 동의 행을 고치지 않는다");
  });

  test("폐기(연결 해제) 뒤 재연결 전에는 code가 없고, 해제 뒤 명시 동의 확정 뒤에만 code가 나온다", async () => {
    const { ddb, handler, consentStore } = await setup();
    const c = client(handler);
    const uid = await reachConsent(c, "s-disc-1");
    assert.ok((await finishConsent(c, uid)).code, "첫 동의로 code를 받는다");
    // 해제 마커는 현재 시각이다. 그 뒤의 동의 확정만 유효하다(해제 마커보다 엄격히 새 값).
    const marker = now();
    await consentStore.disconnect({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectId: "dx-test", disconnectedAt: marker });
    const r0 = await restartWithoutConsent(c, { query: authQuery("s-disc-2") });
    assert.equal(codeOf(r0.login.location), null, "해제 뒤 동의 확인 없는 재로그인으로는 code가 없다");
    // S6 전제: 재연결 전에 옛 Grant 가족이 폐기되어야 한다(연결 해제 흐름의 폐기 단계). 운영 폐기 UpdateItem 형태(revokeUpdateInput)로 옛 Grant를 폐기한다.
    const oldGrantId1 = [...(await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })).grantIds][0];
    await ddb.client.send(new commands.UpdateCommand(revokeUpdateInput(TABLE, oldGrantId1)));
    const disconnectedAt = ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) }).disconnectedAt;
    await sleepSec();
    // Identity가 재연결을 명시 동의로 확정한다. 확정 시각은 해제 마커보다 뒤다(f2).
    elapse();
    const started = await c.call("GET", "/authorize", { query: authQuery("s-disc-3") });
    const loginUid = uidOf(started.location);
    const NONCE2 = "test-only-login-nonce-2-0123456789abcdef";
    simulateLoginStart(ddb, c, loginUid, NONCE2, disconnectedAt + 1);
    const login = await c.call("GET", LOGIN_CB, { query: `?bridge=${NONCE2}&uid=${loginUid}` });
    assert.equal(login.status, 303, "명시 동의 확정 뒤 로그인 콜백은 재개로 보낸다");
    const resumed = await c.call("GET", pathOf(login.location));
    const endOf = await endOfFlow(c, resumed.location);
    assert.ok(codeOf(endOf), "재연결 명시 동의 뒤 같은 요청은 새 동의로 code를 받는다");
    // 재연결 뒤 새 /authorize가 로그인 검사를 거치는지는 g3 시험(R5-m1 통합)에서 Identity 302로 확인한다.
  });
});

describe("(이전 블록 계속)", () => {
  test("uid 불일치: 다른 uid의 동의 단계 요청은 403이고 code가 없다", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const uid = await reachConsent(c);
    const other = await c.call("GET", `${BASE}/other-uid-0000`);
    assert.equal(other.status, 403);
    const { code } = await finishConsent(c, uid);
    assert.ok(code, "올바른 uid로 진행하면 code는 나온다(같은 흐름에서 잘못된 요청은 아무것도 바꾸지 않았다)");
  });

  test("쿠키가 없으면 동의 단계는 403이고 code가 없다", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const uid = await reachConsent(c);
    const noCookie = await c.call("GET", `${BASE}/${uid}`, { cookies: false });
    assert.equal(noCookie.status, 403);
  });

  test("계정 비활성(SUSPENDED): 로그인 소비가 거부되고 code가 없다", async () => {
    const { ddb, handler, consentStore } = await setup({ status: { accountId: ACCOUNT, accountStatus: "SUSPENDED", devAiAccess: "GRANTED" } });
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("s-suspended") });
    const uid = uidOf(started.location);
    simulateLoginStart(ddb, c, uid, NONCE);
    const login = await c.call("GET", LOGIN_CB, { query: `?bridge=${NONCE}&uid=${uid}` });
    assert.equal(login.status, 403);
    assert.equal(codeOf((await c.call("GET", `/authorize/${uid}`)).location), null);
  });

  test("로그인 없이 동의 단계 주소를 직접 열어도 code가 없다(프롬프트가 login이면 503)", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("s-nologin") });
    const uid = uidOf(started.location);
    const page = await c.call("GET", `${BASE}/${uid}`);
    assert.equal(page.status, 503);
    assert.equal(codeOf((await c.call("GET", `/authorize/${uid}`)).location), null);
  });
});

describe("동의 경로가 없으면 fail-closed", () => {
  test("OAUTH_CONSENT_PATH가 없으면 동의 단계 주소는 503이고 code가 없다", async () => {
    const ddb = createFakeDynamo({ schemas: { [CONSENT]: Object.freeze(["pk"]), [HANDOFF]: Object.freeze(["nonceHash"]) } });
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const { handler } = await assembleOAuthLambda({ ...fullEnv, [OAUTH_OPTIONAL_ENV_NAMES.consentPath]: undefined }, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now,
    });
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("s-nopath") });
    const uid = uidOf(started.location);
    const page = await c.call("GET", `/interaction/${uid}`);
    assert.equal(page.status, 503);
    assert.equal(codeOf((await c.call("GET", `/authorize/${uid}`)).location), null);
  });
});

// O472-M01: 최초 인가 요청(/authorize)에 묶은 동의 결합값을 동의 단계와 Grant 저장까지 운반한다.
describe("O472-M01 · 최초 인가 요청에 묶인 동의로만 Grant를 만든다 (실제 provider)", () => {
  test("경쟁: 옛 요청이 동의 A로 시작 → 해제 → 재동의 B → 옛 요청의 동의 단계는 B로 code를 만들지 못한다", async () => {
    const { handler, consentStore, ddb } = await setup();
    await recordIdentityConsent(consentStore, { consentedAt: now() - 60, consentRef: "ref-A" });
    const c = client(handler);
    const uid = await reachConsent(c, "s-race-m01");
    // 옛 요청이 대기하는 사이 해제 뒤 재동의 B가 기록된다.
    await consentStore.disconnect({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectId: "dx-race-m01", disconnectedAt: now() });
    await recordIdentityConsent(consentStore, { consentedAt: now() + 30, consentRef: "ref-B" });
    const { code } = await finishConsent(c, uid);
    assert.equal(code, null, "인가 요청이 묶은 A와 다른 기록 B로는 code가 나오면 안 된다");
    assert.equal((await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })).grantIds, undefined, "Grant가 동의 기록에 연결되지 않는다");
    assert.ok(ddb, "저장소가 살아 있다");
  });

  test("양성 대조: 인가 요청 뒤 기록이 바뀌지 않으면 묶인 동의로 code가 나오고 Grant가 백링크된다", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentedAt: now() - 60, consentRef: "ref-A2" });
    const c = client(handler);
    const uid = await reachConsent(c, "s-pos-m01");
    const { code } = await finishConsent(c, uid);
    assert.ok(code, "묶은 값과 기록이 같으면 code가 나온다");
    assert.equal((await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })).grantIds?.size, 1);
  });
});

// O472-M01 (재개 지연): /authorize와 로그인을 마친 뒤 재개 전에 해제 후 재동의가 일어나도 이전 요청은 code를 받지 못한다.
describe("O472-M01 · 로그인 재개 직전 동의 변경은 이전 요청의 code를 막는다 (실제 provider)", () => {
  test("로그인 재개 직전 동의 변경 → 이전 요청의 code 발급 거부", async () => {
    const { ddb, handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentedAt: now() - 60, consentRef: "ref-A-delay" });
    const c = client(handler);
    const started = await c.call("GET", "/authorize", { query: authQuery("s-delay-m01") });
    assert.equal(started.status, 303, "최초 인가 요청은 로그인으로 보낸다");
    const uid = uidOf(started.location);
    simulateLoginStart(ddb, c, uid);
    const login = await c.call("GET", LOGIN_CB, { query: `?bridge=${NONCE}&uid=${uid}` });
    assert.equal(login.status, 303, "로그인은 끝났다");
    // 재개 전에 해제 후 재동의 B가 기록된다.
    await consentStore.disconnect({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectId: "dx-delay-m01", disconnectedAt: now() });
    await recordIdentityConsent(consentStore, { consentedAt: now() + 30, consentRef: "ref-B-delay" });
    // 이전 요청이 지금 재개되어 동의 단계를 만든다.
    const resumed = await c.call("GET", pathOf(login.location));
    assert.ok(resumed.location.startsWith(`${BASE}/`), "재개는 동의 단계로 간다");
    const { code } = await finishConsent(c, uidOf(resumed.location));
    assert.equal(code, null, "요청 시작 뒤에 기록된 B로는 이전 요청의 code가 나오면 안 된다");
  });
});

// R1: 재동의 뒤 Identity가 같은 uid로 돌아와도 303이 반복되지 않는다. 새 인가 요청은 새 세대로 묶여 code를 받는다.
describe("R1 · 재동의 뒤 같은 상호작용으로 돌아와도 재동의 303이 무한 반복되지 않는다", () => {
  // 계약 흐름: 첫 동의로 AS 세션을 만든 뒤 동의 기록을 무효로 만든다(무효 기록) → /authorize가 재동의 303 → Identity가 재동의를 기록 → 같은 uid로 복귀.
  test("동의 확인 없이 돌아와도 재동의 303이 반복되지 않는다: 이 요청은 code 없이 끝나고, 새 인가 요청은 명시 동의 뒤 code를 받는다", async () => {
    const { ddb, handler, consentStore } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid0 = await reachConsent(c, "s-r1");
    assert.ok((await finishConsent(c, uid0)).code, "첫 명시 동의로 code를 받는다");
    await ddb.client.send(new commands.DeleteCommand({ TableName: CONSENT, Key: { pk: consentKey(ACCOUNT, CLIENT_ID) } }));
    const r = await restartWithoutConsent(c, { query: authQuery("s-r1-a") });
    assert.notEqual(r.login.location, RECONSENT, "재동의 경로로 303을 반복하지 않는다");
    assert.equal(codeOf(r.login.location), null, "이 요청은 code 없이 끝난다");
    // Identity가 명시 동의를 기록한 뒤의 새 인가 요청은 code를 받는다.
    await recordIdentityConsent(consentStore, { consentedAt: now() });
    const fresh = await restartLogin(c, { query: authQuery("s-r1-b") });
    assert.ok(codeOf(fresh.location) || (await finishConsent(c, uidOf(fresh.location))).code, "새 인가 요청은 명시 동의 뒤 code를 받는다");
  });
});

// R2: 해제(폐기)된 grant의 refresh token과 code는 다시 살아나지 않는다.
describe("R2 · 폐기된 grant의 refresh token은 다시 쓸 수 없다", () => {
  test("code 교환으로 얻은 refresh token은 grant 폐기 뒤 invalid_grant로 거부된다", async () => {
    const { ddb, handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentedAt: now() - 60, consentRef: "ref-r2" });
    const c = client(handler);
    const state = "s-r2-".padEnd(44, "x");
    const uid = await reachConsent(c, state);
    const { code } = await finishConsent(c, uid);
    assert.ok(code, "동의 뒤 code가 나온다");
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const issued = await c.call("POST", "/token", {
      headers: form,
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, code_verifier: `v-${state}`, resource: RESOURCE }).toString(),
    });
    assert.equal(issued.status, 200, "code를 토큰으로 바꾼다");
    assert.ok(issued.body.refresh_token, "refresh token이 나온다");
    // 연결 해제의 폐기와 같은 표식(revoked)을 grant에 확정한다.
    const gid = [...(await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })).grantIds][0];
    const grant = ddb.rawGet(TABLE, { pk: pkFor("Grant", gid) });
    ddb.rawPut(TABLE, { ...grant, revoked: true });
    const refreshed = await c.call("POST", "/token", {
      headers: form,
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE }).toString(),
    });
    assert.notEqual(refreshed.status, 200, "폐기된 grant의 refresh token으로 새 토큰을 받으면 안 된다");
    assert.equal(refreshed.body.error, "invalid_grant");
    // 같은 code를 다시 쓰는 것도 막힌다.
    const reused = await c.call("POST", "/token", {
      headers: form,
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, code_verifier: `v-${state}`, resource: RESOURCE }).toString(),
    });
    assert.notEqual(reused.status, 200, "code 재사용은 토큰을 주지 않는다");
  });
});

// 설계 검수 Delta(D1·D2·D3·D6·D7·D8, 필수 테스트 1–10). 인가 트랜잭션 단위로 재동의를 1회 제한하고, 닫힌 트랜잭션은 되살리지 않는다.
const sleepSec = () => new Promise((r) => setTimeout(r, 1100));
const txRows = (ddb) => ddb.dump().filter((r) => r.table === CONSENT && typeof r.item.pk === "string" && r.item.pk.startsWith("AuthTx#"));
const grantsOf = async (consentStore) => (await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID }))?.grantIds?.size ?? 0;

/** 같은 인가 요청을 따라 내부 경로(동의 단계·재개)만 따라가고, 외부(클라이언트 콜백·재동의 경로)에서 멈춘 주소를 돌려준다. */
async function finalLocation(c, res) {
  let r = res;
  const external = (loc) => loc.startsWith(CLAUDE_CALLBACK_URI) || loc === RECONSENT;
  for (let hop = 0; hop < 4 && r.status === 303 && !external(r.location); hop += 1) {
    r = await c.call("GET", pathOf(r.location));
  }
  return r.location;
}

/** 로그인까지 마친 요청의 동의 기록을 지워 '동의 없음' 상태에서 시작하는 요청을 만든다(첫 판정은 재동의 303이어야 한다). */
async function reachWithoutConsent(c, ddb, state, resource = RESOURCE) {
  const uid = await reachConsent(c, state, resource);
  await ddb.client.send(new commands.DeleteCommand({ TableName: CONSENT, Key: { pk: consentKey(ACCOUNT, CLIENT_ID) } }));
  return uid;
}

describe("설계 검수 · 인가 트랜잭션 단위 재동의와 닫힘 (실제 provider)", () => {
  // 테스트 1: 늦은 로그인 뒤 재동의가 일어나도 옛 요청은 code를 받지 못한다.
  test("1 · 늦은 로그인 뒤 재동의: 옛 요청은 code 0개, 재동의 303은 한 번만", async () => {
    const { handler, consentStore, ddb } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid = await reachWithoutConsent(c, ddb, "s-d-1");
    const first = await c.call("GET", `${BASE}/${uid}`);
    assert.equal(first.location, RECONSENT, "동의가 없으니 재동의로 보낸다");
    await recordIdentityConsent(consentStore, { consentedAt: now() });
    const again = await c.call("GET", `${BASE}/${uid}`);
    const end = await finalLocation(c, again);
    assert.equal(codeOf(end), null, "재동의 뒤 같은 옛 요청은 code를 받지 않는다");
    assert.equal(await grantsOf(consentStore), 0, "Grant가 만들어지지 않는다");
  });

  // 테스트 2: 시작 기록(AuthTx)이 만료되면 옛 요청은 code를 받지 못하고, 같은 파라미터의 새 요청은 새 기록으로 받는다.
  test("2 · 시작 기록 만료 뒤 같은 파라미터의 새 요청: 옛 요청 code 0개, 새 요청은 code", async () => {
    const { handler, consentStore, ddb } = await setup();
    await recordIdentityConsent(consentStore, { consentedAt: now() - 60 });
    const c = client(handler);
    const uid = await reachConsent(c, "s-d-2");
    for (const r of txRows(ddb)) ddb.rawDelete(CONSENT, { pk: r.item.pk }); // 옛 시작 기록 만료를 흉내 낸다
    const old = await finalLocation(c, await c.call("GET", `${BASE}/${uid}`));
    assert.equal(codeOf(old), null, "시작 기록이 없으면 옛 요청은 code가 없다(fail-closed)");
    await sleepSec();
    const NONCE_D2 = "test-only-login-nonce-d2-0123456789abcdef";
    seedHandoff(ddb, NONCE_D2);
    const c2 = client(handler);
    const uid2 = await reachConsent(c2, "s-d-2", RESOURCE, NONCE_D2);
    const fresh = await finishConsent(c2, uid2);
    assert.ok(fresh.code, "새 요청은 새 시작 기록으로 code를 받는다");
  });

  // 테스트 3: 같은 파라미터의 서로 다른 트랜잭션은 서로 섞이지 않는다(같은 계정).
  test("3 · 같은 파라미터의 다른 트랜잭션: 옛 트랜잭션은 닫혔고 새 트랜잭션만 code를 받는다", async () => {
    const { handler, consentStore, ddb } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uidOld = await reachWithoutConsent(c, ddb, "s-d-3");
    assert.equal((await c.call("GET", `${BASE}/${uidOld}`)).location, RECONSENT);
    await sleepSec();
    await recordIdentityConsent(consentStore, { consentedAt: now() - 1 });
    const NONCE_D3 = "test-only-login-nonce-d3-0123456789abcdef";
    seedHandoff(ddb, NONCE_D3);
    const c2 = client(handler);
    const uidNew = await reachConsent(c2, "s-d-3", RESOURCE, NONCE_D3);
    assert.notEqual(uidNew, uidOld);
    const oldEnd = await finalLocation(c, await c.call("GET", `${BASE}/${uidOld}`));
    assert.equal(codeOf(oldEnd), null, "닫힌 옛 트랜잭션은 code를 받지 않는다");
    const fresh = await finishConsent(c2, uidNew);
    assert.ok(fresh.code, "새 트랜잭션은 code를 받는다");
  });

  // 테스트 4: 동시 재동의 요청은 재동의 303을 최대 1번만 주고, 어떤 요청도 code나 Grant를 만들지 않는다.
  test("4 · 동시 재동의 요청: 재동의 303 최대 1회, code 0개, Grant 0개", async () => {
    const { handler, consentStore, ddb } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid = await reachWithoutConsent(c, ddb, "s-d-4");
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => c.call("GET", `${BASE}/${uid}`)));
    const ok = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
    assert.ok(ok.filter((r) => r.location === RECONSENT).length <= 1, "재동의 303은 최대 1번이다");
    for (const r of ok) assert.equal(codeOf(r.location), null, "동시 요청 어느 것도 code를 받지 않는다");
    assert.equal(await grantsOf(consentStore), 0, "Grant가 만들어지지 않는다");
  });

  // 테스트 5: 재동의 경로가 없으면 옛 요청의 재접근은 access_denied다. state는 원래 값이어야 한다(D3).
  test("5 · 재동의 없음: 옛 uid 재접근은 access_denied이고 원래 state를 싣는다", async () => {
    const { handler, ddb } = await setup();
    const c = client(handler);
    const uid = await reachWithoutConsent(c, ddb, "s-d-5");
    const end = await finalLocation(c, await c.call("GET", `${BASE}/${uid}`));
    const u = new URL(end);
    assert.equal(u.searchParams.get("error"), "access_denied");
    assert.equal(u.searchParams.get("state"), "s-d-5", "access_denied는 원래 state를 싣는다");
    const again = await finalLocation(c, await c.call("GET", `${BASE}/${uid}`));
    assert.equal(codeOf(again), null, "재접근해도 code는 없다");
  });

  // 테스트 6: 재동의 뒤에도 옛 uid 재접근은 access_denied다(같은 트랜잭션은 다시 열리지 않는다).
  test("6 · 재동의 뒤 옛 uid 재접근: access_denied이고 code 없음", async () => {
    const { handler, consentStore, ddb } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid = await reachWithoutConsent(c, ddb, "s-d-6");
    assert.equal((await c.call("GET", `${BASE}/${uid}`)).location, RECONSENT);
    await recordIdentityConsent(consentStore, { consentedAt: now() });
    const end = await finalLocation(c, await c.call("GET", `${BASE}/${uid}`));
    assert.equal(new URL(end).searchParams.get("error"), "access_denied");
    assert.equal(codeOf(end), null);
  });

  // 테스트 7: 새 state와 PKCE로 시작한 새 요청은 새 Grant를 받는다.
  test("7 · 재동의 뒤 새 state·PKCE 요청: 새 Grant 1개와 code", async () => {
    const { handler, consentStore, ddb } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid = await reachWithoutConsent(c, ddb, "s-d-7a");
    await c.call("GET", `${BASE}/${uid}`);
    await sleepSec();
    await recordIdentityConsent(consentStore, { consentedAt: now() - 1 });
    const NONCE_D7 = "test-only-login-nonce-d7-0123456789abcdef";
    seedHandoff(ddb, NONCE_D7);
    const c2 = client(handler);
    const uid2 = await reachConsent(c2, "s-d-7b", RESOURCE, NONCE_D7);
    const { code } = await finishConsent(c2, uid2);
    assert.ok(code, "새 요청은 code를 받는다");
    assert.equal(await grantsOf(consentStore), 1, "새 Grant가 정확히 1개 연결된다");
  });

  // 테스트 8: 폐기 전에 발급된 아직 쓰지 않은 code는 폐기 뒤 교환이 거부된다.
  test("8 · 폐기 전에 발급된 미사용 code: 폐기 뒤 /token 교환은 토큰을 주지 않는다", async () => {
    const { ddb, handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentedAt: now() - 60 });
    const c = client(handler);
    const state = "s-d-8-".padEnd(44, "y");
    const uid = await reachConsent(c, state);
    const { code } = await finishConsent(c, uid);
    assert.ok(code, "폐기 전에 code가 나온다");
    const gid = [...(await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })).grantIds][0];
    ddb.rawPut(TABLE, { ...ddb.rawGet(TABLE, { pk: pkFor("Grant", gid) }), revoked: true });
    const exchanged = await c.call("POST", "/token", {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, code_verifier: `v-${state}`, resource: RESOURCE }).toString(),
    });
    assert.notEqual(exchanged.status, 200, "폐기된 grant의 미사용 code로는 토큰을 받지 못한다");
  });

  // 테스트 10: 재동의 URL 형식이 틀리면 조립이 실패하고 모든 요청이 503으로 닫힌다(D2).
  test("10 · 잘못된 재동의 URL: 조립 실패, 인가 요청은 503", async () => {
    const { handler } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: "http://insecure.example.test/consent" } });
    const res = await client(handler).call("GET", "/authorize", { query: authQuery("s-d-10") });
    assert.equal(res.status, 503, "잘못된 재동의 URL은 설정 오류로 503이다");
    assert.equal(res.location, "", "어디로도 보내지 않는다");
  });

  // D3: 검증되지 않은 redirect_uri로는 에러를 돌려보내지 않는다(외부 주소로 리디렉션하지 않는다).
  test("D3 · 등록되지 않은 redirect_uri: 외부 주소로 리디렉션하지 않는다", async () => {
    const { handler } = await setup();
    const q = new URLSearchParams(authQuery("s-d-3r"));
    q.set("redirect_uri", "https://evil.example.test/cb");
    const res = await client(handler).call("GET", "/authorize", { query: q.toString() });
    assert.ok(!String(res.location).includes("evil.example.test"), "외부 redirect_uri로 보내지 않는다");
    assert.notEqual(res.status, 303, "검증되지 않은 redirect_uri는 redirect가 아니라 AS 오류 응답으로 끝난다");
  });
});

// 테스트 3의 다른 계정 변형: 같은 파라미터(같은 state·resource)로 두 계정이 요청해도 동의·트랜잭션이 섞이지 않는다.
describe("로그인 1회용 표식: 조립 경로에서 공용 기기 계정 혼동을 막는다 (실제 provider)", () => {
  const promptOf = (ddb, uid) => ddb.rawGet(TABLE, { pk: `Interaction#${uid}` })?.payload?.prompt?.name;
  test("로그인 뒤 재개는 동의 단계로 가고, 그 뒤 새 /authorize는 세션이 있어도 Identity 로그인을 다시 거친다(표식 재사용 없음, R5-m1 (a))", async () => {
    const { ddb, handler } = await setup();
    const c = client(handler);
    const uid1 = await reachConsent(c);
    assert.equal(promptOf(ddb, uid1), "consent", "로그인 재개는 동의 단계로 간다");
    assert.ok((await finishConsent(c, uid1)).code, "그 재개로 code가 나온다");
    // 같은 기기에서 다음 사용자가 새 인가를 시작한다. AS 세션은 남아 있어도 로그인 프롬프트다(코드 없이).
    const second = await c.call("GET", "/authorize", { query: authQuery("s-shared-2") });
    assert.equal(second.status, 303);
    assert.equal(promptOf(ddb, uidOf(second.location)), "login", "세션이 있어도 Identity 로그인으로 보낸다");
    assert.equal(codeOf(second.location), null, "code를 바로 주지 않는다");
  });
});

describe("설계 검수 · 테스트 3 다른 계정 변형 (실제 provider)", () => {
  const ACC2 = "acct-consent-2";
  // 로그인 핸드오프를 계정 지정으로 흉내 낸다(simulateLoginStart는 ACCOUNT 고정이라 쓰지 않는다).
  async function loginAs(ddb, c, accountId, state, nonce) {
    elapse();
    const started = await c.call("GET", "/authorize", { query: authQuery(state) });
    assert.equal(started.status, 303);
    const uid = uidOf(started.location);
    ddb.rawPut(INTERACTION, {
      pk: `LoginInteraction#${uid}`, purpose: "login", scope: "mcp:read", clientId: CLIENT_ID,
      bindSecretHash: storedBindSecretHash(BIND_SECRET), expiresAt: now() + 600,
    });
    ddb.rawPut(HANDOFF, {
      nonceHash: sha256Hex(nonce), accountId, clientId: CLIENT_ID, interactionUid: uid, bindingHash: bindingHash(BIND_SECRET, uid),
      createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
    });
    c.setCookie("__Host-devai_bind", BIND_SECRET);
    const login = await c.call("GET", LOGIN_CB, { query: `?bridge=${nonce}&uid=${uid}` });
    assert.equal(login.status, 303, "로그인은 끝났다");
    // reachConsent와 같은 흐름: 로그인 뒤 재개(oidc resume)를 거쳐야 동의 단계 쿠키가 맞는다.
    const resumed = await c.call("GET", pathOf(login.location));
    assert.equal(resumed.status, 303, "재개는 303이다");
    // R5-m1 (ii): 로그인 2단계가 연 재개 트랜잭션으로 재개 주소의 동의 단계가 이어진다. 새 /authorize를 기다리지 않는다.
    return uidOf(resumed.location);
  }

  test("같은 state·resource로 두 계정이 요청: 동의가 있는 계정만 code를 받고, 다른 계정의 동의로는 code가 나오지 않는다", async () => {
    const { handler, consentStore, ddb } = await setup();
    ddb.rawPut(STATUS, { accountId: ACC2, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    // 계정 2에만 동의가 있다. 계정 1에는 없다.
    await consentStore.record({ accountId: ACC2, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: now() - 60, consentRef: "ref-acc2-only" });
    const SAME_STATE = "s-d-3acct";
    const c1 = client(handler);
    const uid1 = await loginAs(ddb, c1, ACCOUNT, SAME_STATE, "test-only-login-nonce-acct1-0123456789abcdef");
    // 계정 1은 로그인 핸드오프(명시 동의 확정)로 자기 동의를 새로 얻는다. 계정 2의 동의 기록을 쓰지 않는다.
    const r1 = await finishConsent(c1, uid1);
    assert.ok(r1.code, "계정 1은 자기 명시 동의로 code를 받는다");
    await sleepSec();
    const c2 = client(handler);
    const uid2 = await loginAs(ddb, c2, ACC2, SAME_STATE, "test-only-login-nonce-acct2-0123456789abcdef");
    const r2 = await finishConsent(c2, uid2);
    assert.ok(r2.code, "계정 2는 자기 동의로 code를 받는다");
    const rec1 = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    assert.notEqual(rec1.consentRef, "ref-acc2-only", "계정 1의 동의 기록은 계정 2의 동의 기록을 쓰지 않는다");
    assert.equal(rec1.grantIds?.size, 1, "계정 1의 기록에는 자기 Grant만 붙는다");
    assert.equal((await consentStore.get({ accountId: ACC2, clientId: CLIENT_ID })).grantIds?.size, 1, "계정 2의 기록에도 자기 Grant 1개만 붙는다");
  });
});

// N01 · RC-2(a) 첫 303 건너뜀 없음, F110-M01 발급과 종료는 조건부 쓰기로 배타적이다.
describe("N01 · 첫 판정 303은 건너뛰지 않고, 발급과 종료는 배타적이다 (실제 provider)", () => {
  test("첫 판정 303 (기록은 있으나 resource가 다름): 첫 요청은 재동의 303을 받고, 두 번째는 재동의 303이 아니다", async () => {
    const { handler, ddb } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid = await reachConsent(c, "s-n01-stale");
    // 로그인 핸드오프(갱신)가 기록을 덮으므로, 판정 직전에 기록의 resource만 다른 값으로 바꿔 "기록은 있으나 resource가 다름"을 만든다.
    const row = ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) });
    ddb.rawPut(CONSENT, { ...row, resource: OTHER_RESOURCE });
    const first = await c.call("GET", `${BASE}/${uid}`);
    assert.equal(first.location, RECONSENT, "첫 판정은 건너뛰지 않고 재동의 303을 보낸다");
    const second = await c.call("GET", `${BASE}/${uid}`);
    assert.notEqual(second.location, RECONSENT, "두 번째는 재동의 303이 아니다");
  });

  test("첫 판정 303 (시작 뒤에 기록된 더 새 동의만 있음): 첫 요청도 재동의 303을 1회 받는다", async () => {
    const { handler, consentStore } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid = await reachConsent(c, "s-n01-newer");
    // 시작 뒤에 쓰인 기록은 이 요청에 묶인 동의가 아니므로 첫 판정은 재동의다.
    await recordIdentityConsent(consentStore, { consentedAt: now() + 2, beforeStart: false }); // 로그인 핸드오프(now+1)보다 엄격히 새 기록(계약 f1). 시작 뒤 변경
    const first = await c.call("GET", `${BASE}/${uid}`);
    assert.equal(first.location, RECONSENT, "더 새 기록이 있어도 첫 판정은 303을 보낸다");
  });

  // R6 시험 도우미: 기록은 한 번만 쓰고, 트랜잭션마다 시작해 에폭·버전을 얻는다.
  const seedRecord = (consentStore, ref) => recordIdentityConsent(consentStore, { consentRef: ref, consentedAt: now() - 60 });
  const startStoreTx = async (consentStore, transactionId, startedAt = now(), expiresIn = HOUR) => {
    await consentStore.markAuthorizationStart({ transactionId, clientId: CLIENT_ID, startedAt, expiresIn });
    const rec = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    const tx = await consentStore.getAuthorizationTransaction(transactionId);
    return { rec, epochAtStart: tx.epochAtStart };
  };
  const pinArgs = (transactionId, s, at = now()) => ({
    transactionId, accountId: ACCOUNT, clientId: CLIENT_ID, consentRef: s.rec.consentRef, consentedAt: s.rec.consentedAt,
    version: s.rec.consentVersion, epochAtStart: s.epochAtStart, at,
  });
  const boundOf = (s) => ({ consentRef: s.rec.consentRef, consentedAt: s.rec.consentedAt, version: s.rec.consentVersion });

  test("경합(저장소): 닫기와 발급 예약은 같은 트랜잭션에서 정확히 하나만 이긴다", async () => {
    const { consentStore } = await setup();
    await seedRecord(consentStore, "ref-race");
    for (let i = 0; i < 20; i += 1) {
      const transactionId = `race-n01-tx-${String(i).padStart(4, "0")}`;
      const s = await startStoreTx(consentStore, transactionId);
      assert.equal((await consentStore.pinAuthorizationBinding(pinArgs(transactionId, s))).pinned, true, `시도 ${i}: 고정`);
      const [closed, issued] = await Promise.all([
        consentStore.closeAuthorizationTransaction({ transactionId, at: now() }),
        consentStore.claimAuthorizationIssue({ transactionId, accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: boundOf(s) }),
      ]);
      assert.equal(Number(closed.closed) + Number(issued.issued), 1, `시도 ${i}: 둘 중 정확히 하나만 이겨야 한다`);
    }
  });

  test("순서: 발급 예약이 먼저면 닫기는 실패하고, 닫힌 뒤의 발급 예약은 실패한다", async () => {
    const { consentStore } = await setup();
    await seedRecord(consentStore, "ref-order");
    const a = await startStoreTx(consentStore, "race-n01-order-a");
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("race-n01-order-a", a))).pinned, true);
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "race-n01-order-a", accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: boundOf(a) })).issued, true);
    assert.equal((await consentStore.closeAuthorizationTransaction({ transactionId: "race-n01-order-a", at: now() })).closed, false, "발급 예약 뒤에는 닫을 수 없다");
    const b = await startStoreTx(consentStore, "race-n01-order-b");
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("race-n01-order-b", b))).pinned, true);
    assert.equal((await consentStore.closeAuthorizationTransaction({ transactionId: "race-n01-order-b", at: now() })).closed, true);
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "race-n01-order-b", accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: boundOf(b) })).issued, false, "닫힌 뒤에는 발급할 수 없다");
  });
});

// R6 · 고정은 클라이언트 에폭으로 앵커하고, 발급은 동의 버전 토큰으로 확인한다. 시간 비교는 적격성 근거가 아니다.
describe("R6 · 에폭 앵커 고정과 버전 토큰 발급 (실제 provider)", () => {
  const seedRecord = (consentStore, ref) => recordIdentityConsent(consentStore, { consentRef: ref, consentedAt: now() - 60 });
  const startStoreTx = async (consentStore, transactionId, startedAt = now(), expiresIn = HOUR) => {
    await consentStore.markAuthorizationStart({ transactionId, clientId: CLIENT_ID, startedAt, expiresIn });
    const rec = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    const tx = await consentStore.getAuthorizationTransaction(transactionId);
    return { rec, epochAtStart: tx.epochAtStart };
  };
  const pinArgs = (transactionId, s, at = now()) => ({
    transactionId, accountId: ACCOUNT, clientId: CLIENT_ID, consentRef: s.rec.consentRef, consentedAt: s.rec.consentedAt,
    version: s.rec.consentVersion, epochAtStart: s.epochAtStart, at,
  });
  const boundOf = (s) => ({ consentRef: s.rec.consentRef, consentedAt: s.rec.consentedAt, version: s.rec.consentVersion });

  test("1 · 요청 시작 뒤(로그인 전)에 해제·재동의가 있었으면 옛 요청은 고정하지 못해 code가 없다(M01 형)", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentRef: "ref-r6-old", consentedAt: now() - 60 });
    const c = client(handler);
    const uid = await reachConsent(c, "s-r6-late");
    await consentStore.disconnect({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectedAt: now(), disconnectId: "dx-r6-late" });
    await recordIdentityConsent(consentStore, { consentRef: "ref-r6-new", consentedAt: now() + 30 });
    const { code } = await finishConsent(c, uid);
    assert.equal(code, null, "시작 뒤 변경은 에폭이 막는다. 옛 요청은 code를 받지 않는다");
    assert.equal(await grantsOf(consentStore), 0, "Grant가 없다");
  });

  test("2 · 고정 뒤 동의 버전이 바뀌면 발급 예약이 실패한다(양성 대조: 바뀌지 않으면 성공)", async () => {
    const { consentStore } = await setup();
    await seedRecord(consentStore, "ref-r6-v1");
    const s = await startStoreTx(consentStore, "r6-version-ctl");
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-version-ctl", s))).pinned, true);
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "r6-version-ctl", accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: boundOf(s) })).issued, true, "대조: 버전이 같으면 발급된다");
    // 기록을 v2로 바꾼 뒤 새 트랜잭션을 고정하고, 고정 뒤 v3로 또 바꾼다.
    const v2 = await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: now(), consentRef: "ref-r6-v2" });
    assert.equal(v2.written, true, "v2 기록");
    elapse();
    const t = await startStoreTx(consentStore, "r6-version-chg");
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-version-chg", t))).pinned, true);
    const v3 = await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: now() + 1, consentRef: "ref-r6-v3" });
    assert.equal(v3.written, true, "고정 뒤 v3 기록");
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "r6-version-chg", accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: boundOf(t) })).issued, false, "고정 뒤 기록 버전이 바뀌면 발급하지 않는다");
  });

  test("3 · 발급 예약은 고정된 버전·식별값과 정확히 같아야 한다", async () => {
    const { consentStore } = await setup();
    await seedRecord(consentStore, "ref-r6-eq");
    const s = await startStoreTx(consentStore, "r6-equality-01");
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-equality-01", s))).pinned, true);
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "r6-equality-01", accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: { ...boundOf(s), version: "other-version-token-0000000000" } })).issued, false, "버전이 다르면 실패");
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "r6-equality-01", accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: boundOf(s) })).issued, true, "같으면 성공");
  });

  test("4 · 논리 만료: 레코드가 남아 있어도 만료된 트랜잭션은 고정·발급·닫기가 모두 실패한다", async () => {
    const { consentStore } = await setup();
    await seedRecord(consentStore, "ref-r6-exp");
    const s = await startStoreTx(consentStore, "r6-expired-1", now() - 7200, HOUR);
    assert.equal((await consentStore.getAuthorizationTransaction("r6-expired-1")).expiresAt <= now(), true, "만료 시각이 지나 있다");
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-expired-1", s))).pinned, false, "만료된 트랜잭션은 고정하지 않는다");
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "r6-expired-1", accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: boundOf(s) })).issued, false);
    assert.equal((await consentStore.closeAuthorizationTransaction({ transactionId: "r6-expired-1", at: now() })).closed, false);
  });

  test("5 · 주입 시계: 판정 뒤 시각이 만료를 넘기면 code가 없다(만료 판정은 쓰기 직전 시각을 쓴다)", async () => {
    const t0 = now();
    let t = t0;
    const { handler, consentStore } = await setup({ clock: () => t });
    await recordIdentityConsent(consentStore, { consentedAt: t0 - 60 });
    const c = client(handler);
    const uid = await reachConsent(c, "s-r6-clock");
    t = t0 + HOUR + 5; // 시작 뒤 만료 시각을 넘긴다
    const { code } = await finishConsent(c, uid);
    assert.equal(code, null, "만료된 트랜잭션에서는 발급하지 않는다");
    assert.equal(await grantsOf(consentStore), 0);
  });

  test("6 · 시계 오차: 기록이 요청 시작보다 미래여도 시간 비교 없이 버전으로 판정하며, 고정이 에폭과 맞으면 흐름은 안전하게 끝난다", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentedAt: now() + 5 }); // 요청 시작보다 미래(O-2 허용폭 10초 안)
    const c = client(handler);
    const uid = await reachConsent(c, "s-r6-skew");
    const { code } = await finishConsent(c, uid);
    // 판정은 버전(고정된 consentVersion·consentRef)으로 한다. isValidConsent는 시간 순서 비교를 하지 않으므로(미래 consentedAt의 거부는 핸드오프 O-2 단계 책임)
    // 버전이 맞으면 code가 나오고 Grant는 1개가 연결된다. 흐름은 안전하게 끝난다.
    assert.ok(code, "버전이 고정과 맞으면 code가 나온다(시간 순서 비교 없음)");
    assert.equal(await grantsOf(consentStore), 1, "발급된 Grant가 동의 기록에 1개 연결된다");
  });

  test("7 · 최초 고정이 서로 다른 값으로 동시에 일어나면 현재 기록과 맞는 하나만 고정된다", async () => {
    const { consentStore } = await setup();
    await seedRecord(consentStore, "ref-r6-race");
    const s = await startStoreTx(consentStore, "r6-race-pin-01");
    const other = { ...s, rec: { ...s.rec, consentVersion: "other-version-token-0000000000", consentRef: "ref-r6-other" } };
    const results = await Promise.all([
      consentStore.pinAuthorizationBinding(pinArgs("r6-race-pin-01", s)),
      consentStore.pinAuthorizationBinding(pinArgs("r6-race-pin-01", other)),
    ]);
    assert.equal(results.filter((r) => r.pinned).length, 1, "정확히 하나만 고정된다");
    const tx = await consentStore.getAuthorizationTransaction("r6-race-pin-01");
    assert.equal(tx.bound.consentRef, "ref-r6-race", "현재 기록과 맞는 값이 고정된다");
    assert.equal(tx.bound.version, s.rec.consentVersion);
  });

  test("8 · 고정 뒤 만료 경계를 넘으면 발급 예약이 실패한다(읽은 뒤 쓰기 직전 시각을 다시 본다)", async () => {
    const { consentStore } = await setup();
    await seedRecord(consentStore, "ref-r6-edge");
    const s = await startStoreTx(consentStore, "r6-edge-01", now(), 2);
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-edge-01", s))).pinned, true, "만료 전에 고정된다");
    await new Promise((r) => setTimeout(r, 3100));
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "r6-edge-01", accountId: ACCOUNT, clientId: CLIENT_ID, at: now(), bound: boundOf(s) })).issued, false, "경계를 넘은 뒤에는 예약하지 않는다");
  });

  // 9~11: Owner 결정(δ 제거) 뒤 검증. 시작 뒤 동의 변경은 에폭이 막고, 쓰기 직전 시계 재조회가 만료를 막는다.
  test("9 · 시작 뒤 동의가 바뀌면(시계가 늦어도) 옛 요청은 고정하지 못하고, 새 요청은 고정한다", async () => {
    const { consentStore } = await setup();
    await seedRecord(consentStore, "ref-r6-lag-old");
    const old = await startStoreTx(consentStore, "r6-lag-old-01");
    // 시작 뒤 새 동의를 기록한다. 기록 쓰기가 클라이언트 에폭을 올리므로 옛 요청의 에폭 조건이 깨진다.
    await recordIdentityConsent(consentStore, { consentRef: "ref-r6-lag-new", consentedAt: now() - 2 });
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-lag-old-01", old))).pinned, false, "시작 뒤 바뀐 동의는 옛 요청에 고정되지 않는다");
    const fresh = await startStoreTx(consentStore, "r6-lag-new-01");
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-lag-new-01", fresh))).pinned, true, "대조: 바뀐 뒤 시작한 요청은 고정된다");
  });

  test("10 · 고정 직전 만료: 쓰기 직전 시계를 다시 읽어, 만료된 트랜잭션은 고정하지 않는다(양성 대조 포함)", async () => {
    const t0 = now();
    let t = t0;
    const { consentStore } = await setup({ clock: () => t });
    await seedRecord(consentStore, "ref-r6-clk-pin");
    const early = await startStoreTx(consentStore, "r6-clk-pin-early", t0, 100);
    const late = await startStoreTx(consentStore, "r6-clk-pin-late", t0, 100);
    // 시계는 되돌아가지 않으므로(readClock 역행 거부) 대조를 먼저, 만료 판정을 나중에 한다.
    t = t0 + 10;
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-clk-pin-early", early))).pinned, true, "대조: 만료 전에는 고정된다");
    t = t0 + 101;
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-clk-pin-late", late))).pinned, false, "만료 뒤에는 고정하지 않는다");
  });

  test("11 · 발급 직전 만료: 고정 뒤 쓰기 직전 시계가 만료를 넘으면 발급하지 않고 닫기도 실패한다(양성 대조 포함)", async () => {
    const t0 = now();
    let t = t0;
    const { consentStore } = await setup({ clock: () => t });
    await seedRecord(consentStore, "ref-r6-clk-claim");
    const early = await startStoreTx(consentStore, "r6-clk-claim-early", t0, 100);
    const late = await startStoreTx(consentStore, "r6-clk-claim-late", t0, 100);
    t = t0 + 10;
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-clk-claim-early", early))).pinned, true);
    assert.equal((await consentStore.pinAuthorizationBinding(pinArgs("r6-clk-claim-late", late))).pinned, true);
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "r6-clk-claim-early", accountId: ACCOUNT, clientId: CLIENT_ID, bound: boundOf(early) })).issued, true, "대조: 만료 전이면 발급된다");
    t = t0 + 101;
    assert.equal((await consentStore.claimAuthorizationIssue({ transactionId: "r6-clk-claim-late", accountId: ACCOUNT, clientId: CLIENT_ID, bound: boundOf(late) })).issued, false, "만료 뒤에는 발급하지 않는다");
    assert.equal((await consentStore.closeAuthorizationTransaction({ transactionId: "r6-clk-claim-late" })).closed, false, "만료 뒤에는 닫지도 않는다");
  });
});

// R7 MAJOR-01·02 (RPL-448). 동의 세대 전환의 원자성과 실제 Grant 저장 경계를 행동으로 검증한다.
// 기대값은 바꾸지 않는다. 실패는 수정 전 코드에서 FAIL로 재현한 뒤 수정으로 PASS가 되어야 한다.
// 알려진 한계(RPL-447 MINOR-5): 표식 시각을 정한 뒤 DynamoDB 커밋 사이의 같은 계정 창은 이 시험이 다루지 않는다. 세대 고정·버전 조건이 그 창을 막으며, 경계 우회는 아니다.
const isConsentGenerationWrite = (name, input) => {
  const ops = name === "UpdateCommand" ? [input] : name === "TransactWriteCommand" ? (input.TransactItems ?? []).map((o) => o.Update).filter(Boolean) : [];
  return ops.some((u) => typeof u.Key?.pk === "string" && u.Key.pk.startsWith("Consent#") && /^SET #ca /.test(u.UpdateExpression ?? ""));
};
const isClaimWrite = (name, input) => {
  const ops = name === "TransactWriteCommand" ? (input.TransactItems ?? []).map((o) => o.Update).filter(Boolean) : [];
  return ops.some((u) => typeof u.UpdateExpression === "string" && u.UpdateExpression.startsWith("SET #is = :at"));
};
const isGrantLinkWrite = (name, input) => {
  const ops = name === "UpdateCommand" ? [input] : name === "TransactWriteCommand" ? (input.TransactItems ?? []).map((o) => o.Update).filter(Boolean) : [];
  return ops.some((u) => typeof u.UpdateExpression === "string" && u.UpdateExpression.startsWith("ADD #gs"));
};

describe("R7 MAJOR-01 · 에폭과 동의 변경은 한 덩어리로 바뀌고, 중간 상태로 인가를 고정하지 않는다 (실제 provider)", () => {
  test("(a) 에폭과 동의 변경 사이에 시작한 인가는 고정되지 않는다", async () => {
    const { ddb, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentRef: "ref-r7a-old", consentedAt: now() - 60 });
    let startedInGap = false;
    ddb.client.hook = async (name, input) => {
      if (startedInGap || !isConsentGenerationWrite(name, input)) return;
      startedInGap = true; // 동의 기록 쓰기 직전(수정 전: 에폭은 이미 올랐고 동의는 아직 옛 값)에 인가가 시작된다
      // 쓰기의 변경 표식(ms)은 쓰기 구성 시점에 이미 정해졌다. 같은 ms 경계에 기대지 않도록 시작 시계를 1초 앞으로 둬 '쓰기 전 시작'을 결정적으로 만든다(플레이크 수정, 단언 불변).
      MS_SHIFT = -1000;
      try {
        await consentStore.markAuthorizationStart({ transactionId: "r7-tx-a-0001", clientId: CLIENT_ID, startedAt: now(), expiresIn: HOUR });
      } finally {
        MS_SHIFT = 0;
      }
    };
    const written = await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: now() - 1, consentRef: "ref-r7a-new" });
    ddb.client.hook = null;
    assert.equal(written.written, true, "새 동의 기록은 저장된다");
    assert.equal(startedInGap, true, "인가 시작이 기록 쓰기 사이에 실제로 들어갔다");
    const tx = await consentStore.getAuthorizationTransaction("r7-tx-a-0001");
    const rec = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    const pinned = await consentStore.pinAuthorizationBinding({
      transactionId: "r7-tx-a-0001", accountId: ACCOUNT, clientId: CLIENT_ID, consentRef: rec.consentRef,
      consentedAt: rec.consentedAt, version: rec.consentVersion, epochAtStart: tx.epochAtStart, at: now(),
    });
    assert.equal(pinned.pinned, false, "중간 상태(에폭 변경, 동의 미변경)에서 시작한 인가는 새 세대에 고정되지 않는다");
  });

  test("(e) 같은 클라이언트의 다른 사용자가 동의를 바꿔도 옛 요청은 고정된다(RPL-447 B-PQ 사용자별 판정). 같은 계정의 변경은 막는다", async () => {
    // 알려진 한계: 에폭은 클라이언트 단위다. 다른 계정의 동의 변경도 진행 중인 요청을 거부한다(재시도 필요).
    // 인증 경계 위반이 없다는 확인: 옛 요청은 다른 계정의 동의로 고정되지 않는다.
    const { consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentRef: "ref-r7e-a", consentedAt: now() - 60 });
    await consentStore.markAuthorizationStart({ transactionId: "r7-tx-e-old", clientId: CLIENT_ID, startedAt: now(), expiresIn: HOUR });
    const oldTx = await consentStore.getAuthorizationTransaction("r7-tx-e-old");
    const otherAccount = "acct-other-r7e";
    const other = await consentStore.record({ accountId: otherAccount, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: now() - 1, consentRef: "ref-r7e-b" });
    assert.equal(other.written, true, "다른 계정의 동의 기록은 저장된다");
    const mine = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    const pinned = await consentStore.pinAuthorizationBinding({
      transactionId: "r7-tx-e-old", accountId: ACCOUNT, clientId: CLIENT_ID, consentRef: mine.consentRef,
      consentedAt: mine.consentedAt, version: mine.consentVersion, epochAtStart: oldTx.epochAtStart, at: now(),
    });
    // RPL-447 B-PQ: 판정은 사용자별이다. 다른 사용자의 변경은 옛 요청을 막지 않는다(이전의 가용성 비용을 없앴다).
    // 옛 요청은 여전히 자기 계정의 동의로만 고정된다(인증 경계는 그대로다).
    assert.equal(pinned.pinned, true, "다른 계정의 동의 변경은 옛 요청을 막지 않는다(사용자별 판정)");
    const after = await consentStore.getAuthorizationTransaction("r7-tx-e-old");
    assert.equal(after.bound?.consentRef, mine.consentRef, "옛 요청은 자기 계정의 동의로 고정된다");
    // 새 요청은 같은 클라이언트에서 다시 고정된다(재연결 비용은 옛 요청에만 든다).
    await consentStore.markAuthorizationStart({ transactionId: "r7-tx-e-new", clientId: CLIENT_ID, startedAt: now(), expiresIn: HOUR });
    const newTx = await consentStore.getAuthorizationTransaction("r7-tx-e-new");
    const r = await consentStore.pinAuthorizationBinding({
      transactionId: "r7-tx-e-new", accountId: ACCOUNT, clientId: CLIENT_ID, consentRef: mine.consentRef,
      consentedAt: mine.consentedAt, version: mine.consentVersion, epochAtStart: newTx.epochAtStart, at: now(),
    });
    assert.equal(r.pinned, true, "대조: 변경 뒤 시작한 새 요청은 고정된다");
    // 대조: 같은 계정의 시작 뒤 변경은 여전히 막는다.
    await tick();
    await consentStore.markAuthorizationStart({ transactionId: "r7-tx-e-same", clientId: CLIENT_ID, startedAt: now(), expiresIn: HOUR });
    const sameTx = await consentStore.getAuthorizationTransaction("r7-tx-e-same");
    await tick();
    await recordIdentityConsent(consentStore, { consentRef: "ref-r7e-same-later", consentedAt: now() + 1, beforeStart: false });
    const mineLater = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    const sameBlocked = await consentStore.pinAuthorizationBinding({
      transactionId: "r7-tx-e-same", accountId: ACCOUNT, clientId: CLIENT_ID, consentRef: mineLater.consentRef,
      consentedAt: mineLater.consentedAt, version: mineLater.consentVersion, epochAtStart: sameTx.epochAtStart, at: now(),
    });
    assert.equal(sameBlocked.pinned, false, "대조: 같은 계정의 시작 뒤 동의 변경은 막는다(사용자별 판정의 반대쪽)");
  });
});

describe("R7 MAJOR-02 · 실제 Grant 저장 경계에서 인가 만료·동의 버전·활성 조건을 확인한다 (실제 provider)", () => {
  test("(b) 발급 예약 뒤 인가 트랜잭션이 논리 만료되면 Grant를 쓰지 않는다", async () => {
    const t0 = now();
    let t = t0;
    const { ddb, handler, consentStore } = await setup({ clock: () => t });
    await recordIdentityConsent(consentStore, { consentRef: "ref-r7b", consentedAt: t0 - 60 });
    const c = client(handler);
    const uid = await reachConsent(c, "s-r7b");
    // 예약(claim)의 쓰기 직후, Grant 저장 직전에 시계를 인가 만료(3600초) 뒤로 민다.
    // 발급 경계는 백링크가 읽는 시각으로 판정하므로, 시계는 예약 쓰기가 끝난 뒤(백링크 시각 판독 전)에 움직여야 한다.
    // 훅은 쓰기 명령 실행 직전에 불리므로, 예약 쓰기 자체의 시각 판독은 옛 시각으로 남는다.
    let moved = false;
    ddb.client.hook = async (name, input) => {
      if (moved || !isClaimWrite(name, input)) return;
      moved = true;
      t = t0 + 2 * HOUR;
    };
    const { code } = await finishConsent(c, uid);
    ddb.client.hook = null;
    assert.equal(moved, true, "Grant 백링크 직전에 시계가 움직였다");
    assert.equal(code, null, "만료된 인가로는 code를 받지 못한다");
    assert.equal(await grantsOf(consentStore), 0, "만료 뒤 Grant가 동의 기록에 연결되지 않는다");
  });

  test("(c) 예약 뒤 Grant 저장 직전 동의가 바뀌면 옛 동의로 Grant가 발급되지 않는다", async () => {
    const { ddb, handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentRef: "ref-r7c-old", consentedAt: now() - 60 });
    const c = client(handler);
    const uid = await reachConsent(c, "s-r7c");
    let raced = false;
    ddb.client.hook = async (name, input) => {
      if (raced || !isGrantLinkWrite(name, input)) return;
      raced = true;
      // 기존 행의 consentedAt(로그인 핸드오프 now-1)보다 엄격히 새 값이어야 쓰기가 된다(#ca < :new).
      const w = await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: now() + 2, consentRef: "ref-r7c-new" });
      assert.equal(w.written, true, `옛 동의를 새 동의로 바꾸는 쓰기가 실제로 적용돼야 한다(reason=${w.reason ?? "-"})`);
    };
    const { code } = await finishConsent(c, uid);
    ddb.client.hook = null;
    assert.equal(raced, true, "Grant 저장 직전에 동의 변경이 실제로 끼어들었다");
    assert.equal(code, null, "옛 동의 기반 예약은 Grant를 만들지 못한다");
    assert.equal(await grantsOf(consentStore), 0, "옛 동의에는 Grant가 연결되지 않는다");
  });

  test("(d) 정상 재동의 직후 새 인가는 code를 받는다(회귀 가드)", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentRef: "ref-r7d-old", consentedAt: now() - 60 });
    const first = client(handler);
    const uid1 = await reachConsent(first, "s-r7d-1");
    assert.ok((await finishConsent(first, uid1)).code, "대조: 첫 인가는 code를 받는다");
    await recordIdentityConsent(consentStore, { consentRef: "ref-r7d-new", consentedAt: now() + 2 }); // 첫 인가의 핸드오프(now+1)보다 엄격히 새 값(계약 f1)
    const second = client(handler);
    const uid2 = await reachConsent(second, "s-r7d-2", RESOURCE, "test-only-r7d-nonce-0123456789abcdef");
    const { code } = await finishConsent(second, uid2);
    assert.ok(code, "정상 재동의 뒤 새 인가는 code를 받는다");
    assert.equal(await grantsOf(consentStore), 2, "Grant가 두 번 발급돼 동의에 연결된다");
  });
});

describe("R7 · 고정된 인가 뒤 연결 해제가 확정되면 Grant 저장은 거부된다 (실제 provider)", () => {
  test("(f) 고정된 인가 → 연결 해제 → Grant 저장 직전 해제 확정: code도 Grant도 없다", async () => {
    const { ddb, handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore, { consentRef: "ref-r7f", consentedAt: now() - 60 });
    const c = client(handler);
    const uid = await reachConsent(c, "s-r7f");
    let disconnected = null;
    ddb.client.hook = async (name, input) => {
      if (disconnected !== null || !isGrantLinkWrite(name, input)) return;
      // 인가는 이미 고정·예약됐다. 저장 직전에 같은 클라이언트의 연결 해제를 확정한다(동의 세대 전환).
      disconnected = await consentStore.disconnect({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectedAt: now(), disconnectId: "dc-r7f-0001" });
    };
    const { code } = await finishConsent(c, uid);
    ddb.client.hook = null;
    assert.ok(disconnected !== null, "Grant 저장 직전에 연결 해제가 실제로 확정됐다");
    assert.equal(disconnected.markerOk, true, "연결 해제의 마커 단계가 성공했다");
    assert.equal(code, null, "해제 확정 뒤 기존 인가는 새 token을 받는 code를 받지 못한다");
    assert.equal(await grantsOf(consentStore), 0, "해제 뒤 Grant가 동의 기록에 연결되지 않는다");
  });
});

// O472-R12 · 기존 Grant가 있어도 동의 판정을 건너뛰지 않는다(계약 §10.2: 유효 동의가 없으면 재동의).
// 수정 전에는 oidc가 Grant 재사용으로 동의 단계를 건너뛰어 /authorize가 code를 바로 줬다(RED). 수정 후 동의 단계로 보낸다(GREEN).
describe("O472-R12 · 기존 Grant가 있어도 유효 동의가 없으면 동의 단계로 보낸다 (실제 provider)", () => {
  // /authorize 결과: 동의 단계(uid) 또는 code(또는 기타).
  async function reauthorize(c, state = "s-r12", resource = RESOURCE) {
    const r = await restartLogin(c, { query: authQuery(state, resource) });
    if (r.status === 303 && r.location.startsWith(`${BASE}/`)) return { step: "consent", uid: uidOf(r.location) };
    return { step: "other", code: codeOf(r.location), location: r.location };
  }

  // 첫 로그인 동의로 code를 받아 Grant와 AS 세션을 만든다.
  async function established(extraEnv = {}) {
    const env = await setup({ extraEnv });
    await recordIdentityConsent(env.consentStore);
    const c = client(env.handler);
    const uid = await reachConsent(c);
    const first = await finishConsent(c, uid);
    assert.ok(first.code, "첫 동의로 code를 받는다(Grant 생성)");
    return { ...env, c };
  }

  test("R12-1 · 동의 기록을 지우면 기존 Grant가 있어도 재로그인에서 동의 확인이 없으면 code가 없고 기록도 생기지 않는다", async () => {
    const { ddb, c } = await established();
    await ddb.client.send(new commands.DeleteCommand({ TableName: CONSENT, Key: { pk: consentKey(ACCOUNT, CLIENT_ID) } }));
    const r = await restartWithoutConsent(c, { query: authQuery("s-r12-1") });
    assert.notEqual(r.login.status, 303, "동의 확인 없는 로그인은 재개로 가지 않는다");
    assert.equal(codeOf(r.login.location), null, "code를 주면 안 된다");
    assert.equal(ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) }), undefined, "동의 기록을 만들지 않는다");
  });

  test("R12-2 · 동의가 8시간을 넘어도 재로그인 동의 확인이 없으면 기존 Grant로 code가 없다(V0.1 재동의 생략 미적용, DEC-168)", async () => {
    const { ddb, c } = await established();
    const key = { pk: consentKey(ACCOUNT, CLIENT_ID) };
    const old = now() - 8 * HOUR - 120;
    ddb.rawPut(CONSENT, { ...ddb.rawGet(CONSENT, key), consentedAt: old });
    const r = await restartWithoutConsent(c, { query: authQuery("s-r12-2") });
    assert.equal(codeOf(r.login.location), null, "code를 주면 안 된다");
    assert.equal(ddb.rawGet(CONSENT, key).consentedAt, old, "옛 동의 행을 고치지 않는다");
  });

  test("R12-3 · 동의 기록의 resource가 요청과 달라도 재로그인 동의 확인이 없으면 기존 Grant로 code가 없다", async () => {
    const { ddb, c } = await established();
    const key = { pk: consentKey(ACCOUNT, CLIENT_ID) };
    ddb.rawPut(CONSENT, { ...ddb.rawGet(CONSENT, key), resource: OTHER_RESOURCE });
    const r = await restartWithoutConsent(c, { query: authQuery("s-r12-3") });
    assert.equal(codeOf(r.login.location), null, "범위 밖 동의로 code를 주면 안 된다");
    assert.equal(ddb.rawGet(CONSENT, key).resource, OTHER_RESOURCE, "기록을 고치지 않는다");
  });

  test("R12-4 · 해제 뒤 재로그인 동의 확인 전에는 code가 없고, 재연결 명시 동의 뒤에는 한 번의 판정으로 code를 받는다", async () => {
    const { ddb, consentStore, c } = await established();
    // 해제 마커는 저장 시 +10초(O-2)가 붙는다. 옛 동의를 60초 전으로 둔다.
    const oldRow = ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) });
    ddb.rawPut(CONSENT, { ...oldRow, consentedAt: now() - 60 });
    const marker = now() - 20;
    await consentStore.disconnect({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectId: "dx-r12", disconnectedAt: marker });
    const r0 = await restartWithoutConsent(c, { query: authQuery("s-r12-4") });
    assert.equal(codeOf(r0.login.location), null, "해제 뒤 동의 확인 없는 재로그인으로 code를 주면 안 된다");
    // 옛 Grant 가족을 폐기한 뒤(해제 흐름의 폐기 단계) 재연결 명시 동의를 받는다.
    const oldGrantId = [...(await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })).grantIds][0];
    ddb.rawPut(TABLE, { ...ddb.rawGet(TABLE, { pk: pkFor("Grant", oldGrantId) }), revoked: now() });
    const again = await reauthorize(c, "s-r12-4b");
    const code = again.step === "other" ? again.code : (await finishConsent(c, again.uid)).code;
    assert.ok(code, "재연결 명시 동의 뒤 한 번의 판정으로 code를 받는다(동의 화면 반복 없음)");
  });

  test("R12-5 · 재로그인 뒤 동의 화면에서 명시 확정하면 새 세대로 code를 준다(옛 Grant 재사용 아님, 동의 화면 1회)", async () => {
    const { c } = await established();
    const again = await reauthorize(c, "s-r12-5");
    assert.equal(again.step, "consent", "재로그인 뒤 동의 화면으로 간다(옛 Grant로 건너뛰지 않는다)");
    const done = await finishConsent(c, again.uid);
    assert.ok(done.code, "명시 확정 뒤 새 세대로 code를 준다");
  });

  // O472-R13-M01 · 재사용 판정과 코드 쓰기 사이에 동의가 바뀌면 코드를 내지 않는다(같은 쓰기 조건, 계약 §10.2 G1).
  const isCodeWrite = (input) => (input?.Item && typeof input.Item.pk === "string" && input.Item.pk.startsWith("AuthorizationCode#"))
    || (Array.isArray(input?.TransactItems) && input.TransactItems.some((i) => String(i?.Put?.Item?.pk ?? "").startsWith("AuthorizationCode#")));

  test("판정은 통과하고 코드 쓰기 직전에 동의가 새 세대로 바뀌면 code가 나오지 않는다", async () => {
    const { ddb, consentStore, c } = await established();
    let raced = false;
    ddb.client.hook = async (name, input) => {
      if (raced || !isCodeWrite(input)) return;
      raced = true;
      await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: now() + 2, consentRef: "ref-r13-race" });
    };
    const again = await reauthorize(c, "s-r13-race");
    assert.equal(again.step, "consent", "재로그인 뒤 동의 화면에 도달한다");
    const r = await finishConsent(c, again.uid); // 명시 확정 → 코드 쓰기(훅이 여기서 끼어든다)
    ddb.client.hook = null;
    assert.equal(raced, true, "코드 쓰기 직전에 변경이 실제로 끼어들었다");
    assert.equal(r.code, null, "판정 뒤 바뀐 상태로는 코드를 내지 않는다");
  });

  test("판정 뒤 코드 쓰기 직전에 해제 마커가 생기면 code가 나오지 않는다", async () => {
    const { ddb, consentStore, c } = await established();
    let raced = false;
    ddb.client.hook = async (name, input) => {
      if (raced || !isCodeWrite(input)) return;
      raced = true;
      await consentStore.disconnect({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectId: "dx-r13-race", disconnectedAt: now() });
    };
    const again = await reauthorize(c, "s-r13-disc");
    assert.equal(again.step, "consent", "재로그인 뒤 동의 화면에 도달한다");
    const r = await finishConsent(c, again.uid); // 명시 확정 → 코드 쓰기(훅이 여기서 끼어든다)
    ddb.client.hook = null;
    assert.equal(raced, true, "코드 쓰기 직전에 변경이 실제로 끼어들었다");
    assert.equal(r.code, null, "판정 뒤 바뀐 상태로는 코드를 내지 않는다");
  });

  // O472-R15-M01 · 버전과 에폭을 각각 따로 바꾸는 경쟁. 둘 중 하나만 바뀌어도 코드를 내지 않는다(계약 §10.2.c-4).
  // 동의 세대 전환은 버전과 에폭을 함께 바꾼다. 여기서는 하나만 바꿔 발급 조건이 각각을 독립으로 보는지 확인한다.
  test("R15-V 버전만 바뀐다(에폭·consentedAt·해제 마커는 그대로): 판정 뒤 코드 쓰기 직전에 버전이 바뀌면 code가 나오지 않는다", async () => {
    const { ddb, consentStore, c } = await established();
    let raced = false;
    ddb.client.hook = async (name, input) => {
      if (raced || !isCodeWrite(input)) return;
      raced = true;
      const row = ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) });
      ddb.rawPut(CONSENT, { ...row, consentVersion: "ver-r15-version-only-0000000000" }); // consentedAt·해제 마커는 그대로
    };
    const again = await reauthorize(c, "s-r15-ver");
    assert.equal(again.step, "consent", "재로그인 뒤 동의 화면에 도달한다");
    const r = await finishConsent(c, again.uid); // 명시 확정 → 코드 쓰기(훅이 여기서 끼어든다)
    ddb.client.hook = null;
    assert.equal(raced, true, "코드 쓰기 직전에 변경이 실제로 끼어들었다");
    assert.equal(r.code, null, "판정 뒤 바뀐 상태로는 코드를 내지 않는다");
  });

  test("R15-E 에폭만 바뀐다(버전·consentedAt·해제 마커는 그대로): 판정 뒤 코드 쓰기 직전에 에폭이 바뀌면 code가 나오지 않는다", async () => {
    const { ddb, consentStore, c } = await established();
    let raced = false;
    ddb.client.hook = async (name, input) => {
      if (raced || !isCodeWrite(input)) return;
      raced = true;
      const ep = ddb.rawGet(CONSENT, { pk: clientEpochKey(CLIENT_ID) });
      ddb.rawPut(CONSENT, { ...ep, pk: clientEpochKey(CLIENT_ID), epoch: (typeof ep?.epoch === "number" ? ep.epoch : 0) + 1 });
    };
    const again = await reauthorize(c, "s-r15-epoch");
    assert.equal(again.step, "consent", "재로그인 뒤 동의 화면에 도달한다");
    const r = await finishConsent(c, again.uid); // 명시 확정 → 코드 쓰기(훅이 여기서 끼어든다)
    ddb.client.hook = null;
    assert.equal(raced, true, "코드 쓰기 직전에 변경이 실제로 끼어들었다");
    assert.equal(r.code, null, "판정 뒤 바뀐 상태로는 코드를 내지 않는다");
  });
});

// 통합 · 정상 재연결: 해제 뒤 재연결 동의가 확정되면 동의 화면은 한 번만 나오고 같은 흐름이 code로 끝난다(무한 반복 없음).
describe("통합 · 정상 재연결은 동의 화면이 무한 반복되지 않는다 (실제 provider)", () => {
  test("해제 → 재연결 동의 확정: 재동의 화면은 1번 이하, 동의 확인 없는 재로그인은 거부, 명시 재연결 뒤 새 흐름이 code로 끝난다", async () => {
    const { handler, consentStore, ddb } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid0 = await reachConsent(c, "s-int-1");
    assert.ok((await finishConsent(c, uid0)).code, "대조: 첫 연결은 code를 받는다");
    // 해제 전에 열어 둔 옛 동의 단계(옛 인가 트랜잭션).
    const oldUid = await reachConsent(c, "s-int-2");

    // 해제 마커는 현재 시각이다(저장 시 요청 시각 + 10초). 그 뒤 재연결 동의 확정만 유효하다.
    const marker = now();
    await consentStore.disconnect({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectId: "dx-int-reconnect", disconnectedAt: marker });
    // S6 전제: 재연결 확정 전에 옛 Grant 가족을 폐기한다(운영 폐기 UpdateItem 형태, revokeUpdateInput).
    await sleepSec();
    const oldGrantId2 = [...(await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })).grantIds][0];
    await ddb.client.send(new commands.UpdateCommand(revokeUpdateInput(TABLE, oldGrantId2)));
    const disconnectedAt = ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) }).disconnectedAt;

    // 해제 뒤 옛 동의 단계의 첫 판정은 재동의 화면이다(화면 1회째). 재동의 303은 그 인가 트랜잭션을 닫는다(D1).
    const screens = [];
    const first = await c.call("GET", `${BASE}/${oldUid}`);
    if (first.location === RECONSENT) screens.push(first.location);
    assert.equal(screens.length, 1, `해제 뒤 첫 판정은 재동의 화면으로 보낸다(status=${first.status} location=${first.location})`);

    // 동의 확인 없는 재로그인은 재개로 가지 않는다(A안: 새 /authorize는 명시 동의를 요구한다).
    const refused = await restartWithoutConsent(c, { query: authQuery("s-int-3") });
    assert.notEqual(refused.login.status, 303, "동의 확인 없는 재로그인은 재개로 보내지 않는다");
    assert.equal(codeOf(refused.login.location), null, "동의 확인 없이는 code가 없다");

    // Identity가 재연결 동의를 확정한다. 로그인 콜백의 명시 동의 핸드오프(consentedAt > 해제 마커)로 새 /authorize를 재개한다.
    const resumed = await restartLogin(c, { query: authQuery("s-int-4", RESOURCE) }, { consentedAt: disconnectedAt + 1 });
    if (resumed.location === RECONSENT) screens.push(resumed.location);

    // 옛 인가 트랜잭션은 닫혔다. 재동의 화면으로 다시 보내지 않고 code도 없다.
    const old = await c.call("GET", `${BASE}/${oldUid}`);
    assert.notEqual(old.location, RECONSENT, "확정 뒤 옛 요청은 재동의 화면으로 또 보내지 않는다");
    assert.equal(codeOf(await finalLocation(c, old)), null, "옛 요청은 code를 받지 않는다");

    // 새 흐름은 동의 화면에서 명시 확정하면 code를 받는다.
    const done = resumed.location === RECONSENT ? { code: null } : await finishConsent(c, uidOf(resumed.location));
    assert.ok(done.code, "재연결 동의 뒤 새 흐름은 code를 받는다");
    assert.ok(screens.length <= 1, `재동의 화면은 최대 1번이다(무한 반복 없음, 관측=${screens.length})`);
  });
});

// M-01·m-01·m-02: 옛 세대 Grant 재사용 판정. 실제 조립 경로(assembleOAuthLambda)로 시험한다(복제한 가드를 쓰지 않는다).
describe("G3 M-01 · 동의 세대 증명: 옛 Grant는 저장된 세대(consentedAt·consentVersion)가 현재와 같을 때만 재사용한다", () => {
  const grantIdsOf = (ddb) => ddb.dump().filter((r) => r.table === TABLE && typeof r.item.pk === "string" && r.item.pk.startsWith("Grant#")).map((r) => r);

  test("같은 초 세대 전환: consentedAt은 같고 consentVersion만 다르면 옛 Grant를 재사용하지 않고 동의 화면으로 보낸다(M-01 반례)", async () => {
    const { ddb, handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const uid = await reachConsent(c, "s-m01-1");
    assert.ok((await finishConsent(c, uid)).code, "첫 동의로 code를 받는다");
    // 같은 초 안의 세대 전환: consentedAt은 그대로 두고 consentVersion만 바꾼다.
    const oldGrantId = grantIdsOf(ddb)[0].item.payload?.grantId ?? grantIdsOf(ddb)[0].item.payload?.jti;
    const codesFor = (id) => ddb.dump().filter((r) => r.table === TABLE && typeof r.item.pk === "string" && r.item.pk.startsWith("AuthorizationCode#") && r.item.payload?.grantId === id).length;
    const before = codesFor(oldGrantId);
    const rec = ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) });
    ddb.rawPut(CONSENT, { ...rec, consentVersion: "v-same-second-2" });
    const fresh = await restartLogin(c, { query: authQuery("s-m01-2") });
    assert.ok(fresh.location.startsWith(`${BASE}/`), "세대가 증명되지 않은 옛 Grant는 재사용하지 않고 동의 단계로 보낸다");
    const { code } = await finishConsent(c, uidOf(fresh.location));
    assert.ok(code, "새 세대 동의로 새 Grant의 code를 받는다");
    assert.equal(codesFor(oldGrantId), before, "옛 세대 Grant로는 새 code가 발급되지 않는다(발급 경계)");
  });

  test("세대 정보가 없는 기존 Grant는 재사용하지 않는다(세대 증명 부재, m-01)", async () => {
    const { ddb, handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const uid = await reachConsent(c, "s-m01-3");
    assert.ok((await finishConsent(c, uid)).code, "첫 동의로 code를 받는다");
    for (const r of grantIdsOf(ddb)) {
      const { consentVersion, ...rest } = r.item; // 세대 식별자가 없는 옛 형식 Grant로 만든다
      ddb.rawPut(TABLE, rest);
    }
    const fresh = await restartLogin(c, { query: authQuery("s-m01-4") });
    assert.ok(fresh.location.startsWith(`${BASE}/`), "세대 증명이 없으면 재사용하지 않고 동의 단계로 보낸다");
  });

  test("같은 세대(consentedAt·consentVersion 일치)라도 새 /authorize는 동의 화면을 거치고, 명시 확정 뒤 새 세대 code를 준다(V0.1 재사용 생략 없음)", async () => {
    const { handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const uid = await reachConsent(c, "s-m01-5");
    assert.ok((await finishConsent(c, uid)).code, "첫 동의로 code를 받는다");
    const fresh = await restartLogin(c, { query: authQuery("s-m01-6") });
    assert.ok(fresh.location.startsWith(`${BASE}/`), "같은 세대여도 새 /authorize는 동의 단계로 보낸다(옛 Grant로 건너뛰지 않는다)");
    assert.ok((await finishConsent(c, uidOf(fresh.location))).code, "명시 확정 뒤 새 세대 code를 받는다");
  });

  test("폐기된 Grant는 재사용되지 않는다(RC-5): 폐기된 grantId로 발급된 code가 생기지 않는다", async () => {
    const { ddb, handler, consentStore } = await setup();
    await recordIdentityConsent(consentStore);
    const c = client(handler);
    const uid = await reachConsent(c, "s-m01-7");
    assert.ok((await finishConsent(c, uid)).code, "첫 동의로 code를 받는다");
    const revokedId = grantIdsOf(ddb).map((r) => r.item.payload?.grantId ?? r.item.payload?.jti)[0];
    for (const r of grantIdsOf(ddb)) ddb.rawPut(TABLE, { ...r.item, revoked: true });
    const codesFor = (id) => ddb.dump().filter((r) => r.table === TABLE && typeof r.item.pk === "string" && r.item.pk.startsWith("AuthorizationCode#") && r.item.payload?.grantId === id).length;
    const before = codesFor(revokedId);
    const fresh = await restartLogin(c, { query: authQuery("s-m01-8") });
    if (!codeOf(fresh.location) && fresh.location.startsWith(`${BASE}/`)) await finishConsent(c, uidOf(fresh.location));
    assert.equal(codesFor(revokedId), before, "폐기된 Grant로는 새 code가 발급되지 않는다(RC-5)");
  });
});

describe("RPL-631 · Grant 저장이 계정 조건으로 거부되면 장애가 아니라 거부로 끝난다", () => {
  /** 동의 단계에서 Grant 쓰기 직전에 change를 한 번 적용하고 응답을 돌려준다. */
  async function changedAtGrantWrite(change, options) {
    const { ddb, handler } = await setup(options);
    const c = client(handler);
    const uid = await reachConsent(c, "s-631");
    let changed = 0;
    ddb.client.hook = async (name, input) => {
      if (changed > 0 || !input.TransactItems?.some((i) => String(i.Put?.Item?.pk).startsWith("Grant#"))) return;
      changed += 1;
      change(ddb);
    };
    const step = await c.call("GET", `${BASE}/${uid}`);
    ddb.client.hook = null;
    assert.equal(changed, 1, "전제: Grant 쓰기에 도달했다");
    const count = (prefix) => ddb.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith(prefix)).length;
    assert.equal(count("Grant#"), 0, "Grant가 없다");
    assert.equal(count("AuthorizationCode#"), 0, "code가 없다");
    return { c, uid, step };
  }
  const ACTIVE = { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" };
  const CASES = {
    "차단 시각이 올라감": { ...ACTIVE, mcpRevokedAfter: now() + HOUR },
    "정지": { ...ACTIVE, accountStatus: "SUSPENDED" },
  };
  for (const [name, row] of Object.entries(CASES)) {
    for (const reconsent of [false, true]) {
      test(`${name}(재동의 주소 ${reconsent ? "있음" : "없음"}): access_denied와 원래 state로 클라이언트에 돌아간다`, async () => {
        const { c, step } = await changedAtGrantWrite((ddb) => ddb.rawPut(STATUS, row), reconsent ? { extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } } : {});
        assert.equal(step.status, 303);
        const end = new URL(await endOfFlow(c, step.location));
        assert.ok(end.href.startsWith(CLAUDE_CALLBACK_URI));
        assert.equal(end.searchParams.get("error"), "access_denied");
        assert.equal(end.searchParams.get("state"), "s-631");
        assert.equal(end.searchParams.get("code"), null);
      });
    }
  }

  test("동의 기록 조건의 실패는 지금처럼 503이다", async () => {
    const { step } = await changedAtGrantWrite((ddb) => {
      const row = ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) });
      ddb.rawPut(CONSENT, { ...row, consentVersion: "v-other" });
    });
    assert.equal(step.status, 503);
    assert.equal(step.body.error, "ConsentUnavailable");
  });
});

describe("RPL-557 · 동의 변경 여유(10초) 안의 재시도도 끝이 있다", () => {
  /** 시간을 흘려보내지 않고 새 인가와 로그인 콜백까지 간다. */
  async function retryNow(c, ddb, state) {
    const started = await c.call("GET", "/authorize", { query: authQuery(state) });
    const uid = uidOf(started.location);
    const n = crypto.randomBytes(32).toString("base64url");
    simulateLoginStart(ddb, c, uid, n);
    return c.call("GET", LOGIN_CB, { query: `?bridge=${n}&uid=${uid}` });
  }

  test("연결 직후 다시 연결하면 재시작 안내로 끝나고, 거부가 기다릴 시간을 늘리지 않으며, 11초 뒤에는 연결된다", async () => {
    const { ddb, handler } = await setup();
    const c = client(handler);
    assert.ok((await finishConsent(c, await reachConsent(c, "s-o2-1"))).code, "처음 연결은 code를 받는다");
    const key = { pk: consentKey(ACCOUNT, CLIENT_ID) };
    const before = ddb.rawGet(CONSENT, key);
    for (let i = 0; i < 3; i += 1) {
      const r = await retryNow(c, ddb, `s-o2-again-${i}`);
      assert.equal(r.status, 403);
      assert.equal(r.body.error, "login_denied");
      assert.match(r.body.error_description, /새 \/authorize/);
      assert.equal(r.location, "", "다른 화면으로 보내지 않는다");
    }
    assert.deepEqual(ddb.rawGet(CONSENT, key), before, "거부는 동의 기록과 표식을 바꾸지 않는다");
    assert.ok((await finishConsent(c, await reachConsent(c, "s-o2-2"))).code, "11초 뒤 한 번에 연결된다");
  });

  test("동의 단계에서 여유 안의 변경이 보이면 재동의 안내는 한 번이고, 다시 열면 access_denied로 끝난다", async () => {
    const { handler, consentStore } = await setup({ extraEnv: { [OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl]: RECONSENT } });
    const c = client(handler);
    const uid = await reachConsent(c, "s-o2-3");
    MS_SHIFT = -5_000; // 다른 흐름이 이 인가의 시작 5초 전으로 기록했다
    try {
      assert.equal((await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: now() + 2, consentRef: "ref-o2-other" })).written, true);
    } finally { MS_SHIFT = 0; }
    const first = await c.call("GET", `${BASE}/${uid}`);
    assert.equal(first.location, RECONSENT);
    const second = await c.call("GET", `${BASE}/${uid}`);
    assert.notEqual(second.location, RECONSENT);
    const end = new URL(await endOfFlow(c, second.location));
    assert.equal(end.searchParams.get("error"), "access_denied");
    assert.equal(end.searchParams.get("code"), null);
  });
});
