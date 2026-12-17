// RPL-448 D472-R10-m01: /revoke 경쟁의 폐기 범위와, 폐기 뒤 추가 발급 가능성을 검사한다. 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
//  (a) /revoke 경쟁: Grant·기존 AT는 유지, 경쟁으로 생긴 미소비 RT만 폐기, 소비 기록 보존.
//  (b) /token 실제 재사용: Grant를 폐기한다(회귀 확인).
//  (c) 경합 1: GSI(grantId-index)가 후속 RT를 아직 못 보는 상태(지연 모의)에서도 후속 RT를 폐기한다.
//  (d) 경합 2: /revoke의 삭제 직전 회전이 후속 RT를 만들어도, 그 후속 RT까지 폐기한다.
//  (e) 폐기된 RT에서는 회전(추가 발급)이 되지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import { ConsumeConflictError, createDynamoAdapterFactory, pkFor, runInRevocationScope, runInRotationScope, StorageUnavailableError } from "../oauth/dynamo-adapter.mjs";

const TOK = "r10-token-table";
const ACC = "test-only-account";
const CLI = "test-only-client";
const T = 100;

// 회전이 남기는 모양을 그대로 만든다: rt-old는 rt-new로 회전되어 소비됐고(successor 포인터), rt-new는 미소비다.
function setup({ client } = {}) {
  const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
  ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r10"), model: "Grant", grantId: "g-r10", accountId: ACC, clientId: CLI, consentedAt: T });
  ddb.rawPut(TOK, { pk: pkFor("AccessToken", "at-r10"), model: "AccessToken", grantId: "g-r10", accountId: ACC, clientId: CLI });
  ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-old"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, chain: pkFor("RefreshToken", "rt-old"), consumed: T + 1, successor: pkFor("RefreshToken", "rt-new") });
  ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-new"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, chain: pkFor("RefreshToken", "rt-old") });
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

// O472-R18: 폐기 표식이 있는 사슬의 경쟁 회전은 거부되어야 한다. 거부 결과를 기록하고 삭제는 계속 진행한다.
function rotationRefusedDuringFirstDelete(ddb, factory, targetId, successorId) {
  let injected = false;
  const out = { refusal: undefined };
  out.client = {
    send: async (cmd) => {
      if (!injected && cmd instanceof fakeCommands.DeleteCommand && cmd.input.Key.pk === pkFor("RefreshToken", targetId)) {
        injected = true;
        try {
          await runInRotationScope(async () => {
            await factory("RefreshToken").consume(targetId);
            await factory("RefreshToken").upsert(successorId, { grantId: "g-r10", accountId: ACC, clientId: CLI }, 3600);
          });
        } catch (err) {
          out.refusal = err;
        }
      }
      return ddb.client.send(cmd);
    },
  };
  return out;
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
    shared.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-old"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, chain: pkFor("RefreshToken", "rt-old"), consumed: T + 1, successor: pkFor("RefreshToken", "rt-new") });
    shared.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-new"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, chain: pkFor("RefreshToken", "rt-old") });
    const laggedShared = { send: (cmd) => (cmd instanceof fakeCommands.QueryCommand ? Promise.resolve({ Items: [] }) : shared.client.send(cmd)) };
    const adapter = createDynamoAdapterFactory({ client: laggedShared, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-old"));
    assert.equal(shared.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "GSI가 안 보여도 후속 RT는 폐기된다");
    assert.equal(shared.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
  });

  test("(d) 경합 2: 삭제 직전 회전이 후속 RT를 만들어도 그 후속 RT까지 폐기한다", async () => {
    const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r10"), model: "Grant", grantId: "g-r10", accountId: ACC, clientId: CLI, consentedAt: T });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-old"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, chain: pkFor("RefreshToken", "rt-old"), consumed: T + 1, successor: pkFor("RefreshToken", "rt-new") });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-new"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, chain: pkFor("RefreshToken", "rt-old") });
    const factory = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T });
    const racing = rotationRefusedDuringFirstDelete(ddb, factory, "rt-new", "rt-n2");
    const adapter = createDynamoAdapterFactory({ client: racing.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-old")); // (c) 폐기는 끝까지 완료된다
    assert.equal(racing.refusal?.name, "InvalidGrant", "(a) 폐기 중 경쟁 회전은 invalid_grant로 거부된다(사슬 표식)");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-n2") }), undefined, "(b) 거부된 회전은 후속 RT를 만들지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "(c) 폐기가 끝나 사슬의 끝 RT까지 지웠다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "(d) grant는 살아 있다");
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

// O472-R13-M02 · 폐기 상태 기계: 의도 우선 기록, 홉마다 커서, 끝에서만 완료. 가짜 DynamoDB만 쓴다.
describe("O472-R13-M02 · /revoke 정리는 의도 뒤 실패에서 이어지고, 완료 전에는 끝났다고 보지 않는다", () => {
  test("R13-A 실제 경합(표식 미리 넣지 않음): 삭제 직전 회전이 후속 RT를 만들면 후속 RT를 지우고 완료 표식을 남기지 않는다", async () => {
    const { ddb, factory } = setup();
    const racing = rotationRefusedDuringFirstDelete(ddb, factory, "rt-new", "rt-newer");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "전제: 경쟁 전 rt-new는 살아 있다");
    const adapter = createDynamoAdapterFactory({ client: racing.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-new")); // 폐기는 끝까지 완료된다
    assert.equal(racing.refusal?.name, "InvalidGrant", "(a) 폐기 중 경쟁 회전은 invalid_grant로 거부된다(사슬 표식)");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-newer") }), undefined, "(b) 거부된 회전은 후속 RT를 만들지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "(c) 폐기가 끝나 rt-new를 지웠다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "(d) grant는 살아 있다");
  });

  test("R13-B 의도 쓰기 실패는 부작용이 없다: 미소비 RT는 지워지지 않고 오류로 닫힌다", async () => {
    const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-x"), model: "RefreshToken", grantId: "g-x", accountId: ACC, clientId: CLI });
    // O472-R19: 의도는 확정 트랜잭션 안에 있으므로 실패 주입 지점을 그 트랜잭션으로 옮긴다(불변식은 그대로).
    const failingIntent = {
      send: (cmd) => {
        if (cmd instanceof fakeCommands.TransactWriteCommand && cmd.input.TransactItems.some((i) => i.Update?.Key?.pk === pkFor("RefreshToken", "rt-x") && i.Update?.ExpressionAttributeNames?.["#rr"] === "revokeRequested")) return Promise.reject(new Error("intent write failed"));
        return ddb.client.send(cmd);
      },
    };
    const adapter = createDynamoAdapterFactory({ client: failingIntent, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(() => runInRevocationScope(() => adapter.destroy("rt-x")), (e) => e instanceof StorageUnavailableError);
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-x") }), undefined, "의도 전 실패면 RT를 지우지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-x") }).revokeRequested, undefined, "확정이 실패하면 폐기 의도도 남지 않는다");
  });

  test("R13-C 64홉을 넘는 사슬: 첫 시도는 재시도 가능한 오류로 멈추고, 같은 요청 재시도는 멈춘 곳에서 끝까지 간다", async () => {
    const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r10"), model: "Grant", grantId: "g-r10", accountId: ACC, clientId: CLI, consentedAt: T });
    const N = 70; // 소비된 RT 69개와 끝 미소비 RT 1개
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-old"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, consumed: T + 1, successor: pkFor("RefreshToken", "c1") });
    for (let i = 1; i < N; i += 1) {
      ddb.rawPut(TOK, { pk: pkFor("RefreshToken", `c${i}`), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, consumed: T + 1, successor: pkFor("RefreshToken", `c${i + 1}`) });
    }
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", `c${N}`), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(() => runInRevocationScope(() => adapter.destroy("rt-old")), "첫 시도는 상한에서 멈춘다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", `c${N}`) }), undefined, "첫 시도에서는 끝 RT가 아직 남는다");
    await runInRevocationScope(() => adapter.destroy("rt-old")); // 같은 /revoke 재요청
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", `c${N}`) }), undefined, "재시도는 멈춘 커서부터 끝 RT를 지운다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-old") }).revokeRequested, undefined, "끝난 뒤 의도 표식을 지운다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-old") }), undefined, "소비 기록은 남긴다");
  });
});

// O472-R16 · 체인 범위 폐기(adapter). 같은 grant 안의 다른 사슬은 건드리지 않고, 후속이 없는 소비 RT는 가족 전체를 쓸지 않고 닫힌다.
describe("O472-R16 · 체인 범위 폐기 (adapter)", () => {
  test("R16-A 같은 grant의 다른 사슬은 폐기되지 않는다(Family 1:N 사슬)", async () => {
    const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r16"), model: "Grant", grantId: "g-r16", accountId: ACC, clientId: CLI, consentedAt: T });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "a0"), model: "RefreshToken", grantId: "g-r16", accountId: ACC, clientId: CLI, consumed: T + 1, successor: pkFor("RefreshToken", "a1") });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "a1"), model: "RefreshToken", grantId: "g-r16", accountId: ACC, clientId: CLI });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "c0"), model: "RefreshToken", grantId: "g-r16", accountId: ACC, clientId: CLI });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("a0"));
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "a1") }), undefined, "A 사슬의 후속은 지운다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "c0") }), undefined, "같은 grant의 다른 사슬 RT는 남는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r16") }).revoked, undefined, "Grant는 폐기하지 않는다");
  });

  test("R16-B 후속 없는 소비 RT(legacy)의 /revoke는 가족 전체를 쓸지 않고 오류로 닫힌다(거짓 성공 금지)", async () => {
    const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
    ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r16b"), model: "Grant", grantId: "g-r16b", accountId: ACC, clientId: CLI, consentedAt: T });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "old"), model: "RefreshToken", grantId: "g-r16b", accountId: ACC, clientId: CLI, consumed: T + 1 });
    ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "live"), model: "RefreshToken", grantId: "g-r16b", accountId: ACC, clientId: CLI });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(() => runInRevocationScope(() => adapter.destroy("old")), "후속을 알 수 없으면 성공으로 닫지 않는다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "live") }), undefined, "같은 grant의 다른 RT는 지우지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "old") }).revokeRequested !== undefined, true, "의도는 남아 재시도 대상이다");
  });
});

