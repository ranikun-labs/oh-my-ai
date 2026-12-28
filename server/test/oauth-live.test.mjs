// RPL-448 Lane C 후속 1차 테스트: CIMD 광고 제거, 인증 실패 사전 한도, 쿠키 합치기, 런타임 DynamoDB 주입,
// 계정 상태 판정, /revoke(RFC 7009), 결합 테스트(Beta·OAuth·허용 목록). 가짜 저장소만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { beforeEach, describe, test } from "node:test";
import { createOAuthService } from "../oauth/handler.mjs";
import { createOAuthLambdaHandler } from "../oauth/lambda-entry.mjs";
import { createAccessVerifier } from "../oauth/verify-access.mjs";
import { createDynamoReadStore } from "../oauth/dynamo-adapter.mjs";
import { judgeAccount, DEV_AI_GRANTED } from "../oauth/account-policy.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { createLambdaHandler, OAUTH_FLAG_ENV, PRM_URL_ENV } from "../src/lambda.mjs";
import { createAuthFailureLimiter } from "../src/auth-failure-limit.mjs";
import { createRuntimeVerifier } from "../oauth/runtime-verifier.mjs";
import { clearGithubSnapshotCache } from "../../scripts/lib/knowledge-github.mjs";
import { runKnowledgeResolve } from "../src/tools/knowledge-resolve.mjs";
import { buildRepoFixture, fakeGithub } from "./fixtures/fake-github.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const PRM_URL = "https://auth.example.test/.well-known/oauth-protected-resource";
const TABLE = "live-token-table";
const STATUS = "live-status-table";
const CLIENT_ID = "rpl448-live-client";
const ACCOUNT = "acct-live-1";
const MCP_HOST = "mcp.example.test";
const TOKEN = "live-pilot-token-0123456789abcdef";
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const NOW = () => Math.floor(Date.now() / 1000);

const b64u = (buf) => Buffer.from(buf).toString("base64url");
function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: b64u(crypto.createHash("sha256").update(verifier).digest()) };
}

const consentOn = { on: false };

async function buildService(ddb) {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "live-kid", alg: "ES256", use: "sig" };
  return createOAuthService({
    getParameter: async (name) => (name === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
    issuer: ISSUER,
    clients: [{
      client_id: CLIENT_ID, redirect_uris: [CLAUDE_CALLBACK_URI],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: "none", scope: "mcp:read",
    }],
    resourceId: RESOURCE,
    dynamo: { client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS },
    consent: { hasExplicitConsent: async () => consentOn.on, hasReusableConsent: async () => consentOn.on },
  });
}

function fnEvent({ method = "GET", rawPath = "/", query = "", headers = {}, body = undefined, cookies = undefined, sourceIp = "203.0.113.5" } = {}) {
  const event = {
    version: "2.0", rawPath, rawQueryString: query,
    headers: { host: "auth.example.test", ...headers },
    requestContext: { http: { method, path: rawPath, sourceIp } },
    body, isBase64Encoded: false,
  };
  if (cookies !== undefined) event.cookies = cookies;
  return event;
}

async function mintAndExchange(service, entry, { accountId = ACCOUNT } = {}) {
  consentOn.on = true;
  const provider = service.provider;
  const grant = new provider.Grant({ clientId: CLIENT_ID, accountId });
  grant.addResourceScope(RESOURCE, "mcp:read");
  const grantId = await grant.save();
  const { verifier, challenge } = pkce();
  const code = new provider.AuthorizationCode({
    accountId, clientId: CLIENT_ID, grantId, redirectUri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
    codeChallenge: challenge, codeChallengeMethod: "S256", resource: RESOURCE, sessionUid: `s-${crypto.randomUUID()}`,
  });
  const codeValue = await code.save();
  const form = new URLSearchParams({
    grant_type: "authorization_code", code: codeValue, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI,
    resource: RESOURCE, client_id: CLIENT_ID,
  });
  const res = await entry(fnEvent({ method: "POST", rawPath: "/token", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() }));
  const body = JSON.parse(res.body);
  return { status: res.statusCode, accessToken: body.access_token, refreshToken: body.refresh_token, grantId };
}

async function postForm(entry, path, fields) {
  const res = await entry(fnEvent({ method: "POST", rawPath: path, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }));
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

// ---- 1. CIMD 광고 제거 ----
describe("CIMD 광고 제거 (1차: 지원하지 않는 광고를 끈다)", () => {
  test("provider 설정: CIMD는 꺼져 있고 ack는 draft-03으로 고정된다", async () => {
    const { createProviderConfig } = await import("../oauth/provider-config.mjs");
    const { loadProviderKeys } = await import("../oauth/keys.mjs");
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = { ...privateKey.export({ format: "jwk" }), kid: "cfg-kid", alg: "ES256", use: "sig" };
    const keys = await loadProviderKeys({ getParameter: async (n) => (n === "a" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])), names: { providerJwk: "a", cookieKeys: "b" } });
    const ddb = createFakeDynamo();
    const store = createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS });
    const cfg = createProviderConfig({
      clients: [{ client_id: CLIENT_ID, redirect_uris: [CLAUDE_CALLBACK_URI], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }],
      resourceId: RESOURCE, keys, adapter: () => ({}), consent: { hasExplicitConsent: async () => false, hasReusableConsent: async () => false }, accountStore: store,
    });
    assert.deepEqual(cfg.features.clientIdMetadataDocument, { enabled: false, ack: "draft-03" });
    assert.equal(cfg.features.clientIdMetadataDocument.allowFetch, undefined);
  });

  test("AS 메타데이터에 client_id_metadata_document_supported가 없다", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const meta = JSON.parse((await entry(fnEvent({ rawPath: "/.well-known/oauth-authorization-server" }))).body);
    assert.equal(meta.client_id_metadata_document_supported, undefined);
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  });
});

