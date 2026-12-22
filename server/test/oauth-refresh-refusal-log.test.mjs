// /token 갱신 거부 기록 시험 (RPL-447). 가짜 DynamoDB로 실제 토큰 처리 경로(oidc-provider)를 돈다. 네트워크·AWS를 쓰지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { assembleOAuthLambda, OAUTH_ENV_NAMES } from "../oauth/assemble.mjs";
import { createBacklinkEnumerator } from "../oauth/backlink-proof.mjs";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { createDynamoAdapterFactory, grantConsentScope, issuanceKey, issuanceSnapshotScope, pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { CLAUDE_CALLBACK_URI } from "../oauth/provider-config.mjs";
import { REFRESH_REFUSAL_EVENT } from "../oauth/refusal-log.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ISSUER = "https://auth.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const CLIENT_ID = "rpl447-refresh-client";
const ACCOUNT = "acct-refresh-1";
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

// 발급 코드 준비: Grant 저장은 검증한 동의 결합값(consentRef·consentedAt) 범위 안에서만 한다(O472-M01).
// 기록이 없으면 결합값을 일부러 맞지 않게 넣어 백링크가 거부되게 한다(동의 없는 발급은 막혀야 한다).
// 인가 트랜잭션(RPL-448 R7 MAJOR-02): 시작 → 동의 고정 → 발급 예약을 저장소 API로 거친 뒤에만 백링크가 통과한다.
// 동의 기록이 없으면 고정이 실패하므로 예약 값은 맞지 않는 값으로 두고, 백링크는 fail-closed로 거부된다.
// 기록이 있으면 시작 → 고정 → 발급 예약을 저장소 API로 거쳐 결합값을 돌려준다(백링크 전제, R7 MAJOR-02).
async function bindAuthTx(consentStore, rec) {
  const transactionId = `tx-asm-${crypto.randomUUID()}`;
  // RPL-447: 기록 시각(ms)을 인가 시작(ms)보다 확실히 앞으로 둔다(같은 ms면 같은 시각으로 보고 거부한다, fail-closed).
  await new Promise((r) => setTimeout(r, 2));
  await consentStore.markAuthorizationStart({ transactionId, clientId: CLIENT_ID, startedAt: NOW(), expiresIn: 600 });
  const { epochAtStart } = await consentStore.getAuthorizationTransaction(transactionId);
  const pinned = await consentStore.pinAuthorizationBinding({ transactionId, accountId: ACCOUNT, clientId: CLIENT_ID, consentRef: rec.consentRef, consentedAt: rec.consentedAt, version: rec.consentVersion, epochAtStart });
  if (pinned.pinned !== true) throw new Error(`테스트 준비 실패: 동의 고정 ${pinned.reason}`);
  const claimed = await consentStore.claimAuthorizationIssue({ transactionId, accountId: ACCOUNT, clientId: CLIENT_ID, bound: { consentRef: rec.consentRef, consentedAt: rec.consentedAt, version: rec.consentVersion } });
  if (claimed.issued !== true) throw new Error(`테스트 준비 실패: 발급 예약 ${claimed.reason}`);
  return { consentRef: rec.consentRef, consentedAt: rec.consentedAt, version: rec.consentVersion, transactionId };
}

async function mintCode(service, consentStore = null) {
  const { provider } = service;
  const rec = consentStore ? await consentStore.get({ accountId: ACCOUNT, clientId: CLIENT_ID }) : undefined;
  // 기록이 없으면 결합값을 맞지 않게 두어 백링크가 거부되게 한다(동의 없는 발급은 막혀야 한다).
  const bound = rec ? await bindAuthTx(consentStore, rec) : { consentRef: "no-record", consentedAt: 0, version: "no-record", transactionId: `tx-asm-${crypto.randomUUID()}` };
  const grant = new provider.Grant({ clientId: CLIENT_ID, accountId: ACCOUNT });
  grant.addResourceScope(RESOURCE, "mcp:read");
  const grantId = await grantConsentScope.run(bound, () => grant.save());
  const verifier = b64u(crypto.randomBytes(32));
  const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
  const code = new provider.AuthorizationCode({
    accountId: ACCOUNT, clientId: CLIENT_ID, grantId, redirectUri: CLAUDE_CALLBACK_URI, scope: "mcp:read",
    codeChallenge: challenge, codeChallengeMethod: "S256", resource: RESOURCE, sessionUid: `s-${crypto.randomUUID()}`,
  });
  // O472-R15-M01: 실제 경로는 재사용 판정이나 동의 고정이 버전·에폭을 요청 스냅샷에 남긴 뒤 코드를 쓴다. 이 도우미는 그 고정 값을 같은 방식으로 준다.
  const snapshot = new Map();
  if (rec && typeof rec.consentVersion === "string" && rec.consentVersion !== "") {
    snapshot.set(issuanceKey(ACCOUNT, CLIENT_ID), { version: rec.consentVersion, epoch: await consentStore.readClientEpoch(CLIENT_ID) });
  }
  return { code: await issuanceSnapshotScope.run(snapshot, () => code.save()), verifier };
}

async function seed(ddb) {
  ddb.rawPut(STATUS, { accountId: ACCOUNT, accountStatus: "ACTIVE", devAiAccess: "GRANTED" });
}

const REFUSED = { error: "invalid_grant", error_description: "grant request is invalid" };

/** 연결 하나를 발급하고 한 번 갱신한다. used는 회전으로 소비된 refresh, live는 아직 쓰지 않은 refresh다. */
async function connected() {
  const ddb = newDynamo();
  await seed(ddb);
  const { handler, service, consentStore } = await assembleOAuthLambda(fullEnv, { getParameter: parameterStore(), dynamoClient: ddb.client, commands, syncState: () => "synced", now: NOW });
  await consentStore.record({ accountId: ACCOUNT, clientId: CLIENT_ID, resource: RESOURCE, scope: "mcp:read", consentedAt: NOW(), consentRef: "ref-refresh-1" });
  const { code, verifier } = await mintCode(service, consentStore);
  const issued = await form(handler, "/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE });
  assert.equal(issued.status, 200);
  const refresh = (rt) => form(handler, "/token", { grant_type: "refresh_token", refresh_token: rt, client_id: CLIENT_ID, resource: RESOURCE });
  const normal = await capture(() => refresh(issued.body.refresh_token));
  assert.equal(normal.out.status, 200);
  const grantId = ddb.dump().find((r) => r.table === TABLE && String(r.item?.pk).startsWith("Grant#")).item.pk.slice("Grant#".length);
  const adapterFor = createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now: NOW });
  const disconnect = async () => {
    const familyRevoke = createFamilyRevoke({
      enumerate: createBacklinkEnumerator({ client: ddb.client, commands, grantTable: TABLE, consentTable: CONSENT }),
      revokeGrant: (id, scope) => adapterFor("Grant").revokeGrantRecord(id, scope),
      confirmRevoked: async (id) => ddb.rawGet(TABLE, { pk: pkFor("Grant", id) })?.revoked === true,
    });
    const svc = createDisconnectService({ consent: consentStore, familyRevoke, store: { client: ddb.client, commands, tableName: TABLE }, now: NOW });
    assert.equal((await svc.consume({ accountId: ACCOUNT, clientId: CLIENT_ID, disconnectKey: "k-refresh" })).status, "completed");
  };
  const access = normal.out.body.access_token;
  const live = normal.out.body.refresh_token;
  return { ddb, handler, service, refresh, disconnect, grantId, access, used: issued.body.refresh_token, live, normalLines: normal.lines, secrets: [issued.body.refresh_token, issued.body.access_token, access, live, code, verifier, grantId, ACCOUNT, CLIENT_ID] };
}

