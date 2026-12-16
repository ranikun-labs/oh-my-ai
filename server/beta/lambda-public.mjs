// 베타 공개 Lambda 진입점 (RPL-525). 얇은 조립 파일이다. 로직은 http-handlers·signup-gate·application-store·invite-store에 있다.
//
// 기능 플래그: BETA_PUBLIC_API가 정확히 "on"일 때만 켜진다. 그 밖의 값과 미지정은 꺼짐이며 404를 돌려준다(http-handlers가 처리).
// 이 배포 PR의 스크립트는 "on"을 넣지 않는다. 기본은 OFF다.
// 미연결(A8): Identity 가입 연결(identityPort)은 이 파일에서 만들지 않는다. 미연결이면 가입 예약 호출이 던져서 실패하고, 거짓 성공을 내지 않는다.
// DynamoDB: maxAttempts 1로 만든다(쓰기 재시도 금지, common.mjs verifyNoRetryClient가 요구).
//
// 환경변수(값은 문서·로그에 쓰지 않는다): BETA_TABLE_NAME(필수), BETA_ALLOWED_ORIGINS(쉼표 목록), BETA_PUBLIC_API(on만 켬).
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import * as lib from "@aws-sdk/lib-dynamodb";
import { createApplicationStore } from "./application-store.mjs";
import { createInviteStore } from "./invite-store.mjs";
import { createSignupGate } from "./signup-gate.mjs";
import { createBetaHttpHandlers } from "./http-handlers.mjs";

const UNCONNECTED = "identity_unconnected(A8)";

/**
 * 재시도 없는 DynamoDB 문서 클라이언트. common.mjs의 verifyNoRetryClient가 읽는 config 모양을 맞춘다.
 * SDK v3는 재시도 수를 retryStrategy.maxAttemptsProvider로 준다. 여기서 실효값을 같은 자리(maxAttempts)에 옮겨
 * 검사가 SDK의 실제 값을 읽게 한다. 값이 1이 아니면 검사가 실패해 쓰기가 막힌다(fail-closed).
 */
export function createNoRetryDocumentClient(lib, { DynamoDBClient }) {
  const raw = new DynamoDBClient({ maxAttempts: 1 });
  const doc = lib.DynamoDBDocumentClient.from(raw);
  return {
    send: (cmd) => doc.send(cmd),
    config: {
      maxAttempts: raw.config.maxAttempts,
      retryStrategy: async () => ({ maxAttempts: await (await raw.config.retryStrategy()).maxAttemptsProvider() }),
    },
  };
}

// 미연결 Identity 포트. 호출되면 던진다(거짓 성공 금지). 가입 예약이 실패하면 수락이 실패로 끝난다.
export const unconnectedIdentityPort = Object.freeze({
  async reserveSignup() { throw new Error(UNCONNECTED); },
  async findAccountByApplicationId() { throw new Error(UNCONNECTED); },
  async getSignupState() { throw new Error(UNCONNECTED); },
});

/** 테스트와 조립용: 클라이언트·명령·환경을 받아 핸들러 묶음을 만든다. */
export function createPublicHandler({ client, commands, env, identityPort = unconnectedIdentityPort, now }) {
  const tableName = env.BETA_TABLE_NAME;
  if (typeof tableName !== "string" || tableName === "") throw new Error("BETA_TABLE_NAME 미설정");
  const allowedOrigins = new Set(String(env.BETA_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const flags = { BETA_PUBLIC_API: env.BETA_PUBLIC_API === "on" };
  const opts = { client, commands, tableName, ...(now ? { now } : {}) };
  const applicationStore = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const { acceptInvite } = createSignupGate({ inviteStore, identityPort, ...(now ? { now } : {}) });
  const http = createBetaHttpHandlers({ stores: { applicationStore, inviteStore, acceptInvite }, flags, allowedOrigins: [...allowedOrigins] });

  return async function route(event) {
    const method = String(event?.requestContext?.http?.method ?? "").toUpperCase();
    const path = String(event?.rawPath ?? "");
    if (method === "POST" && path === "/beta/apply") return http.handleApply(event);
    if (method === "POST" && path === "/beta/invite") return http.handleInspect(event);
    if (method === "POST" && path === "/beta/invite/accept") return http.handleAccept(event);
    return { statusCode: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "not_found" }) };
  };
}

let cached;
/** Lambda 진입점. 실제 DynamoDB 클라이언트를 한 번만 만든다. */
export async function handler(event) {
  if (!cached) {
    const client = createNoRetryDocumentClient(lib, { DynamoDBClient });
    cached = createPublicHandler({
      client,
      commands: { GetCommand: lib.GetCommand, PutCommand: lib.PutCommand, UpdateCommand: lib.UpdateCommand, DeleteCommand: lib.DeleteCommand, ScanCommand: lib.ScanCommand, TransactWriteCommand: lib.TransactWriteCommand },
      env: process.env,
    });
  }
  return cached(event);
}
