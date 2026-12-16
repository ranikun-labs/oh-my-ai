// oidc-provider + DynamoDB 어댑터 + 검증기 통합 테스트 (RPL-448). AWS를 호출하지 않는다(가짜 DynamoDB, 로컬 루프백 HTTP만 사용).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import Provider from "oidc-provider";
import { createDynamoAdapterFactory, createDynamoReadStore, ConsumeConflictError, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { createProviderConfig } from "../oauth/provider-config.mjs";
import { errors as providerErrors } from "oidc-provider";
import { loadProviderKeys } from "../oauth/keys.mjs";
import { createAccessVerifier } from "../oauth/verify-access.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const TABLE = "oauth-test-table";
const STATUS_TABLE = "account-status-test-table";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "rpl448-test-client";
const CLIENT_SECRET = crypto.randomBytes(16).toString("hex"); // 테스트 실행마다 새로 만드는 값
const REDIRECT = "https://claude.ai/api/mcp/auth_callback"; // RPL-448 §4 허용 목록
const ACCOUNT = "acct-test-1";
const now = () => Math.floor(Date.now() / 1000);

// 덤프 전체에서 원문 값이 키·속성·jti 어디에든 있는지 찾는다.
function findRawLeaks(raws) {
  const hits = [];
  for (const entry of ddb.dump()) {
    const text = JSON.stringify(entry);
    for (const raw of raws) if (text.includes(raw)) hits.push(`${entry.key}:${raw.slice(0, 4)}`);
  }
  return hits;
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");

function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: b64u(crypto.createHash("sha256").update(verifier).digest()) };
}

