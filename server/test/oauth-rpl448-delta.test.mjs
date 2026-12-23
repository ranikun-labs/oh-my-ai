// RPL-448 외부 Delta 검수 지적 4건(O472-M01·O472-M02·472-02·O472-DM01)의 회귀 테스트.
// 각 테스트는 수정 전 코드(3c81a39)에서 행동으로 FAIL해야 한다(모듈 import 실패가 아니라 동작 차이로 실패한다).
// 실제 oidc-provider 조립 경로와 가짜 DynamoDB만 쓴다. AWS·Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, OAUTH_ENV_NAMES, OAUTH_OPTIONAL_ENV_NAMES } from "../oauth/assemble.mjs";
import { createLoginBridgeConsumer, LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { createConsentStore, consentKey, createGrantBacklink, grantIdsOf } from "../oauth/consent-store.mjs";
import { createBacklinkEnumerator } from "../oauth/backlink-proof.mjs";
import { createDynamoAdapterFactory, drainRevokeRetries, pkFor, revokeRetryPk, REVOKE_RETRY_PENDING, sha256Hex, StorageUnavailableError } from "../oauth/dynamo-adapter.mjs";
import { bindingHash, storedBindSecretHash } from "../oauth/bind.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { activeAccount, commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

// ---------- 공통 ----------
const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "rpl448-delta-client";
const ACCOUNT = "acct-delta-1";
const TABLE = "delta-token-table";
const STATUS = "delta-status-table";
const CONSENT = "delta-consent-table";
const HANDOFF = "delta-handoff-table";
const INTERACTION = "delta-interaction-table";
const DDB_OF = new WeakMap();
const JWK_PARAM = "delta-jwk";
const COOKIE_PARAM = "delta-cookie-keys";
const BASE = "/oauth-consent";
const LOGIN_CB = `${BASE}/login-callback`;
const NONCE = "delta-login-nonce-0123456789abcdef0123";
const BIND_SECRET = "delta-bind-secret-".padEnd(43, "x");
const HOUR = 3600;
const DAY = 24 * HOUR;
const now = () => Math.floor(Date.now() / 1000);

const fullEnv = {
  [OAUTH_ENV_NAMES.issuer]: ISSUER,
  [OAUTH_ENV_NAMES.resourceId]: RESOURCE,
  [OAUTH_ENV_NAMES.clientId]: CLIENT_ID,
  [OAUTH_ENV_NAMES.tokenTable]: TABLE,
  [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
  [OAUTH_ENV_NAMES.consentTable]: CONSENT,
  [OAUTH_ENV_NAMES.providerJwkParam]: JWK_PARAM,
  [OAUTH_ENV_NAMES.cookieKeysParam]: COOKIE_PARAM,
  [OAUTH_OPTIONAL_ENV_NAMES.consentPath]: BASE,
};

function parameterStore() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "delta-kid", alg: "ES256", use: "sig" };
  const values = { [JWK_PARAM]: JSON.stringify(jwk), [COOKIE_PARAM]: JSON.stringify([crypto.randomBytes(32).toString("base64url")]) };
  return async (name) => values[name];
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");
function parseJson(text) { try { return text ? JSON.parse(text) : {}; } catch { return {}; } }
const pathOf = (loc) => { const u = new URL(loc, ISSUER); return `${u.pathname}${u.search}`; };
const uidOf = (loc) => new URL(loc, ISSUER).pathname.split("/").pop();
const codeOf = (loc) => { try { return new URL(loc).searchParams.get("code"); } catch { return null; } };
const authQuery = (state) => new URLSearchParams({
  client_id: CLIENT_ID, response_type: "code", redirect_uri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
  resource: RESOURCE, code_challenge: b64u(crypto.createHash("sha256").update(`v-${state}`).digest()), code_challenge_method: "S256", state,
}).toString();

async function setup() {
  const ddb = createFakeDynamo({ schemas: { [CONSENT]: Object.freeze(["pk"]), [HANDOFF]: Object.freeze(["nonceHash"]), [INTERACTION]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]) } });
  ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
  const loginLoadInteraction = async (uid) => (await ddb.client.send(new commands.GetCommand({
    TableName: INTERACTION, Key: { pk: `LoginInteraction#${uid}` }, ConsistentRead: true,
  })))?.Item;
  seedHandoff(ddb, NONCE);
  const loginBridge = createLoginBridgeConsumer({
    client: ddb.client, commands, tableName: HANDOFF, now, accountStatusOf: async () => ({ accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" }),
  });
  const { handler, consentStore } = await assembleOAuthLambda(fullEnv, {
    getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now,
    loginBridge, loginCallbackPath: LOGIN_CB, loginNonceParam: "bridge", loginLoadInteraction,
  });
  DDB_OF.set(handler, ddb);
  return { ddb, handler, consentStore };
}

function client(handler) {
  const jar = new Map();
  const absorb = (res) => {
    for (const c of res.cookies ?? []) {
      const pair = c.split(";")[0];
      const i = pair.indexOf("=");
      if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  };
  const call = async (method, path, { query = "", body = "", headers = {} } = {}) => {
    const res = await handler({
      rawPath: path, rawQueryString: query, headers, body, isBase64Encoded: false,
      cookies: [...jar].map(([k, v]) => `${k}=${v}`),
      requestContext: { http: { method, sourceIp: "203.0.113.41" } },
    });
    absorb(res);
    return { status: res.statusCode, location: res.headers?.location ?? "", body: parseJson(res.body) };
  };
  return { call, setCookie: (name, value) => jar.set(name, value), handler };
}

function seedHandoff(ddb, nonce) {
  ddb.rawPut(HANDOFF, {
    nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(BIND_SECRET, "x"),
    createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
  });
}

// 로그인 시작을 흉내 낸다(테스트 전용). 실제 로그인 시작 경로는 Lambda 연결 PR이 만든다.
function simulateLoginStart(ddb, c, uid, nonce = NONCE) {
  ddb.rawPut(INTERACTION, { pk: `LoginInteraction#${uid}`, purpose: "login", clientId: CLIENT_ID, bindSecretHash: storedBindSecretHash(BIND_SECRET), expiresAt: now() + 600 });
  ddb.rawPut(HANDOFF, {
    nonceHash: sha256Hex(nonce), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: bindingHash(BIND_SECRET, uid),
    createdAt: now() - 1, expiresAt: now() + 600, purpose: LOGIN_BRIDGE_PURPOSE, scope: "mcp:read", consentedAt: now() - 1,
  });
  c.setCookie("__Host-devai_bind", BIND_SECRET);
}

/** /authorize를 시작하고 로그인·재개까지 해서 동의 단계 uid를 얻는다. 이 시점이 "최초 인가 요청"이다. */
async function reachConsent(c, state, nonce = NONCE) {
  const started = await c.call("GET", "/authorize", { query: authQuery(state) });
  assert.equal(started.status, 303);
  const uid = uidOf(started.location);
  simulateLoginStart(DDB_OF.get(c.handler), c, uid, nonce);
  const login = await c.call("GET", LOGIN_CB, { query: `?bridge=${nonce}&uid=${uid}` });
  assert.equal(login.status, 303);
  const resumed = await c.call("GET", pathOf(login.location));
  assert.ok(resumed.location.startsWith(`${BASE}/`), "로그인 뒤 동의 프롬프트로 간다");
  return uidOf(resumed.location);
}

async function finishConsent(c, uid) {
  const step = await c.call("GET", `${BASE}/${uid}`);
  if (step.status !== 303) return { code: null, location: "" };
  const back = await c.call("GET", pathOf(step.location));
  return { code: codeOf(back.location), location: back.location };
}

// ---------- O472-M02: 묘비·증명되지 않은 기록을 완료로 올리지 않는다 ----------
describe("O472-M02 · 기록이 사라진 뒤 생긴 묘비는 Grant 0개로 증명되지 않는다", () => {
  const TB = "delta-m02-consent";
  const TT = "delta-m02-token";
  const ACC = "acct-m02";
  const CLI = "client-m02";

  test("Grant가 남아 있고 동의 기록이 사라진 뒤 해제가 묘비를 만들면 열거는 확정 불가(incomplete)다", async () => {
    const ddb = createFakeDynamo({ schemas: { [TB]: Object.freeze(["pk"]), [TT]: Object.freeze(["pk"]) } });
    ddb.rawPut(TT, { pk: pkFor("Grant", "g-orphan"), model: "Grant", grantId: "g-orphan", accountId: ACC, clientId: CLI, consentedAt: 900 });
    // 동의 기록은 없다(TTL 경과 등으로 사라진 상태)
    const store = createConsentStore({ client: ddb.client, commands, tableName: TB, now: () => 1000, syncState: () => "synced" });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectedAt: 1000, disconnectId: "dx-m02" });
    const r = await createBacklinkEnumerator({ client: ddb.client, commands, grantTable: TT, consentTable: TB })({ accountId: ACC, clientId: CLI });
    assert.equal(r.complete, false, "묘비는 Grant 0개의 증명이 아니다(살아 있는 g-orphan을 놓치면 안 된다)");
  });

  test("양성 대조: 살아 있는 동의 기록(record로 쓴 것)에 Grant가 없으면 증명된 0개로 완료다", async () => {
    const ddb = createFakeDynamo({ schemas: { [TB]: Object.freeze(["pk"]), [TT]: Object.freeze(["pk"]) } });
    await createConsentStore({ client: ddb.client, commands, tableName: TB, now: () => 1000, syncState: () => "synced" })
      .record({ accountId: ACC, clientId: CLI, resource: RESOURCE, consentedAt: 1000, consentRef: "m02-ok" });
    const r = await createBacklinkEnumerator({ client: ddb.client, commands, grantTable: TT, consentTable: TB })({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: true, grants: [] });
  });
});

