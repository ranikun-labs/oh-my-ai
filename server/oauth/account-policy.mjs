// 계정 상태 판정 한 곳 (RPL-448 2차 P0, 계약 PR 93 §3.5·§3.10). MCP access 검증, refresh, code 교환, AS 세션 재사용이 모두 이 함수를 쓴다.
//
// 판정 (순서대로, 하나라도 실패하면 거부):
//   1. accountStatus(계약 §17.2.a 속성 이름) = ACTIVE 가 아니면 거부한다(탈퇴 WITHDRAWN·정지 SUSPENDED 포함). 행이 없으면(null/undefined) 거부한다.
//   2. devAiAccess 는 정확히 "GRANTED" 여야 한다. 없음·null·REVOKED·소문자 granted·빈 값 모두 거부한다(fail-closed).
//   3. MCP 차단 시각은 mcpRevokedAfter 하나만 본다. 값이 있으면 발급 시각 > mcpRevokedAfter 이어야 한다(같은 시각 포함 거부).
//      값이 없으면 차단 사유가 아니다. revokedAfter(로그아웃 등 다른 용도)는 MCP 판정에 쓰지 않는다(C1, T58).
// - 차단 시각 값이 숫자가 아니면 거부한다(fail-closed).
// - 이 파일은 저장소를 읽지 않는다. 호출자가 읽은 계정 상태만 받는다.

export const ACCOUNT_ACTIVE = "ACTIVE";
export const DEV_AI_GRANTED = "GRANTED";

/**
 * @param {object|undefined|null} status 계정 상태 레코드
 * @param {object} options
 * @param {number} options.at 토큰 발급 시각(access/refresh: iat·iiat, 로그인 세션: loginTs), epoch 초
 * @param {boolean} [options.stateOnly=false] true면 상태(ACTIVE·GRANTED)만 보고 mcpRevokedAfter 비교를 생략한다(핸드오프 소비).
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function judgeAccount(status, { at, stateOnly = false } = {}) {
  if (!status || typeof status !== "object") return { ok: false, reason: "account_not_active" };
  if (status.accountStatus !== ACCOUNT_ACTIVE) return { ok: false, reason: "account_not_active" }; // 탈퇴(WITHDRAWN) 포함

  if (status.devAiAccess !== DEV_AI_GRANTED) return { ok: false, reason: "dev_ai_access_not_granted" }; // 없음·null·기타 값 모두 거부

  // stateOnly: 계정 상태만 본다(핸드오프 소비처럼 발급 시각이 없는 판정). mcpRevokedAfter 비교는 생략한다.
  //   재부여된 계정은 mcpRevokedAfter가 남아 있으므로, 소비 판정에 이 비교를 넣으면 영구 거부가 된다(T57).
  const cutoff = stateOnly ? undefined : status.mcpRevokedAfter;
  if (cutoff !== undefined && cutoff !== null) {
    if (typeof cutoff !== "number") return { ok: false, reason: "bad_revoked_after" };
    if (typeof at !== "number") return { ok: false, reason: "no_issued_at" };
    if (!(at > cutoff)) return { ok: false, reason: "revoked_by_account" };
  }
  return { ok: true };
}
