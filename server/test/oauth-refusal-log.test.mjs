// 거절 사유 로그 시험. 사유 코드는 하나만 남고, 식별자가 없으며, 응답은 전과 같아야 한다.
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createLambdaHandler, OAUTH_FLAG_ENV, PRM_URL_ENV } from "../src/lambda.mjs";
import {
  accountReasonCode, httpRouteKind, HTTP_REFUSAL_EVENT, logHttpRefusal, logRefusal, mcpReasonCode, MCP_TOKEN_EVENT, OAUTH_TOKEN_EVENT, oauthErrorCode, REFUSAL_CODES, resetRefusalWindowForTest, SUPPRESSED_EVENT,
} from "../oauth/refusal-log.mjs";

const SENTINEL_TOKEN = "sentinel-token-value-0123456789";
const SENTINEL_ACCOUNT = "sentinel-account-id-9876";
const MCP_HOST = "mcp.example.test";
const PRM_URL = "https://auth.example.test/.well-known/oauth-protected-resource";
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const MCP_ENV = { REMOTE_HARNESS_ALLOWED_HOSTS: MCP_HOST, XDG_CONFIG_HOME: "/nonexistent-refusal-log-config", [OAUTH_FLAG_ENV]: "on", [PRM_URL_ENV]: PRM_URL };

afterEach(() => resetRefusalWindowForTest());

function capture(fn) {
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(String(line));
  return Promise.resolve().then(fn).finally(() => { console.error = original; }).then(() => lines);
}

function mcpEvent({ authorization } = {}) {
  const headers = { host: MCP_HOST, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
  if (authorization !== undefined) headers.authorization = authorization;
  return {
    version: "2.0", rawPath: "/mcp", rawQueryString: "", headers,
    requestContext: { http: { method: "POST", path: "/mcp", sourceIp: "203.0.113.20" } },
    body: LIST_BODY, isBase64Encoded: false,
  };
}

describe("사유 코드: 고정 목록", () => {
  test("MCP 검증기의 모든 거부 사유가 고정 코드 하나로 바뀐다", () => {
    const expected = {
      no_token: "token_missing", unknown_token: "token_unknown", revoked: "token_revoked", expired: "token_expired",
      insufficient_scope: "token_scope", wrong_kind: "token_mismatch", wrong_resource: "token_mismatch",
      no_issued_at: "token_invalid", no_account_id: "token_invalid", grant_missing: "grant_missing",
      grant_revoked: "grant_revoked", grant_expired: "grant_expired", grant_mismatch: "grant_mismatch",
      revoked_by_account: "account_cutoff", account_not_active: "account_not_active",
      dev_ai_access_not_granted: "account_access_not_granted", bad_revoked_after: "account_status_invalid",
    };
    for (const [reason, code] of Object.entries(expected)) assert.equal(mcpReasonCode(reason), code, reason);
  });

  test("모르는 사유와 빈 사유는 unknown이다. 추측 이름을 만들지 않는다", () => {
    assert.equal(mcpReasonCode("something_new"), "unknown");
    assert.equal(mcpReasonCode(undefined), "unknown");
    assert.equal(accountReasonCode("other"), "unknown");
  });

  test("계정 판정 사유 매핑", () => {
    assert.equal(accountReasonCode("revoked_by_account"), "account_cutoff");
    assert.equal(accountReasonCode("account_not_active"), "account_not_active");
    assert.equal(accountReasonCode("dev_ai_access_not_granted"), "account_access_not_granted");
    assert.equal(accountReasonCode("no_issued_at"), "account_status_invalid");
  });

  test("매핑이 내는 모든 값은 고정 목록에 있다", () => {
    const outputs = ["no_token", "unknown_token", "revoked", "expired", "insufficient_scope", "wrong_kind", "wrong_resource",
      "no_issued_at", "no_account_id", "grant_missing", "grant_revoked", "grant_expired", "grant_mismatch",
      "revoked_by_account", "account_not_active", "dev_ai_access_not_granted", "bad_revoked_after", "x"].map(mcpReasonCode);
    for (const code of outputs) assert.ok(REFUSAL_CODES.includes(code), code);
  });
});

describe("한 줄 형식", () => {
  test("사유 하나는 줄 하나이고, 사건 이름과 사유 코드만 들어 있다", async () => {
    const lines = await capture(() => logRefusal(OAUTH_TOKEN_EVENT, "refresh_already_used"));
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { level: "info", event: OAUTH_TOKEN_EVENT, reason: "refresh_already_used" });
  });

  test("고정 목록에 없는 코드는 unknown으로 남는다", async () => {
    const lines = await capture(() => logRefusal(MCP_TOKEN_EVENT, "made_up_code"));
    assert.equal(JSON.parse(lines[0]).reason, "unknown");
  });

  test("로그 쓰기가 실패해도 예외를 던지지 않는다", () => {
    assert.doesNotThrow(() => logRefusal(MCP_TOKEN_EVENT, "token_revoked", { log: () => { throw new Error("disk full"); } }));
    assert.doesNotThrow(() => logRefusal(MCP_TOKEN_EVENT, "token_revoked", { now: () => { throw new Error("clock"); } }));
  });

  test("익명 거절은 1분에 30줄까지, 넘치면 종류만 적은 생략 줄 하나를 쓰고, 다음 창에서 다시 남긴다", () => {
    const out = [];
    const log = (rec) => out.push(rec);
    for (let i = 0; i < 40; i += 1) logRefusal(MCP_TOKEN_EVENT, "token_missing", { log, now: () => 1_000 });
    assert.equal(out.filter((r) => r.event === MCP_TOKEN_EVENT).length, 30);
    const notices = out.filter((r) => r.event === SUPPRESSED_EVENT);
    assert.deepEqual(notices, [{ level: "info", event: SUPPRESSED_EVENT, kind: "anon" }]);
    for (let i = 0; i < 5; i += 1) logRefusal(MCP_TOKEN_EVENT, "token_missing", { log, now: () => 62_000 });
    assert.equal(out.filter((r) => r.event === MCP_TOKEN_EVENT).length, 35);
    assert.equal(out.filter((r) => r.event === SUPPRESSED_EVENT).length, 1);
  });

  test("토큰 거절은 익명 요청이 한도를 먹어도 따로 60줄까지 남는다", () => {
    const out = [];
    const log = (rec) => out.push(rec);
    for (let i = 0; i < 40; i += 1) logRefusal(MCP_TOKEN_EVENT, "token_missing", { log, now: () => 1_000 });
    for (let i = 0; i < 70; i += 1) logRefusal(MCP_TOKEN_EVENT, "token_revoked", { log, now: () => 1_000 });
    assert.equal(out.filter((r) => r.reason === "token_revoked").length, 60);
    assert.deepEqual(out.filter((r) => r.event === SUPPRESSED_EVENT).map((r) => r.kind), ["anon", "token"]);
  });
});

