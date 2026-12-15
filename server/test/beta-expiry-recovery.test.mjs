// B-M02 테스트 (RPL-464): 정상 가입 완료는 쓰는 순간 티켓 만료를 DB 조건으로 막고, 확정된 부분 실패 복구만 만료와 무관하게 허용한다.
// 확정 증거가 없는 복구는 거부한다. fake DynamoDB와 가짜 identityPort만 쓴다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createSignupStore } from "../beta/signup-store.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-expiry-recovery-test";
const EMAIL = "expiry-user@example.com";

function setup(identityFor) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  const accounts = new Map();
  const identityPort = identityFor ? identityFor(accounts) : {
    async getSignupState(id) { return accounts.has(id) ? "completed" : "not_started"; },
    async findAccountByApplicationId(id) { return accounts.has(id) ? { accountId: accounts.get(id) } : null; },
  };
  const signup = createSignupStore({ ...opts, identityPort });
  const app = () => fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item;
  async function consumed() {
    const sub = await apps.submitApplication({ email: EMAIL, name: "만료 사용자" });
    await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-expiry" });
    const issued = await invites.issueInvite({ email: EMAIL });
    const c = await invites.consumeInvite({ token: issued.token });
    assert.equal(c.ok, true);
    return { applicationId: sub.applicationId, ticket: c.signupTicket, ticketExpiresAt: c.signupTicketExpiresAt };
  }
  return { fake, signup, accounts, app, consumed, setTime: (v) => { t = v; }, opts };
}

test("정상 완료의 만료 경계: Identity 조회 중에 만료 시각에 도달하면 쓰기 조건이 막고 상태는 바뀌지 않는다", async () => {
  let setClock = null;
  const s = setup((accounts) => ({
    async getSignupState(id) { if (setClock) setClock(); return accounts.has(id) ? "completed" : "not_started"; },
    async findAccountByApplicationId(id) { return accounts.has(id) ? { accountId: accounts.get(id) } : null; },
  }));
  const { ticket, ticketExpiresAt, applicationId } = await s.consumed();
  s.accounts.set(applicationId, "acct-write-boundary");
  setClock = () => s.setTime(ticketExpiresAt);
  let writes = 0;
  s.fake.client.hook = async (name, input) => { if (name === "UpdateCommand") writes += 1; };
  const r = await s.signup.completeSignup({ ticket });
  assert.deepEqual(r, { ok: false, reason: "ticket_expired" });
  assert.equal(writes, 0, "만료 뒤에는 쓰기 요청도 보내지 않는다");
  assert.equal(s.app().signupState, "signup_pending");
  assert.equal(s.app().accountId, undefined);
});

test("확정 부분 실패 복구는 티켓이 만료된 뒤에도 허용되어 signed_up으로 정리되고 새 계정·권한은 추가되지 않는다", async () => {
  const s = setup();
  const { ticket, ticketExpiresAt, applicationId } = await s.consumed();
  s.accounts.set(applicationId, "acct-confirmed-1");
  s.setTime(ticketExpiresAt + 3600); // 만료 뒤
  const r = await s.signup.resolveSignupState({ ticket });
  assert.deepEqual(r, { action: "login" });
  assert.equal(s.app().signupState, "signed_up");
  assert.equal(s.app().accountId, "acct-confirmed-1", "Identity가 준 계정 ID만 기록");
  const keys = Object.keys(s.app()).filter((k) => /permission|role|grant/i.test(k));
  assert.deepEqual(keys, [], "권한·역할 필드가 생기지 않는다");
});

test("증거 없는 복구는 거부한다: 진행 중(in_progress)·알 수 없음(unknown)·계정 증거 없음이면 상태가 바뀌지 않는다", async () => {
  for (const variant of ["in_progress", "unknown", "completed-without-account"]) {
    const s = setup((accounts) => ({
      async getSignupState(id) { return variant === "completed-without-account" ? "completed" : variant; },
      async findAccountByApplicationId(id) {
        return variant === "completed-without-account" || accounts.has(id) ? (accounts.has(id) ? { accountId: accounts.get(id) } : null) : null;
      },
    }));
    const { ticket, ticketExpiresAt, applicationId } = await s.consumed();
    if (variant !== "completed-without-account") s.accounts.set(applicationId, "acct-x");
    s.setTime(ticketExpiresAt + 3600);
    const before = JSON.stringify(s.fake.dump());
    const r = await s.signup.resolveSignupState({ ticket });
    assert.equal(r.action, "unavailable", variant);
    assert.equal(JSON.stringify(s.fake.dump()), before, `${variant}: 상태 무변경`);
  }
});

test("정상 완료 경로도 확정 상태가 completed가 아니면 가입 완료를 거부한다", async () => {
  const s = setup((accounts) => ({
    async getSignupState() { return "in_progress"; },
    async findAccountByApplicationId(id) { return accounts.has(id) ? { accountId: accounts.get(id) } : null; },
  }));
  const { ticket, applicationId } = await s.consumed();
  s.accounts.set(applicationId, "acct-p");
  const r = await s.signup.completeSignup({ ticket });
  assert.deepEqual(r, { ok: false, reason: "identity_in_progress" });
  assert.equal(s.app().signupState, "signup_pending");
});
