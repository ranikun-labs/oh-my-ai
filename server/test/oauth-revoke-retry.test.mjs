// RPL-448 Lane C: 폐기 실패 복구(RevokeRetry 표식 생성과 drainRevokeRetries).
// 가짜 DynamoDB만 쓴다. AWS 호출, 상시 실행기, 메시징은 없다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as adapterMod from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const TABLE = "revoke-retry-test-table";
const GID = "grant-rr-1";
let clock = 1000;
const now = () => clock;
const markerPk = (gid) => `RevokeRetry#${gid}`;
const DAY_SECONDS = adapterMod.REVOKE_RETRY_TTL_SECONDS;

function seed(ddb, gid = GID, tokens = 2) {
  ddb.rawPut(TABLE, { pk: `Grant#${gid}`, model: "Grant", grantId: gid, payload: { grantId: gid }, issuedAt: 1 });
  for (let i = 0; i < tokens; i += 1) {
    ddb.rawPut(TABLE, { pk: `AccessToken#${gid}-t${i}`, model: "AccessToken", grantId: gid, payload: { grantId: gid }, issuedAt: 1 });
  }
}

const grantAdapter = (ddb) => adapterMod.createDynamoAdapterFactory({
  client: ddb.client, commands, tableName: TABLE, now, retry: { sleep: async () => {}, random: () => 0 },
})("Grant");

// 지정한 명령(과 키 접두사)에 오류 이름으로 실패를 주입한다.
function failOn(ddb, { command, pkPrefix = "", errorName }) {
  ddb.client.hook = (name, input) => {
    if (name === command && String(input?.Key?.pk ?? "").startsWith(pkPrefix)) {
      throw Object.assign(new Error(`injected ${errorName}`), { name: errorName });
    }
  };
}

const drain = (ddb, grantIds, extra = {}) => adapterMod.drainRevokeRetries({
  client: ddb.client, commands, tableName: TABLE, grantIds, now, retry: { sleep: async () => {}, random: () => 0 }, ...extra,
});

describe("RR-1: 폐기 쓰기가 실패하면 표식을 남기고 성공으로 처리하지 않는다", () => {
  test("폐기 쓰기가 스로틀로 실패하면 표식이 남고 오류로 닫힌다, grant는 폐기되지 않는다 (수정 전 FAIL: 표식 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID), (err) => err instanceof adapterMod.StorageUnavailableError);
    ddb.client.hook = null;
    const marker = ddb.rawGet(TABLE, { pk: markerPk(GID) });
    assert.ok(marker, "폐기 실패 뒤 재시도 표식이 있어야 한다");
    assert.equal(marker.retryGrantId, GID);
    assert.equal(marker.attempts, 0);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, undefined, "폐기 실패를 폐기 성공으로 보면 안 된다");
  });

  test("폐기 쓰기가 비스로틀 오류로 실패해도 표식을 남기고 같은 오류를 던진다 (수정 전 FAIL: 표식 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "InternalServerError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID), (err) => err.name === "InternalServerError");
    ddb.client.hook = null;
    assert.ok(ddb.rawGet(TABLE, { pk: markerPk(GID) }), "재시도 표식이 있어야 한다");
  });

  test("정리 실패 표식은 grantId 속성 없이 retryGrantId로 기록한다 (수정 전 FAIL: grantId 속성이 있어 정리 질의에 섞인다)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const r = await grantAdapter(ddb).revokeGrantRecord(GID);
    ddb.client.hook = null;
    assert.equal(r.cleaned, false);
    const marker = ddb.rawGet(TABLE, { pk: markerPk(GID) });
    assert.equal(marker?.retryGrantId, GID);
    assert.equal(marker?.grantId, undefined, "grantId 속성이 있으면 정리 질의가 표식을 지울 수 있다");
  });

  test("표식 쓰기까지 실패하면 원래 폐기 실패 오류를 그대로 던진다 (대조, 성공 처리 금지)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    const origSend = ddb.client.send;
    ddb.client.send = async (command) => {
      if (command.constructor.name === "PutCommand" && String(command.input.Item?.pk).startsWith("RevokeRetry#")) {
        throw Object.assign(new Error("injected put"), { name: "InternalServerError" });
      }
      return origSend.call(ddb.client, command);
    };
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID), (err) => err instanceof adapterMod.StorageUnavailableError);
    ddb.client.send = origSend;
    ddb.client.hook = null;
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) }), undefined);
  });
});