describe("한도 구분", () => {
  for (const [event, reason] of [[OAUTH_TOKEN_EVENT, "refresh_not_found"], [OAUTH_TOKEN_EVENT, "code_not_found"], [MCP_TOKEN_EVENT, "token_unknown"]]) {
    test(`${reason}는 익명 한도로 세고 토큰 거절 한도를 쓰지 않는다`, () => {
      const out = [];
      const opts = { log: (rec) => out.push(rec), now: () => 1_000 };
      for (let i = 0; i < 70; i += 1) logRefusal(event, reason, opts);
      for (let i = 0; i < 60; i += 1) logRefusal(OAUTH_TOKEN_EVENT, "refresh_already_used", opts);
      assert.equal(out.filter((r) => r.reason === reason).length, 30);
      assert.equal(out.filter((r) => r.reason === "refresh_already_used").length, 60);
      assert.deepEqual(out.filter((r) => r.event === SUPPRESSED_EVENT).map((r) => r.kind), ["anon"]);
    });
  }
});

describe("MCP 401: 사유마다 코드 하나, 응답은 그대로", () => {
  const cases = [
    ["unknown_token", "token_unknown"],
    ["revoked", "token_revoked"],
    ["expired", "token_expired"],
    ["grant_revoked", "grant_revoked"],
    ["revoked_by_account", "account_cutoff"],
    ["dev_ai_access_not_granted", "account_access_not_granted"],
  ];
  for (const [reason, code] of cases) {
    test(`검증기 사유 ${reason} → 코드 ${code} 한 줄`, async () => {
      const run = createLambdaHandler(MCP_ENV, { verifyAccess: async () => ({ ok: false, status: 401, reason }) });
      let res;
      const lines = await capture(async () => { res = await run(mcpEvent({ authorization: `Bearer ${SENTINEL_TOKEN}` })); });
      assert.equal(res.statusCode, 401);
      assert.equal(JSON.parse(res.body).error.code, -32001);
      assert.ok(res.headers["WWW-Authenticate"].startsWith("Bearer resource_metadata="));
      const refusal = lines.filter((l) => l.includes(MCP_TOKEN_EVENT));
      assert.equal(refusal.length, 1, lines.join("\n"));
      assert.deepEqual(JSON.parse(refusal[0]), { level: "info", event: MCP_TOKEN_EVENT, reason: code });
    });
  }

  test("토큰이 없으면 token_missing 한 줄이고, 응답은 401 그대로다", async () => {
    const run = createLambdaHandler(MCP_ENV, { verifyAccess: async () => { throw new Error("must not be called"); } });
    let res;
    const lines = await capture(async () => { res = await run(mcpEvent()); });
    assert.equal(res.statusCode, 401);
    assert.equal(lines.filter((l) => l.includes(MCP_TOKEN_EVENT)).length, 1);
    assert.equal(JSON.parse(lines.find((l) => l.includes(MCP_TOKEN_EVENT))).reason, "token_missing");
  });

  test("저장소 오류(503)는 거절이 아니므로 사유 줄을 남기지 않는다", async () => {
    const run = createLambdaHandler(MCP_ENV, { verifyAccess: async () => ({ ok: false, status: 503, reason: "store_unavailable" }) });
    let res;
    const lines = await capture(async () => { res = await run(mcpEvent({ authorization: `Bearer ${SENTINEL_TOKEN}` })); });
    assert.equal(res.statusCode, 503);
    assert.equal(lines.filter((l) => l.includes(MCP_TOKEN_EVENT)).length, 0);
  });

  test("로그 출력이 실패해도 응답은 같다", async () => {
    const run = createLambdaHandler(MCP_ENV, { verifyAccess: async () => ({ ok: false, status: 401, reason: "revoked" }) });
    const original = console.error;
    console.error = () => { throw new Error("log sink down"); };
    let res;
    try { res = await run(mcpEvent({ authorization: `Bearer ${SENTINEL_TOKEN}` })); } finally { console.error = original; }
    assert.equal(res.statusCode, 401);
    assert.equal(JSON.parse(res.body).error.code, -32001);
  });

  test("로그에는 토큰, 계정 식별자, 요청 본문이 없다", async () => {
    const run = createLambdaHandler(MCP_ENV, { verifyAccess: async () => ({ ok: false, status: 401, reason: "revoked", accountId: SENTINEL_ACCOUNT }) });
    const lines = await capture(() => run(mcpEvent({ authorization: `Bearer ${SENTINEL_TOKEN}` })));
    const text = lines.join("\n");
    assert.equal(text.includes(SENTINEL_TOKEN), false);
    assert.equal(text.includes(SENTINEL_ACCOUNT), false);
    assert.equal(text.includes("tools/list"), false);
  });
});

