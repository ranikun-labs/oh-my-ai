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
import { GRANT_ERROR_MESSAGES, LABELLED_GRANT_ERROR_MESSAGES, MCP_TOKEN_EVENT, OAUTH_TOKEN_EVENT, grantErrorReasonCode, resetRefusalWindowForTest } from "../oauth/refusal-log.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { pkFor } from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const PRM_URL = "https://auth.example.test/.well-known/oauth-protected-resource";
const TABLE = "oauth-entry-test-table";
const STATUS_TABLE = "oauth-entry-status-table";
const CLIENT_ID = "rpl675-decision-client";
const MCP_HOST = "mcp.example.test";
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const OTHER_CLIENT_ID = "rpl675-other-client";
const ACCOUNT = "sentinel-flow-account-51d2";
const DAY_MS = 86_400_000;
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

function clientMeta(clientId = CLIENT_ID) {
  return {
    client_id: clientId,
    redirect_uris: [CLAUDE_CALLBACK_URI],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "mcp:read",
  };
}

async function buildFixture({ consented = false } = {}) {
  const ddb = createFakeDynamo();
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "decision-kid", alg: "ES256", use: "sig" };
  const service = await createOAuthService({
    getParameter: async (name) => (name === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
    issuer: ISSUER,
    clients: [clientMeta(), clientMeta(OTHER_CLIENT_ID)],
    resourceId: RESOURCE,
    dynamo: { client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE },
    consent: { hasExplicitConsent: async () => consented, hasReusableConsent: async () => consented },
  });
  return { ddb, provider: service.provider, entry: createOAuthLambdaHandler({ service, issuer: ISSUER, resourceId: RESOURCE }) };
}

const buildEntry = async () => (await buildFixture()).entry;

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
    assert.ok(all.includes("'authorization code'"));
    for (const message of Object.keys(LABELLED_GRANT_ERROR_MESSAGES)) {
      const template = message.replace("authorization code", "${label}");
      assert.ok(all.includes(template), `설치된 라이브러리에 없는 문구 틀: ${template}`);
    }
  });

  test("grant.error 오류 객체는 고정 사유로만 바뀐다. 모르는 문구와 설명문은 unknown이다", () => {
    assert.equal(grantErrorReasonCode({ error_detail: "refresh token not found" }), "refresh_not_found");
    assert.equal(grantErrorReasonCode({ error_detail: "refresh token already used" }), "refresh_already_used");
    assert.equal(grantErrorReasonCode({ error_detail: "client mismatch" }), "client_mismatch");
    assert.equal(grantErrorReasonCode({ error_detail: `refresh token is expired ${SENTINEL_TOKEN}` }), "unknown");
    assert.equal(grantErrorReasonCode({ error: "invalid_request", error_detail: "x" }), "invalid_request_form");
    assert.equal(grantErrorReasonCode({ error: "invalid_target" }), "resource_mismatch");
    assert.equal(grantErrorReasonCode({ error: "invalid_scope" }), "scope_mismatch");
    assert.equal(grantErrorReasonCode({ error: "invalid_grant" }), "unknown");
    assert.equal(grantErrorReasonCode({ error: "constructor" }), "unknown");
    assert.equal(grantErrorReasonCode(undefined), "unknown");
  });
});

