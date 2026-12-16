// 베타 신청 ID(applicationId) 테스트 (RPL-464 수정). fake DynamoDB와 가짜 identityPort만 쓴다. AWS를 호출하지 않는다.
// 목적: applicationId가 이메일로부터 계산되지 않는 불투명 랜덤 값인지, 재신청 멱등이 유지되는지, Identity 조회 인자에 이메일 관련 값이 없는지 확인한다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createSignupStore } from "../beta/signup-store.mjs";
import { emailKey, sha256Hex } from "../beta/common.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-application-id-test";
const EMAIL = "Same.Person@Example.com";

function freshStore() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => 1_000_000 };
  return { fake, opts, apps: createApplicationStore(opts) };
}

test("applicationId는 이메일로부터 계산되지 않는다: 같은 이메일로 저장소를 새로 만들어도 값이 다르다", async () => {
  const a = await freshStore().apps.submitApplication({ email: EMAIL, name: "A" });
  const b = await freshStore().apps.submitApplication({ email: EMAIL, name: "A" });
  assert.equal(typeof a.applicationId, "string", "신청 결과에 applicationId가 있다");
  assert.notEqual(a.applicationId, b.applicationId, "같은 이메일이어도 저장소마다 다른 값이 나온다");
  const normalized = "same.person@example.com";
  assert.notEqual(a.applicationId, emailKey(normalized), "이메일 해시와 같지 않다");
  assert.notEqual(a.applicationId, sha256Hex(normalized), "이메일 SHA-256과 같지 않다");
  assert.match(a.applicationId, /^[A-Za-z0-9_-]{43}$/, "32바이트 base64url 값이다");
});

test("재신청 멱등: 같은 저장소에서 같은 이메일로 다시 신청하면 같은 applicationId와 기존 레코드를 돌려준다", async () => {
  const { fake, apps } = freshStore();
  const first = await apps.submitApplication({ email: EMAIL, name: "A" });
  const second = await apps.submitApplication({ email: "same.person@example.COM", name: "B" });
  assert.equal(typeof first.applicationId, "string", "첫 신청이 applicationId를 준다");
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.applicationId, first.applicationId);
  assert.equal(fake.dump().filter((r) => String(r.item.pk).startsWith("BetaApplication#")).length, 1, "새 레코드를 만들지 않는다");
});

test("Identity 조회 인자에 이메일 원문이나 이메일 해시가 들어가지 않는다", async () => {
  const { fake, opts, apps } = freshStore();
  const submitted = await apps.submitApplication({ email: EMAIL, name: "A" });
  const invites = createInviteStore(opts);
  await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-id" });
  const issued = await invites.issueInvite({ email: EMAIL });
  const consumed = await invites.consumeInvite({ token: issued.token });
  assert.equal(consumed.ok, true);

  const seen = [];
  const identityPort = {
    async getSignupState(applicationId) {
      seen.push(applicationId);
      return "not_started";
    },
    async findAccountByApplicationId(applicationId) {
      seen.push(applicationId);
      return null;
    },
  };
  const signup = createSignupStore({ ...opts, identityPort });
  const r = await signup.resolveSignupState({ ticket: consumed.signupTicket });
  assert.equal(r.action, "resume_signup");

  assert.equal(seen.length, 1);
  const [arg] = seen;
  assert.equal(arg, submitted.applicationId, "신청 ID만 넘어간다");
  assert.equal(arg.includes("@"), false, "이메일 원문이 없다");
  assert.notEqual(arg, emailKey("same.person@example.com"), "정규화 이메일의 해시가 아니다");
  assert.notEqual(arg, emailKey(EMAIL), "원문 이메일의 해시가 아니다");
  assert.notEqual(arg, sha256Hex("same.person@example.com"), "이메일 SHA-256이 아니다");
  void fake;
});
