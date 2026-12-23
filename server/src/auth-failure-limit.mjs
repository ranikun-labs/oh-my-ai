// 인증 실패 사전 한도 (RPL-448 Lane C 후속). Bearer 검증(저장소 읽기) 전에 IP별 실패 횟수를 본다.
//
// - 실패(잘못된 토큰으로 검증을 거쳐 401을 받은 요청)만 센다. 성공은 세지 않는다.
// - 정상 사용 한도(request-guard의 admit)와 카운터가 따로다. 인증 실패가 정상 사용 한도를 깎지 않는다.
// - 고정 1분 창, 인스턴스 메모리. 인스턴스마다 따로 센다(분산 한도가 아니다, 2차 과제).
// - NAT 뒤의 여러 사용자가 한 IP를 쓰면 한 명의 실패가 같은 IP의 요청을 막을 수 있다(알려진 트레이드오프).
// - 항목 수 상한(maxEntries)에 닿으면 처음 보는 IP는 기록만 생략하고 통과시킨다(메모리를 키우지 않는다).
//   통과해도 저장소 판정(Bearer 검증)은 그대로 거친다. 즉 인증 우회는 없고, 사전 한도만 이 창에서 적용되지 않는다(알려진 한계).
//   이 상태가 되면 창마다 한 번 로그를 남긴다(비밀값·IP 원문 없이).
// - sourceIp가 없으면 한도 초과로 본다(fail-closed). 출처를 알 수 없는 요청을 세지 않고 통과시키지 않는다.
// - 창이 바뀔 때 항목 전체를 비우므로 만료 항목은 다음 창에서 자동으로 정리된다.
export const DEFAULT_AUTH_FAILURE_PER_IP_PER_MINUTE = 20;
export const DEFAULT_AUTH_FAILURE_MAX_ENTRIES = 10_000;
const WINDOW_MS = 60_000;

export function createAuthFailureLimiter({
  perIpPerMinute = DEFAULT_AUTH_FAILURE_PER_IP_PER_MINUTE,
  maxEntries = DEFAULT_AUTH_FAILURE_MAX_ENTRIES,
  now = Date.now,
  log = (msg) => console.warn(msg),
} = {}) {
  if (!Number.isInteger(perIpPerMinute) || perIpPerMinute < 1) throw new Error("인증 실패 한도는 1 이상의 정수여야 합니다.");
  if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("항목 상한은 1 이상의 정수여야 합니다.");
  if (typeof now !== "function") throw new Error("now는 함수여야 합니다.");
  let window = { index: -1, failures: new Map() };
  let loggedWindow = -1;

  function noteSaturated(index) {
    if (loggedWindow === index) return;
    loggedWindow = index;
    log("인증 실패 카운터 상한에 도달해 처음 보는 IP는 사전 한도 기록을 생략한다(저장소 판정은 그대로 수행)");
  }

  function current() {
    const index = Math.floor(now() / WINDOW_MS);
    if (index !== window.index) window = { index, failures: new Map() };
    return window;
  }

  return {
    /** 이 IP가 지금 인증 실패 한도를 넘었는지. 넘었으면 저장소를 읽지 않고 429로 닫는다. */
    isLimited(sourceIp) {
      if (typeof sourceIp !== "string" || sourceIp === "") return true; // 출처 없음: fail-closed
      const w = current();
      if (!w.failures.has(sourceIp) && w.failures.size >= maxEntries) { noteSaturated(w.index); return false; } // 상한 도달: 기록만 생략하고 통과(검증은 그대로)
      return (w.failures.get(sourceIp) ?? 0) >= perIpPerMinute;
    },
    /** 검증이 실패한 요청을 한 번 센다. */
    recordFailure(sourceIp) {
      if (typeof sourceIp !== "string" || sourceIp === "") return;
      const w = current();
      if (!w.failures.has(sourceIp) && w.failures.size >= maxEntries) { noteSaturated(w.index); return; }
      w.failures.set(sourceIp, (w.failures.get(sourceIp) ?? 0) + 1);
    },
  };
}
