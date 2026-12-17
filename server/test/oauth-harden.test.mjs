// RPL-448 보안 보완 테스트 (a~h). 가짜 DynamoDB와 실제 oidc-provider만 쓴다. AWS를 호출하지 않는다.
// 모듈은 네임스페이스로 가져온다. 수정 전에는 해당 함수가 없어 개별 테스트가 FAIL하고, 파일 전체는 로드된다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, describe, test } from "node:test";
import Provider, { errors as providerErrors } from "oidc-provider";
import * as adapterMod from "../oauth/dynamo-adapter.mjs";
import * as configMod from "../oauth/provider-config.mjs";
import * as keysMod from "../oauth/keys.mjs";
import * as verifyMod from "../oauth/verify-access.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const TABLE = "harden-test-table";
const STATUS_TABLE = "harden-status-table";
const RESOURCE = "https://mcp.example.test/mcp";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback"; // RPL-448 §4 허용 목록
const DAY = 24 * 60 * 60;
const CLIENT_ID = "harden-client";
const CLIENT_SECRET = crypto.randomBytes(16).toString("hex");
const now = () => Math.floor(Date.now() / 1000);
const b64u = (buf) => Buffer.from(buf).toString("base64url");

function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: b64u(crypto.createHash("sha256").update(verifier).digest()) };
}

async function loadedKeys() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "harden-kid", alg: "ES256", use: "sig" };
  return keysMod.loadProviderKeys({
    getParameter: async (n) => (n === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
  });
}

const staticClient = {
  client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uris: [REDIRECT],
  grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_basic",
};

const servers = [];
after(() => servers.forEach((s) => s.close()));

async function startProvider({ ddb, gsiLag = 0, consentOn = true, clients = [staticClient], wrap = true, now: clock = now } = {}) {
  const keys = await loadedKeys();
  const adapterFor = adapterMod.createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now: clock });
  const readStore = adapterMod.createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE });
  const consent = { hasExplicitConsent: async () => consentOn, hasReusableConsent: async () => consentOn };
  const config = configMod.createProviderConfig({
    clients, resourceId: RESOURCE, keys, adapter: adapterFor, consent, accountStore: readStore, now: clock,
  });
  const p = new Provider("http://localhost", config);
  const cb = p.callback();
  const srv = http.createServer(wrap ? (q, s) => adapterMod.runInRotationScope(() => cb(q, s)) : cb);
  servers.push(srv);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  p.issuer = `http://127.0.0.1:${srv.address().port}`;
  return { provider: p, base: p.issuer, adapterFor, readStore, gsiLag };
}

async function mint(env, { accountId = "acct-h", grantScope = "mcp:read" } = {}) {
  const grant = new env.provider.Grant({ clientId: CLIENT_ID, accountId });
  grant.addResourceScope(RESOURCE, grantScope);
  const grantId = await grant.save();
  const { verifier, challenge } = pkce();
  const code = new env.provider.AuthorizationCode({
    accountId, clientId: CLIENT_ID, grantId, redirectUri: REDIRECT, scope: grantScope,
    codeChallenge: challenge, codeChallengeMethod: "S256", resource: RESOURCE, sessionUid: "s-" + crypto.randomUUID(),
  });
  return { code: await code.save(), verifier, grantId };
}

async function token(base, form) {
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

async function codeExchange(env, acct = "acct-h") {
  const c = await mint(env, { accountId: acct });
  const r = await token(env.base, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE });
  return { ...r, grantId: c.grantId };
}

// ---------- a. Refresh 수명 ----------
describe("a. refresh 수명: 유휴 30일 · 절대 90일(iiat) · 회전 시 TTL 연장 금지", () => {
  test("회전된 RT의 만료는 iiat + 90일을 넘지 않는다 (수정 전 FAIL: 회전마다 90일로 재설정)", async () => {
    const ddb = createFakeDynamo();
    const adapter = adapterMod.createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now })("RefreshToken");
    const iiat = now() - 80 * DAY;
    ddb.rawPut(TABLE, { pk: "Grant#g-x", accountId: "a", clientId: CLIENT_ID, expiresAt: now() + 90 * DAY });
    await adapter.upsert("rt-new-1", { jti: "rt-new-1", grantId: "g-x", iiat, accountId: "a", clientId: CLIENT_ID }, 90 * DAY);
    const rec = ddb.rawGet(TABLE, { pk: `RefreshToken#${adapterMod.sha256Hex("rt-new-1")}` });
    assert.ok(rec.expiresAt <= iiat + 90 * DAY, `expiresAt=${rec.expiresAt} > iiat+90d=${iiat + 90 * DAY}`);
  });

  test("유휴 30일이 지난 RT는 회전 없이 거부되고 grant가 폐기된다 (수정 전 FAIL: 거부 없음)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    const cfg = env.provider.configuration?.findAccount ? null : null; void cfg;
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const findAccount = configMod.createProviderConfig({
      clients: [staticClient], resourceId: RESOURCE, keys: await loadedKeys(),
      adapter: env.adapterFor, consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore: env.readStore, now,
    }).findAccount;
    const source = { grantId: "g-idle", iat: now() - 31 * DAY, iiat: now() - 31 * DAY, accountId: "acct-h" };
    let threw = null;
    try { await findAccount({}, "acct-h", source); } catch (e) { threw = e; }
    assert.ok(threw instanceof providerErrors.InvalidGrant, "유휴 만료는 invalid_grant여야 한다");
  });

  test("iiat 기준 절대 90일을 넘은 RT는 회전 시점과 무관하게 거부된다 (수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const findAccount = configMod.createProviderConfig({
      clients: [staticClient], resourceId: RESOURCE, keys: await loadedKeys(),
      adapter: env.adapterFor, consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore: env.readStore, now,
    }).findAccount;
    const source = { grantId: "g-abs", iat: now() - 1 * DAY, iiat: now() - 91 * DAY, accountId: "acct-h" };
    let threw = null;
    try { await findAccount({}, "acct-h", source); } catch (e) { threw = e; }
    assert.ok(threw instanceof providerErrors.InvalidGrant, "절대 수명 초과는 invalid_grant여야 한다");
  });

  test("수명 안의 RT는 통과한다 (대조)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const findAccount = configMod.createProviderConfig({
      clients: [staticClient], resourceId: RESOURCE, keys: await loadedKeys(),
      adapter: env.adapterFor, consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore: env.readStore, now,
    }).findAccount;
    const account = await findAccount({}, "acct-h", { grantId: "g-ok", iat: now() - DAY, iiat: now() - 10 * DAY, accountId: "acct-h" });
    assert.equal(account?.accountId, "acct-h");
  });
});

