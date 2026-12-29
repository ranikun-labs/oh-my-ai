// 공식 앱의 고정 등록 (RPL-605, 인증 계약 §4.6 "공식 앱의 고정 등록", 발효 전, 기본 꺼짐).
// Claude와 ChatGPT의 공식 디렉터리 앱은 자기 메타데이터 문서 주소를 client_id로 보낸다(CIMD).
// 허용할 앱이 이 둘뿐이라 문서를 가져오지 않고 공개 클라이언트로 고정해 둔다. 로그인·토큰·해제 요청은 외부 요청을 하지 않는다.
// 공식 문서가 아래 값과 달라졌는지는 server/deploy/scripts/official-client-check.mjs가 요청 경로 밖에서 대조한다.
// 이 파일은 의존성이 없다.

/** 정확히 "on"일 때만 켜짐이다. 공백도 다듬지 않는다. */
export const officialClientsEnabled = (value) => value === "on";

// Claude 콜백: 정확히 일치해야 한다.
export const CLAUDE_CALLBACK_URI = "https://claude.ai/api/mcp/auth_callback";
// ChatGPT Custom MCP 고정 콜백(Owner 2026-12-16 승인, V0.1). 정확히 일치만 허용한다. 접두사·와일드카드·쿼리 허용 금지.
export const CHATGPT_CALLBACK_URI = "https://chatgpt.com/connector_platform_oauth_redirect";

export const OFFICIAL_CLIENTS = Object.freeze([
  Object.freeze({ app: "Claude", clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata", redirectUri: CLAUDE_CALLBACK_URI }),
  Object.freeze({ app: "ChatGPT", clientId: "https://chatgpt.com/oauth/client.json", redirectUri: CHATGPT_CALLBACK_URI }),
]);

/** 고정한 두 주소와 글자 그대로 같은지. 정규화하지 않는다(대소문자, 끝 슬래시, 쿼리, 포트가 다르면 다른 값이다). */
export const isOfficialClientId = (value) => OFFICIAL_CLIENTS.some((c) => c.clientId === value);
