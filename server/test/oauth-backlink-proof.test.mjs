// 백링크 증명·열거기 테스트 (RPL-448, P3 결정 (c)). 메모리 가짜 저장소만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createReadOnlyClient, EXIT, main } from "../deploy/scripts/backlink-proof.mjs";
import { createBacklinkEnumerator, createBacklinkProof, readGrant } from "../oauth/backlink-proof.mjs";
import { consentKey } from "../oauth/consent-store.mjs";
import { createFamilyRevoke } from "../oauth/disconnect.mjs";
import { grantConsentScope, pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";

class ScanCommand { constructor(input) { this.input = input; } }
class GetCommand { constructor(input) { this.input = input; } }
const cmds = { ScanCommand, GetCommand };
const GRANT_TABLE = "test-token-table";
const CONSENT_TABLE = "test-consent-table";
const ACC = "test-only-account";
const CLI = "test-only-client";

const GRANT_TTL = 9_000_000_000; // 실제 발급은 Grant에 ttl을 쓴다(RPL-619 점검이 이력과 비교한다)
const grant = (grantId, accountId = ACC, clientId = CLI, consentedAt = 100) => ({ pk: pkFor("Grant", grantId), model: "Grant", accountId, clientId, consentedAt, ttl: GRANT_TTL }); // 실제 발급처럼 최상위 grantId가 없다(식별자는 pk)
const consent = (accountId, clientId, ids) => ({ pk: consentKey(accountId, clientId), accountId, clientId, consentedAt: 1, grantIds: new Set(ids) });

/** 가짜 저장소. Scan은 pageSize씩 나눠 주고 LastEvaluatedKey를 돌려준다. */
function fakeStore({ grants = [], consents = [], failScan = false, failConsentGet = false, pageSize = 2 } = {}) {
  const consentMap = new Map(consents.map((c) => [c.pk, c]));
  const grantMap = new Map(grants.map((g) => [g.pk, g]));
  return {
    async send(cmd) {
      if (cmd instanceof ScanCommand) {
        if (failScan) throw new Error("boom");
        const all = grants.filter((g) => g.model === "Grant");
        const start = cmd.input.ExclusiveStartKey?.i ?? 0;
        const next = start + pageSize;
        return { Items: structuredClone(all.slice(start, next)), LastEvaluatedKey: next < all.length ? { i: next } : undefined };
      }
      if (cmd instanceof GetCommand) {
        const pk = cmd.input.Key.pk;
        // 실제 발급은 Grant와 함께 발급 이력을 쓴다(RPL-619).
        if (pk.startsWith("GrantHistory#")) {
          const mine = grants.filter((g) => pk === `GrantHistory#${g.accountId}#${g.clientId}`);
          return { Item: mine.length > 0 ? { pk, version: "v", ttl: GRANT_TTL, grants: Object.fromEntries(mine.map((g) => [g.pk.slice("Grant#".length), GRANT_TTL])) } : undefined };
        }
        if (pk.startsWith("Consent#")) {
          if (failConsentGet) throw new Error("boom");
          return { Item: structuredClone(consentMap.get(pk)) };
        }
        return { Item: structuredClone(grantMap.get(pk)) };
      }
      throw new Error("unexpected command");
    },
  };
}

const proof = (store) => createBacklinkProof({ client: store, commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE })();

describe("활성화 전 증명 점검: 백링크 누락 0건이면 PASS, 아니면 FAIL", () => {
  test("누락 0건이면 PASS다", async () => {
    const r = await proof(fakeStore({ grants: [grant("g1"), grant("g2")], consents: [consent(ACC, CLI, ["g1", "g2"])] }));
    assert.equal(r.verdict, "PASS");
    assert.equal(r.scanned, 2);
    assert.equal(r.missingCount, 0);
    assert.deepEqual(r.missingHashes, []);
  });

  test("누락 1건이면 FAIL이고 누락 grantId의 해시만 낸다(원문 미출력)", async () => {
    const r = await proof(fakeStore({ grants: [grant("g1"), grant("g-missing")], consents: [consent(ACC, CLI, ["g1"])] }));
    assert.equal(r.verdict, "FAIL");
    assert.equal(r.missingCount, 1);
    assert.deepEqual(r.missingHashes, [sha256Hex("g-missing")]);
    assert.equal(JSON.stringify(r).includes("g-missing"), false);
  });

  test("페이지네이션: 끝까지 읽는다(마지막 페이지의 누락도 잡는다)", async () => {
    const grants = ["p1", "p2", "p3", "p4", "p5"].map((id) => grant(id));
    const ok = await proof(fakeStore({ grants, pageSize: 2, consents: [consent(ACC, CLI, ["p1", "p2", "p3", "p4", "p5"])] }));
    assert.equal(ok.verdict, "PASS");
    assert.equal(ok.scanned, 5);
    const bad = await proof(fakeStore({ grants, pageSize: 2, consents: [consent(ACC, CLI, ["p1", "p2", "p3", "p4"])] }));
    assert.equal(bad.verdict, "FAIL");
    assert.equal(bad.scanned, 5);
    assert.deepEqual(bad.missingHashes, [sha256Hex("p5")]);
  });

  test("Scan 읽기 실패는 FAIL(fail-closed)이다", async () => {
    const r = await proof(fakeStore({ grants: [grant("g1")], consents: [consent(ACC, CLI, ["g1"])], failScan: true }));
    assert.equal(r.verdict, "FAIL");
    assert.equal(r.reason, "read_failed");
  });

  test("동의 기록 읽기 실패는 FAIL(fail-closed)이다", async () => {
    const r = await proof(fakeStore({ grants: [grant("g1")], consents: [consent(ACC, CLI, ["g1"])], failConsentGet: true }));
    assert.equal(r.verdict, "FAIL");
    assert.equal(r.reason, "read_failed");
  });

  test("식별자가 빠진 Grant 항목은 확인할 수 없으므로 누락으로 센다", async () => {
    const broken = { pk: "Grant#broken", model: "Grant" };
    const r = await proof(fakeStore({ grants: [broken], consents: [] }));
    assert.equal(r.verdict, "FAIL");
    assert.equal(r.missingCount, 1);
  });
});

describe("연결 해제 열거기: 백링크 목록을 ConsistentRead로 읽고 grant 시각을 붙인다", () => {
  const enumerator = (store) => createBacklinkEnumerator({ client: store, commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE });

  test("grant 목록과 근거 동의 시각(consentedAt)을 돌려준다", async () => {
    const store = fakeStore({ grants: [grant("g1", ACC, CLI, 100), grant("g2", ACC, CLI, 500)], consents: [consent(ACC, CLI, ["g1", "g2"])] });
    const r = await enumerator(store)({ accountId: ACC, clientId: CLI });
    assert.equal(r.complete, true);
    assert.deepEqual(r.grants.sort((a, b) => a.grantId.localeCompare(b.grantId)), [{ grantId: "g1", consentedAt: 100 }, { grantId: "g2", consentedAt: 500 }]);
  });

  test("O472-M02: 동의 기록이 없으면 완료가 아니다(빈 목록으로 증명하지 않는다)", async () => {
    const r = await enumerator(fakeStore())({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: false, reason: "consent_record_absent" });
  });

  test("O472-M02: grantIds 형식이 틀리면(문자열·숫자 원소·빈 문자열) 완료가 아니다", async () => {
    for (const bad of ["g1", [1, 2], [""], { a: 1 }]) {
      const rec = { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: 1, grantIds: bad };
      const r = await enumerator(fakeStore({ consents: [rec] }))({ accountId: ACC, clientId: CLI });
      assert.deepEqual(r, { complete: false, reason: "grant_ids_malformed" }, JSON.stringify(bad));
    }
  });

  test("O472-M02: 기록이 있고 grantIds가 유효한 빈 목록이면 증명된 빈 목록으로 완료다", async () => {
    const r = await enumerator(fakeStore({ consents: [consent(ACC, CLI, [])] }))({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: true, grants: [] });
  });

  test("근거 동의 시각(consentedAt)이 없는 grant는 표시를 달아 폐기 대상으로 넘긴다(발급 시각으로 대신하지 않는다)", async () => {
    const noTime = { pk: pkFor("Grant", "g1"), model: "Grant", accountId: ACC, clientId: CLI, issuedAt: 900 };
    const r = await enumerator(fakeStore({ grants: [noTime, grant("g2")], consents: [consent(ACC, CLI, ["g1", "g2"])] }))({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: true, grants: [{ grantId: "g1", undated: true }, { grantId: "g2", consentedAt: 100 }] });
  });

  test("근거 동의 시각의 형식이 틀린 grant가 있으면 완료가 아니다", async () => {
    for (const bad of ["100", null, Number.NaN]) {
      const r = await enumerator(fakeStore({ grants: [grant("g1", ACC, CLI, bad)], consents: [consent(ACC, CLI, ["g1"])] }))({ accountId: ACC, clientId: CLI });
      assert.deepEqual(r, { complete: false, reason: "grant_time_unknown" }, String(bad));
    }
  });

  test("읽기 실패는 완료가 아니다", async () => {
    const r = await enumerator(fakeStore({ consents: [consent(ACC, CLI, ["g1"])], failConsentGet: true }))({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: false, reason: "read_failed" });
  });

  test("열거기를 createFamilyRevoke에 연결하면 해제 전 grant만 폐기하고 재동의 grant는 보존한다", async () => {
    const store = fakeStore({ grants: [grant("old", ACC, CLI, 100), grant("new", ACC, CLI, 900)], consents: [consent(ACC, CLI, ["old", "new"])] });
    const revoked = [];
    const familyRevoke = createFamilyRevoke({
      enumerate: enumerator(store),
      revokeGrant: async (id) => { revoked.push(id); },
      confirmRevoked: async (id) => revoked.includes(id),
    });
    const r = await familyRevoke({ accountId: ACC, clientId: CLI, disconnectedAt: 200 });
    assert.equal(r.ok, true);
    assert.deepEqual(revoked, ["old"]);
  });
});

// ---- 라운드 10 · 폐기 기준 정합화: 폐기 범위는 계약 (h)의 consentedAt <= :d다. 발급 시각으로 대신하지 않는다 ----

import { activeAccount, createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import { authTxKey, createConsentStore, createGrantBacklink, createGrantSeal, grantIdsOf } from "../oauth/consent-store.mjs";
import { createDynamoAdapterFactory } from "../oauth/dynamo-adapter.mjs";
import { createDisconnectService } from "../oauth/disconnect.mjs";

const T_OLD = 100; // 동의 시각
const D = 200; // 해제 시각(:d)
const T_LATE = 300; // 해제 뒤 발급 시각

// 발급 백링크 전제(RPL-448 R7 MAJOR-02): 검증한 동의 값·버전과 같은 예약된 인가 트랜잭션(AuthTx)을 둔다.
// 호출 시점의 동의 기록 버전을 읽어 그 값으로 묶는다. 같은 테스트 안에서 기록이 바뀌기 전에 불러야 그 동의에 묶인다.
let txSeq = 0;
function bindAuthTx(ddb, table, { consentRef, consentedAt }) {
  const rec = ddb.rawGet(table, { pk: consentKey(ACC, CLI) });
  const version = typeof rec?.consentVersion === "string" ? rec.consentVersion : "no-version";
  txSeq += 1;
  const transactionId = `tx-bp-${txSeq}-0000000001`;
  ddb.rawPut(table, { pk: authTxKey(transactionId), issuedAt: T_OLD, expiresAt: 1_000_000_000, boundRef: consentRef, boundAt: consentedAt, boundVersion: version });
  return { consentRef, consentedAt, version, transactionId };
}

// 발급 백링크 스텁: 실제 백링크처럼 같은 트랜잭션의 추가 항목(Grant 쓰기)을 함께 쓴다(R8 MAJOR).
const writingBacklink = (ddb, cmds, consentedAt) => async ({ extraItems = [] }) => {
  // 실제 백링크가 돌려주는 근거 동의 시각을 Grant 항목에 함께 남긴다.
  const items = extraItems.map((t) => ({ Put: { ...t.Put, Item: { ...t.Put.Item, consentedAt } } }));
  await ddb.client.send(new cmds.TransactWriteCommand({ TransactItems: items }));
  return { consentedAt };
};

describe("반례 검증: 폐기 기준은 consentedAt <= :d (발급 시각과 다르다)", () => {
  test("(1) 지연 발급: 동의는 해제 전(consentedAt <= :d), 발급 쓰기는 해제 뒤(issuedAt > :d)면 폐기된다", async () => {
    // 발급 시각이 아니라 근거 동의 시각으로 판정하므로 이 grant는 폐기 대상이다.
    const store = fakeStore({ grants: [{ ...grant("late", ACC, CLI, T_OLD), issuedAt: T_LATE }], consents: [consent(ACC, CLI, ["late"])] });
    const enumerate = createBacklinkEnumerator({ client: store, commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE });
    const revoked = [];
    const familyRevoke = createFamilyRevoke({ enumerate, revokeGrant: async (id) => { revoked.push(id); }, confirmRevoked: async (id) => revoked.includes(id) });
    const r = await familyRevoke({ accountId: ACC, clientId: CLI, disconnectedAt: D });
    assert.equal(r.ok, true);
    assert.deepEqual(revoked, ["late"]);
  });

  test("(2) 해제와 발급 경쟁: 백링크는 통과했지만 Grant 항목이 없으면 부재 후보다. ConsistentRead 부재 확인이 있어야만 완료다", async () => {
    const store = fakeStore({ grants: [], consents: [consent(ACC, CLI, ["racing"])] });
    const enumerate = createBacklinkEnumerator({ client: store, commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE });
    assert.deepEqual(await enumerate({ accountId: ACC, clientId: CLI }), { complete: true, grants: [{ grantId: "racing", absent: true }] });
    const revoked = [];
    const familyRevoke = createFamilyRevoke({ enumerate, revokeGrant: async (id) => { revoked.push(id); }, confirmRevoked: async () => true });
    assert.equal((await familyRevoke({ accountId: ACC, clientId: CLI, disconnectedAt: D })).ok, true);
    assert.equal(revoked.length, 0, "부재 grant는 폐기 호출 대상이 아니다");
  });

  test("(2c) 부재 확인 조회가 실패하면 incomplete다(부재를 추정하지 않는다)", async () => {
    const store = fakeStore({ grants: [], consents: [consent(ACC, CLI, ["gone"])] });
    const enumerate = createBacklinkEnumerator({ client: store, commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE });
    const familyRevoke = createFamilyRevoke({ enumerate, revokeGrant: async () => {}, confirmRevoked: async () => { throw new Error("throttled"); } });
    assert.equal((await familyRevoke({ accountId: ACC, clientId: CLI, disconnectedAt: D })).ok, false);
  });

  test("(2d) 부재 확인 때 항목이 있는데 폐기 표식이 없으면 incomplete다", async () => {
    const store = fakeStore({ grants: [grant("still", ACC, CLI, 100)], consents: [consent(ACC, CLI, ["still"])] });
    const enumerate = createBacklinkEnumerator({ client: store, commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE });
    const familyRevoke = createFamilyRevoke({ enumerate, revokeGrant: async () => {}, confirmRevoked: async () => false });
    assert.equal((await familyRevoke({ accountId: ACC, clientId: CLI, disconnectedAt: D })).ok, false);
  });

  test("(2e) TTL·만료 시각만으로는 완료가 아니다: 만료 시각이 지난 항목이 살아 있으면 폐기 대상이다", async () => {
    const expired = { ...grant("expired", ACC, CLI, 100), expiresAt: 1 };
    const store = fakeStore({ grants: [expired], consents: [consent(ACC, CLI, ["expired"])] });
    const enumerate = createBacklinkEnumerator({ client: store, commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE });
    const revoked = [];
    const familyRevoke = createFamilyRevoke({ enumerate, revokeGrant: async (id) => { revoked.push(id); }, confirmRevoked: async (id) => revoked.includes(id) });
    assert.equal((await familyRevoke({ accountId: ACC, clientId: CLI, disconnectedAt: D })).ok, true);
    assert.deepEqual(revoked, ["expired"]);
  });

  test("(2b) 해제 뒤 백링크: 근거 동의가 해제 이전(consentedAt <= :d)이면 발급 자체가 거부된다(실제 조건식)", async () => {
    const consentTable = "test-consent-race";
    const ddb = createFakeDynamo({ schemas: { [consentTable]: Object.freeze(["pk"]) } });
    await createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => T_OLD, syncState: () => "synced" })
      .record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "r" });
    await createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => D, syncState: () => "synced" })
      .disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx", disconnectedAt: D });
    const backlink = createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => D + 1 });
    await assert.rejects(backlink({ accountId: ACC, clientId: CLI, grantId: "late-issue", expected: bindAuthTx(ddb, consentTable, { consentRef: "r", consentedAt: T_OLD }) }), /연결할 수 없다/);
  });

  test("(3) 부분 실패 → 재동의 → 재시도: 옛 Family는 재시도에서 폐기되고, 재동의 Family(consentedAt > :d)는 보존된다", async () => {
    const ddb = createFakeDynamo({ schemas: { ["test-consent-reconsent"]: Object.freeze(["pk"]) } });
    const consentTable = "test-consent-reconsent";
    const tokenTable = "live-token-table";
    const consent = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => T_OLD, syncState: () => "synced" });
    await consent.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "old" });
    const backlinkOld = createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => T_OLD });
    const adapterOld = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: tokenTable, now: () => T_OLD, grantBacklink: backlinkOld });
    await grantConsentScope.run(bindAuthTx(ddb, consentTable, { consentRef: "old", consentedAt: T_OLD }), () => adapterOld("Grant").upsert("g-old", { accountId: ACC, clientId: CLI, grantId: "g-old" }, 3600));
    assert.equal(ddb.rawGet(tokenTable, { pk: "Grant#g-old" }).consentedAt, T_OLD, "발급이 근거로 삼은 동의 시각이 Grant에 남는다");
    let failFirst = true;
    const disc = createDisconnectService({
      consent, familyRevoke: createFamilyRevoke({
        enumerate: createBacklinkEnumerator({ client: ddb.client, commands: fakeCommands, grantTable: tokenTable, consentTable }),
        revokeGrant: async (id) => {
          if (failFirst) throw new Error("boom"); // 1차 시도: 폐기 중 장애
          return ddb.client.send(new fakeCommands.UpdateCommand({ TableName: tokenTable, Key: { pk: `Grant#${id}` }, UpdateExpression: "SET #r = :t", ExpressionAttributeNames: { "#r": "revoked" }, ExpressionAttributeValues: { ":t": true } }));
        },
        confirmRevoked: async (id) => ddb.rawGet(tokenTable, { pk: `Grant#${id}` })?.revoked === true,
      }),
      store: { client: ddb.client, commands: fakeCommands, tableName: tokenTable }, now: () => D, newId: () => "dx-3",
    });
    assert.equal((await disc.consume({ accountId: ACC, clientId: CLI, disconnectKey: "k3" })).status, "incomplete", "1차는 미완료");
    // 재동의(해제 뒤)
    await consent.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_LATE, consentRef: "new" });
    const backlinkNew = createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => T_LATE });
    const adapterNew = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: tokenTable, now: () => T_LATE, grantBacklink: backlinkNew });
    await grantConsentScope.run(bindAuthTx(ddb, consentTable, { consentRef: "new", consentedAt: T_LATE }), () => adapterNew("Grant").upsert("g-new", { accountId: ACC, clientId: CLI, grantId: "g-new" }, 3600));
    failFirst = false;
    const again = await disc.consume({ accountId: ACC, clientId: CLI, disconnectKey: "k3" });
    // MINOR-A: 재동의 Family가 살아 있으므로 "완료"가 아니다(newerConnection으로 새 해제를 안내). 폐기·보존 자체는 아래 단언 그대로다.
    assert.equal(again.status, "incomplete", "새 연결이 남아 있으면 완료가 아니다");
    assert.equal(again.newerConnection, true);
    assert.equal(again.disconnectId, "dx-3", "같은 키는 같은 disconnectId");
    assert.equal(ddb.rawGet(tokenTable, { pk: "Grant#g-old" }).revoked, true, "옛 Family는 폐기된다");
    assert.equal(ddb.rawGet(tokenTable, { pk: "Grant#g-new" }).revoked, undefined, "재동의 Family는 보존된다");
  });

  test("(MAJOR-2) 옛 Grant를 재동의 뒤 다시 쓰면 거부되고 동의 시각이 바뀌지 않는다", async () => {
    const ddb = createFakeDynamo({ schemas: { ["test-consent-resave"]: Object.freeze(["pk"]) } });
    const consentTable = "test-consent-resave";
    const tokenTable = "live-token-table";
    const consent = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => T_OLD, syncState: () => "synced" });
    await consent.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "old" });
    const adapterAt = (t, consentedAt) => createDynamoAdapterFactory({
      client: ddb.client, commands: fakeCommands, tableName: tokenTable, now: () => t,
      grantBacklink: createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => t }),
    })("Grant");
    const OLD = bindAuthTx(ddb, consentTable, { consentRef: "old", consentedAt: T_OLD });
    await grantConsentScope.run(OLD, () => adapterAt(T_OLD).upsert("g-same", { accountId: ACC, clientId: CLI, grantId: "g-same" }, 3600));
    await grantConsentScope.run(OLD, () => adapterAt(T_OLD).upsert("g-same", { accountId: ACC, clientId: CLI, grantId: "g-same" }, 3600)); // 같은 동의로 재저장은 허용
    assert.equal(ddb.rawGet(tokenTable, { pk: "Grant#g-same" }).consentedAt, T_OLD);
    await consent.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-m2", disconnectedAt: D });
    await consent.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_LATE, consentRef: "new" });
    await assert.rejects(grantConsentScope.run(OLD, () => adapterAt(T_LATE).upsert("g-same", { accountId: ACC, clientId: CLI, grantId: "g-same" }, 3600)));
    assert.equal(ddb.rawGet(tokenTable, { pk: "Grant#g-same" }).consentedAt, T_OLD, "동의 시각은 옛 값 그대로다");
  });

  test("(2-통합) 백링크 → 해제 마커 → 열거 → 늦은 Grant 쓰기: 봉인이 폐기하고 해제는 완료된다", async () => {
    const ddb = createFakeDynamo({ schemas: { ["test-consent-order"]: Object.freeze(["pk"]) } });
    const consentTable = "test-consent-order";
    const tokenTable = "live-token-table";
    const consent = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => T_OLD, syncState: () => "synced" });
    await consent.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "o" });
    // 1) 백링크: grantId가 동의 기록에 먼저 들어간다(Grant 쓰기 전).
    await createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeCommands, tableName: consentTable, now: () => T_OLD })({ accountId: ACC, clientId: CLI, grantId: "g-late", expected: bindAuthTx(ddb, consentTable, { consentRef: "o", consentedAt: T_OLD }) });
    // 2) 해제 마커(같은 동의 시각보다 뒤)
    await consent.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-ord", disconnectedAt: D });
    // 3) 열거: Grant 항목이 아직 없으므로 부재 후보다
    const enumerate = createBacklinkEnumerator({ client: ddb.client, commands: fakeCommands, grantTable: tokenTable, consentTable });
    assert.deepEqual(await enumerate({ accountId: ACC, clientId: CLI }), { complete: true, grants: [{ grantId: "g-late", absent: true }] });
    // 4) 늦은 Grant 쓰기: 봉인이 마커 >= 동의 시각을 보고 폐기하고 발급을 거부한다
    const seal = createGrantSeal({ client: ddb.client, commands: fakeCommands, tableName: consentTable });
    const lateAdapter = createDynamoAdapterFactory({
      client: ddb.client, commands: fakeCommands, tableName: tokenTable, now: () => T_OLD,
      grantBacklink: writingBacklink(ddb, fakeCommands, T_OLD), grantSeal: seal,
    })("Grant");
    // 발급 경로와 같이 동의 범위 안에서 쓴다(근거 동의 시각은 범위에서 온다).
    await assert.rejects(grantConsentScope.run({ consentRef: "o", consentedAt: T_OLD, version: "x", transactionId: "t" }, () => lateAdapter.upsert("g-late", { accountId: ACC, clientId: CLI, grantId: "g-late" }, 3600)));
    assert.equal(ddb.rawGet(tokenTable, { pk: "Grant#g-late" }).revoked, true);
    // 5) 재시도: 부재가 아니라 폐기 표식으로 확인되어 완료된다
    const disc = createDisconnectService({
      consent, familyRevoke: createFamilyRevoke({
        enumerate, revokeGrant: async () => {}, // 이미 폐기 표식이 있다(봉인이 찍었다). 멱등 no-op
        confirmRevoked: async (id) => ddb.rawGet(tokenTable, { pk: `Grant#${id}` }) === undefined || ddb.rawGet(tokenTable, { pk: `Grant#${id}` }).revoked === true,
      }),
      store: { client: ddb.client, commands: fakeCommands, tableName: tokenTable }, now: () => D, newId: () => "dx-ord",
    });
    assert.equal((await disc.consume({ accountId: ACC, clientId: CLI, disconnectKey: "k-ord" })).status, "completed");
  });

});

