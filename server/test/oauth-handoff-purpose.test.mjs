// 핸드오프 용도 구분과 연결 해제 재시도 (RPL-557, 계약 §10.2.b, T8 (아)·(거)·(너)).
// 조립된 핸들러와 실제 소비 조건을 쓴다. 가짜 DynamoDB·Parameter만 쓰고 AWS와 Identity는 부르지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, OAUTH_DISCONNECT_ENV_NAME, OAUTH_ENV_NAMES, OAUTH_OPTIONAL_ENV_NAMES } from "../oauth/assemble.mjs";
import { BIND_COOKIE_NAME } from "../oauth/bind.mjs";
import { consentKey } from "../oauth/consent-store.mjs";
import { disconnectOpKey } from "../oauth/disconnect.mjs";
import { DISCONNECT_INTERACTION_PREFIX } from "../oauth/disconnect-flow.mjs";
import { pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { createDisconnectHandoffConsumer, createLoginBridgeConsumer, DISCONNECT_PURPOSE, LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { buildOAuthDeps } from "../oauth/lambda-handler.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RETURN_URL = "https://fe.example.test/disconnect";
const CLIENT_ID = "purpose-client";
const ACCOUNT = "acct-purpose";
const KEY = "purpose-disconnect-key";
const [TOKEN, STATUS, CONSENT, HANDOFF] = ["pp-token", "pp-status", "pp-consent", "pp-handoff"];
const T0 = 1_800_000_000;
const random = () => crypto.randomBytes(32).toString("base64url");
const GRANTED = { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED", version: 1 };

const newDynamo = () => createFakeDynamo({ schemas: { [TOKEN]: ["pk"], [STATUS]: ["accountId"], [CONSENT]: ["pk"], [HANDOFF]: ["nonceHash"] } });
const handoffRow = (ddb, nonce) => ddb.rawGet(HANDOFF, { nonceHash: sha256Hex(nonce) });

describe("핸드오프는 발급된 용도로만 소비된다 (T8 (아)·(거))", () => {
  const BINDING = "purpose-binding-hash";
  const CONSUMERS = {
    [LOGIN_BRIDGE_PURPOSE]: (ddb) => createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => T0, accountStatusOf: async () => GRANTED }),
    [DISCONNECT_PURPOSE]: (ddb) => createDisconnectHandoffConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => T0 }),
  };
  // 두 용도에 필요한 속성을 모두 채운다. 용도만으로 갈리는지 보기 위해서다.
  const seed = (ddb, purpose) => {
    const nonce = random();
    const row = {
      nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: BINDING, createdAt: T0 - 1, expiresAt: T0 + 60,
      consentedAt: T0 - 1, scope: "mcp:read", disconnectKey: KEY, interactionUid: "purpose-uid",
    };
    if (purpose !== undefined) row.purpose = purpose;
    ddb.rawPut(HANDOFF, row);
    return { nonce, row };
  };

  for (const [own, build] of Object.entries(CONSUMERS)) {
    test(`${own} 소비자: 같은 용도는 소비한다(대조)`, async () => {
      const ddb = newDynamo();
      const { nonce, row } = seed(ddb, own);
      assert.equal((await build(ddb).consume({ nonce, bindingHash: BINDING, clientId: CLIENT_ID })).ok, true);
      assert.deepEqual(handoffRow(ddb, nonce), { ...row, consumedAt: T0 });
    });

    const others = [LOGIN_BRIDGE_PURPOSE, DISCONNECT_PURPOSE, "beta_signup", "unknown_purpose", undefined].filter((p) => p !== own);
    for (const purpose of others) {
      test(`${own} 소비자: 용도가 ${purpose ?? "없는"} 기록은 거부하고 그대로 둔다`, async () => {
        const ddb = newDynamo();
        const { nonce, row } = seed(ddb, purpose);
        // 요청에 용도를 실어도 조건은 서버 상수로만 정해진다.
        const res = await build(ddb).consume({ nonce, bindingHash: BINDING, clientId: CLIENT_ID, purpose });
        assert.deepEqual(res, { ok: false, status: 403, error: "login_denied" });
        assert.deepEqual(handoffRow(ddb, nonce), row, "소비 표식과 다른 속성이 바뀌지 않는다");
      });
    }
  }
});

