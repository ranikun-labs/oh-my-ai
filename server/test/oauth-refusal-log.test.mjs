// MCP 폐기 표식 거부 기록 시험 (RPL-447). 네트워크·AWS를 쓰지 않는다. 모든 값은 가짜다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createAccessVerifier } from "../oauth/verify-access.mjs";
import { createRefusalLogger, REFUSAL_EVENT, SAMPLED_EVENT } from "../oauth/refusal-log.mjs";
import { createRuntimeVerifier } from "../oauth/runtime-verifier.mjs";
import { sha256Hex } from "../oauth/dynamo-adapter.mjs";

const RAW = "RAW-ACCESS-FAKE-7f3a9c1e5b";
const GRANT = "GRANT-FAKE-ID-42";
const ACCOUNT = "ACCOUNT-FAKE-99";
const CLIENT = "CLIENT-FAKE-ALPHA";
const EMAIL = "tester-fake@example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const SECRETS = [RAW, GRANT, ACCOUNT, CLIENT, EMAIL];
const NOW = 1_800_000_000;

/** 기본은 정상 토큰. 바꿀 필드만 넘긴다. */
function world({ rec = {}, grant = {}, account = {} } = {}) {
  const tokenRec = { kind: "mcp-access", resource: RESOURCE, scope: "mcp:read", expiresAt: NOW + 1000, issuedAt: NOW - 10, grantId: GRANT, clientId: CLIENT, accountId: ACCOUNT, ...rec };
  const grantRec = { clientId: CLIENT, accountId: ACCOUNT, expiresAt: NOW + 5000, ...grant };
  const accountRec = { accountStatus: "ACTIVE", devAiAccess: "GRANTED", ...account };
  return {
    store: {
      getAccessRecord: async (h) => (h === sha256Hex(RAW) ? tokenRec : undefined),
      getGrant: async (id) => (id === GRANT ? grantRec : undefined),
      getAccountStatus: async () => accountRec,
    },
  };
}
const verifier = (w, onRevokedRefusal) => createAccessVerifier({ store: w.store, resourceId: RESOURCE, requiredScope: "mcp:read", now: () => NOW, onRevokedRefusal });

describe("폐기 표식 거부 기록 (RPL-447)", () => {
  test("토큰이 폐기 표식이면 거부는 그대로이고, 사건 한 줄이 남는다", async () => {
    const seen = [];
    const v = verifier(world({ rec: { revoked: true } }), (d) => seen.push(d));
    const r = await v(RAW);
    assert.deepEqual(r, { ok: false, status: 401, reason: "revoked" });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].reason, "revoked");
    assert.equal(seen[0].grantIdHash, sha256Hex(GRANT));
  });

  test("grant가 폐기 표식이면 거부는 그대로이고 grant_revoked로 기록된다", async () => {
    const seen = [];
    const v = verifier(world({ grant: { revoked: true } }), (d) => seen.push(d));
    assert.deepEqual(await v(RAW), { ok: false, status: 401, reason: "grant_revoked" });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].reason, "grant_revoked");
  });

  test("정상 요청에는 기록이 없다", async () => {
    const seen = [];
    const r = await verifier(world(), (d) => seen.push(d))(RAW);
    assert.equal(r.ok, true);
    assert.equal(seen.length, 0);
  });

  test("만료·알 수 없는 토큰은 폐기 표식 기록 대상이 아니다", async () => {
    const seen = [];
    assert.equal((await verifier(world({ rec: { expiresAt: NOW - 1 } }), (d) => seen.push(d))(RAW)).reason, "expired");
    assert.equal((await verifier(world(), (d) => seen.push(d))("UNKNOWN-TOKEN-XYZ")).reason, "unknown_token");
    assert.equal(seen.length, 0);
  });

  test("기록 함수가 던져도 거부 결정은 기록이 없을 때와 같다", async () => {
    const plain = await verifier(world({ rec: { revoked: true } }))(RAW);
    const throwing = await verifier(world({ rec: { revoked: true } }), () => { throw new Error("기록 장애"); })(RAW);
    assert.deepEqual(throwing, plain);
    assert.deepEqual(throwing, { ok: false, status: 401, reason: "revoked" });
  });

  test("기록에는 토큰·grant id·계정·클라이언트·이메일 원문이 없다(부정 시험)", async () => {
    const lines = [];
    const logger = createRefusalLogger({ write: (rec) => lines.push(JSON.stringify(rec)) });
    await verifier(world({ rec: { revoked: true } }), logger)(RAW);
    await verifier(world({ grant: { revoked: true } }), logger)(RAW);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      for (const secret of SECRETS) assert.ok(!line.includes(secret), `기록에 비밀값이 있다`);
      assert.match(line, new RegExp(REFUSAL_EVENT));
    }
  });
});