describe("라운드 11 · 쓰기 뒤 봉인 확인: 발급과 해제 경쟁을 막는다", () => {
  const TOK = "live-token-table";
  const CONS = "test-consent-seal";
  const setupSeal = () => {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    const consent = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: CONS, now: () => T_OLD, syncState: () => "synced" });
    return { ddb, consent };
  };

  test("봉인 확인: 해제 마커가 없거나 grant 동의보다 이르면 봉인 유지(true)", async () => {
    const { ddb, consent } = setupSeal();
    await consent.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "a" });
    const seal = createGrantSeal({ client: ddb.client, commands: fakeCommands, tableName: CONS });
    assert.equal(await seal({ accountId: ACC, clientId: CLI, consentedAt: T_OLD }), true, "마커 없음");
    await consent.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx", disconnectedAt: T_OLD - 500 });
    assert.equal(await seal({ accountId: ACC, clientId: CLI, consentedAt: T_OLD }), true, "마커(해제 시각 + 10)보다 뒤의 grant 동의 — 마커 < 동의");
  });

  test("봉인 확인: 마커가 grant 동의 이상이면 false(해제 대상)", async () => {
    const { ddb, consent } = setupSeal();
    await consent.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "a" });
    await consent.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx", disconnectedAt: T_OLD });
    const seal = createGrantSeal({ client: ddb.client, commands: fakeCommands, tableName: CONS });
    assert.equal(await seal({ accountId: ACC, clientId: CLI, consentedAt: T_OLD }), false);
  });

  test("O472-M02 봉인 확인: 동의 기록이 없으면 마커 부재로 보지 않고 던진다", async () => {
    const { ddb } = setupSeal();
    const seal = createGrantSeal({ client: ddb.client, commands: fakeCommands, tableName: CONS });
    await assert.rejects(seal({ accountId: ACC, clientId: CLI, consentedAt: T_OLD }), /동의 기록이 없다/);
  });

  test("봉인 확인: 읽기 실패는 던진다(발급을 막는 쪽으로 처리된다)", async () => {
    const seal = createGrantSeal({ client: { send: async () => { throw new Error("timeout"); } }, commands: fakeCommands, tableName: CONS });
    await assert.rejects(seal({ accountId: ACC, clientId: CLI, consentedAt: T_OLD }));
  });

  test("발급 경로: 봉인이 false면 Grant를 폐기하고 발급을 거부한다(토큰이 나갈 수 없다)", async () => {
    const { ddb } = setupSeal();
    const adapter = createDynamoAdapterFactory({
      client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T_OLD,
      grantBacklink: writingBacklink(ddb, fakeCommands, T_OLD),
      grantSeal: async () => false,
    })("Grant");
    await assert.rejects(adapter.upsert("g-sealed", { accountId: ACC, clientId: CLI, grantId: "g-sealed" }, 3600));
    assert.equal(ddb.rawGet(TOK, { pk: "Grant#g-sealed" }).revoked, true);
  });

  test("발급 경로: 봉인 읽기가 실패하면 발급을 거부한다(fail-closed)", async () => {
    const { ddb } = setupSeal();
    const adapter = createDynamoAdapterFactory({
      client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T_OLD,
      grantBacklink: writingBacklink(ddb, fakeCommands, T_OLD),
      grantSeal: async () => { throw new Error("timeout"); },
    })("Grant");
    await assert.rejects(adapter.upsert("g-unknown", { accountId: ACC, clientId: CLI, grantId: "g-unknown" }, 3600));
  });

  test("발급 경로: 봉인이 통과하면 Grant에 근거 동의 시각(consentedAt)이 남고 발급된다", async () => {
    const { ddb } = setupSeal();
    const adapter = createDynamoAdapterFactory({
      client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T_OLD,
      grantBacklink: writingBacklink(ddb, fakeCommands, T_OLD),
      grantSeal: async () => true,
    })("Grant");
    await adapter.upsert("g-ok", { accountId: ACC, clientId: CLI, grantId: "g-ok" }, 3600);
    const rec = ddb.rawGet(TOK, { pk: "Grant#g-ok" });
    assert.equal(rec.consentedAt, T_OLD);
    assert.equal(rec.revoked, undefined);
  });
});

