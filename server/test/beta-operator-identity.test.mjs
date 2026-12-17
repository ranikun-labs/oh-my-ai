// B-M03 테스트 (RPL-464): Owner 가입 티켓 복구는 Identity 확정 상태를 기준으로 한다.
// none일 때만 새 티켓을 내고, 새 티켓을 낸 뒤 상태를 다시 읽어 none이 아니면 새 티켓을 되돌린다.
// in_progress·unknown·예외는 거부(fail-closed)한다. fake DynamoDB와 가짜 identityPort만 쓴다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createSignupStore } from "../beta/signup-store.mjs";
import { createOperator, createOwnerContext } from "../beta/operator.mjs";
import { hashInviteToken } from "../beta/invite-token.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-operator-identity-test";
const EMAIL = "operator-identity@example.com";

// states: 호출마다 다음 값을 돌려준다(마지막 값은 반복). Error 인스턴스면 던진다.
function scriptedIdentity(states, accounts) {
  let i = 0;
  const seen = [];
  return {
    seen,
    async getSignupState(applicationId, ownerEmail) {
      seen.push({ applicationId, ownerEmail });
      const v = states[Math.min(i, states.length - 1)];
      i += 1;
      if (v instanceof Error) throw v;
      if (v === "completed") return { state: v, accountId: accounts.get(applicationId) ?? null };
      return { state: v };
    },
  };
}

function setup(states) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  const accounts = new Map();
  const identityPort = scriptedIdentity(states, accounts);
  const signup = createSignupStore({ ...opts, identityPort });
  const operator = createOperator({ ...opts, identityPort });
  const owner = createOwnerContext({ approvalRef: "RPL-464-operator-identity" });
  const app = () => fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item;
  async function consumedExpired() {
    const sub = await apps.submitApplication({ email: EMAIL, name: "복구 사용자" });
    await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-op" });
    const issued = await invites.issueInvite({ email: EMAIL });
    const c = await invites.consumeInvite({ token: issued.token });
    assert.equal(c.ok, true);
    t = c.signupTicketExpiresAt; // 가입 티켓 만료 시각으로 이동
    return { applicationId: sub.applicationId, ticket: c.signupTicket };
  }
  return { fake, signup, operator, owner, accounts, app, consumedExpired, identityPort, setTime: (v) => { t = v; } };
}

test("Identity가 none이고 티켓이 만료됐으면 새 티켓 1개를 낸다(정상 경로)", async () => {
  const s = setup(["not_started", "not_started"]);
  await s.consumedExpired();
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.equal(r.ok, true);
  assert.equal(r.action, "resume_signup");
  assert.equal(r.issued, true);
  assert.equal(s.app().signupTicketHash, hashInviteToken(r.ticket));
});

test("Identity가 in_progress이면 거부하고 상태를 바꾸지 않는다(새 티켓을 내지 않는다)", async () => {
  const s = setup(["in_progress"]);
  await s.consumedExpired();
  const before = JSON.stringify(s.fake.dump());
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.deepEqual(r, { ok: false, reason: "identity_in_progress" });
  assert.equal(JSON.stringify(s.fake.dump()), before);
});

test("Identity가 unknown이거나 조회가 예외면 거부하고 상태를 바꾸지 않는다(fail-closed)", async () => {
  for (const states of [["unknown"], [new Error("identity down")]]) {
    const s = setup(states);
    await s.consumedExpired();
    const before = JSON.stringify(s.fake.dump());
    const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
    assert.equal(r.ok, false);
    assert.equal(JSON.stringify(s.fake.dump()), before);
  }
});

test("Identity가 completed면 확정 복구 경로로 signed_up 정리와 login을 돌려준다(새 티켓 없음)", async () => {
  const s = setup(["completed"]);
  const { applicationId } = await s.consumedExpired();
  s.accounts.set(applicationId, "acct-op-1");
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.deepEqual(r, { ok: true, action: "login", issued: false });
  assert.equal(s.app().signupState, "signed_up");
  assert.equal(s.app().accountId, "acct-op-1");
});

test("경합 A: 조회 none → 새 티켓 기록 → 재조회에서 계정 생성이 확정(completed)되면 login으로 정리하고 새 티켓은 쓸모없게 된다", async () => {
  const s = setup(["not_started", "completed"]);
  const { applicationId, ticket } = await s.consumedExpired();
  s.accounts.set(applicationId, "acct-race-op");
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.deepEqual(r, { ok: true, action: "login", issued: false });
  assert.equal(s.app().signupState, "signed_up");
  assert.equal(s.app().accountId, "acct-race-op");
  // 옛 티켓은 새 티켓 발급으로 교체되어 무효다.
  const old = await s.signup.resolveSignupState({ ticket });
  assert.equal(old.action, "invalid");
  assert.equal(old.reason, "replaced");
});

