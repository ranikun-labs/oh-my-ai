// OAuth 진입점·PRM·redirect 허용 목록·PKCE·offline_access·MCP 인증 연결 테스트 (RPL-448 §1·§2·§4·§5).
// 가짜 저장소와 로컬 호출만 쓴다. AWS를 호출하지 않는다. 배포·실제 인증 활성화는 하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { createOAuthService } from "../oauth/handler.mjs";
import { createOAuthLambdaHandler, PRM_PATH, STORAGE_UNAVAILABLE } from "../oauth/lambda-entry.mjs";
import { resetRefusalWindowForTest } from "../oauth/refusal-log.mjs";
import { normalizeClientMetadata, isAllowedRedirectUri, CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { createLambdaHandler, OAUTH_FLAG_ENV, PRM_URL_ENV } from "../src/lambda.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const PRM_URL = "https://auth.example.test/.well-known/oauth-protected-resource";
const TABLE = "oauth-entry-test-table";
const STATUS_TABLE = "oauth-entry-status-table";
const CLIENT_ID = "rpl448-entry-client";
const MCP_HOST = "mcp.example.test";
const TOKEN = "test-only-pilot-token-0123456789abcdef";
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const LOOPBACK = "http://127.0.0.1:8080/cb";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const challenge = () => b64u(crypto.createHash("sha256").update(crypto.randomBytes(32)).digest());

function clientMeta(extra = {}) {
  return {
    client_id: CLIENT_ID,
    redirect_uris: [CLAUDE_CALLBACK_URI, LOOPBACK],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "mcp:read",
    ...extra,
  };
}

async function buildService() {
  const ddb = createFakeDynamo();
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "entry-kid", alg: "ES256", use: "sig" };
  const service = await createOAuthService({
    getParameter: async (name) => (name === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
    issuer: ISSUER,
    clients: [clientMeta()],
    resourceId: RESOURCE,
    dynamo: { client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE },
    consent: { hasExplicitConsent: async () => false, hasReusableConsent: async () => false },
  });
  return { service, ddb };
}

/** 함수 URL 이벤트(payload 2.0)를 만든다. */
function fnEvent({ method = "GET", rawPath = "/", query = "", headers = {}, body = undefined, sourceIp = "203.0.113.5" } = {}) {
  return {
    version: "2.0",
    rawPath,
    rawQueryString: query,
    headers: { host: "auth.example.test", ...headers },
    requestContext: { http: { method, path: rawPath, sourceIp } },
    body,
    isBase64Encoded: false,
  };
}

function location(res) {
  return res.headers?.location ?? res.headers?.Location ?? "";
}

describe("AS 메타데이터와 PRM (RPL-448 §5 메타데이터 필드)", () => {
  test("AS 메타데이터: PKCE S256, CIMD 미광고, token 인증 방식에 none 포함", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const res = await entry(fnEvent({ rawPath: "/.well-known/oauth-authorization-server" }));
    assert.equal(res.statusCode, 200);
    const meta = JSON.parse(res.body);
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
    assert.equal(meta.client_id_metadata_document_supported, undefined, "CIMD는 1차에서 광고하지 않는다");
    assert.ok(meta.token_endpoint_auth_methods_supported.includes("none"));
    assert.equal(meta.authorization_endpoint, `${ISSUER}/authorize`);
    assert.equal(meta.token_endpoint, `${ISSUER}/token`);
    assert.equal(meta.introspection_endpoint, undefined);
    assert.equal(meta.userinfo_endpoint, undefined);
  });

  test("PRM: resource는 MCP URL과 정확히 같고 authorization_servers는 발급자다", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const res = await entry(fnEvent({ rawPath: PRM_PATH }));
    assert.equal(res.statusCode, 200);
    const prm = JSON.parse(res.body);
    assert.equal(prm.resource, RESOURCE);
    assert.deepEqual(prm.authorization_servers, [ISSUER]);
    assert.deepEqual(prm.scopes_supported, ["mcp:read"]);
  });
});

