// oidc-provider 설정 (RPL-448, 계약 §4.6·§4.7). 라이브러리 기본값에 기대지 않고 필요한 것만 명시한다.
//
// 고정 사항 (MUST):
//   - MCP access 토큰은 Opaque (resource server 정보 accessTokenFormat = opaque). JWT 형식 access 토큰을 쓰지 않는다.
//   - ID Token 미발급: scope 허용목록에 openid가 없다. 클라이언트 등록에도 openid를 허용하지 않는다(검사).
//   - 서명 경로 비활성: introspection·userinfo·revocation 끔. 기동용 Provider 키는 토큰 서명에 쓰지 않는다.
//   - refresh 발급은 서버 정책(issueRefreshToken)으로만 한다. 클라이언트 prompt=consent에 기대지 않는다.
//     조건: 클라이언트 grant_types에 refresh_token, grant에 mcp:read, 그리고 명시 동의 기록(consent.hasExplicitConsent)이 있을 것.
//     동의 저장소가 없거나 조회가 실패하면 발급하지 않는다(fail-closed, §4.7 (4)).
//   - refresh 회전 상시 적용(rotateRefreshToken). grace 없음(DEC-105).
//   - 개발용 대화형 로그인(devInteractions)은 끈다. 로그인·동의 화면은 이 PR 범위 밖(§10.2)이다.
//
// 수명(ttl)은 기본값을 두지 않는다. 호출자가 정책 값을 넣는다. 기본은 계약 §4.2 가 정한 값만 쓴다(RT 절대 90일).
import { errors } from "oidc-provider";

export const MCP_SCOPE = "mcp:read";
export const ALLOWED_CLIENT_SCOPES = Object.freeze([MCP_SCOPE]);
const DAY = 24 * 60 * 60;

/**
 * @param {object} options
 * @param {Array<object>} options.clients 정적 클라이언트 등록 목록 (CIMD는 이 PR 범위 밖, NOT_RUN)
 * @param {string} options.resourceId MCP 리소스 식별자(aud)
 * @param {{jwks: object, cookieKeys: string[]}} options.keys loadProviderKeys 결과
 * @param {Function} options.adapter adapterFor(model) 팩토리
 * @param {{hasExplicitConsent: (args: {clientId: string, accountId: string, grantId: string}) => Promise<boolean>}} options.consent 명시 동의 저장소(주입)
 * @param {{accessTokenTTL?: number, refreshTokenTTL?: number, grantTTL?: number}} [options.lifetimes]
 */