describe("O472-M01: Grant 백링크는 검증한 동의(consentRef·consentedAt)가 기록과 같을 때만 연결된다", () => {
  const RES = "https://m.example.test/mcp";
  const TOKEN = "live-token-table";
  const CONS = "test-consent-m01";
  const BOUND_A = { consentRef: "ref-A", consentedAt: T_OLD };

  test("경쟁 재현: 이전 요청이 동의 A를 확인 → 해제 → 재동의 B → A의 값으로 Grant 쓰기는 거부되고 Grant가 없다", async () => {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    const mk = (t) => createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: CONS, now: () => t, syncState: () => "synced" });
    await mk(T_OLD).record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T_OLD, consentRef: "ref-A" });
    const boundA = bindAuthTx(ddb, CONS, BOUND_A);
    await mk(D).disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-m1", disconnectedAt: D });
    await mk(T_LATE).record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T_LATE, consentRef: "ref-B" });
    const adapter = createDynamoAdapterFactory({
      client: ddb.client, commands: fakeCommands, tableName: TOKEN, now: () => T_LATE,
      grantBacklink: createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeCommands, tableName: CONS, now: () => T_LATE }),
    })("Grant");
    await assert.rejects(grantConsentScope.run(boundA, () => adapter.upsert("g-stale", { accountId: ACC, clientId: CLI, grantId: "g-stale" }, 3600)), /연결할 수 없다/);
    assert.equal(ddb.rawGet(TOKEN, { pk: "Grant#g-stale" }), undefined, "옛 동의로 만든 Grant가 없다");
    assert.equal(grantIdsOf(ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) })), null, "백링크도 남지 않는다");
  });

  test("일치하는 결합값이면 백링크가 연결되고 Grant는 검증한 동의 시각을 남긴다", async () => {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    await createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: CONS, now: () => T_OLD, syncState: () => "synced" })
      .record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T_OLD, consentRef: "ref-A" });
    const boundA = bindAuthTx(ddb, CONS, BOUND_A);
    const adapter = createDynamoAdapterFactory({
      client: ddb.client, commands: fakeCommands, tableName: TOKEN, now: () => T_OLD,
      grantBacklink: createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeCommands, tableName: CONS, now: () => T_OLD }),
    })("Grant");
    await grantConsentScope.run(boundA, () => adapter.upsert("g-ok-m1", { accountId: ACC, clientId: CLI, grantId: "g-ok-m1" }, 3600));
    assert.equal(ddb.rawGet(TOKEN, { pk: "Grant#g-ok-m1" }).consentedAt, T_OLD);
    assert.deepEqual(grantIdsOf(ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) })), ["g-ok-m1"]);
  });

  test("결합값(consentRef 또는 consentedAt)이 없거나 형식이 틀리면 백링크는 저장소에 묻지 않고 던진다", async () => {
    let sent = 0;
    const link = createGrantBacklink({ accountStatusTable: "test-account-status", syncState: () => "synced", client: { send: async () => { sent += 1; return {}; } }, commands: fakeCommands, tableName: CONS, now: () => T_OLD });
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "g" }), /consentRef와 consentedAt/);
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "g", expected: { consentRef: "", consentedAt: T_OLD } }), /consentRef와 consentedAt/);
    await assert.rejects(link({ accountId: ACC, clientId: CLI, grantId: "g", expected: { consentRef: "ref-A", consentedAt: "1" } }), /consentRef와 consentedAt/);
    assert.equal(sent, 0);
  });
});

