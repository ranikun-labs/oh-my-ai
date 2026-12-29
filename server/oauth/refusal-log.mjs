// 거절 사유 로그 (고정 코드만). 인증 판정과 응답은 바꾸지 않는다.
//
// 한 줄에는 사건 이름과 사유 코드(또는 상태·경로 종류·오류 코드)만 넣는다. 토큰·해시·이메일·계정·연결·클라이언트 식별자·IP·
// 요청 원문·오류 설명문은 넣지 않는다. 사유를 구분할 수 없으면 "unknown"이다.
// 로그 쓰기가 실패해도 호출자에게 예외를 던지지 않는다(응답이 로그에 따라 바뀌면 안 된다).
// 한 요청의 거절은 상세 사유 한 줄로 끝난다. 상세 사유가 없을 때만 라이브러리 이벤트(grant.error)가 한 줄을 채운다.
import { AsyncLocalStorage } from "node:async_hooks";

export const OAUTH_TOKEN_EVENT = "oauth_token_refused";
export const MCP_TOKEN_EVENT = "mcp_token_refused";
export const HTTP_REFUSAL_EVENT = "oauth_http_refused";
export const SUPPRESSED_EVENT = "refusal_log_suppressed";

export const REFUSAL_CODES = Object.freeze([
  // /token (OAuth 서버): 상세 사유
  "refresh_expired_idle", "refresh_expired_absolute", "refresh_absent", "refresh_revoke_pending",
  "refresh_chain_revoked", "refresh_unchained_legacy", "refresh_already_used", "refresh_not_usable",
  "authorization_code_not_usable", "grant_revoked",
  // /token: 라이브러리 이벤트(grant.error)에서 온 고정 사유
  "refresh_not_found", "refresh_expired", "client_mismatch", "scope_mismatch", "resource_mismatch", "invalid_request_form",
  // 계정 판정 (OAuth·MCP 공통)
  "account_cutoff", "account_not_active", "account_access_not_granted", "account_status_invalid",
  // MCP 401
  "token_missing", "token_unknown", "token_revoked", "token_expired", "token_scope", "token_mismatch",
  "token_invalid", "grant_missing", "grant_expired", "grant_mismatch",
  "unknown",
]);

export const HTTP_ROUTES = Object.freeze(["token", "authorize", "revoke", "login_callback", "metadata", "interaction", "disconnect", "other"]);
export const OAUTH_ERROR_CODES = Object.freeze([
  "invalid_request", "invalid_client", "invalid_grant", "invalid_scope", "invalid_target", "invalid_token",
  "unauthorized_client", "unsupported_grant_type", "unsupported_response_type", "access_denied",
  "invalid_redirect_uri", "origin_not_allowed", "method_not_allowed", "payload_too_large", "server_error", "unknown",
]);

// 한도: 토큰 거절과 익명 요청을 따로 센다. 익명 요청(토큰 없음·4xx 한 줄)이 토큰 거절 한도를 먹지 않게 한다.
export const TOKEN_LINES_PER_WINDOW = 60;
export const ANON_LINES_PER_WINDOW = 30;
export const WINDOW_MS = 60_000;

const scope = new AsyncLocalStorage();
const buckets = {
  token: { start: 0, count: 0, noticed: false },
  anon: { start: 0, count: 0, noticed: false },
};

/** 요청 하나의 범위를 연다. 상세 사유가 이 범위 안에서 남았는지 표시한다. */
export function runRefusalScope(fn) {
  return scope.run({ emitted: false }, fn);
}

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

// 라이브러리(oidc-provider 9.16.1) 거절 문구 → 고정 사유. 정확히 일치할 때만 바꾼다. 시험이 설치된 문구와 맞는지 확인한다.
export const GRANT_ERROR_MESSAGES = Object.freeze({
  "refresh token not found": "refresh_not_found",
  "refresh token already used": "refresh_already_used",
  "refresh token is expired": "refresh_expired",
  "client mismatch": "client_mismatch",
  "no requested scope is granted": "scope_mismatch",
  "resource indicator is missing, or unknown": "resource_mismatch",
  "no requested scope is granted for the selected resource": "resource_mismatch",
});

/** grant.error의 오류 객체에서 고정 사유를 고른다. 표에 없으면 unknown이다. */
export function grantErrorReasonCode(err) {
  // oidc-provider는 거절 문구를 error_detail에 두고, message에는 오류 코드(invalid_grant 등)만 둔다.
  const msg = err && typeof err.error_detail === "string" ? err.error_detail : "";
  if (Object.prototype.hasOwnProperty.call(GRANT_ERROR_MESSAGES, msg)) return GRANT_ERROR_MESSAGES[msg];
  if (err && err.error === "invalid_request") return "invalid_request_form";
  return "unknown";
}