describe("PKCE S256 강제 (RPL-448 §5)", () => {
  test("code_challenge가 없으면 인가 요청은 거부된다", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const q = new URLSearchParams({ client_id: CLIENT_ID, response_type: "code", redirect_uri: CLAUDE_CALLBACK_URI, scope: "mcp:read", resource: RESOURCE, state: "s" });
    const res = await entry(fnEvent({ rawPath: "/authorize", query: q.toString() }));
    assert.match(location(res), /error=invalid_request/);
  });

  test("plain 방식은 거부되고 S256은 로그인 단계로 넘어간다", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const base = { client_id: CLIENT_ID, response_type: "code", redirect_uri: CLAUDE_CALLBACK_URI, scope: "mcp:read", resource: RESOURCE, state: "s" };
    const plain = await entry(fnEvent({ rawPath: "/authorize", query: new URLSearchParams({ ...base, code_challenge: challenge(), code_challenge_method: "plain" }).toString() }));
    assert.match(location(plain), /error=invalid_request/);
    const s256 = await entry(fnEvent({ rawPath: "/authorize", query: new URLSearchParams({ ...base, code_challenge: challenge(), code_challenge_method: "S256" }).toString() }));
    assert.equal(s256.statusCode, 303);
    assert.match(location(s256), /\/interaction\//);
  });
});

describe("redirect_uri 허용 목록 (RPL-448 §4)", () => {
  test("Claude 콜백과 루프백(포트 무시)은 허용되고 그 밖은 거부된다", () => {
    assert.equal(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback"), true);
    assert.equal(isAllowedRedirectUri("http://127.0.0.1:53123/cb"), true);
    assert.equal(isAllowedRedirectUri("http://localhost/cb"), true);
    assert.equal(isAllowedRedirectUri("http://[::1]:9000/cb"), true);
    assert.equal(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback/extra"), false);
    assert.equal(isAllowedRedirectUri("https://evil.example.test/cb"), false);
    assert.equal(isAllowedRedirectUri("http://example.test/cb"), false);
    assert.equal(isAllowedRedirectUri("http://127.0.0.1.evil.example/cb"), false);
    assert.equal(isAllowedRedirectUri("https://user@claude.ai/api/mcp/auth_callback"), false);
  });

  test("허용 목록 밖 redirect_uri가 있는 클라이언트 등록은 거부된다", () => {
    assert.throws(() => normalizeClientMetadata(clientMeta({ redirect_uris: ["https://evil.example.test/cb"] })), /redirect_uri/);
    assert.throws(() => normalizeClientMetadata(clientMeta({ redirect_uris: ["http://example.test/cb"] })), /redirect_uri/);
    assert.throws(() => normalizeClientMetadata(clientMeta({ redirect_uris: [] })), /redirect_uris/);
  });

  test("루프백 포트 무시: 등록한 루프백 경로에 다른 포트로 보내면 인가가 진행된다", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const base = { client_id: CLIENT_ID, response_type: "code", scope: "mcp:read", resource: RESOURCE, code_challenge: challenge(), code_challenge_method: "S256", state: "s" };
    const other = await entry(fnEvent({ rawPath: "/authorize", query: new URLSearchParams({ ...base, redirect_uri: "http://127.0.0.1:61000/cb" }).toString() }));
    assert.equal(other.statusCode, 303);
    assert.match(location(other), /\/interaction\//);
    const otherPath = await entry(fnEvent({ rawPath: "/authorize", query: new URLSearchParams({ ...base, redirect_uri: "http://127.0.0.1:61000/other" }).toString() }));
    assert.equal(otherPath.statusCode, 400, "경로가 다르면 리다이렉트하지 않고 400으로 거부한다");
  });

  test("등록하지 않은 https 콜백은 리다이렉트 없이 400이다", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const q = new URLSearchParams({ client_id: CLIENT_ID, response_type: "code", redirect_uri: "https://evil.example.test/cb", scope: "mcp:read", resource: RESOURCE, code_challenge: challenge(), code_challenge_method: "S256" });
    const res = await entry(fnEvent({ rawPath: "/authorize", query: q.toString() }));
    assert.equal(res.statusCode, 400);
    assert.equal(location(res), "");
  });
});

describe("offline_access 처리 (RPL-448 §4)", () => {
  test("mcp:read와 함께 offline_access를 요청해도 invalid_scope로 거부되지 않는다", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const q = new URLSearchParams({ client_id: CLIENT_ID, response_type: "code", redirect_uri: CLAUDE_CALLBACK_URI, scope: "mcp:read offline_access", resource: RESOURCE, code_challenge: challenge(), code_challenge_method: "S256", state: "s" });
    const res = await entry(fnEvent({ rawPath: "/authorize", query: q.toString() }));
    assert.equal(res.statusCode, 303);
    assert.doesNotMatch(location(res), /invalid_scope/);
  });

  test("refresh가 실패하면(없는 RT) invalid_grant를 돌려준다", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: "no-such-refresh-token", client_id: CLIENT_ID, resource: RESOURCE });
    const res = await entry(fnEvent({ method: "POST", rawPath: "/token", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() }));
    assert.equal(res.statusCode, 400);
    assert.equal(JSON.parse(res.body).error, "invalid_grant");
  });

  test("4xx 거절은 응답을 바꾸지 않고 한 줄(경로 종류·상태·오류 코드)만 남긴다", async () => {
    resetRefusalWindowForTest();
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: "no-such-refresh-token", client_id: CLIENT_ID, resource: RESOURCE });
    const lines = [];
    const original = console.error;
    console.error = (line) => lines.push(String(line));
    let res;
    try {
      res = await entry(fnEvent({ method: "POST", rawPath: "/token", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() }));
    } finally {
      console.error = original;
    }
    assert.equal(res.statusCode, 400);
    assert.equal(JSON.parse(res.body).error, "invalid_grant");
    const http = lines.filter((l) => l.includes("oauth_http_refused"));
    assert.equal(http.length, 1, lines.join("\n"));
    assert.deepEqual(JSON.parse(http[0]), { level: "info", event: "oauth_http_refused", status: 400, route: "token", error: "invalid_grant" });
    assert.equal(lines.join("\n").includes("no-such-refresh-token"), false);
  });
});