describe("O472-M02 결정 2: 백링크 추적 표식으로 Grant 0개를 증명하고, 표식이 없으면 확정 불가다", () => {
  const TB = "m02-consent-table";
  const TT = "m02-token-table";
  const RES = "https://m.example.test/mcp";
  const T0 = 100;

  test("표식이 있고 grantIds가 없으면 증명된 빈 목록이다(complete)", async () => {
    const rec = { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: 1, backlinkTracked: true };
    const r = await createBacklinkEnumerator({ client: fakeStore({ consents: [rec] }), commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE })({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: true, grants: [] });
  });

  test("표식이 없고 grantIds도 없으면 확정 불가다(incomplete)", async () => {
    const rec = { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: 1 };
    const r = await createBacklinkEnumerator({ client: fakeStore({ consents: [rec] }), commands: cmds, grantTable: GRANT_TABLE, consentTable: CONSENT_TABLE })({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: false, reason: "grant_ids_malformed" });
  });

  test("record()가 표식을 쓰고 Grant가 0개면 완료, 발급 뒤에는 grantIds가 생긴다", async () => {
    const ddb = createFakeDynamo({ schemas: { [TB]: Object.freeze(["pk"]) } });
    await createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: TB, now: () => T0, syncState: () => "synced" })
      .record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T0, consentRef: "m2-ref" });
    const enumerate = createBacklinkEnumerator({ client: ddb.client, commands: fakeCommands, grantTable: TT, consentTable: TB });
    assert.deepEqual(await enumerate({ accountId: ACC, clientId: CLI }), { complete: true, grants: [] });
    assert.equal(ddb.rawGet(TB, { pk: consentKey(ACC, CLI) }).backlinkTracked, true);
    await createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: ddb.client, commands: fakeCommands, tableName: TB, now: () => T0 })(
      { accountId: ACC, clientId: CLI, grantId: "g-m2", expected: bindAuthTx(ddb, TB, { consentRef: "m2-ref", consentedAt: T0 }) },
    );
    assert.deepEqual(ddb.rawGet(TB, { pk: consentKey(ACC, CLI) }).grantIds, new Set(["g-m2"]), "발급이 grantIds를 만든다");
  });
});