// ---------- b. 회전 원자성 ----------
describe("b. 이전 RT 소비와 새 RT 저장은 TransactWriteItems 하나로 묶인다", () => {
  test("TransactWrite는 전부 아니면 전무이고, 조건 실패 시 TransactionCanceled를 던진다 (가짜 저장소 자체 검증)", async () => {
    const ddb = createFakeDynamo();
    await ddb.client.send(new commands.PutCommand({ TableName: TABLE, Item: { pk: "X#1", v: 1 } }));
    await assert.rejects(
      ddb.client.send(new commands.TransactWriteCommand({ TransactItems: [
        { Put: { TableName: TABLE, Item: { pk: "X#2", v: 2 } } },
        { ConditionCheck: { TableName: TABLE, Key: { pk: "X#1" }, ConditionExpression: "attribute_not_exists(#v)", ExpressionAttributeNames: { "#v": "v" } } },
      ] })),
      (e) => e.name === "TransactionCanceledException",
    );
    assert.equal(ddb.rawGet(TABLE, { pk: "X#2" }), undefined, "실패한 트랜잭션은 쓰기를 남기면 안 된다");
  });

  test("회전은 한 번의 TransactWrite로 이전 RT 소비와 새 RT 저장을 함께 수행한다 (수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    assert.equal(r0.status, 200, JSON.stringify(r0.body));
    const before = ddb.client.calls.length;
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    const calls = ddb.client.calls.slice(before);
    assert.ok(calls.includes("TransactWriteCommand"), `호출 순서: ${calls.join(",")}`);
  });

  test("새 RT 저장이 실패하면 이전 RT도 소비되지 않는다 (all-or-nothing, 수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    let failOnce = true;
    ddb.client.hook = async (name, input) => {
      const isRtPut = name === "PutCommand" && input.Item?.model === "RefreshToken";
      const isTx = name === "TransactWriteCommand";
      if (failOnce && (isRtPut || isTx)) { failOnce = false; throw new Error("injected: RT 저장 실패"); }
    };
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    ddb.client.hook = null;
    assert.notEqual(r1.status, 200);
    const oldRec = ddb.rawGet(TABLE, { pk: `RefreshToken#${adapterMod.sha256Hex(r0.body.refresh_token)}` });
    assert.equal(oldRec?.consumed, undefined, "새 RT가 저장되지 않았으면 이전 RT는 소비 표시가 없어야 한다");
  });
});

