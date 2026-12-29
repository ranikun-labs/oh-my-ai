// 거절 사유 로그의 실제 판정 경로 테스트 (RPL-675 M3).
// 응답(상태·본문·헤더)이 로그 추가 전과 같은지, 사유 한 줄이 맞는 고정 코드인지, 같은 거절에 상세 줄이 두 번 나오지 않는지 확인한다.
// 가짜 저장소와 로컬 호출만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test, beforeEach } from "node:test";
import { createOAuthService } from "../oauth/handler.mjs";
import { createOAuthLambdaHandler } from "../oauth/lambda-entry.mjs";
import { createLambdaHandler, OAUTH_FLAG_ENV, PRM_URL_ENV } from "../src/lambda.mjs";
import { GRANT_ERROR_MESSAGES, MCP_TOKEN_EVENT, OAUTH_TOKEN_EVENT, grantErrorReasonCode, resetRefusalWindowForTest } from "../oauth/refusal-log.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const PRM_URL = "https://auth.example.test/.well-known/oauth-protected-resource";
const TABLE = "oauth-entry-test-table";
const STATUS_TABLE = "oauth-entry-status-table";
const CLIENT_ID = "rpl675-decision-client";
const MCP_HOST = "mcp.example.test";
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const SENTINEL_TOKEN = "sentinel-decision-token-7f3a9c";
const MCP_ENV = {
  REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST,
  XDG_CONFIG_HOME: "/nonexistent-refusal-decision-config",
  [OAUTH_FLAG_ENV]: "on",
  [PRM_URL_ENV]: PRM_URL,
};

/** 표준 오류 출력을 가로채 JSON 줄만 모은다. 응답 생성 함수가 끝날 때까지 기다린다. */
async function captureRefusalLines(fn) {
  const lines = [];
  const original = console.error;
  console.error = (line) => {
    try {
      lines.push(JSON.parse(String(line)));
    } catch {
      lines.push({ raw: true });
    }
  };
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    console.error = original;
  }
}

function mcpEvent({ authorization } = {}) {
  const headers = { host: MCP_HOST, "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (authorization !== undefined) headers.authorization = authorization;
  return {
    version: "2.0",
    rawPath: "/mcp",
    rawQueryString: "",
    headers,
    requestContext: { http: { method: "POST", path: "/mcp", sourceIp: "203.0.113.9" } },
    body: LIST_BODY,
    isBase64Encoded: false,
  };
}

function clientMeta() {
  return {
    client_id: CLIENT_ID,
    redirect_uris: [CLAUDE_CALLBACK_URI],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "mcp:read",
  };
}

async function buildEntry() {
  const ddb = createFakeDynamo();
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "decision-kid", alg: "ES256", use: "sig" };
  const service = await createOAuthService({
    getParameter: async (name) => (name === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
    issuer: ISSUER,
    clients: [clientMeta()],
    resourceId: RESOURCE,
    dynamo: { client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE },
    consent: { hasExplicitConsent: async () => false, hasReusableConsent: async () => false },
  });
  return createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE });
}

function tokenEvent(form) {
  return {
    version: "2.0",
    rawPath: "/token",
    rawQueryString: "",
    headers: { host: "auth.example.test", "content-type": "application/x-www-form-urlencoded" },
    requestContext: { http: { method: "POST", path: "/token", sourceIp: "203.0.113.5" } },
    body: form.toString(),
    isBase64Encoded: false,
  };
}

beforeEach(() => resetRefusalWindowForTest());

