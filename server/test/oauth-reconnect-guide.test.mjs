// OAuth 호스트 오류 응답의 재연결 안내 (RPL-447). 상태 코드와 error 값은 그대로이고 guide 필드만 더해진다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createConsentHandler } from "../oauth/consent-flow.mjs";
import { RECONNECT_GUIDE } from "../oauth/user-guide.mjs";

describe("재연결 안내", () => {
  test("문구는 FE 동의 화면과 같은 의미다", () => {
    assert.equal(RECONNECT_GUIDE, "연결이 완료되지 않았어요. 잠시 뒤 Claude로 돌아가 다시 연결해 주세요.");
  });
  test("동의 단계 403(쿠키 없음, RC-2(c) 해당)은 403 consent_denied 그대로이고 guide가 붙는다", async () => {
    const handler = createConsentHandler({ provider: {}, base: "/interaction", consentStore: { get() {} }, accountStatusOf: async () => ({}), now: () => 1 });
    const r = await handler({ path: "/interaction/uid-1", headers: {}, invokeNode: async () => ({}) });
    assert.equal(r.statusCode, 403);
    const body = JSON.parse(r.body);
    assert.equal(body.error, "consent_denied");
    assert.equal(body.guide, RECONNECT_GUIDE);
  });
});