// ---------- c. 소비 경쟁 ----------
describe("c. 동시 소비 경쟁에서 진 쪽은 grant를 폐기하고 invalid_grant를 받는다", () => {
  test("같은 RT 요청 2개가 실제로 겹쳐도 한쪽만 200, 진 쪽은 invalid_grant이고 grant는 revoked다 (수정 전 FAIL: grant 레코드 삭제 방식)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    const events = [];
    ddb.client.hook = async (name, input) => {
      if (name === "GetCommand" && String(input.Key?.pk).startsWith("RefreshToken#")) {
        events.push("get");
        await new Promise((r) => setTimeout(r, 80)); // 두 요청이 검사 구간에서 겹치도록 지연
      }
      if (name === "TransactWriteCommand") events.push("tx");
    };
    const [a, b] = await Promise.all([
      token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token }),
      token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token }),
    ]);
    ddb.client.hook = null;
    assert.deepEqual(events.slice(0, 2), ["get", "get"], `겹침 실패: ${events.join(",")}`);
    assert.deepEqual([a.status, b.status].sort(), [200, 400]);
    const loser = a.status === 400 ? a : b;
    assert.equal(loser.body?.error, "invalid_grant");
    const grant = ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` });
    assert.equal(grant?.revoked, true, "진 쪽 요청은 grant를 revoked로 표시해야 한다");
  });
});

// ---------- d. 폐기 순서와 실패 주입 ----------
describe("d. 폐기 순서: grant revoked 확정 → 토큰 정리, 정리 실패에도 접근 불가", () => {
  test("grant 폐기는 기본 테이블에 revoked 표시로 남고, 그 뒤 접근은 거부된다 (수정 전 FAIL: 레코드 삭제)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    await env.adapterFor("Grant").revokeByGrantId(r0.grantId);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, true);
  });

  test("토큰 정리 중 삭제가 실패해도 남은 AT는 검증에서 거부된다 (정리 실패 주입, 수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    const verify = verifyMod.createAccessVerifier({ store: env.readStore, resourceId: RESOURCE, requiredScope: "mcp:read", now });
    assert.equal((await verify(r0.body.access_token)).ok, true);
    ddb.client.hook = async (name) => { if (name === "DeleteCommand") throw new Error("injected: 삭제 실패"); };
    await env.adapterFor("Grant").revokeByGrantId(r0.grantId);
    ddb.client.hook = null;
    const v = await verify(r0.body.access_token);
    assert.deepEqual([v.ok, v.status], [false, 401]);
  });

  test("정리 실패는 재시도 대상으로 기록된다 (수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.hook = async (name) => { if (name === "DeleteCommand") throw new Error("injected"); };
    await env.adapterFor("Grant").revokeByGrantId(r0.grantId);
    ddb.client.hook = null;
    const marker = ddb.rawGet(TABLE, { pk: `RevokeRetry#${r0.grantId}` });
    assert.ok(marker, "재시도 표식이 있어야 한다");
  });
});

// ---------- e. 경쟁 상황 ----------
describe("e. 경쟁: GSI 지연, 삭제 실패, 폐기와 신규 발급 겹침", () => {
  test("GSI가 최근 쓰기를 아직 보여주지 않아도 폐기된 grant의 토큰은 거부된다 (수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo({ gsiLagMs: 60_000 });
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    await env.adapterFor("Grant").revokeByGrantId(r0.grantId);
    const verify = verifyMod.createAccessVerifier({ store: env.readStore, resourceId: RESOURCE, requiredScope: "mcp:read", now });
    const v = await verify(r0.body.access_token);
    assert.deepEqual([v.ok, v.status], [false, 401]);
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 400, "폐기된 grant로 refresh가 성공하면 안 된다");
  });

  test("폐기된 grant에는 새 토큰을 쓸 수 없다 (폐기와 신규 발급 겹침, 수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    const c = await mint(env);
    await env.adapterFor("Grant").revokeByGrantId(c.grantId);
    let threw = null;
    try {
      await env.adapterFor("AccessToken").upsert("at-late-1", { jti: "at-late-1", grantId: c.grantId, accountId: "acct-h", clientId: CLIENT_ID, aud: RESOURCE, scope: "mcp:read", kind: "AccessToken" }, 600);
    } catch (e) { threw = e; }
    assert.ok(threw instanceof providerErrors.InvalidGrant, "폐기된 grant에 토큰을 저장하면 invalid_grant여야 한다");
  });

  test("폐기된 grant는 provider의 Grant.find에서 보이지 않는다 (수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    const c = await mint(env);
    await env.adapterFor("Grant").revokeByGrantId(c.grantId);
    assert.equal(await env.provider.Grant.find(c.grantId, { ignoreExpiration: true }), undefined);
  });
});

// ---------- f. AS 세션 재사용 검사 ----------
describe("f. /auth 세션 재사용(source 없음)에서도 로그인 시각을 mcpRevokedAfter와 비교한다", () => {
  test("로그인 시각이 mcpRevokedAfter 이하이면 거부한다 (수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    const t = now();
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-s", accountStatus: "ACTIVE", devAiAccess: "GRANTED", mcpRevokedAfter: t });
    const cfg = configMod.createProviderConfig({
      clients: [staticClient], resourceId: RESOURCE, keys: await loadedKeys(),
      adapter: env.adapterFor, consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore: env.readStore, now,
    });
    const account = await cfg.findAccount({ oidc: { session: { loginTs: t - 10 } } }, "acct-s");
    assert.equal(account, undefined);
  });

  test("로그인 시각이 mcpRevokedAfter보다 나중이면 통과한다 (대조)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    const t = now();
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-s", accountStatus: "ACTIVE", devAiAccess: "GRANTED", mcpRevokedAfter: t - 100 });
    const cfg = configMod.createProviderConfig({
      clients: [staticClient], resourceId: RESOURCE, keys: await loadedKeys(),
      adapter: env.adapterFor, consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore: env.readStore, now,
    });
    const account = await cfg.findAccount({ oidc: { session: { loginTs: t - 10 } } }, "acct-s");
    assert.equal(account?.accountId, "acct-s");
  });

  test("차단 상태 계정은 세션 재사용도 거부된다 (수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-s", accountStatus: "SUSPENDED" });
    const cfg = configMod.createProviderConfig({
      clients: [staticClient], resourceId: RESOURCE, keys: await loadedKeys(),
      adapter: env.adapterFor, consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore: env.readStore, now,
    });
    assert.equal(await cfg.findAccount({ oidc: { session: { loginTs: now() } } }, "acct-s"), undefined);
  });
});

