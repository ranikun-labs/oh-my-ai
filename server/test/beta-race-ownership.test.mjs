// 소유 증명·동시성·부분 실패 테스트 (RPL-464). fake DynamoDB와 가짜 identityPort만 쓴다. AWS를 호출하지 않는다.
// 소유 증명 규칙: applicationId는 결합 키일 뿐이다. 소유는 유효한 가입 티켓 해시 + Identity가 돌려준 accountId다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createSignupStore } from "../beta/signup-store.mjs";
import { createOperator, createOwnerContext } from "../beta/operator.mjs";
import { EXPIRY_GRACE_SECONDS } from "../beta/common.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-race-test";
const EMAIL = "race-user@example.com";

function setup({ identity } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  const accounts = new Map();
  const identityPort = identity ?? {
    async getSignupState(applicationId) {
      return accounts.has(applicationId) ? "completed" : "not_started";
    },
    async findAccountByApplicationId(applicationId) {
      return accounts.has(applicationId) ? { accountId: accounts.get(applicationId) } : null;
    },
  };
  const signup = createSignupStore({ ...opts, identityPort });
  const operator = createOperator({ ...opts, identityPort });
  const owner = createOwnerContext({ approvalRef: "RPL-464-race" });
  const ctx = { applicationId: undefined };
  const dumpText = () => JSON.stringify(fake.dump());
  const record = () => fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item;
  async function consumed() {
    const sub = await apps.submitApplication({ email: EMAIL, name: "경합 사용자" });
    ctx.applicationId = sub.applicationId;
    await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-race" });
    const issued = await invites.issueInvite({ email: EMAIL });
    const c = await invites.consumeInvite({ token: issued.token });
    assert.equal(c.ok, true);
    return { ticket: c.signupTicket, ticketExpiresAt: c.signupTicketExpiresAt, inviteToken: issued.token };
  }
  return {
    fake, opts, signup, operator, owner, accounts, identityPort, dumpText, record, consumed, ctx,
    setTime: (v) => { t = v; },
    now: () => t,
  };
}

// --- 소유 증명 ---

test("applicationId만으로는 가입 완료가 되지 않는다(유효한 티켓이 있어야 한다)", async () => {
  const s = setup();
  await s.consumed();
  s.accounts.set(s.ctx.applicationId, "acct-owner-proof"); // 계정은 존재한다고 가정
  const before = s.dumpText();
  // 신청 ID를 티켓 자리에 넣어도 실패한다.
  assert.deepEqual(await s.signup.completeSignup({ ticket: s.ctx.applicationId }), { ok: false, reason: "invalid" });
  assert.deepEqual(await s.signup.resolveSignupState({ ticket: s.ctx.applicationId }), { action: "invalid", reason: "invalid" });
  // 추측한 임의 값도 실패한다.
  assert.deepEqual(await s.signup.completeSignup({ ticket: "B".repeat(43) }), { ok: false, reason: "invalid" });
  assert.equal(s.dumpText(), before, "실패 경로는 상태를 바꾸지 않는다");
  assert.equal(s.record().signupState, "signup_pending");
  assert.equal(s.record().accountId, undefined);
});

// --- 동시성·부분 실패 ---

test("가입 완료와 Owner 복구가 경합해도 signed_up 전이는 한 번이고 새 티켓은 나오지 않는다", async () => {
  const s = setup();
  const { ticket } = await s.consumed();
  s.accounts.set(s.ctx.applicationId, "acct-race-1");
  const [done, rec] = await Promise.all([
    s.signup.completeSignup({ ticket }),
    s.operator.recoverSignupTicket(s.owner, { email: EMAIL }),
  ]);
  assert.equal(done.ok, true);
  assert.equal(rec.ok, true);
  assert.equal(rec.action, "login", "계정이 있으므로 복구는 login으로 정리한다");
  assert.equal(rec.issued, false, "새 가입 티켓을 내지 않는다");
  assert.equal(s.record().signupState, "signed_up");
  assert.equal(s.record().accountId, "acct-race-1");
  // 완료가 이미 끝난 뒤의 완료는 changed: false다.
  assert.deepEqual(await s.signup.completeSignup({ ticket }), { ok: true, changed: false, status: "signed_up" });
});