// ---- 2. 인증 실패 사전 한도 ----
describe("인증 실패 사용량 제한 (Bearer 검증 전, 인스턴스 메모리)", () => {
  test("같은 IP의 인증 실패가 한도를 넘으면 저장소를 읽기 전에 429다", async () => {
    let calls = 0;
    const verifyAccess = async () => { calls += 1; return { ok: false, status: 401 }; };
    const handler = createLambdaHandler(liveEnv(), { verifyAccess, authFailureLimit: { perIpPerMinute: 3, now: () => 1_000_000 } });
    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await handler(mcpEvent({ auth: "Bearer bad-" + i, ip: "198.51.100.7" }))).statusCode);
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
    assert.equal(calls, 3, "한도 초과 뒤에는 검증기를 부르지 않는다(저장소 읽기 없음)");
  });

  test("인증 실패는 정상 사용 한도(admit)를 깎지 않는다", async () => {
    const verifyAccess = async (raw) => (raw === "good" ? { ok: true, accountId: ACCOUNT, clientId: CLIENT_ID, grantId: "g", scope: "mcp:read" } : { ok: false, status: 401 });
    const handler = createLambdaHandler(liveEnv(), {
      verifyAccess, authFailureLimit: { perIpPerMinute: 50, now: () => 1_000_000 }, requestLimit: { serverPerMinute: 100, ipPerMinute: 3, now: () => 1_000_000 },
    });
    for (let i = 0; i < 5; i += 1) await handler(mcpEvent({ auth: "Bearer bad", ip: "198.51.100.8" }));
    const ok = [];
    for (let i = 0; i < 3; i += 1) ok.push((await handler(mcpEvent({ auth: "Bearer good", ip: "198.51.100.8" }))).statusCode);
    assert.deepEqual(ok, [200, 200, 200], "실패 5회 뒤에도 정상 요청 3회는 통과한다");
  });

  test("인증 뒤 정상 사용 한도를 넘으면 429다(검증은 이미 끝난 뒤)", async () => {
    let calls = 0;
    const verifyAccess = async () => { calls += 1; return { ok: true, accountId: ACCOUNT, clientId: CLIENT_ID, grantId: "g", scope: "mcp:read" }; };
    const handler = createLambdaHandler(liveEnv(), {
      verifyAccess, requestLimit: { serverPerMinute: 100, accountPerMinute: 2, now: () => 1_000_000 }, authFailureLimit: { perIpPerMinute: 50, now: () => 1_000_000 },
    });
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await handler(mcpEvent({ auth: "Bearer good", ip: "198.51.100.9" }))).statusCode);
    assert.deepEqual(statuses, [200, 200, 429]);
    assert.equal(calls, 3, "인증 뒤 429도 검증을 거친 요청이다");
  });

  test("제한 창이 지나면 다시 센다, 다른 IP는 영향 없다", () => {
    let t = 1_000_000;
    const limiter = createAuthFailureLimiter({ perIpPerMinute: 2, now: () => t });
    limiter.recordFailure("a"); limiter.recordFailure("a");
    assert.equal(limiter.isLimited("a"), true);
    assert.equal(limiter.isLimited("b"), false);
    t += 61_000;
    assert.equal(limiter.isLimited("a"), false);
  });
});

// ---- 3. 쿠키 합치기 ----
describe("로그인 쿠키 (event.cookies를 cookie 헤더로 합친다)", () => {
  test("event.cookies 배열이 cookie 헤더 하나로 합쳐져 provider에 전달된다", async () => {
    let seen;
    const service = { callback: (req, res) => { seen = req.headers.cookie; res.statusCode = 200; res.end("ok"); } };
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    await entry(fnEvent({ rawPath: "/authorize", cookies: ["_interaction=abc", "_session=def"] }));
    assert.equal(seen, "_interaction=abc; _session=def");
  });

  test("cookie 헤더와 cookies 배열이 함께 오면 둘 다 보존한다", async () => {
    let seen;
    const service = { callback: (req, res) => { seen = req.headers.cookie; res.end(""); } };
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    await entry(fnEvent({ rawPath: "/authorize", headers: { cookie: "x=1" }, cookies: ["y=2"] }));
    assert.equal(seen, "x=1; y=2");
  });
});