/** 코드 발급부터 갱신까지 실제 진입점과 가짜 저장소로 돈다. 시계는 Date.now를 옮긴다(라이브러리와 서버가 같은 시계를 본다). */
async function openFlow(t) {
  const { ddb, provider, entry } = await buildFixture({ consented: true });
  const setAccount = (row) => ddb.rawPut(STATUS_TABLE, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED", ...row });
  setAccount({});
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);

  const post = (form) => entry(tokenEvent(new URLSearchParams(form)));
  const mintCode = async () => {
    const grant = new provider.Grant({ clientId: CLIENT_ID, accountId: ACCOUNT });
    grant.addResourceScope(RESOURCE, "mcp:read");
    const grantId = await grant.save();
    const verifier = crypto.randomBytes(32).toString("base64url");
    const code = await new provider.AuthorizationCode({
      accountId: ACCOUNT, clientId: CLIENT_ID, grantId, redirectUri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
      codeChallenge: crypto.createHash("sha256").update(verifier).digest("base64url"), codeChallengeMethod: "S256",
      resource: RESOURCE, sessionUid: `sess-${crypto.randomUUID()}`,
    }).save();
    return { grantId, form: { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, resource: RESOURCE, client_id: CLIENT_ID } };
  };
  const refreshTokenOf = (res) => {
    assert.equal(res.statusCode, 200, res.body);
    const token = JSON.parse(res.body).refresh_token;
    assert.ok(token);
    return token;
  };
  const connect = async () => {
    const { grantId, form } = await mintCode();
    return { grantId, form, token: refreshTokenOf(await post(form)) };
  };
  const refresh = (token, extra = {}) => post({ grant_type: "refresh_token", refresh_token: token, client_id: CLIENT_ID, resource: RESOURCE, ...extra });
  const rowKey = (token) => ({ pk: pkFor("RefreshToken", token) });
  return {
    ddb, post, mintCode, connect, refresh, refreshTokenOf, setAccount,
    advanceDays: (days) => { offset += days * DAY_MS; },
    row: (token) => ddb.rawGet(TABLE, rowKey(token)),
    putRow: (row) => ddb.rawPut(TABLE, row),
    dropRow: (token) => ddb.rawDelete(TABLE, rowKey(token)),
    grantRevoked: (grantId) => ddb.rawGet(TABLE, { pk: pkFor("Grant", grantId) })?.revoked !== undefined,
    /** 다음 트랜잭션 직전에 한 번만 저장소를 바꾼다(다른 요청이 먼저 끝난 상황). */
    beforeNextTransaction: (change) => {
      ddb.client.hook = (name) => {
        if (name !== commands.TransactWriteCommand.name) return;
        ddb.client.hook = null;
        change();
      };
    },
  };
}

/** 거절 하나: 기존 응답(상태·오류 코드)과 사유 한 줄, 4xx 한 줄, 식별자 없음을 함께 확인한다. */
async function expectRefusal(run, reason, { error = "invalid_grant", secrets = [] } = {}) {
  const { result: res, lines } = await captureRefusalLines(run);
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(JSON.parse(res.body).error, error);
  assert.deepEqual(lines, [
    { level: "info", event: OAUTH_TOKEN_EVENT, reason },
    { level: "info", event: "oauth_http_refused", status: 400, route: "token", error },
  ]);
  const text = JSON.stringify(lines);
  for (const secret of [ACCOUNT, CLIENT_ID, ...secrets]) assert.equal(text.includes(secret), false);
}

