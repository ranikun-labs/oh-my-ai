// RPL-448 M-20: RevokeRetry 표식 자동 발견(sparse GSI revoke-retry-index)과 예약 실행(drain).
// 계약 §17.2.c.1 (a)–(h). 가짜 DynamoDB만 쓴다. AWS 호출, 상시 실행기, 큐는 없다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as adapterMod from "../oauth/dynamo-adapter.mjs";
import * as sched from "../oauth/scheduled-drain.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const TABLE = "m20-scheduled-test-table";
const DAY_SECONDS = adapterMod.REVOKE_RETRY_TTL_SECONDS;
const markerPk = (gid) => `RevokeRetry#${gid}`;
const WRITE_NAMES = new Set(["PutCommand", "UpdateCommand", "DeleteCommand", "TransactWriteCommand"]);

// 가짜 시계: mono는 밀리초, 초 단위 now()는 mono에서 파생한다. sleep은 시계를 앞으로 민다.
function makeClock(startMono = 0) {
  const c = { mono: startMono };
  c.nowMs = () => c.mono;
  c.now = () => 1000 + Math.floor(c.mono / 1000);
  c.sleep = async (ms) => { c.mono += ms; };
  return c;
}

const fastRetry = () => ({ sleep: async () => {}, random: () => 0 });

function seedMarker(ddb, gid, { nextAt = 0, attempts = 0, grant = true, revoked = false, tokens = 1, ttl } = {}) {
  if (grant) {
    ddb.rawPut(TABLE, { pk: `Grant#${gid}`, model: "Grant", grantId: gid, payload: { grantId: gid }, issuedAt: 1, ...(revoked ? { revoked: true } : {}) });
  }
  for (let i = 0; i < tokens; i += 1) {
    ddb.rawPut(TABLE, { pk: `AccessToken#${gid}-t${i}`, model: "AccessToken", grantId: gid, payload: { grantId: gid }, issuedAt: 1 });
  }
  ddb.rawPut(TABLE, {
    pk: markerPk(gid), retryGrantId: gid, retryPending: "1", nextAt, attempts, createdAt: 1, ...(ttl === undefined ? {} : { ttl }),
  });
}

function failOn(ddb, { command, pkPrefix = "", errorName, only } = {}) {
  let remaining = only ?? Infinity;
  ddb.client.hook = (name, input) => {
    if (name === command && String(input?.Key?.pk ?? "").startsWith(pkPrefix) && remaining > 0) {
      remaining -= 1;
      throw Object.assign(new Error(`injected ${errorName}`), { name: errorName });
    }
  };
}

function runScheduled(ddb, clock, extra = {}) {
  return sched.runRevokeRetryScheduled({
    client: ddb.client, commands, tableName: TABLE,
    now: clock.now, nowMs: clock.nowMs, sleep: clock.sleep,
    retry: fastRetry(), log: () => {}, ...extra,
  });
}