// ---- 4. 런타임 DynamoDB 주입 ----
describe("런타임 주입 (설정이 있을 때만 DynamoDB 검증기를 만든다)", () => {
  test("설정이 없으면 스위치를 켜도 500으로 닫힌다", async () => {
    const verifier = await createRuntimeVerifier({ ...liveEnv() }, { loadSdk: async () => { throw new Error("should not load"); } });
    assert.equal(verifier, null);
    const res = await createLambdaHandler(liveEnv(), { verifyAccess: verifier })(mcpEvent({ auth: "Bearer x" }));
    assert.equal(res.statusCode, 500);
  });

  test("SDK 로드에 실패하면 검증기가 없고 500으로 닫힌다(원문 오류를 넣지 않는다)", async () => {
    const env = { ...liveEnv(), OAUTH_TOKEN_TABLE: TABLE, OAUTH_ACCOUNT_STATUS_TABLE: STATUS, OAUTH_RESOURCE_ID: RESOURCE };
    const verifier = await createRuntimeVerifier(env, { loadSdk: async () => { throw new Error("secret-detail"); } });
    assert.equal(verifier, null);
    const res = await createLambdaHandler(env, { verifyAccess: verifier })(mcpEvent({ auth: "Bearer x" }));
    assert.equal(res.statusCode, 500);
    assert.ok(!res.body.includes("secret-detail"));
  });

  test("주입된 클라이언트로 실제 검증기가 동작한다(등록된 AT는 통과)", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED });
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const tokens = await mintAndExchange(service, entry);
    assert.equal(tokens.status, 200);
    const env = { ...liveEnv(), OAUTH_TOKEN_TABLE: TABLE, OAUTH_ACCOUNT_STATUS_TABLE: STATUS, OAUTH_RESOURCE_ID: RESOURCE };
    const verifier = await createRuntimeVerifier(env, { loadSdk: async () => ({ client: ddb.client, commands }) });
    const res = await createLambdaHandler(env, { verifyAccess: verifier })(mcpEvent({ auth: `Bearer ${tokens.accessToken}` }));
    assert.equal(res.statusCode, 200);
  });

  test("accountId가 비어 있으면 검증기가 허용하지 않는다", async () => {
    const verify = createAccessVerifier({ store: fakeStore({ accountId: "" }), resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW });
    assert.equal((await verify("raw-live-token")).ok, false);
  });
});

// ---- X-Forwarded-For 무시 (IP는 requestContext.http.sourceIp만) ----
describe("IP 판정 출처 (requestContext.http.sourceIp만 쓴다)", () => {
  test("X-Forwarded-For를 바꿔도 같은 sourceIp의 실패는 같은 한도로 센다", async () => {
    let calls = 0;
    const handler = createLambdaHandler(liveEnv(), {
      verifyAccess: async () => { calls += 1; return { ok: false, status: 401 }; },
      authFailureLimit: { perIpPerMinute: 2, now: () => 1_000_000 },
    });
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      const ev = mcpEvent({ auth: "Bearer bad", ip: "198.51.100.50" });
      ev.headers["x-forwarded-for"] = `10.0.0.${i}`;
      statuses.push((await handler(ev)).statusCode);
    }
    assert.deepEqual(statuses, [401, 401, 429, 429]);
    assert.equal(calls, 2);
  });

  test("X-Forwarded-For로 다른 IP인 척해도 sourceIp가 같으면 한도를 피하지 못한다", async () => {
    const handler = createLambdaHandler(liveEnv(), {
      verifyAccess: async () => ({ ok: false, status: 401 }),
      authFailureLimit: { perIpPerMinute: 1, now: () => 1_000_000 },
    });
    await handler(mcpEvent({ auth: "Bearer bad", ip: "198.51.100.60" }));
    const spoofed = mcpEvent({ auth: "Bearer bad", ip: "198.51.100.60" });
    spoofed.headers["x-forwarded-for"] = "203.0.113.99";
    assert.equal((await handler(spoofed)).statusCode, 429);
  });
});

// ---- 5. 계정 상태 판정 ----
describe("계정 상태 판정 (judgeAccount: 상태 · devAiAccess · 차단 시각)", () => {
  const at = 2_000;
  const ok = { accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED };
  test("ACTIVE이고 GRANTED이며 차단 기록이 없으면 통과한다", () => {
    assert.equal(judgeAccount(ok, { at }).ok, true);
  });
  test("정지(SUSPENDED) 계정은 거부한다", () => {
    assert.deepEqual(judgeAccount({ ...ok, accountStatus: "SUSPENDED" }, { at }), { ok: false, reason: "account_not_active" });
  });
  test("행이 없으면(undefined) 거부한다", () => {
    assert.equal(judgeAccount(undefined, { at }).reason, "account_not_active");
  });
  test("devAiAccess가 REVOKED이면 거부한다", () => {
    assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: "REVOKED" }, { at }).ok, false);
  });
  test("mcpRevokedAfter 이전(같은 시각 포함) 발급 토큰은 거부한다", () => {
    assert.equal(judgeAccount({ ...ok, mcpRevokedAfter: 2_000 }, { at }).ok, false);
    assert.equal(judgeAccount({ ...ok, mcpRevokedAfter: 2_500 }, { at }).ok, false);
    assert.equal(judgeAccount({ ...ok, mcpRevokedAfter: 1_500 }, { at }).ok, true);
  });
  test("차단 시각이 숫자가 아니면 거부한다", () => {
    assert.equal(judgeAccount({ ...ok, mcpRevokedAfter: "x" }, { at }).ok, false);
  });
  test("검증기는 정지 계정과 mcpRevokedAfter 이전 토큰을 거부한다", async () => {
    const issued = NOW() - 100;
    const verifyWith = (account) => createAccessVerifier({
      store: fakeStore({ issuedAt: issued, account }), resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW,
    });
    assert.equal((await verifyWith({ ...ok, accountStatus: "SUSPENDED" })("raw-live-token")).status, 401);
    assert.equal((await verifyWith({ ...ok, mcpRevokedAfter: issued + 1 })("raw-live-token")).reason, "revoked_by_account");
    assert.equal((await verifyWith({ ...ok, mcpRevokedAfter: issued - 1 })("raw-live-token")).ok, true);
  });
});