describe("코드 교환부터 갱신까지: 상황별 사유 코드와 기존 응답 (RPL-675 N2)", () => {
  test("정상 교환과 정상 갱신은 200이고 거절 줄이 없다", async (t) => {
    const f = await openFlow(t);
    const { lines } = await captureRefusalLines(async () => f.refreshTokenOf(await f.refresh((await f.connect()).token)));
    assert.deepEqual(lines, []);
  });

  test("이미 쓴 갱신 토큰은 refresh_already_used, 그 뒤 함께 지워진 새 토큰은 refresh_not_found다", async (t) => {
    const f = await openFlow(t);
    const { token, grantId } = await f.connect();
    const next = f.refreshTokenOf(await f.refresh(token));
    await expectRefusal(() => f.refresh(token), "refresh_already_used", { secrets: [token, grantId] });
    assert.equal(f.grantRevoked(grantId), true);
    await expectRefusal(() => f.refresh(next), "refresh_not_found", { secrets: [next, grantId] });
  });

  test("같은 갱신 토큰의 동시 요청은 둘 다 성공하지 않고, 거절마다 사유 한 줄이 남는다", async (t) => {
    const f = await openFlow(t);
    const { token, grantId } = await f.connect();
    const { result, lines } = await captureRefusalLines(() => Promise.all([f.refresh(token), f.refresh(token)]));
    const refused = result.filter((r) => r.statusCode !== 200);
    assert.ok(refused.length >= 1);
    for (const r of refused) assert.deepEqual([r.statusCode, JSON.parse(r.body).error], [400, "invalid_grant"]);
    // 먼저 저장한 요청도 응답 전에 연결이 폐기되면 grant_revoked로 끝난다(기존 동작).
    const reasons = lines.filter((l) => l.event === OAUTH_TOKEN_EVENT).map((l) => l.reason).sort();
    assert.deepEqual(reasons, refused.length === 2 ? ["grant_revoked", "refresh_already_used"] : ["refresh_already_used"]);
    assert.equal(f.grantRevoked(grantId), true);
    assert.equal(JSON.stringify(lines).includes(token), false);
  });

  test("30일 넘게 쓰지 않은 토큰은 refresh_expired_idle이다", async (t) => {
    const f = await openFlow(t);
    const { token, grantId } = await f.connect();
    f.advanceDays(31);
    await expectRefusal(() => f.refresh(token), "refresh_expired_idle", { secrets: [token] });
    assert.equal(f.grantRevoked(grantId), true);
  });

  test("계속 갱신해도 90일이 지나면 거절된다: 연결 기록이 먼저 끝나면 grant_expired, 남아 있으면 refresh_expired_absolute다", async (t) => {
    const f = await openFlow(t);
    let { token, grantId } = await f.connect();
    for (let i = 0; i < 4; i += 1) {
      f.advanceDays(22);
      token = f.refreshTokenOf(await f.refresh(token));
    }
    f.advanceDays(3);
    await expectRefusal(() => f.refresh(token), "grant_expired", { secrets: [token] });
    const row = f.ddb.rawGet(TABLE, { pk: pkFor("Grant", grantId) });
    f.putRow({ ...row, payload: { ...row.payload, exp: row.payload.exp + 30 * 86_400 } });
    await expectRefusal(() => f.refresh(token), "refresh_expired_absolute", { secrets: [token] });
    assert.equal(f.grantRevoked(grantId), true);
  });

  for (const [name, change, reason] of [
    ["정지된 계정", { accountStatus: "SUSPENDED" }, "account_not_active"],
    ["접근 권한이 없는 계정", { devAiAccess: "NONE" }, "account_access_not_granted"],
    ["차단 시각 이전에 발급된 토큰", { mcpRevokedAfter: 4_102_444_800 }, "account_cutoff"],
  ]) {
    test(`${name}은 ${reason}다`, async (t) => {
      const f = await openFlow(t);
      const { token, grantId } = await f.connect();
      f.setAccount(change);
      await expectRefusal(() => f.refresh(token), reason, { secrets: [token] });
      assert.equal(f.grantRevoked(grantId), true);
    });
  }

  test("대상·범위·클라이언트 불일치와 없는 토큰은 서로 다른 코드다", async (t) => {
    const f = await openFlow(t);
    const { token } = await f.connect();
    const otherResource = "https://other.example.test/mcp";
    await expectRefusal(() => f.refresh(token, { resource: otherResource }), "resource_mismatch", { error: "invalid_target", secrets: [token, otherResource] });
    await expectRefusal(() => f.refresh(token, { scope: "mcp:read extra:scope" }), "scope_mismatch", { error: "invalid_scope", secrets: [token, "extra:scope"] });
    await expectRefusal(() => f.refresh(token, { client_id: OTHER_CLIENT_ID }), "client_mismatch", { secrets: [token, OTHER_CLIENT_ID] });
    await expectRefusal(() => f.refresh(SENTINEL_TOKEN), "refresh_not_found", { secrets: [SENTINEL_TOKEN] });
  });

  test("인가 코드: 없는 코드·검증값 불일치·만료·다시 쓴 코드는 서로 다른 코드다", async (t) => {
    const f = await openFlow(t);
    const { form } = await f.mintCode();
    await expectRefusal(() => f.post({ ...form, code: SENTINEL_TOKEN }), "code_not_found", { secrets: [SENTINEL_TOKEN] });
    await expectRefusal(() => f.post({ ...form, code_verifier: "x".repeat(43) }), "pkce_mismatch", { secrets: [form.code] });
    f.refreshTokenOf(await f.post(form));
    await expectRefusal(() => f.post(form), "code_already_used", { secrets: [form.code] });
    const late = (await f.mintCode()).form;
    f.advanceDays(1);
    await expectRefusal(() => f.post(late), "code_expired", { secrets: [late.code] });
  });

  test("같은 인가 코드의 동시 교환은 하나만 200이고 나머지는 authorization_code_not_usable이다", async (t) => {
    const f = await openFlow(t);
    const { form } = await f.mintCode();
    const { result, lines } = await captureRefusalLines(() => Promise.all([f.post(form), f.post(form)]));
    assert.deepEqual(result.map((r) => r.statusCode).sort(), [200, 400]);
    assert.equal(JSON.parse(result.find((r) => r.statusCode === 400).body).error, "invalid_grant");
    assert.deepEqual(lines.filter((l) => l.event === OAUTH_TOKEN_EVENT).map((l) => l.reason), ["authorization_code_not_usable"]);
  });
});

