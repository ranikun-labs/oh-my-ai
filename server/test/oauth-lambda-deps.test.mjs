// 운영 진입점 의존성 조립 시험 (RPL-447 · 해제 소비 핸드오프 주입).
// defaultLoadDeps와 같은 조립 함수(buildOAuthDeps)에 가짜 SDK를 넣어, 운영 env로 로그인·해제 소비 의존성이 실제로 붙는지 확인한다.
// 가짜 DynamoDB(test/oauth/fake-dynamo.mjs)와 가짜 Parameter만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, OAUTH_DISCONNECT_ENV_NAME, OAUTH_ENV_NAMES, OAUTH_OPTIONAL_ENV_NAMES } from "../oauth/assemble.mjs";
import { buildOAuthDeps } from "../oauth/lambda-handler.mjs";
import { LOGIN_CALLBACK_PATH } from "../oauth/identity-bridge.mjs";
import { bindingHash, BIND_COOKIE_NAME, storedBindSecretHash } from "../oauth/bind.mjs";
import { DISCONNECT_INTERACTION_PREFIX } from "../oauth/disconnect-flow.mjs";
import { sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "rpl447-deps-client";
const TOKEN = "deps-token-table";
const STATUS = "deps-status-table";
const CONSENT = "deps-consent-table";
const HANDOFF = "deps-handoff-table";
const OTHER_HANDOFF = "deps-other-handoff-table"; // 설정되지 않은 다른 핸드오프 테이블(소비되면 안 된다)
const JWK_PARAM = "deps-jwk";
const COOKIE_PARAM = "deps-cookie-keys";
const ACCOUNT = "acct-deps-1";
const UID = crypto.randomBytes(32).toString("base64url");
const SECRET = crypto.randomBytes(32).toString("base64url"); // bindSecret(쿠키로만 간다)
const NONCE = crypto.randomBytes(32).toString("base64url"); // 43자 base64url
const DISCONNECT_KEY = "dk-deps-1";
const now = () => Math.floor(Date.now() / 1000);
const fakeClock = { state: () => "synced" };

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
  OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES: sha256Hex(`devai-disconnect-allow-v1:${ACCOUNT}`),
});

function makeFake() {
  return createFakeDynamo({
    schemas: {
      [TOKEN]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]), [CONSENT]: Object.freeze(["pk"]),
      [HANDOFF]: Object.freeze(["nonceHash"]), [OTHER_HANDOFF]: Object.freeze(["nonceHash"]),
    },
  });
}

async function getParameter(name) {
  if (name === JWK_PARAM) {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    return JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "deps-kid", alg: "ES256", use: "sig" });
  }
  if (name === COOKIE_PARAM) return JSON.stringify([crypto.randomBytes(32).toString("base64url")]);
  return undefined;
}

/** 운영 조립과 같은 경로: buildOAuthDeps → assembleOAuthLambda → 조립된 핸들러. 가짜 DynamoDB를 함께 돌려준다. */
async function assembledHandler(env, ddb = makeFake()) {
  const deps = await buildOAuthDeps(fakeClock, env, { sdk: { client: ddb.client, commands }, getParameter });
  const { handler, service } = await assembleOAuthLambda(env, { ...deps, now });
  return { handler, service, deps, ddb };
}

/** 해제 소비 1회 요청(쿠키·Origin 포함). */
const consumeEvent = (nonce = NONCE, interactionUid = UID) => ({
  rawPath: "/disconnect/consume",
  requestContext: { http: { method: "POST" } },
  headers: { origin: ISSUER, cookie: `${BIND_COOKIE_NAME}=${SECRET}` },
  body: JSON.stringify({ interactionUid, nonce }),
  isBase64Encoded: false,
});
const callbackEvent = { rawPath: LOGIN_CALLBACK_PATH, requestContext: { http: { method: "GET" } }, headers: {}, rawQueryString: "", body: "", isBase64Encoded: false };

/** 해제 상호작용 레코드(TOKEN 테이블)와 핸드오프 레코드를 넣는다. handoffTable로 핸드오프 테이블을 고른다. */
function seedDisconnect(ddb, handoffTable = HANDOFF) {
  ddb.rawPut(TOKEN, {
    pk: `${DISCONNECT_INTERACTION_PREFIX}${UID}`, purpose: "disconnect", clientId: CLIENT_ID,
    bindSecretHash: storedBindSecretHash(SECRET), disconnectKey: DISCONNECT_KEY, expiresAt: now() + 600,
  });
  ddb.rawPut(handoffTable, {
    nonceHash: sha256Hex(NONCE), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(SECRET, UID),
    createdAt: now() - 1, expiresAt: now() + 60, purpose: "disconnect", disconnectKey: DISCONNECT_KEY, interactionUid: UID,
  });
}

