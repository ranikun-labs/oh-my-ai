// RPL-448 S6 테스트: 해제(Family 폐기)가 끝나기 전 재동의는 "처리 중"으로 거부한다(Q-447-1, 계약 §10.2.a S6 (가)·(나)).
// 기준: harness-foundation-docs f3e470c platform-v2-auth-contract.md, S6 행과 §10.2.a 연결 해제 메모.
// 가짜 DynamoDB와 가짜 열거·확인만 쓴다. AWS를 호출하지 않는다.
// 테스트는 구현 상수를 import하지 않고 계약 값을 리터럴로 적는다(해제 마커 = 해제 시각 + 10초).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { consentKey, createConsentStore, createFamilyCompletion } from "../oauth/consent-store.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const TABLE = "test-oauth-state"; // 가짜 DynamoDB 스키마에 등록된 이름(pk)
const ACC = "acct-s6";
const CLI = "claude-client-s6";
const RES = "https://mcp.example.test/mcp";
const T1 = 1_000_000;
const SKEW = 10; // 해제 마커 = 해제 시각 + 10초
const SYNCED = () => "synced";

function setup({ familyComplete, wrap } = {}) {
  const ddb = createFakeDynamo();
  const client = wrap ? wrap(ddb.client) : ddb.client;
  const store = createConsentStore({ client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED, familyComplete });
  const rec = () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
  const consent = (consentedAt, ref) => store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt, consentRef: ref });
  const disconnect = (disconnectedAt, disconnectId = "dx-s6") => store.disconnect({ accountId: ACC, clientId: CLI, disconnectId, disconnectedAt });
  return { ddb, store, rec, consent, disconnect };
}

describe("S6 · 진행 중 재동의는 처리 중으로 거부한다", () => {
  test("해제 마커가 있고 범위 안 Grant가 아직 revoked가 아니면 재동의는 거부되고 아무것도 쓰지 않는다", async () => {
    const { consent, disconnect, rec } = setup({ familyComplete: async () => false });
    await consent(T1, "a");
    await disconnect(T1 + 100);
    const before = rec();
    assert.deepEqual(await consent(T1 + 300, "b"), { written: false, reason: "disconnect_in_progress" });
    assert.deepEqual(rec(), before, "거부된 재동의는 기록을 바꾸지 않는다");
  });

  test("완료 확인이 던지면(상태 불명) 재동의는 거부된다(fail-closed)", async () => {
    const { consent, disconnect, rec } = setup({ familyComplete: async () => { throw new Error("enumerate down"); } });
    await consent(T1, "a");
    await disconnect(T1 + 100);
    const before = rec();
    assert.deepEqual(await consent(T1 + 300, "b"), { written: false, reason: "disconnect_state_unknown" });
    assert.deepEqual(rec(), before);
  });

  test("해제 마커가 있는데 완료 확인 주입이 없으면 상태를 알 수 없으므로 거부한다", async () => {
    const { consent, disconnect, rec } = setup();
    await consent(T1, "a");
    await disconnect(T1 + 100);
    const before = rec();
    assert.deepEqual(await consent(T1 + 300, "b"), { written: false, reason: "disconnect_state_unknown" });
    assert.deepEqual(rec(), before);
  });

  test("동의 기록 읽기(사전 조회)가 실패하면 쓰기 전에 거부한다(read_failed, 명령은 쓰기까지 가지 않는다)", async () => {
    let writes = 0;
    const { consent } = setup({
      familyComplete: async () => true,
      wrap: (client) => ({
        config: client.config,
        send: async (cmd) => {
          if (cmd instanceof commands.GetCommand) throw new Error("read down");
          if (cmd instanceof commands.UpdateCommand) writes += 1;
          return client.send(cmd);
        },
      }),
    });
    assert.deepEqual(await consent(T1 + 300, "b"), { written: false, reason: "read_failed" });
    assert.equal(writes, 0, "읽지 못했으면 쓰기 명령을 보내지 않는다");
  });
});

