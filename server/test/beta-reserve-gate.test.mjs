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

// Identity HTTP 응답의 만료는 ISO-8601 문자열이다(Beta 내부는 epoch 초). 시험 픽스처도 같은 형식을 쓴다.
const iso = (sec) => new Date(sec * 1000).toISOString();

// fake Identity: 호출을 기록하고, mode에 따라 응답을 준다.
function fakeIdentity(mode = "ok") {
  const calls = [];
  return {
    calls,
    reserveSignup: async (input) => {
      calls.push(input);
      if (mode === "throw") throw new Error("응답 유실");
      if (mode === "malformed") return { ok: true };
      // 계약 §3.11.7 세 필수 속성(generation·ticketHash·ticketExpiresAt) 중 빠지거나 어긋나는 응답들.
      if (mode === "gen-only") return { generation: 1 };
      if (mode === "generation-2") return { generation: 2, ticketHash: input.ticketHash, ticketExpiresAt: iso(input.ticketExpiresAt) };
      // 만료가 epoch 숫자로 오면 계약 형식(ISO)이 아니므로 확정 불명이다.
      if (mode === "expiry-epoch") return { generation: 1, ticketHash: input.ticketHash, ticketExpiresAt: input.ticketExpiresAt };
      if (mode === "expiry-bad-format") return { generation: 1, ticketHash: input.ticketHash, ticketExpiresAt: "tomorrow-ish" };
      if (mode === "generation0") return { generation: 0, ticketHash: input.ticketHash, ticketExpiresAt: iso(input.ticketExpiresAt) };
      if (mode === "generation-missing") return { ticketHash: input.ticketHash, ticketExpiresAt: iso(input.ticketExpiresAt) };
      if (mode === "generation-invalid") return { generation: "1", ticketHash: input.ticketHash, ticketExpiresAt: iso(input.ticketExpiresAt) };
      if (mode === "generation-fraction") return { generation: 1.5, ticketHash: input.ticketHash, ticketExpiresAt: iso(input.ticketExpiresAt) };
      if (mode === "hash-mismatch") return { generation: 1, ticketHash: "0".repeat(64), ticketExpiresAt: iso(input.ticketExpiresAt) };
      if (mode === "hash-missing") return { generation: 1, ticketExpiresAt: iso(input.ticketExpiresAt) };
      if (mode === "expiry-mismatch") return { generation: 1, ticketHash: input.ticketHash, ticketExpiresAt: iso(input.ticketExpiresAt + 1) };
      if (mode === "expiry-missing") return { generation: 1, ticketHash: input.ticketHash };
      // 만료 자체는 맞지만 판정 시각(게이트 now)이 이미 지난 경우는 시험 쪽 now로 만든다(expiry-past).
      return { generation: 1, ticketHash: input.ticketHash, ticketExpiresAt: iso(input.ticketExpiresAt) };
    },
  };
}

async function setup({ mode = "ok", gateNow } = {}) {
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
  // 게이트 판정 시각도 시험 시계를 쓴다(실제 시각은 픽스처 만료값과 맞지 않는다).
  const gate = createSignupGate({ inviteStore: invites, identityPort: identity, now: gateNow ?? (() => t) });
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
  assert.equal(call.ownerEmail, EMAIL, "Beta는 정규화 이메일만 넘기고 HMAC 결합값은 계산하지 않는다");
  assert.equal("ownerBinding" in call, false);
  assert.equal(call.ticketHash, hashInviteToken(r.signupTicket), "원문 티켓이 아니라 해시만 넘긴다");
  assert.equal(call.ticketExpiresAt, r.signupTicketExpiresAt);
});

// FAIL→PASS (계약 origin/main §3.11.7 499행: 응답 세대가 정본). 예약 확정 세대를 신청 항목에 남긴다.
test("예약 확정 세대(generation)를 신청 항목에 기록한다", async () => {
  const s = await setup();
  const r = await s.gate.acceptInvite({ token: s.token });
  assert.equal(r.ok, true);
  const item = s.fake.dump().find((x) => x.item.pk.startsWith("BetaApplication#")).item;
  assert.equal(item.signupGeneration, 1, "Identity 응답 세대를 신청 항목에 남긴다");
  assert.equal(item.signupState, "signup_pending");
});

// 세대 기록에 실패하면 Identity에 예약은 남아도 티켓은 돌려주지 않는다(fail-closed, 복구는 Owner 재발급).
test("세대 기록이 실패하면 티켓을 돌려주지 않는다", async () => {
  const s = await setup();
  const failing = {
    consumeInvite: (...a) => s.invites.consumeInvite(...a),
    recordReservedGeneration: async () => { throw new Error("write failed"); },
  };
  const gate = createSignupGate({ inviteStore: failing, identityPort: s.identity, now: () => 1_000_000 });
  const r = await gate.acceptInvite({ token: s.token });
  assert.deepEqual(r, { ok: false, reason: "reserve_unconfirmed" });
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

test("identityPort 주입이 없으면 게이트를 만들지 않는다(fail-closed)", async () => {
  const s = await setup();
  assert.throws(() => createSignupGate({ inviteStore: s.invites }), /reserveSignup 주입이 없다/);
  assert.throws(() => createSignupGate({ identityPort: s.identity }), /consumeInvite 주입이 없다/);
});

test("원문 티켓과 초대 토큰은 저장 항목에 남지 않는다", async () => {
  const s = await setup();
  const r = await s.gate.acceptInvite({ token: s.token });
  const dump = JSON.stringify(s.fake.dump());
  assert.equal(dump.includes(r.signupTicket), false);
  assert.equal(dump.includes(s.token), false);
});

test("계약 §3.11.7: 응답 속성이 빠지거나 어긋나면 티켓을 돌려주지 않고 reserve_unconfirmed로 닫는다", async () => {
  const modes = [
    "gen-only", "hash-mismatch", "hash-missing", "expiry-mismatch", "expiry-missing",
    "generation-missing", "generation-invalid", "generation-fraction", "generation0",
    "generation-2", "expiry-epoch", "expiry-bad-format",
  ];
  for (const mode of modes) {
    const s = await setup({ mode });
    const r = await s.gate.acceptInvite({ token: s.token });
    assert.equal(r.ok, false, mode);
    assert.equal(r.reason, "reserve_unconfirmed", mode);
    assert.equal("signupTicket" in r, false, mode);
  }
});

test("계약 §3.11.7: 예약 응답의 만료가 이미 지났으면 티켓을 돌려주지 않는다", async () => {
  // 응답 값은 입력과 같지만, 판정 시각이 만료 뒤다.
  const s = await setup({ mode: "ok", gateNow: () => 1_000_000 + 2 * 24 * 60 * 60 });
  const r = await s.gate.acceptInvite({ token: s.token });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "reserve_unconfirmed");
  assert.equal("signupTicket" in r, false);
});

test("계약 §3.11.7: 세 속성이 모두 맞는 응답만 티켓을 돌려준다(대조 기준)", async () => {
  const s = await setup({ mode: "ok" });
  const r = await s.gate.acceptInvite({ token: s.token });
  assert.equal(r.ok, true);
  assert.equal(r.generation, 1);
});

test("계약 §3.11.7: 만료는 ISO 문자열을 epoch 초로 명시 변환해 비교하고, 같은 시각이면 통과한다", async () => {
  const s = await setup({ mode: "ok" });
  const r = await s.gate.acceptInvite({ token: s.token });
  assert.equal(r.ok, true);
  assert.equal(s.identity.calls[0].ticketExpiresAt, r.signupTicketExpiresAt, "Beta 내부 입력은 epoch 초다");
});
