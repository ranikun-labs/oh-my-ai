// RFC 9728 Protected Resource Metadata(PRM) 생성기 (RPL-446). MCP 호스트와 OAuth 호스트가 같은 함수로 문서를 만든다.
//
// 문서의 resource는 MCP URL(OAUTH_RESOURCE_ID)과 글자 하나까지 같아야 한다. authorization_servers는 발급자(OAUTH_ISSUER)다.
// 두 값 모두 https 절대 URL이어야 하며, 사용자 정보·query·fragment가 붙으면 문서를 만들지 않는다(fail closed).
// 문서를 만들 수 없으면 null을 돌려준다. 호출자는 그때 well-known 경로를 404로 둔다.

import { documentScopesSince, supportedScopes } from "./document-scopes.mjs";

export const PRM_WELL_KNOWN_PATH = "/.well-known/oauth-protected-resource";
/** RFC 9728 §3.1: resource에 경로가 있으면 경로 suffix 형식의 well-known 주소도 있다. MCP 리소스는 /mcp다. */
export const PRM_WELL_KNOWN_PATH_MCP = `${PRM_WELL_KNOWN_PATH}/mcp`;
export const PRM_PATHS = Object.freeze([PRM_WELL_KNOWN_PATH, PRM_WELL_KNOWN_PATH_MCP]);
export const MCP_SCOPE = "mcp:read";

/** https 절대 URL인지 본다. 사용자 정보·query·fragment는 허용하지 않는다. */
export function isPlainHttpsUrl(raw) {
  // 원문에 ?나 #이 있으면 거부한다. 끝의 빈 ?도 거부한다(URL 파서는 빈 query를 search "" 로 버리므로 원문으로 본다).
  if (typeof raw !== "string" || raw === "" || /[\s?#]/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

/** RFC 9728 Protected Resource Metadata. resource는 MCP URL과 정확히 같아야 한다. */
export function buildProtectedResourceMetadata({ resourceId, issuer, documentScopes = false }) {
  return {
    resource: resourceId,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: supportedScopes(documentScopes), // 문서 권한은 스위치가 켜졌을 때만 알린다(RPL-633)
  };
}

/**
 * 환경변수 객체에서 PRM 본문(JSON 문자열)을 만든다. 설정이 없거나 잘못되면 null.
 * 값은 오류 문구에 넣지 않는다. 호출자가 null을 받으면 문서를 노출하지 않는다.
 */
export function protectedResourceBodyFromEnv(env, { resourceEnv = "OAUTH_RESOURCE_ID", issuerEnv = "OAUTH_ISSUER" } = {}) {
  const resourceId = env?.[resourceEnv];
  const issuer = env?.[issuerEnv];
  if (!isPlainHttpsUrl(resourceId) || !isPlainHttpsUrl(issuer)) return null;
  return JSON.stringify(buildProtectedResourceMetadata({ resourceId, issuer, documentScopes: documentScopesSince(env) !== null }));
}
