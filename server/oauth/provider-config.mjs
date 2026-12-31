// oidc-provider 설정 (RPL-448, 계약 §4.6·§4.7). 라이브러리 기본값에 기대지 않고 필요한 것만 명시한다.
//
// 고정 사항 (MUST):
//   - MCP access 토큰은 Opaque (resource server 정보 accessTokenFormat = opaque). JWT 형식 access 토큰을 쓰지 않는다.
//   - ID Token 미발급: scope 허용목록에 openid가 없다. 클라이언트 등록에도 openid를 허용하지 않는다(검사).
//   - 서명 경로 비활성: introspection·userinfo 끔. revocation(RFC 7009)은 켠다(토큰 destroy·grant revoke만 한다). 기동용 Provider 키는 토큰 서명에 쓰지 않는다.
//   - refresh 발급은 서버 정책(issueRefreshToken)으로만 한다. 클라이언트 prompt=consent에 기대지 않는다.
//     조건: 클라이언트 grant_types에 refresh_token, grant에 mcp:read, 그리고 명시 동의 기록(consent.hasExplicitConsent)이 있을 것.
//     동의 저장소가 없거나 조회가 실패하면 발급하지 않는다(fail-closed, §4.7 (4)).
//   - refresh 회전 상시 적용(rotateRefreshToken). grace 없음(DEC-105).
//   - 개발용 대화형 로그인(devInteractions)은 끈다. 로그인·동의 화면은 이 PR 범위 밖(§10.2)이다.
//
// 수명(ttl)은 기본값을 두지 않는다. 호출자가 정책 값을 넣는다. 기본은 계약 §4.2 가 정한 값만 쓴다(RT 절대 90일).
import { errors, interactionPolicy } from "oidc-provider";
import { isLoadedProviderKeys } from "./keys.mjs";
import { judgeAccount } from "./account-policy.mjs";
import { accountReasonCode, logRefusal, OAUTH_TOKEN_EVENT } from "./refusal-log.mjs";
import { BIND_COOKIE_NAME } from "./bind.mjs";
import { StorageUnavailableError } from "./dynamo-adapter.mjs";
import { hasDocumentScope, supportedScopes } from "./document-scopes.mjs";
import { CHATGPT_CALLBACK_URI, CLAUDE_CALLBACK_URI } from "./official-clients.mjs";

// 계정 판정이 "이 계정으로는 발급·갱신하지 않는다"로 보는 사유. 이 사유면 findAccount는 undefined를 돌려 발급을 거부한다.
// 그 밖의 거부(유휴·절대 수명, 차단 시각)는 grant를 폐기하고 invalid_grant를 던진다. 읽기 실패는 StorageUnavailableError(503)다.
// AS 세션 절대 수명(계약 §10.2 O-12): 로그인(loginTs) 시각부터 8시간. 갱신(rolling)으로 연장되지 않는다.
export const SESSION_ABSOLUTE_SECONDS = 8 * 60 * 60;

const ACCOUNT_DENIAL_REASONS = new Set(["account_not_active", "dev_ai_access_not_granted"]);

// 상호작용(로그인·동의) 수명. ttl.Interaction과 동의 묶기 만료에 같은 값을 쓴다(O472-M01).
export const CONSENT_INTERACTION_SECONDS = 3600;
export const MCP_SCOPE = "mcp:read";
export const REFRESH_IDLE_SECONDS = 30 * 24 * 60 * 60; // 유휴 30일(§4.7 a)
export const REFRESH_ABSOLUTE_SECONDS = 90 * 24 * 60 * 60; // 절대 90일, iiat 기준

/**
 * 클라이언트 메타데이터 정규화. 정적 등록과 CIMD(동적 메타데이터)가 이 함수를 함께 쓴다(g).
 * - scope는 MCP_SCOPE 부분집합만 허용한다. 생략하면 MCP_SCOPE로 채운다(scope 검사 우회 방지, F1).
 * - 문서 권한 스위치(RPL-633, 기본 꺼짐)가 켜지면 문서 권한도 등록할 수 있다. mcp:read 없는 등록은 거부한다.
 * - openid가 들어 있으면 거부한다. ID Token 서명 설정은 ES256만 허용한다.
 */