describe("저장소 스로틀·응답 시한 (RPL-448 §1, #419)", () => {
  test("provider가 503을 내면 503 StorageUnavailable로 바꾼다", async () => {
    const service = { callback: (req, res) => { res.statusCode = 503; res.setHeader("content-type", "application/json"); res.end('{"error":"temporarily_unavailable"}'); } };
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const res = await entry(fnEvent({ rawPath: "/token", method: "POST" }));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, STORAGE_UNAVAILABLE);
    assert.ok(!res.body.includes("temporarily_unavailable"));
  });

  test("응답이 시한을 넘기면 503 StorageUnavailable로 닫는다", async () => {
    const service = { callback: () => new Promise(() => {}) };
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE, deadlineMs: 30 });
    const res = await entry(fnEvent({ rawPath: "/token", method: "POST" }));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, STORAGE_UNAVAILABLE);
  });

  test("로그인 연결이 없으면 interaction은 503으로 닫힌다", async () => {
    const { service } = await buildService();
    const entry = createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
    const res = await entry(fnEvent({ rawPath: "/interaction/abc" }));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, "LoginUnavailable");
  });
});

// ---- MCP 리소스 서버 인증 연결 (RPL-448 §2) ----

const MCP_ENV_BASE = { REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST, XDG_CONFIG_HOME: "/nonexistent-rpl448-config" };

