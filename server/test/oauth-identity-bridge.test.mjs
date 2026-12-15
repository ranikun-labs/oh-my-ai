// Identity Bridge login_bridge 핸드오프 소비 테스트 (RPL-448 2단계). 가짜 DynamoDB만 쓴다. AWS와 Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { StorageUnavailableError, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { createDisconnectHandoffConsumer, createLoginBridgeConsumer, createLoginInteractionHandler, DISCONNECT_PURPOSE, LOGIN_BRIDGE_PURPOSE } from "../oauth/identity-bridge.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const HANDOFF = "assembly-identity-handoff";
const NOW = 1_800_000_000;
const NONCE = "test-only-nonce-0123456789abcdef0123456789abcdef";
const BINDING = "test-only-binding-hash";
const CLIENT_ID = "rpl448-bridge-client";
const ACCOUNT = "acct-bridge-1";

function setup({ purpose = LOGIN_BRIDGE_PURPOSE, expiresAt = NOW + 60, consented = true, consumedAt } = {}) {
  const ddb = createFakeDynamo({ schemas: { [HANDOFF]: Object.freeze(["nonceHash"]) } });
  const item = { nonceHash: sha256Hex(NONCE), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: BINDING, createdAt: NOW - 1, expiresAt };
  if (purpose !== null) item.purpose = purpose; // null이면 purpose 속성을 넣지 않는다
  if (consented) item.consentedAt = NOW - 2;
  if (consumedAt !== undefined) item.consumedAt = consumedAt;
  ddb.rawPut(HANDOFF, item);
  const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW });
  return { ddb, consumer };
}

const DENIED = { ok: false, status: 403, error: "login_denied" };