// ---------- g. 클라이언트 메타데이터 정규화 (정적·CIMD 공통) ----------
describe("g. 클라이언트 메타데이터 정규화는 정적·CIMD 클라이언트가 함께 쓴다", () => {
  test("normalizeClientMetadata는 openid를 거부하고 scope를 mcp:read로 고정한다 (수정 전 FAIL: 함수 없음)", () => {
    assert.equal(typeof configMod.normalizeClientMetadata, "function");
    assert.throws(() => configMod.normalizeClientMetadata({ client_id: "c", scope: "openid mcp:read" }));
    const n = configMod.normalizeClientMetadata({ client_id: "c", redirect_uris: [REDIRECT] });
    assert.equal(n.scope, "mcp:read");
  });

  test("CIMD로 주입된 메타데이터의 openid 요청은 provider 설정 단계에서 거부된다 (수정 전 FAIL)", async () => {
    assert.equal(typeof configMod.normalizeClientMetadata, "function");
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb, wrap: false });
    const cimd = { client_id: "https://client.example.test/meta.json", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: "openid mcp:read" };
    const keys = await loadedKeys();
    assert.throws(() => configMod.createProviderConfig({
      clients: [cimd], resourceId: RESOURCE, keys,
      adapter: env.adapterFor, consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore: env.readStore, now,
    }));
  });
});

// ---------- h. Lambda 진입점은 로더를 거친 키만 받는다 ----------
describe("h. 진입점: loadProviderKeys를 거친 키만 Provider 설정으로 받는다", () => {
  test("로더를 거치지 않은 키 객체는 createProviderConfig가 거부한다 (수정 전 FAIL)", async () => {
    const real = await loadedKeys();
    const ddb = createFakeDynamo();
    const adapterFor = adapterMod.createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now });
    const readStore = adapterMod.createDynamoReadStore({ client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE });
    assert.throws(() => configMod.createProviderConfig({
      clients: [staticClient], resourceId: RESOURCE, keys: { jwks: real.jwks, cookieKeys: real.cookieKeys },
      adapter: adapterFor, consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore: readStore, now,
    }), /로더/);
  });

  test("진입점 모듈은 로더를 거쳐 Provider 콜백을 만들고, 개발용 키면 기동을 실패시킨다 (수정 전 FAIL: 모듈 없음)", async () => {
    const handler = await import("../oauth/handler.mjs");
    const ddb = createFakeDynamo();
    const good = await handler.createOAuthService({
      getParameter: async (n) => {
        if (n === "p-jwk") return JSON.stringify(crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }))
          .replace("}", `,"kid":"svc-kid","alg":"ES256","use":"sig"}`);
        return JSON.stringify([crypto.randomBytes(32).toString("base64url")]);
      },
      names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
      issuer: "http://localhost", clients: [staticClient], resourceId: RESOURCE,
      dynamo: { client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE },
      consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true },
    });
    assert.equal(typeof good.callback, "function");
    await assert.rejects(handler.createOAuthService({
      getParameter: async (n) => (n === "p-jwk"
        ? JSON.stringify({ ...crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }), kid: "keystore-CHANGE-ME" })
        : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
      names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
      issuer: "http://localhost", clients: [staticClient], resourceId: RESOURCE,
      dynamo: { client: ddb.client, commands, tableName: TABLE, accountStatusTable: STATUS_TABLE },
      consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true },
    }));
  });

  test("파일럿 패키지 경로에 OAuth 모듈이 포함된다 (lambda-pilot.sh PACKAGE_PATHS, 기능 스위치는 기본 OFF)", async () => {
    // RPL-448 Lane C: 스위치를 켜면 런타임 검증기가 server/oauth를 불러오므로 패키지에 포함한다(Main 결정, 이전 "넣지 않는다" 정책을 뒤집었다).
    const { readFile } = await import("node:fs/promises");
    const sh = await readFile(new URL("../deploy/lambda-pilot.sh", import.meta.url), "utf8");
    assert.match(sh, /PACKAGE_PATHS=\(server\/src server\/oauth /);
  });
});