function mcpEvent({ authorization = undefined, body = LIST_BODY, sourceIp = "203.0.113.20" } = {}) {
  const headers = {
    host: MCP_HOST,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (authorization !== undefined) headers.authorization = authorization;
  return fnEvent({ method: "POST", rawPath: "/mcp", headers, body, sourceIp });
}

const OAUTH_ENV = { ...MCP_ENV_BASE, [OAUTH_FLAG_ENV]: "on", [PRM_URL_ENV]: PRM_URL };

function acceptingVerifier(seen = []) {
  return async (raw) => {
    seen.push(raw);
    return { ok: true, accountId: "acct-entry-1", clientId: CLIENT_ID, grantId: "grant-1", scope: "mcp:read" };
  };
}

describe("MCP 인증 플래그 off 회귀 (RPL-448 §2)", () => {
  test("플래그가 없으면 고정 토큰 경로를 그대로 쓴다: 맞는 토큰은 통과한다", async () => {
    const handler = createLambdaHandler({ ...MCP_ENV_BASE, REMOTE_HARNESS_PILOT_TOKEN: TOKEN });
    const res = await handler(mcpEvent({ authorization: `Bearer ${TOKEN}` }));
    assert.equal(res.statusCode, 200);
    assert.ok(JSON.parse(res.body).result.tools.length > 0);
  });

  test("플래그가 없으면 토큰이 없을 때 기존 401이며 resource_metadata를 붙이지 않는다", async () => {
    const handler = createLambdaHandler({ ...MCP_ENV_BASE, REMOTE_HARNESS_PILOT_TOKEN: TOKEN });
    const res = await handler(mcpEvent({ authorization: undefined }));
    assert.equal(res.statusCode, 401);
    const challenge401 = res.headers["WWW-Authenticate"] ?? res.headers["www-authenticate"];
    assert.match(challenge401, /^Bearer/);
    assert.doesNotMatch(challenge401, /resource_metadata/);
  });

  test("플래그 값이 on이 아니면(예: 오타) 고정 토큰 경로로 남는다", async () => {
    const handler = createLambdaHandler({ ...MCP_ENV_BASE, REMOTE_HARNESS_PILOT_TOKEN: TOKEN, [OAUTH_FLAG_ENV]: "yes please" });
    const res = await handler(mcpEvent({ authorization: `Bearer ${TOKEN}` }));
    assert.equal(res.statusCode, 200);
  });
});

describe("MCP 인증 플래그 on: 401 헤더와 verifyAccess 연결 (RPL-448 §2)", () => {
  test("토큰이 없으면 401이고 WWW-Authenticate에 PRM URL이 들어 있다", async () => {
    const handler = createLambdaHandler(OAUTH_ENV, { verifyAccess: acceptingVerifier() });
    const res = await handler(mcpEvent({ authorization: undefined }));
    assert.equal(res.statusCode, 401);
    const header = res.headers["WWW-Authenticate"] ?? res.headers["www-authenticate"];
    assert.equal(header, `Bearer resource_metadata="${PRM_URL}"`);
  });

  test("검증에 실패한 토큰도 401과 PRM 헤더이며 사유를 넣지 않는다", async () => {
    const handler = createLambdaHandler(OAUTH_ENV, { verifyAccess: async () => ({ ok: false, status: 401, reason: "revoked" }) });
    const res = await handler(mcpEvent({ authorization: "Bearer opaque-token-xyz" }));
    assert.equal(res.statusCode, 401);
    assert.ok(!res.body.includes("revoked"));
    assert.match(res.headers["WWW-Authenticate"] ?? res.headers["www-authenticate"], /resource_metadata=/);
  });

  test("검증기가 저장소 오류(503)면 503 StorageUnavailable로 닫는다", async () => {
    const handler = createLambdaHandler(OAUTH_ENV, { verifyAccess: async () => ({ ok: false, status: 503, reason: "store_unavailable" }) });
    const res = await handler(mcpEvent({ authorization: "Bearer opaque-token-xyz" }));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, STORAGE_UNAVAILABLE);
  });

  test("검증된 토큰은 verifyAccess에 원문이 한 번 넘어가고, 검증된 accountId가 요청 컨텍스트로 간다", async () => {
    const seen = [];
    const contexts = [];
    const handler = createLambdaHandler(OAUTH_ENV, { verifyAccess: acceptingVerifier(seen), onAuthenticated: (auth) => contexts.push(auth) });
    const res = await handler(mcpEvent({ authorization: "Bearer opaque-token-xyz" }));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen, ["opaque-token-xyz"]);
    assert.equal(contexts[0].accountId, "acct-entry-1");
    assert.ok(!JSON.stringify(contexts).includes("opaque-token-xyz"), "토큰 원문은 컨텍스트에 넣지 않는다");
  });

  test("고정 토큰은 OAuth 모드에서 인증 수단이 아니다", async () => {
    const handler = createLambdaHandler({ ...OAUTH_ENV, REMOTE_HARNESS_PILOT_TOKEN: TOKEN }, { verifyAccess: async () => ({ ok: false, status: 401 }) });
    const res = await handler(mcpEvent({ authorization: `Bearer ${TOKEN}` }));
    assert.equal(res.statusCode, 401);
  });

  test("플래그를 켰는데 검증기나 PRM URL이 없으면 모든 요청을 500으로 닫는다", async () => {
    const noVerifier = createLambdaHandler(OAUTH_ENV, {});
    assert.equal((await noVerifier(mcpEvent({ authorization: `Bearer ${TOKEN}` }))).statusCode, 500);
    const noPrm = createLambdaHandler({ ...MCP_ENV_BASE, [OAUTH_FLAG_ENV]: "on" }, { verifyAccess: acceptingVerifier() });
    assert.equal((await noPrm(mcpEvent({ authorization: "Bearer x" }))).statusCode, 500);
  });
});

