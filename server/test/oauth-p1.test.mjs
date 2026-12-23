// RPL-448 2차 P1 테스트 (계약 §17.2.a·§10.2 O-12·§8.3·§3.10). 가짜 DynamoDB와 가짜 저장소만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { errors as providerErrors } from "oidc-provider";
import * as adapterMod from "../oauth/dynamo-adapter.mjs";
import * as configMod from "../oauth/provider-config.mjs";
import * as keysMod from "../oauth/keys.mjs";
import { judgeAccount, DEV_AI_GRANTED } from "../oauth/account-policy.mjs";
import { createAuthFailureLimiter } from "../src/auth-failure-limit.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const RESOURCE = "https://mcp.example.test/mcp";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const DAY = 24 * 60 * 60;
const HOUR = 60 * 60;
const CLIENT_ID = "p1-client";
const now = () => Math.floor(Date.now() / 1000);

async function loadedKeys() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...privateKey.export({ format: "jwk" }), kid: "p1-kid", alg: "ES256", use: "sig" };
  return keysMod.loadProviderKeys({
    getParameter: async (n) => (n === "p-jwk" ? JSON.stringify(jwk) : JSON.stringify([crypto.randomBytes(32).toString("base64url")])),
    names: { providerJwk: "p-jwk", cookieKeys: "p-cookie" },
  });
}

const staticClient = {
  client_id: CLIENT_ID, client_secret: "p1-secret-value-1234567890", redirect_uris: [REDIRECT],
  grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_basic",
};

// 계정 행 모양은 계약 §17.2.a 와 같다: accountStatus(S), devAiAccess(S), mcpRevokedAfter(N), version(N).
function storeWith(row) {
  return {
    getAccountStatus: async (accountId) => (row === undefined ? undefined : { accountId, ...row }),
  };
}

async function configWith({ row, store, grants = [] } = {}) {
  const accountStore = store ?? storeWith(row);
  const adapter = () => ({ revokeByGrantId: async (id) => { grants.push(id); } });
  return configMod.createProviderConfig({
    clients: [staticClient], resourceId: RESOURCE, keys: await loadedKeys(), adapter,
    consent: { hasExplicitConsent: async () => true, hasReusableConsent: async () => true }, accountStore, now,
  });
}

const ACTIVE = { accountStatus: "ACTIVE", version: 3, devAiAccess: DEV_AI_GRANTED };

describe("P1-1 계약 §17.2.a: 계정 상태 속성 이름은 accountStatus다", () => {
  test("accountStatus가 ACTIVE인 행은 통과한다", () => {
    assert.equal(judgeAccount({ accountId: "a", ...ACTIVE }, { at: 2_000 }).ok, true);
  });
  test("status 속성만 ACTIVE이고 accountStatus가 없으면 거부한다(다른 이름을 읽지 않는다)", () => {
    assert.equal(judgeAccount({ accountId: "a", status: "ACTIVE", devAiAccess: DEV_AI_GRANTED }, { at: 2_000 }).ok, false);
  });
  test("accountStatus가 WITHDRAWN·SUSPENDED이면 거부한다", () => {
    assert.equal(judgeAccount({ ...ACTIVE, accountStatus: "WITHDRAWN" }, { at: 2_000 }).ok, false);
    assert.equal(judgeAccount({ ...ACTIVE, accountStatus: "SUSPENDED" }, { at: 2_000 }).ok, false);
  });
});