describe("RR-2: drainRevokeRetries 실행 함수", () => {
  test("표식 drain은 grant를 폐기 확정하고 토큰을 정리한 뒤 표식을 지운다 (수정 전 FAIL: 함수 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    ddb.client.hook = null;
    const summary = await drain(ddb, [GID]);
    assert.deepEqual(summary, { examined: 1, done: 1, absent: 0, deferred: 0, failed: 0, stuck: 0, alarmFailed: 0, throttled: 0, raced: 0, invalidScope: 0 });
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, true);
    assert.equal(ddb.rawGet(TABLE, { pk: `AccessToken#${GID}-t0` }), undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: `AccessToken#${GID}-t1` }), undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) }), undefined, "정리가 끝나면 표식을 지운다");
  });

  test("이미 끝난 grant를 다시 drain해도 아무 일도 하지 않는다 (멱등, 표식 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    ddb.client.hook = null;
    await drain(ddb, [GID]);
    const again = await drain(ddb, [GID]);
    assert.deepEqual(again, { examined: 1, done: 0, absent: 1, deferred: 0, failed: 0, stuck: 0, alarmFailed: 0, throttled: 0, raced: 0, invalidScope: 0 });
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, true);
  });

  test("토큰 정리 한 건이 실패하면 표식을 남기고 시도 횟수와 다음 시각을 기록한다, 폐기는 이미 확정됐다 (부분 실패)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const s1 = await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(s1.failed, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, true, "폐기 쓰기는 이미 확정됐다");
    const m = ddb.rawGet(TABLE, { pk: markerPk(GID) });
    assert.ok(m, "실패한 정리는 표식으로 남아야 한다");
    assert.equal(m.attempts, 1);
    assert.equal(m.nextAt, 1000 + 60, "첫 재시도 지연은 기본 60초");
    assert.equal(m.lastError, "InternalServerError");
  });

  test("다음 시각 전에는 건너뛰고, 시각이 지나면 정리를 끝낸다 (지연 후 완료)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    await drain(ddb, [GID]);
    ddb.client.hook = null;
    clock = 1000 + 59;
    assert.deepEqual(await drain(ddb, [GID]), { examined: 1, done: 0, absent: 0, deferred: 1, failed: 0, stuck: 0, alarmFailed: 0, throttled: 0, raced: 0, invalidScope: 0 });
    clock = 1000 + 60;
    assert.equal((await drain(ddb, [GID])).done, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) }), undefined);
  });

  test("스로틀이면 표식을 지우지 않고 남긴다 (스로틀 시 표식 유지)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "ThrottlingError" });
    const s = await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(s.failed, 1);
    const m = ddb.rawGet(TABLE, { pk: markerPk(GID) });
    assert.ok(m, "스로틀로 실패해도 표식은 남아야 한다");
    assert.equal(m.lastError, "ThrottlingError");
  });

  test("동시에 두 번 drain해도 중복 없이 끝나고 표식이 남지 않는다 (동시 drain 멱등)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    ddb.client.hook = null;
    const [a, b] = await Promise.all([drain(ddb, [GID]), drain(ddb, [GID])]);
    assert.ok(a.done + b.done >= 1, "적어도 한 번은 정리가 끝나야 한다");
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, true);
    assert.equal(ddb.rawGet(TABLE, { pk: `AccessToken#${GID}-t0` }), undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) }), undefined);
  });

  test("지연은 base × 2^시도횟수로 늘고 cap(3600초)에서 멈춘다", async () => {
    clock = 5000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 1, nextAt: 0, createdAt: 1, ttl: 99999999 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    await drain(ddb, [GID]);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) }).nextAt, 5000 + 120, "시도 1회 뒤 지연은 120초");
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 20, nextAt: 0, createdAt: 1, ttl: 99999999 });
    await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) }).nextAt, 5000 + 3600, "상한은 3600초다");
  });

  test("한 번에 처리하는 수는 limit로 제한한다", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    const ids = ["g-a", "g-b", "g-c"];
    for (const id of ids) {
      seed(ddb, id, 0);
      ddb.rawPut(TABLE, { pk: markerPk(id), retryGrantId: id, attempts: 0, nextAt: 0, createdAt: 1, ttl: 99999999 });
    }
    const s = await drain(ddb, ids, { limit: 1 });
    assert.equal(s.examined, 1);
    assert.equal(s.done, 1);
    assert.ok(ddb.rawGet(TABLE, { pk: markerPk("g-b") }), "limit 밖의 표식은 건드리지 않는다");
  });

  test("drain은 Scan을 쓰지 않고, 질의는 grantId-index만 쓴다 (권한 §17.3)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    ddb.client.hook = null;
    const seen = [];
    ddb.client.hook = (name, input) => {
      seen.push(name);
      if (name === "QueryCommand") assert.equal(input.IndexName, "grantId-index");
    };
    await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(seen.includes("ScanCommand"), false);
    assert.ok(seen.includes("QueryCommand"));
  });

  test("입력이 잘못되면 던진다 (grantIds 배열, limit 정수)", async () => {
    const ddb = createFakeDynamo();
    await assert.rejects(() => drain(ddb, "grant-x"), /grantIds/);
    await assert.rejects(() => drain(ddb, [GID], { limit: -1 }), /limit/);
  });
});

