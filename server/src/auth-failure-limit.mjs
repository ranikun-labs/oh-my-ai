// 인증 실패 사전 한도 (RPL-448 Lane C 후속). Bearer 검증(저장소 읽기) 전에 IP별 실패 횟수를 본다.
//
// - 실패(잘못된 토큰으로 검증을 거쳐 401을 받은 요청)만 센다. 성공은 세지 않는다.
// - 정상 사용 한도(request-guard의 admit)와 카운터가 따로다. 인증 실패가 정상 사용 한도를 깎지 않는다.
// - 고정 1분 창, 인스턴스 메모리. 인스턴스마다 따로 센다(분산 한도가 아니다, 2차 과제).
// - NAT 뒤의 여러 사용자가 한 IP를 쓰면 한 명의 실패가 같은 IP의 요청을 막을 수 있다(알려진 트레이드오프).
export const DEFAULT_AUTH_FAILURE_PER_IP_PER_MINUTE = 20;
const WINDOW_MS = 60_000;

export function createAuthFailureLimiter({ perIpPerMinute = DEFAULT_AUTH_FAILURE_PER_IP_PER_MINUTE, now = Date.now } = {}) {
  if (!Number.isInteger(perIpPerMinute) || perIpPerMinute < 1) throw new Error("인증 실패 한도는 1 이상의 정수여야 합니다.");
  if (typeof now !== "function") throw new Error("now는 함수여야 합니다.");
  let window = { index: -1, failures: new Map() };

  function current() {
    const index = Math.floor(now() / WINDOW_MS);
    if (index !== window.index) window = { index, failures: new Map() };
    return window;
  }

  return {
    /** 이 IP가 지금 인증 실패 한도를 넘었는지. 넘었으면 저장소를 읽지 않고 429로 닫는다. */
    isLimited(sourceIp) {
      const count = current().failures.get(sourceIp ?? "") ?? 0;
      return count >= perIpPerMinute;
    },
    /** 검증이 실패한 요청을 한 번 센다. */
    recordFailure(sourceIp) {
      const w = current();
      const key = sourceIp ?? "";
      w.failures.set(key, (w.failures.get(key) ?? 0) + 1);
    },
  };
}