export function createProviderConfig({ clients, resourceId, keys, adapter, consent, accountStore, lifetimes = {} }) {
  if (!Array.isArray(clients) || clients.length === 0) throw new Error("클라이언트 등록이 없다");
  // 허용목록 방식(F1): 클라이언트 scope는 MCP_SCOPE의 부분집합이어야 한다.
  // scope를 생략하면 oidc-provider가 scope 검사를 건너뛰므로(openid 우회), 생략은 MCP_SCOPE로 채운다.
  for (const client of clients) {
    const text = client.scope === undefined ? "" : String(client.scope).trim();
    const scopes = text === "" ? [MCP_SCOPE] : text.split(/\s+/);
    if (scopes.some((s) => !ALLOWED_CLIENT_SCOPES.includes(s))) throw new Error("클라이언트 등록에 허용되지 않은 scope가 있다");
    // oidc-provider는 클라이언트 메타데이터 검증에서 id_token_signed_response_alg가 ES256이어야 한다(라이브러리 검증, 실측).
    // ID Token은 openid를 허용하지 않으므로 실제로 서명되지 않는다. 다른 값은 거부한다.
    if (client.id_token_signed_response_alg !== undefined && client.id_token_signed_response_alg !== "ES256") {
      throw new Error("ID Token 서명 설정은 ES256 외에는 허용하지 않는다");
    }
  }
  if (!keys?.jwks || !Array.isArray(keys.cookieKeys) || keys.cookieKeys.length === 0) throw new Error("기동 키가 없다");
  if (typeof adapter !== "function") throw new Error("어댑터 팩토리가 없다");
  if (!consent || typeof consent.hasExplicitConsent !== "function") throw new Error("동의 저장소 주입이 없다");
  if (!accountStore || typeof accountStore.getAccountStatus !== "function") throw new Error("계정 상태 저장소 주입이 없다");

  const accessTokenTTL = lifetimes.accessTokenTTL ?? 30 * 60;
  const refreshTokenTTL = lifetimes.refreshTokenTTL ?? 90 * DAY; // 절대 수명 상한(§4.7). 유휴 30일 판정은 verify 쪽이 아니라 후속 PR (NOT_RUN).
  const grantTTL = lifetimes.grantTTL ?? 90 * DAY;

  return {
    clients: clients.map((c) => ({ ...c, scope: MCP_SCOPE, id_token_signed_response_alg: "ES256" })),
    adapter,
    jwks: keys.jwks,
    cookies: {
      keys: keys.cookieKeys,
      long: { httpOnly: true, sameSite: "lax", secure: true, signed: true },
      short: { httpOnly: true, sameSite: "lax", secure: true, signed: true },
    },
    scopes: [MCP_SCOPE],
    claims: {},
    responseTypes: ["code"],
    pkce: { required: () => true, methods: ["S256"] },
    clientBasedCORS: () => false,
    // 발급 시점 확인(code 교환·refresh 공통, oidc-provider의 findAccount 호출 지점).
    // source가 있으면 그 토큰/code의 발급 시각(iiat ?? iat)을 mcpRevokedAfter와 비교한다(F2, §3.5).
    // 차단 상태이거나 차단 이전 발급이면 grant 전체를 폐기하고 invalid_grant로 끝낸다. 조회 실패는 예외로 전파한다.
    findAccount: async (ctx, accountId, source) => {
      const status = await accountStore.getAccountStatus(accountId);
      const active = status?.status === "ACTIVE";
      if (source !== undefined && source !== null) {
        const issued = source.iiat ?? source.iat;
        const revokedAfter = status?.mcpRevokedAfter;
        const hasRevokedAfter = revokedAfter !== undefined && revokedAfter !== null;
        const staleByRevocation = hasRevokedAfter
          && (typeof revokedAfter !== "number" || !(typeof issued === "number" && issued > revokedAfter));
        if (!active || staleByRevocation) {
          if (source.grantId) await adapter("Grant").revokeByGrantId(source.grantId);
          if (!active) return undefined;
          throw new errors.InvalidGrant({ detail: "차단 이전에 발급된 토큰이다" });
        }
      }
      if (!active) return undefined;
      return { accountId, claims: async () => ({}) };
    },
    features: {
      devInteractions: { enabled: false },
      introspection: { enabled: false },
      userinfo: { enabled: false },
      revocation: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => undefined,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (ctx, indicator) => {
          if (indicator !== resourceId) throw new errors.InvalidTarget();
          return { scope: MCP_SCOPE, audience: resourceId, accessTokenFormat: "opaque", accessTokenTTL };
        },
      },
    },
    ttl: {
      AccessToken: accessTokenTTL,
      AuthorizationCode: 60,
      RefreshToken: refreshTokenTTL,
      Grant: grantTTL,
      Session: DAY,
      Interaction: 3600,
    },
    rotateRefreshToken: () => true,
    issueRefreshToken: async (ctx, client, source) => {
      const scopes = source?.scopes instanceof Set ? [...source.scopes] : String(source?.scope ?? "").split(/\s+/);
      if (!client.grantTypeAllowed("refresh_token")) return false;
      if (!scopes.includes(MCP_SCOPE)) return false;
      try {
        return (await consent.hasExplicitConsent({
          clientId: client.clientId,
          accountId: source?.accountId,
          grantId: source?.grantId,
        })) === true;
      } catch {
        return false;
      }
    },
  };
}
