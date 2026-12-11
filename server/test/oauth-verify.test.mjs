// MCP 리소스 서버 Opaque 토큰 검증 테스트 (RPL-448, 계약 §4.7 검증 순서). 가짜 저장소만 쓴다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { createAccessVerifier } from "../oauth/verify-access.mjs";

const RESOURCE = "https://mcp.example.test/mcp";
const NOW = 1_800_000_000;
const RAW = "raw-token-for-test-only-0123456789abcdef";
const HASH = crypto.createHash("sha256").update(RAW).digest("hex");

function baseRecords() {
  return {
    access: {
      kind: "mcp-access", accountId: "acct-1", clientId: "cli-1", grantId: "g-1",
      resource: RESOURCE, scope: "mcp:read", issuedAt: NOW - 10, expiresAt: NOW + 600,
    },
    grant: { clientId: "cli-1", accountId: "acct-1", expiresAt: NOW + 86400 },
    account: { accountStatus: "ACTIVE", devAiAccess: "GRANTED" },
  };
}

function makeStore(records, { failOn } = {}) {
  return {
    getAccessRecord: async (h) => { if (failOn === "access") throw new Error("boom"); return h === HASH ? records.access : undefined; },
    getGrant: async () => { if (failOn === "grant") throw new Error("boom"); return records.grant; },
    getAccountStatus: async () => { if (failOn === "account") throw new Error("boom"); return records.account; },
  };
}

function verifier(store) {
  return createAccessVerifier({ store, resourceId: RESOURCE, requiredScope: "mcp:read", now: () => NOW });
}

describe("MCP Opaque 토큰 검증", () => {
  test("정상 토큰은 통과한다", async () => {
    const r = await verifier(makeStore(baseRecords()))(RAW);
    assert.equal(r.ok, true);
    assert.equal(r.accountId, "acct-1");
  });

  test("알 수 없는 토큰은 401", async () => {
    const r = await verifier(makeStore(baseRecords()))("someone-else");
    assert.deepEqual([r.ok, r.status], [false, 401]);
  });

  test("다른 resource(aud)면 401", async () => {
    const rec = baseRecords();
    rec.access.resource = "https://other.example.test/mcp";
    const r = await verifier(makeStore(rec))(RAW);
    assert.deepEqual([r.ok, r.status, r.reason], [false, 401, "wrong_resource"]);
  });

  test("scope가 없으면 401", async () => {
    const rec = baseRecords();
    rec.access.scope = "other:read";
    const r = await verifier(makeStore(rec))(RAW);
    assert.equal(r.reason, "insufficient_scope");
  });

  test("만료(서버 시계 기준)면 401", async () => {
    const rec = baseRecords();
    rec.access.expiresAt = NOW; // expiresAt > now 가 아니다
    const r = await verifier(makeStore(rec))(RAW);
    assert.equal(r.reason, "expired");
  });

  test("grant가 없으면(폐기 후) 401", async () => {
    const rec = baseRecords();
    rec.grant = undefined;
    const r = await verifier(makeStore(rec))(RAW);
    assert.deepEqual([r.status, r.reason], [401, "grant_missing"]);
  });

  test("grant의 clientId가 다르면 401", async () => {
    const rec = baseRecords();
    rec.grant.clientId = "cli-2";
    const r = await verifier(makeStore(rec))(RAW);
    assert.equal(r.reason, "grant_mismatch");
  });

  test("계정이 ACTIVE가 아니면 401", async () => {
    const rec = baseRecords();
    rec.account = { accountStatus: "SUSPENDED" };
    const r = await verifier(makeStore(rec))(RAW);
    assert.equal(r.reason, "account_not_active");
  });

  test("차단 이후(mcpRevokedAfter >= issuedAt) 발급분은 401, 이후 발급분은 통과", async () => {
    const rec = baseRecords();
    rec.account = { accountStatus: "ACTIVE", devAiAccess: "GRANTED", mcpRevokedAfter: NOW - 10 };
    assert.equal((await verifier(makeStore(rec))(RAW)).reason, "revoked_by_account");
    rec.account = { accountStatus: "ACTIVE", devAiAccess: "GRANTED", mcpRevokedAfter: NOW - 11 };
    assert.equal((await verifier(makeStore(rec))(RAW)).ok, true);
  });

  test("저장소 예외는 503으로 닫힌다(없음으로 보지 않는다)", async () => {
    for (const failOn of ["access", "grant", "account"]) {
      const r = await verifier(makeStore(baseRecords(), { failOn }))(RAW);
      assert.deepEqual([r.ok, r.status], [false, 503], failOn);
      assert.ok(!JSON.stringify(r).includes("boom"));
    }
  });

  test("mcpRevokedAfter가 숫자가 아니면 401이다 (F4)", async () => {
    const rec = baseRecords();
    rec.account = { accountStatus: "ACTIVE", devAiAccess: "GRANTED", mcpRevokedAfter: "1800000000" };
    const r = await verifier(makeStore(rec))(RAW);
    assert.deepEqual([r.ok, r.status, r.reason], [false, 401, "bad_revoked_after"]);
  });

  test("토큰이 비어 있으면 저장소를 보지 않고 401", async () => {
    const r = await verifier(makeStore(baseRecords()))("");
    assert.equal(r.status, 401);
  });
});
