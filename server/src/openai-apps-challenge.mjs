// ChatGPT 공식 앱 제출 때 OpenAI가 MCP 주소의 소유자를 확인하는 응답 (RPL-605).
// GET /.well-known/openai-apps-challenge 는 OPENAI_APPS_CHALLENGE 환경변수 값을 plain text로 그대로 돌려준다.
// 값이 없거나 형식이 틀리면 이 경로는 404다. 값은 로그·오류 문구에 넣지 않는다. 로그인·저장소·외부 호출은 하지 않는다.
import { OPENAI_CHALLENGE_PATH } from "./request-guard.mjs";
export { OPENAI_CHALLENGE_PATH };
export const OPENAI_CHALLENGE_ENV = "OPENAI_APPS_CHALLENGE";
// 출력 가능한 ASCII 1~512자, 공백·줄바꿈 없음. JS의 $는 줄 끝 개행을 넘기지 않으므로 전체 문자열만 맞는다.
const CHALLENGE_FORMAT = /^[\x21-\x7E]{1,512}$/;

/** 환경변수에서 값을 읽는다. 없거나 형식이 틀리면 null이다(서버 기동은 실패하지 않는다). */
export function readOpenAiChallenge(env) {
  const raw = env?.[OPENAI_CHALLENGE_ENV];
  return typeof raw === "string" && CHALLENGE_FORMAT.test(raw) ? raw : null;
}
