// RPL-448 D472-R10-m01: /revoke가 RT 회전과 경쟁해 졌을 때와, /token의 실제 재사용 탐지 때의 폐기 범위를 나눠 검사한다.
// 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
//  (a) /revoke 경쟁: Grant와 기존 AT는 유지, 경쟁으로 새로 생긴 미소비 RT만 폐기, 소비 기록은 보존.
//  (b) /token 실제 재사용: Grant를 폐기한다(회귀 확인).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createFakeDynamo, commands as fakeCommands } from "./oauth/fake-dynamo.mjs";
import { createDynamoAdapterFactory, pkFor, runInRevocationScope } from "../oauth/dynamo-adapter.mjs";

const TOK = "r10-token-table";
const ACC = "test-only-account";
const CLI = "test-only-client";
const T = 100;

function setup() {
  const ddb = createFakeDynamo({ schemas: { [TOK]: Object.freeze(["pk"]) } });
  ddb.rawPut(TOK, { pk: pkFor("Grant", "g-r10"), model: "Grant", grantId: "g-r10", accountId: ACC, clientId: CLI, consentedAt: T });
  ddb.rawPut(TOK, { pk: pkFor("AccessToken", "at-r10"), model: "AccessToken", grantId: "g-r10", accountId: ACC, clientId: CLI });
  // 폐기 대상 RT: 정책 검사(미소비 확인)는 통과했고, 그 뒤 회전이 소비했다.
  ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-old"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI, consumed: T + 1 });
  // 경쟁으로 새로 생긴 RT(회전의 후속). 미소비다.
  ddb.rawPut(TOK, { pk: pkFor("RefreshToken", "rt-new"), model: "RefreshToken", grantId: "g-r10", accountId: ACC, clientId: CLI });
  const adapter = createDynamoAdapterFactory({ client: ddb.client, commands: fakeCommands, tableName: TOK, now: () => T })("RefreshToken");
  return { ddb, adapter };
}

describe("D472-R10-m01 · /revoke 경쟁은 grant를 죽이지 않는다", () => {
  test("(a) /revoke와 회전이 경쟁하면 Grant·기존 AT는 유지, 경쟁 RT만 폐기, 소비 기록 보존", async () => {
    const { ddb, adapter } = setup();
    await runInRevocationScope(() => adapter.destroy("rt-old"));
    const g = ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") });
    assert.equal(g.revoked, undefined, "/revoke 경쟁은 grant를 폐기 표시하지 않는다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("AccessToken", "at-r10") }), undefined, "기존 AT는 유지된다");
    assert.equal(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-new") }), undefined, "경쟁으로 생긴 미소비 RT는 폐기된다");
    const old = ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-old") });
    assert.notEqual(old, undefined, "소비 기록(재사용 탐지 증거)은 남는다");
    assert.equal(old.consumed, T + 1);
  });

  test("(b) /token의 실제 재사용 탐지는 Grant를 폐기한다(회귀 확인)", async () => {
    const { ddb, adapter } = setup();
    await adapter.destroy("rt-old"); // 재사용 탐지 경로: revocation 범위 밖
    const g = ddb.rawGet(TOK, { pk: pkFor("Grant", "g-r10") });
    assert.notEqual(g.revoked, undefined, "실제 재사용이면 grant를 폐기한다");
    assert.notEqual(ddb.rawGet(TOK, { pk: pkFor("RefreshToken", "rt-old") }), undefined, "소비 기록은 남는다");
  });
});