// ---------- 2차 검수 지적 (MAJOR-1, MINOR-2, MINOR-3, NOTE-2) ----------
describe("MAJOR-1: 겹친 트랜잭션 충돌(TransactionConflict)은 상대를 판별한 뒤에만 grant를 폐기한다 (O472-M01)", () => {
  test("회전 트랜잭션이 TransactionConflict로 취소되고 상대 판별이 불가하면 503이고 grant·AT를 유지하며 새 RT를 만들지 않는다 (O472-M01)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    const before = tokenRows(ddb);
    ddb.client.txConflictNext = 1;
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    ddb.client.txConflictNext = 0;
    assert.equal(r1.status, 503, JSON.stringify(r1.body));
    assertUndecidedKeptState(ddb, before, r0.grantId);
    const v = verifyMod.createAccessVerifier({ store: env.readStore, resourceId: RESOURCE, requiredScope: "mcp:read", now });
    assert.equal((await v(r0.body.access_token)).ok, true, "기존 AT는 유지된다");
  });

  test("grant 폐기 확정 쓰기는 스로틀·충돌을 상한까지 재시도한 뒤 성공한다 (수정 전 FAIL: 재시도 없음)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    let failures = 2;
    ddb.client.hook = async (name, input) => {
      if (name === "UpdateCommand" && String(input.Key?.pk).startsWith("Grant#") && failures > 0) {
        failures -= 1;
        const err = new Error("throttled"); err.name = "ProvisionedThroughputExceededException"; throw err;
      }
    };
    await env.adapterFor("Grant").revokeByGrantId(r0.grantId);
    ddb.client.hook = null;
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, true);
  });

  test("재시도 상한을 넘기면 던진다(fail-closed, 수정 전에도 던짐)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.hook = async (name, input) => {
      if (name === "UpdateCommand" && String(input.Key?.pk).startsWith("Grant#")) {
        const err = new Error("conflict"); err.name = "TransactionConflictException"; throw err;
      }
    };
    await assert.rejects(env.adapterFor("Grant").revokeByGrantId(r0.grantId));
    ddb.client.hook = null;
  });
});

describe("MINOR-2: 판정용 expiresAt과 정리용 ttl을 분리한다", () => {
  test("RT의 ttl은 iiat + 90일 + 시계 오차 여유이고, 판정용 expiresAt은 그보다 늦지 않다 (수정 전 FAIL)", async () => {
    const ddb = createFakeDynamo();
    const factory = adapterMod.createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now, clockSkewSeconds: 3600 });
    const iiat = now() - 80 * DAY;
    ddb.rawPut(TABLE, { pk: "Grant#g-ttl", accountId: "a", clientId: CLIENT_ID, expiresAt: now() + 90 * DAY });
    await factory("RefreshToken").upsert("rt-ttl-1", { jti: "rt-ttl-1", grantId: "g-ttl", iiat, accountId: "a", clientId: CLIENT_ID }, 90 * DAY);
    const rec = ddb.rawGet(TABLE, { pk: `RefreshToken#${adapterMod.sha256Hex("rt-ttl-1")}` });
    assert.equal(rec.ttl, iiat + 90 * DAY + 3600, "정리용 ttl");
    assert.ok(rec.expiresAt <= iiat + 90 * DAY, "판정용 expiresAt");
    assert.notEqual(rec.ttl, rec.expiresAt);
  });
});

