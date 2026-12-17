// RPL-447 G3 · 발급 경계의 동의 세대 가드 고정 테스트(계약 §10.2.c-4·RC-1·동의 유효성 (c)).
// 같은 consentVersion에서 Consent#의 consentedAt이 Grant의 consentedAt과 다르면 code를 쓰지 않는다.
// 이 가드는 완화하지 않는다. 허용 오차(tolerance)도 넣지 않는다. 같은 값일 때만 통과한다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDynamoAdapterFactory, issuanceKey, issuanceSnapshotScope, pkFor } from "../oauth/dynamo-adapter.mjs";
import { clientEpochKey, consentKey } from "../oauth/consent-store.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const ACC = "acct-gen-1";
const CLI = "gen-client";
const TOKEN = "gen-token-table";
const CONSENT = "gen-consent-table";
const STATUS = "gen-status-table";
const A = 1797480000; // 동의 세대 시각(grant가 묶인 값)

// assemble.mjs의 issueGuard와 같은 조건(세대·에폭·계정 cutoff). 여기서는 발급 경계의 조건만 재현한다.
function issueGuard({ accountId, clientId, grantConsentedAt, now: t, pinnedVersion, pinnedEpoch }) {
  return [
    { ConditionCheck: { TableName: CONSENT, Key: { pk: consentKey(accountId, clientId) },
      ConditionExpression: "#ca = :gen AND (attribute_not_exists(#dc) OR #dc < :gen) AND #ca > :floor AND #vt = :ver",
      ExpressionAttributeNames: { "#ca": "consentedAt", "#dc": "disconnectedAt", "#vt": "consentVersion" },
      ExpressionAttributeValues: { ":gen": grantConsentedAt, ":floor": t - 8 * 3600, ":ver": pinnedVersion } } },
    { ConditionCheck: { TableName: CONSENT, Key: { pk: clientEpochKey(clientId) },
      ConditionExpression: "#ep = :ep", ExpressionAttributeNames: { "#ep": "epoch" }, ExpressionAttributeValues: { ":ep": pinnedEpoch } } },
    { ConditionCheck: { TableName: STATUS, Key: { accountId },
      ConditionExpression: "attribute_not_exists(#mr) OR #mr < :gen", ExpressionAttributeNames: { "#mr": "mcpRevokedAfter" },
      ExpressionAttributeValues: { ":gen": grantConsentedAt } } },
  ];
}

function setup({ consentedAt, grantAt = A, version = "v-gen-1" }) {
  const ddb = createFakeDynamo({ schemas: { [TOKEN]: Object.freeze(["pk"]), [CONSENT]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]) } });
  ddb.rawPut(TOKEN, { pk: pkFor("Grant", "grant-gen-1"), accountId: ACC, clientId: CLI, consentedAt: grantAt, payload: { accountId: ACC, clientId: CLI } });
  ddb.rawPut(CONSENT, { pk: consentKey(ACC, CLI), accountId: ACC, clientId: CLI, consentedAt, consentVersion: version });
  ddb.rawPut(CONSENT, { pk: clientEpochKey(CLI), epoch: 1 });
  ddb.rawPut(STATUS, { accountId: ACC });
  const adapterFor = createDynamoAdapterFactory({ client: ddb.client, commands, tableName: TOKEN, now: () => A + 5, issueGuard });
  return { ddb, adapterFor };
}

async function issueCode(adapterFor, version = "v-gen-1") {
  return issuanceSnapshotScope.run(new Map([[issuanceKey(ACC, CLI), { version, epoch: 1 }]]), () =>
    adapterFor("AuthorizationCode").upsert("code-gen-1", { grantId: "grant-gen-1", accountId: ACC, clientId: CLI }, 600));
}

describe("G3 · 발급 경계 동의 세대 가드 고정(계약 §10.2.c-4, 동의 유효성 (c))", () => {
  test("대조군: Consent#의 consentedAt이 grant와 같으면(같은 세대) code를 쓴다", async () => {
    const { ddb, adapterFor } = setup({ consentedAt: A });
    await issueCode(adapterFor);
    assert.ok(ddb.rawGet(TOKEN, { pk: pkFor("AuthorizationCode", "code-gen-1") }), "같은 세대면 code가 저장된다");
  });

  test("같은 consentVersion에서 Consent#의 consentedAt이 1초라도 다르면 code를 쓰지 않는다(허용 오차 없음)", async () => {
    const { ddb, adapterFor } = setup({ consentedAt: A + 1 });
    await assert.rejects(issueCode(adapterFor), (err) => err?.name === "InvalidGrant", "가드가 세대 불일치를 InvalidGrant로 막는다");
    assert.equal(ddb.rawGet(TOKEN, { pk: pkFor("AuthorizationCode", "code-gen-1") }), undefined, "막힌 뒤 code 항목이 없다");
  });

  test("같은 consentedAt이라도 consentVersion이 고정값과 다르면 code를 쓰지 않는다(세대 전환)", async () => {
    const { ddb, adapterFor } = setup({ consentedAt: A, version: "v-gen-2" });
    await assert.rejects(issueCode(adapterFor, "v-gen-1"), (err) => err?.name === "InvalidGrant");
    assert.equal(ddb.rawGet(TOKEN, { pk: pkFor("AuthorizationCode", "code-gen-1") }), undefined);
  });
});