// O472-R19 · 확정 트랜잭션(폐기 의도 + 사슬 표식)의 원자성과 확정 전·후 경쟁을 분리해 검증한다.
const isMarkerWrite = (cmd) => (cmd instanceof fakeCommands.TransactWriteCommand && cmd.input.TransactItems.some((i) => i.Put?.Item?.model === "RevokedChain"))
  || (cmd instanceof fakeCommands.PutCommand && cmd.input.Item?.model === "RevokedChain");

async function rotationAttemptR19(ddb, consumeId, successorId) {
  const factory = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T });
  try {
    await runInRotationScope(async () => {
      await factory("RefreshToken").consume(consumeId);
      await factory("RefreshToken").upsert(successorId, { grantId: "g-r10", accountId: ACC, clientId: CLI }, 3600);
    });
    return "rotated";
  } catch (err) {
    return err.name;
  }
}

function r19Setup(chainRows) {
  const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
  ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r10"), model: "Grant", grantId: "g-r10", accountId: ACC, clientId: CLI, consentedAt: T });
  for (const row of chainRows) ddb.rawPut(TOK, { model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, ...row });
  return ddb;
}
const rtPk = (id) => pkFor("RefreshToken", id);

describe("O472-R19 · 확정 트랜잭션과 확정 전·후 경쟁 (adapter)", () => {
  test("R19-V1 확정 트랜잭션에 실패를 주입하면 부분 상태는 0건이고 응답은 재시도 가능 오류이며, 재시도는 완료한다", async () => {
    const ddb = r19Setup([{ pk: rtPk("rt-new"), chain: rtPk("rt-new") }]);
    let failing = true;
    const client = { send: async (cmd) => {
      if (failing && isMarkerWrite(cmd)) throw Object.assign(new Error("injected confirmation failure"), { name: "InternalServerError" });
      return ddb.client.send(cmd);
    } };
    const adapter = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    let err;
    try { await runInRevocationScope(() => adapter.destroy("rt-new")); } catch (e) { err = e; }
    assert.ok(err, "확정이 실패하면 폐기 요청은 성공으로 답하지 않는다");
    assert.equal(err instanceof StorageUnavailableError, true, "재시도 가능한 오류로 닫는다");
    const row = ddb.rawGet(TOK, { pk: rtPk("rt-new") });
    assert.notEqual(row, undefined, "RT 행은 그대로 있다");
    assert.equal(row.revokeRequested, undefined, "폐기 의도도 남지 않는다(부분 상태 0건)");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RevokedChain", rtPk("rt-new")) }), undefined, "사슬 표식도 남지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
    failing = false;
    await runInRevocationScope(() => adapter.destroy("rt-new"));
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-new") }), undefined, "같은 요청 재시도는 완료한다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "재시도 뒤에도 grant는 살아 있다");
  });

  test("R19-V2a 확정 뒤 끝 RT 삭제 실패: 재시도 전에도 끝 RT 회전은 거부된다", async () => {
    const ddb = r19Setup([
      { pk: rtPk("rt-old"), chain: rtPk("rt-old"), consumed: T + 1, successor: rtPk("rt-new") },
      { pk: rtPk("rt-new"), chain: rtPk("rt-old") },
    ]);
    let failing = true;
    const client = { send: async (cmd) => {
      if (failing && cmd instanceof fakeCommands.DeleteCommand && cmd.input.Key.pk === rtPk("rt-new")) throw Object.assign(new Error("injected delete failure"), { name: "InternalServerError" });
      return ddb.client.send(cmd);
    } };
    const adapter = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(() => runInRevocationScope(() => adapter.destroy("rt-old")), "삭제 실패는 오류로 닫는다");
    assert.equal(await rotationAttemptR19(ddb, "rt-new", "rt-n3"), "InvalidGrant", "확정 뒤 정리가 멈춰도 끝 RT 회전은 거부된다");
    assert.notEqual(ddb.rawGet(TOK, { pk: rtPk("rt-new") }), undefined, "정리가 멈췄으므로 끝 RT는 아직 있다(회전 거부로만 막힌다)");
  });

  test("R19-V2b 확정 뒤 커서 전진 실패: 재시도 전에도 중간 이후 RT 회전은 거부된다", async () => {
    const ddb = r19Setup([
      { pk: rtPk("rt-old"), chain: rtPk("rt-old"), consumed: T + 1, successor: rtPk("rt-mid") },
      { pk: rtPk("rt-mid"), chain: rtPk("rt-old"), consumed: T + 1, successor: rtPk("rt-new") },
      { pk: rtPk("rt-new"), chain: rtPk("rt-old") },
    ]);
    let failing = true;
    const client = { send: async (cmd) => {
      if (failing && cmd instanceof fakeCommands.UpdateCommand && Object.values(cmd.input.ExpressionAttributeNames ?? {}).includes("revokeCursor")) throw Object.assign(new Error("injected cursor failure"), { name: "InternalServerError" });
      return ddb.client.send(cmd);
    } };
    const adapter = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(() => runInRevocationScope(() => adapter.destroy("rt-old")), "커서 실패는 오류로 닫는다");
    assert.equal(await rotationAttemptR19(ddb, "rt-new", "rt-n3"), "InvalidGrant", "커서가 멈춰도 사슬 끝 RT 회전은 거부된다");
    failing = false;
    await runInRevocationScope(() => adapter.destroy("rt-old"));
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-new") }), undefined, "재시도는 끝 RT까지 지운다");
  });

  test("R19-V3a (d-pre) 확정 전 경쟁: 표식이 생기기 전 경쟁 회전이 만든 후속 RT도 폐기 정리가 지운다", async () => {
    const ddb = r19Setup([
      { pk: rtPk("rt-old"), chain: rtPk("rt-old"), consumed: T + 1, successor: rtPk("rt-new") },
      { pk: rtPk("rt-new"), chain: rtPk("rt-old") },
    ]);
    let raced = false;
    const client = { send: async (cmd) => {
      if (!raced && isMarkerWrite(cmd)) {
        raced = true;
        assert.equal(await rotationAttemptR19(ddb, "rt-new", "rt-n2"), "rotated", "전제: 확정 전 경쟁 회전은 성공한다(표식 없음)");
      }
      return ddb.client.send(cmd);
    } };
    const adapter = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-old"));
    assert.equal(raced, true, "경쟁 회전이 확정 직전에 실제로 일어났다");
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-n2") }), undefined, "확정 전 경쟁으로 생긴 후속 RT(rt-n2)도 폐기된다");
    assert.notEqual(ddb.rawGet(TOK, { pk: rtPk("rt-new") }), undefined, "회전으로 소비된 rt-new 기록은 남는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
  });

  test("R19-V3b R13-A-pre 확정 전 경쟁: 현재 RT의 삭제 직전이 아니라 확정 직전에 회전이 끼어도 후속 RT를 지운다", async () => {
    const ddb = r19Setup([{ pk: rtPk("rt-new"), chain: rtPk("rt-new") }]);
    let raced = false;
    const client = { send: async (cmd) => {
      if (!raced && isMarkerWrite(cmd)) {
        raced = true;
        assert.equal(await rotationAttemptR19(ddb, "rt-new", "rt-newer"), "rotated", "전제: 확정 전 경쟁 회전은 성공한다");
      }
      return ddb.client.send(cmd);
    } };
    const adapter = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-new"));
    assert.equal(raced, true, "경쟁 회전이 확정 직전에 실제로 일어났다");
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-newer") }), undefined, "확정 전 경쟁으로 생긴 후속 RT(rt-newer)를 지운다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
  });
});

