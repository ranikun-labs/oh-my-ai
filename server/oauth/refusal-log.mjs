// 거절 사유 로그 (고정 코드만). 인증 판정과 응답은 바꾸지 않는다.
//
// 한 줄에는 사건 이름과 사유 코드만 넣는다. 토큰·해시·이메일·계정·연결·클라이언트 식별자·IP·요청 본문은 넣지 않는다.
// 코드는 판정 지점에서 이미 구분되는 사유만 쓴다. 구분하지 못하면 "unknown"이다.
// 로그 쓰기가 실패해도 호출자에게 예외를 던지지 않는다(응답이 로그에 따라 바뀌면 안 된다).
// 인스턴스마다 1분에 최대 MAX_LINES_PER_WINDOW줄만 남긴다. 로그인 없이 반복되는 요청이 로그를 늘리지 못하게 하는 상한이다.

export const OAUTH_TOKEN_EVENT = "oauth_token_refused";
export const MCP_TOKEN_EVENT = "mcp_token_refused";

export const REFUSAL_CODES = Object.freeze([
  // /token (OAuth 서버)
  "refresh_expired_idle", "refresh_expired_absolute", "refresh_already_used", "refresh_absent",
  "refresh_revoke_pending", "refresh_chain_revoked", "refresh_unchained_legacy",
  "authorization_code_already_used", "grant_revoked",
  // 계정 판정 (OAuth·MCP 공통)
  "account_cutoff", "account_not_active", "account_access_not_granted", "account_status_invalid",
  // MCP 401
  "token_missing", "token_unknown", "token_revoked", "token_expired", "token_scope", "token_mismatch",
  "token_invalid", "grant_missing", "grant_expired", "grant_mismatch",
  "unknown",
]);

export const MAX_LINES_PER_WINDOW = 30;
export const WINDOW_MS = 60_000;

let windowStart = 0;
let linesInWindow = 0;

/** 계정 판정 사유(account-policy.mjs judgeAccount)를 고정 코드로 바꾼다. */
export function accountReasonCode(reason) {
  switch (reason) {
    case "account_not_active": return "account_not_active";
    case "dev_ai_access_not_granted": return "account_access_not_granted";
    case "revoked_by_account": return "account_cutoff";
    case "bad_revoked_after":
    case "no_issued_at": return "account_status_invalid";
    default: return "unknown";
  }
}

/** MCP 검증기(verify-access.mjs)의 거부 사유를 고정 코드로 바꾼다. */
export function mcpReasonCode(reason) {
  switch (reason) {
    case "no_token": return "token_missing";
    case "unknown_token": return "token_unknown";
    case "revoked": return "token_revoked";
    case "expired": return "token_expired";
    case "insufficient_scope": return "token_scope";
    case "wrong_kind":
    case "wrong_resource": return "token_mismatch";
    case "no_issued_at":
    case "no_account_id": return "token_invalid";
    case "grant_missing": return "grant_missing";
    case "grant_revoked": return "grant_revoked";
    case "grant_expired": return "grant_expired";
    case "grant_mismatch": return "grant_mismatch";
    case "account_not_active":
    case "dev_ai_access_not_granted":
    case "revoked_by_account":
    case "bad_revoked_after":
      return accountReasonCode(reason);
    default: return "unknown";
  }
}

/**
 * 사유 한 줄을 남긴다. 실패해도 던지지 않는다.
 * @param {string} event OAUTH_TOKEN_EVENT 또는 MCP_TOKEN_EVENT
 * @param {string} code REFUSAL_CODES 안의 값. 아니면 "unknown"으로 바꾼다.
 * @param {{log?: (rec: object) => void, now?: () => number}} [opts] 시험용 주입
 */
export function logRefusal(event, code, opts = {}) {
  try {
    // 표준 출력은 응답 채널로 남긴다. 사유 줄은 표준 오류로 쓴다(CloudWatch에는 같이 남는다).
    const log = opts.log ?? ((rec) => console.error(JSON.stringify(rec)));
    const now = opts.now ?? (() => Date.now());
    const reason = REFUSAL_CODES.includes(code) ? code : "unknown";
    const t = now();
    if (t - windowStart >= WINDOW_MS || t < windowStart) {
      windowStart = t;
      linesInWindow = 0;
    }
    if (linesInWindow >= MAX_LINES_PER_WINDOW) return;
    linesInWindow += 1;
    log({ level: "info", event, reason });
  } catch {
    // 로그 실패가 응답을 바꾸지 않는다.
  }
}

/** 시험용: 창 상태를 비운다. 운영 코드는 쓰지 않는다. */
export function resetRefusalWindowForTest() {
  windowStart = 0;
  linesInWindow = 0;
}