describe("MINOR-3: 폐기된 grant를 같은 id로 다시 쓰면 거부한다", () => {
  test("revoked grant에 Grant upsert하면 invalid_grant이고 revoked가 유지된다 (수정 전 FAIL: 되살아남)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    const c = await mint(env);
    await env.adapterFor("Grant").revokeByGrantId(c.grantId);
    let threw = null;
    try {
      await env.adapterFor("Grant").upsert(c.grantId, { accountId: "acct-h", clientId: CLIENT_ID, grantId: c.grantId }, 90 * DAY);
    } catch (e) { threw = e; }
    assert.ok(threw instanceof providerErrors.InvalidGrant);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${c.grantId}` })?.revoked, true);
  });
});

describe("NOTE-2: 로더가 돌려주는 키 객체는 동결된다", () => {
  test("loadProviderKeys 결과와 jwks는 Object.isFrozen이다 (수정 전 FAIL)", async () => {
    const keys = await loadedKeys();
    assert.ok(Object.isFrozen(keys), "키 객체");
    assert.ok(Object.isFrozen(keys.jwks), "jwks");
    assert.ok(Object.isFrozen(keys.cookieKeys), "쿠키 키 배열");
  });
});

// ---------- 스로틀 처리 (NOTE-1, NOTE-2, 503 fail-closed) ----------
describe("NOTE-1: 스로틀로 취소된 회전은 경쟁 패배가 아니다 (grant를 폐기하지 않고 503)", () => {
  test("회전 트랜잭션이 ThrottlingError로 취소되면 503이고 grant는 revoked가 아니다 (수정 전 FAIL: 400 invalid_grant, grant 폐기)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.txThrottleNext = 1;
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    ddb.client.txThrottleNext = 0;
    assert.equal(r1.status, 503, JSON.stringify(r1.body));
    assert.notEqual(r1.body?.error, "invalid_grant");
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, undefined, "스로틀은 grant를 폐기하면 안 된다");
  });

  test("TransactionConflict가 판별 불가면 503이고 grant를 폐기하지 않는다 (대조, O472-M01)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    const before = tokenRows(ddb);
    ddb.client.txConflictNext = 1;
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    ddb.client.txConflictNext = 0;
    assert.equal(r1.status, 503, JSON.stringify(r1.body));
    assertUndecidedKeptState(ddb, before, r0.grantId);
  });

  test("짝 케이스: 재조회 중 상대 소비가 보이면 TransactionConflict도 grant를 폐기하고 400 invalid_grant다 (O472-M01 재사용 탐지 유지)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.txReasonsNext = consumedDuringRecheck(ddb, "TransactionConflict", "None");
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 400, JSON.stringify(r1.body));
    assert.equal(r1.body.error, "invalid_grant");
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, true, "재사용 탐지는 grant를 폐기해야 한다");
  });

  test("RT 조회가 스로틀되면 인증이 통과하지 않고 503이다 (수정 전 FAIL: 500)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.hook = async (name, input) => {
      if (name === "GetCommand" && String(input.Key?.pk).startsWith("RefreshToken#")) {
        const err = new Error("throttled"); err.name = "ProvisionedThroughputExceededException"; throw err;
      }
    };
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    ddb.client.hook = null;
    assert.equal(r1.status, 503, JSON.stringify(r1.body));
    assert.equal(r1.body?.access_token, undefined);
  });

  test("code 교환 중 grant 조회가 스로틀되면 503이고 토큰을 주지 않는다 (수정 전 FAIL: 500)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const c = await mint(env);
    ddb.client.hook = async (name, input) => {
      if (name === "GetCommand" && String(input.Key?.pk).startsWith("Grant#")) {
        const err = new Error("throttled"); err.name = "ThrottlingException"; throw err;
      }
    };
    const r = await token(env.base, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE });
    ddb.client.hook = null;
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal(r.body?.access_token, undefined);
  });

  test("검증기는 저장소 스로틀에서 거부 아닌 503으로 닫힌다 (인증 통과 금지)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    const throttled = { ...env.readStore, getAccessRecord: async () => { throw new adapterMod.StorageUnavailableError(Object.assign(new Error("t"), { name: "ThrottlingException" })); } };
    const verify = verifyMod.createAccessVerifier({ store: throttled, resourceId: RESOURCE, requiredScope: "mcp:read", now });
    const v = await verify(r0.body.access_token);
    assert.deepEqual([v.ok, v.status], [false, 503]);
    // 실제 읽기 저장소의 스로틀도 같은 결과여야 한다
    ddb.client.hook = async (name) => { if (name === "GetCommand") { const e = new Error("t"); e.name = "ThrottlingError"; throw e; } };
    const v2 = await verify(r0.body.access_token);
    ddb.client.hook = null;
    assert.deepEqual([v2.ok, v2.status], [false, 503]);
  });
});

describe("NOTE-2: 폐기 쓰기 재시도는 지수 backoff + full jitter, 총 대기 상한", () => {
  test("재시도 사이 대기는 지수 상한 안의 지터이고 총합은 상한을 넘지 않는다 (수정 전 FAIL: 대기 없음)", async () => {
    const ddb = createFakeDynamo();
    const sleeps = [];
    const factory = adapterMod.createDynamoAdapterFactory({
      client: ddb.client, commands, tableName: TABLE, now,
      retry: { attempts: 3, baseMs: 100, capMs: 1000, maxTotalMs: 1000, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.999 },
    });
    ddb.rawPut(TABLE, { pk: "Grant#g-bo", accountId: "a", clientId: CLIENT_ID, expiresAt: now() + DAY });
    let failures = 2;
    ddb.client.hook = async (name, input) => {
      if (name === "UpdateCommand" && input.Key?.pk === "Grant#g-bo" && failures > 0) {
        failures -= 1; const e = new Error("t"); e.name = "ThrottlingException"; throw e;
      }
    };
    await factory("Grant").revokeByGrantId("g-bo");
    ddb.client.hook = null;
    assert.equal(sleeps.length, 2, `대기 횟수 ${sleeps.length}`);
    assert.ok(sleeps[0] <= 100 && sleeps[1] <= 200, `지수 상한 초과: ${sleeps}`);
    assert.ok(sleeps.reduce((a, b) => a + b, 0) <= 1000);
    assert.equal(ddb.rawGet(TABLE, { pk: "Grant#g-bo" })?.revoked, true);
  });

  test("총 대기 상한을 넘지 않는다 (maxTotalMs 150)", async () => {
    const ddb = createFakeDynamo();
    const sleeps = [];
    const factory = adapterMod.createDynamoAdapterFactory({
      client: ddb.client, commands, tableName: TABLE, now,
      retry: { attempts: 3, baseMs: 100, capMs: 1000, maxTotalMs: 150, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.999 },
    });
    ddb.rawPut(TABLE, { pk: "Grant#g-cap", accountId: "a", clientId: CLIENT_ID, expiresAt: now() + DAY });
    ddb.client.hook = async (name, input) => {
      if (name === "UpdateCommand" && input.Key?.pk === "Grant#g-cap") { const e = new Error("t"); e.name = "ThrottlingException"; throw e; }
    };
    await assert.rejects(factory("Grant").revokeByGrantId("g-cap"), (e) => e.statusCode === 503);
    ddb.client.hook = null;
    assert.ok(sleeps.reduce((a, b) => a + b, 0) <= 150, `총 대기 ${sleeps}`);
  });
});

void verifyMod;

// ---------- RPL-448 R1: 재사용·경쟁 사유가 스로틀과 섞여도 grant를 폐기한다 ----------
function reasonsFor(consumeCode, grantCode) {
  return (items) => items.map((op) => {
    if (op.Update && (op.Update.Key?.pk ?? "").startsWith("RefreshToken#")) return consumeCode;
    if (op.ConditionCheck && (op.ConditionCheck.Key?.pk ?? "").startsWith("Grant#")) return grantCode;
    return "None";
  });
}

// O472-M01 (Owner 2026-12-17 "짧게 재조회 후 503"): 판별 불가 TransactionConflict는 Grant·AT를 남기고,
// 새 RT를 저장하지 않으며, 옛 RT를 소비하지 않는다.
function tokenRows(ddb) {
  const rows = ddb.dump().filter((r) => r.table === TABLE).map((r) => r.item);
  return { rt: rows.filter((i) => i.model === "RefreshToken"), at: rows.filter((i) => i.model === "AccessToken") };
}
function assertUndecidedKeptState(ddb, before, grantId) {
  const after = tokenRows(ddb);
  assert.ok(before.rt.length >= 1, "전제: 회전 전 RT 행이 있어야 한다");
  assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${grantId}` })?.revoked, undefined, "Grant를 폐기하지 않는다");
  assert.equal(after.rt.length, before.rt.length, "새 RT를 저장하지 않는다");
  assert.equal(after.at.length, before.at.length, "새 AT를 발급하지 않는다");
  assert.ok(after.rt.every((i) => i.consumed === undefined), "옛 RT를 소비하지 않는다");
}
// 짝 케이스 주입: 재조회 시점에 상대가 소비를 확정했다. 판별이 consumed로 끝나 재사용 경로(grant 폐기)를 탄다.
function consumedDuringRecheck(ddb, consumeCode, grantCode) {
  const base = reasonsFor(consumeCode, grantCode);
  return (items) => {
    const rt = ddb.dump().find((r) => r.table === TABLE && r.item.model === "RefreshToken" && r.item.consumed === undefined);
    if (rt) ddb.rawPut(TABLE, { ...rt.item, consumed: 1 });
    return base(items);
  };
}