describe("RPL-447 운영 의존성 조립: 로그인·해제 소비 주입", () => {
  test("(a) 운영 env가 완비되면 loginBridge와 disconnectHandoff가 모두 주입된다", async () => {
    const deps = await buildOAuthDeps(fakeClock, fullEnv(), { sdk: { client: makeFake().client, commands }, getParameter });
    assert.equal(typeof deps.loginBridge?.consume, "function", "loginBridge 누락");
    assert.equal(typeof deps.disconnectHandoff?.consume, "function", "disconnectHandoff 누락(해제 소비가 503으로 닫힌다)");
    assert.ok(deps.loginStep2, "loginStep2 누락");
  });

  test("(b) 핸드오프 테이블 env가 없으면 두 의존성 모두 없고, 각 경로는 닫힌다", async () => {
    const env = fullEnv();
    delete env[OAUTH_OPTIONAL_ENV_NAMES.handoffTable];
    const deps = await buildOAuthDeps(fakeClock, env, { sdk: { client: makeFake().client, commands }, getParameter });
    assert.equal(deps.loginBridge, undefined);
    assert.equal(deps.disconnectHandoff, undefined);
    const { handler, service } = await assembledHandler(env);
    assert.ok(service, "기본 설정은 조립돼야 한다");
    const consume = await handler(consumeEvent(), {});
    assert.equal(consume.statusCode, 503);
    assert.equal(JSON.parse(consume.body).error, "DisconnectUnavailable");
    // 로그인 콜백 경로는 loginCallbackPath가 없으면 라우터가 404로 닫는다(기존 동작). 핵심 조건은 성공(2xx·3xx)이 아니라는 것이다.
    const callback = await handler(callbackEvent, {});
    assert.ok([404, 503].includes(callback.statusCode), `로그인 콜백이 닫히지 않았다: ${callback.statusCode}`);
  });

  test("(c) env 완비 시 조립된 핸들러의 /disconnect/consume과 로그인 콜백은 서버 오류(5xx)가 아니다", async () => {
    const { handler, service } = await assembledHandler(fullEnv());
    assert.ok(service, "조립이 실패하면 안 된다");
    const consume = await handler(consumeEvent(), {});
    assert.ok(consume.statusCode < 500, `해제 소비가 서버 오류다: ${consume.statusCode}`);
    const callback = await handler(callbackEvent, {});
    assert.ok(callback.statusCode < 500, `로그인 콜백이 서버 오류다: ${callback.statusCode}`);
  });

  test("(e) 설정된 핸드오프 테이블의 레코드는 1회 소비되고 두 번째는 거부된다(조립 경로 왕복)", async () => {
    const { handler, ddb } = await assembledHandler(fullEnv());
    seedDisconnect(ddb, HANDOFF);
    const first = await handler(consumeEvent(), {});
    assert.equal(first.statusCode, 200, `1회째 소비 실패: ${first.statusCode} ${first.body}`);
    assert.equal(first.headers?.["cache-control"], "no-store");
    const row = ddb.rawGet(HANDOFF, { nonceHash: sha256Hex(NONCE) });
    assert.ok(row?.consumedAt !== undefined, "핸드오프가 소비 표식을 남기지 않았다");
    const second = await handler(consumeEvent(), {});
    assert.equal(second.statusCode, 403, `2회째가 거부되지 않았다: ${second.statusCode}`);
    assert.equal(JSON.parse(second.body).error, "disconnect_denied");
  });

  test("(f) 설정되지 않은 다른 테이블의 레코드는 소비되지 않는다", async () => {
    const { handler, ddb } = await assembledHandler(fullEnv());
    seedDisconnect(ddb, OTHER_HANDOFF);
    const res = await handler(consumeEvent(), {});
    assert.equal(res.statusCode, 403, `다른 테이블 레코드가 소비됐다: ${res.statusCode}`);
    const row = ddb.rawGet(OTHER_HANDOFF, { nonceHash: sha256Hex(NONCE) });
    assert.equal(row?.consumedAt, undefined, "다른 테이블의 레코드에 소비 표식이 생겼다");
  });

  test("(d) 해제 소비 응답은 no-store이고 설정 값·비밀값을 담지 않는다", async () => {
    const { handler, ddb } = await assembledHandler(fullEnv());
    seedDisconnect(ddb, HANDOFF);
    const res = await handler(consumeEvent(), {});
    assert.equal(res.headers?.["cache-control"], "no-store");
    for (const secret of [SECRET, NONCE, TOKEN, HANDOFF]) assert.ok(!String(res.body).includes(secret));
  });
});