// O472-R20 · 확정과 회전 충돌은 회전만 거부하고 grant를 남긴다. 확정 뒤 삭제의 일반 오류는 재시도 가능한 오류로 닫는다.
describe("O472-R20 · 확정과 회전 충돌 → invalid_grant, grant 보존 / 확정 뒤 일반 오류 → 재시도 가능 (adapter)", () => {
  test("R20-M01 확정(폐기 의도)과 회전이 같은 미소비 RT에서 충돌하면 회전만 invalid_grant로 거부하고 grant는 남긴다(재사용 탐지 아님)", async () => {
    const ddb = r19Setup([{ pk: rtPk("rt-x"), chain: rtPk("rt-x"), revokeRequested: T }]);
    // 확정된 폐기 의도와 회전의 쓰기가 rt-x 레코드에서 충돌하는 사유를 주입한다(아무것도 쓰지 않음).
    ddb.client.txReasonsNext = (items) => items.map((i) => (i.Update?.Key?.pk === rtPk("rt-x") ? "TransactionConflict" : "None"));
    const factory = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T });
    let err;
    try {
      await runInRotationScope(async () => {
        await factory("RefreshToken").consume("rt-x");
        await factory("RefreshToken").upsert("rt-y", { grantId: "g-r10", accountId: ACC, clientId: CLI }, 3600);
      });
    } catch (e) { err = e; }
    assert.equal(err?.name, "InvalidGrant", "확정과 충돌한 회전은 invalid_grant로 거부한다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant를 폐기하지 않는다(재사용 탐지 아님)");
    assert.notEqual(ddb.rawGet(TOK, { pk: rtPk("rt-x") }), undefined, "폐기 진행 중 RT 기록은 그대로다");
  });

  test("R20-N1 확정 뒤 미소비 RT 삭제가 일반 오류로 실패하면 재시도 가능한 오류(StorageUnavailableError)로 닫는다", async () => {
    const ddb = r19Setup([{ pk: rtPk("rt-x"), chain: rtPk("rt-x") }]);
    const client = { send: async (cmd) => {
      if (cmd instanceof fakeCommands.DeleteCommand && cmd.input.Key.pk === rtPk("rt-x")) throw Object.assign(new Error("injected delete failure"), { name: "InternalServerError" });
      return ddb.client.send(cmd);
    } };
    const adapter = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(() => runInRevocationScope(() => adapter.destroy("rt-x")), (e) => e instanceof StorageUnavailableError);
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
  });
});