describe("login_bridge 소비 (계약 §10.2 4단계, §17.2.b 조건식 + purpose)", () => {
  test("정상: 1회 소비하면 accountId를 돌려준다", async () => {
    const { consumer } = setup();
    const res = await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
    assert.equal(res.ok, true);
    assert.equal(res.accountId, ACCOUNT);
  });

  test("소비됨: 두 번째 소비는 거부이고 성공 응답과 구분되지 않는다", async () => {
    const { consumer } = setup();
    await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("만료: 만료 뒤에는 거부다", async () => {
    const { consumer } = setup({ expiresAt: NOW - 1 });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("purpose 불일치(disconnect 핸드오프를 login_bridge로): 거부다", async () => {
    const { consumer } = setup({ purpose: "disconnect" });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("purpose가 없는 기존 핸드오프는 거부다(fail-closed)", async () => {
    const { consumer } = setup({ purpose: null });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("결합값 또는 clientId가 다르면 거부다", async () => {
    const { consumer } = setup();
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: "other", clientId: CLIENT_ID }), DENIED);
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: "other-client" }), DENIED);
  });

  test("동의 기록(consentedAt)이 없으면 거부다", async () => {
    const { consumer } = setup({ consented: false });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("알 수 없는 nonce는 거부다", async () => {
    const { consumer } = setup();
    assert.deepEqual(await consumer.consume({ nonce: "no-such-nonce", bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("Identity·저장소 장애(스로틀)는 503 StorageUnavailable 오류다", async () => {
    const { ddb } = setup();
    const throttled = { config: ddb.client.config, send: async () => { throw Object.assign(new Error("t"), { name: "ProvisionedThroughputExceededException" }); } };
    const consumer = createLoginBridgeConsumer({ client: throttled, commands, tableName: HANDOFF, now: () => NOW });
    await assert.rejects(consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), (err) => err instanceof StorageUnavailableError);
  });

  test("nonce 원문이 없으면 저장소에 묻지 않고 거부다", async () => {
    const { consumer } = setup();
    assert.deepEqual(await consumer.consume({ nonce: "", bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });
});

describe("interactionHandler 주입점 (성공도 세션 연결 전이라 503으로 닫는다)", () => {
  test("설정(콜백 경로·nonce 파라미터)이 없으면 만들지 않는다", () => {
    const { consumer } = setup();
    assert.throws(() => createLoginInteractionHandler({ consumer, callbackPath: "", nonceParam: "n" }));
    assert.throws(() => createLoginInteractionHandler({ consumer, callbackPath: "/cb", nonceParam: "" }));
  });

  test("다른 경로는 404이고, 콜백에서 소비에 성공해도 세션을 만들지 않으니 503이다", async () => {
    const { consumer } = setup();
    const handler = createLoginInteractionHandler({
      consumer, callbackPath: "/interaction/login-callback", nonceParam: "bridge",
      readCallback: () => ({ bindingHash: BINDING, clientId: CLIENT_ID }),
    });
    assert.equal((await handler({ path: "/interaction/other", query: "" })).statusCode, 404);
    const ok = await handler({ path: "/interaction/login-callback", query: `?bridge=${NONCE}` });
    assert.equal(ok.statusCode, 503);
    assert.equal(JSON.parse(ok.body).error, "LoginUnavailable");
  });

  test("거부된 콜백은 403 login_denied이다(사유를 구분하지 않는다)", async () => {
    const { consumer } = setup();
    const handler = createLoginInteractionHandler({
      consumer, callbackPath: "/interaction/login-callback", nonceParam: "bridge",
      readCallback: () => ({ bindingHash: BINDING, clientId: CLIENT_ID }),
    });
    const res = await handler({ path: "/interaction/login-callback", query: "?bridge=wrong" });
    assert.equal(res.statusCode, 403);
    assert.equal(JSON.parse(res.body).error, "login_denied");
  });
});

describe("소비 뒤 account_status 재확인 (계약 §10.2 4단계)", () => {
  test("계정이 ACTIVE이고 devAiAccess가 GRANTED면 통과한다", async () => {
    const { ddb } = setup();
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED" }) });
    assert.equal((await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID })).ok, true);
  });

  test("탈퇴 등 ACTIVE가 아니면 거부다(세션을 만들지 않는다)", async () => {
    const { ddb } = setup();
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "WITHDRAWN", devAiAccess: "GRANTED" }) });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("devAiAccess가 GRANTED가 아니면 거부다", async () => {
    const { ddb } = setup();
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: null }) });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("계정 상태 읽기가 실패하면 503 오류다(없음으로 보지 않는다)", async () => {
    const { ddb } = setup();
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW, accountStatusOf: async () => { throw new Error("read failed"); } });
    await assert.rejects(consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), (err) => err instanceof StorageUnavailableError);
  });
});

describe("disconnect 핸드오프 소비 (계약 §10.2.b purpose = disconnect 조건식)", () => {
  function setupDisconnect({ purpose = DISCONNECT_PURPOSE, disconnectKey = "dk-test-1", withKey = true } = {}) {
    const ddb = createFakeDynamo({ schemas: { [HANDOFF]: Object.freeze(["nonceHash"]) } });
    const item = { nonceHash: sha256Hex(NONCE), accountId: ACCOUNT, clientId: CLIENT_ID, bindingHash: BINDING, createdAt: NOW - 1, expiresAt: NOW + 60, purpose, interactionUid: "iuid-1" };
    if (withKey) item.disconnectKey = disconnectKey;
    ddb.rawPut(HANDOFF, item);
    return createDisconnectHandoffConsumer({ client: ddb.client, commands, tableName: HANDOFF, now: () => NOW });
  }

  test("정상: 1회 소비하면 accountId와 disconnectKey를 돌려준다", async () => {
    const consumer = setupDisconnect();
    const res = await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
    assert.equal(res.ok, true);
    assert.equal(res.accountId, ACCOUNT);
    assert.equal(res.disconnectKey, "dk-test-1");
  });

  test("재사용은 거부다", async () => {
    const consumer = setupDisconnect();
    await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("login_bridge 핸드오프를 disconnect로 소비하면 거부다(purpose 교차 거부)", async () => {
    const consumer = setupDisconnect({ purpose: LOGIN_BRIDGE_PURPOSE });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });

  test("disconnectKey가 없는 핸드오프는 거부다", async () => {
    const consumer = setupDisconnect({ withKey: false });
    assert.deepEqual(await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT_ID }), DENIED);
  });
});