async function tokenRequest(base, form) {
  const auth = b64u(`${CLIENT_ID}:${CLIENT_SECRET}`);
  const res = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${auth}` },
    body: new URLSearchParams(form),
  });
  let body = null;
  try { body = await res.json(); } catch { /* 본문 없음 */ }
  return { status: res.status, body };
}

const ddb = createFakeDynamo();
const consentState = { on: false, calls: 0 };
const consent = {
  hasExplicitConsent: async () => { consentState.calls += 1; return consentState.on; },
  hasReusableConsent: async () => consentState.on,
};
let provider;
let server;
let base;
let verify;

before(async () => {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "test-provider-kid", alg: "ES256", use: "sig" };
  const keys = await loadProviderKeys({
    getParameter: async (name) => (name === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
  });
  const readStore = createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE });
  const adapterFor = createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now });
  const config = createProviderConfig({
    clients: [{
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: "client_secret_basic", scope: "mcp:read",
    }],
    resourceId: RESOURCE, keys, adapter: adapterFor, consent, accountStore: readStore,
  });
  provider = new Provider("http://localhost", config);
  server = http.createServer(provider.callback());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  provider.issuer = base;
  verify = createAccessVerifier({
    store: readStore,
    resourceId: RESOURCE, requiredScope: "mcp:read", now,
  });
  ddb.rawPut(STATUS_TABLE, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
});

after(() => server?.close());

async function mintCode({ accountId = ACCOUNT } = {}) {
  const grant = new provider.Grant({ clientId: CLIENT_ID, accountId });
  grant.addResourceScope(RESOURCE, "mcp:read");
  const grantId = await grant.save();
  const { verifier, challenge } = pkce();
  const code = new provider.AuthorizationCode({
    accountId, clientId: CLIENT_ID, grantId, redirectUri: REDIRECT, scope: "mcp:read",
    codeChallenge: challenge, codeChallengeMethod: "S256", resource: RESOURCE,
    sessionUid: "sess-" + crypto.randomUUID(),
  });
  const code_ = await code.save();
  return { code: code_, verifier, grantId };
}

async function exchange(form = {}) {
  const c = await mintCode();
  const r = await tokenRequest(base, {
    grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE, ...form,
  });
  return { ...r, code: c.code, grantId: c.grantId };
}

describe("OAuth 통합: 발급·저장 형태", () => {
  test("access 토큰은 Opaque이고 refresh는 명시 동의 없으면 발급되지 않는다", async () => {
    consentState.on = false;
    const r = await exchange();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.access_token && !r.body.access_token.includes("."), "access 토큰은 JWT 형식이 아니어야 한다");
    assert.equal(r.body.refresh_token, undefined, "동의 없는 grant에 refresh를 발급하면 안 된다");
    assert.equal(r.body.id_token, undefined, "ID Token을 발급하면 안 된다");
  });

  test("동의가 있으면 refresh를 발급한다", async () => {
    consentState.on = true;
    const r = await exchange();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.refresh_token, "동의된 grant에는 refresh를 발급해야 한다");
    consentState.on = false;
  });

  test("저장소 덤프에 원문 토큰·code·jti 값이 없다 (대조: 원문 키 항목은 같은 검사기가 검출)", async () => {
    consentState.on = true;
    const r = await exchange();
    consentState.on = false;
    const raws = [r.body.access_token, r.body.refresh_token, r.code].filter(Boolean);
    assert.deepEqual(findRawLeaks(raws), [], "원문이 저장소에 있다");
    // 대조 케이스: 원문을 키로 쓰는 잘못된 기록을 넣으면 같은 검사기가 잡아야 한다.
    ddb.rawPut(TABLE, { pk: `AccessToken#${r.body.access_token}`, kind: "mcp-access", payload: {} });
    assert.ok(findRawLeaks([r.body.access_token]).length > 0, "검사기가 원문 키를 잡지 못한다");
    ddb.rawDelete(TABLE, { pk: `AccessToken#${r.body.access_token}` });
    assert.deepEqual(findRawLeaks(raws), []);
  });

  test("해시 키로 조회되고 find는 원문 jti를 복원한다", async () => {
    consentState.on = false;
    const r = await exchange();
    const AT = provider.AccessToken;
    const found = await AT.find(r.body.access_token);
    assert.ok(found, "해시 키로 조회돼야 한다");
    assert.equal(found.jti, r.body.access_token);
    const raw = ddb.rawGet(TABLE, { pk: `AccessToken#${sha256Hex(r.body.access_token)}` });
    assert.ok(raw, "pk는 sha256(원문)이어야 한다");
    assert.equal(raw.kind, "mcp-access");
    assert.equal(raw.resource, RESOURCE);
  });
});

