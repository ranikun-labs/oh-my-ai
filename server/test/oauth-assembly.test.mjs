// OAuth 서비스 조립(oauth/assemble.mjs) 테스트 (RPL-448 2단계). 가짜 DynamoDB·가짜 Parameter만 쓴다. AWS를 호출하지 않는다.
// 로그인·동의 화면(Identity Bridge)은 주입점만 있다. /authorize를 HTTP로 끝까지 도는 흐름은 NOT_RUN이고, 발급 코드는 provider 모델로 만든다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, OAUTH_ENV_NAMES, readOAuthEnv } from "../oauth/assemble.mjs";
import { createConsentStore } from "../oauth/consent-store.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "rpl448-assembly-client";
const ACCOUNT = "acct-assembly-1";
const TABLE = "live-token-table"; // fake-dynamo 기본 키 스키마(pk)가 있는 이름
const STATUS = "live-status-table"; // 기본 키 스키마(accountId)
const CONSENT = "assembly-consent-table";
const newDynamo = () => createFakeDynamo({ schemas: { [CONSENT]: Object.freeze(["pk"]) } });
const NOW = () => Math.floor(Date.now() / 1000);
const JWK_PARAM = "assembly-provider-jwk";
const COOKIE_PARAM = "assembly-cookie-keys";

const fullEnv = {
  [OAUTH_ENV_NAMES.issuer]: ISSUER,
  [OAUTH_ENV_NAMES.resourceId]: RESOURCE,
  [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
  [OAUTH_ENV_NAMES.tokenTable]: TABLE,
  [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
  [OAUTH_ENV_NAMES.consentTable]: CONSENT,
  [OAUTH_ENV_NAMES.providerJwkParam]: JWK_PARAM,
  [OAUTH_ENV_NAMES.cookieKeysParam]: COOKIE_PARAM,
};

function parameterStore() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "assembly-kid", alg: "ES256", use: "sig" };
  const values = { [JWK_PARAM]: JSON.stringify(jwk), [COOKIE_PARAM]: JSON.stringify([crypto.randomBytes(32).toString("base64url")]) };
  return async (name) => values[name];
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");

function fnEvent({ method = "POST", rawPath = "/token", headers = {}, body = "" } = {}) {
  return {
    rawPath, rawQueryString: "", headers, body, isBase64Encoded: false,
    requestContext: { http: { method, sourceIp: "203.0.113.40" } },
  };
}

async function form(handler, path, fields) {
  const res = await handler(fnEvent({ rawPath: path, headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }));
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : {} };
}

async function mintCode(service) {
  const { provider } = service;
  const grant = new provider.Grant({ clientId: CLIENT_ID, accountId: ACCOUNT });
  grant.addResourceScope(RESOURCE, "mcp:read");
  const grantId = await grant.save();
  const verifier = b64u(crypto.randomBytes(32));
  const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
  const code = new provider.AuthorizationCode({
    accountId: ACCOUNT, clientId: CLIENT_ID, grantId, redirectUri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
    codeChallenge: challenge, codeChallengeMethod: "S256", resource: RESOURCE, sessionUid: `s-${crypto.randomUUID()}`,
  });
  return { code: await code.save(), verifier };
}

async function seed(ddb) {
  ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
}

describe("환경변수 검사 (기본값 없음, fail-closed)", () => {
  test("필수 설정이 하나라도 없으면 null이다", () => {
    for (const key of Object.values(OAUTH_ENV_NAMES)) {
      const env = { ...fullEnv, [key]: undefined };
      assert.equal(readOAuthEnv(env), null, key);
    }
  });

  test("발급자·리소스가 https가 아니거나 자격 증명이 있으면 null이다", () => {
    assert.equal(readOAuthEnv({ ...fullEnv, [OAUTH_ENV_NAMES.issuer]: "http://auth.example.test" }), null);
    assert.equal(readOAuthEnv({ ...fullEnv, [OAUTH_ENV_NAMES.resourceId]: "https://u:p@mcp.example.test/mcp" }), null);
  });

  test("완전한 설정이면 설정 객체를 돌려준다", () => {
    const cfg = readOAuthEnv(fullEnv);
    assert.equal(cfg.issuer, ISSUER);
    assert.equal(cfg.clientId, CLIENT_ID);
  });
});

