// 문서 허브 권한과 스위치 (RPL-633). 발효 전 제안(문서 허브 계약 §9.1·§12, 인증 계약 부록 T)이며 기본 꺼짐이다.
// OAuth 서버와 MCP 서버가 같은 이름의 환경변수를 각자 읽는다. 한쪽만 켜지면 이렇게 닫힌다:
//   - OAuth 서버만 켜짐: 토큰에 문서 권한이 있어도 MCP 서버의 검증기가 뺀다.
//   - MCP 서버만 켜짐: OAuth 서버가 문서 권한을 새로 주지 않고, 갱신할 때 뺀다. 이미 나온 access 토큰은 만료(최대 30분)까지 남는다.
//     그래서 켤 때는 OAuth 서버부터, 끌 때는 MCP 서버부터 바꾼다.
// 이 파일은 의존성이 없다(MCP 서버의 첫 응답 경로가 읽는다).

export const DOCUMENT_SCOPES_ENV_NAME = "OAUTH_DOCUMENT_SCOPES";
/** 기준 시각(epoch 초, 숫자 10자리). 이 시각 이후의 동의만 문서 권한으로 인정한다(제안, 발효 전). 껐다가 켤 때마다 새 값을 쓴다. */
export const DOCUMENT_SCOPES_SINCE_ENV_NAME = "OAUTH_DOCUMENT_SCOPES_SINCE";
export const MCP_SCOPE = "mcp:read";
/** read: 문서와 카테고리 찾기·읽기, 사용량. create: 새 문서와 카테고리 만들기. 고치기와 지우기는 없다. */
export const DOCUMENT_SCOPES = Object.freeze(["documents:read", "documents:create"]);

/**
 * 켜져 있으면 기준 시각(epoch 초), 아니면 null이다. 스위치가 정확히 "on"이고 기준 시각이 올바를 때만 켜짐이다. 공백도 다듬지 않는다.
 * 밀리초(13자리)나 아직 오지 않은 시각이면 꺼짐이다. 서버가 시작할 때 한 번 판정한다.
 */
export function documentScopesSince(env, now = Math.floor(Date.now() / 1000)) {
  const raw = env?.[DOCUMENT_SCOPES_SINCE_ENV_NAME];
  if (env?.[DOCUMENT_SCOPES_ENV_NAME] !== "on" || typeof raw !== "string" || !/^[1-9][0-9]{9}$/.test(raw)) return null;
  return Number(raw) <= now ? Number(raw) : null;
}

/** 이 시각의 동의나 토큰을 문서 권한으로 인정하는지. 같은 초는 앞뒤를 알 수 없어 인정하지 않는다. */
export const afterSince = (at, since) => typeof since === "number" && typeof at === "number" && at > since;

export const supportedScopes = (documentScopes = false) => (documentScopes === true ? [MCP_SCOPE, ...DOCUMENT_SCOPES] : [MCP_SCOPE]);

export const hasDocumentScope = (tokens) => tokens.some((t) => DOCUMENT_SCOPES.includes(t));

/** 문서 권한을 뺀 문자열. 없으면 받은 값을 그대로 돌려준다. */
export function withoutDocumentScopes(scope) {
  const tokens = scope.split(/\s+/);
  return hasDocumentScope(tokens) ? tokens.filter((t) => !DOCUMENT_SCOPES.includes(t)).join(" ") : scope;
}
