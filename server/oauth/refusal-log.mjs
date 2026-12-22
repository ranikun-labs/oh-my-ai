// 거부 기록 (RPL-447). 폐기 표식이 있는 연결로 온 MCP 요청의 거부와, /token 갱신 거부를 한 줄로 남긴다.
//
// 원칙
//  - 기록은 거부 결정·응답·상태 코드를 바꾸지 않는다. 기록 중 오류는 삼킨다(verify-access.mjs와 handler.mjs에서 호출한다).
//  - 기록 내용: 사건 이름, 거부 사유(아래 허용 목록 중 하나), 시각, grantIdHash(기존 비식별 상관값).
//    토큰·코드·쿠키·이메일·로그인 ID·계정·클라이언트·원문 grant id는 넣지 않는다. 새 식별자를 만들지 않는다.
//  - 기록은 "폐기 표식이 있었다"까지만 말한다. grant 레코드에는 해제·재사용 감지·계정 차단을 구분하는 표식이 없어,
//    이 기록만으로 해제 때문인지 다른 폐기 때문인지 구분하지 않는다.
//  - 폭주 방지: (grantIdHash, 사유) 쌍마다 고정 1분 창에서 한 번만 쓴다. 창이 바뀌면 항목을 비운다.
//    항목 수 상한(maxKeys)에 닿으면 새 항목은 쓰지 않는다(표본화. 기록이 무한히 늘지 않게 한다).
//  - 기본 출력은 함수 표준 출력의 JSON 한 줄이다(oauth dynamo-adapter의 revoke 재시도 기록과 같은 방식).
export const REFUSAL_EVENT = "mcp_access_refused";
export const REFUSAL_REASONS = new Set(["revoked", "grant_revoked"]);
// /token 갱신 거부. grant_revoked는 grant의 폐기 표식을 실제로 읽은 경우다.
// refresh_token_not_found는 제시된 refresh의 기록이 저장소에 없었다는 뜻뿐이다. 연결 해제는 미사용 refresh 기록을 지우므로
// 해제 뒤 갱신도 보통 이 사유가 되지만, 모르는 토큰·TTL로 지워진 토큰과 구분되지 않는다. 그래서 grantIdHash는 항상 null이다.
export const REFRESH_REFUSAL_EVENT = "token_refresh_refused";
export const REFRESH_REFUSAL_REASONS = new Set(["grant_revoked", "refresh_token_not_found"]);
const WINDOW_SECONDS = 60;

/**
 * @param {object} [options]
 * @param {(rec: object) => void} [options.write] 한 줄 기록 출력(기본: 표준 출력 JSON)
 * @param {string} [options.event] 사건 이름(상한 표시는 `<event>_sampled`)
 * @param {Set<string>} [options.reasons] 기록할 사유 허용 목록
 * @param {number} [options.maxKeys] 한 창에서 쓸 수 있는 (grantIdHash, 사유) 쌍의 상한
 * @returns {(detail: {reason: string, grantIdHash: string|null, at: number}) => void} 실패해도 던지지 않는다
 */
export const SAMPLED_EVENT = "mcp_access_refused_sampled";

export function createRefusalLogger({ write = (rec) => console.log(JSON.stringify(rec)), maxKeys = 1000, event = REFUSAL_EVENT, reasons = REFUSAL_REASONS } = {}) {
  if (typeof write !== "function") throw new Error("write는 함수여야 한다");
  if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new Error("maxKeys는 1 이상의 정수여야 한다");
  let windowIndex = -1;
  let seen = new Set();
  let overflowNoted = false;
  // 쓰기가 Promise를 돌려주면 기다리지 않고, 거부를 삼켜 unhandledRejection이 나지 않게 한다.
  const emit = (rec) => {
    const out = write(rec);
    if (out && typeof out.then === "function") out.then(undefined, () => {});
  };
  return function logRefusal(detail) {
    try {
      if (!detail || !reasons.has(detail.reason)) return;
      if (typeof detail.at !== "number" || !Number.isFinite(detail.at)) return;
      const index = Math.floor(detail.at / WINDOW_SECONDS);
      if (index !== windowIndex) { windowIndex = index; seen = new Set(); overflowNoted = false; }
      const key = `${detail.grantIdHash ?? "none"}|${detail.reason}`;
      if (seen.has(key)) return;
      if (seen.size >= maxKeys) {
        // 상한에 처음 닿은 창마다 식별자 없는 줄을 한 번 남겨, 기록이 빠졌다는 사실을 보이게 한다.
        if (!overflowNoted) {
          overflowNoted = true;
          emit({ level: "warn", event: `${event}_sampled`, reason: detail.reason, at: detail.at });
        }
        return;
      }
      seen.add(key);
      emit({ level: "warn", event, reason: detail.reason, grantIdHash: detail.grantIdHash ?? null, at: detail.at });
    } catch {
      // 기록 실패는 요청 처리에 영향을 주지 않는다. 다음 창에서 다시 쓸 수 있다.
    }
  };
}
