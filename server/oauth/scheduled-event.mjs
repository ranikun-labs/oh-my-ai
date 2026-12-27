// 폐기 재처리 예약 이벤트의 판정과 진입 분기 (RPL-448 M-20, 계약 §17.2.c.1 g). 의존성이 없다.
// Lambda 진입점이 모든 요청에서 읽으므로, 저장소 코드(scheduled-drain.mjs)와 나눠 둔다.

export const SCHEDULED_SOURCE = "aws.scheduler";
export const SCHEDULED_TASK = "revoke-retry-drain";
// 폐기 재처리 스위치. 값이 정확히 "true"일 때만 켜진다. 없거나 다른 값이면 꺼짐이다.
export const REVOKE_RETRY_ENV_NAME = "OAUTH_REVOKE_RETRY_ENABLED";

// HTTP 이벤트(Function URL, API Gateway)가 갖는 모양의 키. 하나라도 있으면 예약 이벤트가 아니다.
const HTTP_SHAPE_KEYS = [
  "requestContext", "rawPath", "rawQueryString", "headers", "body", "isBase64Encoded", "httpMethod",
  "version", "routeKey", "queryStringParameters", "multiValueHeaders", "path", "resource",
];

/** 예약 이벤트인지 본다. HTTP 모양이면 예약 필드가 있어도 false다(§17.2.c.1 g). */
export function isScheduledRevokeRetryEvent(event) {
  if (event === null || typeof event !== "object" || Array.isArray(event)) return false;
  if (HTTP_SHAPE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(event, k))) return false;
  return event.source === SCHEDULED_SOURCE && event.task === SCHEDULED_TASK;
}

/**
 * 진입 분기. 예약 이벤트면 runDrain을, 그 밖의 모든 이벤트는 httpHandler를 탄다.
 * @param {(event: object, context: object) => Promise<any>} httpHandler 기존 HTTP 핸들러
 * @param {{runDrain: (context: object) => Promise<any>}} options
 */
export function withRevokeRetryScheduler(httpHandler, { runDrain }) {
  if (typeof httpHandler !== "function") throw new Error("httpHandler가 없다");
  if (typeof runDrain !== "function") throw new Error("runDrain이 없다");
  return async function revokeRetrySchedulerEntry(event, context) {
    if (isScheduledRevokeRetryEvent(event)) return runDrain(context);
    return httpHandler(event, context);
  };
}