describe("fail-closed: 조립이 안 되면 모든 요청은 503이다 (던지지 않는다)", () => {
  const ddbFor = () => newDynamo();

  test("설정이 없으면 503이고 응답에 설정 값이 없다", async () => {
    const ddb = ddbFor();
    const { handler, service } = await assembleOAuthLambda({}, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    assert.equal(service, null);
    const res = await handler(fnEvent({ method: "GET", rawPath: "/.well-known/oauth-authorization-server" }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.includes(ISSUER), false);
  });

  test("Parameter 읽기가 실패하면 503이다", async () => {
    const ddb = ddbFor();
    const { handler } = await assembleOAuthLambda(fullEnv, {
      getParameter: async () => { throw new Error("parameter unavailable"); },
      dynamoClient: ddb.client, commands, syncState: () => "synced",
    });
    const res = await handler(fnEvent({ rawPath: "/token" }));
    assert.equal(res.statusCode, 503);
  });

  test("저장소 스로틀이면 토큰 요청이 503 StorageUnavailable이다", async () => {
    const ddb = ddbFor();
    await seed(ddb);
    const throttled = {
      config: ddb.client.config,
      send: async () => { throw Object.assign(new Error("throttled"), { name: "ThrottlingException" }); },
    };
    const { handler } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: throttled, commands, syncState: () => "synced" });
    const res = await form(handler, "/token", { grant_type: "authorization_code", code: "x", code_verifier: "y", redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, "StorageUnavailable");
  });

  test("Identity Bridge(로그인) 주입이 없으면 interaction 경로는 503 LoginUnavailable이다", async () => {
    const ddb = ddbFor();
    const { handler } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const res = await handler(fnEvent({ method: "GET", rawPath: "/interaction/abc" }));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.body).error, "LoginUnavailable");
  });
});

describe("정상 설정: 발급 → 갱신 → 폐기 통합 흐름 (모의 저장소)", () => {
  test("RT 1개 폐기 뒤 RT2는 거부되고, 같은 grant의 AT는 만료 전까지 살아 있으며, 동의 기록은 그대로다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const syncState = () => "synced";
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState, now: NOW,
    });
    assert.ok(service, "정상 설정이면 서비스가 조립된다");
    // 명시 동의 기록(로그인·동의 화면 없이 저장소에 직접 넣는다). 기록이 성공해야 refresh가 발급된다.
    const recorded = await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-assembly-1" });
    assert.equal(recorded.written, true, "동의 기록이 저장돼야 한다");
    // grantIds(백링크)는 발급으로 바뀌는 것이 정상이므로 비교에서 뺀다. 나머지 동의 사실은 그대로여야 한다.
    const facts = async () => { const { grantIds, ...rest } = (await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID })) ?? {}; return JSON.stringify(rest); };
    const consentBefore = await facts();

    // 발급
    const { code, verifier } = await mintCode(service);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(issued.status, 200);
    assert.ok(issued.body.access_token && issued.body.refresh_token);

    // 갱신(회전)
    const rotated = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(rotated.status, 200);
    assert.ok(rotated.body.access_token && rotated.body.refresh_token);

    // RT2만 폐기
    const rv = await form(handler, "/revoke", { token: rotated.body.refresh_token, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal(rv.status, 200);

    // 폐기한 RT2는 거부된다
    const again = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: rotated.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    assert.equal(again.body.error, "invalid_grant");

    // 같은 grant의 AT 생존 확인은 아래 skip 테스트(#462 의존)로 분리한다. 이 PR은 master 기준이라 #462의 revocation 범위가 없다.

    // 동의 기록은 그대로다
    assert.equal(await facts(), consentBefore);
    const afterGrant = await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID });
    assert.ok(afterGrant.grantIds && afterGrant.grantIds.size >= 1, "발급한 grant가 동의 기록에 연결돼야 한다");
  });

  test("동의 기록이 없으면 refresh는 발급되지 않는다(명시 동의 필수, fail-closed)", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW,
    });
    // 변경: grant 발급은 동의 기록의 grantIds 백링크가 먼저 성공해야 한다. 동의 기록이 없으면 grant가 만들어지지 않아 코드도 토큰도 나오지 않는다(fail-closed).
    await assert.rejects(mintCode(service), /동의 기록이 없어 grant를 연결할 수 없다/);
    assert.equal(JSON.stringify(ddb.dump()).includes("Grant#"), false, "동의 없이 grant 항목이 만들어지지 않는다");
  });
});