describe("R8 MAJOR · Grant 쓰기는 백링크와 같은 트랜잭션에서 AuthTx 만료·동의 버전을 다시 확인한다", () => {
  test("백링크 뒤 Grant 쓰기 직전에 AuthTx가 만료되면 Grant를 저장하지 않는다(경합)", async () => {
    const CONS2 = "test-consent-r8-race";
    const TOK2 = "live-token-table";
    const ddb = createFakeDynamo({ schemas: { [CONS2]: Object.freeze(["pk"]) } });
    await createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: CONS2, now: () => T_OLD, syncState: () => "synced" })
      .record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "r8" });
    const version = ddb.rawGet(CONS2, { pk: consentKey(ACC, CLI) }).consentVersion;
    const txId = "tx-r8-race-0000000001";
    ddb.rawPut(CONS2, { pk: authTxKey(txId), issuedAt: T_OLD, expiresAt: T_OLD + 600, boundRef: "r8", boundAt: T_OLD, boundVersion: version });
    // Grant 쓰기가 나가기 직전에 예약을 만료시킨다(백링크 확인 뒤, Grant 쓰기 전의 경합 창).
    let expired = false;
    const hooked = {
      config: { maxAttempts: 1 },
      send: async (cmd) => {
        const grantWrite = (cmd instanceof fakeCommands.PutCommand && String(cmd.input.Item?.pk).startsWith("Grant#"))
          || (cmd instanceof fakeCommands.TransactWriteCommand && cmd.input.TransactItems.some((t) => t.Put && String(t.Put.Item?.pk).startsWith("Grant#")));
        if (grantWrite && !expired) {
          expired = true;
          ddb.rawPut(CONS2, { ...ddb.rawGet(CONS2, { pk: authTxKey(txId) }), expiresAt: T_OLD - 1 });
        }
        return ddb.client.send(cmd);
      },
    };
    const adapter = createDynamoAdapterFactory({
      client: hooked, commands: fakeCommands, tableName: TOK2, now: () => T_OLD,
      grantBacklink: createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), syncState: () => "synced", client: hooked, commands: fakeCommands, tableName: CONS2, now: () => T_OLD }),
    })("Grant");
    const scope = { consentRef: "r8", consentedAt: T_OLD, version, transactionId: txId };
    await assert.rejects(grantConsentScope.run(scope, () => adapter.upsert("g-race", { accountId: ACC, clientId: CLI, grantId: "g-race" }, 3600)));
    assert.equal(expired, true, "전제: Grant 쓰기 직전에 예약이 만료됐다");
    assert.equal(ddb.rawGet(TOK2, { pk: "Grant#g-race" }), undefined, "만료된 예약으로는 Grant를 저장하지 않는다");
    assert.equal((grantIdsOf(ddb.rawGet(CONS2, { pk: consentKey(ACC, CLI) })) ?? []).includes("g-race"), false, "백링크도 남지 않는다(한 트랜잭션)");
  });
});

