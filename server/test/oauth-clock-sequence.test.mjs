// 시계 역행을 직전 관측값과 비교하는지 확인한다(F113-m01). 시작 기준점 하나만 비교하면 100 → 110 → 109를 놓친다.
// 가짜 시계만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createClockMonitor } from "../oauth/clock-sync.mjs";

function fakeClock(startWallMs = 100_000) {
  const c = { wallMs: startWallMs, monoNs: 0n };
  return {
    deps: { now: () => c.wallMs, hrtime: () => c.monoNs },
    setWall(ms) { c.wallMs = ms; },
    advanceMono(ms) { c.monoNs += BigInt(ms) * 1_000_000n; },
  };
}

describe("직전 관측값과 비교한다: 100 → 110 → 109", () => {
  test("같은 요청 안에서 110 뒤 109로 역행하면 unknown이다", () => {
    const f = fakeClock(100_000);
    const m = createClockMonitor(f.deps);
    m.beginInvocation(); // 기준점 100
    f.setWall(110_000); f.advanceMono(10_000);
    assert.equal(m.state(), "synced", "전제: 110은 정상 관측이다");
    f.setWall(109_000);
    assert.equal(m.state(), "unknown", "직전 관측 110보다 뒤로 간 109는 거부한다");
  });

  test("요청 사이에서 110 뒤 109로 역행하면 다음 요청 시작에서 unknown이다", () => {
    const f = fakeClock(100_000);
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    f.setWall(110_000); f.advanceMono(10_000);
    assert.equal(m.state(), "synced");
    f.setWall(109_000); f.advanceMono(1_000);
    m.beginInvocation();
    assert.equal(m.state(), "unknown");
  });

  test("잠긴 뒤에는 다시 111로 가도 unknown이다", () => {
    const f = fakeClock(100_000);
    const m = createClockMonitor(f.deps);
    m.beginInvocation();
    f.setWall(110_000); f.advanceMono(10_000);
    m.state();
    f.setWall(109_000);
    assert.equal(m.state(), "unknown");
    f.setWall(111_000); f.advanceMono(2_000);
    assert.equal(m.state(), "unknown");
  });
});
