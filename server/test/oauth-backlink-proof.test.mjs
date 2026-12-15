// 백링크 증명·열거기 테스트 (RPL-448, P3 결정 (c)). 메모리 가짜 저장소만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createBacklinkEnumerator, createBacklinkProof } from "../oauth/backlink-proof.mjs";
import { consentKey } from "../oauth/consent-store.mjs";
import { createFamilyRevoke } from "../oauth/disconnect.mjs";
import { pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";

class ScanCommand { constructor(input) { this.input = input; } }
class GetCommand { constructor(input) { this.input = input; } }
const cmds = { ScanCommand, GetCommand };
const GRANT_TABLE = "test-token-table";
const CONSENT_TABLE = "test-consent-table";
const ACC = "test-only-account";
const CLI = "test-only-client";

const grant = (grantId, accountId = ACC, clientId = CLI, issuedAt = 100) => ({ pk: pkFor("Grant", grantId), model: "Grant", grantId, accountId, clientId, issuedAt });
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

  test("grant 목록과 시각(issuedAt)을 돌려준다", async () => {
    const store = fakeStore({ grants: [grant("g1", ACC, CLI, 100), grant("g2", ACC, CLI, 500)], consents: [consent(ACC, CLI, ["g1", "g2"])] });
    const r = await enumerator(store)({ accountId: ACC, clientId: CLI });
    assert.equal(r.complete, true);
    assert.deepEqual(r.grants.sort((a, b) => a.grantId.localeCompare(b.grantId)), [{ grantId: "g1", consentedAt: 100 }, { grantId: "g2", consentedAt: 500 }]);
  });

  test("동의 기록이 없으면 grant도 없으므로 완료 증명이다", async () => {
    const r = await enumerator(fakeStore())({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: true, grants: [] });
  });

  test("시각이 없는 grant가 있으면 완료가 아니다(시각 없이는 재동의 보존을 판정할 수 없다)", async () => {
    const noTime = { pk: pkFor("Grant", "g1"), model: "Grant", grantId: "g1", accountId: ACC, clientId: CLI };
    const r = await enumerator(fakeStore({ grants: [noTime], consents: [consent(ACC, CLI, ["g1"])] }))({ accountId: ACC, clientId: CLI });
    assert.deepEqual(r, { complete: false, reason: "grant_time_unknown" });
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
