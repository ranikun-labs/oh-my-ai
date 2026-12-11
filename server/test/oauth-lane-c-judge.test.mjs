// RPL-448 Lane C 판정 옵션(H-11): judgeAccount의 stateOnly 옵션. 소비 지점에서 재부여 계정이 영구 거부되는 것을 막는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { judgeAccount, DEV_AI_GRANTED } from "../oauth/account-policy.mjs";

const ACTIVE = { accountId: "a", accountStatus: "ACTIVE", devAiAccess: DEV_AI_GRANTED, version: 2 };

describe("H-11 judgeAccount stateOnly: 상태만 보고 mcpRevokedAfter 비교는 생략한다", () => {
  test("stateOnly이면 at이 없어도 mcpRevokedAfter 때문에 거부되지 않는다(재부여 계정 영구 거부 방지, T57)", () => {
    const status = { ...ACTIVE, mcpRevokedAfter: 5_000 };
    assert.equal(judgeAccount(status, { stateOnly: true }).ok, true);
  });
  test("stateOnly여도 상태 검사(ACTIVE·GRANTED)는 그대로다", () => {
    assert.equal(judgeAccount({ ...ACTIVE, accountStatus: "WITHDRAWN" }, { stateOnly: true }).ok, false);
    assert.equal(judgeAccount({ ...ACTIVE, devAiAccess: "REVOKED" }, { stateOnly: true }).ok, false);
    assert.equal(judgeAccount(undefined, { stateOnly: true }).ok, false);
  });
  test("stateOnly가 없으면 기존 동작(at 없음 → no_issued_at)을 유지한다", () => {
    const status = { ...ACTIVE, mcpRevokedAfter: 5_000 };
    assert.equal(judgeAccount(status, {}).reason, "no_issued_at");
    assert.equal(judgeAccount(status, { at: 6_000 }).ok, true);
    assert.equal(judgeAccount(status, { at: 5_000 }).ok, false);
  });
});
