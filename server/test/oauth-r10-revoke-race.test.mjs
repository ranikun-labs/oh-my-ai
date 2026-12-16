// RPL-448 D472-R10-m01: /revoke 경쟁의 폐기 범위와, 폐기 뒤 추가 발급 가능성을 검사한다. 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
//  (a) /revoke 경쟁: Grant·기존 AT는 유지, 경쟁으로 생긴 미소비 RT만 폐기, 소비 기록 보존.
//  (b) /token 실제 재사용: Grant를 폐기한다(회귀 확인).
//  (c) 경합 1: GSI(grantId-index)가 후속 RT를 아직 못 보는 상태(지연 모의)에서도 후속 RT를 폐기한다.
//  (d) 경합 2: /revoke의 삭제 직전 회전이 후속 RT를 만들어도, 그 후속 RT까지 폐기한다.
//  (e) 폐기된 RT에서는 회전(추가 발급)이 되지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import { createDynamoAdapterFactory, pkFor, runInRevocationScope, runInRotationScope } from "../oauth/dynamo-adapter.mjs";

const TOK = "r10-token-table";
const ACC = "test-only-account";
const CLI = "test-only-client";
const T = 100;

// 회전이 남기는 모양을 그대로 만든다: rt-old는 rt-new로 회전되어 소비됐고(successor 포인터), rt-new는 미소비다.
function setup({ client } = {}) {
  const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
  ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r10"), model: "Grant", grantId: "g-r10", accountId: ACC, clientId: CLI, consentedAt: T });
  ddb.rawPut(TOK, { pk: pkFor("AccessToken", "at-r10"), model: "AccessToken", grantId: "g-r10", accountId: ACC, clientId: CLI });
  ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-old"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, consumed: T + 1, successor: pkFor("RefreshToken", "rt-new") });
  ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-new"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI });
  const factory = createDynamoAdapterFactory({ client: client ?? ddb.client, commands: fakeCommands, tableName: TOK, now: () => T });
  const rtAdapter = factory("RefreshToken");
  return { ddb, factory, rtAdapter };
}

// 경합 2 모의: 첫 삭제 요청 직전에, 대상 RT를 회전시켜 후속 RT를 만든다(삭제는 그 뒤에 진행된다).
function rotateDuringFirstDelete(ddb, factory, targetId, successorId) {
  let injected = false;
  return {
    send: async (cmd) => {
      if (!injected && cmd instanceof fakeCommands.DeleteCommand && cmd.input.Key.pk === pkFor("RefreshToken", targetId)) {
        injected = true;
        await runInRotationScope(async () => {
          await factory("RefreshToken").consume(targetId);
          await factory("RefreshToken").upsert(successorId, { grantId: "g-r10", accountId: ACC, clientId: CLI }, 3600);
        });
      }
      return ddb.client.send(cmd);
    },
  };
}