describe("RR-3: 표식 보존(TTL 규칙)과 정체 경보(RPL-448 Lane C 보강)", () => {

  test("폐기가 확정되지 않은 표식에는 ttl 속성이 없다 (수정 전 FAIL: 생성 시 7일 ttl이 붙음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    ddb.client.hook = null;
    const marker = ddb.rawGet(TABLE, { pk: markerPk(GID) });
    assert.ok(marker, "표식은 남아야 한다");
    assert.equal(marker.ttl, undefined, "revoked가 확정되기 전에는 TTL을 두지 않는다");
  });

  test("폐기가 확정된 뒤 정리만 실패한 표식에만 7일 ttl이 붙는다 (대조: 확정 뒤에만 허용)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const r = await grantAdapter(ddb).revokeGrantRecord(GID);
    ddb.client.hook = null;
    assert.equal(r.cleaned, false);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, true);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, 1000 + DAY_SECONDS);
  });

  test("grant 레코드가 이미 없으면 확정으로 보고, 정리 실패 표식에 7일 ttl을 붙인다 (계약 §17.2.c, 수정 전 FAIL: ttl 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    ddb.rawPut(TABLE, { pk: `AccessToken#${GID}-t0`, model: "AccessToken", grantId: GID, payload: { grantId: GID }, issuedAt: 1 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    await grantAdapter(ddb).revokeGrantRecord(GID);
    ddb.client.hook = null;
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` }), undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, 1000 + DAY_SECONDS);
  });

  test("drain에서 폐기 쓰기가 계속 실패해도 표식에 ttl을 붙이지 않는다 (수정 전 PASS 예상: 회귀 가드)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    for (let i = 0; i < 3; i += 1) { clock += 4000; await drain(ddb, [GID]); }
    ddb.client.hook = null;
    const m = ddb.rawGet(TABLE, { pk: markerPk(GID) });
    assert.ok(m, "표식은 남아야 한다");
    assert.equal(m.attempts, 3);
    assert.equal(m.ttl, undefined);
  });

  test("drain에서 폐기가 확정된 뒤 정리가 실패하면 실패 갱신이 7일 ttl을 붙인다 (수정 전 FAIL: ttl 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const s = await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(s.failed, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, true);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, 1000 + DAY_SECONDS);
  });

  test("시도 횟수가 임계값(기본 5)에 닿으면 revoke_retry_stuck 로그를 정확히 1회 남기고 summary.stuck을 센다 (수정 전 FAIL: 경보 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const logs = [];
    const log = (rec) => logs.push(rec);
    for (let i = 0; i < 4; i += 1) { clock += 4000; await drain(ddb, [GID], { log }); }
    assert.equal(logs.length, 0, "임계값 전에는 로그가 없다");
    clock += 4000;
    const s5 = await drain(ddb, [GID], { log });
    assert.equal(s5.stuck, 1);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, "revoke_retry_stuck");
    assert.equal(logs[0].attempts, 5);
    assert.equal(logs[0].grantIdHash, adapterMod.sha256Hex(GID), "grantId는 해시로만 남긴다");
    assert.equal(JSON.stringify(logs[0]).includes(GID), false, "원문 grantId를 남기지 않는다");
    clock += 4000;
    const s6 = await drain(ddb, [GID], { log });
    ddb.client.hook = null;
    assert.equal(s6.stuck, 1, "정체가 계속되면 summary는 계속 센다");
    assert.equal(logs.length, 1, "로그는 다시 남기지 않는다(1회)");
    assert.ok(ddb.rawGet(TABLE, { pk: markerPk(GID) }), "경보 뒤에도 표식은 남는다");
  });

  test("임계값은 설정할 수 있다 (stuckAttempts: 2면 두 번째 실패에서 경보)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const logs = [];
    const opts = { log: (rec) => logs.push(rec), stuckAttempts: 2 };
    await drain(ddb, [GID], opts);
    clock += 4000;
    await drain(ddb, [GID], opts);
    ddb.client.hook = null;
    assert.equal(logs.length, 1);
    assert.equal(logs[0].attempts, 2);
  });

  test("동시에 두 번 drain해도 표식은 남고 경보는 1회만 나간다 (수정 전 FAIL: 경보 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 4, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const logs = [];
    const log = (rec) => logs.push(rec);
    await Promise.all([drain(ddb, [GID], { log }), drain(ddb, [GID], { log })]);
    ddb.client.hook = null;
    const m = ddb.rawGet(TABLE, { pk: markerPk(GID) });
    assert.ok(m, "동시 drain에서도 표식이 사라지지 않는다");
    assert.equal(m.ttl, 1000 + DAY_SECONDS);
    assert.equal(logs.length, 1, "동시 실행이어도 경보는 1회");
  });

  test("임계값을 넘은 표식도 포기하지 않고, 정리가 성공하면 끝낸다 (복구 조건)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 50, nextAt: 0, createdAt: 1, ttl: 1000 + DAY_SECONDS });
    ddb.rawPut(TABLE, { pk: `Grant#${GID}`, model: "Grant", grantId: GID, payload: { grantId: GID }, issuedAt: 1, revoked: true });
    const s = await drain(ddb, [GID]);
    assert.equal(s.done, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) }), undefined);
  });

  test("drain 중 스로틀은 표식을 지우지 않고 폐기 미확정으로 남긴다 (#419 판정 순서 회귀 가드)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    const s = await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(s.failed, 1);
    assert.equal(s.done, 0);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.lastError, "ThrottlingError");
  });
});