describe("S6 · 완료 뒤 재동의는 성공한다", () => {
  test("완료 확인이 참이면 해제 뒤 재동의는 기록되고 해제 마커는 남는다", async () => {
    const { consent, disconnect, rec } = setup({ familyComplete: async () => true });
    await consent(T1, "a");
    await disconnect(T1 + 100);
    assert.deepEqual(await consent(T1 + 300, "b"), { written: true, idempotent: false });
    assert.equal(rec().consentedAt, T1 + 300);
    assert.equal(rec().disconnectedAt, T1 + 100 + SKEW);
  });

  test("완료 확인에 실제 열거·확인 함수를 쓰면: 범위 안 Grant가 revoked일 때만 성공하고, 해제 뒤 Grant는 범위 밖이다", async () => {
    const revoked = new Map([["g-old", false], ["g-new", false]]);
    const enumerate = async () => ({
      complete: true,
      grants: [
        { grantId: "g-old", consentedAt: T1 },        // 해제 전 동의: 범위 안
        { grantId: "g-new", consentedAt: T1 + 200 },  // 해제 뒤 재동의로 생긴 Grant: 범위 밖(보존)
      ],
    });
    const confirmRevoked = async (grantId) => revoked.get(grantId) === true;
    const familyComplete = createFamilyCompletion({ enumerate, confirmRevoked });
    const { consent, disconnect } = setup({ familyComplete });
    await consent(T1, "a");
    await disconnect(T1 + 100);
    // (가) 범위 안 Grant가 revoked 미확정: 거부
    assert.deepEqual(await consent(T1 + 300, "b"), { written: false, reason: "disconnect_in_progress" });
    // (나) 범위 안 Grant가 revoked 확정: 허용
    revoked.set("g-old", true);
    assert.deepEqual(await consent(T1 + 300, "b"), { written: true, idempotent: false });
  });

  test("열거가 불완전하면(증명 없음, P3) 완료로 보지 않는다", async () => {
    const familyComplete = createFamilyCompletion({
      enumerate: async () => ({ complete: false, reason: "read_failed" }),
      confirmRevoked: async () => true,
    });
    const { consent, disconnect, rec } = setup({ familyComplete });
    await consent(T1, "a");
    await disconnect(T1 + 100);
    const before = rec();
    assert.deepEqual(await consent(T1 + 300, "b"), { written: false, reason: "disconnect_in_progress" });
    assert.deepEqual(rec(), before);
  });
});

describe("S6 · 경쟁: 완료 확인 뒤 새 해제 마커가 생기면 쓰지 않는다", () => {
  test("확인 직후 해제 마커가 바뀌면 재동의는 조건 실패로 거부되고 새 마커는 그대로다", async () => {
    let store;
    let injected = false;
    const familyComplete = async () => {
      // 확인이 끝난 뒤 쓰기 전에 다른 해제가 마커를 더 늦게 쓴다(동시 해제)
      if (!injected) {
        injected = true;
        await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-race", disconnectedAt: T1 + 200 });
      }
      return true;
    };
    const ddb = createFakeDynamo();
    store = createConsentStore({ client: ddb.client, commands, tableName: TABLE, now: () => T1, syncState: SYNCED, familyComplete });
    const rec = () => ddb.rawGet(TABLE, { pk: consentKey(ACC, CLI) });
    await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1, consentRef: "a" });
    await store.disconnect({ accountId: ACC, clientId: CLI, disconnectId: "dx-s6", disconnectedAt: T1 + 100 });
    const result = await store.record({ accountId: ACC, clientId: CLI, resource: RES, consentedAt: T1 + 300, consentRef: "b" });
    assert.equal(result.written, false, "확인한 마커와 다른 마커가 생기면 쓰지 않는다");
    assert.equal(rec().disconnectedAt, T1 + 200 + SKEW, "새로 쓰인 해제 마커가 남는다");
    assert.equal(rec().consentedAt, T1, "거부된 재동의는 기록을 바꾸지 않는다");
  });
});
