// 계정 상태 판정 한 곳 (RPL-448 Lane C 후속). MCP access 검증, refresh, code 교환이 모두 이 함수를 쓴다.
//
// 판정: status=ACTIVE AND (devAiAccess가 있으면 GRANTED) AND 토큰 발급 시각 > max(revokedAfter, mcpRevokedAfter).
// - devAiAccess와 mcpRevokedAfter는 계약 PR 93에서 확정 중이다(Owner O-18). 그래서 이 값을 필수로 강제하지 않는다.
//   값이 있으면 반드시 맞아야 한다(명시적으로 GRANTED가 아닌 값은 거부). 값이 없으면 requireDevAiAccess가 켜졌을 때만 거부한다.
//   계약이 확정되면 requireDevAiAccess 기본값을 바꾸는 후속 PR에서 강제한다. TODO(O-18).
// - 차단 시각이 숫자가 아니면 거부한다(fail-closed).
// - 이 파일은 저장소를 읽지 않는다. 호출자가 읽은 계정 상태만 받는다.

export const ACCOUNT_ACTIVE = "ACTIVE";
export const DEV_AI_GRANTED = "GRANTED";

/**
 * @param {object|undefined|null} status 계정 상태 레코드
 * @param {object} options
 * @param {number} options.at 토큰 발급 시각(access/refresh: iat·iiat, 로그인 세션: loginTs), epoch 초
 * @param {boolean} [options.requireDevAiAccess=false] devAiAccess 속성을 필수로 볼지(계약 확정 전에는 false)
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function judgeAccount(status, { at, requireDevAiAccess = false } = {}) {
  if (!status || typeof status !== "object") return { ok: false, reason: "account_not_active" };
  if (status.status !== ACCOUNT_ACTIVE) return { ok: false, reason: "account_not_active" }; // 탈퇴(WITHDRAWN) 포함
  // 자격 회수 자리(TODO O-18): 회수 속성의 이름과 값은 계약 PR 93 확정 후 정한다. 지금은 명시적으로 true인 경우만 거부한다.
  if (status.eligibilityRevoked === true) return { ok: false, reason: "eligibility_revoked" };

  if (status.devAiAccess !== undefined && status.devAiAccess !== null) {
    if (status.devAiAccess !== DEV_AI_GRANTED) return { ok: false, reason: "dev_ai_access_not_granted" };
  } else if (requireDevAiAccess) {
    return { ok: false, reason: "dev_ai_access_missing" };
  }

  const cutoffs = [];
  for (const key of ["revokedAfter", "mcpRevokedAfter"]) {
    const value = status[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number") return { ok: false, reason: "bad_revoked_after" };
    cutoffs.push(value);
  }
  if (cutoffs.length > 0) {
    if (typeof at !== "number") return { ok: false, reason: "no_issued_at" };
    if (!(at > Math.max(...cutoffs))) return { ok: false, reason: "revoked_by_account" };
  }
  return { ok: true };
}
