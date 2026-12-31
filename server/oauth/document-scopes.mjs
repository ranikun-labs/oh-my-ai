// 문서 허브 권한과 스위치 (RPL-633). 발효 전 제안(문서 허브 계약 §9.1·§12, 인증 계약 부록 T)이며 기본 꺼짐이다.
// OAuth 서버와 MCP 서버가 같은 이름의 환경변수를 각자 읽는다. 한쪽만 켜지면 이렇게 닫힌다:
//   - OAuth 서버만 켜짐: 토큰에 문서 권한이 있어도 MCP 서버의 검증기가 뺀다.
//   - MCP 서버만 켜짐: OAuth 서버가 문서 권한을 새로 주지 않고, 갱신할 때 뺀다. 이미 나온 access 토큰은 만료(최대 30분)까지 남는다.
//     그래서 켤 때는 OAuth 서버부터, 끌 때는 MCP 서버부터 바꾼다.
// 값 단계: 꺼짐(그 밖의 값) < "on"(읽기·만들기) < "crud"(읽기·만들기·고치기·지우기). 두 서버가 값이 달라도 권한은 작은 쪽으로만 정해진다.
// 이 파일은 의존성이 없다(MCP 서버의 첫 응답 경로가 읽는다).

export const DOCUMENT_SCOPES_ENV_NAME = "OAUTH_DOCUMENT_SCOPES";
/** 기준 시각(epoch 초, 숫자 10자리). 이 시각 이후의 동의만 문서 권한으로 인정한다(제안, 발효 전). 껐다가 켤 때마다 새 값을 쓴다. */
export const DOCUMENT_SCOPES_SINCE_ENV_NAME = "OAUTH_DOCUMENT_SCOPES_SINCE";
export const MCP_SCOPE = "mcp:read";
/** "on"일 때 주는 권한: 문서와 카테고리 찾기·읽기·사용량, 새 문서와 카테고리 만들기. */
export const DOCUMENT_SCOPES_ON = Object.freeze(["documents:read", "documents:create"]);
/** "crud"일 때 주는 권한: 위 둘에 고치기(documents:update)와 지우기(documents:delete)를 더한다. 서로 포함하지 않는 별도 권한이다. */
export const DOCUMENT_SCOPES_CRUD = Object.freeze([...DOCUMENT_SCOPES_ON, "documents:update", "documents:delete"]);
/** 알려진 문서 권한 전부. 토큰에서 뺄 때와 문서 권한이 있는지 볼 때 쓴다. */
export const DOCUMENT_SCOPES = DOCUMENT_SCOPES_CRUD;

/** 값에 따른 권한 묶음. "crud"만 네 권한, "on"과 그 밖의 값은 읽기·만들기다(호출자가 꺼짐을 따로 본다). */
export const documentScopeSetOf = (level) => (level === "crud" ? DOCUMENT_SCOPES_CRUD : DOCUMENT_SCOPES_ON);

/**
 * 켜져 있으면 "on" 또는 "crud", 꺼져 있으면 null이다. 스위치 값이 정확히 "on"이나 "crud"이고 기준 시각이 올바르고 지난 시각일 때만 켜짐이다.
 * 공백도 다듬지 않는다. 밀리초(13자리)나 아직 오지 않은 시각이면 꺼짐이다. 서버가 시작할 때 한 번 판정한다.
 */
export function documentScopesLevel(env, now = Math.floor(Date.now() / 1000)) {
  const raw = env?.[DOCUMENT_SCOPES_SINCE_ENV_NAME];
  const value = env?.[DOCUMENT_SCOPES_ENV_NAME];
  if ((value !== "on" && value !== "crud") || typeof raw !== "string" || !/^[1-9][0-9]{9}$/.test(raw)) return null;
  return Number(raw) <= now ? value : null;
}

/** 켜져 있으면 기준 시각(epoch 초), 아니면 null이다. 값이 "on"이든 "crud"든 같은 기준 시각을 쓴다. */
export function documentScopesSince(env, now = Math.floor(Date.now() / 1000)) {
  return documentScopesLevel(env, now) === null ? null : Number(env[DOCUMENT_SCOPES_SINCE_ENV_NAME]);
}

/** 이 시각의 동의나 토큰을 문서 권한으로 인정하는지. 같은 초는 앞뒤를 알 수 없어 인정하지 않는다. */
export const afterSince = (at, since) => typeof since === "number" && typeof at === "number" && at > since;

/**
 * 발급·광고할 권한 목록. level이 "crud"면 네 권한, "on"(또는 true)이면 읽기·만들기, 그 밖(false·null)이면 mcp:read만이다.
 * 권한을 넓히는 쪽으로 기본값을 두지 않는다.
 */
export const supportedScopes = (level = false) => {
  if (level === "crud") return [MCP_SCOPE, ...DOCUMENT_SCOPES_CRUD];
  if (level === "on" || level === true) return [MCP_SCOPE, ...DOCUMENT_SCOPES_ON];
  return [MCP_SCOPE];
};

export const hasDocumentScope = (tokens) => tokens.some((t) => DOCUMENT_SCOPES.includes(t));

/**
 * 문서 권한 가운데 allowed에 없는 것을 뺀 문자열. allowed를 주지 않으면 문서 권한을 모두 뺀다.
 * 문서 권한이 하나도 없으면 받은 값을 그대로 돌려준다.
 */
export function withoutDocumentScopes(scope, allowed = []) {
  const tokens = scope.split(/\s+/);
  return hasDocumentScope(tokens) ? tokens.filter((t) => !DOCUMENT_SCOPES.includes(t) || allowed.includes(t)).join(" ") : scope;
}