/** 표준 출력 기록을 모은다. log를 넘기면 그 함수로 console.log를 대신한다(기록 장애 모의). */
async function capture(fn, log) {
  const lines = [];
  const original = console.log;
  console.log = (s) => { lines.push(String(s)); return log?.(); };
  try { return { out: await fn(), lines }; } finally { console.log = original; }
}

describe("/token 갱신 거부 기록 (RPL-447)", () => {
  test("정상 갱신은 기록이 0줄이다", async () => {
    assert.deepEqual((await connected()).normalLines, []);
  });

  test("해제 뒤 이미 쓴 refresh로 갱신하면 거부되고 grant_revoked가 한 줄 남는다(비밀값 없음)", async () => {
    const c = await connected();
    await c.disconnect();
    const { out, lines } = await capture(async () => { const first = await c.refresh(c.used); await c.refresh(c.used); return first; });
    assert.deepEqual(out, { status: 400, body: REFUSED });
    // 두 요청이 분 경계를 걸치면 창이 바뀌어 두 줄이 될 수 있다. 창마다 한 줄인지로 본다.
    const recs = lines.map((l) => JSON.parse(l));
    assert.ok(recs.length >= 1);
    assert.equal(new Set(recs.map((r) => Math.floor(r.at / 60))).size, recs.length, "1분 창마다 한 줄");
    const { at, ...rest } = recs[0];
    assert.equal(typeof at, "number");
    assert.deepEqual(rest, { level: "warn", event: REFRESH_REFUSAL_EVENT, reason: "grant_revoked", grantIdHash: sha256Hex(c.grantId) });
    for (const secret of c.secrets) assert.ok(!lines.join().includes(secret), "기록에 원문 값이 있다");
  });

  test("해제 뒤 쓰지 않은 refresh는 기록이 지워져 있어 refresh_token_not_found로만 남는다", async () => {
    const c = await connected();
    await c.disconnect();
    assert.equal(c.ddb.rawGet(TABLE, { pk: pkFor("RefreshToken", c.live) }), undefined, "해제가 미사용 refresh 기록을 지운다");
    const { out, lines } = await capture(() => c.refresh(c.live));
    assert.deepEqual(out, { status: 400, body: REFUSED });
    assert.equal(lines.length, 1);
    const { at, ...rest } = JSON.parse(lines[0]);
    assert.equal(typeof at, "number");
    assert.deepEqual(rest, { level: "warn", event: REFRESH_REFUSAL_EVENT, reason: "refresh_token_not_found", grantIdHash: null });
    for (const secret of c.secrets) assert.ok(!lines[0].includes(secret));
    // MCP 쪽도 같다: 해제가 access 기록을 지우면 unknown_token이라 mcp_access_refused가 남지 않는다.
    const mcp = await capture(() => c.service.verifyAccess(c.access));
    assert.equal(mcp.out.reason, "unknown_token");
    assert.deepEqual(mcp.lines, []);
  });

  test("해제하지 않은 연결에서 모르는 refresh를 내도 같은 사유다(해제의 증거가 아니다)", async () => {
    const c = await connected();
    const { out, lines } = await capture(() => c.refresh("UNKNOWN-REFRESH-FAKE"));
    assert.deepEqual(out, { status: 400, body: REFUSED });
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).reason, "refresh_token_not_found");
    assert.ok(!lines[0].includes("UNKNOWN-REFRESH-FAKE"));
  });

  test("갱신이 아닌 거부(모르는 인가 코드)는 기록하지 않는다", async () => {
    const c = await connected();
    const { out, lines } = await capture(() => form(c.handler, "/token", { grant_type: "authorization_code", code: "UNKNOWN-CODE", code_verifier: "v".repeat(43), redirect_uri: CLAUDE_CALLBACK_URI, client_id: CLIENT_ID, resource: RESOURCE }));
    assert.equal(out.status, 400);
    assert.deepEqual(lines, []);
  });

  for (const [name, log] of [["던져도", () => { throw new Error("기록 장애"); }], ["Promise를 거부해도", () => Promise.reject(new Error("기록 장애"))]]) {
    test(`기록이 ${name} 응답이 같다`, async () => {
      const c = await connected();
      await c.disconnect();
      const unhandled = [];
      const onUnhandled = (e) => unhandled.push(e);
      process.on("unhandledRejection", onUnhandled);
      try {
        const { out, lines } = await capture(() => c.refresh(c.used), log);
        assert.equal(lines.length, 1, "기록을 시도했다");
        assert.deepEqual(out, { status: 400, body: REFUSED });
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  }
});