describe("R1 F1: 소비 경쟁 사유는 스로틀 혼합과 무관하게 grant를 폐기한다 (수정 전 FAIL: 503, 미폐기)", () => {
  test("재사용(ConditionalCheckFailed) + grant 확인 스로틀 혼합 → revoked, 400 invalid_grant", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.txReasonsNext = reasonsFor("ConditionalCheckFailed", "ThrottlingError");
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 400, JSON.stringify(r1.body));
    assert.equal(r1.body.error, "invalid_grant");
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, true, "재사용 탐지는 grant를 폐기해야 한다");
  });

  test("TransactionConflict(판별 불가) + grant 확인 스로틀 혼합 → 503이고 grant·AT를 유지한다 (O472-M01)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    const before = tokenRows(ddb);
    ddb.client.txReasonsNext = reasonsFor("TransactionConflict", "ThrottlingError");
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 503, JSON.stringify(r1.body));
    assertUndecidedKeptState(ddb, before, r0.grantId);
  });

  test("짝 케이스: TransactionConflict + 스로틀 혼합에서 재조회 소비가 보이면 revoked, 400 invalid_grant다 (R1 F1 재사용 탐지, O472-M01)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.txReasonsNext = consumedDuringRecheck(ddb, "TransactionConflict", "ThrottlingError");
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 400, JSON.stringify(r1.body));
    assert.equal(r1.body.error, "invalid_grant");
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, true, "스로틀이 섞여도 재사용 탐지는 grant를 폐기해야 한다");
  });

  test("소비 사유 None + grant 확인 스로틀 → 503이고 미폐기 (대조: NOTE-1 유지)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.txReasonsNext = reasonsFor("None", "ThrottlingError");
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 503, JSON.stringify(r1.body));
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, undefined);
  });

  test("grant 확인 사유가 ConditionalCheckFailed이면 소비 사유가 None이어도 400 invalid_grant (대조)", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.txReasonsNext = reasonsFor("None", "ConditionalCheckFailed");
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 400, JSON.stringify(r1.body));
    assert.equal(r1.body.error, "invalid_grant");
  });
});