describe("M20-1: 자동 발견과 페이지네이션, 실행 상한", () => {
  test("색인 질의는 revoke-retry-index만 쓰고 페이지를 넘겨 최대 50건만 처리한다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    for (let i = 0; i < 120; i += 1) seedMarker(ddb, `g${i}`, { nextAt: 0 });
    const seen = [];
    ddb.client.hook = (name, input) => { if (name === "QueryCommand") seen.push(input); };
    const s = await runScheduled(ddb, clock, { limits: { pageSize: 10 } });
    ddb.client.hook = null;
    // 발견 질의(retryPending 조건)만 골라 본다. 토큰 정리 질의는 grantId-index를 쓴다.
    const discovery = seen.filter((q) => q.KeyConditionExpression.includes("#rp"));
    assert.ok(discovery.length >= 5, "10건 페이지로 여러 번 질의한다");
    assert.ok(discovery.every((q) => q.IndexName === "revoke-retry-index"));
    assert.equal(s.candidates, 50, "실행당 상한 50건");
    assert.equal(s.done, 50);
    const left = ddb.dump().filter((r) => r.key.includes("RevokeRetry#")).length;
    assert.equal(left, 70, "상한을 넘은 표식은 다음 실행으로 넘어간다");
  });

  test("다음 실행은 남은 표식을 이어서 처리한다 (미룸, 누락 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    for (let i = 0; i < 60; i += 1) seedMarker(ddb, `h${i}`, { nextAt: 0 });
    await runScheduled(ddb, clock);
    const s2 = await runScheduled(ddb, clock);
    assert.equal(s2.done, 10);
    assert.equal(ddb.dump().filter((r) => r.key.includes("RevokeRetry#")).length, 0);
  });

  test("실행 시간 상한(20초, 여기서는 2초)을 넘으면 남은 후보는 미루고 표식을 지우지 않는다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    for (let i = 0; i < 50; i += 1) seedMarker(ddb, `t${i}`, { nextAt: 0 });
    const s = await runScheduled(ddb, clock, { limits: { deadlineMs: 2000 } });
    assert.equal(s.stoppedBy, "deadline");
    assert.ok(s.done > 0 && s.done < 50, `일부만 처리: ${s.done}`);
    assert.ok(s.deferred > 0);
    const remaining = ddb.dump().filter((r) => r.key.includes("RevokeRetry#")).length;
    assert.equal(remaining, 50 - s.done, "처리하지 못한 표식은 그대로 남는다");
  });

  test("쓰기 속도는 어떤 1초 구간에서도 10 WRU를 넘지 않는다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    for (let i = 0; i < 40; i += 1) seedMarker(ddb, `w${i}`, { nextAt: 0, tokens: 2 });
    const writeTimes = [];
    ddb.client.hook = (name) => { if (WRITE_NAMES.has(name)) writeTimes.push(clock.mono); };
    const s = await runScheduled(ddb, clock);
    ddb.client.hook = null;
    assert.equal(s.done, 40);
    for (const t of writeTimes) {
      const inWindow = writeTimes.filter((u) => u > t - 1000 && u <= t).length;
      assert.ok(inWindow <= 10, `1초 구간에 쓰기 ${inWindow}건(상한 10)`);
    }
  });

  test("throttle이 나면 그 후보에서 실행을 멈추고 남은 후보는 손대지 않는다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    for (let i = 0; i < 5; i += 1) seedMarker(ddb, `th${i}`, { nextAt: 0 });
    ddb.client.hook = (name, input) => {
      if (name === "UpdateCommand" && input.Key?.pk === "Grant#th0") {
        throw Object.assign(new Error("injected throttle"), { name: "ThrottlingError" });
      }
    };
    const s = await runScheduled(ddb, clock);
    ddb.client.hook = null;
    assert.equal(s.throttled, 1);
    assert.equal(s.stoppedBy, "throttle");
    assert.equal(s.processed, 1);
    assert.equal(s.deferred, 4);
    for (let i = 1; i < 5; i += 1) {
      assert.equal(ddb.rawGet(TABLE, { pk: markerPk(`th${i}`) })?.attempts, 0, "미룬 후보는 시도 횟수도 건드리지 않는다");
    }
  });
});