describe("OAuth 4xx 한 줄", () => {
  test("경로 종류는 고정 목록이고, 경로 원문은 내지 않는다", () => {
    assert.equal(httpRouteKind("/token"), "token");
    assert.equal(httpRouteKind("/authorize"), "authorize");
    assert.equal(httpRouteKind("/.well-known/oauth-protected-resource"), "metadata");
    assert.equal(httpRouteKind("/interaction/abc"), "interaction");
    assert.equal(httpRouteKind("/disconnect/start"), "disconnect");
    assert.equal(httpRouteKind("/no/such/path/secret-1"), "other");
  });

  test("오류 코드는 고정 목록만 남기고, 설명문과 모르는 값은 unknown이다", () => {
    assert.equal(oauthErrorCode('{"error":"invalid_grant","error_description":"refresh token not found"}'), "invalid_grant");
    assert.equal(oauthErrorCode('{"error":"made_up","error_description":"x"}'), "unknown");
    assert.equal(oauthErrorCode("<html>not json</html>"), "unknown");
    assert.equal(oauthErrorCode(undefined), "unknown");
  });

  test("4xx만 한 줄을 남기고, 2xx와 5xx는 남기지 않는다", async () => {
    const out = [];
    const log = (rec) => out.push(rec);
    logHttpRefusal(200, "/token", "{}", { log, now: () => 0 });
    logHttpRefusal(503, "/token", "{}", { log, now: () => 0 });
    logHttpRefusal(400, "/token", '{"error":"invalid_grant"}', { log, now: () => 0 });
    assert.deepEqual(out, [{ level: "info", event: HTTP_REFUSAL_EVENT, status: 400, route: "token", error: "invalid_grant" }]);
  });

  test("한 줄에 경로 원문, 설명문, 토큰이 없다", async () => {
    const lines = await capture(() => logHttpRefusal(401, "/token/" + SENTINEL_TOKEN, '{"error":"invalid_token","error_description":"' + SENTINEL_ACCOUNT + '"}'));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].includes(SENTINEL_TOKEN), false);
    assert.equal(lines[0].includes(SENTINEL_ACCOUNT), false);
    assert.equal(JSON.parse(lines[0]).route, "other");
  });

  test("로그 실패는 던지지 않는다", () => {
    assert.doesNotThrow(() => logHttpRefusal(400, "/token", "{}", { log: () => { throw new Error("sink"); } }));
  });
});