describe("MCP 판정 경로: 사유 한 줄과 401 응답 불변 (RPL-675 M3)", () => {
  test("토큰이 없으면 token_missing 한 줄이고 401 응답·WWW-Authenticate는 그대로다", async () => {
    const handler = createLambdaHandler(MCP_ENV, { verifyAccess: async () => assert.fail("토큰이 없으면 검증기를 부르지 않는다") });
    const { result: res, lines } = await captureRefusalLines(() => handler(mcpEvent({ authorization: undefined })));
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers["WWW-Authenticate"], `Bearer resource_metadata="${PRM_URL}"`);
    const mcp = lines.filter((l) => l.event === MCP_TOKEN_EVENT);
    assert.equal(mcp.length, 1);
    assert.equal(mcp[0].reason, "token_missing");
  });

  test("검증기 사유 'revoked'는 token_revoked 한 줄이고 응답은 401 그대로다", async () => {
    const handler = createLambdaHandler(MCP_ENV, { verifyAccess: async () => ({ ok: false, status: 401, reason: "revoked" }) });
    const { result: res, lines } = await captureRefusalLines(() => handler(mcpEvent({ authorization: `Bearer ${SENTINEL_TOKEN}` })));
    assert.equal(res.statusCode, 401);
    const mcp = lines.filter((l) => l.event === MCP_TOKEN_EVENT);
    assert.deepEqual(mcp.map((l) => l.reason), ["token_revoked"]);
  });

  test("계정 차단 이전 발급(revoked_by_account)은 account_cutoff 한 줄이다", async () => {
    const handler = createLambdaHandler(MCP_ENV, { verifyAccess: async () => ({ ok: false, status: 401, reason: "revoked_by_account" }) });
    const { lines } = await captureRefusalLines(() => handler(mcpEvent({ authorization: `Bearer ${SENTINEL_TOKEN}` })));
    assert.deepEqual(lines.filter((l) => l.event === MCP_TOKEN_EVENT).map((l) => l.reason), ["account_cutoff"]);
  });

  test("검증기 사유가 목록에 없으면 unknown이고 응답은 같다", async () => {
    const handler = createLambdaHandler(MCP_ENV, { verifyAccess: async () => ({ ok: false, status: 401, reason: "some_new_reason" }) });
    const { result: res, lines } = await captureRefusalLines(() => handler(mcpEvent({ authorization: `Bearer ${SENTINEL_TOKEN}` })));
    assert.equal(res.statusCode, 401);
    assert.deepEqual(lines.filter((l) => l.event === MCP_TOKEN_EVENT).map((l) => l.reason), ["unknown"]);
  });

  test("로그 줄에는 토큰 원문이 없다", async () => {
    const handler = createLambdaHandler(MCP_ENV, { verifyAccess: async () => ({ ok: false, status: 401, reason: "expired" }) });
    const { lines } = await captureRefusalLines(() => handler(mcpEvent({ authorization: `Bearer ${SENTINEL_TOKEN}` })));
    assert.equal(JSON.stringify(lines).includes(SENTINEL_TOKEN), false);
  });
});

describe("OAuth /token 판정 경로: 한 거절에 상세 줄 하나, 응답 불변 (RPL-675 M3)", () => {
  test("없는 갱신 토큰은 refresh_not_found 한 줄만 남고 응답은 400 invalid_grant다", async () => {
    const entry = await buildEntry();
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: SENTINEL_TOKEN, client_id: CLIENT_ID, resource: RESOURCE });
    const { result: res, lines } = await captureRefusalLines(() => entry(tokenEvent(form)));
    assert.equal(res.statusCode, 400);
    assert.equal(JSON.parse(res.body).error, "invalid_grant");
    const tokenLines = lines.filter((l) => l.event === OAUTH_TOKEN_EVENT);
    assert.deepEqual(tokenLines.map((l) => l.reason), ["refresh_not_found"]);
    assert.equal(lines.filter((l) => l.event === "oauth_http_refused").length, 1);
    assert.equal(JSON.stringify(lines).includes(SENTINEL_TOKEN), false);
  });

  test("잘못된 요청 형식(grant_type 없음)은 invalid_request_form 한 줄과 4xx 줄 하나만 남는다", async () => {
    const entry = await buildEntry();
    const form = new URLSearchParams({ client_id: CLIENT_ID });
    const { result: res, lines } = await captureRefusalLines(() => entry(tokenEvent(form)));
    assert.equal(res.statusCode, 400);
    assert.deepEqual(lines.filter((l) => l.event === OAUTH_TOKEN_EVENT).map((l) => l.reason), ["invalid_request_form"]);
    assert.equal(lines.filter((l) => l.event === "oauth_http_refused").length, 1);
  });
});

describe("라이브러리 거절 문구 표와 설치된 oidc-provider 문구의 일치 (RPL-675 M1)", () => {
  test("표의 모든 문구가 설치된 oidc-provider 소스에 그대로 있다", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const libDir = path.resolve(here, "..", "node_modules", "oidc-provider", "lib");
    const sources = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) walk(full);
        else if (name.endsWith(".js")) sources.push(fs.readFileSync(full, "utf8"));
      }
    };
    walk(libDir);
    const all = sources.join("\n");
    for (const message of Object.keys(GRANT_ERROR_MESSAGES)) {
      assert.ok(all.includes(message), `설치된 라이브러리에 없는 문구: ${message}`);
    }
  });

  test("grant.error 오류 객체는 고정 사유로만 바뀐다. 모르는 문구와 설명문은 unknown이다", () => {
    assert.equal(grantErrorReasonCode({ error_detail: "refresh token not found" }), "refresh_not_found");
    assert.equal(grantErrorReasonCode({ error_detail: "refresh token already used" }), "refresh_already_used");
    assert.equal(grantErrorReasonCode({ error_detail: "client mismatch" }), "client_mismatch");
    assert.equal(grantErrorReasonCode({ error_detail: `refresh token is expired ${SENTINEL_TOKEN}` }), "unknown");
    assert.equal(grantErrorReasonCode({ error: "invalid_request", error_detail: "x" }), "invalid_request_form");
    assert.equal(grantErrorReasonCode(undefined), "unknown");
  });
});