// ---- 5b. RPL-448 2차 P0 계약 (PR 93 §3.5·§3.10): 회귀 테스트 ----
describe("P0 계약: devAiAccess는 정확히 GRANTED만 통과한다(필수, 플래그 없음)", () => {
  const at = 2_000;
  test("devAiAccess가 없으면 거부한다", () => {
    assert.equal(judgeAccount({ accountStatus: "ACTIVE" }, { at }).reason, "dev_ai_access_not_granted");
  });
  test("devAiAccess가 null이면 거부한다", () => {
    assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: null }, { at }).ok, false);
  });
  test("REVOKED, 소문자 granted, 빈 문자열은 거부한다", () => {
    for (const v of ["REVOKED", "granted", "", "Granted", "OTHER"]) {
      assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: v }, { at }).ok, false, `value=${v}`);
    }
  });
  test("GRANTED만 통과한다", () => {
    assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED }, { at }).ok, true);
  });
  test("검증기는 devAiAccess 없는 계정의 access를 401로 거부한다", async () => {
    const verify = createAccessVerifier({ store: fakeStore({ issuedAt: NOW() - 10, account: { accountStatus: "ACTIVE" } }), resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW });
    assert.equal((await verify("raw-live-token")).status, 401);
  });
});

describe("P0 계약: MCP 판정은 mcpRevokedAfter만 본다(revokedAfter는 판정에서 뺀다)", () => {
  test("revokedAfter만 올라가도(로그아웃) 이전 발급 토큰은 MCP에서 거부되지 않는다(T58)", () => {
    assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, revokedAfter: 5_000 }, { at: 2_000 }).ok, true);
  });
  test("mcpRevokedAfter 경계: 같은 시각(created == cutoff)은 거부, cutoff+1은 허용", () => {
    assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, mcpRevokedAfter: 2_000 }, { at: 2_000 }).ok, false);
    assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, mcpRevokedAfter: 2_000 }, { at: 2_001 }).ok, true);
  });
  test("mcpRevokedAfter가 없으면 거부 사유가 아니다", () => {
    assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED }, { at: 2_000 }).ok, true);
  });
  test("재인가(re-grant)로 새 토큰이 cutoff 이후 발급되면 허용, cutoff 이전 옛 토큰은 거부(T57)", async () => {
    const cutoff = NOW() - 50;
    const verifyAt = (issuedAt) => createAccessVerifier({
      store: fakeStore({ issuedAt, account: { accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, mcpRevokedAfter: cutoff } }), resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW,
    })("raw-live-token");
    assert.equal((await verifyAt(cutoff - 1))["ok"], false);
    assert.equal((await verifyAt(cutoff + 1))["ok"], true);
  });
  test("eligibilityRevoked 자리표시자는 제거되었다(값이 true여도 판정에 쓰지 않는다)", () => {
    assert.equal(judgeAccount({ accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, eligibilityRevoked: true }, { at: 2_000 }).ok, true);
  });
});

describe("P1 MINOR-1: /token 갱신 중 계정 읽기 실패는 503 StorageUnavailable이다", () => {
  test("refresh 교환에서 계정 상태 읽기가 실패하면 503과 StorageUnavailable 본문을 받는다", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", version: 1, devAiAccess: DEV_AI_GRANTED });
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const t = await mintAndExchange(service, entry);
    assert.equal(t.status, 200);
    const realSend = ddb.client.send.bind(ddb.client);
    ddb.client.send = async (cmd) => {
      if (cmd instanceof commands.GetCommand && cmd.input?.TableName === STATUS) throw Object.assign(new Error("internal"), { name: "InternalServerError" });
      return realSend(cmd);
    };
    const res = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, "StorageUnavailable");
  });
});

describe("P0 계약: 계정 읽기 오류는 503, 행 없음은 거부(401 계열)", () => {
  const throwingClient = (err) => ({ send: async () => { throw err; } });
  test("비스로틀 DynamoDB 오류도 StorageUnavailableError(503)로 감싼다", async () => {
    const store = createDynamoReadStore({ client: throwingClient(Object.assign(new Error("boom"), { name: "InternalServerError" })), commands, tableName: TABLE, accountStatusTable: STATUS });
    await assert.rejects(store.getAccountStatus(ACCOUNT), (e) => e.name === "StorageUnavailableError" || e.constructor.name === "StorageUnavailableError");
  });
  test("계정 상태 읽기가 실패하면 검증기는 503을 낸다", async () => {
    const store = fakeStore({ issuedAt: NOW() - 10 });
    store.getAccountStatus = async () => { throw new Error("read failed"); };
    const verify = createAccessVerifier({ store, resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW });
    assert.equal((await verify("raw-live-token")).status, 503);
  });
  test("계정 행이 없으면 401 계열로 거부한다(503 아님)", async () => {
    const store = fakeStore({ issuedAt: NOW() - 10 });
    store.getAccountStatus = async () => undefined;
    const verify = createAccessVerifier({ store, resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW });
    const r = await verify("raw-live-token");
    assert.equal(r.status, 401);
    assert.equal(r.reason, "account_not_active");
  });
});