describe("OAuth 통합: refresh 회전·재사용·폐기", () => {
  test("회전 후 구 RT 재사용 시 grant와 파생 토큰이 모두 폐기되고 검증이 거부한다", async () => {
    consentState.on = true;
    const r0 = await exchange();
    consentState.on = false;
    const ok = await verify(r0.body.access_token);
    assert.equal(ok.ok, true, "발급 직후 검증은 통과해야 한다");

    const r1 = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.notEqual(r1.body.refresh_token, r0.body.refresh_token);

    const reuse = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(reuse.status, 400);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, true, "grant가 남아 있다");

    const after1 = await verify(r1.body.access_token);
    assert.equal(after1.ok, false);
    assert.equal(after1.status, 401);
    assert.equal((await verify(r0.body.access_token)).status, 401);
  });

  test("같은 RT를 동시에 소비하면 한 건만 성공하고 나머지는 grant를 폐기한다", async () => {
    consentState.on = true;
    const r0 = await exchange();
    consentState.on = false;
    const rtId = r0.body.refresh_token;
    const results = await Promise.allSettled([
      provider.RefreshToken.find(rtId).then((t) => t && t.consume()),
      provider.RefreshToken.find(rtId).then((t) => t && t.consume()),
    ]);
    const fulfilled = results.filter((x) => x.status === "fulfilled").length;
    const rejected = results.filter((x) => x.status === "rejected");
    assert.equal(fulfilled, 1, "동시 소비는 1건만 성공해야 한다");
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof ConsumeConflictError || rejected[0].reason?.name === "ConsumeConflictError");
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, true, "소비 경쟁에서 진 요청은 grant를 폐기해야 한다");
  });

  test("grant 폐기 후 access 검증은 401이다", async () => {
    consentState.on = false;
    const r0 = await exchange();
    assert.equal((await verify(r0.body.access_token)).ok, true);
    await provider.Grant.find(r0.grantId, { ignoreExpiration: true }).then((g) => g.destroy());
    const v = await verify(r0.body.access_token);
    assert.equal(v.ok, false);
    assert.equal(v.status, 401);
  });

  test("발급 후 계정이 SUSPENDED가 되면 검증은 401이다 (발급 시점에는 ACTIVE였음)", async () => {
    consentState.on = false;
    const acct = "acct-test-suspended";
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const c = await mintCode({ accountId: acct });
    const r = await tokenRequest(base, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await verify(r.body.access_token)).ok, true);
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "SUSPENDED" });
    const v = await verify(r.body.access_token);
    assert.deepEqual([v.ok, v.status], [false, 401]);
  });

  test("차단된 계정은 발급 자체가 거부된다", async () => {
    const acct = "acct-test-blocked";
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "SUSPENDED" });
    const c = await mintCode({ accountId: acct });
    const r = await tokenRequest(base, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE });
    assert.notEqual(r.status, 200);
    assert.equal(r.body?.access_token, undefined);
  });

  test("저장소 예외는 검증에서 503으로 닫힌다", async () => {
    consentState.on = false;
    const r0 = await exchange();
    const failing = createAccessVerifier({
      store: {
        getAccessRecord: async () => { throw new Error("ProvisionedThroughputExceeded"); },
        getGrant: async () => undefined,
        getAccountStatus: async () => undefined,
      },
      resourceId: RESOURCE, requiredScope: "mcp:read", now,
    });
    const v = await failing(r0.body.access_token);
    assert.deepEqual([v.ok, v.status], [false, 503]);
    assert.ok(!JSON.stringify(v).includes("Throughput"));
  });
});

describe("OAuth 통합: 서명 경로 금지", () => {
  test("openid 요청은 ID Token 없이 거부되거나 무시된다", async () => {
    const c = await mintCode();
    const r = await tokenRequest(base, {
      grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE, scope: "openid",
    });
    assert.equal(r.body?.id_token, undefined, "ID Token이 발급되면 안 된다");
  });

  test("openid 인가 요청은 invalid_scope로 거부된다", async () => {
    const { challenge } = pkce();
    const qs = new URLSearchParams({
      client_id: CLIENT_ID, response_type: "code", redirect_uri: REDIRECT, scope: "openid mcp:read",
      code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE, state: "s",
    });
    const res = await fetch(`${base}/authorize?${qs}`, { redirect: "manual" });
    const loc = res.headers.get("location") ?? "";
    assert.ok(loc.startsWith(REDIRECT), `리다이렉트 위치: ${loc.slice(0, 80)}`);
    assert.match(loc, /error=invalid_scope/);
  });

  test("discovery는 서명·사용자정보 엔드포인트를 광고하지 않는다 (openid는 광고되더라도 위 테스트가 거부를 확인)", async () => {
    const disco = await (await fetch(`${base}/.well-known/openid-configuration`)).json();
    assert.equal(disco.introspection_endpoint, undefined);
    assert.equal(disco.userinfo_endpoint, undefined);
  });
});

// ---- 리뷰 지적 회귀 테스트 (F1·F2·F3·F4·F7) ----

async function startProvider(clients, resourceId = RESOURCE) {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "regress-kid", alg: "ES256", use: "sig" };
  const keys = await loadProviderKeys({
    getParameter: async (name) => (name === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
  });
  const adapterFor = createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now });
  const readStore = createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE });
  const p = new Provider("http://localhost", createProviderConfig({
    clients, resourceId, keys, adapter: adapterFor, consent, accountStore: readStore,
  }));
  const srv = http.createServer(p.callback());
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  p.issuer = b;
  return { provider: p, server: srv, base: b, adapterFor };
}