// ---------- 472-02: 재시도 표식의 식별자·재시도 이유·범위 ----------
describe("472-02 · RevokeRetry 표식은 해제 식별자를 기록하고 범위가 불완전하면 폐기하지 않는다", () => {
  const T = "delta-retry-token";
  const ACC = "acct-retry-1";
  const CLI = "client-retry-1";
  const D = 1000;
  const OP_KEY = "DisconnectOp#op-retry-1"; // 해제 매핑 키(disconnect.mjs의 DisconnectOp#<해시>)
  const scope = { accountId: ACC, clientId: CLI, disconnectedAt: D, disconnectId: "dx-retry-1", disconnectKey: OP_KEY };
  const grantRow = (id, consentedAt) => ({ pk: pkFor("Grant", id), model: "Grant", grantId: id, accountId: ACC, clientId: CLI, consentedAt });
  const adapterOver = (client) => createDynamoAdapterFactory({
    client, commands, tableName: T, now: () => D + 500, retry: { attempts: 1, sleep: async () => {} },
  })("Grant");
  const drain = (ddb, grantIds) => drainRevokeRetries({
    client: ddb.client, commands, tableName: T, grantIds, now: () => D + 10000, log: () => {}, retry: { attempts: 1, sleep: async () => {} },
  });
  const throttleGrantUpdate = (ddb, grantId) => ({
    send: async (cmd) => {
      if (cmd.constructor.name === "UpdateCommand" && cmd.input.Key.pk === pkFor("Grant", grantId)) {
        throw Object.assign(new Error("throttle"), { name: "ThrottlingException" });
      }
      return ddb.client.send(cmd);
    },
  });

  test("(a) 해제 재시도 표식에 disconnectId·disconnectKey와 재시도 이유를 기록한다", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    ddb.rawPut(T, grantRow("g-a", D - 100));
    await assert.rejects(adapterOver(throttleGrantUpdate(ddb, "g-a")).revokeGrantRecord("g-a", scope));
    const m = ddb.rawGet(T, { pk: revokeRetryPk("g-a") });
    assert.ok(m, "폐기 실패 뒤 표식이 남는다");
    assert.equal(m.retryReason, "disconnect");
    assert.equal(m.disconnectId, "dx-retry-1", "표식에 해제 식별자가 있다");
    assert.equal(m.disconnectKey, OP_KEY, "표식에 해제 요청 키가 있다");
  });

  test("(b) 해제 재시도인데 범위가 없으면 폐기하지 않고 표식과 Grant를 그대로 둔다(무범위 폐기 금지, 계약 #100)", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    ddb.rawPut(T, grantRow("g-b", D - 100));
    ddb.rawPut(T, { pk: revokeRetryPk("g-b"), retryGrantId: "g-b", attempts: 0, nextAt: 0, createdAt: 1, retryPending: REVOKE_RETRY_PENDING, retryReason: "disconnect" });
    const s = await drain(ddb, ["g-b"]);
    assert.notEqual(ddb.rawGet(T, { pk: pkFor("Grant", "g-b") }).revoked, true, "범위 없는 재시도로 Grant를 폐기하면 안 된다");
    assert.ok(ddb.rawGet(T, { pk: revokeRetryPk("g-b") }), "표식을 지우지 않는다");
    assert.equal(s.invalidScope, 1, "경보로 집계한다");
  });

  test("(b') 해제 재시도인데 해제 식별자가 빠진 표식도 폐기하지 않는다", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    ddb.rawPut(T, grantRow("g-b2", D - 100));
    ddb.rawPut(T, {
      pk: revokeRetryPk("g-b2"), retryGrantId: "g-b2", attempts: 0, nextAt: 0, createdAt: 1, retryPending: REVOKE_RETRY_PENDING,
      retryReason: "disconnect", scope: { accountId: ACC, clientId: CLI, disconnectedAt: D },
    });
    const s = await drain(ddb, ["g-b2"]);
    assert.notEqual(ddb.rawGet(T, { pk: pkFor("Grant", "g-b2") }).revoked, true);
    assert.ok(ddb.rawGet(T, { pk: revokeRetryPk("g-b2") }));
    assert.equal(s.invalidScope, 1);
  });

  test("(c) 다른 해제 요청의 표식이 있으면 범위를 넓히지 않고 새 요청을 조용히 버리지 않는다(충돌로 던진다)", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    ddb.rawPut(T, grantRow("g-c", D - 100));
    const older = { accountId: ACC, clientId: CLI, disconnectedAt: 500, disconnectId: "dx-old", disconnectKey: "DisconnectOp#op-old" };
    ddb.rawPut(T, {
      pk: revokeRetryPk("g-c"), retryGrantId: "g-c", attempts: 0, nextAt: 0, createdAt: 1, retryPending: REVOKE_RETRY_PENDING,
      retryReason: "disconnect", scope: older, disconnectId: "dx-old", disconnectKey: "DisconnectOp#op-old",
    });
    // 새 요청(더 넓은 범위)의 폐기가 실패한다 → 표식 기록 시도 → 충돌
    await assert.rejects(adapterOver(throttleGrantUpdate(ddb, "g-c")).revokeGrantRecord("g-c", scope), (err) => err?.name === "RevokeRetryConflictError");
    const m = ddb.rawGet(T, { pk: revokeRetryPk("g-c") });
    assert.equal(m.scope.disconnectedAt, 500, "기존 표식의 범위를 넓히지 않는다");
    assert.equal(m.disconnectId, "dx-old", "기존 표식의 식별자를 덮지 않는다");
  });
});

