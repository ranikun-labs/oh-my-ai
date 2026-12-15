// 베타 가입 진행 상태·가입 티켓·복구 테스트 (RPL-464, Owner 결정 2026-12-14). fake DynamoDB와 가짜 identityPort만 쓴다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createSignupStore } from "../beta/signup-store.mjs";
import { createOperator, createOwnerContext } from "../beta/operator.mjs";
import { BetaInputError, SIGNUP_TICKET_TTL_SECONDS } from "../beta/common.mjs";
import { hashInviteToken } from "../beta/invite-token.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-signup-test";
const EMAIL = "signup-user@example.com";

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  // 가짜 Identity: 신청 ID → 계정 ID 매핑. fail이면 조회가 던진다.
  const accounts = new Map();
  const identityPort = {
    calls: [],
    fail: false,
    malformed: false,
    async getSignupState(applicationId) {
      if (this.fail) throw new Error("identity unavailable");
      return accounts.has(applicationId) ? "completed" : "not_started";
    },
    async findAccountByApplicationId(applicationId) {
      this.calls.push(applicationId);
      if (this.fail) throw new Error("identity unavailable");
      if (this.malformed) return { accountId: "bad id with spaces@example.com" };
      return accounts.has(applicationId) ? { accountId: accounts.get(applicationId) } : null;
    },
  };
  const signup = createSignupStore({ ...opts, identityPort });
  const operator = createOperator({ ...opts, identityPort });
  const owner = createOwnerContext({ approvalRef: "RPL-464-signup-owner" });
  const dumpText = () => JSON.stringify(fake.dump());
  const ctx = { applicationId: undefined }; // 신청 ID는 신청 시 랜덤으로 만들어지므로 consumed()에서 채운다.

  // 신청 → 승인 → 초대 발급 → 소비까지 진행해 가입 티켓을 얻는다.
  async function consumed() {
    const submitted = await apps.submitApplication({ email: EMAIL, name: "가입 사용자", introduction: "" });
    ctx.applicationId = submitted.applicationId;
    await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-signup" });
    const issued = await invites.issueInvite({ email: EMAIL });
    const consumedResult = await invites.consumeInvite({ token: issued.token });
    assert.equal(consumedResult.ok, true);
    return { inviteToken: issued.token, ticket: consumedResult.signupTicket, ticketExpiresAt: consumedResult.signupTicketExpiresAt };
  }

  return {
    fake, identityPort, signup, invites, operator, owner, accounts, dumpText, consumed,
    get applicationId() { return ctx.applicationId; },
    setTime: (v) => { t = v; },
    now: () => t,
    opts,
  };
}

async function captureOutput(fn) {
  const chunks = [];
  const saved = {};
  for (const m of ["log", "info", "warn", "error", "debug"]) {
    saved[m] = console[m];
    console[m] = (...a) => chunks.push(a.map(String).join(" "));
  }
  const savedOut = process.stdout.write;
  const savedErr = process.stderr.write;
  process.stdout.write = (s) => { chunks.push(String(s)); return true; };
  process.stderr.write = (s) => { chunks.push(String(s)); return true; };
  try {
    return { result: await fn(), text: chunks.join("\n") };
  } finally {
    for (const m of Object.keys(saved)) console[m] = saved[m];
    process.stdout.write = savedOut;
    process.stderr.write = savedErr;
  }
}

test("소비된 신청에 대한 재발급 거부: 가입 티켓이 발급된 뒤에도 초대 재발급은 거부된다", async () => {
  const s = setup();
  await s.consumed();
  const before = s.dumpText();
  const re = await s.operator.reissueInvite(s.owner, { email: EMAIL });
  assert.deepEqual(re, { ok: false, reason: "already_consumed" });
  assert.equal(s.dumpText(), before, "거부 시 상태가 바뀌지 않는다");
});

test("소비 직후 신청 상태는 signup_pending이고 가입 티켓 만료 시각이 24시간 뒤다", async () => {
  const s = setup();
  const { ticketExpiresAt } = await s.consumed();
  assert.equal(ticketExpiresAt, s.now() + SIGNUP_TICKET_TTL_SECONDS);
  const rows = s.fake.dump().filter((r) => r.item.pk.startsWith("BetaApplication#"));
  assert.equal(rows[0].item.signupState, "signup_pending");
});

test("가입 실패 후 resume: 계정이 없으면 resume_signup을 돌려주고 상태를 바꾸지 않으며, 티켓은 가입 끝까지 재사용된다", async () => {
  const s = setup();
  const { ticket } = await s.consumed();
  const before = s.dumpText();
  const first = await s.signup.resolveSignupState({ ticket });
  assert.equal(first.action, "resume_signup");
  assert.equal(s.dumpText(), before, "resume 판정은 쓰기를 남기지 않는다");
  // 가입이 실패해 계정이 없는 상태로 같은 티켓을 다시 써도 resume이다.
  const second = await s.signup.resolveSignupState({ ticket });
  assert.equal(second.action, "resume_signup");
  // 이후 계정이 생기면 완료 표시가 된다.
  s.accounts.set(s.applicationId, "acct-001");
  const done = await s.signup.completeSignup({ ticket });
  assert.deepEqual(done, { ok: true, changed: true, status: "signed_up" });
});

