// RPL-605: ChatGPT 전용 공개 클라이언트(devai-chatgpt) 테스트. AWS를 호출하지 않는다(가짜 DynamoDB, 루프백 HTTP만 쓴다).
// 검증: 클라이언트별 콜백 교차 사용 차단, ChatGPT 해피 패스(resource + PKCE), resource 누락·불일치 차단, RFC 9207 iss, 등록·해제 허용 목록.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import Provider from "oidc-provider";
import { assembleOAuthLambda, OAUTH_ENV_NAMES, readOAuthEnv } from "../oauth/assemble.mjs";
import { createDynamoAdapterFactory, createDynamoReadStore } from "../oauth/dynamo-adapter.mjs";
import { createAccessVerifier } from "../oauth/verify-access.mjs";
import { CHATGPT_CALLBACK_URI, CLAUDE_CALLBACK_URI, createProviderConfig } from "../oauth/provider-config.mjs";
import { loadProviderKeys } from "../oauth/keys.mjs";
import { createDisconnectStart } from "../oauth/disconnect-flow.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLAUDE = "devai-claude";
const CHATGPT = "devai-chatgpt";
const TABLE = "rpl605-token-table";
const STATUS = "rpl605-status-table";
const CONSENT = "rpl605-consent-table";
const ACCOUNT = "acct-rpl605-1";
const now = () => Math.floor(Date.now() / 1000);
const HTTPS_HEADER = { "x-forwarded-proto": "https" };
const b64u = (buf) => Buffer.from(buf).toString("base64url");

function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: b64u(crypto.createHash("sha256").update(verifier).digest()) };
}

const publicClient = { grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: "mcp:read" };

async function startProvider() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "rpl605-kid", alg: "ES256", use: "sig" };
  const keys = await loadProviderKeys({
    getParameter: async (name) => (name === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
  });
  const ddb = createFakeDynamo({ schemas: { [TABLE]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]) } });
  const state = { on: false };
  const consent = { hasExplicitConsent: async () => state.on, hasReusableConsent: async () => state.on };
  const adapterFor = createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now });
  const readStore = createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS });
  const clients = [
    { ...publicClient, client_id: CLAUDE, redirect_uris: [CLAUDE_CALLBACK_URI] },
    { ...publicClient, client_id: CHATGPT, redirect_uris: [CHATGPT_CALLBACK_URI] },
  ];
  const provider = new Provider("http://localhost", createProviderConfig({
    clients, resourceId: RESOURCE, keys, adapter: adapterFor, consent, accountStore: readStore,
  }));
  const server = http.createServer(provider.callback());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  provider.issuer = base;
  provider.app.proxy = true; // 루프백 HTTP에서 secure 쿠키를 쓰기 위해 X-Forwarded-Proto를 신뢰한다(테스트 전송 계층만)
  ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
  return { provider, server, base, ddb, state, readStore };
}

async function authorize(env, { clientId, redirectUri, resource = RESOURCE, scope = "mcp:read" }) {
  const { challenge } = pkce();
  const params = { client_id: clientId, response_type: "code", redirect_uri: redirectUri, scope, code_challenge: challenge, code_challenge_method: "S256", state: "s1" };
  if (resource !== undefined) params.resource = resource;
  const res = await fetch(`${env.base}/authorize?${new URLSearchParams(params)}`, { redirect: "manual", headers: HTTPS_HEADER });
  return { status: res.status, loc: res.headers.get("location") ?? "" };
}