test("Owner 복구 두 건이 동시에 와도 새 티켓은 1개만 나온다", async () => {
  const s = setup();
  const { ticket, ticketExpiresAt } = await s.consumed();
  s.setTime(ticketExpiresAt); // 만료 뒤
  const [a, b] = await Promise.all([
    s.operator.recoverSignupTicket(s.owner, { email: EMAIL }),
    s.operator.recoverSignupTicket(s.owner, { email: EMAIL }),
  ]);
  const issued = [a, b].filter((r) => r.issued === true);
  assert.equal(issued.length, 1, "발급은 한 번만");
  const winner = issued[0];
  assert.equal((await s.signup.resolveSignupState({ ticket })).action, "invalid", "이전 티켓은 무효");
  assert.equal((await s.signup.resolveSignupState({ ticket: winner.ticket })).action, "resume_signup");
});

test("Identity가 계정을 만든 뒤 signed_up 쓰기가 실패하면 재시도는 login으로 정리된다", async () => {
  const s = setup();
  const { ticket } = await s.consumed();
  s.accounts.set(s.ctx.applicationId, "acct-partial-1");
  let failNext = true;
  s.fake.client.hook = async (name, input) => {
    if (failNext && name === "UpdateCommand" && String(input.UpdateExpression).includes("#signupState = :to")) {
      failNext = false;
      const err = new Error("transient storage failure");
      err.name = "InternalServerError";
      throw err;
    }
  };
  await assert.rejects(s.signup.completeSignup({ ticket }), /transient storage failure/);
  assert.equal(s.record().signupState, "signup_pending", "쓰기 실패 뒤에도 상태는 pending이다");
  // 재시도: 계정이 있으므로 login으로 정리하고 signed_up을 기록한다.
  const retry = await s.signup.resolveSignupState({ ticket });
  assert.deepEqual(retry, { action: "login" });
  assert.equal(s.record().signupState, "signed_up");
  assert.equal(s.record().accountId, "acct-partial-1");
});

test("티켓 만료 경계와 가입 완료가 경합하면 만료 뒤의 완료는 거부되고 상태가 바뀌지 않는다", async () => {
  const s = setup();
  const { ticket, ticketExpiresAt } = await s.consumed();
  // Identity 조회 중에 시계가 만료 시각에 도달하는 상황을 만든다.
  const racingIdentity = {
    async getSignupState() { return "completed"; },
    async findAccountByApplicationId() {
      s.setTime(ticketExpiresAt);
      return { accountId: "acct-boundary-1" };
    },
  };
  const { createSignupStore: make } = await import("../beta/signup-store.mjs");
  const racing = make({ ...s.opts, identityPort: racingIdentity });
  const before = s.dumpText();
  assert.deepEqual(await racing.completeSignup({ ticket }), { ok: false, reason: "ticket_expired" });
  assert.equal(s.dumpText(), before, "만료 뒤 쓰기가 없다");
});

test("만료 여유 구간 진입 1초 전(판정 + δ < 만료)에 조회가 끝나면 가입 완료는 성공한다", async () => {
  const s = setup();
  const { ticket, ticketExpiresAt } = await s.consumed();
  const justBefore = {
    async getSignupState() { return "completed"; },
    async findAccountByApplicationId() {
      s.setTime(ticketExpiresAt - EXPIRY_GRACE_SECONDS - 1);
      return { accountId: "acct-boundary-2" };
    },
  };
  const { createSignupStore: make } = await import("../beta/signup-store.mjs");
  const store = make({ ...s.opts, identityPort: justBefore });
  assert.deepEqual(await store.completeSignup({ ticket }), { ok: true, changed: true, status: "signed_up" });
});