describe("P1-2 C4·C7: AS 세션 절대 수명 8시간(생성 시각 기준, 갱신해도 연장되지 않음)", () => {
  test("ttl.Session은 함수이고, 남은 시간만 돌려준다(DAY 상한)", async () => {
    const cfg = await configWith({ row: ACTIVE });
    assert.equal(typeof cfg.ttl.Session, "function", "Session TTL은 rolling이라 함수로 상한을 건다");
    const t = now();
    assert.ok(Math.abs(cfg.ttl.Session({ oidc: { session: { loginTs: t - 100 } } }) - Math.min(DAY, 8 * HOUR - 100)) <= 2);
    assert.ok(Math.abs(cfg.ttl.Session({ oidc: { session: { loginTs: t - 8 * HOUR + 60 } } }) - 60) <= 2);
  });
  test("loginTs가 없으면 세션을 1초만 살린다(fail-closed)", async () => {
    const cfg = await configWith({ row: ACTIVE });
    assert.equal(cfg.ttl.Session({ oidc: { session: {} } }), 1);
  });
  test("생성 후 8시간을 넘은 AS 세션 재사용은 거부된다(source 없음)", async () => {
    const cfg = await configWith({ row: ACTIVE });
    const account = await cfg.findAccount({ oidc: { session: { loginTs: now() - 8 * HOUR - 1 } } }, "a");
    assert.equal(account, undefined);
  });
  test("8시간 이내의 AS 세션 재사용은 통과한다(대조)", async () => {
    const cfg = await configWith({ row: ACTIVE });
    const account = await cfg.findAccount({ oidc: { session: { loginTs: now() - HOUR } } }, "a");
    assert.equal(account?.accountId, "a");
  });
});

describe("P1-3 MINOR-1: code·refresh·AS 세션 지점마다 계정 판정 표", () => {
  const sources = {
    code: { grantId: "g-code", iat: () => now() - 10, accountId: "a" },
    refresh: { grantId: "g-rt", iat: () => now() - DAY, iiat: () => now() - 2 * DAY, accountId: "a" },
  };
  const denyRows = [
    ["REVOKED", { ...ACTIVE, devAiAccess: "REVOKED" }],
    ["devAiAccess 없음", { accountStatus: "ACTIVE", version: 3 }],
    ["granted(소문자)", { ...ACTIVE, devAiAccess: "granted" }],
    ["행 없음", undefined],
  ];
  for (const [kind, src] of Object.entries(sources)) {
    for (const [label, row] of denyRows) {
      test(`${kind}: ${label}이면 거부하고 grant를 폐기한다`, async () => {
        const grants = [];
        const cfg = await configWith({ row, grants });
        const source = { ...src, iat: src.iat(), ...(src.iiat ? { iiat: src.iiat() } : {}) };
        const outcome = await cfg.findAccount({}, "a", source).then((v) => v, (e) => e);
        const denied = outcome === undefined || outcome instanceof providerErrors.InvalidGrant;
        assert.ok(denied, `거부여야 한다: ${String(outcome)}`);
        assert.deepEqual(grants, [src.grantId]);
      });
    }
    test(`${kind}: 계정 읽기 실패는 StorageUnavailableError(503)다`, async () => {
      const store = { getAccountStatus: async () => { throw new Error("read failed"); } };
      const cfg = await configWith({ store });
      const source = { ...src, iat: src.iat(), ...(src.iiat ? { iiat: src.iiat() } : {}) };
      await assert.rejects(cfg.findAccount({}, "a", source), (e) => e instanceof adapterMod.StorageUnavailableError);
    });
  }
  test("AS 세션: 계정 읽기 실패는 StorageUnavailableError(503)다", async () => {
    const store = { getAccountStatus: async () => { throw new Error("read failed"); } };
    const cfg = await configWith({ store });
    await assert.rejects(cfg.findAccount({ oidc: { session: { loginTs: now() - 10 } } }, "a"), (e) => e instanceof adapterMod.StorageUnavailableError);
  });
  test("AS 세션: devAiAccess 없음·REVOKED·행 없음은 거부한다", async () => {
    for (const row of [{ accountStatus: "ACTIVE", version: 1 }, { ...ACTIVE, devAiAccess: "REVOKED" }, undefined]) {
      const cfg = await configWith({ row });
      assert.equal(await cfg.findAccount({ oidc: { session: { loginTs: now() - 10 } } }, "a"), undefined);
    }
  });
});

