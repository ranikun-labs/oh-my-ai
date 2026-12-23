// RPL-448 M-20: 소비된 갱신 토큰이 많은 표식이 있어도 예약 폐기 재처리가 끝까지 진행된다.
// 소비된 토큰은 재사용 탐지 증거라 지우지 않는다. 가짜 DynamoDB와 가짜 시계만 쓴다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as adapterMod from "../oauth/dynamo-adapter.mjs";
import * as sched from "../oauth/scheduled-drain.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const T = "m20-scheduled-test-table";
const marker = (g) => ({ pk: `RevokeRetry#${g}` });
const denied = () => Object.assign(new Error("raw-text"), { name: "AccessDeniedException" });

function world({ readMs = 5, writeMs = 5 } = {}) {
  const w = { mono: 5_000_000, ddb: createFakeDynamo(), writes: [], logs: [], onSend: null };
  w.now = () => Math.floor(w.mono / 1000);
  // 저장소 호출마다 시간이 흐른다. 읽기만으로도 실행 시간이 줄어드는 상황을 만든다.
  w.ddb.client.hook = async (name, input) => {
    const read = name === "GetCommand" || name === "QueryCommand";
    if (!read) w.writes.push(w.mono);
    w.mono += read ? readMs : writeMs;
    await w.onSend?.(name, input);
  };
  w.run = (extra = {}) => sched.runRevokeRetryScheduled({
    client: w.ddb.client, commands, tableName: T, now: w.now, nowMs: () => w.mono,
    sleep: async (ms) => { w.mono += ms; }, retry: { sleep: async () => {}, random: () => 0 },
    log: (r) => w.logs.push(r), limits: { deadlineMs: 8000 }, ...extra,
  });
  w.get = (key) => w.ddb.rawGet(T, key);
  w.left = () => w.ddb.dump().filter((r) => r.key.includes("RevokeRetry#")).length;
  w.seed = (g, { consumed = 0, live = 1, nextAt = 0, revoked = false, extra = {} } = {}) => {
    w.ddb.rawPut(T, { pk: `Grant#${g}`, model: "Grant", payload: { grantId: g }, issuedAt: 1, ...(revoked ? { revoked: true } : {}) });
    for (let i = 0; i < consumed; i += 1) {
      w.ddb.rawPut(T, { pk: `RefreshToken#${g}-c${String(i).padStart(5, "0")}`, model: "RefreshToken", grantId: g, payload: {}, issuedAt: 1, consumed: 2 });
    }
    for (let i = 0; i < live; i += 1) w.ddb.rawPut(T, { pk: `RefreshToken#${g}-z${i}`, model: "RefreshToken", grantId: g, payload: {}, issuedAt: 1 });
    w.ddb.rawPut(T, { ...marker(g), retryGrantId: g, retryPending: "1", retryReason: "revoke", ver: 1, nextAt, attempts: 0, createdAt: 1, ...extra });
  };
  w.consumedLeft = (g) => w.ddb.dump().filter((r) => r.key.includes(`RefreshToken#${g}-c`)).length;
  // 15분 간격으로 표식이 없어질 때까지 실행하고 횟수를 돌려준다.
  w.runUntilEmpty = async (max) => {
    for (let n = 1; n <= max; n += 1) {
      await w.run();
      if (w.left() === 0) return n;
      w.mono += 15 * 60 * 1000;
    }
    return Infinity;
  };
  return w;
}

describe("M20-8: 소비된 토큰이 많은 표식이 뒤를 막지 않는다", () => {
  for (const [consumed, maxRuns] of [[90, 1], [250, 1], [4400, 6]]) {
    test(`소비된 행 ${consumed}개 표식 뒤의 폐기 미완료 표식은 첫 실행에서 폐기되고, ${maxRuns}회 안에 모두 끝난다`, async () => {
      const w = world();
      w.seed("big", { consumed, nextAt: 0 });
      w.seed("wait", { nextAt: 1 });
      w.seed("wait-revoked", { nextAt: 2, revoked: true });
      const first = await w.run();
      assert.equal(w.get({ pk: "Grant#wait" }).revoked, true, "뒤에 있는 Grant도 첫 실행에서 폐기한다");
      assert.equal(w.get(marker("wait")), undefined);
      assert.equal(w.get(marker("wait-revoked")), undefined);
      assert.equal(first.failed, 0);
      if (w.left() > 0) {
        w.mono += 15 * 60 * 1000;
        assert.ok(await w.runUntilEmpty(maxRuns - 1) <= maxRuns - 1, "정해진 횟수 안에 끝난다");
      }
      assert.equal(w.consumedLeft("big"), consumed, "소비된 토큰은 모두 남는다");
      assert.equal(w.get({ pk: "RefreshToken#big-z0" }), undefined, "살아 있던 토큰은 지운다");
    });
  }

  test("큰 표식 여러 개가 앞에 있어도 맨 뒤의 폐기 미완료 Grant를 첫 실행에서 폐기한다", async () => {
    const w = world();
    for (let i = 0; i < 6; i += 1) w.seed(`big${i}`, { consumed: 1000, nextAt: i });
    w.seed("wait", { nextAt: 10 });
    await w.run();
    assert.equal(w.get({ pk: "Grant#wait" }).revoked, true);
    w.mono += 15 * 60 * 1000;
    assert.ok(await w.runUntilEmpty(10) <= 10);
  });

  test("쓰기 속도와 실행 시간 상한을 지킨다(진행 저장 포함)", async () => {
    const w = world();
    for (let i = 0; i < 12; i += 1) w.seed(`g${i}`, { consumed: 150, live: 8, nextAt: i });
    const start = w.mono;
    await w.run();
    assert.ok(w.mono - start <= 8000 + 50, `실행 시간 ${w.mono - start}ms`);
    for (const t of w.writes) assert.ok(w.writes.filter((u) => u > t - 1000 && u <= t).length <= 10, "1초 구간에 쓰기 10건 이하");
  });
});