describe("M20-2: 멱등성, GSI 지연, 원본 재확인", () => {
  test("동시에 두 실행을 돌려도 결과가 같고 표식이 남지 않으며 실패가 없다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    for (let i = 0; i < 10; i += 1) seedMarker(ddb, `c${i}`, { nextAt: 0 });
    const [a, b] = await Promise.all([runScheduled(ddb, clock), runScheduled(ddb, clock)]);
    assert.equal(a.failed + b.failed, 0);
    assert.equal(ddb.dump().filter((r) => r.key.includes("RevokeRetry#")).length, 0);
    for (let i = 0; i < 10; i += 1) {
      assert.equal(ddb.rawGet(TABLE, { pk: `Grant#c${i}` })?.revoked, true);
      assert.equal(ddb.rawGet(TABLE, { pk: `AccessToken#c${i}-t0` }), undefined);
    }
  });

  test("색인에 나온 후보라도 원본이 없으면 absent, 아직 시각이 안 됐으면 deferred로 센다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "real", { nextAt: 0 });
    seedMarker(ddb, "future", { nextAt: 999999 });
    const wrapped = Object.create(ddb.client);
    wrapped.send = async (command) => {
      if (command.constructor.name === "QueryCommand") {
        return {
          Items: [
            { pk: markerPk("ghost"), retryPending: "1", nextAt: 0 },
            { pk: markerPk("future"), retryPending: "1", nextAt: 0 },
            { pk: markerPk("real"), retryPending: "1", nextAt: 0 },
          ],
        };
      }
      return ddb.client.send(command);
    };
    const s = await sched.runRevokeRetryScheduled({
      client: wrapped, commands, tableName: TABLE, now: clock.now, nowMs: clock.nowMs, sleep: clock.sleep, retry: fastRetry(), log: () => {},
    });
    assert.equal(s.absent, 1);
    assert.equal(s.deferred, 1);
    assert.equal(s.done, 1);
    assert.ok(ddb.rawGet(TABLE, { pk: markerPk("future") }), "시각이 안 된 표식은 건드리지 않는다");
  });

  test("색인 지연으로 아직 안 보이는 표식은 이번 실행에서 건너뛰고 다음 실행에서 처리한다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo({ gsiLagMs: 3600 * 1000 });
    // PutCommand로 써서 색인 기록 시각이 실제 시각이 되게 한다(rawPut은 기록 시각 0이라 지연 대상이 아니다).
    seedMarker(ddb, "lag", { nextAt: 0 });
    ddb.rawDelete(TABLE, { pk: markerPk("lag") });
    await ddb.client.send(new commands.PutCommand({ TableName: TABLE, Item: { pk: markerPk("lag"), retryGrantId: "lag", retryPending: "1", nextAt: 0, attempts: 0, createdAt: 1 } }));
    const s1 = await runScheduled(ddb, clock);
    assert.equal(s1.candidates, 0);
    assert.ok(ddb.rawGet(TABLE, { pk: markerPk("lag") }), "색인에 안 보여도 표식은 그대로다");
    const ddb2 = createFakeDynamo();
    seedMarker(ddb2, "lag", { nextAt: 0 });
    const s2 = await runScheduled(ddb2, clock);
    assert.equal(s2.done, 1);
  });
});

describe("M20-3: TTL·발견성·경보 (§17.2.c 표식 확정 규칙)", () => {
  test("미확정 표식은 재시도 후에도 ttl 없이 발견 가능 상태로 남는다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "u1", { nextAt: 0, ttl: 1100 });
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "InternalServerError" });
    await runScheduled(ddb, clock);
    ddb.client.hook = null;
    const m = ddb.rawGet(TABLE, { pk: markerPk("u1") });
    assert.equal(m.ttl, undefined);
    assert.equal(m.retryPending, "1", "발견 경로에 남아야 한다");
  });

  test("폐기 확정 뒤 정리만 실패하면 7일 ttl을 갱신하고 발견 상태를 유지한다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "c1", { nextAt: 0, revoked: true });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const s = await runScheduled(ddb, clock);
    ddb.client.hook = null;
    assert.equal(s.failed, 1);
    const m = ddb.rawGet(TABLE, { pk: markerPk("c1") });
    assert.equal(m.ttl, clock.now() + DAY_SECONDS);
    assert.equal(m.retryPending, "1");
  });

  test("grant가 없어 확정으로 본 정리 실패 표식에도 7일 ttl을 붙인다 (수정 전 PASS 예상: 회귀 가드)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "absent1", { nextAt: 0, grant: false });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    await runScheduled(ddb, clock);
    ddb.client.hook = null;
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk("absent1") })?.ttl, clock.now() + DAY_SECONDS);
  });

  test("완료된 표식은 지워져 색인에서도 사라진다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "d1", { nextAt: 0 });
    await runScheduled(ddb, clock);
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk("d1") }), undefined);
    const probe = await ddb.client.send(new commands.QueryCommand({
      TableName: TABLE, IndexName: "revoke-retry-index", KeyConditionExpression: "#rp = :p AND #nx <= :n",
      ExpressionAttributeNames: { "#rp": "retryPending", "#nx": "nextAt" }, ExpressionAttributeValues: { ":p": "1", ":n": 9e9 },
    }));
    assert.equal(probe.Items.length, 0);
  });

  test("표식 생성 시 retryPending을 쓴다 (수정 전 FAIL: 속성 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    ddb.rawPut(TABLE, { pk: "Grant#cr1", model: "Grant", grantId: "cr1", payload: { grantId: "cr1" }, issuedAt: 1 });
    failOn(ddb, { command: "UpdateCommand", pkPrefix: "Grant#", errorName: "InternalServerError" });
    const adapter = adapterMod.createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TABLE, now: clock.now, retry: fastRetry() })("Grant");
    await assert.rejects(() => adapter.revokeGrantRecord("cr1"));
    ddb.client.hook = null;
    assert.equal(ddb.rawGet(TABLE, { pk: markerPk("cr1") })?.retryPending, "1");
  });

  test("반복 실패는 stuck 경보를 표식당 1회 남기고 실행 요약에 stuck·alarmFailed를 넣는다 (수정 전 FAIL: 모듈 없음)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "s1", { nextAt: 0, attempts: 4 });
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const logs = [];
    const log = (r) => logs.push(r);
    const s1 = await runScheduled(ddb, clock, { log });
    clock.mono += 3600 * 1000;
    failOn(ddb, { command: "DeleteCommand", pkPrefix: "AccessToken#", errorName: "InternalServerError" });
    const s2 = await runScheduled(ddb, clock, { log });
    ddb.client.hook = null;
    assert.equal(s1.stuck, 1);
    assert.equal(s2.stuck, 1);
    assert.equal(logs.filter((r) => r.event === "revoke_retry_stuck").length, 1, "stuck 로그는 1회");
    const runLog = logs.filter((r) => r.event === "revoke_retry_run");
    assert.equal(runLog.length, 2);
    for (const k of ["processed", "deferred", "stuck", "alarmFailed"]) assert.ok(k in runLog[0], k);
    assert.equal(JSON.stringify(logs).includes("s1"), false, "원문 grantId를 남기지 않는다");
  });
});