/**
 * 사유 한 줄을 남긴다. 실패해도 던지지 않는다.
 * @param {string} event OAUTH_TOKEN_EVENT 또는 MCP_TOKEN_EVENT
 * @param {string} code REFUSAL_CODES 안의 값. 아니면 "unknown"으로 바꾼다.
 */
export function logRefusal(event, code, opts = {}) {
  try {
    const reason = REFUSAL_CODES.includes(code) ? code : "unknown";
    const st = scope.getStore();
    if (st) st.emitted = true;
    const bucket = reason === "token_missing" ? "anon" : "token";
    emitRefusal({ level: "info", event, reason }, bucket, opts);
  } catch {
    // 로그 실패가 응답을 바꾸지 않는다.
  }
}

/** 라이브러리 거절 이벤트 처리기. 이 요청에 상세 사유가 이미 있으면 아무것도 쓰지 않는다. */
export function onGrantError(ctx, err, opts = {}) {
  try {
    const st = scope.getStore();
    if (st && st.emitted) return;
    logRefusal(OAUTH_TOKEN_EVENT, grantErrorReasonCode(err), opts);
  } catch {
    // 이벤트 처리 실패가 응답을 바꾸지 않는다.
  }
}

/** 인스턴스 공통 상한(종류별)을 거쳐 표준 오류로 한 줄 쓴다. 창이 넘어가면 생략 표시를 다시 쓴다. */
function emitRefusal(rec, bucket, opts = {}) {
  // 표준 출력은 응답 채널로 남긴다. 사유 줄은 표준 오류로 쓴다(CloudWatch에는 같이 남는다).
  const log = opts.log ?? ((r) => console.error(JSON.stringify(r)));
  const now = opts.now ?? (() => Date.now());
  const t = now();
  const b = buckets[bucket];
  if (t - b.start >= WINDOW_MS || t < b.start) {
    b.start = t;
    b.count = 0;
    b.noticed = false;
  }
  const limit = bucket === "anon" ? ANON_LINES_PER_WINDOW : TOKEN_LINES_PER_WINDOW;
  if (b.count >= limit) {
    if (!b.noticed) {
      b.noticed = true;
      log({ level: "info", event: SUPPRESSED_EVENT, kind: bucket });
    }
    return;
  }
  b.count += 1;
  log(rec);
}

/** 경로 종류(고정 목록). 경로 원문은 로그에 넣지 않는다. */
export function httpRouteKind(path, loginCallbackPath) {
  if (typeof loginCallbackPath === "string" && loginCallbackPath !== "" && path === loginCallbackPath) return "login_callback";
  if (path === "/token") return "token";
  if (path === "/authorize") return "authorize";
  if (path === "/revoke") return "revoke";
  if (path === "/.well-known/oauth-protected-resource" || String(path).startsWith("/.well-known/")) return "metadata";
  if (String(path).startsWith("/interaction")) return "interaction";
  if (String(path).startsWith("/disconnect")) return "disconnect";
  return "other";
}

/** 응답 본문에서 OAuth 오류 코드만 꺼낸다. 설명문은 읽지 않는다. 고정 목록에 없으면 unknown이다. */
export function oauthErrorCode(body) {
  if (typeof body !== "string" || body.length === 0 || body.length > 8192) return "unknown";
  try {
    const parsed = JSON.parse(body);
    const code = parsed && typeof parsed === "object" ? parsed.error : undefined;
    return typeof code === "string" && OAUTH_ERROR_CODES.includes(code) ? code : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * 4xx 응답 한 줄. 상태 코드가 400~499가 아니면 아무것도 남기지 않는다. 실패해도 던지지 않는다.
 * 한 줄 형식: { level, event, status, route, error }. 토큰·식별자·경로 원문·설명문은 없다.
 */
export function logHttpRefusal(status, path, body, opts = {}) {
  try {
    if (!Number.isInteger(status) || status < 400 || status > 499) return;
    const rec = {
      level: "info", event: HTTP_REFUSAL_EVENT, status,
      route: httpRouteKind(path, opts.loginCallbackPath), error: oauthErrorCode(body),
    };
    emitRefusal(rec, "anon", opts);
  } catch {
    // 로그 실패가 응답을 바꾸지 않는다.
  }
}

/** 시험용: 창과 범위 상태를 비운다. 운영 코드는 쓰지 않는다. */
export function resetRefusalWindowForTest() {
  for (const b of Object.values(buckets)) {
    b.start = 0;
    b.count = 0;
    b.noticed = false;
  }
}