describe("M20-9: 도중 중단, 동시 실행, 저장 실패", () => {
  test("시간이 끝나 멈추면 진행 위치와 다음 시각을 남기고, 다음 실행이 그 뒤부터 이어 간다", async () => {
    const w = world();
    w.seed("big", { consumed: 3000 });
    const s = await w.run();
    assert.equal(s.stoppedBy, "deadline");
    assert.equal(s.postponed, 1);
    const m = w.get(marker("big"));
    assert.ok(m.nextAt > 0 && m.cleanupAfter.startsWith("RefreshToken#big-c"));
    assert.equal(m.attempts, 0, "중단은 실패로 세지 않는다");
    assert.ok(m.ttl > w.now(), "폐기가 확정된 표식의 보관 기간을 늘린다");
    assert.equal(w.get({ pk: "Grant#big" }).revoked, true);
    const starts = [];
    w.onSend = (name, input) => { if (input.IndexName === "grantId-index") starts.push(input.ExclusiveStartKey?.pk); };
    w.mono += 15 * 60 * 1000;
    await w.run();
    assert.equal(starts[0], m.cleanupAfter);
  });

  test("실행이 갑자기 끊겨도 저장된 위치부터 이어서 끝난다", async () => {
    const w = world();
    w.seed("big", { consumed: 900 });
    let gets = 0;
    w.onSend = (name, input) => { if (name === "GetCommand" && input.Key.pk.startsWith("RefreshToken#") && (gets += 1) === 450) throw Object.assign(new Error("x"), { name: "Killed" }); };
    // 끊김을 흉내 낸다: 이 뒤의 저장소 호출은 모두 실패한다.
    const hook = w.onSend;
    w.onSend = (name, input) => { if (gets >= 450) throw Object.assign(new Error("x"), { name: "Killed" }); hook(name, input); };
    await assert.rejects(w.run());
    w.onSend = null;
    const m = w.get(marker("big"));
    assert.ok(m?.cleanupAfter, "끊기기 전에 저장한 위치가 있다");
    w.mono += 15 * 60 * 1000;
    assert.equal(await w.runUntilEmpty(2), 1);
    assert.equal(w.consumedLeft("big"), 900);
  });

  test("진행 저장이 실패하면 표식을 그대로 두고 다음 실행이 끝낸다", async () => {
    const w = world();
    w.seed("big", { live: 90 }); // 한 차례(100개) 안이라, 표식 쓰기는 마감 때 한 번뿐이다
    w.onSend = (name, input) => { if (name === "UpdateCommand" && input.Key.pk === "RevokeRetry#big") throw denied(); };
    const s = await w.run({ limits: { deadlineMs: 3000 } });
    assert.equal(s.stoppedBy, "deadline");
    assert.equal(s.postponeFailed, 1);
    assert.equal(w.get(marker("big")).nextAt, 0);
    w.onSend = null;
    assert.ok(await w.runUntilEmpty(6) <= 6);
  });

  test("멈추는 순간 다른 쪽이 표식을 바꿨으면 덮어쓰지 않고, 지웠으면 되살리지 않는다", async () => {
    for (const change of ["bump", "delete"]) {
      const w = world();
      w.seed("big", { consumed: 0, live: 200 });
      w.onSend = (name, input) => {
        if (name !== "UpdateCommand" || input.Key.pk !== "RevokeRetry#big") return;
        w.onSend = null;
        if (change === "delete") w.ddb.rawDelete(T, marker("big"));
        else w.ddb.rawPut(T, { ...w.get(marker("big")), ver: 7, nextAt: 123 });
      };
      const s = await w.run({ limits: { deadlineMs: 3000 } });
      assert.equal(s.postponed, 0, change);
      const m = w.get(marker("big"));
      if (change === "delete") assert.equal(m, undefined);
      else assert.deepEqual([m.ver, m.nextAt, m.cleanupAfter], [7, 123, undefined]);
    }
  });

  test("겹친 두 실행도 큰 표식을 끝내고 소비된 토큰을 남긴다", async () => {
    const w = world();
    w.seed("big", { consumed: 900 });
    w.seed("wait", { nextAt: 1 });
    await Promise.all([w.run(), w.run()]);
    w.mono += 15 * 60 * 1000;
    if (w.left() > 0) assert.ok(await w.runUntilEmpty(3) <= 3);
    assert.equal(w.consumedLeft("big"), 900);
    assert.equal(w.get({ pk: "Grant#wait" }).revoked, true);
  });

  test("저장소가 아주 느려 한 차례를 다 못 봐도 매 실행 앞으로 나아가 결국 끝난다", async () => {
    const w = world({ readMs: 200 });
    w.seed("big", { consumed: 150 });
    const runs = await w.runUntilEmpty(8);
    assert.ok(runs > 1 && runs <= 8, `실행 ${runs}회`);
    assert.equal(w.consumedLeft("big"), 150);
  });

  test("읽은 뒤 삭제 전에 소비된 토큰은 지우지 않는다", async () => {
    const w = world();
    w.seed("g", { live: 1 });
    w.onSend = (name, input) => {
      if (name === "DeleteCommand" && input.Key.pk === "RefreshToken#g-z0") w.ddb.rawPut(T, { ...w.get({ pk: input.Key.pk }), consumed: 9 });
    };
    assert.equal((await w.run()).done, 1);
    assert.equal(w.get({ pk: "RefreshToken#g-z0" }).consumed, 9);
  });
});