describe("M20-4: 예약 실행 진입 분기, 외부 HTTP 차단 (§17.2.c.1 g)", () => {
  const scheduledEvent = { source: "aws.scheduler", task: "revoke-retry-drain" };
  const functionUrlEvent = {
    version: "2.0", routeKey: "$default", rawPath: "/token", rawQueryString: "",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: "x=1",
    requestContext: { http: { method: "POST", path: "/token", sourceIp: "1.2.3.4" } },
  };

  test("예약 이벤트 모양만 예약 분기로 간다 (수정 전 FAIL: 모듈 없음)", () => {
    assert.equal(sched.isScheduledRevokeRetryEvent(scheduledEvent), true);
    assert.equal(sched.isScheduledRevokeRetryEvent({}), false);
    assert.equal(sched.isScheduledRevokeRetryEvent({ task: "revoke-retry-drain" }), false);
    assert.equal(sched.isScheduledRevokeRetryEvent(null), false);
  });

  test("Function URL(HTTP) 이벤트는 예약 필드를 넣어도 예약 분기에 도달하지 않는다 (수정 전 FAIL: 모듈 없음)", async () => {
    const calls = { http: 0, drain: 0 };
    const handler = sched.withRevokeRetryScheduler(async () => { calls.http += 1; return { statusCode: 200 }; }, {
      runDrain: async () => { calls.drain += 1; return { ok: true }; },
    });
    await handler(functionUrlEvent);
    await handler({ ...functionUrlEvent, source: "aws.scheduler", task: "revoke-retry-drain" });
    await handler(scheduledEvent);
    assert.equal(calls.http, 2, "HTTP 형태 이벤트는 항상 HTTP 핸들러로 간다");
    assert.equal(calls.drain, 1, "예약 이벤트만 drain을 실행한다");
  });
});