// O472-R20-F2 · 정리 미완료 사슬에 다른 RT로 /revoke가 오면 정리를 잇고, 끝나기 전에는 성공을 내지 않는다.
describe("O472-R20-F2 · 정리 미완료 사슬에 다른 RT로 /revoke (adapter)", () => {
  test("R20-F2a RT1→RT2(활성)에서 RT1 폐기가 RT2 삭제에 실패한 뒤, RT2로 /revoke하면 사슬의 활성 RT가 남지 않고 성공으로 닫힌다", async () => {
    const ddb = r19Setup([
      { pk: rtPk("rt-1"), chain: rtPk("rt-1"), consumed: T + 1, successor: rtPk("rt-2") },
      { pk: rtPk("rt-2"), chain: rtPk("rt-1") },
    ]);
    let failing = true;
    const client = { send: async (cmd) => {
      if (failing && cmd instanceof fakeCommands.DeleteCommand && cmd.input.Key.pk === rtPk("rt-2")) throw Object.assign(new Error("injected"), { name: "InternalServerError" });
      return ddb.client.send(cmd);
    } };
    const first = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(() => runInRevocationScope(() => first.destroy("rt-1")), "첫 폐기는 정리 실패로 성공을 내지 않는다");
    failing = false;
    const second = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => second.destroy("rt-2")); // 다른 기기의 /revoke(RT2)
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-2") }), undefined, "사슬의 활성 RT(RT2)가 남지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
    // 잔여 상태 기록: 정리 커서는 제시된 RT(rt-1)의 행에 저장된다. 이 경로(첫 홉 삭제 실패)에서는 커서가 쓰이지 않는다.
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-1") }).revokeCursor, undefined, "첫 홉 실패에는 커서가 없다");
  });

  test("R20-F2b RT1→RT2→RT3(활성)에서 커서가 RT3로 저장된 뒤 삭제가 실패하면, RT2로 /revoke가 사슬 끝까지 잇고, 커서는 제시된 RT1 행에 남는다", async () => {
    const ddb = r19Setup([
      { pk: rtPk("rt-1"), chain: rtPk("rt-1"), consumed: T + 1, successor: rtPk("rt-2") },
      { pk: rtPk("rt-2"), chain: rtPk("rt-1"), consumed: T + 1, successor: rtPk("rt-3") },
      { pk: rtPk("rt-3"), chain: rtPk("rt-1") },
    ]);
    let failing = true;
    const client = { send: async (cmd) => {
      if (failing && cmd instanceof fakeCommands.DeleteCommand && cmd.input.Key.pk === rtPk("rt-3")) throw Object.assign(new Error("injected"), { name: "InternalServerError" });
      return ddb.client.send(cmd);
    } };
    const first = createDynamoAdapterFactory({ client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await assert.rejects(() => runInRevocationScope(() => first.destroy("rt-1")), "첫 폐기는 정리 실패로 성공을 내지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-1") }).revokeCursor, rtPk("rt-3"), "커서(다음 홉 RT3)는 제시된 RT1 행에 저장된다");
    failing = false;
    const second = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => second.destroy("rt-2"));
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-3") }), undefined, "RT2 요청이 사슬 끝 RT3까지 지운다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
  });
});

