// 가입 예약 게이트 테스트 (RPL-464, 계약 §3.11.7). fake DynamoDB와 fake Identity만 쓴다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createSignupGate } from "../beta/signup-gate.mjs";
import { hashInviteToken } from "../beta/invite-token.mjs";
import { BetaInputError } from "../beta/common.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-reserve-gate-test";
const EMAIL = "gate-user@example.com";

// fake Identity: 호출을 기록하고, mode에 따라 응답을 준다.
function fakeIdentity(mode = "ok") {
  const calls = [];
  return {
    calls,
    reserveSignup: async (input) => {
      calls.push(input);
      if (mode === "throw") throw new Error("응답 유실");
      if (mode === "malformed") return { ok: true };
      if (mode === "generation0") return { generation: 0, ticketExpiresAt: input.ticketExpiresAt };
      if (mode === "expiry-mismatch") return { generation: 1, ticketExpiresAt: input.ticketExpiresAt + 1 };
      return { generation: 1, ticketExpiresAt: input.ticketExpiresAt };
    },
  };
}

async function setup({ mode = "ok" } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  await apps.submitApplication({ email: EMAIL, name: "게이트", introduction: "베타 테스트" });
  await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gate" });
  const issued = await invites.issueInvite({ email: EMAIL });
  const identity = fakeIdentity(mode);
  const gate = createSignupGate({ inviteStore: invites, identityPort: identity, ownerBinding: "gate-test-binding" });
  return { fake, apps, invites, identity, gate, token: issued.token, setTime: (v) => { t = v; } };
}

test("예약 확정 뒤에만 티켓을 돌려준다(성공 경로)", async () => {
  const s = await setup();
  const r = await s.gate.acceptInvite({ token: s.token });
  assert.equal(r.ok, true);
  assert.equal(typeof r.signupTicket, "string");
  assert.equal(r.generation, 1, "세대는 Identity 응답이 정본이다");
  assert.equal(s.identity.calls.length, 1);
  const call = s.identity.calls[0];
  assert.equal(call.generation, 0, "신규 예약의 직전 세대는 0");
  assert.equal(call.ownerBinding, "gate-test-binding");
  assert.equal(call.ticketHash, hashInviteToken(r.signupTicket), "원문 티켓이 아니라 해시만 넘긴다");
  assert.equal(call.ticketExpiresAt, r.signupTicketExpiresAt);
});

test("reserveSignup이 던지면(응답 유실) 티켓을 돌려주지 않는다", async () => {
  const s = await setup({ mode: "throw" });
  const r = await s.gate.acceptInvite({ token: s.token });
  assert.deepEqual(r, { ok: false, reason: "reserve_unconfirmed" });
  assert.equal("signupTicket" in r, false);
});

test("응답 형식이 맞지 않으면(확정 불명) 티켓을 돌려주지 않는다", async () => {
  for (const mode of ["malformed", "generation0"]) {
    const s = await setup({ mode });
    const r = await s.gate.acceptInvite({ token: s.token });
    assert.equal(r.ok, false, mode);
    assert.equal(r.reason, "reserve_unconfirmed", mode);
    assert.equal("signupTicket" in r, false, mode);
  }
});

test("응답의 만료가 입력과 다르면 확정 불명으로 본다", async () => {
  const s = await setup({ mode: "expiry-mismatch" });
  const r = await s.gate.acceptInvite({ token: s.token });
  assert.equal(r.reason, "reserve_unconfirmed");
  assert.equal("signupTicket" in r, false);
});

test("확정 불명 뒤 같은 초대는 되살아나지 않는다(중복 수락은 consumed)", async () => {
  const s = await setup({ mode: "throw" });
  await s.gate.acceptInvite({ token: s.token });
  const again = await s.gate.acceptInvite({ token: s.token });
  assert.equal(again.ok, false);
  assert.equal(again.reason, "consumed");
  assert.equal(s.identity.calls.length, 1, "두 번째 수락은 예약을 다시 호출하지 않는다");
});

test("중복 수락 요청은 예약을 한 번만 호출하고 두 번째는 티켓을 주지 않는다", async () => {
  const s = await setup();
  const first = await s.gate.acceptInvite({ token: s.token });
  const second = await s.gate.acceptInvite({ token: s.token });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.reason, "consumed");
  assert.equal("signupTicket" in second, false);
  assert.equal(s.identity.calls.length, 1);
});

test("소비가 실패하면 예약을 호출하지 않는다(잘못된 토큰)", async () => {
  const s = await setup();
  const r = await s.gate.acceptInvite({ token: "not-a-real-token" });
  assert.equal(r.ok, false);
  assert.equal(s.identity.calls.length, 0);
});

test("ownerBinding과 identityPort 주입이 없으면 게이트를 만들지 않는다(fail-closed)", async () => {
  const s = await setup();
  assert.throws(() => createSignupGate({ inviteStore: s.invites, identityPort: s.identity }), BetaInputError);
  assert.throws(() => createSignupGate({ inviteStore: s.invites, identityPort: s.identity, ownerBinding: "" }), BetaInputError);
  assert.throws(() => createSignupGate({ inviteStore: s.invites, ownerBinding: "x" }), /reserveSignup 주입이 없다/);
});

test("원문 티켓과 초대 토큰은 저장 항목에 남지 않는다", async () => {
  const s = await setup();
  const r = await s.gate.acceptInvite({ token: s.token });
  const dump = JSON.stringify(s.fake.dump());
  assert.equal(dump.includes(r.signupTicket), false);
  assert.equal(dump.includes(s.token), false);
});
