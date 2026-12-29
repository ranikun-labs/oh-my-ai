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
import { afterSince, withoutDocumentScopes } from "./document-scopes.mjs";

export const MCP_KIND = "mcp-access";
export const ACCOUNT_ACTIVE = ACCOUNT_ACTIVE_STATUS;

/**
 * @param {object} options
 * @param {{getAccessRecord: Function, getGrant: Function, getAccountStatus: Function}} options.store 읽기 전용 저장소
 * @param {string} options.resourceId 이 리소스 서버의 식별자(aud)
 * @param {string} options.requiredScope 요구 scope (예: mcp:read)
 * @param {number|null} [options.documentScopesSince] 문서 권한 기준 시각(RPL-633, null이면 꺼짐). 꺼져 있거나, 토큰 발급이나 이 연결의 동의(grant)가 그 뒤가 아니면 결과에서 뺀다.
 * @param {(accountId: string) => boolean} [options.documentAccountAllowed] 문서 허브 허용 계정 판정(RPL-633). 기본은 아무도 허용하지 않는다(fail-closed). 목록 밖 계정의 문서 권한은 토큰이 가져도 뺀다.
 * @param {() => number} [options.now] 서버 시계 (epoch 초)
 * @returns {(rawToken: string) => Promise<{ok: true, accountId: string, clientId: string, grantId: string, scope: string} | {ok: false, status: 401|503, reason: string}>}
 */
export function createAccessVerifier({ store, resourceId, requiredScope, documentScopesSince = null, documentAccountAllowed = () => false, now = () => Math.floor(Date.now() / 1000) }) {
  if (!store || typeof store.getAccessRecord !== "function" || typeof store.getGrant !== "function" || typeof store.getAccountStatus !== "function") {
    throw new Error("검증기 저장소 주입이 없다");
  }
  if (typeof resourceId !== "string" || resourceId === "") throw new Error("resourceId가 없다");
  if (typeof requiredScope !== "string" || requiredScope === "") throw new Error("requiredScope가 없다");

  const deny = (reason) => ({ ok: false, status: 401, reason });
  const unavailable = () => ({ ok: false, status: 503, reason: "store_unavailable" });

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
    if (rec.revoked === true) return deny("revoked");
    if (!(typeof rec.expiresAt === "number" && rec.expiresAt > t)) return deny("expired");

    // 3. grant
    let grant;
    try {
      grant = await store.getGrant(rec.grantId);
    } catch {
      return unavailable();
    }
    if (!grant) return deny("grant_missing");
    if (grant.revoked === true) return deny("grant_revoked");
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

    // 토큰은 갱신으로 새로 나올 수 있으므로 발급 시각만으로는 옛 동의를 가려내지 못한다. grant의 동의 시각이 없거나 틀려도 문서 권한만 닫는다.
    // 문서 허브 허용 목록 밖 계정은 기준 시각과 상관없이 문서 권한을 뺀다(RPL-633). 판정기가 throw하면 닫는다.
    let allowed = false;
    try { allowed = documentAccountAllowed(rec.accountId) === true; } catch { allowed = false; }
    const documentsOk = allowed && afterSince(rec.issuedAt, documentScopesSince) && afterSince(grant.consentedAt, documentScopesSince);
    return { ok: true, accountId: rec.accountId, clientId: rec.clientId, grantId: rec.grantId, scope: documentsOk ? rec.scope : withoutDocumentScopes(rec.scope) };
  };
}

function scopeIncludes(scopeText, required) {
  return typeof scopeText === "string" && scopeText.split(/\s+/).includes(required);
}
