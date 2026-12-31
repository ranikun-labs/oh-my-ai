// 문서 허브 도구 스위치 (RPL-633). 계약은 발효 전이며 기본은 꺼짐이다. 문서 권한 단계(OAUTH_DOCUMENT_SCOPES)만 읽는다.
// 도구가 켜져도 이용자의 토큰에 문서 권한이 없으면 쓸 수 없다. 권한은 도구 처리기가 요청마다 확인한다.
// 고치기·지우기 도구는 문서 권한 단계가 crud일 때만 목록에 든다(on이면 6개, crud면 8개).

/** 값이 정확히 "on"일 때만 켠다. 대소문자가 다르거나 공백이 있으면 꺼짐이다. */
import { documentScopesLevel } from "../oauth/document-scopes.mjs";

export const DOCUMENT_HUB_TOOLS_ENV = "OHMYAI_DOCUMENT_HUB_TOOLS";
/** 허브 함수 이름. 같은 계정과 리전의 이름만 받는다. */
export const DOCUMENT_HUB_FUNCTION_ENV = "OHMYAI_DOCUMENT_HUB_FUNCTION";
// ARN과 "이름:별칭"은 받지 않는다. 별칭은 코드에 고정돼 있어 설정으로 다른 진입점을 부를 수 없다.
const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** 켤 수 있으면 { functionName, crud }, 아니면 null이다. crud는 문서 권한 단계가 지금 crud로 켜져 있을 때만 true다. 이용자를 구분하지 못하는 방식(고정 토큰)에서는 늘 null이다. */
export function readDocumentHubConfig(env, { oauthMode }) {
  if (oauthMode !== true || env?.[DOCUMENT_HUB_TOOLS_ENV] !== "on") return null;
  const functionName = env[DOCUMENT_HUB_FUNCTION_ENV];
  return typeof functionName === "string" && FUNCTION_NAME.test(functionName) ? { functionName, crud: documentScopesLevel(env) === "crud" } : null;
}

function writeLog(record) {
  try {
    console.log(JSON.stringify({ level: "error", ...record }));
  } catch { /* 기록 실패가 응답을 바꾸지 않는다 */ }
}

/** 허브 호출 실패 기록. 동작 이름, 고정 코드, 걸린 시간뿐이다. 이용자 글, 계정, 요청과 응답은 받지 않는다. */
export const logHubFailure = ({ operation, code, durationMs }) => writeLog({ event: "document_hub_call_failed", operation, code, durationMs });

/** 켜졌는데 도구를 준비하지 못했다는 기록. 도구가 조용히 빠진 이유를 찾게 한다. 오류 원문은 받지 않는다. */
export const logHubPrepareFailure = () => writeLog({ event: "document_hub_prepare_failed", code: "HUB_PREPARE_FAILED" });