export function normalizeClientMetadata(meta, { documentScopes = false } = {}) {
  if (!meta || typeof meta !== "object" || typeof meta.client_id !== "string" || meta.client_id === "") {
    throw new Error("클라이언트 메타데이터에 client_id가 없다");
  }
  const text = meta.scope === undefined ? "" : String(meta.scope).trim();
  const scopes = text === "" ? [MCP_SCOPE] : text.split(/\s+/);
  const allowed = supportedScopes(documentScopes);
  if (!scopes.includes(MCP_SCOPE) || scopes.some((s) => !allowed.includes(s))) throw new Error("클라이언트 메타데이터에 허용되지 않은 scope가 있다");
  if (meta.id_token_signed_response_alg !== undefined && meta.id_token_signed_response_alg !== "ES256") {
    throw new Error("ID Token 서명 설정은 ES256 외에는 허용하지 않는다");
  }
  if (!Array.isArray(meta.redirect_uris) || meta.redirect_uris.length === 0) throw new Error("클라이언트 메타데이터에 redirect_uris가 없다");
  if (!meta.redirect_uris.every(isAllowedRedirectUri)) throw new Error("클라이언트 메타데이터에 허용되지 않은 redirect_uri가 있다");
  // 루프백 URI가 있으면 native로 등록한다. oidc-provider는 native 클라이언트의 루프백 URI에서만 포트를 무시한다.
  const loopback = meta.redirect_uris.some(isLoopbackRedirectUri);
  return {
    ...meta,
    scope: allowed.filter((s) => scopes.includes(s)).join(" "),
    id_token_signed_response_alg: "ES256",
    ...(loopback ? { application_type: "native" } : {}),
  };
}

// redirect_uri 허용 목록 (RPL-448 §4). 이 밖의 URI는 등록도 인가 요청도 거부한다.
//   - Claude 콜백: 정확히 일치해야 한다.
//   - 루프백: http, 호스트 127.0.0.1·localhost·[::1], 포트는 무시(oidc-provider native 규칙), 경로·쿼리는 등록 값과 같아야 한다.
//   - ChatGPT 콜백: 정확히 일치해야 한다. 두 값의 원본은 official-clients.mjs다.
export { CHATGPT_CALLBACK_URI, CLAUDE_CALLBACK_URI };
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function isLoopbackRedirectUri(uri) {
  if (typeof uri !== "string") return false;
  let url;
  try { url = new URL(uri); } catch { return false; }
  return url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname)
    && url.username === "" && url.password === "" && url.hash === "";
}

export function isAllowedRedirectUri(uri) {
  return uri === CLAUDE_CALLBACK_URI || uri === CHATGPT_CALLBACK_URI || isLoopbackRedirectUri(uri);
}
const DAY = 24 * 60 * 60;

/**
 * @param {object} options
 * @param {Array<object>} options.clients 정적 클라이언트 등록 목록
 * @param {boolean} [options.officialClients] 공식 앱 주소 등록이 켜졌는지(RPL-605). 켜지면 CIMD 지원을 알리고 토큰 인증 방식을 none으로 한정한다.
 * @param {string} options.resourceId MCP 리소스 식별자(aud)
 * @param {{jwks: object, cookieKeys: string[]}} options.keys loadProviderKeys 결과
 * @param {Function} options.adapter adapterFor(model) 팩토리
 * @param {{hasExplicitConsent: (args: {clientId: string, accountId: string, grantId: string}) => Promise<boolean>}} options.consent 명시 동의 저장소(주입)
 * @param {{accessTokenTTL?: number, refreshTokenTTL?: number, grantTTL?: number}} [options.lifetimes]
 */
/**
 * O472-R12: 기존 Grant가 있으면 oidc는 상호작용 화면(동의 단계)을 만들지 않는다. 그래서 동의 기록 삭제·8시간 초과·resource 범위 밖·해제 뒤
 * 옛 Grant로 code가 바로 나왔다(계약 §10.2 위반). 기본 consent 프롬프트에 판정 검사를 하나 더한다.
 * 판정은 consent.hasReusableConsent 한 곳(isValidConsent, 8시간 재사용 상한)이 한다. 유효하면 프롬프트를 만들지 않고 재사용한다.
 * 유효하지 않으면 consent 프롬프트를 강제하고, 동의 단계(consent-flow)가 재동의 303 또는 access_denied로 끝낸다.
 * 판정 실패(저장소 오류)는 프롬프트로 본다(fail-closed).
 */