describe("MCP 인증 플래그 on: /revoke 경로와 로그 토큰 원문 (RPL-448 §1·§2)", () => {
  const PROBE_TOKEN = "test-only-opaque-log-probe-7f3a";

  function revokeEvent({ authorization = undefined } = {}) {
    const headers = { host: MCP_HOST, "content-type": "application/x-www-form-urlencoded" };
    if (authorization !== undefined) headers.authorization = authorization;
    return fnEvent({ method: "POST", rawPath: "/revoke", headers, body: `token=${PROBE_TOKEN}&token_type_hint=access_token`, sourceIp: "203.0.113.30" });
  }

  test("플래그가 ON이어도 MCP Lambda의 /revoke는 404이며 검증기를 호출하지 않는다", async () => {
    let calls = 0;
    const handler = createLambdaHandler(OAUTH_ENV, { verifyAccess: async (raw) => { calls += 1; return acceptingVerifier()(raw); } });
    const anonymous = await handler(revokeEvent());
    const withToken = await handler(revokeEvent({ authorization: `Bearer ${PROBE_TOKEN}` }));
    assert.equal(anonymous.statusCode, 404);
    assert.equal(withToken.statusCode, 404);
    assert.equal(calls, 0, "경로 검사가 인증보다 먼저다");
  });

  test("플래그가 ON일 때 요청 처리 중 console·stdout·stderr 출력에 토큰 원문이 없다", async () => {
    const captured = [];
    const sinks = ["log", "info", "warn", "error", "debug"].map((name) => {
      const original = console[name];
      console[name] = (...args) => { captured.push(args.map(String).join(" ")); };
      return () => { console[name] = original; };
    });
    const streams = ["stdout", "stderr"].map((name) => {
      const original = process[name].write;
      process[name].write = (chunk) => { captured.push(String(chunk)); return true; };
      return () => { process[name].write = original; };
    });
    try {
      const handler = createLambdaHandler(OAUTH_ENV, { verifyAccess: acceptingVerifier() });
      await handler(mcpEvent({ authorization: `Bearer ${PROBE_TOKEN}` }));
      await handler(mcpEvent({ authorization: `Bearer ${PROBE_TOKEN}-wrong` }));
      await handler(mcpEvent({ authorization: undefined }));
      await handler(revokeEvent({ authorization: `Bearer ${PROBE_TOKEN}` }));
      await handler(mcpEvent({ authorization: `Bearer ${PROBE_TOKEN}`, body: "{bad" }));
    } finally {
      for (const restore of [...sinks, ...streams]) restore();
    }
    const output = captured.join("\n");
    assert.equal(output.includes(PROBE_TOKEN), false, "토큰 원문이 어떤 출력에도 없어야 한다");
  });
});

// ---- MCP 호스트의 PRM 문서 (RPL-446 디렉터리 등록 1단계) ----

const MCP_PRM_PATH = "/.well-known/oauth-protected-resource";
const MCP_PRM_PATH_SUFFIXED = "/.well-known/oauth-protected-resource/mcp";
const MCP_PRM_ENV = { ...OAUTH_ENV, OAUTH_RESOURCE_ID: RESOURCE, OAUTH_ISSUER: ISSUER };

function mcpGetEvent({ rawPath, method = "GET", authorization = undefined } = {}) {
  const headers = { host: MCP_HOST };
  if (authorization !== undefined) headers.authorization = authorization;
  return fnEvent({ method, rawPath, headers, sourceIp: "203.0.113.31" });
}