// O472-R20-A · 레코드가 없는 RT의 /revoke는 200(멱등)이지만, 같은 사슬에 표식이 있으면 후속 갱신을 막고, 다른 Family는 건드리지 않는다.
describe("O472-R20-A · 레코드 없는 RT 폐기 멱등 응답의 안전 조건 (adapter)", () => {
  test("R20-A1 제시 RT 레코드가 없어도 같은 사슬 표식이 있으면 활성 후속 RT 회전은 거부되고, 응답은 멱등 성공이다", async () => {
    const ddb = r19Setup([
      { pk: rtPk("rt-tail"), chain: rtPk("rt-1") },
      { pk: pkFor("RevokedChain", rtPk("rt-1")), model: "RevokedChain", chain: rtPk("rt-1") },
    ]);
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-1")); // 제시 RT(rt-1)는 레코드가 없다 → 멱등 성공
    assert.notEqual(ddb.rawGet(TOK, { pk: rtPk("rt-tail") }), undefined, "레코드 없는 RT 폐기는 같은 사슬의 다른 RT를 지우지 않는다(표식 검사는 회전에서 한다)");
    assert.equal(await rotationAttemptR19(ddb, "rt-tail", "rt-n9"), "InvalidGrant", "사슬 표식이 있으면 활성 후속 RT의 회전은 거부된다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "grant는 살아 있다");
  });

  test("R20-A2 레코드 없는 RT 폐기는 표식을 새로 쓰지 않으며 다른 Family의 RT·grant·표식을 바꾸지 않는다", async () => {
    const ddb = r19Setup([
      { pk: rtPk("rt-other"), chain: rtPk("rt-other") },
    ]);
    const before = JSON.stringify(ddb.dump());
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
    await runInRevocationScope(() => adapter.destroy("rt-absent"));
    assert.equal(JSON.stringify(ddb.dump()), before, "없는 RT 폐기는 아무 행도 바꾸지 않는다");
    assert.equal(await rotationAttemptR19(ddb, "rt-other", "rt-o2"), "rotated", "다른 사슬의 RT는 그대로 회전된다");
  });
});

// O472-M01 · 회전 충돌의 상대를 판별할 수 없으면(표식·소비 흔적 없음) Grant를 폐기하지 않고 503으로 닫는다.
// Owner 결정(2026-12-17): 짧게 재조회한 뒤 판별 불가면 StorageUnavailableError. 재조회 중 확정이 보이면 그 규칙을 따른다.
describe("O472-M01 · 판별 불가 회전 충돌은 Grant를 폐기하지 않는다 (adapter)", () => {
  const conflictOn = (id) => (items) => items.map((i) => (i.Update?.Key?.pk === rtPk(id) ? "TransactionConflict" : "None"));

  async function rotateOnceM01(ddb, consumeId, successorId) {
    const factory = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T });
    try {
      await runInRotationScope(async () => {
        await factory("RefreshToken").consume(consumeId);
        await factory("RefreshToken").upsert(successorId, { grantId: "g-r10", accountId: ACC, clientId: CLI }, 3600);
      });
      return undefined;
    } catch (err) {
      return err;
    }
  }

  test("O472-M01-a 표식·소비 흔적 없이 충돌이 판별 불가면 503으로 닫고 Grant를 폐기하지 않으며 새 RT를 발급하지 않는다", async () => {
    const ddb = r19Setup([{ pk: rtPk("rt-x"), chain: rtPk("rt-x") }]);
    ddb.client.txReasonsNext = conflictOn("rt-x");
    const err = await rotateOnceM01(ddb, "rt-x", "rt-y");
    assert.equal(err instanceof StorageUnavailableError, true, "판별 불가면 재시도 가능한 503으로 닫는다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "Grant를 폐기하지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-y") }), undefined, "새 RT를 발급하지 않는다");
    assert.equal(ddb.rawGet(TOK, { pk: rtPk("rt-x") }).consumed, undefined, "소비 기록도 남지 않는다");
  });

  test("O472-M01-b 재조회 중 상대의 소비가 보이면 재사용 경로로 Grant를 폐기한다", async () => {
    const ddb = r19Setup([{ pk: rtPk("rt-x"), chain: rtPk("rt-x") }]);
    const base = conflictOn("rt-x");
    ddb.client.txReasonsNext = (items) => {
      ddb.rawPut(TOK, { ...ddb.rawGet(TOK, { pk: rtPk("rt-x") }), consumed: T + 1 }); // 상대가 먼저 소비를 확정했다
      return base(items);
    };
    const err = await rotateOnceM01(ddb, "rt-x", "rt-y");
    assert.equal(err instanceof ConsumeConflictError, true, "소비된 행이 보이면 기존 재사용 경로");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "재사용이므로 Grant를 폐기한다");
  });

  test("O472-M01-c 재조회 중 폐기 의도나 사슬 표식이 보이면 invalid_grant만 반환하고 Grant는 유지한다", async () => {
    const ddb = r19Setup([{ pk: rtPk("rt-x"), chain: rtPk("rt-x") }]);
    const base = conflictOn("rt-x");
    ddb.client.txReasonsNext = (items) => {
      ddb.rawPut(TOK, { ...ddb.rawGet(TOK, { pk: rtPk("rt-x") }), revokeRequested: T }); // 상대 폐기 확정이 보인다
      return base(items);
    };
    const err = await rotateOnceM01(ddb, "rt-x", "rt-y");
    assert.equal(err?.name, "InvalidGrant", "폐기 진행 중이면 invalid_grant");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "Grant는 유지한다");
  });

  test("O472-M01-d ConditionalCheckFailed이고 행이 소비됐으면 기존대로 Grant를 폐기한다(확정된 패배 경로 변경 없음)", async () => {
    const ddb = r19Setup([{ pk: rtPk("rt-x"), chain: rtPk("rt-x"), consumed: T + 1, successor: rtPk("rt-z") }]);
    const err = await rotateOnceM01(ddb, "rt-x", "rt-y");
    assert.equal(err instanceof ConsumeConflictError, true, "소비된 RT의 회전은 재사용이다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked, undefined, "Grant를 폐기한다");
  });
});

