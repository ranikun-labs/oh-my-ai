// RPL-447 G1 1단계 시험: 핸드오프 consentedAt 은 서버 시계 + O-2(10초)를 넘어 미래일 수 없다(계약 §10.2 G1, §17.2.b).
// 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createHandoffStore, HandoffRejectedError } from "../oauth/handoff-store.mjs";
import { createLoginBridgeConsumer } from "../oauth/identity-bridge.mjs";
import { sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { HANDOFF_TABLE, makeHandoffRecord, seedHandoff } from "./oauth/fake-core.mjs";

const CLIENT = "claude-client";
const BINDING = "b".repeat(64);
const NONCE = "n".repeat(43);
const NOW = 1_000_000;

function seed(consentedAt, extra = {}) {
  const ddb = createFakeDynamo();
  seedHandoff(ddb, { ...makeHandoffRecord({ nonce: NONCE, accountId: "acct-1", clientId: CLIENT, bindingHash: BINDING, createdAt: NOW, consentedAt }), purpose: "login_bridge", scope: "mcp:read", ...extra });
  return ddb;
}

describe("G1 1단계 · 핸드오프 consentedAt 미래 시각 거부(O-2 = 10초)", () => {
  test("핸드오프 consume: consentedAt이 now+10초(경계)면 통과한다", async () => {
    const ddb = seed(NOW + 10);
    const store = createHandoffStore({ client: ddb.client, commands, tableName: HANDOFF_TABLE });
    const out = await store.consume(NONCE, BINDING, CLIENT, NOW);
    assert.equal(out.consentedAt, NOW + 10);
  });

  test("핸드오프 consume: consentedAt이 now+11초면 거부하고 소비 표식을 쓰지 않는다", async () => {
    const ddb = seed(NOW + 11);
    const store = createHandoffStore({ client: ddb.client, commands, tableName: HANDOFF_TABLE });
    await assert.rejects(store.consume(NONCE, BINDING, CLIENT, NOW), HandoffRejectedError);
    const rec = ddb.rawGet(HANDOFF_TABLE, { nonceHash: sha256Hex(NONCE) });
    assert.equal(rec.consumedAt, undefined, "거부된 소비는 1회성 표식을 남기지 않는다");
  });

  test("login_bridge consume: consentedAt이 now+11초면 일반 거부(403)를 돌려준다", async () => {
    const ddb = seed(NOW + 11);
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF_TABLE, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED" }) });
    const out = await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT });
    assert.equal(out.ok, false);
    assert.equal(out.status, 403);
  });

  test("login_bridge consume: consentedAt이 now+10초면 통과한다(경계)", async () => {
    const ddb = seed(NOW + 10);
    const consumer = createLoginBridgeConsumer({ client: ddb.client, commands, tableName: HANDOFF_TABLE, now: () => NOW, accountStatusOf: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED" }) });
    const out = await consumer.consume({ nonce: NONCE, bindingHash: BINDING, clientId: CLIENT });
    assert.equal(out.ok, true);
    assert.equal(out.accountId, "acct-1");
  });
});