describe("P1-4 MINOR-2: 읽기 명령의 비스로틀 오류는 503으로 감싼다, 쓰기 조건 실패는 그대로", () => {
  test("Get 명령의 비스로틀 오류는 StorageUnavailableError다", async () => {
    const ddb = createFakeDynamo();
    const factory = adapterMod.createDynamoAdapterFactory({ client: { send: async () => { throw Object.assign(new Error("x"), { name: "InternalServerError" }); } }, commands, tableName: "t", now });
    await assert.rejects(factory("Grant").find("g-1"), (e) => e instanceof adapterMod.StorageUnavailableError);
    void ddb;
  });
  test("Update 명령의 조건 실패는 StorageUnavailableError가 아니다(기존 처리 유지)", async () => {
    const err = Object.assign(new Error("cond"), { name: "ConditionalCheckFailedException" });
    const adapter = adapterMod.createDynamoAdapterFactory({ client: { send: async () => { throw err; } }, commands, tableName: "t", now })("Grant");
    await assert.rejects(adapter.send(new commands.UpdateCommand({ TableName: "t", Key: { pk: "Grant#x" } })), (e) => e === err);
  });
});

describe("P1-5 C-IP: IP 실패 카운터는 상한이 있고 sourceIp가 없으면 거부한다", () => {
  test("항목 상한에 도달하면 처음 보는 IP는 기록만 생략하고 통과시킨다(PR 439 R1 MINOR-2: 검증은 그대로 거친다)", () => {
    const logs = [];
    const limiter = createAuthFailureLimiter({ perIpPerMinute: 5, maxEntries: 2, now: () => 1_000_000, log: (m) => logs.push(m) });
    limiter.recordFailure("10.0.0.1");
    limiter.recordFailure("10.0.0.2");
    assert.equal(limiter.isLimited("10.0.0.3"), false, "새 IP는 사전 한도로 막지 않는다");
    limiter.recordFailure("10.0.0.3");
    limiter.recordFailure("10.0.0.4");
    assert.equal(limiter.isLimited("10.0.0.1"), false, "이미 기록된 IP의 한도 판정은 그대로다(아직 한도 미만)");
    assert.equal(logs.length, 1, "상한 도달은 창마다 한 번만 로그를 남긴다");
    assert.ok(!logs[0].includes("10.0.0"), "로그에 IP 원문을 넣지 않는다");
  });
  test("상한에 도달한 뒤에도 기록된 IP는 한도에서 막힌다", () => {
    const limiter = createAuthFailureLimiter({ perIpPerMinute: 1, maxEntries: 1, now: () => 1_000_000, log: () => {} });
    limiter.recordFailure("10.0.0.1");
    assert.equal(limiter.isLimited("10.0.0.1"), true);
  });
  test("sourceIp가 없으면 한도 판정에서 거부한다", () => {
    const limiter = createAuthFailureLimiter({ perIpPerMinute: 5, now: () => 1_000_000 });
    assert.equal(limiter.isLimited(undefined), true);
  });
  test("창이 바뀌면 만료된 항목이 정리되어 다시 기록된다", () => {
    let t = 1_000_000;
    const limiter = createAuthFailureLimiter({ perIpPerMinute: 1, maxEntries: 1, now: () => t, log: () => {} });
    limiter.recordFailure("10.0.0.1");
    assert.equal(limiter.isLimited("10.0.0.1"), true);
    t += 60_000;
    assert.equal(limiter.isLimited("10.0.0.1"), false);
    limiter.recordFailure("10.0.0.9");
    assert.equal(limiter.isLimited("10.0.0.9"), true, "perIpPerMinute=1이므로 한 번 기록되면 막힌다");
  });
});

describe("P1-6 C5: TTL 시계 여유 10초는 TTL에만 쓰고 판정에는 넣지 않는다", () => {
  test("TTL 기본 시계 여유는 10초다", () => {
    assert.equal(adapterMod.DEFAULT_CLOCK_SKEW_SECONDS, 10);
  });
});

void DEV_AI_GRANTED;