// O472-M01 MINOR-1 (검수 #492): 재조회 루프가 1회로 줄면 잡히도록, 첫 재조회에는 표식이 없고 두 번째 재조회부터 보이는 경우를 고정한다.
describe("O472-M01-e · 재조회 횟수 회귀 고정 (adapter)", () => {
  test("O472-M01-e 첫 재조회에는 소비·의도가 없고 두 번째 재조회부터 보이면, 소비는 Grant 폐기(400), 의도는 invalid_grant(Grant 유지)로 닫는다", async () => {
    const conflict = (items) => items.map((i) => (i.Update?.Key?.pk === rtPk("rt-x") ? "TransactionConflict" : "None"));
    for (const [seen, expectErr] of [["consumed", "ConsumeConflictError"], ["intent", "InvalidGrant"]]) {
      const ddb = r19Setup([{ pk: rtPk("rt-x"), chain: rtPk("rt-x") }]);
      ddb.client.txReasonsNext = conflict;
      let afterTx = false;
      let judgeReads = 0;
      ddb.client.hook = async (name, input) => {
        if (name === "TransactWriteCommand") afterTx = true;
        if (name === "GetCommand" && afterTx && input.Key?.pk === rtPk("rt-x")) {
          judgeReads += 1;
          if (judgeReads === 2) {
            const row = ddb.rawGet(TOK, { pk: rtPk("rt-x") });
            ddb.rawPut(TOK, seen === "consumed" ? { ...row, consumed: T + 1 } : { ...row, revokeRequested: T });
          }
        }
      };
      const factory = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T });
      let err;
      try {
        await runInRotationScope(async () => {
          await factory("RefreshToken").consume("rt-x");
          await factory("RefreshToken").upsert("rt-y", { grantId: "g-r10", accountId: ACC, clientId: CLI }, 3600);
        });
      } catch (e) {
        err = e;
      }
      ddb.client.hook = null;
      assert.equal(judgeReads >= 2, true, `${seen}: 두 번째 재조회까지 가야 한다`);
      assert.equal(err?.name, expectErr, `${seen}: 두 번째 재조회에서 판별되어야 한다`);
      const grantRevoked = ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") }).revoked !== undefined;
      assert.equal(grantRevoked, seen === "consumed", `${seen}: Grant 폐기 여부`);
    }
  });
});