// ---- 6. /revoke (RFC 7009)와 Refresh Token 회전·재사용·폐기 ----
describe("/revoke (RFC 7009): 토큰 폐기와 grant 폐기", () => {
  beforeEach(() => { consentOn.on = false; });

  test("Access Token 폐기 뒤 검증은 401이다", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const t = await mintAndExchange(service, entry);
    const verify = createAccessVerifier({ store: createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS }), resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW });
    assert.equal((await verify(t.accessToken)).ok, true);
    const rv = await postForm(entry, "/revoke", { token: t.accessToken, token_type_hint: "access_token", client_id: CLIENT_ID });
    assert.equal(rv.status, 200);
    assert.equal((await verify(t.accessToken)).ok, false);
  });

  test("Refresh Token 1개 폐기(#100 §10.2): 같은 grant의 AT는 살아 있고, 폐기한 RT는 거부되며, 동의는 그대로다", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const t = await mintAndExchange(service, entry);
    assert.ok(t.refreshToken, "동의가 있으면 refresh가 발급된다");
    const verify = createAccessVerifier({ store: createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS }), resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW });
    const consentBefore = JSON.stringify(ddb.dump().filter((row) => row.key.startsWith("Consent")));
    const rv = await postForm(entry, "/revoke", { token: t.refreshToken, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal(rv.status, 200);
    // 폐기한 RT는 거부된다
    const again = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(again.body.error, "invalid_grant");
    // 같은 grant의 AT는 살아 있다 (기본 정책은 grant 전체를 폐기하므로 이 확인이 실패를 잡는다)
    assert.equal((await verify(t.accessToken)).ok, true, "같은 grant의 AT는 RT 1개 폐기로 죽지 않는다");
    // 동의 기록은 바뀌지 않는다
    assert.equal(JSON.stringify(ddb.dump().filter((row) => row.key.startsWith("Consent"))), consentBefore);
    assert.equal(consentOn.on, true);
  });

  test("Refresh 회전 뒤 폐기 요청은 현재 RT만 폐기하고, 같은 grant의 새 AT가 살아 있다", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const t = await mintAndExchange(service, entry);
    const rotated = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: CLIENT_ID, resource: RESOURCE });
    assert.ok(rotated.body.refresh_token && rotated.body.access_token);
    const rv = await postForm(entry, "/revoke", { token: rotated.body.refresh_token, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal(rv.status, 200);
    const verify = createAccessVerifier({ store: createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS }), resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW });
    assert.equal((await verify(rotated.body.access_token)).ok, true);
    const next = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: rotated.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(next.body.error, "invalid_grant");
  });

  test("Refresh 회전 뒤 이전 RT를 재사용하면 grant가 폐기되고 새 RT도 거부된다", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const t = await mintAndExchange(service, entry);
    const first = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: CLIENT_ID, resource: RESOURCE });
    assert.ok(first.body.refresh_token, "회전으로 새 RT가 나온다");
    const reuse = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(reuse.body.error, "invalid_grant");
    const next = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: first.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(next.body.error, "invalid_grant");
  });

  test("회전 뒤 이전(소비된) RT를 /revoke로 보내면 재사용 탐지 증거가 남아 grant가 폐기되고 새 RT도 거부된다", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const t = await mintAndExchange(service, entry);
    const rotated = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: CLIENT_ID, resource: RESOURCE });
    assert.ok(rotated.body.refresh_token, "회전으로 RT2가 나온다");
    // 이전 RT(소비됨)를 폐기 요청으로 보낸다. 응답은 200이어야 하고 소비 레코드는 남아야 한다.
    const rv = await postForm(entry, "/revoke", { token: t.refreshToken, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal(rv.status, 200);
    // 이전 RT를 다시 쓰면 재사용 탐지로 grant가 폐기되고, RT2도 거부된다.
    const reuse = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(reuse.body.error, "invalid_grant");
    const next = await postForm(entry, "/token", { grant_type: "refresh_token", refresh_token: rotated.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(next.body.error, "invalid_grant", "재사용 탐지 뒤 grant가 살아 있으면 안 된다");
  });

  test("/revoke의 대소문자·끝 슬래시 변형도 같은 범위로 판정한다(과다 폐기 방지)", async () => {
    const { isRevocationPath } = await import("../oauth/handler.mjs");
    assert.equal(isRevocationPath("/revoke"), true);
    assert.equal(isRevocationPath("/revoke/"), true);
    assert.equal(isRevocationPath("/REVOKE?x=1"), true);
    assert.equal(isRevocationPath("/%72evoke"), true);
    assert.equal(isRevocationPath("/token"), false);
    assert.equal(isRevocationPath("/revoked"), false);
  });

  test("알 수 없는 토큰의 폐기 요청도 200이다(RFC 7009)", async () => {
    const ddb = createFakeDynamo();
    const service = await buildService(ddb);
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const rv = await postForm(entry, "/revoke", { token: "no-such-token", client_id: CLIENT_ID });
    assert.equal(rv.status, 200);
  });
});