// 로그인 신선도 기본값(초). 세션을 만든 로그인이 이보다 오래됐으면 /authorize는 반드시 Identity 로그인을 다시 거친다.
// 근거: 계정은 매번 Identity 로그인으로 정해져야 한다(공용 기기 계정 혼동 방지). 계약 L1322 (c)의 "step2 뒤 새 /authorize 한 번"은 방금 만든
// 세션을 쓰므로 이 창 안에서만 허용된다. 창이 길수록 직전 사용자의 세션이 남는 시간이 길다.
export const LOGIN_FRESH_SECONDS_DEFAULT = 300;

export function buildInteractionPolicy(consent, { loginFreshSeconds = LOGIN_FRESH_SECONDS_DEFAULT, now = () => Math.floor(Date.now() / 1000), documentScopes = false } = {}) {
  const policy = interactionPolicy.base();
  // 연결에는 mcp:read가 있어야 한다. 문서 권한만 요청하면 동의 화면으로 보내기 전에 끝낸다(RPL-633, 인증 계약 부록 T.5).
  if (documentScopes) {
    policy.get("login").checks.add(new interactionPolicy.Check("document_scope_alone", "mcp:read is required", "invalid_scope", (ctx) => {
      const requested = [...ctx.oidc.requestParamScopes];
      if (hasDocumentScope(requested) && !requested.includes(MCP_SCOPE)) throw new errors.InvalidScope("mcp:read is required with document scopes", MCP_SCOPE);
      return interactionPolicy.Check.NO_NEED_TO_PROMPT;
    }));
  }
  // 세션이 있어도 로그인이 신선하지 않으면 로그인 프롬프트를 요청한다(Identity 로그인 브리지로 간다). loginTs가 없으면 오래된 것으로 본다(fail-closed).
  // 동의 재사용(화면 생략)은 아래 consent 프롬프트 몫이라 그대로다. 이 검사는 "어느 계정인가"만 매번 Identity가 정하게 한다.
  policy.get("login").checks.add(new interactionPolicy.Check(
    "login_not_fresh", "End-User authentication is not fresh", "login_required",
    async (ctx) => {
      // 재개(resume) 요청: 이미 최초 /authorize에서 로그인 판정을 끝낸 interaction이다. 여기서 다시 막으면 반복 루프가 된다.
      if (ctx.oidc?.result) return interactionPolicy.Check.NO_NEED_TO_PROMPT;
      const accountId = ctx.oidc?.session?.accountId;
      const clientId = ctx.oidc?.client?.clientId;
      const loginTs = ctx.oidc?.session?.loginTs;
      if (typeof loginTs !== "number" || !Number.isFinite(loginTs)) return interactionPolicy.Check.REQUEST_PROMPT;
      if (now() - loginTs > loginFreshSeconds) return interactionPolicy.Check.REQUEST_PROMPT; // 이중 방어: 오래된 세션
      // 계약 §10.2 R5-m1 (a): 새 /authorize는 AS 세션이 있어도 Identity 로그인을 다시 거친다. 1회용 표식으로 세션을 재사용하지 않는다.
      // 로그인 완료 뒤에는 콜백이 원래 interaction을 재개(resume)하므로 위 result 검사에서 이미 통과한다.
      return interactionPolicy.Check.REQUEST_PROMPT;
    },
  ));
  const consentPrompt = policy.get("consent");
  consentPrompt.checks.add(new interactionPolicy.Check(
    "consent_not_reusable", "explicit consent is not reusable for this request", "consent_required",
    async (ctx) => {
      const accountId = ctx.oidc?.session?.accountId;
      const clientId = ctx.oidc?.client?.clientId;
      if (typeof accountId !== "string" || accountId === "" || typeof clientId !== "string") return true;
      try {
        // 세션에 남은 Grant의 동의 세대(consentedAt)를 함께 넘긴다. 세대가 다르면 재사용 불가(계약 §10.2 (c), 1163행).
        // 재개 중이면 이 상호작용이 방금 확정한 Grant(result.consent.grantId)를 본다. 아니면 세션의 Grant를 본다.
        const sessionGrantId = ctx.oidc.result?.consent?.grantId || ctx.oidc.session?.grantIdFor?.(clientId);
        // undefined = 세션에 Grant id가 없음. null = 있지만 없거나 폐기됨. 객체 = 저장된 세대(없는 필드는 undefined).
        const grantAdapter = ctx.oidc.provider.Grant.adapter;
        const grantGeneration = typeof sessionGrantId === "string" && typeof grantAdapter?.grantGeneration === "function"
          ? await grantAdapter.grantGeneration(sessionGrantId) : undefined;
        const ok = await consent.hasReusableConsent({
          accountId, clientId, resource: ctx.oidc.params?.resource, scope: ctx.oidc.params?.scope, grantGeneration,
        });
        return ok !== true; // true면 프롬프트를 요청한다
      } catch {
        return true;
      }
    },
  ));
  return policy;
}