// Grant 쪽 조회·갱신 실패를 주입한다(표식 TTL 확정 판단 검증용).
function failGrantRead(ddb, errorName = "ThrottlingError") {
  ddb.client.hook = (name, input) => {
    const pk = String(input?.Key?.pk ?? "");
    if ((name === "GetCommand" || name === "UpdateCommand") && pk.startsWith("Grant#")) {
      throw Object.assign(new Error(`injected ${errorName}`), { name: errorName });
    }
  };
}

describe("RR-4: 폐기 확정 판단과 표식 TTL 갱신(계약 §17.2.c, Owner 결정 수정)", () => {
  test("A. drain: grant가 없어 조건부 갱신이 실패하면 확정으로 보고 정리 실패 표식에 7일 ttl을 붙인다 (수정 전 FAIL: ttl 없음)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    ddb.rawPut(TABLE, { pk: `AccessToken#${GID}-t0`, model: "AccessToken", grantId: GID, payload: { grantId: GID }, issuedAt: 1 });
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const s = await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(s.failed, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, 1000 + DAY_SECONDS);
  });

  test("B1. drain: 이미 ttl이 있는 표식에서 폐기 재확정이 스로틀되고 grant가 revoked가 아니면 ttl을 REMOVE한다 (수정 전 FAIL: ttl 잔존)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1, ttl: 1100 });
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    const s = await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(s.failed, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: `Grant#${GID}` })?.revoked, undefined);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, undefined, "미확정 표식은 ttl로 사라지면 안 된다");
  });

  test("B2. drain: 재확정이 스로틀돼도 Grant를 다시 읽어 이미 revoked=true면 ttl을 7일로 갱신한다 (수정 전 FAIL: 옛 ttl 1100 잔존)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: `Grant#${GID}`, model: "Grant", grantId: GID, payload: { grantId: GID }, issuedAt: 1, revoked: true });
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1, ttl: 1100 });
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    const s = await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(s.failed, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, 1000 + DAY_SECONDS, "확정이면 실패할 때마다 ttl을 갱신한다");
  });

  test("B3. drain: Grant를 확인할 수 없으면(읽기 실패) 확정으로 보지 않고 ttl을 REMOVE한다 (수정 전 FAIL: ttl 잔존)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1, ttl: 1100 });
    failGrantRead(ddb);
    const s = await drain(ddb, [GID]);
    ddb.client.hook = null;
    assert.equal(s.failed, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, undefined);
  });

  test("B4. revokeGrantRecord: 폐기 쓰기가 비스로틀로 실패하고 표식에 기존 ttl이 있으면, 미확정이므로 ttl을 REMOVE한다 (수정 전 FAIL: ttl 잔존)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1, ttl: 1100 });
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "InternalServerError" });
    await assert.rejects(() => grantAdapter(ddb).revokeGrantRecord(GID));
    ddb.client.hook = null;
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, undefined);
  });

  test("B5. 표식 TTL 갱신 자체가 실패하면 drain은 던지고, 미확정 표식에 ttl이 새로 붙지 않는다 (수정 전 PASS 예상: 회귀 가드)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 0, nextAt: 0, createdAt: 1 });
    ddb.client.hook = (name, input) => {
      const pk = String(input?.Key?.pk ?? "");
      if (name === "UpdateCommand" && pk.startsWith("RevokeRetry#")) {
        throw Object.assign(new Error("injected marker update"), { name: "InternalServerError" });
      }
      if (name === "UpdateCommand" && pk.startsWith("Grant#")) {
        throw Object.assign(new Error("injected throttle"), { name: "ThrottlingError" });
      }
    };
    await assert.rejects(() => drain(ddb, [GID]), (err) => err.name === "InternalServerError");
    ddb.client.hook = null;
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.ttl, undefined);
  });

  test("F1. 폐기 확정이 아닌 실패 갱신은 기존 ttl을 REMOVE한다 (PR 421 시절 표식 포함, 수정 전 FAIL: ttl 잔존)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 2, nextAt: 0, createdAt: 1, ttl: 1100 });
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "ThrottlingError" });
    await drain(ddb, [GID]);
    ddb.client.hook = null;
    const m = ddb.rawGet(TABLE, { pk: markerPk(GID) });
    assert.equal(m.attempts, 3);
    assert.equal(m.ttl, undefined);
  });

  test("F2a. 경보 기록(조건부 쓰기) 오류가 나도 drain은 끝나고 alarmFailed로 집계하며, 다음 실행에서 다시 시도한다 (수정 전 FAIL: drain이 던짐)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 4, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const origSend = ddb.client.send;
    ddb.client.send = async (command) => {
      if (command.constructor.name === "UpdateCommand" && command.input.ExpressionAttributeNames?.["#sl"] === "stuckLoggedAt") {
        throw Object.assign(new Error("injected claim"), { name: "InternalServerError" });
      }
      return origSend.call(ddb.client, command);
    };
    const logs = [];
    const s = await drain(ddb, [GID], { log: (r) => logs.push(r) });
    ddb.client.send = origSend;
    ddb.client.hook = null;
    assert.equal(s.alarmFailed, 1);
    assert.equal(s.failed, 1);
    assert.equal(logs.length, 0);
    // 다음 실행에도 정리가 막혀 있어야 표식이 정체 상태로 남는다. 지연(nextAt) 뒤에 다시 시도한다.
    clock += 2000;
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const s2 = await drain(ddb, [GID], { log: (r) => logs.push(r) });
    ddb.client.hook = null;
    assert.equal(s2.alarmFailed, 0);
    assert.equal(logs.length, 1, "다음 실행에서 경보를 다시 시도한다");
  });

  test("F2b. log 함수가 던지면 drain은 끝나고 stuckLoggedAt을 풀어 다음 실행에서 다시 남긴다 (수정 전 FAIL: drain이 던짐)", async () => {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    ddb.rawPut(TABLE, { pk: markerPk(GID), retryGrantId: GID, attempts: 4, nextAt: 0, createdAt: 1 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const s = await drain(ddb, [GID], { log: () => { throw new Error("log sink down"); } });
    assert.equal(s.alarmFailed, 1);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk(GID) })?.stuckLoggedAt, undefined, "로그가 실패하면 표식을 다시 경보 대상으로 되돌린다");
    const logs = [];
    clock += 2000;
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    await drain(ddb, [GID], { log: (r) => logs.push(r) });
    ddb.client.hook = null;
    assert.equal(logs.length, 1);
  });
});