describe("MCP 호스트 PRM 문서 (RPL-446)", () => {
  test("두 well-known 경로가 인증 없이 같은 PRM을 준다: resource는 MCP URL과 정확히 같다", async () => {
    const seen = [];
    const handler = createLambdaHandler(MCP_PRM_ENV, { verifyAccess: acceptingVerifier(seen) });
    const bodies = [];
    for (const rawPath of [MCP_PRM_PATH, MCP_PRM_PATH_SUFFIXED]) {
      const res = await handler(mcpGetEvent({ rawPath }));
      assert.equal(res.statusCode, 200, rawPath);
      assert.match(res.headers["Content-Type"] ?? res.headers["content-type"], /application\/json/);
      assert.equal(res.headers["Cache-Control"], "public, max-age=3600");
      const prm = JSON.parse(res.body);
      assert.equal(prm.resource, RESOURCE);
      assert.deepEqual(prm.authorization_servers, [ISSUER]);
      assert.deepEqual(prm.bearer_methods_supported, ["header"]);
      assert.deepEqual(prm.scopes_supported, ["mcp:read"]);
      bodies.push(res.body);
    }
    assert.equal(bodies[0], bodies[1]);
    assert.equal(seen.length, 0, "PRM 응답은 토큰 검증기를 부르지 않는다");
  });

  test("PRM 경로는 Authorization 헤더가 틀려도 200이다(인증 면제)", async () => {
    const handler = createLambdaHandler(MCP_PRM_ENV, { verifyAccess: acceptingVerifier() });
    const res = await handler(mcpGetEvent({ rawPath: MCP_PRM_PATH, authorization: "Bearer wrong-token" }));
    assert.equal(res.statusCode, 200);
  });

  test("다른 well-known 경로와 임의의 하위 경로는 404다", async () => {
    const handler = createLambdaHandler(MCP_PRM_ENV, { verifyAccess: acceptingVerifier() });
    for (const rawPath of ["/.well-known/oauth-authorization-server", `${MCP_PRM_PATH}/other`, `${MCP_PRM_PATH_SUFFIXED}/x`]) {
      const res = await handler(mcpGetEvent({ rawPath }));
      assert.equal(res.statusCode, 404, rawPath);
    }
  });

  test("PRM 경로는 GET만 받는다: POST와 HEAD는 405다", async () => {
    const handler = createLambdaHandler(MCP_PRM_ENV, { verifyAccess: acceptingVerifier() });
    for (const method of ["POST", "HEAD", "DELETE"]) {
      const res = await handler(mcpGetEvent({ rawPath: MCP_PRM_PATH, method }));
      assert.equal(res.statusCode, 405, method);
    }
  });

  test("PRM 경로도 허용 Host가 아니면 거부한다", async () => {
    const handler = createLambdaHandler(MCP_PRM_ENV, { verifyAccess: acceptingVerifier() });
    const res = await handler(fnEvent({ method: "GET", rawPath: MCP_PRM_PATH, headers: { host: "evil.example.test" }, sourceIp: "203.0.113.32" }));
    assert.equal(res.statusCode, 403);
  });

  test("401 챌린지는 바뀌지 않는다: resource_metadata는 기존 OAuth 호스트 주소를 가리킨다", async () => {
    const handler = createLambdaHandler(MCP_PRM_ENV, { verifyAccess: acceptingVerifier() });
    const res = await handler(mcpEvent({ authorization: undefined }));
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers["WWW-Authenticate"] ?? res.headers["www-authenticate"], `Bearer resource_metadata="${PRM_URL}"`);
  });

  test("OAUTH_ISSUER가 없거나 잘못되면 PRM은 404이고 401 챌린지는 그대로다", async () => {
    const verifyAccess = acceptingVerifier();
    const noIssuer = createLambdaHandler({ ...OAUTH_ENV, OAUTH_RESOURCE_ID: RESOURCE }, { verifyAccess });
    assert.equal((await noIssuer(mcpGetEvent({ rawPath: MCP_PRM_PATH }))).statusCode, 404);
    const badResource = createLambdaHandler({ ...MCP_PRM_ENV, OAUTH_RESOURCE_ID: `${RESOURCE}?x=1` }, { verifyAccess });
    assert.equal((await badResource(mcpGetEvent({ rawPath: MCP_PRM_PATH }))).statusCode, 404);
    for (const bad of [`${RESOURCE}?`, `${RESOURCE}#frag`, `${RESOURCE}?#`]) {
      const h = createLambdaHandler({ ...MCP_PRM_ENV, OAUTH_RESOURCE_ID: bad }, { verifyAccess });
      assert.equal((await h(mcpGetEvent({ rawPath: MCP_PRM_PATH }))).statusCode, 404, bad);
    }
    const res = await noIssuer(mcpEvent({ authorization: undefined }));
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers["WWW-Authenticate"] ?? res.headers["www-authenticate"], `Bearer resource_metadata="${PRM_URL}"`);
  });

  test("플래그가 꺼진 고정 토큰 경로에서는 PRM 경로가 기존처럼 404다", async () => {
    const handler = createLambdaHandler({ ...MCP_PRM_ENV, [OAUTH_FLAG_ENV]: "off", REMOTE_HARNESS_PILOT_TOKEN: "test-only-pilot-token-0123456789abcdef" });
    const res = await handler(mcpGetEvent({ rawPath: MCP_PRM_PATH }));
    assert.equal(res.statusCode, 404);
  });
});
