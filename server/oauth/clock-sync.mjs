// OAuth Lambda 시계 판독 (계약 O-2 = 10초, Owner 2026-12-16: AWS 관리형 시간 기준 전제).
// "synced"의 뜻: AWS 관리형 시간 기준을 전제로, 이 호출 구간에서 벽시계 역행·벽시계와 monotonic 경과의 불일치(>10초)·
// Date 헤더 차이(>10초)가 감지되지 않았다. NTP 동기화 상태나 TTL 시계 오차 상한을 증명하지 않는다.
// 감지되면 이 인스턴스는 프로세스가 끝날 때까지 "unknown"으로 잠긴다(fail-closed). 호출자는 unknown이면 동의·발급·해제 쓰기를 거부한다.
// 추가 호출·저장소·주기적 실행은 만들지 않는다. 판독은 요청 시점의 기존 판정 직전에만 일어난다.

export const CLOCK_SKEW_LIMIT_MS = 10_000; // O-2 = 10초

/**
 * @param {{now?: () => number, hrtime?: () => bigint, log?: (rec: object) => void}} [deps] 테스트 주입용. 기본은 Date.now, process.hrtime.bigint, 표준 출력 JSON 한 줄이다.
 */
export function createClockMonitor({ now = () => Date.now(), hrtime = () => process.hrtime.bigint(), log = (rec) => console.log(JSON.stringify(rec)) } = {}) {
  let lastWall = now(); // 관측한 가장 큰 벽시계 값(역행 감지 기준)
  let inv = null; // 현재 호출 구간의 기준점 {wall, mono}. 호출 구간마다 새로 잡는다.
  let latched = false;

  let reported = false;

  // 운영자가 원인을 구분하게 고정 이벤트와 이유만 인스턴스당 한 번(처음 이유) 남긴다. 시각·계정·요청 값·오류 원문은 넣지 않는다.
  const report = (reason) => {
    if (reported) return;
    reported = true;
    try { log({ level: "error", event: "oauth_clock_unknown", reason }); } catch { /* 기록 실패가 판정을 바꾸지 않는다 */ }
  };
  const latch = (reason) => { latched = true; report(reason); };
  // 판독 오류는 그대로 던진다(호출자가 unknown으로 본다). 잠그지는 않는다.
  const read = () => {
    try { return { w: now(), m: hrtime() }; } catch (err) { report("read_error"); throw err; }
  };

  return {
    /** 요청(호출) 시작 시 한 번 부른다. 콜드 스타트 뒤 첫 요청도 여기서 기준점을 잡는다. */
    beginInvocation() {
      const { w, m } = read();
      if (w < lastWall) latch("reversed"); // 벽시계가 이전 호출보다 뒤로 갔다
      lastWall = Math.max(lastWall, w);
      inv = { wall: w, mono: m };
    },

    /** 응답 Date 헤더(예: DynamoDB)가 있을 때만 부른다. 없으면 부르지 않는다. 결과를 증명으로 쓰지 않는다. */
    observeDateHeader(dateStr) {
      const t = Date.parse(dateStr);
      if (Number.isNaN(t)) return;
      if (Math.abs(now() - t) > CLOCK_SKEW_LIMIT_MS) latch("discontinuity");
    },

    /** "synced" | "unknown". 기준점이 없거나 잠겼으면 unknown이다. */
    state() {
      if (latched || inv === null) return "unknown";
      const { w, m } = read();
      if (w < lastWall) { latch("reversed"); return "unknown"; } // 역행
      lastWall = Math.max(lastWall, w);
      const dwall = w - inv.wall;
      const dmono = Number(m - inv.mono) / 1e6; // ns → ms
      if (dwall < 0 || Math.abs(dwall - dmono) > CLOCK_SKEW_LIMIT_MS) { latch("discontinuity"); return "unknown"; } // 불연속
      return "synced";
    },
  };
}