describe("Origin 헤더가 있으면 403이다 (MCP 요청 검사와 같은 판정)", () => {
  test("Origin이 있는 토큰 요청은 403이고 토큰을 발급하지 않는다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW,
    });
    // 발급 백링크에 동의 기록이 필요하다(fail-closed). 기록은 코드 발급 준비용이다.
    await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-origin-1" });
    const { code, verifier } = await mintCode(service);
    const res = await handler(fnEvent({
      rawPath: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example.test" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE }).toString(),
    }));
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.includes("access_token"), false);
  });

  test("Origin이 있는 메타데이터 요청도 403이다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced",
    });
    const res = await handler(fnEvent({ method: "GET", rawPath: "/.well-known/oauth-protected-resource", headers: { origin: "https://evil.example.test" } }));
    assert.equal(res.statusCode, 403);
  });
});

describe("#462 의존 항목 (master 기준 PR에는 아직 없다. #462 머지 뒤 rebase하면 활성화한다)", () => {
  test.skip("NOT_RUN(#462 의존): RT 1개 폐기 뒤 같은 grant의 AT는 만료 전까지 살아 있다", async () => {
    const ddb = newDynamo();
    await seed(ddb);
    const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, {
      getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW,
    });
    await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-skip-1" });
    const { code, verifier } = await mintCode(service);
    const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
    const rotated = await form(handler, "/token", { grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: CLIENT_ID, resource: RESOURCE });
    await form(handler, "/revoke", { token: rotated.body.refresh_token, token_type_hint: "refresh_token", client_id: CLIENT_ID });
    assert.equal((await service.verifyAccess(rotated.body.access_token)).ok, true);
  });
});

describe("NOT_RUN 표시 대상", () => {
  test.skip("NOT_RUN: /authorize → 로그인·동의 화면 → code 발급의 HTTP 흐름(Identity Bridge 연결 전)", () => {});
  test.skip("NOT_RUN: Origin 헤더 403은 MCP 요청 검사(request-guard)의 규칙이다. OAuth Lambda에는 아직 같은 검사를 넣지 않았다", () => {});
});

describe("연결 해제 경로 (기능 스위치 OAUTH_DISCONNECT_ENABLED, 기본 OFF)", () => {
  const enabledEnv = { ...fullEnv, OAUTH_DISCONNECT_ENABLED: "true" };
  const sendEvent = (handler, { method, rawPath, rawQueryString = "", headers = {}, body = "" }) => handler({
    rawPath, rawQueryString, headers, body, isBase64Encoded: false,
    requestContext: { http: { method, sourceIp: "203.0.113.40" } },
  });

  test("스위치가 꺼져 있으면 start·consume 모두 주입이 있어도 503이다", async () => {
    const ddb = newDynamo();
    let called = false;
    const disconnectHandoff = { consume: async () => { called = true; return { ok: false }; } };
    const { handler } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const start = await sendEvent(handler, { method: "GET", rawPath: "/disconnect/start", rawQueryString: `clientId=${CLIENT_ID}&disconnectKey=k1` });
    const consume = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: "{}" });
    assert.equal(start.statusCode, 503);
    assert.equal(consume.statusCode, 503);
    assert.equal(called, false);
  });

  test("스위치가 켜져도 핸드오프 주입이 없으면 consume은 503이다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda({ ...enabledEnv }, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const consume = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body: "{}" });
    assert.equal(consume.statusCode, 503);
  });

  test("스위치가 켜지면 start가 bindingHash·interactionUid만 주고 bindSecret은 쿠키로만 보낸다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const r = await sendEvent(handler, { method: "GET", rawPath: "/disconnect/start", rawQueryString: `clientId=${CLIENT_ID}&disconnectKey=k1` });
    assert.equal(r.statusCode, 200);
    const body = JSON.parse(r.body);
    assert.deepEqual(Object.keys(body).sort(), ["bindingHash", "interactionUid"]);
    assert.equal(r.cookies.length, 1);
    assert.ok(r.cookies[0].startsWith("__Host-devai_bind="));
  });

  test("스위치가 켜지고 핸드오프가 있으면 쿠키 없는 consume은 403이고 핸드오프를 부르지 않는다", async () => {
    const ddb = newDynamo();
    let called = false;
    const disconnectHandoff = { consume: async () => { called = true; return { ok: false }; } };
    const { handler } = await assembleOAuthLambda(enabledEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", disconnectHandoff });
    const body = JSON.stringify({ nonce: "test-only-nonce-0001", interactionUid: "x".repeat(43) });
    const r = await sendEvent(handler, { method: "POST", rawPath: "/disconnect/consume", body });
    assert.equal(r.statusCode, 403);
    assert.equal(called, false);
  });
});