describe("M20-5: 삭제 경합 보존, 마감 검사, 쓰기 판별 (불변식 3·MINOR 2·MINOR 3)", () => {
  test("정리 후 삭제 직전에 실제 요청 경로(setMarkerTtl)가 표식을 갱신하면 표식을 지우지 않고 raced로 센다 (수정 전 FAIL: 버전이 없어 통과하고 삭제됨)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "rc1", { nextAt: 0 });
    const requestAdapter = adapterMod.createDynamoAdapterFactory({
      client: ddb.client, commands, tableName: TABLE, now: clock.now, retry: fastRetry(),
    })("Grant");
    let raced = false;
    ddb.client.hook = async (name, input) => {
      if (name === "DeleteCommand" && input.Key?.pk === markerPk("rc1") && !raced) {
        raced = true;
        // 삭제 직전 요청 경로가 실제로 표식 TTL을 확정 상태로 맞춘다(setMarkerTtl). 이 경로는 attempts·nextAt을 건드리지 않는다.
        await requestAdapter.setMarkerTtl("rc1", true);
      }
    };
    const s = await runScheduled(ddb, clock);
    ddb.client.hook = null;
    assert.equal(raced, true, "경합이 실제로 일어났어야 한다");
    assert.equal(s.raced, 1);
    assert.equal(s.done, 0);
    const m = ddb.rawGet(TABLE, { pk: markerPk("rc1") });
    assert.ok(m, "경합으로 바뀐 표식은 보존된다");
    assert.equal(m.ttl, clock.now() + DAY_SECONDS);
  });

  test("writeGate는 마감 시각에 이미 도달했으면 기다리지 않고 RunBudgetExceeded를 던진다 (수정 전 FAIL: 맨 앞 검사 없음)", async () => {
    const gate = sched.createWriteGate({ perSecond: 10, nowMs: () => 100, sleep: async () => {}, deadlineMs: 100 });
    await assert.rejects(() => gate(), (err) => err instanceof adapterMod.RunBudgetExceeded);
  });

  test("클래스 이름이 바뀌어도 쓰기 게이트는 쓰기 명령을 센다 (instanceof 판별, 수정 전 FAIL: 이름 기반 판별은 0건)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "nm1", { nextAt: 0 });
    const saved = ["PutCommand", "UpdateCommand", "DeleteCommand"].map((k) => [k, commands[k].name]);
    for (const [k] of saved) Object.defineProperty(commands[k], "name", { value: `Renamed${k}` });
    try {
      let gated = 0;
      const writeGate = async () => { gated += 1; };
      const s = await adapterMod.drainRevokeRetries({
        client: ddb.client, commands, tableName: TABLE, grantIds: ["nm1"], limit: 1,
        now: clock.now, retry: fastRetry(), log: () => {}, writeGate,
      });
      assert.equal(s.done, 1);
      assert.ok(gated >= 3, `쓰기 명령 ${gated}건을 셌다`);
    } finally {
      for (const [k, name] of saved) Object.defineProperty(commands[k], "name", { value: name });
    }
  });
});

// RPL-448 PR 439 R1 MINOR-1: 감싼 오류는 원인 오류 이름으로 판단한다. IAM·저장소 장애는 throttle로 세지 않고 실패로 닫는다.
describe("MINOR-1: 예약 실행은 원인 오류 이름으로만 스로틀을 판단한다", () => {
  test("읽기 중 AccessDeniedException은 reject되어 Errors 경보가 울린다 (수정 전 FAIL: throttle로 처리)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "iam1", { nextAt: 0 });
    ddb.client.hook = (name, input) => {
      if (name === "GetCommand" && String(input?.Key?.pk ?? "").startsWith("RevokeRetry#")) {
        throw Object.assign(new Error("injected denied"), { name: "AccessDeniedException" });
      }
    };
    await assert.rejects(runScheduled(ddb, clock));
    ddb.client.hook = null;
  });

  test("진짜 throttle은 여전히 stoppedBy:'throttle'로 처리한다 (회귀 방지)", async () => {
    const clock = makeClock(5000);
    const ddb = createFakeDynamo();
    seedMarker(ddb, "th-real", { nextAt: 0 });
    ddb.client.hook = (name, input) => {
      if (name === "GetCommand" && String(input?.Key?.pk ?? "").startsWith("RevokeRetry#")) {
        throw Object.assign(new Error("injected throttle"), { name: "ThrottlingError" });
      }
    };
    const s = await runScheduled(ddb, clock);
    ddb.client.hook = null;
    assert.equal(s.stoppedBy, "throttle");
  });
});