describe("리뷰 회귀: scope 우회 차단 (F1)", () => {
  test("scope 없이 등록한 클라이언트도 openid 요청은 invalid_scope다", async () => {
    const noScope = { client_id: "noscope-client", client_secret: "x".repeat(20), redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_basic" };
    const env = await startProvider([noScope]);
    try {
      const { challenge } = pkce();
      const qs = new URLSearchParams({
        client_id: "noscope-client", response_type: "code", redirect_uri: REDIRECT, scope: "openid mcp:read",
        code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE, state: "s",
      });
      const res = await fetch(`${env.base}/authorize?${qs}`, { redirect: "manual" });
      const loc = res.headers.get("location") ?? "";
      assert.match(loc, /error=invalid_scope/, `위치: ${loc.slice(0, 100)}`);
    } finally {
      env.server.close();
    }
  });
});

describe("리뷰 회귀: 차단 해제 뒤 이전 토큰 거부 (F2)", () => {
  test("refresh: 발급 → 차단 → 해제 → 이전 RT는 invalid_grant이고 grant가 삭제된다", async () => {
    const acct = "acct-revoke-refresh";
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    consentState.on = true;
    const c = await mintCode({ accountId: acct });
    const r0 = await tokenRequest(base, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE });
    consentState.on = false;
    assert.equal(r0.status, 200, JSON.stringify(r0.body));
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "SUSPENDED", mcpRevokedAfter: now() });
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "ACTIVE", mcpRevokedAfter: now() });
    const r1 = await tokenRequest(base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 400, JSON.stringify(r1.body));
    assert.equal(r1.body?.error, "invalid_grant");
    assert.equal(r1.body?.access_token, undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${c.grantId}` })?.revoked, true, "grant가 삭제돼야 한다");
  });

  test("code 교환: 발급된 code → 차단 → 해제 → code 교환은 invalid_grant이고 grant가 삭제된다", async () => {
    const acct = "acct-revoke-code";
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const c = await mintCode({ accountId: acct });
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "SUSPENDED", mcpRevokedAfter: now() });
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "ACTIVE", mcpRevokedAfter: now() });
    const r = await tokenRequest(base, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body?.error, "invalid_grant");
    assert.equal(r.body?.access_token, undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${c.grantId}` })?.revoked, true, "grant가 삭제돼야 한다");
  });
});

describe("리뷰 회귀: 동시 RT 소비 응답 (F3)", () => {
  test("같은 RT로 /token을 동시에 2번 보내면 진 쪽 body가 invalid_grant다", async () => {
    const acct = "acct-race-rt";
    ddb.rawPut(STATUS_TABLE, { accountId: acct, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    consentState.on = true;
    const c = await mintCode({ accountId: acct });
    const r0 = await tokenRequest(base, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE });
    consentState.on = false;
    assert.equal(r0.status, 200);
    const [a, b2] = await Promise.all([
      tokenRequest(base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token }),
      tokenRequest(base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token }),
    ]);
    const statuses = [a.status, b2.status].sort();
    assert.deepEqual(statuses, [200, 400], JSON.stringify([a.body, b2.body]));
    const loser = a.status === 400 ? a : b2;
    assert.equal(loser.body?.error, "invalid_grant");
  });
});

describe("리뷰 회귀: 알 수 없는 resource (F7)", () => {
  test("등록되지 않은 resource 요청은 invalid_target이다", async () => {
    const c = await mintCode();
    const r = await tokenRequest(base, {
      grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: "https://unknown.example.test/mcp",
    });
    assert.notEqual(r.status, 200);
    assert.equal(r.body?.error, "invalid_target", JSON.stringify(r.body));
  });
});