const env = {
  [OAUTH_ENV_NAMES.issuer]: ISSUER,
  [OAUTH_ENV_NAMES.resourceId]: "https://mcp.example.test/mcp",
  [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
  [OAUTH_ENV_NAMES.tokenTable]: TOKEN,
  [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
  [OAUTH_ENV_NAMES.consentTable]: CONSENT,
  [OAUTH_ENV_NAMES.providerJwkParam]: "pp-jwk",
  [OAUTH_ENV_NAMES.cookieKeysParam]: "pp-cookie",
  [OAUTH_OPTIONAL_ENV_NAMES.handoffTable]: HANDOFF,
  [OAUTH_OPTIONAL_ENV_NAMES.origin]: ISSUER,
  [OAUTH_DISCONNECT_ENV_NAME]: "true",
  OAUTH_DISCONNECT_RETURN_URL: RETURN_URL,
  OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES: sha256Hex(`devai-disconnect-allow-v1:${ACCOUNT}`),
};
const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const PARAMETERS = {
  "pp-jwk": JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "pp-kid", alg: "ES256", use: "sig" }),
  "pp-cookie": JSON.stringify([random()]),
};

/** 조립된 해제 경로. 시각은 w.t로 옮긴다. */
async function world() {
  const ddb = newDynamo();
  const w = { ddb, t: T0 };
  const now = () => w.t;
  const getParameter = async (n) => PARAMETERS[n];
  const deps = await buildOAuthDeps({ state: () => "synced" }, env, { sdk: { client: ddb.client, commands }, getParameter });
  // 운영 조립의 소비자는 실제 시계를 쓴다. 시험 시각에 맞춘 같은 소비자로 바꾼다.
  deps.disconnectHandoff = createDisconnectHandoffConsumer({ client: ddb.client, commands, tableName: HANDOFF, now });
  const { handler } = await assembleOAuthLambda(env, { ...deps, now });
  const call = (method, rawPath, { query = "", cookie, body = "" } = {}) => handler({
    rawPath, rawQueryString: query, body, isBase64Encoded: false, headers: { ...(method === "POST" ? { origin: ISSUER } : {}), ...(cookie ? { cookie } : {}) },
    requestContext: { http: { method, sourceIp: "203.0.113.41" } },
  });

  ddb.rawPut(STATUS, GRANTED);
  w.connect = (grantIds, consentedAt) => {
    ddb.rawPut(TOKEN, { pk: pkFor("Grant", grantIds.at(-1)), model: "Grant", accountId: ACCOUNT, clientId: CLIENT_ID, consentedAt, ttl: w.t + 86400 });
    ddb.rawPut(CONSENT, { ...ddb.rawGet(CONSENT, { pk: consentKey(ACCOUNT, CLIENT_ID) }), pk: consentKey(ACCOUNT, CLIENT_ID), accountId: ACCOUNT, clientId: CLIENT_ID, consentedAt, backlinkTracked: true, grantIds: new Set(grantIds) });
  };
  w.grant = (id) => ddb.rawGet(TOKEN, { pk: pkFor("Grant", id) });
  w.operations = () => ddb.dump().filter((r) => r.table === TOKEN && typeof r.item.disconnectId === "string" && r.item.d !== undefined).map((r) => r.item);
  /** 해제를 처음부터 시작한다. 쿠키 없는 브라우저다. Identity가 쓰는 핸드오프까지 만든다. */
  w.begin = async (purpose = DISCONNECT_PURPOSE) => {
    const r = await call("GET", "/disconnect/start", { query: new URLSearchParams({ clientId: CLIENT_ID, disconnectKey: KEY }).toString() });
    assert.equal(r.statusCode, 303);
    const fragment = new URLSearchParams(new URL(r.headers.location).hash.slice(1));
    const a = { uid: fragment.get("interactionUid"), bindingHash: fragment.get("bindingHash"), cookie: r.cookies.find((c) => c.startsWith(`${BIND_COOKIE_NAME}=`)).split(";")[0], nonce: random() };
    ddb.rawPut(HANDOFF, {
      nonceHash: sha256Hex(a.nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: a.bindingHash, createdAt: w.t, expiresAt: w.t + 60,
      purpose, disconnectKey: KEY, interactionUid: a.uid, consentedAt: w.t,
    });
    return a;
  };
  w.consume = async ({ nonce, uid, cookie }, extra = {}) => {
    const r = await call("POST", "/disconnect/consume", { cookie, body: JSON.stringify({ nonce, interactionUid: uid, ...extra }) });
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  return w;
}

describe("해제 요청은 핸드오프 용도를 바꿀 수 없다 (T8 (거))", () => {
  test("다른 용도의 핸드오프는 본문에 용도를 실어도 거부되고, 핸드오프와 연결이 그대로다", async () => {
    const w = await world();
    w.connect(["g-1"], T0 - 100);
    const a = await w.begin(LOGIN_BRIDGE_PURPOSE);
    const before = handoffRow(w.ddb, a.nonce);
    for (const purpose of [undefined, LOGIN_BRIDGE_PURPOSE, DISCONNECT_PURPOSE]) {
      assert.deepEqual(await w.consume(a, purpose ? { purpose } : {}), { status: 403, body: { error: "disconnect_denied" } });
    }
    assert.deepEqual(handoffRow(w.ddb, a.nonce), before);
    assert.notEqual(w.grant("g-1").revoked, true);
    assert.deepEqual(w.operations(), []);
  });
});

describe("해제 응답을 받지 못해도 같은 키로 처음부터 다시 할 수 있다 (T8 (너))", () => {
  test("새 시작 값으로 진행되고, 처음의 해제 번호와 범위를 유지하며, 그 뒤의 새 연결은 남긴다", async () => {
    const w = await world();
    w.connect(["g-old"], T0 - 100);
    const first = await w.begin();
    const lost = await w.consume(first); // 이용자는 이 응답을 받지 못했다
    assert.deepEqual([lost.status, lost.body.status], [200, "completed"]);
    assert.equal(w.grant("g-old").revoked, true);
    assert.equal(w.ddb.rawGet(TOKEN, { pk: `${DISCONNECT_INTERACTION_PREFIX}${first.uid}` }), undefined, "해제 시작 기록이 지워졌다");
    const [operation] = w.operations();
    assert.deepEqual([operation.pk, operation.d], [disconnectOpKey(ACCOUNT, CLIENT_ID, KEY), T0]);

    w.t = T0 + 120;
    w.connect(["g-old", "g-new"], w.t);
    w.t += 60;
    const second = await w.begin();
    for (const k of ["uid", "cookie", "bindingHash", "nonce"]) assert.notEqual(second[k], first[k], `${k}가 새 값이다`);

    // 이전 값으로는 소비되지 않고, 새 핸드오프도 건드리지 않는다.
    for (const mixed of [first, { ...second, nonce: first.nonce }, { ...second, uid: first.uid }]) {
      assert.deepEqual(await w.consume(mixed), { status: 403, body: { error: "disconnect_denied" } });
    }
    assert.equal(handoffRow(w.ddb, second.nonce).consumedAt, undefined);

    const again = await w.consume(second);
    assert.deepEqual(again, { status: 200, body: { status: "incomplete", disconnectId: lost.body.disconnectId, newerConnection: true } });
    assert.deepEqual(w.operations(), [operation], "해제 번호와 시각이 그대로다");
    assert.notEqual(w.grant("g-new").revoked, true, "해제 뒤에 만든 연결은 폐기하지 않는다");
  });

  test("새 연결이 없으면 같은 해제 번호로 완료된다", async () => {
    const w = await world();
    w.connect(["g-old"], T0 - 100);
    const lost = await w.consume(await w.begin());
    w.t = T0 + 120;
    assert.deepEqual(await w.consume(await w.begin()), { status: 200, body: { status: "completed", disconnectId: lost.body.disconnectId } });
    assert.equal(w.operations().length, 1);
  });

  test("키 기록을 읽지 못하면 새 해제 시각을 만들지 않고 거부한다", async () => {
    const w = await world();
    w.connect(["g-old"], T0 - 100);
    await w.consume(await w.begin());
    const before = w.operations();
    w.t = T0 + 120;
    const second = await w.begin();
    w.ddb.client.hook = async (name, input) => {
      if (name === "GetCommand" && input.Key?.pk === disconnectOpKey(ACCOUNT, CLIENT_ID, KEY)) throw Object.assign(new Error("injected"), { name: "InternalServerError" });
    };
    const r = await w.consume(second);
    assert.deepEqual([r.status, r.body.error, r.body.status], [503, "DisconnectUnavailable", undefined]); // 완료 화면은 200의 completed만 "완료"로 보인다
    assert.deepEqual(w.operations(), before);
  });
});
