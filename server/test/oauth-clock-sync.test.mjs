// OAuth Lambda 시계 판독 테스트 (계약 O-2 = 10초). 가짜 시계만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createClockMonitor } from "../oauth/clock-sync.mjs";

function fakeClock() {
  const c = { wallMs: 1_000_000, monoNs: 0n };
  return {
    c,
    deps: { now: () => c.wallMs, hrtime: () => c.monoNs },
    advance(wallMs, monoMs = wallMs) { c.wallMs += wallMs; c.monoNs += BigInt(monoMs) * 1_000_000n; },
  };
}

describe("정상 구간은 synced다", () => {
  test("기준점 뒤 벽시계와 monotonic이 같이 가면 synced", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    f.advance(5000);
    assert.equal(m.state(), "synced");
  });

  test("요청 시작 전에 판독하면 unknown이다(기준점 없음)", () => {
    const m = createClockMonitor(fakeClock().deps);
    assert.equal(m.state(), "unknown");
  });
});

describe("벽시계 역행과 불연속은 unknown이고 프로세스 동안 잠긴다", () => {
  test("다음 요청의 벽시계가 이전보다 뒤로 가면 unknown", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    f.advance(1000);
    m.beginInvocation();
    f.c.wallMs -= 50_000; // 역행
    m.beginInvocation();
    assert.equal(m.state(), "unknown");
  });

  test("한 요청 안에서 벽시계가 monotonic보다 10초 넘게 앞서면 unknown", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    f.c.wallMs += 20_000; // 벽시계만 20초 점프, monotonic은 그대로
    assert.equal(m.state(), "unknown");
  });

  test("경계: 차이가 정확히 10초면 synced, 10초 + 1ms면 unknown", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    f.c.wallMs += 10_000;
    assert.equal(m.state(), "synced");
    f.c.wallMs += 1;
    assert.equal(m.state(), "unknown");
  });

  test("잠긴 뒤에는 시계가 다시 맞아 보여도 unknown이다", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    f.c.wallMs += 20_000;
    assert.equal(m.state(), "unknown");
    f.c.wallMs -= 20_000;
    f.c.monoNs = 0n;
    m.beginInvocation();
    assert.equal(m.state(), "unknown");
  });
});

describe("보조 Date 헤더 비교는 차이가 10초를 넘을 때만 unknown이다", () => {
  test("헤더 차이가 10초 이내면 영향 없음", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    m.observeDateHeader(new Date(f.c.wallMs + 9_000).toUTCString());
    assert.equal(m.state(), "synced");
  });

  test("헤더 차이가 10초를 넘으면 unknown", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    m.observeDateHeader(new Date(f.c.wallMs + 15_000).toUTCString());
    assert.equal(m.state(), "unknown");
  });

  test("헤더가 없으면(호출하지 않으면) 판정에 영향이 없다", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    f.advance(1000);
    assert.equal(m.state(), "synced");
  });

  test("해석할 수 없는 헤더는 무시한다", () => {
    const f = fakeClock();
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    m.observeDateHeader("not a date");
    assert.equal(m.state(), "synced");
  });
});

describe("판독이 잠기면 고정 이벤트와 이유만 인스턴스당 한 번 남긴다", () => {
  const recorded = (deps) => {
    const logs = [];
    return { logs, m: createClockMonitor({ ...deps, log: (rec) => logs.push(rec) }) };
  };
  const only = (reason) => [{ level: "error", event: "oauth_clock_unknown", reason }];

  test("역행", () => {
    const f = fakeClock();
    const { logs, m } = recorded(f.deps);
    m.beginInvocation();
    f.advance(-1, 0);
    m.state(); m.state(); m.beginInvocation(); m.state();
    assert.deepEqual(logs, only("reversed"));
  });

  test("요청 사이 역행", () => {
    const f = fakeClock();
    const { logs, m } = recorded(f.deps);
    m.beginInvocation();
    f.advance(-1, 0);
    m.beginInvocation(); m.beginInvocation();
    assert.deepEqual(logs, only("reversed"));
  });

  test("불연속(Date 헤더 차이 포함)", () => {
    for (const spoil of [(f) => f.advance(20_000, 0), (f, m) => m.observeDateHeader(new Date(f.c.wallMs + 15_000).toUTCString())]) {
      const f = fakeClock();
      const { logs, m } = recorded(f.deps);
      m.beginInvocation();
      spoil(f, m);
      m.state(); m.state();
      assert.deepEqual(logs, only("discontinuity"));
    }
  });

  test("판독 오류: 던지는 동작은 그대로이고 원문은 남기지 않는다", () => {
    const f = fakeClock();
    let bad = false;
    const { logs, m } = recorded({ now: () => { if (bad) throw new Error("raw detail"); return f.c.wallMs; }, hrtime: f.deps.hrtime });
    m.beginInvocation();
    bad = true;
    assert.throws(() => m.state(), /raw detail/);
    assert.throws(() => m.beginInvocation(), /raw detail/);
    assert.deepEqual(logs, only("read_error"));
    bad = false;
    assert.equal(m.state(), "synced", "판독 오류는 잠그지 않는다(기존 동작)");
  });

  test("정상 구간과 기준점 없는 판독은 남기지 않는다", () => {
    const f = fakeClock();
    const { logs, m } = recorded(f.deps);
    m.state();
    m.beginInvocation();
    f.advance(5_000);
    m.state();
    assert.deepEqual(logs, []);
  });

  test("기록이 실패해도 판정은 그대로다", () => {
    const f = fakeClock();
    const m = createClockMonitor({ ...f.deps, log: () => { throw new Error("log failed"); } });
    m.beginInvocation();
    f.advance(20_000, 0);
    assert.equal(m.state(), "unknown");
  });
});