// ---- 7. 결합: Beta · OAuth · 허용 목록 ----
describe("결합 테스트 (실제 기능을 켜기 전 통과 조건)", () => {
  beforeEach(() => clearGithubSnapshotCache());

  // 인증 게이트 시험 기대값은 Owner가 승인한 베타 허용 목록(하네스 도구 3개)에 맞춘다 (RPL-277, knowledge_resolve는 RPL-357에서 뺌).
  // 인증 판정 로직은 바꾸지 않는다. 이 시험은 허용 목록 반영과 인증 거부가 그대로인지만 본다.
  test("Beta ON + OAuth ON: tools/list와 tools/call은 허용 목록(하네스 3개)만 보이고, model_policy·tech_hive_check_draft는 list와 call 모두에서 거부된다", async () => {
    const verifyAccess = async () => ({ ok: true, accountId: ACCOUNT, clientId: CLIENT_ID, grantId: "g", scope: "mcp:read" });
    const handler = createLambdaHandler({ ...liveEnv(), OH_MY_AI_BETA_MODE: "1" }, { verifyAccess });
    const list = JSON.parse((await handler(mcpEvent({ auth: "Bearer good", body: LIST_BODY }))).body);
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ["harness_check", "harness_procedure", "harness_route"]);
    for (const hidden of ["model_policy", "tech_hive_check_draft"]) {
      const call = JSON.parse((await handler(mcpEvent({
        auth: "Bearer good",
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: hidden, arguments: {} } }),
      }))).body);
      assert.ok(call.error || call.result?.isError, `${hidden} 호출은 성공하면 안 된다`);
    }
  });

  test("Beta ON + OAuth ON: 하네스 도구 3개도 인증이 없거나 잘못된 토큰이면 401로 거부된다", async () => {
    const verifyAccess = async () => ({ ok: false, status: 401 });
    const handler = createLambdaHandler({ ...liveEnv(), OH_MY_AI_BETA_MODE: "1" }, { verifyAccess, authFailureLimit: { perIpPerMinute: 50, now: () => 1_000_000 } });
    for (const name of ["harness_route", "harness_procedure", "harness_check"]) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name, arguments: {} } });
      assert.equal((await handler(mcpEvent({ auth: "Bearer bad-token", body, ip: "198.51.100.21" }))).statusCode, 401, `${name} 잘못된 토큰`);
      assert.equal((await handler(mcpEvent({ body, ip: "198.51.100.22" }))).statusCode, 401, `${name} 인증 없음`);
    }
  });

  test("허용 목록에 없는 공개 레포와 허용된 비공개 레포는 모두 읽지 않는다", async () => {
    const repos = [
      { id: "allowed-private", remote: "https://github.com/acme/private-one", branch: "main" },
      { id: "public-not-listed", remote: "https://github.com/acme/public-two", branch: "main" },
    ];
    const gh = fakeGithub({
      "acme/private-one": buildRepoFixture({ files: { "README.md": "x\n" }, visibility: "private" }),
      "acme/public-two": buildRepoFixture({ files: { "README.md": "y\n" } }),
    });
    const out = await runKnowledgeResolve({ topic: "retriever" }, {
      repos, env: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/private-one,acme/public-two" }, fetchImpl: gh.fetchImpl, readOptions: { timeoutMs: 200 },
    });
    assert.notEqual(out.coverage["allowed-private"].state, "ok", "비공개 레포는 허용 목록에 있어도 읽지 않는다");
    const out2 = await runKnowledgeResolve({ topic: "retriever" }, {
      repos, env: { OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: "acme/private-one" }, fetchImpl: gh.fetchImpl, readOptions: { timeoutMs: 200 },
    });
    assert.equal(out2.coverage["public-not-listed"].reason, "repo_not_allowed");
  });

  test("탈퇴 계정과 devAiAccess가 회수된(REVOKED) 계정은 MCP 호출이 거부된다", async () => {
    for (const status of [{ accountStatus: "WITHDRAWN", devAiAccess: "GRANTED" }, { accountStatus: "ACTIVE", devAiAccess: "REVOKED" }]) {
      const verifyAccess = createAccessVerifier({ store: fakeStore({ issuedAt: NOW() - 10, account: status }), resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW });
      const handler = createLambdaHandler(liveEnv(), { verifyAccess: (raw) => verifyAccess(raw) });
      assert.equal((await handler(mcpEvent({ auth: "Bearer raw-live-token", body: LIST_BODY }))).statusCode, 401, JSON.stringify(status));
    }
  });

  test("기능 스위치가 꺼져 있으면 파일럿 고정 토큰 경로가 그대로 동작한다", async () => {
    const env = { REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST, XDG_CONFIG_HOME: "/nonexistent-rpl448-live", REMOTE_HARNESS_PILOT_TOKEN: TOKEN };
    const handler = createLambdaHandler(env);
    assert.equal((await handler(mcpEvent({ auth: `Bearer ${TOKEN}`, body: LIST_BODY }))).statusCode, 200);
    assert.equal((await handler(mcpEvent({ auth: "Bearer wrong", body: LIST_BODY }))).statusCode, 401);
  });

  test("정지 계정은 OAuth 경로에서도 MCP 호출이 거부된다(검증기 연결)", async () => {
    const verifyAccess = createAccessVerifier({
      store: fakeStore({ issuedAt: NOW() - 10, account: { accountStatus: "SUSPENDED" } }),
      resourceId: RESOURCE, requiredScope: "mcp:read", now: NOW,
    });
    const handler = createLambdaHandler(liveEnv(), { verifyAccess: (raw) => verifyAccess(raw) });
    const res = await handler(mcpEvent({ auth: "Bearer raw-live-token", body: LIST_BODY }));
    assert.equal(res.statusCode, 401);
  });
});

// ---- 공용 헬퍼 ----
function liveEnv() {
  return {
    REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST,
    XDG_CONFIG_HOME: "/nonexistent-rpl448-live",
    [OAUTH_FLAG_ENV]: "on",
    [PRM_URL_ENV]: PRM_URL,
  };
}