describe("RPL-517: 재시도 기록을 저장하지 못하면 운영자가 알 수 있게 신호를 남긴다", () => {
  const SECRET = "secret-detail-in-message";
  // 폐기 쓰기 또는 토큰 정리를 실패시키고, 필요하면 재시도 기록 쓰기도 실패시킨다. console.log로 나간 줄과 결과를 돌려준다.
  async function attempt({ fail, markError, log }) {
    clock = 1000;
    const ddb = createFakeDynamo();
    seed(ddb);
    if (fail === "revoke") failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "InternalServerError" });
    if (fail === "cleanup") failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const origSend = ddb.client.send;
    ddb.client.send = async (command) => {
      if (markError && command.constructor.name === "PutCommand" && String(command.input.Item?.pk).startsWith("RevokeRetry#")) throw markError;
      return origSend.call(ddb.client, command);
    };
    const lines = [];
    const original = console.log;
    console.log = log ?? ((...a) => lines.push(a.join(" ")));
    let result;
    let error;
    try { result = await grantAdapter(ddb).revokeGrantRecord(GID); } catch (err) { error = err; } finally { console.log = original; }
    return { lines, result, error, ddb };
  }
  const putError = (name = "AccessDeniedException") => Object.assign(new Error(`${SECRET} ${GID}`), { name });
  const expected = (errorName) => [{ level: "error", event: "revoke_retry_mark_failed", errorName }];

  for (const fail of ["revoke", "cleanup"]) {
    test(`${fail} 실패 뒤 기록도 실패하면 신호는 1건이고 오류 종류만 담는다`, async () => {
      const r = await attempt({ fail, markError: putError() });
      assert.deepEqual(r.lines.map((l) => JSON.parse(l)), expected("AccessDeniedException"));
      for (const word of [GID, SECRET, TABLE]) assert.equal(r.lines.join().includes(word), false);
    });

    test(`${fail} 실패 뒤 기록이 저장되면 신호가 없다`, async () => {
      const r = await attempt({ fail });
      assert.deepEqual(r.lines, []);
      assert.ok(r.ddb.rawGet(TABLE, { pk: markerPk(GID) }));
    });

    test(`${fail}: 신호를 남기지 못해도 응답은 같다`, async () => {
      const a = await attempt({ fail, markError: putError() });
      const b = await attempt({ fail, markError: putError(), log: () => { throw new Error("log"); } });
      assert.deepEqual(b.result, a.result);
      assert.equal(b.error?.name, a.error?.name);
      if (fail === "revoke") assert.equal(b.error.name, "InternalServerError");
      else assert.deepEqual(b.result, { cleaned: false });
    });
  }

  test("폐기와 정리가 모두 되면 신호가 없다", async () => {
    const r = await attempt({});
    assert.deepEqual([r.lines, r.result], [[], { cleaned: true }]);
  });

  test("오류 종류가 이름 모양이 아니면 unknown으로 적는다", async () => {
    for (const err of [putError(`${SECRET}: ${GID}`), putError(undefined), null, SECRET]) {
      if (err?.name === "AccessDeniedException") err.name = "";
      const r = await attempt({ fail: "cleanup", markError: err ?? Object.create(null) });
      assert.deepEqual(r.lines.map((l) => JSON.parse(l)), expected("unknown"));
    }
  });

  test("다른 요청의 기록과 충돌하면 지금처럼 충돌 오류를 던지고 이 신호는 남기지 않는다", async () => {
    const r = await attempt({ fail: "cleanup", markError: new adapterMod.RevokeRetryConflictError() });
    assert.ok(r.error instanceof adapterMod.RevokeRetryConflictError);
    assert.deepEqual(r.lines, []);
  });
});
