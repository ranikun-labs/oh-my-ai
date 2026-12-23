// RPL-447 G1 2단계 시험: 2단계가 갱신하는 Interaction 행 키가 oidc-provider 어댑터가 쓰는 키와 같다(계약 §10.2 G1, 발효본 4427d5c).
// 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDynamoAdapterFactory, pkFor } from "../oauth/dynamo-adapter.mjs";
import { createHandoffStep2 } from "../oauth/handoff-step2.mjs";
import { authTxKey, clientEpochKey } from "../oauth/consent-store.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const STATE = "g1-key-state";
const CONS = "g1-key-consent";
const CLIENT = "claude-client";
const UID = "uid-key-1";
const TX = "tx-g1-key-000001";
const NOW = 1_000_000;

describe("G1 2단계 · Interaction 행 키 일치", () => {
  test("어댑터가 쓴 Interaction 행의 pk는 Interaction#<uid>(해시 없음)이고, 2단계 키와 같다", async () => {
    const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands, tableName: STATE, now: () => NOW })("Interaction");
    await adapter.upsert(UID, { clientId: CLIENT, purpose: "login", scope: "mcp:read" }, 600);
    assert.equal(pkFor("Interaction", UID), `Interaction#${UID}`, "Interaction은 해시 모델이 아니다");
    assert.notEqual(ddb.rawGet(STATE, { pk: `Interaction#${UID}` }), undefined, "어댑터는 Interaction#uid 키로 쓴다");
  });

  test("2단계는 어댑터가 쓴 바로 그 Interaction 행에 소비 표식과 accountId를 쓴다", async () => {
    const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
    const adapter = createDynamoAdapterFactory({ client: ddb.client, commands, tableName: STATE, now: () => NOW })("Interaction");
    await adapter.upsert(UID, { clientId: CLIENT, purpose: "login", scope: "mcp:read" }, 600);
    ddb.rawPut(CONS, { pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
    const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
    await step2.commit({ cookieUid: UID, interactionUid: UID, transactionId: TX, accountId: "acct-1", clientId: CLIENT, consentedAt: NOW - 3, consentRef: "ref-key-1", resource: "https://mcp.example.test/mcp", scope: "mcp:read", now: NOW });
    const row = ddb.rawGet(STATE, { pk: `Interaction#${UID}` });
    assert.equal(row.handoffConsumedAt, NOW);
    assert.equal(row.accountId, "acct-1");
    assert.equal(ddb.rawGet(CONS, { pk: clientEpochKey(CLIENT) }), undefined, "이 경로는 에폭을 올리지 않는다");
  });
});
