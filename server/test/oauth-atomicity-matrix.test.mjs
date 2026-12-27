// RPL-448 발급 원자성 매트릭스 (설계 재검토 후속). 쓰기 지점 × 주입 상태를 전부 돌린다.
// 주입 지점: P1 = 백링크+Grant 트랜잭션 직전(Grant 아직 없음), P2 = 토큰 Put 트랜잭션 직전(Grant 발급 뒤).
// 주입 상태: S1 AuthTx 만료, S2 AuthTx 종료, S3 동의 버전 변경, S4 연결 해제 마커, S5 Grant 폐기.
// 기대(단일 발급 원자성): 발급이 거부되면 백링크·Grant·토큰 중 어느 것도 남지 않는다.
// P2 실패는 "Grant와 토큰이 별도 쓰기"라는 현재 구조의 결함을 드러낸다. 설계 재검토의 근거다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { activeAccount, createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import { authTxKey, consentKey, createConsentStore, createGrantBacklink, grantIdsOf } from "../oauth/consent-store.mjs";
import { createDynamoAdapterFactory, grantConsentScope, pkFor } from "../oauth/dynamo-adapter.mjs";

const ACC = "test-only-account";
const CLI = "test-only-client";
const T_OLD = 100; // 동의 시각
const D = T_OLD + 50; // 해제 시각(S4)
const CONS = "matrix-consent-table";
const TOK = "matrix-token-table";
const SCHEMAS = { [CONS]: Object.freeze(["pk"]), [TOK]: Object.freeze(["pk"]) };
const TX_ID = "tx-matrix-0000000000001";
const GRANT_KEY = () => pkFor("Grant", "g-matrix");

// 상태 주입. P1 S5는 Grant가 아직 없으므로 Grant를 폐기 상태로 미리 만든다.
const STATES = {
  S1_authtx_expired: (ddb) => {
    const r = ddb.rawGet(CONS, { pk: authTxKey(TX_ID) });
    ddb.rawPut(CONS, { ...r, expiresAt: T_OLD - 1 });
  },
  S2_authtx_closed: (ddb) => {
    const r = ddb.rawGet(CONS, { pk: authTxKey(TX_ID) });
    ddb.rawPut(CONS, { ...r, closedAt: T_OLD });
  },
  S3_consent_version_changed: (ddb) => {
    const r = ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) });
    ddb.rawPut(CONS, { ...r, consentVersion: "changed-version" });
  },
  S4_disconnect_marker: (ddb) => {
    const r = ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) });
    ddb.rawPut(CONS, { ...r, disconnectedAt: D, ttl: D + 999999 });
  },
  S5_grant_revoked: (ddb) => {
    const r = ddb.rawGet(TOK, { pk: GRANT_KEY() });
    ddb.rawPut(TOK, { ...r, revoked: T_OLD });
  },
};

