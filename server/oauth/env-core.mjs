// OAuth 설정 중 서비스를 열지 말지를 정하는 부분 (RPL-547). 외부 의존성이 없다.
// 조립(assemble.mjs)과 조립 전 PRM 응답(lambda-handler.mjs)이 같은 판정을 쓴다.

import { documentScopesSince } from "./document-scopes.mjs";
import { isOfficialClientId, officialClientsEnabled } from "./official-clients.mjs";

export const OAUTH_ENV_NAMES = Object.freeze({
  issuer: "OAUTH_ISSUER",
  resourceId: "OAUTH_RESOURCE_ID",
  clientId: "OAUTH_CLIENT_ID",
  tokenTable: "OAUTH_TOKEN_TABLE",
  accountStatusTable: "OAUTH_ACCOUNT_STATUS_TABLE",
  consentTable: "OAUTH_CONSENT_TABLE",
  providerJwkParam: "OAUTH_PROVIDER_JWK_PARAM",
  cookieKeysParam: "OAUTH_COOKIE_KEYS_PARAM",
});

export const OAUTH_OPTIONAL_ENV_NAMES = Object.freeze({
  consentPath: "OAUTH_CONSENT_PATH",
  reconsentUrl: "OAUTH_RECONSENT_URL",
  disconnectReturnUrl: "OAUTH_DISCONNECT_RETURN_URL",
  origin: "OAUTH_ORIGIN",
  identityLoginUrl: "OAUTH_IDENTITY_LOGIN_URL",
  handoffTable: "OAUTH_HANDOFF_TABLE",
  // RPL-605: ChatGPT 전용 정적 공개 클라이언트 식별자. 없으면 ChatGPT 클라이언트를 등록하지 않는다(fail-closed).
  chatgptClientId: "OAUTH_CHATGPT_CLIENT_ID",
  // RPL-605: 공식 앱 주소를 client_id로 받는 스위치(official-clients.mjs). 정확히 "on"일 때만 켜진다. 발효 전, 기본 꺼짐.
  officialClientIds: "OAUTH_OFFICIAL_CLIENT_IDS",
});

// 클라이언트 식별자 형식(G3 로그인 쿼리 형식과 같다, login-start.mjs CLIENT_ID_RE와 동일).
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function nonEmpty(env, key) {
  const v = env[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

export function httpsUrl(raw) {
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? raw : null;
  } catch {
    return null;
  }
}

// OAUTH_ORIGIN은 정확한 https origin 문자열만 받는다(https://host[:port], 경로·후행 슬래시·대문자 호스트 없음).
// Host·X-Forwarded-Host 헤더에서 만들지 않는다. 형식이 틀리면 null이다.
const httpsOrigin = (raw) => {
  const u = httpsUrl(raw);
  if (u === null) return null;
  return new URL(u).origin === u ? u : null;
};

/**
 * 필수 값과, 틀리면 서비스 전체를 닫는 선택 값을 검사한다. 닫아야 하면 null이다. 값은 밖으로 내보내지 않는다.
 * originInvalid가 true면 호출자는 모든 요청을 403으로 닫는다.
 */
export function readOAuthCoreEnv(env, now) {
  const since = documentScopesSince(env, now);
  const issuer = httpsUrl(nonEmpty(env, OAUTH_ENV_NAMES.issuer));
  const resourceId = httpsUrl(nonEmpty(env, OAUTH_ENV_NAMES.resourceId));
  const clientId = nonEmpty(env, OAUTH_ENV_NAMES.clientId);
  const tokenTable = nonEmpty(env, OAUTH_ENV_NAMES.tokenTable);
  const accountStatusTable = nonEmpty(env, OAUTH_ENV_NAMES.accountStatusTable);
  const consentTable = nonEmpty(env, OAUTH_ENV_NAMES.consentTable);
  const providerJwk = nonEmpty(env, OAUTH_ENV_NAMES.providerJwkParam);
  const cookieKeys = nonEmpty(env, OAUTH_ENV_NAMES.cookieKeysParam);
  if ([issuer, resourceId, clientId, tokenTable, accountStatusTable, consentTable, providerJwk, cookieKeys].some((v) => v === null)) {
    return null;
  }
  const reconsentRaw = nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.reconsentUrl);
  const reconsentUrl = httpsUrl(reconsentRaw);
  // D2: 재동의 URL이 주어졌는데 형식이 틀리면 설정 오류다. 조용히 빼지 않고 조립 자체를 실패시킨다(503으로 닫힘).
  if (reconsentRaw !== null && reconsentUrl === null) return null;
  const originRaw = nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.origin);
  const origin = originRaw === null ? null : httpsOrigin(originRaw);
  // OAUTH_ORIGIN이 주어졌는데 형식이 틀리면 설정 오류다. 호출자는 모든 요청을 403으로 닫는다.
  const originInvalid = originRaw !== null && origin === null;
  // RPL-605: ChatGPT 클라이언트 식별자. 형식이 틀리거나 claude.ai 클라이언트와 같으면 설정 오류다(조립 실패 → 503으로 닫힘).
  const chatgptClientIdRaw = nonEmpty(env, OAUTH_OPTIONAL_ENV_NAMES.chatgptClientId);
  if (chatgptClientIdRaw !== null && (!CLIENT_ID_RE.test(chatgptClientIdRaw) || chatgptClientIdRaw === clientId)) return null;
  const chatgptClientId = chatgptClientIdRaw;
  // RPL-605: 스위치가 켜졌는데 기존 고정 식별자가 공식 주소와 같으면 같은 앱이 두 번 등록된다. 설정 오류로 닫는다(503).
  const officialClients = officialClientsEnabled(env[OAUTH_OPTIONAL_ENV_NAMES.officialClientIds]);
  if (officialClients && isOfficialClientId(clientId)) return null;
  return { issuer, resourceId, clientId, tokenTable, accountStatusTable, consentTable, providerJwk, cookieKeys, reconsentUrl, origin, originInvalid, chatgptClientId, officialClients, documentScopes: since !== null, documentScopesSince: since };
}