// ---------- O472-DM01: DynamoDB 규칙 — 식에서 쓰지 않는 이름·값을 보내지 않는다 ----------
describe("O472-DM01 · ExpressionAttributeNames·Values의 모든 키는 식에서 참조돼야 한다", () => {
  // 실제 DynamoDB 규칙을 재현한다: 식에 쓰이지 않은 이름·값 키와, 정의되지 않은 #이름·:값 참조를 모두 거부한다.
  function dynamoRuleViolations(input) {
    const expr = [input.UpdateExpression, input.ConditionExpression, input.KeyConditionExpression, input.FilterExpression, input.ProjectionExpression]
      .filter((x) => typeof x === "string").join(" ");
    const refNames = new Set(expr.match(/#[A-Za-z0-9_]+/g) ?? []);
    const refValues = new Set(expr.match(/:[A-Za-z0-9_]+/g) ?? []);
    const names = Object.keys(input.ExpressionAttributeNames ?? {});
    const values = Object.keys(input.ExpressionAttributeValues ?? {});
    const out = [];
    for (const n of names) if (!refNames.has(n)) out.push(`식에서 쓰지 않은 이름 ${n}`);
    for (const v of values) if (!refValues.has(v)) out.push(`식에서 쓰지 않은 값 ${v}`);
    for (const r of refNames) if (!names.includes(r)) out.push(`정의되지 않은 이름 ${r}`);
    for (const r of refValues) if (!values.includes(r)) out.push(`정의되지 않은 값 ${r}`);
    return out;
  }
  // 모든 명령을 검사하면서 실제로 보낸다. 위반은 모아 두고 마지막에 단언한다.
  function checkedClient(ddb, violations) {
    return {
      config: ddb.client.config,
      send: async (cmd) => {
        const v = cmd?.input ? dynamoRuleViolations(cmd.input) : [];
        for (const msg of v) violations.push(`${cmd.constructor.name}: ${msg}`);
        return ddb.client.send(cmd);
      },
    };
  }

  test("동의 저장소의 record·disconnect(h1·h2·h3)·백링크·상호작용 묶기가 모두 규칙을 지킨다", async () => {
    const TB = "delta-dm01-consent";
    const TT = "delta-dm01-token";
    const ddb = createFakeDynamo({ schemas: { [TB]: Object.freeze(["pk"]), [TT]: Object.freeze(["pk"]) } });
    const violations = [];
    const client = checkedClient(ddb, violations);
    const D = 100000;
    // RPL-447: 사용자별 변경 표식은 ms 시계다. 기록은 시작(D초)보다 10초(O-2) 넘게 앞선 ms에 쓴다(시계를 직접 쥔다).
    let msNow = (D - 11) * 1000;
    const store = createConsentStore({ client, commands, tableName: TB, now: () => D, nowMs: () => msNow, syncState: () => "synced" });
    // 기록 후 h1: 기존 ttl이 하한 이상
    await store.record({ accountId: "a1", clientId: "c1", resource: "r", consentedAt: D - 60, consentRef: "ref-1" });
    await store.disconnect({ accountId: "a1", clientId: "c1", disconnectId: "dx-1", disconnectedAt: D });
    // h2: 기존 ttl이 하한 미만
    ddb.rawPut(TB, { pk: consentKey("a2", "c2"), accountId: "a2", clientId: "c2", resource: "r", scope: "mcp:read", consentedAt: D - 60, consentRef: "ref-2", ttl: D + 100 });
    await store.disconnect({ accountId: "a2", clientId: "c2", disconnectId: "dx-2", disconnectedAt: D });
    // h3: 기록이 없음
    await store.disconnect({ accountId: "a3", clientId: "c3", disconnectId: "dx-3", disconnectedAt: D });
    // 위반은 여기서 먼저 단언한다(h1·h2·h3 분기의 이름 사용을 직접 본다).
    assert.deepEqual(violations, [], "DynamoDB 규칙 위반이 없어야 한다(disconnect 분기)");
    // 상호작용 묶기와 백링크(같은 규칙을 함께 검사한다)
    await store.record({ accountId: "a4", clientId: "c4", resource: "r", consentedAt: D - 60, consentRef: "ref-4" });
    // 백링크 전제(R7 MAJOR-02): 인가 트랜잭션을 시작·고정·예약하는 저장소 API를 거친다. 같은 규칙 검사를 이 경로에도 건다.
    const txId = "dm01-tx-0001";
    const rec4 = await store.get({ accountId: "a4", clientId: "c4" });
    msNow = D * 1000;
    await store.markAuthorizationStart({ transactionId: txId, clientId: "c4", startedAt: D, expiresIn: HOUR });
    const { epochAtStart } = await store.getAuthorizationTransaction(txId);
    await store.pinAuthorizationBinding({ transactionId: txId, accountId: "a4", clientId: "c4", consentRef: "ref-4", consentedAt: D - 60, version: rec4.consentVersion, epochAtStart });
    await store.claimAuthorizationIssue({ transactionId: txId, accountId: "a4", clientId: "c4", bound: { consentRef: "ref-4", consentedAt: D - 60, version: rec4.consentVersion } });
    await createGrantBacklink({ accountStatusTable: activeAccount(ddb, "a4"), syncState: () => "synced", client, commands, tableName: TB, now: () => D })({
      accountId: "a4", clientId: "c4", grantId: "g-dm01", expected: { consentRef: "ref-4", consentedAt: D - 60, version: rec4.consentVersion, transactionId: txId },
    });
    assert.deepEqual(violations, [], "DynamoDB 규칙 위반이 없어야 한다(묶기·백링크 포함)");
  });

  test("토큰 표식 쓰기·정리 경로도 규칙을 지킨다", async () => {
    const T = "delta-dm01-token-markers";
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    const violations = [];
    const client = checkedClient(ddb, violations);
    ddb.rawPut(T, { pk: pkFor("Grant", "g-m"), model: "Grant", grantId: "g-m", accountId: "a", clientId: "c", consentedAt: 1 });
    const adapter = createDynamoAdapterFactory({ client, commands, tableName: T, now: () => 1000, retry: { attempts: 1, sleep: async () => {} } })("Grant");
    await adapter.revokeGrantRecord("g-m", { accountId: "a", clientId: "c", disconnectedAt: 900, disconnectId: "dx-m", disconnectKey: "DisconnectOp#op-m" });
    assert.deepEqual(violations, []);
  });
});

// D472-m02: 해제 키는 폐기 실패 → 재시도 표식 → drain 동안 원래 값을 유지한다. 범위 검사는 요청 식별자 검사와 따로 본다.
describe("D472-m02 · disconnectKey는 폐기 실패·재시도 표식·drain을 거쳐도 원래 값으로 남는다", () => {
  const T = "delta-m02-token";
  const ACC = "acct-m02-1";
  const CLI = "client-m02-1";
  const D = 1000;
  const OP = "DisconnectOp#op-m02-1";
  const scope = { accountId: ACC, clientId: CLI, disconnectedAt: D, disconnectId: "dx-m02-1", disconnectKey: OP };
  const grantRow = (id) => ({ pk: pkFor("Grant", id), model: "Grant", grantId: id, accountId: ACC, clientId: CLI, consentedAt: D - 100 });
  const retry = { attempts: 1, sleep: async () => {} };
  const throttled = (ddb, grantId) => ({
    send: async (cmd) => {
      if (cmd.constructor.name === "UpdateCommand" && cmd.input.Key.pk === pkFor("Grant", grantId)) {
        throw Object.assign(new Error("throttle"), { name: "ThrottlingException" });
      }
      return ddb.client.send(cmd);
    },
  });

  test("폐기 실패 → 표식의 disconnectKey가 원래 값 → drain 성공 시 같은 범위로 폐기되고 표식이 지워진다", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    ddb.rawPut(T, grantRow("g-m2"));
    const adapter = createDynamoAdapterFactory({ client: throttled(ddb, "g-m2"), commands, tableName: T, now: () => D + 500, retry })("Grant");
    await assert.rejects(adapter.revokeGrantRecord("g-m2", scope));
    const marker = ddb.rawGet(T, { pk: revokeRetryPk("g-m2") });
    assert.ok(marker, "폐기 실패 뒤 재시도 표식이 남는다");
    assert.equal(marker.disconnectKey, OP, "표식의 해제 키는 원래 값이다");
    assert.equal(marker.disconnectId, "dx-m02-1", "표식의 해제 식별자는 원래 값이다");
    await drainRevokeRetries({ client: ddb.client, commands, tableName: T, grantIds: ["g-m2"], now: () => D + 10000, log: () => {}, retry });
    assert.equal(ddb.rawGet(T, { pk: pkFor("Grant", "g-m2") }).revoked, true, "drain이 같은 범위로 폐기한다");
    assert.equal(ddb.rawGet(T, { pk: revokeRetryPk("g-m2") }), undefined, "성공하면 표식을 지운다");
  });

  test("범위 검사 분리: 해제 키가 DisconnectOp# 형식이 아니면 식별자가 맞아도 폐기하지 않고 경보로 센다", async () => {
    const ddb = createFakeDynamo({ schemas: { [T]: Object.freeze(["pk"]) } });
    ddb.rawPut(T, grantRow("g-m2b"));
    ddb.rawPut(T, {
      pk: revokeRetryPk("g-m2b"), retryGrantId: "g-m2b", attempts: 0, nextAt: 0, createdAt: 1, retryPending: REVOKE_RETRY_PENDING,
      retryReason: "disconnect", scope: { ...scope, disconnectKey: "Consent#not-a-disconnect-op" },
    });
    const s = await drainRevokeRetries({ client: ddb.client, commands, tableName: T, grantIds: ["g-m2b"], now: () => D + 10000, log: () => {}, retry });
    assert.notEqual(ddb.rawGet(T, { pk: pkFor("Grant", "g-m2b") }).revoked, true, "해제 키 형식이 틀리면 폐기하지 않는다");
    assert.equal(s.invalidScope, 1, "범위 불일치로 집계한다");
  });
});