describe("M20-10: 깨진 표식과 권한 거부", () => {
  test("범위가 깨진 표식 50개는 지우지 않고 뒤로 미뤄, 다음 실행에서 정상 표식을 처리한다", async () => {
    const w = world();
    for (let i = 0; i < 50; i += 1) w.seed(`bad${i}`, { nextAt: 0, extra: { retryReason: "disconnect" } });
    w.seed("ok", { nextAt: 5 });
    const s = await w.run();
    assert.equal(s.invalidScope, 50);
    assert.equal(w.logs.find((r) => r.event === "revoke_retry_run").invalidScope, 50, "실행 요약에 건수가 있다");
    w.mono += 15 * 60 * 1000;
    await w.run();
    assert.equal(w.get(marker("ok")), undefined);
    assert.equal(w.left(), 50);
    const m = w.get(marker("bad0"));
    assert.deepEqual([m.attempts, m.retryReason, w.get({ pk: "Grant#bad0" }).revoked], [0, "disconnect", undefined]);
  });

  test("표식 읽기 권한 거부는 스로틀로 세지 않고 실행을 실패로 닫는다", async () => {
    const w = world();
    w.seed("g");
    w.onSend = (name) => { if (name === "GetCommand") throw denied(); };
    await assert.rejects(w.run(), (e) => e.cause?.name === "AccessDeniedException");
    assert.equal(w.logs.at(-1).throttled, 0);
  });

  test("정리 중 권한 거부는 실패로 세고 오류 이름을 요약과 표식에 남기며 다음 표식으로 간다", async () => {
    const w = world();
    w.seed("g", { nextAt: 0 });
    w.seed("next", { nextAt: 1 });
    w.onSend = (name, input) => { if (name === "GetCommand" && input.Key.pk === "RefreshToken#g-z0") throw denied(); };
    const s = await w.run();
    assert.deepEqual([s.failed, s.throttled, s.done, s.lastError], [1, 0, 1, "AccessDeniedException"]);
    assert.equal(w.get(marker("g")).lastError, "AccessDeniedException");
    assert.equal(JSON.stringify(w.logs).includes("raw-text"), false);
  });
});

describe("M20-11: 일반 폐기 경로의 토큰 정리", () => {
  const adapterOf = (w) => adapterMod.createDynamoAdapterFactory({ client: w.ddb.client, commands, tableName: T, now: w.now, retry: { sleep: async () => {}, random: () => 0 } })("Grant");
  const seedGrant = (w, opts) => { w.seed("g", opts); w.ddb.rawDelete(T, marker("g")); };

  test("소비된 행에는 삭제를 보내지 않고, 살아 있는 토큰은 한 번에 모두 지운다", async () => {
    const w = world();
    seedGrant(w, { consumed: 250, live: 3 });
    const deletes = [];
    w.onSend = (name, input) => { if (name === "DeleteCommand") deletes.push(input); };
    assert.deepEqual(await adapterOf(w).revokeGrantRecord("g"), { cleaned: true });
    assert.equal(deletes.length, 3);
    assert.ok(deletes.every((d) => d.ConditionExpression === "attribute_not_exists(#consumed)"));
    assert.equal(w.consumedLeft("g"), 250);
    assert.equal(w.left(), 0);
  });

  test("정리 중 읽기가 실패해도 Grant 폐기는 끝나 있고 재시도 표식이 남는다", async () => {
    const w = world();
    seedGrant(w, { live: 2 });
    w.onSend = (name, input) => { if (name === "GetCommand" && input.Key.pk.startsWith("RefreshToken#")) throw denied(); };
    assert.deepEqual(await adapterOf(w).revokeGrantRecord("g"), { cleaned: false });
    assert.equal(w.get({ pk: "Grant#g" }).revoked, true);
    assert.ok(w.get(marker("g")).ttl > 0);
  });
});