export function createProviderConfig({ clients, resourceId, keys, adapter, consent, accountStore, lifetimes = {}, now = () => Math.floor(Date.now() / 1000), interactionBase, authStartRecorder, documentScopes = false, officialClients = false }) {
  if (!Array.isArray(clients) || clients.length === 0) throw new Error("클라이언트 등록이 없다");
  if (authStartRecorder !== undefined && typeof authStartRecorder !== "function") throw new Error("인가 시작 기록 주입이 함수가 아니다");
  const normalized = clients.map((c) => normalizeClientMetadata(c, { documentScopes }));
  if (!isLoadedProviderKeys(keys)) throw new Error("Provider 키는 loadProviderKeys를 거친 값이어야 한다(로더 우회 금지)");
  if (typeof adapter !== "function") throw new Error("어댑터 팩토리가 없다");
  if (!consent || typeof consent.hasExplicitConsent !== "function") throw new Error("동의 저장소 주입이 없다");
  if (typeof consent.hasReusableConsent !== "function") throw new Error("재사용 가능한 동의 판정 주입이 없다");
  if (documentScopes && typeof consent.consentedScopes !== "function") throw new Error("동의한 권한 읽기 주입이 없다");
  if (!accountStore || typeof accountStore.getAccountStatus !== "function") throw new Error("계정 상태 저장소 주입이 없다");

  const accessTokenTTL = lifetimes.accessTokenTTL ?? 30 * 60;
  const refreshTokenTTL = lifetimes.refreshTokenTTL ?? 90 * DAY; // 절대 수명 상한(§4.7). 유휴 30일 판정은 verify 쪽이 아니라 후속 PR (NOT_RUN).
  const grantTTL = lifetimes.grantTTL ?? 90 * DAY;

  // 이 요청에서 줄 수 있는 권한의 상한. 토큰 발급·갱신에 문서 권한이 걸리면 지금 유효한 동의 기록과 겹치는 것만 준다(RPL-633).
  // 이 연결이 근거로 삼은 동의(Grant의 동의 시각)도 기준 시각 뒤여야 한다. 같은 앱의 다른 연결이 새로 동의해도 옛 연결은 넓어지지 않는다.
  // 빠진 권한은 새 refresh token에도 남기지 않는다. 그래서 한 번 좁아진 연결은 다시 동의하기 전에는 넓어지지 않는다.
  // 기록이 없거나 무효면 문서 권한을 뺀다. 기록을 읽지 못하면 503이다. 갱신은 refresh token을 쓰기 전에 여기를 지나므로 다시 시도할 수 있다.
  // mcp:read만 가진 연결은 기록을 더 읽지 않는다(기존 동작 그대로).
  const grantableScope = async (ctx) => {
    if (ctx?.oidc?.route !== "token") return supportedScopes(documentScopes).join(" ");
    const source = ctx.oidc.entities.RefreshToken ?? ctx.oidc.entities.AuthorizationCode;
    if (!source || !hasDocumentScope([...source.scopes])) return MCP_SCOPE;
    let consented = [];
    try {
      if (documentScopes) {
        const generation = await adapter("Grant").grantGeneration(source.grantId);
        consented = await consent.consentedScopes({ accountId: source.accountId, clientId: source.clientId, grantConsentedAt: generation?.consentedAt });
      }
    } catch (err) {
      throw err instanceof StorageUnavailableError ? err : new StorageUnavailableError(err);
    }
    const granted = supportedScopes(true).filter((s) => s === MCP_SCOPE || consented.includes(s));
    source.scope = [...source.scopes].filter((s) => granted.includes(s)).join(" "); // 라이브러리가 새 refresh token에 이 값을 옮긴다
    return granted.join(" ");
  };

  return {
    // 상호작용(로그인·동의) 화면 경로. /authorize가 상호작용을 만들 때 이 함수가 불린다(라이브러리가 저장 뒤 await한다).
    // 인가 요청의 시작 시각을 처음 본 /authorize에 요청 키로 묶는다(O472-M01). 재개 때는 이미 묶여 있으면 바뀌지 않는다.
    // 경로는 설정이 있으면 그 값, 없으면 provider 기본값(/interaction/:uid)과 같다.
    interactions: {
      policy: buildInteractionPolicy(consent, { loginFreshSeconds: lifetimes.loginFreshSeconds ?? LOGIN_FRESH_SECONDS_DEFAULT, now, documentScopes }),
      url: async (ctx, interaction) => {
        // 인가 트랜잭션의 시작은 최초 /authorize에서만 묶는다. 재개(route "resume")는 기록을 새로 만들지 않는다(만료된 트랜잭션을 되살리지 않는다, D8).
        // 트랜잭션 식별자는 서버가 만든 interaction cid다(D6). 로그인·재개에서 그대로 운반된다.
        const transactionId = interaction?.cid;
        if (authStartRecorder && ctx?.oidc?.route !== "resume" && typeof transactionId === "string") {
          // clientId는 에폭 앵커를 읽는 데 쓴다(R6). 없으면 시작 기록은 만들어지지 않는다(저장소 호출이 던진다).
          await authStartRecorder({ transactionId, clientId: interaction?.params?.client_id, startedAt: now(), expiresIn: CONSENT_INTERACTION_SECONDS });
        }
        return `${interactionBase ?? "/interaction"}/${interaction.uid}`;
      },
    },
    clients: normalized,
    adapter,
    // RPL-605: 공식 앱은 client_id_metadata_document_supported를 보고 자기 주소를 client_id로 보낸다. 라이브러리의 CIMD 기능(외부 문서 가져오기)은
    // 아래 features에서 계속 꺼 두고, 광고만 더한다. none만 광고해야 앱이 private_key_jwt나 다른 문서를 고르지 않는다.
    ...(officialClients === true ? { clientAuthMethods: ["none"], discovery: { client_id_metadata_document_supported: true } } : {}),
    jwks: keys.jwks,
    cookies: {
      keys: keys.cookieKeys,
      long: { httpOnly: true, sameSite: "lax", secure: true, signed: true },
      short: { httpOnly: true, sameSite: "lax", secure: true, signed: true },
    },
    scopes: supportedScopes(documentScopes),
    claims: {},
    responseTypes: ["code"],
    pkce: { required: () => true, methods: ["S256"] },
    clientBasedCORS: () => false,
    // 계정·세션·토큰 시각 검사. 실패한 경우 grant를 폐기하거나 계정을 거부한다.
    //   - source(code·RT): 발급 시각(iiat ?? iat)이 mcpRevokedAfter 이하이면 폐기(F2). RT는 유휴 30일·절대 90일도 검사(a).
    //   - source 없음(/auth 세션 재사용): ctx.oidc.session.loginTs를 mcpRevokedAfter와 비교한다(f).
    //   - 계정이 ACTIVE가 아니면 거부한다. source가 있으면 grant도 폐기한다.
    findAccount: async (ctx, accountId, source) => {
      // 계정 상태 판정은 account-policy.mjs 한 곳에 둔다(verifier·refresh·code 교환 공통).
      // 계정 읽기 실패는 어떤 저장소 구현이든 503으로 닫는다(없음으로 보지 않는다).
      let status;
      try {
        status = await accountStore.getAccountStatus(accountId);
      } catch (err) {
        throw new StorageUnavailableError(err);
      }
      const t = now();
      if (source !== undefined && source !== null) {
        const issued = source.iiat ?? source.iat;
        const isRefresh = typeof source.iiat === "number";
        const verdict = judgeAccount(status, { at: issued });
        const idleExpired = isRefresh && typeof source.iat === "number" && t - source.iat > REFRESH_IDLE_SECONDS;
        const absoluteExpired = isRefresh && typeof source.iiat === "number" && t - source.iiat > REFRESH_ABSOLUTE_SECONDS;
        if (!verdict.ok || idleExpired || absoluteExpired) {
          if (source.grantId) await adapter("Grant").revokeByGrantId(source.grantId);
          logRefusal(OAUTH_TOKEN_EVENT, !verdict.ok ? accountReasonCode(verdict.reason) : idleExpired ? "refresh_expired_idle" : "refresh_expired_absolute");
          if (!verdict.ok && ACCOUNT_DENIAL_REASONS.has(verdict.reason)) return undefined;
          throw new errors.InvalidGrant({ detail: "토큰 수명 또는 차단 이전 발급 검사에 걸렸다" });
        }
      } else {
        // /auth 세션 재사용: 생성(로그인) 시각이 8시간을 넘었으면 거부하고, 차단 시각과 비교한다.
        const loginTs = ctx?.oidc?.session?.loginTs;
        if (typeof loginTs !== "number" || t - loginTs > SESSION_ABSOLUTE_SECONDS || !judgeAccount(status, { at: loginTs }).ok) {
          // 재개 요청은 로그인 화면으로 돌아가지 않으므로 여기서 끝낸다. 등록된 redirect_uri로 access_denied와 원래 state를 돌려준다.
          // 새 /authorize는 계정 없이 이어져 로그인부터 다시 한다.
          if (ctx?.oidc?.result) throw new errors.AccessDenied();
          return undefined;
        }
      }
      return { accountId, claims: async () => ({}) };
    },
    // 엔드포인트 경로: 인가는 /authorize (계약 §4.6). 토큰은 /token, 폐기는 /revoke 경로를 예약한다(기능은 아래에서 끔).
    routes: { authorization: "/authorize", token: "/token", revocation: "/revoke" },
    // /revoke는 제시된 토큰 1개만 폐기한다(#100 §10.2). 라이브러리 기본값은 RT 폐기 때 grant 전체를 지우므로 끈다.
    // 다른 경로(RT 재사용 탐지 등)의 grant 폐기 기본값은 그대로 둔다. 근거: oidc-provider 9.16.1 lib/helpers/defaults.js:566-570(route === 'revocation'으로 구분).
    revokeGrantPolicy: (ctx) => ctx.oidc.route !== "revocation",
    features: {
      // 문서를 가져오는 CIMD 기능은 켜지 않는다. 공식 앱 두 개는 고정 등록으로 받는다(official-clients.mjs, RPL-605).
      clientIdMetadataDocument: { enabled: false, ack: "draft-03" },
      devInteractions: { enabled: false },
      introspection: { enabled: false },
      userinfo: { enabled: false },
      // RFC 7009 폐기. oidc-provider가 토큰을 destroy하고 grant를 revoke한다(dynamo-adapter의 revokeGrantRecord·RevokeRetry 계약).
      revocation: {
        enabled: true,
        // 이미 소비된 RT(회전 뒤 이전 RT)는 폐기 요청을 무시한다(§4.5 소비 레코드 90일 보존).
        // 이미 소비된 RT를 폐기 요청하면 아무것도 지우지 않고 200을 돌려준다(RFC 7009 무응답 규칙).
        // 검사 뒤 회전과 경쟁해 소비가 늦게 찍힌 경우는 dynamo-adapter destroy()가 처리한다(D472-R10-m01):
        // Grant·기존 AT·소비 기록은 유지하고 경쟁으로 생긴 미소비 RT만 폐기한다. grant 전체 폐기는 /token 재사용 탐지에서만 한다.
        // clientId 검사는 라이브러리 기본과 같다. 이 클라이언트는 인증 방식 none이므로 불일치는 거부다.
        allowedPolicy: async (ctx, client, token) => {
          if (token.clientId !== client.clientId) return false;
          // O472-R14-M03: 소비된 RT의 /revoke도 항상 정리 경로로 보낸다(의도를 먼저 쓰고 후속 사슬을 따라간다).
          // 표식이 없어도 no-op으로 답하지 않는다. 첫 요청의 의도 쓰기가 실패한 뒤 경합 회전이 후속 RT를 만들었어도
          // 재요청이 그 후속 RT를 지운다(거짓 성공 금지). 정리할 후속이 없으면 정리는 바로 끝난다.
          // 주의: 같은 소비 RT의 정상 /revoke도 살아 있는 후속 RT를 지운다(제시 토큰 1개 정책에서의 의도적 이동, 보고 참조).
          return true;
        },
      },
      rpInitiatedLogout: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => undefined,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (ctx, indicator) => {
          if (indicator !== resourceId) throw new errors.InvalidTarget();
          return { scope: await grantableScope(ctx), audience: resourceId, accessTokenFormat: "opaque", accessTokenTTL };
        },
      },
    },
    ttl: {
      AccessToken: accessTokenTTL,
      AuthorizationCode: 60,
      RefreshToken: refreshTokenTTL,
      Grant: grantTTL,
      // rolling TTL이므로 남은 절대 수명만 돌려준다(최대 DAY). loginTs가 없으면 1초(fail-closed).
      Session: (ctx) => {
        const loginTs = ctx?.oidc?.session?.loginTs;
        if (typeof loginTs !== "number") return 1;
        return Math.max(1, Math.min(DAY, loginTs + SESSION_ABSOLUTE_SECONDS - now()));
      },
      Interaction: CONSENT_INTERACTION_SECONDS,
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