describe("갱신 저장 단계의 거절: 저장소 상태마다 사유 코드 하나 (RPL-675 N2)", () => {
  const cases = [
    ["사슬 표식이 없는 이전 형식의 토큰", "refresh_unchained_legacy", false, (f, { token }) => {
      const { chain, ...rest } = f.row(token);
      assert.ok(chain);
      f.putRow(rest);
    }],
    ["저장 직전에 삭제된 토큰", "refresh_absent", false, (f, { token }) => f.beforeNextTransaction(() => f.dropRow(token))],
    ["폐기가 진행 중이고 이미 소비된 것으로 판정되지 않은 토큰", "refresh_revoke_pending", false, (f, { token }) => {
      f.putRow({ ...f.row(token), revokeRequested: 1 });
      f.ddb.client.txReasonsNext = () => ["ConditionalCheckFailed"];
    }],
    ["저장 충돌의 원인이 판별되지 않은 토큰", "refresh_not_usable", true, (f) => {
      f.ddb.client.txReasonsNext = () => ["ConditionalCheckFailed"];
    }],
    ["폐기된 사슬의 토큰", "refresh_chain_revoked", false, (f, { token }) => {
      f.putRow({ pk: pkFor("RevokedChain", f.row(token).chain) });
    }],
    ["연결이 이미 폐기된 토큰", "grant_missing", true, (f, { grantId }) => {
      f.putRow({ ...f.ddb.rawGet(TABLE, { pk: pkFor("Grant", grantId) }), revoked: 1 });
    }],
    ["저장 직전에 연결이 폐기된 토큰", "grant_revoked", true, (f, { grantId }) => f.beforeNextTransaction(() => {
      f.putRow({ ...f.ddb.rawGet(TABLE, { pk: pkFor("Grant", grantId) }), revoked: 1 });
    })],
  ];
  for (const [name, reason, revoked, arrange] of cases) {
    test(`${name}은 ${reason}이다`, async (t) => {
      const f = await openFlow(t);
      const connection = await f.connect();
      arrange(f, connection);
      await expectRefusal(() => f.refresh(connection.token), reason, { secrets: [connection.token, connection.grantId] });
      assert.equal(f.grantRevoked(connection.grantId), revoked, "연결 폐기 여부는 기존과 같다");
    });
  }

  test("저장소 스로틀은 503이고 거절 사유 줄을 남기지 않는다", async (t) => {
    const f = await openFlow(t);
    const { token } = await f.connect();
    f.ddb.client.txThrottleNext = 1;
    const { result: res, lines } = await captureRefusalLines(() => f.refresh(token));
    assert.equal(res.statusCode, 503);
    assert.deepEqual(lines.filter((l) => l.event === OAUTH_TOKEN_EVENT), []);
  });
});
