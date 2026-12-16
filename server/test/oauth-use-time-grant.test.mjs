// RPL-448 사용 시점 Grant 확인 (계약 §7.5 3단계, §4.7). 토큰 쓰기는 Grant 폐기만 확인하고, 실제 접근은 사용할 때 Grant를 다시 본다.
// 가짜 DynamoDB와 실제 어댑터만 쓴다. AWS를 호출하지 않는다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import { createDynamoAdapterFactory, pkFor } from "../oauth/dynamo-adapter.mjs";
import { createAccessVerifier } from "../oauth/verify-access.mjs";

const TOK = "use-time-token-table";
const ACC = "test-only-account";
const CLI = "test-only-client";
const RESOURCE = "https://m.example.test/mcp";
const T_ISSUE = 100; // 발급 시각
const T_USE = 200; // 사용 시각 (만료 전)
const sha = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

function setup() {
  const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
  const factory = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T_ISSUE });
  // 실제 접근 검증기의 읽기 저장소. 같은 테이블을 강한 일관성으로 읽는다고 가정한다(verify-access.mjs 주석 참조).
  const store = {
    getAccessRecord: async (hash) => {
      const it = ddb.rawGet(TOK, { pk: `AccessToken#${hash}` });
      if (!it) return undefined;
      return { ...it, kind: it.kind, resource: it.resource, scope: it.scope ?? "mcp:read", revoked: it.revoked };
    },
    getGrant: async (grantId) => ddb.rawGet(TOK, { pk: pkFor("Grant", grantId) }),
    getAccountStatus: async () => ({ accountStatus: "ACTIVE", devAiAccess: "GRANTED", version: 1 }),
  };
  const verify = createAccessVerifier({ store, resourceId: RESOURCE, requiredScope: "mcp:read", now: () => T_USE });
  return { ddb, factory, verify };
}

const grantPayload = { accountId: ACC, clientId: CLI, grantId: "g-use" };

describe("(a) MCP 읽기 경로: Grant가 폐기되었거나 만료되면 401로 거부한다", () => {
  test("발급 후 Grant가 폐기되면 토큰은 살아 있어도 401 grant_revoked", async () => {
    const { ddb, factory, verify } = setup();
    await factory("Grant").upsert("g-use", grantPayload, 3600);
    await factory("AccessToken").upsert("at-a1", { ...grantPayload, resource: RESOURCE, scope: "mcp:read" }, 3600);
    assert.equal((await verify("at-a1")).ok, true, "전제: 폐기 전에는 접근이 허용된다");
    const tokenRecord = ddb.rawGet(TOK, { pk: `AccessToken#${sha("at-a1")}` });
    await factory("Grant").revokeGrantRecord("g-use");
    // 폐기는 토큰 레코드를 정리한다. 정리가 아직 보이지 않는 창(지연·재시도 중)을 재현하려고 레코드를 되돌린다.
    // 이때 검증기는 Grant 폐기 확인으로 거부해야 한다(계약 §7.5 3단계).
    ddb.rawPut(TOK, tokenRecord);
    const r = await verify("at-a1");
    assert.equal(r.ok, false);
    assert.equal(r.status, 401);
    assert.equal(r.reason, "grant_revoked");
  });

  test("Grant 만료 시각이 지나면 토큰이 살아 있어도 401 grant_expired", async () => {
    const { factory, verify } = setup();
    await factory("Grant").upsert("g-use", grantPayload, 60); // grant.expiresAt = 160 < T_USE(200)
    await factory("AccessToken").upsert("at-a2", { ...grantPayload, resource: RESOURCE, scope: "mcp:read" }, 3600);
    const r = await verify("at-a2");
    assert.equal(r.ok, false);
    assert.equal(r.reason, "grant_expired");
  });
});

describe("(b) refresh 경로: 폐기된 Grant는 provider에 보이지 않아 refresh가 거부된다", () => {
  test("폐기된 Grant의 find는 undefined다(refresh·code 교환의 validateGrant가 invalid_grant로 닫힌다)", async () => {
    const { factory } = setup();
    await factory("Grant").upsert("g-use", grantPayload, 3600);
    assert.notEqual(await factory("Grant").find("g-use"), undefined, "전제: 폐기 전에는 보인다");
    await factory("Grant").revokeGrantRecord("g-use");
    assert.equal(await factory("Grant").find("g-use"), undefined);
  });
});

describe("(c) 해제와 code 교환 경쟁: 해제 뒤 교환으로 저장된 토큰도 사용 시 거부된다", () => {
  test("해제가 Grant를 먼저 폐기하면 늦은 토큰 쓰기는 거부되고 토큰은 남지 않는다", async () => {
    const { ddb, factory, verify } = setup();
    await factory("Grant").upsert("g-use", grantPayload, 3600);
    await factory("Grant").revokeGrantRecord("g-use");
    // 토큰 쓰기는 Grant 폐기를 조건으로 확인한다(dynamo-adapter.mjs:355-360). 폐기 뒤 쓰기는 실패해야 한다.
    await assert.rejects(factory("AccessToken").upsert("at-c1", { ...grantPayload, resource: RESOURCE, scope: "mcp:read" }, 3600));
    assert.equal(ddb.rawGet(TOK, { pk: `AccessToken#${sha("at-c1")}` }), undefined, "거부된 쓰기는 토큰을 남기지 않는다");
    assert.equal((await verify("at-c1")).reason, "unknown_token");
  });

  test("토큰이 해제 전에 저장되고 해제가 뒤따르면 사용 시 401 grant_revoked(쓰기 뒤 해제 경쟁)", async () => {
    const { ddb, factory, verify } = setup();
    await factory("Grant").upsert("g-use", grantPayload, 3600);
    await factory("AccessToken").upsert("at-c2", { ...grantPayload, resource: RESOURCE, scope: "mcp:read" }, 3600);
    const tokenRecord = ddb.rawGet(TOK, { pk: `AccessToken#${sha("at-c2")}` });
    await factory("Grant").revokeGrantRecord("g-use");
    ddb.rawPut(TOK, tokenRecord); // 정리 지연 창 재현
    const r = await verify("at-c2");
    assert.equal(r.ok, false);
    assert.equal(r.reason, "grant_revoked");
  });
});