// point: "P1" | "P2". state: STATES의 키. 남은 산출물과 거부 여부를 돌려준다.
async function run(point, state) {
  const ddb = createFakeDynamo({ schemas: SCHEMAS });
  await createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: CONS, now: () => T_OLD, syncState: () => "synced" })
    .record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "matrix" });
  const version = ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) }).consentVersion;
  ddb.rawPut(CONS, { pk: authTxKey(TX_ID), issuedAt: T_OLD, expiresAt: 1_000_000_000, boundRef: "matrix", boundAt: T_OLD, boundVersion: version });
  const grantRecord = { pk: GRANT_KEY(), model: "Grant", grantId: "g-matrix", accountId: ACC, clientId: CLI, consentedAt: T_OLD };
  if (point === "P2") ddb.rawPut(TOK, grantRecord); // P2 전제: Grant가 이미 발급되어 있다
  if (point === "P1" && state === "S5_grant_revoked") ddb.rawPut(TOK, { ...grantRecord, revoked: T_OLD }); // 사전 폐기

  let injected = point === "P1" && state === "S5_grant_revoked"; // 사전 주입은 이미 적용됨
  const hooked = {
    config: { maxAttempts: 1 },
    send: async (cmd) => {
      const hit = cmd instanceof fakeCommands.TransactWriteCommand && cmd.input.TransactItems.some((t) => t.Put
        && String(t.Put.Item?.pk).startsWith(point === "P1" ? "Grant#" : "AccessToken#"));
      if (hit && !injected) {
        injected = true;
        STATES[state](ddb);
      }
      return ddb.client.send(cmd);
    },
  };
  const factory = createDynamoAdapterFactory({
    client: hooked, commands: fakeCommands, tableName: TOK, now: () => T_OLD,
    grantBacklink: createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: hooked, commands: fakeCommands, tableName: CONS, now: () => T_OLD }),
  });
  const scope = { consentRef: "matrix", consentedAt: T_OLD, version, transactionId: TX_ID };
  let rejected = false;
  await grantConsentScope.run(scope, async () => {
    try {
      if (point === "P1") {
        await factory("Grant").upsert("g-matrix", { accountId: ACC, clientId: CLI, grantId: "g-matrix" }, 3600);
      } else {
        await factory("Grant").upsert("g-matrix", { accountId: ACC, clientId: CLI, grantId: "g-matrix" }, 3600).catch(() => {});
        await factory("AccessToken").upsert("at-matrix", { accountId: ACC, clientId: CLI, grantId: "g-matrix" }, 3600);
      }
    } catch {
      rejected = true;
    }
  });
  const consent = ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) });
  return {
    injected,
    rejected,
    backlinked: (grantIdsOf(consent) ?? []).includes("g-matrix"),
    tokenStored: ddb.rawGet(TOK, { pk: pkFor("AccessToken", "at-matrix") }) !== undefined,
  };
}

describe("발급 원자성 매트릭스 P1: 백링크+Grant 트랜잭션 직전에 상태가 바뀌면 발급은 거부되고 아무것도 남지 않는다", () => {
  for (const state of Object.keys(STATES)) {
    test(`P1 × ${state}`, async () => {
      const r = await run("P1", state);
      assert.equal(r.injected, true, "전제: 주입 지점에 도달했다");
      assert.equal(r.rejected, true, "발급은 거부되어야 한다");
      assert.equal(r.backlinked, false, "백링크가 남지 않는다");
      assert.equal(r.tokenStored, false, "토큰이 남지 않는다");
    });
  }
});

describe("발급 원자성 매트릭스 P2(결정 A): 토큰 쓰기는 Grant 폐기만 확인한다. 사용 시점 검사가 나머지를 맡는다", () => {
  // S5만 쓰기 단계에서 거부된다. S1~S4는 쓰기를 허용하는 것이 설계 기대치다(결정 B 미채택: 토큰 쓰기에 AuthTx·버전 조건을 넣지 않는다).
  test("P2 × S5_grant_revoked: 발급이 거부되고 토큰이 남지 않는다", async () => {
    const r = await run("P2", "S5_grant_revoked");
    assert.equal(r.injected, true, "전제: 주입 지점에 도달했다");
    assert.equal(r.rejected, true, "발급은 거부되어야 한다");
    assert.equal(r.tokenStored, false, "토큰이 남지 않는다");
  });
  for (const state of ["S1_authtx_expired", "S2_authtx_closed", "S3_consent_version_changed", "S4_disconnect_marker"]) {
    test(`P2 × ${state}: 쓰기는 허용되고(설계 기대치), 사용 시점 Grant 검사가 막는다는 것은 oauth-use-time-grant 테스트가 맡는다`, async () => {
      const r = await run("P2", state);
      assert.equal(r.injected, true, "전제: 주입 지점에 도달했다");
      assert.equal(r.rejected, false, "토큰 쓰기는 Grant 폐기만 확인한다(결정 A)");
      assert.equal(r.tokenStored, true, "토큰이 저장된다(사용 시점에 Grant를 다시 본다)");
    });
  }
});
