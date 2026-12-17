// 운영 진입점 의존성 조립 시험 (RPL-447 · 해제 소비 주입 누락 수정).
// defaultLoadDeps와 같은 조립 함수(buildOAuthDeps)에 가짜 SDK를 넣어, 운영 env로 로그인·해제 소비 의존성이 실제로 붙는지 확인한다.
// 가짜 DynamoDB(test/oauth/fake-dynamo.mjs)와 가짜 Parameter만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, OAUTH_DISCONNECT_ENV_NAME, OAUTH_ENV_NAMES, OAUTH_OPTIONAL_ENV_NAMES } from "../oauth/assemble.mjs";
import { buildOAuthDeps } from "../oauth/lambda-handler.mjs";
import { LOGIN_CALLBACK_PATH } from "../oauth/identity-bridge.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "rpl447-deps-client";
const TOKEN = "deps-token-table";
const STATUS = "deps-status-table";
const CONSENT = "deps-consent-table";
const HANDOFF = "deps-handoff-table";
const JWK_PARAM = "deps-jwk";
const COOKIE_PARAM = "deps-cookie-keys";
const now = () => Math.floor(Date.now() / 1000);

const fullEnv = () => ({
  [OAUTH_ENV_NAMES.issuer]: ISSUER,
  [OAUTH_ENV_NAMES.resourceId]: RESOURCE,
  [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
  [OAUTH_ENV_NAMES.tokenTable]: TOKEN,
  [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
  [OAUTH_ENV_NAMES.consentTable]: CONSENT,
  [OAUTH_ENV_NAMES.providerJwkParam]: JWK_PARAM,
  [OAUTH_ENV_NAMES.cookieKeysParam]: COOKIE_PARAM,
  [OAUTH_OPTIONAL_ENV_NAMES.consentPath]: "/oauth-consent",
  [OAUTH_OPTIONAL_ENV_NAMES.identityLoginUrl]: "https://identity.example.test/login",
  [OAUTH_OPTIONAL_ENV_NAMES.handoffTable]: HANDOFF,
  [OAUTH_OPTIONAL_ENV_NAMES.origin]: ISSUER,
  [OAUTH_DISCONNECT_ENV_NAME]: "true",
});

const fakeClock = { state: () => "synced" };

function makeSdk() {
  const ddb = createFakeDynamo({ schemas: { [TOKEN]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]), [CONSENT]: Object.freeze(["pk"]), [HANDOFF]: Object.freeze(["nonceHash"]) } });
  return { client: ddb.client, commands };
}

async function getParameter(name) {
  if (name === JWK_PARAM) {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    return JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "deps-kid", alg: "ES256", use: "sig" });
  }
  if (name === COOKIE_PARAM) return JSON.stringify([crypto.randomBytes(32).toString("base64url")]);
  return undefined;
}

/** 운영 조립과 같은 경로: buildOAuthDeps → assembleOAuthLambda → 조립된 핸들러. */
async function assembledHandler(env) {
  const sdk = makeSdk();
  const deps = await buildOAuthDeps(fakeClock, env, { sdk, getParameter });
  const { handler, service } = await assembleOAuthLambda(env, { ...deps, now });
  return { handler, service, deps };
}

const consumeEvent = { rawPath: "/disconnect/consume", requestContext: { http: { method: "POST" } }, headers: { origin: ISSUER }, body: "", isBase64Encoded: false };
const callbackEvent = { rawPath: LOGIN_CALLBACK_PATH, requestContext: { http: { method: "GET" } }, headers: {}, rawQueryString: "", body: "", isBase64Encoded: false };

describe("RPL-447 운영 의존성 조립: 로그인·해제 소비 주입", () => {
  test("(a) 운영 env가 완비되면 loginBridge와 disconnectHandoff가 모두 주입된다", async () => {
    const deps = await buildOAuthDeps(fakeClock, fullEnv(), { sdk: makeSdk(), getParameter });
    assert.equal(typeof deps.loginBridge?.consume, "function", "loginBridge 누락");
    assert.equal(typeof deps.disconnectHandoff?.consume, "function", "disconnectHandoff 누락(해제 소비가 503으로 닫힌다)");
    assert.ok(deps.loginStep2, "loginStep2 누락");
  });

  test("(b) 핸드오프 테이블 env가 없으면 두 의존성 모두 없고, 각 경로는 503으로 닫힌다", async () => {
    const env = fullEnv();
    delete env[OAUTH_OPTIONAL_ENV_NAMES.handoffTable];
    const deps = await buildOAuthDeps(fakeClock, env, { sdk: makeSdk(), getParameter });
    assert.equal(deps.loginBridge, undefined);
    assert.equal(deps.disconnectHandoff, undefined);
    const { handler, service } = await assembledHandler(env);
    assert.ok(service, "기본 설정은 조립돼야 한다");
    const consume = await handler(consumeEvent, {});
    assert.equal(consume.statusCode, 503);
    assert.equal(JSON.parse(consume.body).error, "DisconnectUnavailable");
    // 로그인 콜백 경로는 loginCallbackPath가 없으면 라우터가 404로 닫는다(기존 동작). 핵심 조건은 성공(2xx·3xx)이 아니라는 것이다.
    const callback = await handler(callbackEvent, {});
    assert.ok([404, 503].includes(callback.statusCode), `로그인 콜백이 닫히지 않았다: ${callback.statusCode}`);
    assert.ok(callback.statusCode >= 400);
  });

  test("(c) env 완비 시 조립된 핸들러의 /disconnect/consume과 로그인 콜백은 503이 아니다", async () => {
    const { handler, service } = await assembledHandler(fullEnv());
    assert.ok(service, "조립이 실패하면 안 된다");
    const consume = await handler(consumeEvent, {});
    assert.notEqual(consume.statusCode, 503, `해제 소비가 503이다: ${consume.body}`);
    assert.ok(!String(consume.body).includes("DisconnectUnavailable"));
    const callback = await handler(callbackEvent, {});
    assert.notEqual(callback.statusCode, 503, `로그인 콜백이 503이다: ${callback.body}`);
    assert.ok(!String(callback.body).includes("LoginUnavailable"));
  });

  test("(d) 해제 소비 응답은 no-store이고 설정 값·비밀값을 담지 않는다", async () => {
    const { handler } = await assembledHandler(fullEnv());
    const consume = await handler(consumeEvent, {});
    assert.equal(consume.headers?.["cache-control"], "no-store");
    assert.ok(!String(consume.body).includes(TOKEN));
    assert.ok(!String(consume.body).includes(HANDOFF));
  });
});