describe("R9 · 토큰 쓰기 지점: Grant 발급 뒤 토큰 저장 직전에 폐기되면 토큰을 저장하지 않는다", () => {
  test("Grant는 살아 있다가 토큰 Put 직전에 폐기되면 AccessToken을 저장하지 않는다(경합 회귀 가드)", async () => {
    const TOK3 = "live-token-table-r9";
    const ddb = createFakeDynamo({ schemas: { [TOK3]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK3, { pk: "Grant#g-tok", model: "Grant", accountId: ACC, clientId: CLI, consentedAt: T_OLD });
    let revoked = false;
    const hooked = {
      config: { maxAttempts: 1 },
      send: async (cmd) => {
        const tokenWrite = cmd instanceof fakeCommands.TransactWriteCommand
          && cmd.input.TransactItems.some((t) => t.Put && String(t.Put.Item?.pk).startsWith("AccessToken#"));
        if (tokenWrite && !revoked) {
          revoked = true;
          ddb.rawPut(TOK3, { ...ddb.rawGet(TOK3, { pk: "Grant#g-tok" }), revoked: T_LATE });
        }
        return ddb.client.send(cmd);
      },
    };
    const adapter = createDynamoAdapterFactory({ client: hooked, commands: fakeCommands, tableName: TOK3, now: () => T_OLD })("AccessToken");
    await assert.rejects(adapter.upsert("at-race", { accountId: ACC, clientId: CLI, grantId: "g-tok" }, 3600));
    assert.equal(revoked, true, "전제: 토큰 쓰기 직전에 Grant가 폐기됐다");
    assert.equal(ddb.rawGet(TOK3, { pk: pkFor("AccessToken", "at-race") }), undefined, "폐기된 Grant로는 토큰을 저장하지 않는다");
  });
});

// 운영자 실행 명령 (RPL-447). server/package.json은 배포 패키지에 들어가므로, 시험 목록을 늘리지 않도록 이 파일에 함께 둔다.
describe("백링크 점검 실행 명령: 읽기 전용이고 PASS만 종료 코드 0이다", () => {
  const SHA = "a".repeat(40);
  const ENV = { AWS_REGION: "test-region-1", OAUTH_TOKEN_TABLE: "dev-test-token", OAUTH_CONSENT_TABLE: "dev-test-consent" };
  const HIDDEN = [ACC, CLI, ENV.OAUTH_TOKEN_TABLE, ENV.OAUTH_CONSENT_TABLE, "g-hidden", sha256Hex("g-hidden"), "arn:aws", "123456789012", "user@example.test"];

  async function run(store, { argv = ["--run"], env = ENV, sha = SHA } = {}) {
    const sent = [];
    let loads = 0;
    let text = "";
    const client = { async send(cmd) { sent.push(cmd); return store.send(cmd); } };
    const code = await main(argv, env, {
      loadSdk: async () => { loads += 1; return { client, commands: cmds }; },
      sourceSha: () => sha,
      now: () => new Date(0),
      print: (line) => { text += line; },
    });
    for (const value of HIDDEN) assert.equal(text.includes(value), false, "출력에 식별자가 있다");
    return { code, out: JSON.parse(text), sent, loads };
  }
  /** Scan·Get 응답을 직접 정하는 저장소 */
  const raw = ({ scan, get }) => ({ send: async (cmd) => (cmd instanceof ScanCommand ? scan(cmd) : get(cmd)) });

  test("모두 연결돼 있으면 PASS, 종료 코드 0이고 정해진 필드만 낸다", async () => {
    const r = await run(fakeStore({ grants: [grant("g-hidden")], consents: [consent(ACC, CLI, ["g-hidden"])] }));
    assert.equal(r.code, 0);
    const { notice, ...rest } = r.out;
    assert.match(notice, /활성화는 Owner 승인/);
    const at = new Date(0).toISOString();
    assert.deepEqual(rest, { check: "backlink-proof", verdict: "PASS", scanned: 1, missingCount: 0, unreadableCount: 0, startedAt: at, finishedAt: at, sourceSha: SHA });
  });

  test("미연결은 FAIL이다(목록에 없음, 동의 기록 없음, grantIds 없음)", async () => {
    const noIds = { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt: 1 };
    for (const consents of [[consent(ACC, CLI, ["other"])], [], [noIds]]) {
      const r = await run(fakeStore({ grants: [grant("g-hidden")], consents }));
      assert.equal(r.code, EXIT.FAIL);
      assert.deepEqual([r.out.verdict, r.out.reason, r.out.missingCount], ["FAIL", "backlink_missing", 1]);
    }
  });

  test("여러 페이지를 끝까지 읽고 마지막 페이지의 미연결도 잡는다", async () => {
    const ids = ["p1", "p2", "p3", "p4", "p5"];
    const grants = ids.map((id) => grant(id));
    const ok = await run(fakeStore({ grants, consents: [consent(ACC, CLI, ids)] }));
    assert.deepEqual([ok.code, ok.out.scanned], [0, 5]);
    assert.equal(ok.sent.filter((c) => c instanceof ScanCommand).length, 3);
    const bad = await run(fakeStore({ grants, consents: [consent(ACC, CLI, ids.slice(0, 4))] }));
    assert.deepEqual([bad.code, bad.out.missingCount], [EXIT.FAIL, 1]);
  });

  test("중간에 읽기가 끊기면 확인 불가다. 오류는 이름만 낸다", async () => {
    const boom = () => { throw Object.assign(new Error(`arn:aws:x:123456789012 ${ACC} user@example.test`), { name: "AccessDeniedException" }); };
    const linked = { Item: consent(ACC, CLI, ["g-hidden"]) };
    const scanBreaks = raw({ scan: (c) => (c.input.ExclusiveStartKey ? boom() : { Items: [grant("g-hidden")], LastEvaluatedKey: { pk: "x" } }), get: () => linked });
    const getBreaks = raw({ scan: () => ({ Items: [grant("g-hidden")] }), get: boom });
    for (const store of [scanBreaks, getBreaks]) {
      const r = await run(store);
      assert.equal(r.code, EXIT.UNKNOWN);
      assert.deepEqual([r.out.verdict, r.out.reason, r.out.errorName], ["UNKNOWN", "read_failed", "AccessDeniedException"]);
    }
    const oddName = await run(raw({ scan: () => { throw Object.assign(new Error("x"), { name: "user@example.test" }); } }));
    assert.equal(oddName.out.errorName, "UnknownError");
  });

  test("해석할 수 없는 모양은 PASS도 FAIL도 아닌 확인 불가다", async () => {
    const good = { Item: consent(ACC, CLI, ["g-hidden"]) };
    const cases = {
      "Items 없음": { scan: () => ({}) },
      "Grant 식별자 없음": { scan: () => ({ Items: [{ pk: "Grant#x", model: "Grant" }] }) },
      "pk와 grantId 불일치": { scan: () => ({ Items: [{ ...grant("g-hidden"), pk: "Grant#x", grantId: "g-hidden" }] }) },
      "pk 접두사 없음": { scan: () => ({ Items: [{ ...grant("g-hidden"), pk: "g-hidden" }] }) },
      "pk 값이 빔": { scan: () => ({ Items: [{ ...grant("g-hidden"), pk: "Grant#" }] }) },
      "동의 시각 없음": { scan: () => ({ Items: [{ ...grant("g-hidden"), consentedAt: undefined }] }) },
      "동의 시각이 문자열": { scan: () => ({ Items: [{ ...grant("g-hidden"), consentedAt: "100" }] }) },
      "동의 시각이 유한하지 않음": { scan: () => ({ Items: [{ ...grant("g-hidden"), consentedAt: Infinity }] }) },
      "키로 쓸 수 없는 계정 값": { scan: () => ({ Items: [grant("g-hidden", "a#b")] }) },
      "다음 페이지 표식 이상": { scan: () => ({ Items: [grant("g-hidden")], LastEvaluatedKey: null }) },
      "동의 응답 없음": { get: () => undefined },
      "grantIds 형식 이상": { get: () => ({ Item: { ...good.Item, grantIds: "g-hidden" } }) },
    };
    for (const [name, c] of Object.entries(cases)) {
      const r = await run(raw({ scan: () => ({ Items: [grant("g-hidden")] }), get: () => good, ...c }));
      assert.equal(r.code, EXIT.UNKNOWN, name);
      assert.deepEqual([r.out.verdict, r.out.reason], ["UNKNOWN", "unreadable_shape"], name);
      assert.ok(r.out.unreadableCount > 0, name);
    }
  });

  test("0건은 PASS가 아니라 no_grants로 구분한다", async () => {
    const r = await run(fakeStore());
    assert.equal(r.code, EXIT.UNKNOWN);
    assert.deepEqual([r.out.verdict, r.out.reason, r.out.scanned], ["UNKNOWN", "no_grants", 0]);
  });

  test("--run이 없거나 입력이 틀리면 SDK를 만들지 않고 0이 아닌 코드로 끝난다", async () => {
    const cases = [
      [{ argv: [] }, "plan_only"],
      [{ argv: ["--run", ACC] }, "unknown_argument"],
      ...Object.keys(ENV).map((name) => [{ env: { ...ENV, [name]: " " } }, "env_missing"]),
      [{ env: { ...ENV, OAUTH_TOKEN_TABLE: "prod-test-token" } }, "not_dev_table_name"],
      [{ env: { ...ENV, OAUTH_CONSENT_TABLE: "arn:aws:dynamodb:x:123456789012:table/dev-test-consent" } }, "not_dev_table_name"],
      [{ sha: null }, "source_sha_unavailable_or_dirty"],
    ];
    for (const [opts, reason] of cases) {
      const r = await run(fakeStore(), opts);
      assert.deepEqual([r.code, r.out.verdict, r.out.reason, r.loads, r.sent.length], [EXIT.NOT_RUN, "NOT_RUN", reason, 0, 0]);
    }
  });

  test("쓰기 명령과 다른 테이블 읽기는 보내기 전에 거부한다", async () => {
    class PutCommand { constructor(input) { this.input = input; } }
    const sent = [];
    const guard = createReadOnlyClient({ client: { send: async (c) => { sent.push(c); return {}; } }, commands: cmds, grantTable: "t", consentTable: "c", readGrant, grantIdsOf });
    for (const cmd of [new PutCommand({ TableName: "t" }), new ScanCommand({ TableName: "c" }), new GetCommand({ TableName: "other" })]) {
      await assert.rejects(guard.send(cmd), { name: "ReadOnlyViolation" });
    }
    assert.equal(sent.length, 0);
    const source = readFileSync(new URL("../deploy/scripts/backlink-proof.mjs", import.meta.url), "utf8");
    assert.doesNotMatch(source, /(Put|Update|Delete|TransactWrite|BatchWrite)(Item)?Command/);
  });

  // 실제 어댑터와 실제 백링크로 발급한 항목. 손으로 만든 고정값이 실제 저장 모양과 달라지는 것을 막는다.
  async function issuedStore() {
    const tokenTable = ENV.OAUTH_TOKEN_TABLE;
    const consentTable = ENV.OAUTH_CONSENT_TABLE;
    const ddb = createFakeDynamo({ schemas: { [tokenTable]: Object.freeze(["pk"]), [consentTable]: Object.freeze(["pk"]) } });
    const base = { client: ddb.client, commands: fakeCommands, now: () => T_OLD, syncState: () => "synced" };
    await createConsentStore({ ...base, familyComplete: async () => true, tableName: consentTable })
      .record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T_OLD, consentRef: "real" });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: tokenTable, now: () => T_OLD, grantBacklink: createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), ...base, tableName: consentTable }) });
    await grantConsentScope.run(bindAuthTx(ddb, consentTable, { consentRef: "real", consentedAt: T_OLD }), () => adapter("Grant").upsert("g-hidden", { accountId: ACC, clientId: CLI }, 3600));
    const store = raw({
      scan: (c) => ({ Items: ddb.dump().filter((r) => r.table === c.input.TableName && r.item.model === "Grant").map((r) => r.item) }),
      get: (c) => ({ Item: ddb.rawGet(c.input.TableName, c.input.Key) }),
    });
    return { ddb, store, tokenTable, consentTable };
  }
  const direct = ({ store, tokenTable, consentTable }) => createBacklinkProof({ client: store, commands: cmds, grantTable: tokenTable, consentTable })();

  test("실제 발급 코드로 만든 Grant는 점검 함수와 명령 모두 PASS다", async () => {
    const issued = await issuedStore();
    assert.equal(issued.ddb.rawGet(issued.tokenTable, { pk: "Grant#g-hidden" }).grantId, undefined, "실제 Grant에는 최상위 grantId가 없다");
    assert.deepEqual(await direct(issued), { verdict: "PASS", scanned: 1, missingCount: 0, missingHashes: [] });
    const r = await run(issued.store);
    assert.deepEqual([r.code, r.out.verdict, r.out.scanned, r.out.unreadableCount], [0, "PASS", 1, 0]);
  });

  test("실제 발급 항목에서 백링크만 빼면 점검 함수와 명령 모두 FAIL이다", async () => {
    const issued = await issuedStore();
    const { grantIds, ...unlinked } = issued.ddb.rawGet(issued.consentTable, { pk: consentKey(ACC, CLI) });
    assert.deepEqual(grantIds, new Set(["g-hidden"]));
    issued.ddb.rawPut(issued.consentTable, unlinked);
    assert.deepEqual(await direct(issued), { verdict: "FAIL", scanned: 1, missingCount: 1, missingHashes: [sha256Hex("g-hidden")] });
    const r = await run(issued.store);
    assert.deepEqual([r.code, r.out.verdict, r.out.reason, r.out.unreadableCount], [EXIT.FAIL, "FAIL", "backlink_missing", 0]);
  });

  test("점검 함수도 식별자나 동의 시각을 읽을 수 없으면 PASS를 내지 않는다", async () => {
    const good = grant("g1");
    for (const bad of [{ ...good, pk: "g1" }, { ...good, pk: "Grant#" }, { ...good, grantId: "g2" }, { ...good, consentedAt: "100" }]) {
      const r = await proof(raw({ scan: () => ({ Items: [bad] }), get: () => ({ Item: consent(ACC, CLI, ["g1", "g2", ""]) }) }));
      assert.deepEqual([r.verdict, r.missingCount], ["FAIL", 1]);
    }
  });

  test("의존성이 없거나 SDK를 만들지 못하면 FAIL(1)이 아니라 실행 안 함(3)이다", async () => {
    let text = "";
    const code = await main(["--run"], ENV, { sourceSha: () => SHA, loadSdk: async () => { throw new Error("x"); }, print: (line) => { text += line; } });
    assert.deepEqual([code, JSON.parse(text).reason], [EXIT.NOT_RUN, "dependency_load_failed"]);
    // node_modules가 없는 사본을 실제 프로세스로 돌린다.
    const root = mkdtempSync(path.join(os.tmpdir(), "backlink-proof-"));
    try {
      for (const rel of ["oauth", "deploy/scripts/backlink-proof.mjs", "src/request-guard.mjs"]) {
        cpSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), path.join(root, "server", rel), { recursive: true });
      }
      const r = spawnSync(process.execPath, [path.join(root, "server/deploy/scripts/backlink-proof.mjs"), "--run"], { env: { PATH: process.env.PATH, ...ENV }, encoding: "utf8" });
      assert.equal(r.status, EXIT.NOT_RUN, r.stderr);
      assert.equal(JSON.parse(r.stdout).reason, "dependency_load_failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("실제 명령 파일이 실행되고, 플래그 없이는 계획만 낸다", () => {
    const file = fileURLToPath(new URL("../deploy/scripts/backlink-proof.mjs", import.meta.url));
    const r = spawnSync(process.execPath, [file], { env: { PATH: process.env.PATH, ...ENV }, encoding: "utf8" });
    assert.equal(r.status, EXIT.NOT_RUN, r.stderr);
    assert.equal(JSON.parse(r.stdout).reason, "plan_only");
  });
});
