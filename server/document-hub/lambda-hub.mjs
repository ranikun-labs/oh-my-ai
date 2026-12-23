// 문서 허브 함수를 IAM 권한으로 직접 부르는 연결 (RPL-633, 발효 전 계약 §9.2). 스위치가 켜졌을 때만 읽는다.
//
// 실패는 모두 고정 코드의 예외(HubError)다. 처리기가 생성은 "결과 모름", 조회는 "일시 오류"로 바꾼다.
// SDK 오류에는 요청 내용이 붙을 수 있어 밖으로 넘기지 않는다. 정해 둔 오류 이름만 코드로 바꾼다.
import { HUB_TIMEOUT_MS, HubError } from "./tools.mjs";

/** AI 전용 진입점. 설정으로 바꿀 수 없다. */
const HUB_ALIAS = "mcp";
const CONNECT_TIMEOUT_MS = 1000;
/** 본문 102,400바이트가 JSON에서 6배로 늘어도(614,400) 나머지 항목까지 들어가는 크기다. */
const MAX_REPLY_BYTES = 655_360;

const SDK_ERROR_CODES = {
  AccessDeniedException: "HUB_ACCESS_DENIED",
  ResourceNotFoundException: "HUB_NOT_FOUND",
  TooManyRequestsException: "HUB_THROTTLED",
  TimeoutError: "HUB_TIMEOUT",
};

function failureCode(error) {
  // SDK는 끊긴 연결에도 TimeoutError라는 이름을 붙인다. 시간 초과와 섞지 않는다.
  if (error?.code === "ECONNRESET" || error?.code === "EPIPE") return "HUB_CALL_FAILED";
  return Object.hasOwn(SDK_ERROR_CODES, error?.name ?? "") ? SDK_ERROR_CODES[error.name] : "HUB_CALL_FAILED";
}

/** 허브 호출 실패 기록. 동작 이름, 고정 코드, 걸린 시간뿐이다. 이용자 글, 계정, 요청과 응답은 받지 않는다. */
export function logHubFailure({ operation, code, durationMs }) {
  try {
    console.log(JSON.stringify({ level: "error", event: "document_hub_call_failed", operation, code, durationMs }));
  } catch { /* 기록 실패가 응답을 바꾸지 않는다 */ }
}

const loadSdk = () => import("@aws-sdk/client-lambda");

/** 여러 요청이 함께 쓴다. 이용자 정보를 보관하지 않는다. */
export async function createLambdaHub({ functionName, loadLambdaSdk = loadSdk }) {
  const { LambdaClient, InvokeCommand } = await loadLambdaSdk();
  const client = new LambdaClient({
    maxAttempts: 1, // 생성 결과를 모르는 채 SDK가 다시 보내지 않게 한다
    requestHandler: { connectionTimeout: CONNECT_TIMEOUT_MS, requestTimeout: HUB_TIMEOUT_MS, throwOnRequestTimeout: true },
  });
  return {
    async call(request, { signal } = {}) {
      let response;
      try {
        response = await client.send(new InvokeCommand({
          FunctionName: functionName,
          Qualifier: HUB_ALIAS,
          InvocationType: "RequestResponse",
          Payload: Buffer.from(JSON.stringify(request), "utf8"),
        }), { abortSignal: signal });
      } catch (error) {
        throw new HubError(failureCode(error));
      }
      // HTTP 200이어도 함수가 오류로 끝났을 수 있다. 이때 본문은 허브의 답이 아니다.
      if (response.StatusCode !== 200 || response.FunctionError) throw new HubError("HUB_FUNCTION_ERROR");
      return parseReply(response.Payload);
    },
  };
}

function parseReply(payload) {
  if (!payload?.length || payload.length > MAX_REPLY_BYTES) throw new HubError("HUB_BAD_REPLY");
  let reply;
  try {
    reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  } catch {
    throw new HubError("HUB_BAD_REPLY"); // 원래 오류에는 응답 글 일부가 들어간다
  }
  if (typeof reply?.ok !== "boolean") throw new HubError("HUB_BAD_REPLY");
  return reply;
}
