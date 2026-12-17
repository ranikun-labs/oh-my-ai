// 베타 운영자 Lambda 진입점 (RPL-525). 직접 invoke만 받는다. API 이벤트는 거부한다.
//
// 경계: API Gateway·Function URL 이벤트(requestContext, rawPath, httpMethod, headers 중 하나라도 있으면)는 읽지 않고 거부한다.
// 인증은 IAM invoke 권한이다. 이 파일은 payload의 권한 주장(isOwner 등)을 읽지 않는다(operator-entry.mjs가 무시한다).
// 미연결(A8): identityPort는 미연결 포트를 쓴다. 조회 동작은 실패로 끝나며 거짓 성공을 내지 않는다.
// SES 재발송(inviteSendFlow)은 이 파일에서 연결하지 않는다. 재발송은 not_configured로 거부된다.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import * as lib from "@aws-sdk/lib-dynamodb";
import { createOperatorEntry } from "./operator-entry.mjs";
import { unconnectedIdentityPort, createNoRetryDocumentClient } from "./lambda-public.mjs";

const API_EVENT_KEYS = ["requestContext", "rawPath", "httpMethod", "headers", "queryStringParameters", "body"];

export function isApiEvent(event) {
  return event !== null && typeof event === "object" && API_EVENT_KEYS.some((k) => Object.prototype.hasOwnProperty.call(event, k));
}

/** 테스트와 조립용. */
export function createOperatorHandler({ client, commands, tableName, logger }) {
  const entry = createOperatorEntry({ client, commands, tableName, identityPort: unconnectedIdentityPort, ...(logger ? { logger } : {}) });
  return async function handle(event, context = {}) {
    if (isApiEvent(event)) return { ok: false, reason: "api_event_rejected" };
    return entry.handle(event, context);
  };
}

let cached;
/** Lambda 진입점. 직접 invoke만 받는다. */
export async function handler(event, context) {
  if (!cached) {
    const tableName = process.env.BETA_TABLE_NAME;
    if (typeof tableName !== "string" || tableName === "") return { ok: false, reason: "not_configured" };
    const client = createNoRetryDocumentClient(lib, { DynamoDBClient });
    cached = createOperatorHandler({
      client,
      commands: { GetCommand: lib.GetCommand, PutCommand: lib.PutCommand, UpdateCommand: lib.UpdateCommand, DeleteCommand: lib.DeleteCommand, ScanCommand: lib.ScanCommand, TransactWriteCommand: lib.TransactWriteCommand },
      tableName,
    });
  }
  return cached(event, context);
}