describe("기록기 폭주 방지", () => {
  test("같은 (grantIdHash, 사유)는 고정 1분 창에서 한 번만 쓴다", () => {
    const out = [];
    const log = createRefusalLogger({ write: (r) => out.push(r) });
    for (let i = 0; i < 5; i++) log({ reason: "revoked", grantIdHash: "h1", at: NOW + i });
    assert.equal(out.length, 1);
    log({ reason: "revoked", grantIdHash: "h1", at: NOW + 60 }); // 다음 창
    assert.equal(out.length, 2);
  });
  test("항목 상한에 닿으면 새 항목은 쓰지 않고, 창마다 식별자 없는 표본 줄을 한 번 남긴다", () => {
    const out = [];
    const log = createRefusalLogger({ write: (r) => out.push(r), maxKeys: 2 });
    for (const h of ["a", "b", "c", "d"]) log({ reason: "revoked", grantIdHash: h, at: NOW });
    for (const h of ["e", "f"]) log({ reason: "revoked", grantIdHash: h, at: NOW }); // 같은 창, 표본 줄은 한 번만
    assert.equal(out.filter((r) => r.event === REFUSAL_EVENT).length, 2);
    const sampled = out.filter((r) => r.event === SAMPLED_EVENT);
    assert.equal(sampled.length, 1);
    assert.equal("grantIdHash" in sampled[0], false);
    log({ reason: "revoked", grantIdHash: "g", at: NOW + 60 }); // 다음 창에서는 다시 쓸 수 있다
    assert.equal(out.filter((r) => r.event === SAMPLED_EVENT).length, 1);
    assert.equal(out.filter((r) => r.event === REFUSAL_EVENT).length, 3);
  });
  test("허용하지 않은 사유나 잘못된 시각은 쓰지 않는다", () => {
    const out = [];
    const log = createRefusalLogger({ write: (r) => out.push(r) });
    log({ reason: "expired", grantIdHash: "x", at: NOW });
    log({ reason: "revoked", grantIdHash: "x", at: "bad" });
    assert.equal(out.length, 0);
  });
  test("쓰기 함수가 던져도 호출자에게 전파되지 않는다", () => {
    const log = createRefusalLogger({ write: () => { throw new Error("장애"); } });
    assert.doesNotThrow(() => log({ reason: "revoked", grantIdHash: "x", at: NOW }));
  });
  test("기록 형식: 사건 이름·사유·상관값·시각만 있다", () => {
    const out = [];
    createRefusalLogger({ write: (r) => out.push(r) })({ reason: "grant_revoked", grantIdHash: "abc", at: NOW });
    assert.deepEqual(Object.keys(out[0]).sort(), ["at", "event", "grantIdHash", "level", "reason"]);
    assert.equal(out[0].event, REFUSAL_EVENT);
  });
  test("쓰기가 Promise를 거부해도 unhandledRejection이 나지 않는다(기다리지 않는다)", async () => {
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const log = createRefusalLogger({ write: async () => { throw new Error("기록 장애"); } });
      log({ reason: "revoked", grantIdHash: "x", at: NOW });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("운영 연결: createRuntimeVerifier가 폐기 거부 기록을 한 줄 남긴다", () => {
  const tokenRec = (extra) => ({ kind: "mcp-access", resource: RESOURCE, scope: "mcp:read", expiresAt: NOW + 1000, issuedAt: NOW - 10, grantId: GRANT, clientId: CLIENT, accountId: ACCOUNT, ...extra });
  const fakeSdk = (items) => ({
    commands: { GetCommand: class { constructor(input) { this.input = input; } } },
    client: { send: async (cmd) => {
      const { TableName, Key } = cmd.input;
      if (TableName === "tok") return { Item: items.find((i) => i.pk === Key.pk) };
      if (TableName === "acct") return { Item: { accountStatus: "ACTIVE", devAiAccess: "GRANTED" } };
      return {};
    } },
  });
  const ENV = { OAUTH_TOKEN_TABLE: "tok", OAUTH_ACCOUNT_STATUS_TABLE: "acct", OAUTH_RESOURCE_ID: RESOURCE };
  async function run(items) {
    const captured = [];
    const orig = console.log;
    console.log = (s) => captured.push(s);
    try {
      const sdk = fakeSdk(items);
      const v = await createRuntimeVerifier(ENV, { loadSdk: async () => sdk, now: () => NOW });
      const r = await v(RAW);
      return { r, captured };
    } finally {
      console.log = orig;
    }
  }
  test("폐기 표식이 있는 토큰으로 온 요청은 거부되고 기록이 한 줄 나온다", async () => {
    const { r, captured } = await run([{ pk: `AccessToken#${sha256Hex(RAW)}`, ...tokenRec({ revoked: true }) }]);
    assert.deepEqual(r, { ok: false, status: 401, reason: "revoked" });
    assert.equal(captured.length, 1);
    const rec = JSON.parse(captured[0]);
    assert.equal(rec.event, REFUSAL_EVENT);
    assert.equal(rec.reason, "revoked");
    assert.equal(rec.grantIdHash, sha256Hex(GRANT));
    for (const secret of SECRETS) assert.ok(!captured[0].includes(secret));
  });
  test("정상 토큰으로 온 요청에는 기록이 없다", async () => {
    const { r, captured } = await run([{ pk: `AccessToken#${sha256Hex(RAW)}`, ...tokenRec({}) }, { pk: `Grant#${GRANT}`, clientId: CLIENT, accountId: ACCOUNT, expiresAt: NOW + 5000 }]);
    assert.equal(r.ok, true);
    assert.equal(captured.length, 0);
  });
});