test("경합 B: 조회 none → 새 티켓 기록 → 재조회가 in_progress면 새 티켓을 되돌려 무효화하고 거부한다", async () => {
  const s = setup(["not_started", "in_progress"]);
  const { ticket } = await s.consumedExpired();
  const oldHash = s.app().signupTicketHash;
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.deepEqual(r, { ok: false, reason: "identity_in_progress" });
  assert.equal(s.app().signupTicketHash, oldHash, "가입 티켓 해시가 이전 값으로 되돌아갔다");
  assert.equal(s.app().signupState, "signup_pending");
  // 옛 티켓은 유효 세대로 되돌아갔다. 재조회 상태가 in_progress이므로 판정은 fail-closed(unavailable)다.
  assert.equal((await s.signup.resolveSignupState({ ticket })).action, "unavailable");
});

test("경합 C: 조회 none → 새 티켓 기록 → 재조회도 none이면 새 티켓이 유효하게 남는다", async () => {
  const s = setup(["not_started", "not_started"]);
  await s.consumedExpired();
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.equal(r.issued, true);
  assert.equal((await s.signup.resolveSignupState({ ticket: r.ticket })).action, "resume_signup");
});

// 계약 origin/main 482행: 소유권 검증 입력은 ownerEmail(정규화 이메일)이 필수(MUST)다. 신청 ID와 함께 넘긴다.
test("Owner 복구는 identity.getSignupState에 신청 ID와 정규화 이메일을 함께 넘긴다(계약 482행)", async () => {
  const s = setup(["not_started", "not_started"]);
  const { applicationId } = await s.consumedExpired();
  await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.ok(s.identityPort.seen.length >= 1);
  for (const call of s.identityPort.seen) {
    assert.equal(call.applicationId, applicationId);
    assert.equal(call.ownerEmail, EMAIL.toLowerCase());
  }
});

// 소유 이메일은 Identity 호출 입력으로만 쓴다. Identity가 실패해도 오류 메시지에 이메일 원문이 나오면 안 된다.
test("Identity 조회가 실패해도 오류 응답에 이메일 원문이 나오지 않는다", async () => {
  const s = setup([new Error(`identity down for ${EMAIL}`)]);
  await s.consumedExpired();
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.equal(r.ok, false);
  assert.equal(JSON.stringify(r).includes(EMAIL), false);
});

// B-DM01: 롤백은 티켓 세대 전체(해시·만료·발급)를 되돌려야 한다. 만료된 티켓 A가 새 유효기간을 얻어 살아나면 안 된다.
test("롤백 회귀: 만료된 티켓 A로 복구를 시도해 재조회가 in_progress·unknown·예외여도, Identity가 none으로 돌아온 뒤 A는 resume되지 않는다", async () => {
  for (const variant of ["in_progress", "unknown", new Error("identity down after issue")]) {
    const s = setup(["not_started", variant, "not_started"]);
    const { ticket } = await s.consumedExpired();
    const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
    assert.equal(r.ok, false, String(variant instanceof Error ? "exception" : variant));
    const again = await s.signup.resolveSignupState({ ticket });
    assert.notEqual(again.action, "resume_signup", `티켓 A가 되살아났다(${variant instanceof Error ? "exception" : variant})`);
    assert.equal(again.action, "owner_recovery_required", "만료된 티켓 A는 여전히 Owner 복구 대상이다");
  }
});

test("롤백 경쟁에서 지면 성공이나 resume을 반환하지 않고 rollback_failed로 거부한다", async () => {
  const s = setup(["not_started", "in_progress"]);
  const { ticket } = await s.consumedExpired();
  const TABLE_NAME = "beta-operator-identity-test";
  s.fake.client.hook = async (name, input) => {
    if (name === "UpdateCommand" && String(input.UpdateExpression).includes("#signupTicketIssuedAt = :oldIss")) {
      // 되돌리기 직전에 다른 쓰기가 해시를 바꿨다고 가정한다.
      const row = s.fake.rawGet(TABLE_NAME, { pk: s.app().pk });
      s.fake.rawPut(TABLE_NAME, { ...row, signupTicketHash: "C".repeat(43) });
    }
  };
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.deepEqual(r, { ok: false, reason: "rollback_failed", applied: "not_applied" });
  assert.equal(r.action, undefined);
  assert.equal(r.ticket, undefined, "새 티켓 값을 돌려주지 않는다");
  assert.equal((await s.signup.resolveSignupState({ ticket })).reason, "replaced");
  s.fake.client.hook = null;
});
