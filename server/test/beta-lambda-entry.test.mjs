// 베타 Lambda 진입점 시험 (RPL-525). fake DynamoDB만 쓴다. AWS·SES를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createPublicHandler, unconnectedIdentityPort, createNoRetryDocumentClient } from "../beta/lambda-public.mjs";
import { createOperatorHandler, isApiEvent } from "../beta/lambda-operator.mjs";
import { verifyNoRetryClient } from "../beta/common.mjs";

const TABLE = "beta-lambda-entry-test";

function counted() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  const sends = [];
  const client = { config: fake.client.config, send(cmd) { sends.push(cmd?.constructor?.name ?? "?"); return fake.client.send(cmd); } };
  return { fake, client, sends };
}

const applyEvent = {
  requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
  rawPath: "/beta/apply",
  headers: { origin: "https://beta.example.invalid" },
  body: JSON.stringify({ email: "lambda-entry@example.com", name: "진입점", introduction: "", ageConfirmed: true }),
  isBase64Encoded: false,
};

test("(H1) 공개 진입점: BETA_PUBLIC_API가 없으면 404이고 DynamoDB를 건드리지 않는다", async () => {
  const c = counted();
  const h = createPublicHandler({ client: c.client, commands, env: { BETA_TABLE_NAME: TABLE, BETA_ALLOWED_ORIGINS: "https://beta.example.invalid" } });
  const r = await h(applyEvent);
  assert.equal(r.statusCode, 404);
  assert.equal(c.sends.length, 0, "꺼진 상태에서 저장소를 읽거나 쓰지 않는다");
});

test("(H2) 공개 진입점: 플래그가 정확히 on이 아니면(true·1) 여전히 404다", async () => {
  for (const v of ["true", "1", "ON", "yes"]) {
    const c = counted();
    const h = createPublicHandler({ client: c.client, commands, env: { BETA_TABLE_NAME: TABLE, BETA_ALLOWED_ORIGINS: "https://beta.example.invalid", BETA_PUBLIC_API: v } });
    const r = await h(applyEvent);
    assert.equal(r.statusCode, 404, `BETA_PUBLIC_API=${v} 는 켜지 않는다`);
    assert.equal(c.sends.length, 0);
  }
});

test("(H3) 공개 진입점: BETA_PUBLIC_API=on이면 경로가 열린다(404가 아니다)", async () => {
  const c = counted();
  const h = createPublicHandler({ client: c.client, commands, env: { BETA_TABLE_NAME: TABLE, BETA_ALLOWED_ORIGINS: "https://beta.example.invalid", BETA_PUBLIC_API: "on" } });
  const r = await h(applyEvent);
  assert.notEqual(r.statusCode, 404);
});

test("(H4) 운영자 진입점: API 이벤트(requestContext)는 거부하고 저장소를 건드리지 않는다", async () => {
  const c = counted();
  const h = createOperatorHandler({ client: c.client, commands, tableName: TABLE, logger: { log() {} } });
  const r = await h({ requestContext: { http: { method: "POST" } }, action: "list" });
  assert.deepEqual(r, { ok: false, reason: "api_event_rejected" });
  assert.equal(c.sends.length, 0);
  assert.equal(isApiEvent({ rawPath: "/x" }), true);
});

test("(H5) 운영자 진입점: 직접 invoke(API 이벤트가 아님)는 받는다. 허용되지 않은 동작은 거부한다", async () => {
  const c = counted();
  const h = createOperatorHandler({ client: c.client, commands, tableName: TABLE, logger: { log() {} } });
  const r = await h({ action: "drop-table" });
  assert.deepEqual(r, { ok: false, reason: "unknown_action" });
  assert.equal(isApiEvent({ action: "list" }), false);
});

test("(H6) 쓰기 클라이언트 래퍼는 재시도 없음(maxAttempts 1)을 검사에 보인다", async () => {
  const { DynamoDBClient } = await import("@aws-sdk/client-dynamodb");
  const lib = await import("@aws-sdk/lib-dynamodb");
  const wrapped = createNoRetryDocumentClient(lib, { DynamoDBClient });
  assert.equal(await verifyNoRetryClient(wrapped), true);
  // 재시도가 3이면 같은 검사가 막아야 한다(fail-closed 확인).
  const three = { send: () => {}, config: { maxAttempts: 3, retryStrategy: async () => ({ maxAttempts: 3 }) } };
  assert.equal(await verifyNoRetryClient(three), false);
});

test("(H7) 미연결 Identity 포트는 호출되면 던진다(거짓 성공 없음)", async () => {
  await assert.rejects(unconnectedIdentityPort.reserveSignup({}), /identity_unconnected/);
  await assert.rejects(unconnectedIdentityPort.getSignupState("x"), /identity_unconnected/);
});
