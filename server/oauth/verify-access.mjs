// MCP 리소스 서버의 Opaque access 토큰 검증 (RPL-448, 계약 §4.7 "검증 순서", §3.5, DEC-104).
//
// 요청마다 아래 순서로 검사하고, 하나라도 실패하면 거부한다. 저장소 조회가 실패하면 503으로 닫는다(fail-closed, "없음"으로 보지 않는다).
//   1. 원문을 sha256으로 해시해 토큰 레코드를 ConsistentRead로 조회. 없으면 401.
//   2. kind = mcp-access, resource(aud) = 자기 식별자, scope 충족, expiresAt > 서버 시계, 폐기 표시 없음. 아니면 401.
//   3. grant 레코드를 ConsistentRead로 조회. 존재하고, 폐기되지 않았고, clientId·accountId가 토큰과 같고, expiresAt > 서버 시계.
//   4. account_status 를 ConsistentRead로 조회. status = ACTIVE 이고 issuedAt > mcpRevokedAfter.
//
// 캐시·비정규화는 하지 않는다(요청당 조회 3회, §4.7). 만료는 서버 시계로만 판정하고 TTL 삭제 여부로 판정하지 않는다.
// 원문 토큰·저장소 오류 내용은 응답·로그에 넣지 않는다.
import crypto from "node:crypto";
import { judgeAccount, ACCOUNT_ACTIVE as ACCOUNT_ACTIVE_STATUS } from "./account-policy.mjs";

export const MCP_KIND = "mcp-access";
export const ACCOUNT_ACTIVE = ACCOUNT_ACTIVE_STATUS;

/**
 * @param {object} options
 * @param {{getAccessRecord: Function, getGrant: Function, getAccountStatus: Function}} options.store 읽기 전용 저장소
 * @param {string} options.resourceId 이 리소스 서버의 식별자(aud)
 * @param {string} options.requiredScope 요구 scope (예: mcp:read)
 * @param {() => number} [options.now] 서버 시계 (epoch 초)
 * @param {(detail: {reason: string, grantIdHash: string|null, at: number}) => void} [options.onRevokedRefusal]
 *   폐기 표식 거부(revoked·grant_revoked)를 알린다. 거부 결정을 바꾸지 않으며, 던져도 무시한다(refusal-log.mjs).
 * @returns {(rawToken: string) => Promise<{ok: true, accountId: string, clientId: string, grantId: string, scope: string} | {ok: false, status: 401|503, reason: string}>}
 */
export function createAccessVerifier({ store, resourceId, requiredScope, now = () => Math.floor(Date.now() / 1000), onRevokedRefusal = null }) {
  if (!store || typeof store.getAccessRecord !== "function" || typeof store.getGrant !== "function" || typeof store.getAccountStatus !== "function") {
    throw new Error("검증기 저장소 주입이 없다");
  }
  if (typeof resourceId !== "string" || resourceId === "") throw new Error("resourceId가 없다");
  if (typeof requiredScope !== "string" || requiredScope === "") throw new Error("requiredScope가 없다");

  const deny = (reason) => ({ ok: false, status: 401, reason });
  const unavailable = () => ({ ok: false, status: 503, reason: "store_unavailable" });
  // 기록용 상관값: 기존 grantIdHash와 같은 sha256 hex. 원문 grant id·토큰은 밖으로 내보내지 않는다.
  const reportRevoked = (reason, grantId, at) => {
    if (typeof onRevokedRefusal !== "function") return;
    try {
      const grantIdHash = typeof grantId === "string" && grantId !== "" ? crypto.createHash("sha256").update(grantId, "utf8").digest("hex") : null;
      onRevokedRefusal({ reason, grantIdHash, at });
    } catch {
      // 기록 실패는 거부 결정을 바꾸지 않는다.
    }
  };

  return async function verifyAccessToken(rawToken) {
    if (typeof rawToken !== "string" || rawToken === "") return deny("no_token");
    const accessHash = crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
    const t = now();

    // 1. 토큰 레코드
    let rec;
    try {
      rec = await store.getAccessRecord(accessHash);
    } catch {
      return unavailable();
    }
    if (!rec) return deny("unknown_token");

    // 2. 토큰 자체의 속성
    if (rec.kind !== MCP_KIND) return deny("wrong_kind");
    if (rec.resource !== resourceId) return deny("wrong_resource");
    if (!scopeIncludes(rec.scope, requiredScope)) return deny("insufficient_scope");
    if (rec.revoked === true) { reportRevoked("revoked", rec.grantId, t); return deny("revoked"); }
    if (!(typeof rec.expiresAt === "number" && rec.expiresAt > t)) return deny("expired");

    // 3. grant
    let grant;
    try {
      grant = await store.getGrant(rec.grantId);
    } catch {
      return unavailable();
    }
    if (!grant) return deny("grant_missing");
    if (grant.revoked === true) { reportRevoked("grant_revoked", rec.grantId, t); return deny("grant_revoked"); }
    if (grant.clientId !== rec.clientId || grant.accountId !== rec.accountId) return deny("grant_mismatch");
    if (!(typeof grant.expiresAt === "number" && grant.expiresAt > t)) return deny("grant_expired");

    // 4. 계정 상태 (차단 이후 발급분 거부)
    let account;
    try {
      account = await store.getAccountStatus(rec.accountId);
    } catch {
      return unavailable();
    }
    if (typeof rec.issuedAt !== "number") return deny("no_issued_at");
    const verdict = judgeAccount(account, { at: rec.issuedAt });
    if (!verdict.ok) return deny(verdict.reason); // 판정 규칙은 account-policy.mjs 한 곳에 있다

    // 검증된 accountId가 비어 있으면 사용자 격리를 할 수 없으므로 허용하지 않는다.
    if (typeof rec.accountId !== "string" || rec.accountId.trim() === "") return deny("no_account_id");

    return { ok: true, accountId: rec.accountId, clientId: rec.clientId, grantId: rec.grantId, scope: rec.scope };
  };
}

function scopeIncludes(scopeText, required) {
  return typeof scopeText === "string" && scopeText.split(/\s+/).includes(required);
}