function mcpEvent({ auth, ip = "203.0.113.30", body = LIST_BODY } = {}) {
  const headers = {
    host: MCP_HOST, "content-type": "application/json",
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18",
  };
  if (auth !== undefined) headers.authorization = auth;
  return { version: "2.0", rawPath: "/mcp", rawQueryString: "", headers, requestContext: { http: { method: "POST", path: "/mcp", sourceIp: ip } }, body, isBase64Encoded: false };
}

function fakeStore({ issuedAt = NOW() - 10, accountId = ACCOUNT, account = { accountStatus: "ACTIVE", devAiAccess: "GRANTED" } } = {}) {
  const hash = crypto.createHash("sha256").update("raw-live-token").digest("hex");
  const rec = { kind: "mcp-access", accountId, clientId: CLIENT_ID, grantId: "g-live", resource: RESOURCE, scope: "mcp:read", issuedAt, expiresAt: NOW() + 600 };
  return {
    getAccessRecord: async (h) => (h === hash || h === crypto.createHash("sha256").update("raw-empty-account").digest("hex") ? rec : undefined),
    getGrant: async () => ({ clientId: CLIENT_ID, accountId, expiresAt: NOW() + 600 }),
    getAccountStatus: async () => account,
  };
}

// ---- 6. 인증된 계정별 정상 사용 한도 (RPL-667): IP가 아니라 검증된 계정으로 센다 ----
describe("인증된 계정별 정상 사용 한도 (검증된 accountId로 센다)", () => {
  const ACCOUNT_B = "acct-live-2";
  const ACCOUNT_C = "acct-live-3";
  const TOKENS = { a: ACCOUNT, b: ACCOUNT_B, c: ACCOUNT_C };
  const verifyFor = tokens => async raw => (tokens[raw]
    ? { ok: true, accountId: tokens[raw], clientId: CLIENT_ID, grantId: "g", scope: "mcp:read" }
    : { ok: false, status: 401 });
  const limit = over => ({ serverPerMinute: 100, accountPerMinute: 2, ipPerMinute: 100, now: () => 1_000_000, ...over });
  const make = (requestLimit, now) => createLambdaHandler(liveEnv(), {
    verifyAccess: verifyFor(TOKENS), requestLimit: now ? { ...requestLimit, now } : requestLimit,
    authFailureLimit: { perIpPerMinute: 50, now: () => 1_000_000 },
  });
  const call = async (h, token, ip) => h(mcpEvent({ auth: `Bearer ${token}`, ip }));
  const call2 = async (h, token, ip, body) => h(mcpEvent({ auth: `Bearer ${token}`, ip, body }));
  const batch = n => JSON.stringify(Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i + 10, method: "tools/list", params: {} })));
  // 빈 배열의 응답은 바꾸지 않는다. 기준값은 묶음 계산을 넣기 전 코드에서 잰 값이다(202, 빈 본문).
  const EMPTY_BATCH_STATUS = 202;
  const EMPTY_BATCH_BODY = "";
  const codes = async (h, token, ip, n) => {
    const out = [];
    for (let i = 0; i < n; i += 1) out.push((await call(h, token, ip)).statusCode);
    return out;
  };

  test("같은 IP의 두 계정은 서로 영향이 없다", async () => {
    const h = make(limit());
    assert.deepEqual(await codes(h, "a", "198.51.100.1", 3), [200, 200, 429]);
    assert.deepEqual(await codes(h, "b", "198.51.100.1", 2), [200, 200]);
  });

  test("같은 계정의 여러 연결은 합산하고, IP를 바꿔도 같은 계정이면 합산한다", async () => {
    const h = make(limit());
    assert.equal((await call(h, "a", "198.51.100.2")).statusCode, 200);
    assert.equal((await call(h, "a", "198.51.100.3")).statusCode, 200);
    const third = await call(h, "a", "198.51.100.4");
    assert.equal(third.statusCode, 429);
    assert.match(third.headers["Retry-After"], /^[1-9][0-9]*$/);
  });

  test("한 계정이 계정 한도를 넘어 보내도 인스턴스 상한을 다 쓰지 못한다", async () => {
    const h = make(limit({ serverPerMinute: 5 }));
    assert.deepEqual(await codes(h, "a", "198.51.100.5", 10), [200, 200, 429, 429, 429, 429, 429, 429, 429, 429]);
    assert.deepEqual(await codes(h, "b", "198.51.100.6", 2), [200, 200], "A의 거절은 인스턴스 상한을 쓰지 않았다");
    assert.equal((await call(h, "c", "198.51.100.7")).statusCode, 200, "인스턴스 상한 5 중 4개만 쓰였다");
  });

  test("인스턴스 상한에 닿으면 계정이 남아도 거절하고 Retry-After를 준다", async () => {
    const h = make(limit({ serverPerMinute: 3 }));
    assert.deepEqual([await codes(h, "a", "198.51.100.8", 2), await codes(h, "b", "198.51.100.8", 1)].flat(), [200, 200, 200]);
    const blocked = await call(h, "c", "198.51.100.8");
    assert.equal(blocked.statusCode, 429);
    assert.match(blocked.headers["Retry-After"], /^[1-9][0-9]*$/);
  });

  test("계정 항목 상한에 닿으면 새 계정만 거절하고, 이미 세고 있는 계정은 계속 센다", async () => {
    const h = make(limit({ serverPerMinute: 100, accountMaxEntries: 2 }));
    assert.equal((await call(h, "a", "198.51.100.9")).statusCode, 200);
    assert.equal((await call(h, "b", "198.51.100.9")).statusCode, 200);
    assert.equal((await call(h, "c", "198.51.100.9")).statusCode, 429, "새 계정은 상한에서 거절");
    assert.equal((await call(h, "a", "198.51.100.9")).statusCode, 200, "이미 세고 있는 계정은 계속 센다");
    assert.equal((await call(h, "a", "198.51.100.9")).statusCode, 429, "계정 한도 2에 닿았다");
  });

  test("기본 한도(계정 30, 인스턴스 120)에서도 거절된 요청은 인스턴스 상한을 쓰지 않는다", async () => {
    // 계정 A가 200번 보내면 30번만 통과한다. 거절된 170번이 상한을 쓰면 B는 한 번도 통과하지 못한다.
    const h = make({});
    assert.equal((await codes(h, "a", "198.51.100.12", 200)).filter(c => c === 200).length, 30);
    assert.equal((await codes(h, "b", "198.51.100.13", 31)).filter(c => c === 200).length, 30, "B는 A의 거절과 무관하게 30번 통과");
    assert.equal((await call(h, "b", "198.51.100.13")).statusCode, 429);
  });

  test("묶음 31개는 계정 한도 30을 넘으므로 하나도 실행하지 않고 429로 거절한다", async () => {
    const h = make({});
    const res = await call2(h, "a", "198.51.100.14", batch(31));
    assert.equal(res.statusCode, 429);
    assert.doesNotMatch(res.body, /"result"/, "거절된 묶음은 어떤 호출도 실행하지 않는다");
    assert.equal((await call(h, "a", "198.51.100.14")).statusCode, 200, "거절된 묶음은 계정 횟수를 쓰지 않았다");
  });

  test("묶음 10개는 10회로 센다: 남은 20회를 넘으면 거절하고, 맞으면 통과한다", async () => {
    const h = make({});
    const ten = await call2(h, "a", "198.51.100.15", batch(10));
    assert.equal(ten.statusCode, 200);
    assert.equal(JSON.parse(ten.body).length, 10);
    assert.equal((await call2(h, "a", "198.51.100.15", batch(21))).statusCode, 429, "남은 20회를 넘는 묶음은 거절");
    assert.equal((await call2(h, "a", "198.51.100.15", batch(20))).statusCode, 200, "남은 20회는 쓸 수 있다");
    assert.equal((await call(h, "a", "198.51.100.15")).statusCode, 429);
  });

  test("알림이 섞인 묶음도 메시지 수대로 센다", async () => {
    const h = make({ accountPerMinute: 2 });
    const mixed = JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
    assert.equal((await call2(h, "a", "198.51.100.16", mixed)).statusCode, 200);
    assert.equal((await call(h, "a", "198.51.100.16")).statusCode, 429, "알림 1개도 한도 2회 중 1회로 셌다");
  });

  test("거절된 묶음은 인스턴스 상한을 쓰지 않는다", async () => {
    const h = make({ serverPerMinute: 5, accountPerMinute: 3 });
    assert.equal((await call2(h, "a", "198.51.100.17", batch(4))).statusCode, 429);
    // 거절된 묶음 4개가 상한을 쓰지 않았으므로 B(계정 한도 3)가 3번, C가 남은 상한 2번을 통과한다.
    assert.deepEqual(await codes(h, "b", "198.51.100.18", 5), [200, 200, 200, 429, 429]);
    assert.deepEqual(await codes(h, "c", "198.51.100.18", 3), [200, 200, 429]);
  });

  test("빈 배열과 잘못된 JSON은 기존 응답을 그대로 준다", async () => {
    const h = make({});
    const empty = await call2(h, "a", "198.51.100.19", "[]");
    assert.equal(empty.statusCode, EMPTY_BATCH_STATUS);
    assert.equal(empty.body, EMPTY_BATCH_BODY);
    const broken = await call2(h, "a", "198.51.100.19", "[{");
    assert.equal(broken.statusCode, 400);
    assert.match(broken.body, /-32700/);
  });

  test("창이 지나면 계정 카운터가 풀린다", async () => {
    let t = 1_000_000;
    const h = make(limit(), () => t);
    assert.deepEqual(await codes(h, "a", "198.51.100.10", 3), [200, 200, 429]);
    t += 60_000;
    assert.equal((await call(h, "a", "198.51.100.10")).statusCode, 200);
  });

  test("인증 전 실패 차단은 그대로이고, 계정 카운터에는 들어가지 않는다", async () => {
    let calls = 0;
    const verifyAccess = async raw => { calls += 1; return raw === "a" ? { ok: true, accountId: ACCOUNT, clientId: CLIENT_ID, grantId: "g", scope: "mcp:read" } : { ok: false, status: 401 }; };
    const h = createLambdaHandler(liveEnv(), {
      verifyAccess, requestLimit: limit({ accountPerMinute: 1 }), authFailureLimit: { perIpPerMinute: 3, now: () => 1_000_000 },
    });
    const bad = [];
    for (let i = 0; i < 4; i += 1) bad.push((await call(h, `x${i}`, "198.51.100.11")).statusCode);
    assert.deepEqual(bad, [401, 401, 401, 429], "실패 한도 초과는 검증 전에 429");
    assert.equal(calls, 3, "한도 초과 뒤에는 검증기를 부르지 않는다");
    assert.equal((await call(h, "a", "203.0.113.200")).statusCode, 200, "실패는 계정 한도를 깎지 않는다");
  });
});