describe("D472-R10-m01 · /revoke 경쟁은 grant를 죽이지 않는다", () => {
  test("(a) /revoke와 회전이 경쟁하면 Grant·기존 AT는 유지, 경쟁 RT만 폐기, 소비 기록 보존", async () => {
    const { ddb, rtAdapter } = setup();
    await runInRevocationScope(() => rtAdapter.destroy("rt-old"));
    const g = ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") });
    assert.equal(g.revoked, undefined, "/revoke 경쟁은 grant를 폐기 표시하지 않는다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("AccessToken", "at-r10") }), undefined, "기존 AT는 유지된다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "경쟁으로 생긴 미소비 RT는 폐기된다");
    const old = ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-old") });
    assert.notEqual(old, undefined, "소비 기록(재사용 탐지 증거)은 남는다");
    assert.equal(old.consumed, T + 1);
  });

  test("(b) /token의 실제 재사용 탐지는 Grant를 폐기한다(회귀 확인)", async () => {
    const { ddb, rtAdapter } = setup();
    await rtAdapter.destroy("rt-old"); // 재사용 탐지 경로: revocation 범위 밖
    const g = ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") });
    assert.notEqual(g.revoked, undefined, "실제 재사용이면 grant를 폐기한다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-old") }), undefined, "소비 기록은 남는다");
  });

  test("(c) 경합 1: GSI가 후속 RT를 아직 못 봐도 후속 RT를 폐기한다(지연 모의: Query가 항목을 못 돌려준다)", async () => {
    const shared = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    shared.rawPut(TOK, { pk: pkFor("Grant", "g-r10"), model: "Grant", grantId: "g-r10", accountId: ACC, clientId: CLI, consentedAt: T });
    shared.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-old"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, consumed: T + 1, successor: pkFor("RefreshToken", "rt-new") });
    shared.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-new"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI });
    const laggedShared = { send: (cmd) => (cmd instanceof fakeCommands.QueryCommand ? Promise.resolve({ Items: [] }) : shared.client.send(cmd)) };
    const adapter = createDynamoAdapterFactory({ client: laggedShared, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-old"));
    assert.equal(shared.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "GSI가 안 보여도 후속 RT는 폐기된다");
    assert.equal(shared.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
  });

  test("(d) 경합 2: 삭제 직전 회전이 후속 RT를 만들어도 그 후속 RT까지 폐기한다", async () => {
    const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r10"), model: "Grant", grantId: "g-r10", accountId: ACC, clientId: CLI, consentedAt: T });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-old"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, consumed: T + 1, successor: pkFor("RefreshToken", "rt-new") });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-new"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI });
    const factory = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T });
    const racing = rotateDuringFirstDelete(ddb, factory, "rt-new", "rt-n2");
    const adapter = createDynamoAdapterFactory({ client: racing, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-old"));
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-n2") }), undefined, "경쟁 회전으로 생긴 후속 RT(rt-n2)도 폐기된다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "회전으로 소비된 rt-new의 기록은 남는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
  });

  test("(e) 폐기된 RT로는 회전(추가 발급)이 되지 않는다", async () => {
    const { ddb, rtAdapter, factory } = setup();
    await runInRevocationScope(() => rtAdapter.destroy("rt-old"));
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined);
    await assert.rejects(runInRotationScope(async () => {
      await factory("RefreshToken").consume("rt-new");
      await factory("RefreshToken").upsert("rt-after", { grantId: "g-r10", accountId: ACC, clientId: CLI }, 3600);
    }), "폐기된 RT의 회전은 거부된다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-after") }), undefined, "추가 발급된 RT가 없다");
    // O472-R11-M01: 삭제된 RT의 회전 요청은 추가 발급만 거부한다. Grant·AT는 유지한다(재사용 증거가 아니다).
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") })?.revoked, undefined, "Grant는 폐기되지 않는다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("AccessToken", "at-r10") }), undefined, "기존 AT는 살아 있다");
  });

  test("(f) 정리가 실패한 뒤 같은 /revoke 재요청은 후속 RT 정리를 끝까지 한다(R11-M02)", async () => {
    const { ddb, rtAdapter } = setup();
    // 첫 정리에서 후속 RT 조회가 실패한다고 모의한다(사슬 정리 도중 저장소 장애).
    let failOnce = true;
    const flaky = { send: async (cmd) => {
      if (failOnce && cmd instanceof fakeCommands.GetCommand && cmd.input.Key.pk === pkFor("RefreshToken", "rt-new")) {
        failOnce = false;
        throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" });
      }
      return ddb.client.send(cmd);
    } };
    const adapter = createDynamoAdapterFactory({ client: flaky, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(runInRevocationScope(() => adapter.destroy("rt-old")));
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "첫 시도 뒤 후속 RT는 아직 남아 있다");
    // 같은 /revoke 재요청: 소비된 RT라도 표식이 있으면 정리를 다시 한다.
    await runInRevocationScope(() => adapter.destroy("rt-old"));
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "재요청이 후속 RT를 정리한다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") })?.revoked, undefined, "정리는 Grant를 폐기하지 않는다");
  });
});
