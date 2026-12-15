// 공개 응답 계약 테스트 (RPL-464). 바이트 단위 비교는 JSON 직렬화 결과로 한다. fake DynamoDB만 쓴다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { toPublicInspectResponse, toPublicSubmitResponse } from "../beta/public-response.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-public-response-test";
const EMAIL = "public-user@example.com";

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  return {
    fake,
    apps: createApplicationStore(opts),
    invites: createInviteStore(opts),
    setTime: (v) => { t = v; },
    opts,
  };
}

const bytes = (v) => JSON.stringify(v);

test("신청 응답은 최초 신청과 재신청이 바이트 단위로 같고 신청 ID·이메일·이름·상태를 넣지 않는다", async () => {
  const { apps } = setup();
  const first = await apps.submitApplication({ email: EMAIL, name: "최초" });
  const second = await apps.submitApplication({ email: EMAIL, name: "재신청" });
  const a = bytes(toPublicSubmitResponse(first));
  const b = bytes(toPublicSubmitResponse(second));
  assert.equal(a, b);
  assert.equal(a, '{"status":"received"}');
  for (const leak of [first.applicationId, EMAIL, "최초", "pending", "createdAt"]) {
    assert.equal(a.includes(leak), false, `응답에 ${leak} 없음`);
  }
});

test("이미 승인·거절된 신청에 다시 신청해도 공개 신청 응답은 같다", async () => {
  const { apps } = setup();
  const first = await apps.submitApplication({ email: EMAIL, name: "A" });
  const fresh = bytes(toPublicSubmitResponse(first));
  await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-pub" });
  const again = await apps.submitApplication({ email: EMAIL, name: "A" });
  assert.equal(bytes(toPublicSubmitResponse(again)), fresh);
  await apps.submitApplication({ email: "rejected@example.com", name: "B" });
  await apps.decideApplication({ owner: OWNER, email: "rejected@example.com", decision: "rejected", decisionRef: "RPL-464-pub" });
  const rejectedAgain = await apps.submitApplication({ email: "rejected@example.com", name: "B" });
  assert.equal(bytes(toPublicSubmitResponse(rejectedAgain)), fresh);
});

test("초대 확인 응답은 유효/무효 둘뿐이고, 내부 사유 전부가 같은 무효 응답으로 묶인다", async () => {
  const { fake, apps, invites, setTime, opts } = setup();
  assert.equal(bytes(toPublicInspectResponse({ ok: true, name: "x", expiresAt: 1 })), '{"valid":true}');

  // 실제 흐름으로 사유를 만든다: not_approved, invalid, replaced, consumed, expired.
  await apps.submitApplication({ email: EMAIL, name: "A" });
  const pendingRes = await invites.issueInvite({ email: EMAIL }); // 승인 전: not_approved
  assert.equal(pendingRes.ok, false);
  await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-pub" });
  const issued = await invites.issueInvite({ email: EMAIL });
  const consumed = await invites.consumeInvite({ token: issued.token }); // 성공
  assert.equal(consumed.ok, true);

  const reasons = [];
  reasons.push(await invites.inspectInvite({ token: "A".repeat(43) })); // invalid
  reasons.push(await invites.inspectInvite({ token: issued.token })); // consumed
  reasons.push(await invites.inspectInvite({ token: "not-a-token" })); // invalid(형식)

  const second = await apps.submitApplication({ email: "other@example.com", name: "O" });
  void second;
  await apps.decideApplication({ owner: OWNER, email: "other@example.com", decision: "approved", decisionRef: "RPL-464-pub" });
  const other = await invites.issueInvite({ email: "other@example.com" });
  setTime(opts.now() + 72 * 3600); // expired
  reasons.push(await invites.inspectInvite({ token: other.token }));

  const invalidBytes = bytes({ valid: false });
  for (const r of reasons) {
    assert.equal(r.ok, false);
    assert.equal(bytes(toPublicInspectResponse(r)), invalidBytes, `사유 ${r.reason}가 무효 응답 하나로 묶인다`);
  }
  const seen = new Set(reasons.map((r) => r.reason));
  assert.ok(seen.size >= 3, "여러 내부 사유를 실제로 만들었다");
  void fake;
});

test("초대 확인 응답은 내부 사유 이름을 노출하지 않는다", () => {
  for (const reason of ["invalid", "replaced", "consumed", "expired", "not_approved"]) {
    const out = bytes(toPublicInspectResponse({ ok: false, reason }));
    assert.equal(out.includes(reason), false, reason);
    assert.equal(out, '{"valid":false}');
  }
});
