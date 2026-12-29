// 허용 계정 목록 파서 시험 (RPL-633). 문서 허브 목록은 전체 허용(all)이 없고, 해제 목록과 해시 접두사가 다르다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { parseDisconnectAllowlist, disconnectAccountHash } from "../oauth/disconnect-allowlist.mjs";
import { DOCUMENT_HUB_ACCOUNTS_ENV_NAME, documentHubAccountGate, parseDocumentHubAccounts } from "../oauth/document-hub-accounts.mjs";
import { createAccessVerifier } from "../oauth/verify-access.mjs";

const hubHash = (id) => crypto.createHash("sha256").update("devai-document-hub-allow-v1:" + id, "utf8").digest("hex");
const A = "acct-list-a";
const B = "acct-list-b";
const C = "acct-list-c";

describe("문서 허브 허용 계정 목록", () => {
  test("목록 안 계정만 허용하고, 목록 밖·빈 계정 값은 허용하지 않는다", () => {
    const gate = documentHubAccountGate({ [DOCUMENT_HUB_ACCOUNTS_ENV_NAME]: hubHash(A) + "," + hubHash(B) });
    assert.equal(gate(A), true);
    assert.equal(gate(B), true);
    assert.equal(gate(C), false);
    assert.equal(gate(""), false);
    assert.equal(gate(undefined), false);
    assert.equal(gate(null), false);
  });

  test("값이 없거나, 비었거나, 하나라도 깨졌거나, all이면 아무도 허용하지 않는다", () => {
    const broken = [undefined, "", " ", hubHash(A) + ",zz", hubHash(A) + " ", hubHash(A).toUpperCase(), "all", "ALL", "all," + hubHash(A), hubHash(A) + ","];
    for (const raw of broken) {
      const gate = documentHubAccountGate({ [DOCUMENT_HUB_ACCOUNTS_ENV_NAME]: raw });
      assert.equal(gate(A), false, JSON.stringify(raw));
      assert.equal(parseDocumentHubAccounts(raw), null, JSON.stringify(raw));
    }
  });

  test("다른 목록(해제 목록)의 해시는 문서 허브 목록에서 통하지 않는다", () => {
    const gate = documentHubAccountGate({ [DOCUMENT_HUB_ACCOUNTS_ENV_NAME]: disconnectAccountHash(A) });
    assert.equal(gate(A), false);
  });

  test("중복 해시는 한 계정으로 센다", () => {
    assert.equal(parseDocumentHubAccounts(hubHash(A) + "," + hubHash(A)).count, 1);
  });
});

describe("해제 허용 목록은 지금과 같다", () => {
  test("all은 모든 계정, 해시 목록은 그 계정만, 깨진 값은 null", () => {
    assert.equal(parseDisconnectAllowlist("all")(A), true);
    assert.equal(parseDisconnectAllowlist("all")(""), false);
    const list = parseDisconnectAllowlist(disconnectAccountHash(A));
    assert.equal(list(A), true);
    assert.equal(list(B), false);
    assert.equal(parseDisconnectAllowlist(disconnectAccountHash(A) + ",bad"), null);
    assert.equal(parseDisconnectAllowlist(undefined), null);
  });
});

describe("검증기 기본값은 닫힌다", () => {
  test("문서 허브 판정기를 주지 않으면 기준 시각이 켜져 있어도 문서 권한을 뺀다", async () => {
    const store = {
      getAccessRecord: async () => ({ kind: "mcp-access", resource: "r", scope: "mcp:read documents:read", revoked: false, expiresAt: 2e9, grantId: "g", clientId: "c", accountId: A, issuedAt: 100 }),
      getGrant: async () => ({ revoked: false, clientId: "c", accountId: A, expiresAt: 2e9, consentedAt: 100 }),
      getAccountStatus: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED", mcpRevokedAfter: 0 }),
    };
    const verify = createAccessVerifier({ store, resourceId: "r", requiredScope: "mcp:read", documentScopesSince: 1, now: () => 1000 });
    const v = await verify("tok");
    assert.equal(v.ok, true);
    assert.equal(v.scope, "mcp:read");
  });
});
