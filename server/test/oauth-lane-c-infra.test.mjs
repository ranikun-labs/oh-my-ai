// RPL-448 Lane C 핸드오프 픽스처 드리프트 검사(I-2). 가짜 DynamoDB의 조건식·키 검사 자체는 oauth-fake-dynamo.test.mjs가 맡는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { HANDOFF_FIELDS, HANDOFF_TABLE, makeHandoffRecord, seedHandoff } from "./oauth/fake-core.mjs";

describe("I-2 드리프트: 핸드오프 레코드 필드 집합은 계약 §17.2.b와 같다", () => {
  test("makeHandoffRecord가 만드는 속성 집합이 고정 목록과 정확히 같다", () => {
    const rec = makeHandoffRecord({ nonce: "x".repeat(43), accountId: "a", clientId: "c", bindingHash: "h", createdAt: 1000 });
    assert.deepEqual(Object.keys(rec).sort(), [...HANDOFF_FIELDS].sort());
    assert.equal(rec.expiresAt, 1060, "expiresAt = createdAt + 60");
    assert.equal(rec.ttl, 1070, "ttl = createdAt + 70");
    assert.ok(!Object.values(rec).includes("x".repeat(43)), "nonce 원문은 레코드에 없다");
  });

  test("seedHandoff는 기본 표의 핸드오프 테이블에 nonceHash를 키로 넣는다", () => {
    const ddb = createFakeDynamo();
    const rec = makeHandoffRecord({ nonce: "n".repeat(43), accountId: "a", clientId: "c", bindingHash: "h", createdAt: 1000 });
    seedHandoff(ddb, rec);
    assert.equal(ddb.rawGet(HANDOFF_TABLE, { nonceHash: rec.nonceHash }).clientId, "c");
  });
});
