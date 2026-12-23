// RPL-448 외부 검수 R9 P0 시험. 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
//  - D472-R9-M01: 폐기 요청과 RT 회전이 경쟁해도 소비된 RT(재사용 탐지 증거)를 지우지 않는다.
//  - D472-R9-M02: 실제 Grant 쓰기(백링크 트랜잭션)는 시계 판독이 synced일 때만 나간다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { activeAccount, createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import { createDynamoAdapterFactory, pkFor, grantConsentScope } from "../oauth/dynamo-adapter.mjs";
import { createConsentStore, createGrantBacklink, authTxKey, consentKey } from "../oauth/consent-store.mjs";

const TOK = "r9-token-table";
const CONS = "r9-consent-table";
const ACC = "test-only-account";
const CLI = "test-only-client";
const T = 100;

describe("D472-R9-M01 · 폐기와 회전 경쟁: 소비된 RT는 폐기 중에도 지우지 않는다", () => {
  test("폐기 판정 뒤 회전이 RT를 소비하면, 폐기는 RT 기록을 남기고 grant를 폐기한다", async () => {
    const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r9"), model: "Grant", grantId: "g-r9", accountId: ACC, clientId: CLI, consentedAt: T });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-r9"), model: "RefreshToken", grantId: "g-r9", accountId: ACC, clientId: CLI });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    // 정책 검사(미소비 확인)는 통과했다. 그 뒤 회전이 RT를 소비한다(회전 쓰기가 consumed를 찍는다).
    ddb.rawPut(TOK, { ...ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-r9") }), consumed: T + 1 });
    await adapter.destroy("rt-r9");
    const rt = ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-r9") });
    assert.notEqual(rt, undefined, "소비된 RT는 재사용 탐지 증거이므로 지우지 않는다");
    assert.equal(rt.consumed, T + 1);
    const g = ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r9") });
    assert.notEqual(g.revoked, undefined, "소비된 RT의 폐기 요청은 grant를 폐기한다(회전으로 살아남지 않는다)");
  });

  test("미소비 RT는 그대로 삭제된다(기존 동작)", async () => {
    const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-r9b"), model: "RefreshToken", grantId: "g-r9b" });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await adapter.destroy("rt-r9b");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-r9b") }), undefined);
  });
});

describe("D472-R9-M02 · 실제 Grant 쓰기도 시계 판독 fail-closed를 따른다", () => {
  function setupBacklink(syncState) {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    const store = createConsentStore({ familyComplete: async () => true, client: ddb.client, commands: fakeCommands, tableName: CONS, now: () => T, syncState: () => "synced" });
    return { ddb, store, syncState };
  }

  test("예약 뒤 시계가 unknown이면 백링크 트랜잭션을 보내지 않는다(Grant도 없다)", async () => {
    const { ddb, store } = setupBacklink();
    await store.record({ accountId: ACC, clientId: CLI, resource: "https://m.example.test/mcp", consentedAt: T, consentRef: "r9" });
    const version = ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) }).consentVersion;
    ddb.rawPut(CONS, { pk: authTxKey("tx-r9-0000000000001"), issuedAt: T, expiresAt: 1_000_000_000, boundRef: "r9", boundAt: T, boundVersion: version });
    let sent = 0;
    const counting = { send: async (cmd) => { sent += 1; return ddb.client.send(cmd); } };
    let clock = "synced";
    const backlink = createGrantBacklink({ accountStatusTable: activeAccount(ddb, ACC), client: counting, commands: fakeCommands, tableName: CONS, now: () => T, syncState: () => clock });
    clock = "unknown"; // 예약 직후 시계 이상
    const expected = { consentRef: "r9", consentedAt: T, version, transactionId: "tx-r9-0000000000001" };
    await assert.rejects(grantConsentScope.run(expected, () => backlink({ accountId: ACC, clientId: CLI, grantId: "g-r9", expected, extraItems: [] })));
    assert.equal(sent, 0, "시계가 synced가 아니면 트랜잭션을 보내지 않는다");
    const rec = ddb.rawGet(CONS, { pk: consentKey(ACC, CLI) });
    assert.equal((rec.grantIds ?? new Set()).has?.("g-r9") ?? false, false, "백링크가 남지 않는다");
  });

  test("판독기가 던지면 백링크를 보내지 않는다(fail-closed)", async () => {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    let sent = 0;
    const counting = { send: async (cmd) => { sent += 1; return ddb.client.send(cmd); } };
    const backlink = createGrantBacklink({ accountStatusTable: "test-account-status", client: counting, commands: fakeCommands, tableName: CONS, now: () => T, syncState: () => { throw new Error("read failed"); } });
    const expected = { consentRef: "r9", consentedAt: T, version: "v", transactionId: "tx-r9-0000000000002" };
    await assert.rejects(backlink({ accountId: ACC, clientId: CLI, grantId: "g-r9b", expected, extraItems: [] }));
    assert.equal(sent, 0);
  });

  test("계정 상태 테이블 이름이 없으면 백링크 생성 자체를 거부한다", () => {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    for (const accountStatusTable of [undefined, ""]) {
      assert.throws(() => createGrantBacklink({ client: ddb.client, commands: fakeCommands, tableName: CONS, accountStatusTable, now: () => T, syncState: () => "synced" }), /계정 상태/);
    }
  });

  test("판독기가 없으면 백링크 생성 자체를 거부한다", () => {
    const ddb = createFakeDynamo({ schemas: { [CONS]: Object.freeze(["pk"]) } });
    assert.throws(() => createGrantBacklink({ accountStatusTable: "test-account-status", client: ddb.client, commands: fakeCommands, tableName: CONS, now: () => T }), /syncState/);
  });
});