async function tokenPost(base, form) {
  const res = await fetch(`${base}/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...HTTPS_HEADER }, body: new URLSearchParams(form),
  });
  let body = null;
  try { body = await res.json(); } catch { /* 본문 없음 */ }
  return { status: res.status, body };
}

// ChatGPT 클라이언트로 발급 코드를 만든다(provider 모델, 동의 기록은 stub).
async function mintChatgptCode(env, { resource = RESOURCE } = {}) {
  const grant = new env.provider.Grant({ clientId: CHATGPT, accountId: ACCOUNT });
  grant.addResourceScope(RESOURCE, "mcp:read");
  const grantId = await grant.save();
  const { verifier, challenge } = pkce();
  const code = new env.provider.AuthorizationCode({
    accountId: ACCOUNT, clientId: CHATGPT, grantId, redirectUri: CHATGPT_CALLBACK_URI, scope: "mcp:read",
    codeChallenge: challenge, codeChallengeMethod: "S256", resource: RESOURCE, sessionUid: `sess-${crypto.randomUUID()}`,
  });
  return { code: await code.save(), verifier, resource };
}

describe("RPL-605 교차 사용 차단: 클라이언트는 자기 콜백만 쓴다", () => {
  let env;
  before(async () => { env = await startProvider(); });
  after(() => { env?.server.closeAllConnections(); env?.server.close(); });

  test("devai-claude 클라이언트에 ChatGPT 콜백을 요청하면 거부된다(리다이렉트하지 않는다)", async () => {
    const r = await authorize(env, { clientId: CLAUDE, redirectUri: CHATGPT_CALLBACK_URI });
    assert.equal(r.status, 400);
    assert.equal(r.loc.startsWith(CHATGPT_CALLBACK_URI), false, r.loc);
  });

  test("devai-chatgpt 클라이언트에 Claude 콜백을 요청하면 거부된다(리다이렉트하지 않는다)", async () => {
    const r = await authorize(env, { clientId: CHATGPT, redirectUri: CLAUDE_CALLBACK_URI });
    assert.equal(r.status, 400);
    assert.equal(r.loc.startsWith(CLAUDE_CALLBACK_URI), false, r.loc);
  });

  test("등록된 redirect_uris가 클라이언트마다 자기 콜백 하나뿐이다", async () => {
    assert.deepEqual((await env.provider.Client.find(CLAUDE)).redirectUris, [CLAUDE_CALLBACK_URI]);
    assert.deepEqual((await env.provider.Client.find(CHATGPT)).redirectUris, [CHATGPT_CALLBACK_URI]);
  });
});

describe("RPL-605 ChatGPT 해피 패스: resource + PKCE", () => {
  let env;
  before(async () => { env = await startProvider(); });
  after(() => { env?.server.closeAllConnections(); env?.server.close(); });

  test("devai-chatgpt의 /authorize는 resource·PKCE가 맞으면 오류 없이 로그인 단계로 간다", async () => {
    const r = await authorize(env, { clientId: CHATGPT, redirectUri: CHATGPT_CALLBACK_URI });
    assert.equal(r.loc.includes("error="), false, r.loc);
    assert.match(r.loc, /\/interaction\//);
  });

  test("devai-chatgpt 발급 코드를 resource + code_verifier로 교환하면 Opaque access 토큰이 나온다", async () => {
    const c = await mintChatgptCode(env);
    const r = await tokenPost(env.base, {
      grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: CHATGPT_CALLBACK_URI, client_id: CHATGPT, resource: c.resource,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.access_token && !r.body.access_token.includes("."), "access 토큰은 JWT 형식이 아니어야 한다");
    assert.equal(r.body.id_token, undefined);
  });

  test("code_verifier가 틀리면 교환이 거부된다(PKCE)", async () => {
    const c = await mintChatgptCode(env);
    const r = await tokenPost(env.base, {
      grant_type: "authorization_code", code: c.code, code_verifier: pkce().verifier, redirect_uri: CHATGPT_CALLBACK_URI, client_id: CHATGPT, resource: c.resource,
    });
    assert.equal(r.status, 400);
    assert.equal(r.body?.access_token, undefined);
  });
});

describe("RPL-605 resource 누락·불일치는 닫힌다(fail-closed)", () => {
  let env;
  before(async () => { env = await startProvider(); });
  after(() => { env?.server.closeAllConnections(); env?.server.close(); });

  test("/authorize에 다른 resource를 주면 invalid_target 오류로 ChatGPT 콜백에 돌아간다", async () => {
    const r = await authorize(env, { clientId: CHATGPT, redirectUri: CHATGPT_CALLBACK_URI, resource: "https://evil.example/mcp" });
    assert.ok(r.loc.startsWith(CHATGPT_CALLBACK_URI), r.loc);
    assert.match(r.loc, /error=invalid_target/);
  });

  test("/token에 다른 resource를 주면 access 토큰이 나오지 않는다", async () => {
    const c = await mintChatgptCode(env);
    const r = await tokenPost(env.base, {
      grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: CHATGPT_CALLBACK_URI, client_id: CHATGPT, resource: "https://evil.example/mcp",
    });
    assert.notEqual(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body?.access_token, undefined);
  });

  test("/authorize에 resource가 없으면 provider는 바로 code를 내지 않는다(거부는 로그인·동의 단계가 한다, consent-flow·login-start)", async () => {
    const r = await authorize(env, { clientId: CHATGPT, redirectUri: CHATGPT_CALLBACK_URI, resource: undefined });
    assert.equal(/[?&#]code=/.test(r.loc), false, r.loc);
  });

  test("/token에 resource를 생략해도 발급된 access 토큰은 코드에 묶인 RESOURCE에만 유효하다", async () => {
    const c = await mintChatgptCode(env);
    const r = await tokenPost(env.base, {
      grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: CHATGPT_CALLBACK_URI, client_id: CHATGPT,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const verifyFor = (resourceId) => createAccessVerifier({ store: env.readStore, resourceId, requiredScope: "mcp:read", now });
    assert.equal((await verifyFor(RESOURCE)(r.body.access_token)).ok, true);
    assert.equal((await verifyFor("https://evil.example/mcp")(r.body.access_token)).ok, false);
  });
});

describe("RPL-605 RFC 9207: authorization 응답에 iss가 있다", () => {
  let env;
  before(async () => { env = await startProvider(); });
  after(() => { env?.server.closeAllConnections(); env?.server.close(); });

  test("discovery는 authorization_response_iss_parameter_supported를 true로 광고한다", async () => {
    const disco = await (await fetch(`${env.base}/.well-known/openid-configuration`)).json();
    assert.equal(disco.authorization_response_iss_parameter_supported, true);
    assert.equal(disco.issuer, env.base);
  });

  test("오류 리다이렉트(invalid_scope)에도 iss가 issuer와 같게 들어 있다", async () => {
    const r = await authorize(env, { clientId: CHATGPT, redirectUri: CHATGPT_CALLBACK_URI, scope: "openid mcp:read" });
    const u = new URL(r.loc);
    assert.equal(u.searchParams.get("error"), "invalid_scope");
    assert.equal(u.searchParams.get("iss"), env.base);
  });

  test("오류 리다이렉트(invalid_target)에도 iss가 들어 있다", async () => {
    const r = await authorize(env, { clientId: CHATGPT, redirectUri: CHATGPT_CALLBACK_URI, resource: "https://evil.example/mcp" });
    assert.equal(new URL(r.loc).searchParams.get("iss"), env.base);
  });
});

describe("RPL-605 등록 조립: OAUTH_CHATGPT_CLIENT_ID 설정", () => {
  const CLIENT_ID = "rpl605-claude-client";
  const CHATGPT_ID = "rpl605-chatgpt-client";
  const JWK_PARAM = "rpl605-provider-jwk";
  const COOKIE_PARAM = "rpl605-cookie-keys";
  const baseEnv = {
    [OAUTH_ENV_NAMES.issuer]: ISSUER,
    [OAUTH_ENV_NAMES.resourceId]: RESOURCE,
    [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
    [OAUTH_ENV_NAMES.tokenTable]: TABLE,
    [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
    [OAUTH_ENV_NAMES.consentTable]: CONSENT,
    [OAUTH_ENV_NAMES.providerJwkParam]: JWK_PARAM,
    [OAUTH_ENV_NAMES.cookieKeysParam]: COOKIE_PARAM,
  };
  const parameterStore = () => {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = { ...privateKey.export({ format: "jwk" }), kid: "rpl605-asm-kid", alg: "ES256", use: "sig" };
    const values = { [JWK_PARAM]: JSON.stringify(jwk), [COOKIE_PARAM]: JSON.stringify([crypto.randomBytes(32).toString("base64url")]) };
    return async (name) => values[name];
  };

  test("설정이 없으면 ChatGPT 클라이언트는 null이다(등록하지 않는다, fail-closed)", () => {
    assert.equal(readOAuthEnv(baseEnv).chatgptClientId, null);
  });

  test("형식이 틀리거나 claude.ai 클라이언트와 같은 값이면 설정 오류다", () => {
    assert.equal(readOAuthEnv({ ...baseEnv, OAUTH_CHATGPT_CLIENT_ID: "bad id!" }), null);
    assert.equal(readOAuthEnv({ ...baseEnv, OAUTH_CHATGPT_CLIENT_ID: CLIENT_ID }), null);
  });

  test("정상 값이면 ChatGPT 클라이언트 식별자를 돌려준다", () => {
    assert.equal(readOAuthEnv({ ...baseEnv, OAUTH_CHATGPT_CLIENT_ID: CHATGPT_ID }).chatgptClientId, CHATGPT_ID);
  });

  test("조립 결과: 두 클라이언트가 각자 자기 콜백만 등록한다", async () => {
    const ddb = createFakeDynamo({ schemas: { [CONSENT]: Object.freeze(["pk"]), [TABLE]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]) } });
    const { service } = await assembleOAuthLambda({ ...baseEnv, OAUTH_CHATGPT_CLIENT_ID: CHATGPT_ID }, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now,
    });
    assert.ok(service, "조립이 성공해야 한다");
    assert.deepEqual((await service.provider.Client.find(CLIENT_ID)).redirectUris, [CLAUDE_CALLBACK_URI]);
    assert.deepEqual((await service.provider.Client.find(CHATGPT_ID)).redirectUris, [CHATGPT_CALLBACK_URI]);
  });

  test("조립 결과: 설정이 없으면 ChatGPT 클라이언트가 등록되지 않는다", async () => {
    const ddb = createFakeDynamo({ schemas: { [CONSENT]: Object.freeze(["pk"]), [TABLE]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]) } });
    const { service } = await assembleOAuthLambda(baseEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now,
    });
    assert.ok(service, "조립이 성공해야 한다");
    assert.equal(await service.provider.Client.find(CHATGPT_ID), undefined);
    assert.deepEqual((await service.provider.Client.find(CLIENT_ID)).redirectUris, [CLAUDE_CALLBACK_URI]);
  });
});

describe("RPL-605 해제(disconnect): 허용 목록의 클라이언트별로 시작한다", () => {
  const KEY = "test-only-disconnect-key";
  const UID = crypto.randomBytes(32).toString("base64url");
  const SECRET = crypto.randomBytes(32).toString("base64url");
  const RETURN_URL = "https://fe.example.test/disconnect/done";
  const start = (clientIds) => createDisconnectStart({
    clientIds, client: createFakeDynamo({ schemas: { [TABLE]: Object.freeze(["pk"]) } }).client, commands, tableName: TABLE, now, returnUrl: RETURN_URL, newUid: () => UID, newSecret: () => SECRET,
  });
  const query = (clientId) => `?${new URLSearchParams({ clientId, disconnectKey: KEY })}`;

  test("허용 목록의 ChatGPT 클라이언트 해제는 시작된다(303)", async () => {
    const r = await start([CLAUDE, CHATGPT])({ method: "GET", query: query(CHATGPT), headers: {} });
    assert.equal(r.statusCode, 303);
  });

  test("허용 목록 밖의 클라이언트 해제는 거부된다(400)", async () => {
    const r = await start([CLAUDE, CHATGPT])({ method: "GET", query: query("devai-other"), headers: {} });
    assert.equal(r.statusCode, 400);
  });

  test("클라이언트 식별자가 없으면 시작 자체를 만들지 않는다", () => {
    assert.throws(() => start([]), /클라이언트 식별자/);
    assert.throws(() => start([CLAUDE, ""]), /클라이언트 식별자/);
  });
});