// ---------- RPL-448 R1 권고: 재사용 확인 조회가 스로틀돼도 grant 폐기를 시도한다 ----------
describe("R1 권고: 재사용 확인 시 grantId 조회가 스로틀돼도 폐기를 시도한다", () => {
  const RT_ID = "rt-reuse-probe";
  const GRANT_ID = "grant-reuse-probe";
  const throttleGets = (ddb, times) => {
    let left = times;
    ddb.client.hook = (name) => {
      if (name === "GetCommand" && left > 0) {
        left -= 1;
        const err = new Error("throttled");
        err.name = "ThrottlingError";
        throw err;
      }
    };
  };
  const seed = (ddb) => {
    ddb.rawPut(TABLE, { pk: `Grant#${GRANT_ID}`, model: "Grant", grantId: GRANT_ID, payload: { grantId: GRANT_ID }, issuedAt: 1 });
    ddb.rawPut(TABLE, {
      pk: adapterMod.pkFor("RefreshToken", RT_ID), model: "RefreshToken", grantId: GRANT_ID,
      payload: { grantId: GRANT_ID }, issuedAt: 1, consumed: 1,
    });
  };
  const adapterOf = (ddb) => adapterMod.createDynamoAdapterFactory({
    client: ddb.client, commands, tableName: TABLE, retry: { sleep: async () => {}, random: () => 0 },
  })("RefreshToken");

  test("grantId 조회가 한 번 스로틀되면 재시도 뒤 폐기하고 invalid_grant다 (수정 전 FAIL: 503, 미폐기)", async () => {
    const ddb = createFakeDynamo();
    seed(ddb);
    const adapter = adapterOf(ddb);
    throttleGets(ddb, 1);
    await assert.rejects(() => adapter.consume(RT_ID), (err) => err.error === "invalid_grant");
    ddb.client.hook = undefined;
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GRANT_ID}` })?.revoked, true);
  });

  test("조회가 끝내 스로틀이어도 find가 남긴 힌트로 폐기한다 (수정 전 FAIL: 503, 미폐기)", async () => {
    const ddb = createFakeDynamo();
    seed(ddb);
    const adapter = adapterOf(ddb);
    await adapter.find(RT_ID);
    throttleGets(ddb, 1000);
    await assert.rejects(() => adapter.consume(RT_ID), (err) => err.error === "invalid_grant");
    ddb.client.hook = undefined;
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GRANT_ID}` })?.revoked, true);
  });

  test("조회가 끝내 스로틀이고 힌트도 없으면 503이고 grant는 폐기하지 않는다 (대조, fail-closed)", async () => {
    // 힌트 맵은 모듈 전역이므로 앞 테스트와 겹치지 않도록 별도 id를 쓴다.
    const noHintRt = "rt-no-hint-probe";
    const noHintGrant = "grant-no-hint-probe";
    const ddb = createFakeDynamo();
    ddb.rawPut(TABLE, { pk: `Grant#${noHintGrant}`, model: "Grant", grantId: noHintGrant, payload: { grantId: noHintGrant }, issuedAt: 1 });
    ddb.rawPut(TABLE, {
      pk: adapterMod.pkFor("RefreshToken", noHintRt), model: "RefreshToken", grantId: noHintGrant,
      payload: { grantId: noHintGrant }, issuedAt: 1, consumed: 1,
    });
    const adapter = adapterOf(ddb);
    throttleGets(ddb, 1000);
    await assert.rejects(() => adapter.consume(noHintRt), (err) => err instanceof adapterMod.StorageUnavailableError);
    ddb.client.hook = undefined;
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${noHintGrant}` })?.revoked, undefined);
  });
});

// ---------- RPL-448 R1 N2: 재시도 횟수는 1 이상의 정수다 ----------
describe("R1 N2: retry.attempts 검증", () => {
  for (const attempts of [0, -1, 1.5, "3", NaN]) {
    test(`attempts=${String(attempts)}이면 팩토리가 거부한다 (수정 전 FAIL: 거부하지 않음)`, () => {
      const ddb = createFakeDynamo();
      assert.throws(() => adapterMod.createDynamoAdapterFactory({
        client: ddb.client, commands, tableName: TABLE, retry: { attempts },
      }), /retry\.attempts/);
    });
  }
  test("attempts=1은 허용한다 (대조)", () => {
    const ddb = createFakeDynamo();
    assert.doesNotThrow(() => adapterMod.createDynamoAdapterFactory({
      client: ddb.client, commands, tableName: TABLE, retry: { attempts: 1 },
    }));
  });
});

// ---------- RPL-448 R2 G1: 트랜잭션의 어느 항목이든 스로틀이면 503이고 grant를 폐기하지 않는다 ----------
describe("R2 G1: 트랜잭션 항목 중 Put만 스로틀이어도 503이고 grant는 폐기하지 않는다 (수정 전 FAIL: 500)", () => {
  test("회전 트랜잭션에서 새 RT Put만 스로틀 → 503, grant 미폐기, 새 토큰 없음", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const r0 = await codeExchange(env);
    ddb.client.txReasonsNext = (items) => items.map((op) => (op.Put ? "ThrottlingError" : "None"));
    const r1 = await token(env.base, { grant_type: "refresh_token", refresh_token: r0.body.refresh_token });
    assert.equal(r1.status, 503, JSON.stringify(r1.body));
    assert.notEqual(r1.body?.error, "invalid_grant");
    assert.equal(r1.body?.access_token, undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${r0.grantId}` })?.revoked, undefined, "스로틀은 grant를 폐기하면 안 된다");
  });

  test("비회전 토큰 저장 트랜잭션에서 Put만 스로틀 → 503, 토큰 미발급, grant 미폐기", async () => {
    const ddb = createFakeDynamo();
    const env = await startProvider({ ddb });
    ddb.rawPut(STATUS_TABLE, { accountId: "acct-h", accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
    const c = await mint(env, { accountId: "acct-h" });
    ddb.client.txReasonsNext = (items) => items.map((op) => (op.Put ? "ThrottlingError" : "None"));
    const r = await token(env.base, { grant_type: "authorization_code", code: c.code, code_verifier: c.verifier, redirect_uri: REDIRECT, resource: RESOURCE });
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal(r.body?.access_token, undefined);
    assert.notEqual(r.body?.error, "invalid_grant");
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${c.grantId}` })?.revoked, undefined);
  });
});
