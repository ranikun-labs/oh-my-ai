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
import { isLoadedProviderKeys } from "./keys.mjs";

export const MCP_SCOPE = "mcp:read";
export const ALLOWED_CLIENT_SCOPES = Object.freeze([MCP_SCOPE]);
export const REFRESH_IDLE_SECONDS = 30 * 24 * 60 * 60; // 유휴 30일(§4.7 a)
export const REFRESH_ABSOLUTE_SECONDS = 90 * 24 * 60 * 60; // 절대 90일, iiat 기준

/**
 * 클라이언트 메타데이터 정규화. 정적 등록과 CIMD(동적 메타데이터)가 이 함수를 함께 쓴다(g).
 * - scope는 MCP_SCOPE 부분집합만 허용한다. 생략하면 MCP_SCOPE로 채운다(scope 검사 우회 방지, F1).
 * - openid가 들어 있으면 거부한다. ID Token 서명 설정은 ES256만 허용한다.
 */
export function normalizeClientMetadata(meta) {
  if (!meta || typeof meta !== "object" || typeof meta.client_id !== "string" || meta.client_id === "") {
    throw new Error("클라이언트 메타데이터에 client_id가 없다");
  }
  const text = meta.scope === undefined ? "" : String(meta.scope).trim();
  const scopes = text === "" ? [MCP_SCOPE] : text.split(/\s+/);
  if (scopes.some((s) => !ALLOWED_CLIENT_SCOPES.includes(s))) throw new Error("클라이언트 메타데이터에 허용되지 않은 scope가 있다");
  if (meta.id_token_signed_response_alg !== undefined && meta.id_token_signed_response_alg !== "ES256") {
    throw new Error("ID Token 서명 설정은 ES256 외에는 허용하지 않는다");
  }
  if (!Array.isArray(meta.redirect_uris) || meta.redirect_uris.length === 0) throw new Error("클라이언트 메타데이터에 redirect_uris가 없다");
  if (!meta.redirect_uris.every(isAllowedRedirectUri)) throw new Error("클라이언트 메타데이터에 허용되지 않은 redirect_uri가 있다");
  // 루프백 URI가 있으면 native로 등록한다. oidc-provider는 native 클라이언트의 루프백 URI에서만 포트를 무시한다.
  const loopback = meta.redirect_uris.some(isLoopbackRedirectUri);
  return {
    ...meta,
    scope: MCP_SCOPE,
    id_token_signed_response_alg: "ES256",
    ...(loopback ? { application_type: "native" } : {}),
  };
}

// redirect_uri 허용 목록 (RPL-448 §4). 이 밖의 URI는 등록도 인가 요청도 거부한다.
//   - Claude 콜백: 정확히 일치해야 한다.
//   - 루프백: http, 호스트 127.0.0.1·localhost·[::1], 포트는 무시(oidc-provider native 규칙), 경로·쿼리는 등록 값과 같아야 한다.
export const CLAUDE_CALLBACK_URI = "https://claude.ai/api/mcp/auth_callback";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function isLoopbackRedirectUri(uri) {
  if (typeof uri !== "string") return false;
  let url;
  try { url = new URL(uri); } catch { return false; }
  return url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname)
    && url.username === "" && url.password === "" && url.hash === "";
}

export function isAllowedRedirectUri(uri) {
  return uri === CLAUDE_CALLBACK_URI || isLoopbackRedirectUri(uri);
}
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
export function createProviderConfig({ clients, resourceId, keys, adapter, consent, accountStore, lifetimes = {}, now = () => Math.floor(Date.now() / 1000) }) {
  if (!Array.isArray(clients) || clients.length === 0) throw new Error("클라이언트 등록이 없다");
  if (!Array.isArray(clients) || clients.length === 0) throw new Error("클라이언트 등록이 없다");
  const normalized = clients.map(normalizeClientMetadata);
  if (!isLoadedProviderKeys(keys)) throw new Error("Provider 키는 loadProviderKeys를 거친 값이어야 한다(로더 우회 금지)");
  if (typeof adapter !== "function") throw new Error("어댑터 팩토리가 없다");
  if (!consent || typeof consent.hasExplicitConsent !== "function") throw new Error("동의 저장소 주입이 없다");
  if (!accountStore || typeof accountStore.getAccountStatus !== "function") throw new Error("계정 상태 저장소 주입이 없다");

  const accessTokenTTL = lifetimes.accessTokenTTL ?? 30 * 60;
  const refreshTokenTTL = lifetimes.refreshTokenTTL ?? 90 * DAY; // 절대 수명 상한(§4.7). 유휴 30일 판정은 verify 쪽이 아니라 후속 PR (NOT_RUN).
  const grantTTL = lifetimes.grantTTL ?? 90 * DAY;

  return {
    clients: normalized,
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
    // 계정·세션·토큰 시각 검사. 실패한 경우 grant를 폐기하거나 계정을 거부한다.
    //   - source(code·RT): 발급 시각(iiat ?? iat)이 mcpRevokedAfter 이하이면 폐기(F2). RT는 유휴 30일·절대 90일도 검사(a).
    //   - source 없음(/auth 세션 재사용): ctx.oidc.session.loginTs를 mcpRevokedAfter와 비교한다(f).
    //   - 계정이 ACTIVE가 아니면 거부한다. source가 있으면 grant도 폐기한다.
    findAccount: async (ctx, accountId, source) => {
      const status = await accountStore.getAccountStatus(accountId);
      const active = status?.status === "ACTIVE";
      const revokedAfter = status?.mcpRevokedAfter;
      const hasRevokedAfter = revokedAfter !== undefined && revokedAfter !== null;
      const t = now();
      if (source !== undefined && source !== null) {
        const issued = source.iiat ?? source.iat;
        const isRefresh = typeof source.iiat === "number";
        const staleByRevocation = hasRevokedAfter
          && (typeof revokedAfter !== "number" || !(typeof issued === "number" && issued > revokedAfter));
        const idleExpired = isRefresh && typeof source.iat === "number" && t - source.iat > REFRESH_IDLE_SECONDS;
        const absoluteExpired = isRefresh && typeof source.iiat === "number" && t - source.iiat > REFRESH_ABSOLUTE_SECONDS;
        if (!active || staleByRevocation || idleExpired || absoluteExpired) {
          if (source.grantId) await adapter("Grant").revokeByGrantId(source.grantId);
          if (!active) return undefined;
          throw new errors.InvalidGrant({ detail: "토큰 수명 또는 차단 이전 발급 검사에 걸렸다" });
        }
      } else {
        if (!active) return undefined;
        const loginTs = ctx?.oidc?.session?.loginTs;
        if (hasRevokedAfter && (typeof revokedAfter !== "number" || !(typeof loginTs === "number" && loginTs > revokedAfter))) {
          return undefined; // 로그인 시각이 차단 이전이면 세션 재사용을 거부한다
        }
      }
      if (!active) return undefined;
      return { accountId, claims: async () => ({}) };
    },
    // 엔드포인트 경로: 인가는 /authorize (계약 §4.6). 토큰은 /token, 폐기는 /revoke 경로를 예약한다(기능은 아래에서 끔).
    routes: { authorization: "/authorize", token: "/token", revocation: "/revoke" },
    features: {
      // client_id_metadata_document_supported 광고용. CIMD 클라이언트는 아직 받지 않는다(fail closed).
      // allowFetch를 막아 외부 URL을 가져가지 않는다(SSRF 방지). 실제 CIMD 수용은 후속 PR (NOT_RUN).
      clientIdMetadataDocument: {
        enabled: true,
        allowFetch: async () => false,
        allowClient: async () => false,
      },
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