test("계정이 이미 있을 때 login 안내: signed_up으로 정리하고, 계정 ID는 Identity가 돌려준 값만 기록한다", async () => {
  const s = setup();
  const { ticket } = await s.consumed();
  s.accounts.set(s.applicationId, "acct-existing-7");
  const r = await s.signup.resolveSignupState({ ticket });
  assert.deepEqual(r, { action: "login" });
  const rec = s.fake.dump().find((row) => row.item.pk.startsWith("BetaApplication#")).item;
  assert.equal(rec.signupState, "signed_up");
  assert.equal(rec.accountId, "acct-existing-7");
  // Identity에는 이메일이 아니라 불투명 신청 ID만 넘어간다.
  assert.deepEqual(s.identityPort.calls, [s.applicationId]);
  // 신청 레코드의 email 필드는 발송용으로 기존부터 있다. 여기서 확인하는 것은 Identity 호출에 이메일이 가지 않는 것이다.
  assert.equal(s.identityPort.calls.some((id) => id.includes("@")), false);
  // 다시 와도 login이다.
  assert.deepEqual(await s.signup.resolveSignupState({ ticket }), { action: "login" });
});

test("티켓 만료 후 Owner 복구, 그리고 복구 멱등: 자동 발급은 없고 Owner 요청에만 새 티켓 1개를 준다", async () => {
  const s = setup();
  const { ticket, ticketExpiresAt } = await s.consumed();

  s.setTime(ticketExpiresAt);
  assert.deepEqual(await s.signup.resolveSignupState({ ticket }), { action: "owner_recovery_required" }, "만료 정각은 만료로 본다");
  // 자동 발급 경로는 없다: 완료 시도도 만료로 거부된다.
  assert.deepEqual(await s.signup.completeSignup({ ticket }), { ok: false, reason: "ticket_expired" });

  await assert.rejects(s.operator.recoverSignupTicket(undefined, { email: EMAIL }), BetaInputError, "Owner 플래그 없으면 던진다");

  const first = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.equal(first.ok, true);
  assert.equal(first.issued, true);
  assert.equal(first.action, "resume_signup");
  assert.equal(typeof first.ticket, "string");

  // 이전 티켓은 즉시 무효다.
  assert.equal((await s.signup.resolveSignupState({ ticket })).action, "invalid");
  // 새 티켓은 유효하다.
  assert.equal((await s.signup.resolveSignupState({ ticket: first.ticket })).action, "resume_signup");

  // 반복 복구(not_started)는 새 티켓을 다시 낸다. 직전 티켓은 무효가 된다(Foundation §3.11.6, 살아 있는 티켓이어도 재발급).
  const repeat = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.equal(repeat.issued, true);
  assert.equal((await s.signup.resolveSignupState({ ticket: first.ticket })).action, "invalid", "직전 티켓은 무효다");
  // 초대 토큰은 계속 소비된 상태다.
  const rec = s.fake.dump().find((row) => row.item.pk.startsWith("BetaApplication#")).item;
  assert.notEqual(rec.consumedAt, undefined);
});

test("identityPort 조회가 실패하면 fail-closed로 처리하고 상태를 바꾸지 않는다", async () => {
  const s = setup();
  const { ticket } = await s.consumed();
  s.identityPort.fail = true;
  const before = s.dumpText();
  assert.deepEqual(await s.signup.resolveSignupState({ ticket }), { action: "unavailable" });
  assert.deepEqual(await s.signup.completeSignup({ ticket }), { ok: false, reason: "identity_unavailable" });
  assert.deepEqual(
    await s.operator.recoverSignupTicket(s.owner, { email: EMAIL }),
    { ok: false, reason: "identity_unavailable" },
  );
  assert.equal(s.dumpText(), before, "실패 경로 어디서도 저장 상태가 바뀌지 않는다");

  // 응답 형식이 맞지 않아도 같은 fail-closed다.
  s.identityPort.fail = false;
  s.identityPort.malformed = true;
  s.accounts.set(s.applicationId, "unused");
  assert.deepEqual(await s.signup.resolveSignupState({ ticket }), { action: "unavailable" });
  assert.equal(s.dumpText(), before);
});

test("가입 완료 이중 호출 시 1회만 전이한다(두 번째는 changed: false)", async () => {
  const s = setup();
  const { ticket } = await s.consumed();
  s.accounts.set(s.applicationId, "acct-dup-1");
  const [a, b] = await Promise.all([
    s.signup.completeSignup({ ticket }),
    s.signup.completeSignup({ ticket }),
  ]);
  assert.equal([a, b].filter((r) => r.changed === true).length, 1, "전이는 한 번만");
  assert.equal([a, b].filter((r) => r.ok === true).length, 2, "두 호출 모두 성공 상태를 돌려준다");
  const again = await s.signup.completeSignup({ ticket });
  assert.deepEqual(again, { ok: true, changed: false, status: "signed_up" });
  const rec = s.fake.dump().find((row) => row.item.pk.startsWith("BetaApplication#")).item;
  assert.equal(rec.accountId, "acct-dup-1");
});

test("티켓 원문은 저장 덤프·로그·표준출력 어디에도 남지 않는다(발급·복구·완료 전 과정, 해시만 저장)", async () => {
  const s = setup();
  const out = await captureOutput(async () => {
    const c = await s.consumed();
    const recovered = await (async () => {
      s.setTime(c.ticketExpiresAt);
      return s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
    })();
    s.accounts.set(s.applicationId, "acct-log-2");
    const done = await s.signup.completeSignup({ ticket: recovered.ticket });
    return { c, recovered, done };
  });
  const { c, recovered } = out.result;
  const dumpText = s.dumpText();
  for (const raw of [c.inviteToken, c.ticket, recovered.ticket]) {
    assert.equal(out.text.includes(raw), false, "로그·표준출력에 원문 없음");
    assert.equal(dumpText.includes(raw), false, "저장 덤프에 원문 없음");
  }
  assert.equal(dumpText.includes(hashInviteToken(recovered.ticket)), true, "해시는 저장된다");
  assert.equal(out.result.done.changed, true);
});
