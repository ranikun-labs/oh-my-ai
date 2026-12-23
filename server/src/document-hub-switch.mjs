// 문서 허브 도구 스위치 (RPL-633). 계약은 발효 전이며 기본은 꺼짐이다. 의존성이 없다.
// 도구가 켜져도 이용자의 토큰에 문서 권한이 없으면 쓸 수 없다. 권한은 도구 처리기가 요청마다 확인한다.

/** 값이 정확히 "on"일 때만 켠다. 대소문자가 다르거나 공백이 있으면 꺼짐이다. */
export const DOCUMENT_HUB_TOOLS_ENV = "OHMYAI_DOCUMENT_HUB_TOOLS";
/** 허브 함수 이름. 같은 계정과 리전의 이름만 받는다. */
export const DOCUMENT_HUB_FUNCTION_ENV = "OHMYAI_DOCUMENT_HUB_FUNCTION";
// ARN과 "이름:별칭"은 받지 않는다. 별칭은 코드에 고정돼 있어 설정으로 다른 진입점을 부를 수 없다.
const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** 켤 수 있으면 { functionName }, 아니면 null이다. 이용자를 구분하지 못하는 방식(고정 토큰)에서는 늘 null이다. */
export function readDocumentHubConfig(env, { oauthMode }) {
  if (oauthMode !== true || env?.[DOCUMENT_HUB_TOOLS_ENV] !== "on") return null;
  const functionName = env[DOCUMENT_HUB_FUNCTION_ENV];
  return typeof functionName === "string" && FUNCTION_NAME.test(functionName) ? { functionName } : null;
}