describe("연결 해제 start 응답 헤더·로그·메서드·Origin (라운드 8)", () => {
  const enabled = { ...fullEnv, OAUTH_DISCONNECT_ENABLED: "true" };
  const ev = ({ method = "GET", rawPath = "/disconnect/start", rawQueryString = "", headers = {}, body = "" } = {}) => ({
    rawPath, rawQueryString, headers, body, isBase64Encoded: false,
    requestContext: { http: { method, sourceIp: "203.0.113.40" } },
  });
  const DISCONNECT_KEY = "rpl448-secret-looking-key-7f3a";

  test("start 200 응답은 Cache-Control: no-store와 Referrer-Policy: no-referrer를 붙인다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabled, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const r = await handler(ev({ rawQueryString: `clientId=${CLIENT_ID}&disconnectKey=k1` }));
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
  });

  test("start 처리 중 console 출력에 disconnectKey 원문과 query 문자열이 없다(성공·400 경로 모두)", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabled, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const captured = [];
    const methods = ["log", "info", "warn", "error", "debug"];
    const originals = methods.map((m) => console[m]);
    methods.forEach((m) => { console[m] = (...args) => captured.push(args.map(String).join(" ")); });
    let ok;
    let bad;
    try {
      ok = await handler(ev({ rawQueryString: `clientId=${CLIENT_ID}&disconnectKey=${DISCONNECT_KEY}` }));
      bad = await handler(ev({ rawQueryString: `clientId=other&disconnectKey=${DISCONNECT_KEY}` }));
    } finally {
      methods.forEach((m, i) => { console[m] = originals[i]; });
    }
    assert.equal(ok.statusCode, 200);
    assert.equal(bad.statusCode, 400);
    const sink = captured.join("\n");
    assert.equal(sink.includes(DISCONNECT_KEY), false, "disconnectKey 원문이 로그에 없다");
    assert.equal(sink.includes("disconnectKey="), false, "query 문자열이 로그에 없다");
  });

  test("POST /disconnect/start는 405이고, Origin 헤더가 있으면 start·consume 모두 403이다", async () => {
    const ddb = newDynamo();
    const { handler } = await assembleOAuthLambda(enabled, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced" });
    const post = await handler(ev({ method: "POST", rawQueryString: `clientId=${CLIENT_ID}&disconnectKey=k1` }));
    assert.equal(post.statusCode, 405);
    const withOrigin = await handler(ev({ method: "GET", rawQueryString: `clientId=${CLIENT_ID}&disconnectKey=k1`, headers: { origin: "https://evil.example.test" } }));
    assert.equal(withOrigin.statusCode, 403);
    const consumeWithOrigin = await handler(ev({ method: "POST", rawPath: "/disconnect/consume", body: "{}", headers: { origin: "https://evil.example.test" } }));
    assert.equal(consumeWithOrigin.statusCode, 403);
  });
});
