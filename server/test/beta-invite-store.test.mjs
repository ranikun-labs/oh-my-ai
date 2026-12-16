// 베타 초대 저장소 테스트 (RPL-464). fake DynamoDB(RPL-448 fake-dynamo) 사용. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createOperator, createOwnerContext } from "../beta/operator.mjs";
import { BetaInputError, EXPIRY_GRACE_SECONDS } from "../beta/common.mjs";
import { INVITE_TTL_SECONDS, hashInviteToken } from "../beta/invite-token.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-invite-test";
const EMAIL = "invitee@example.com";

function setup({ approve = true } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  const operator = createOperator(opts);
  const owner = createOwnerContext({ approvalRef: "RPL-464-test-owner" });
  const ready = (async () => {
    await apps.submitApplication({ email: EMAIL, name: "초대받는 사람", introduction: "베타 테스트 희망" });
    if (approve) await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-test" });
  })();
  return { fake, apps, invites, operator, owner, ready, setTime: (v) => { t = v; }, now: () => t };
}

// 저장 항목 전체를 문자열로 본다(원문 유출 검사용).
const dumpText = (fake) => JSON.stringify(fake.dump());

test("미승인 신청에는 발급하지 않는다(pending, 신청 없음)", async () => {
  const { fake, invites, apps } = setup({ approve: false });
  await apps.submitApplication({ email: "pending@example.com", name: "대기" });
  const before = dumpText(fake);
  const r = await invites.issueInvite({ email: "pending@example.com" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "not_approved");
  assert.equal(dumpText(fake), before, "거부 시 저장 상태가 바뀌지 않는다");

  const none = await invites.issueInvite({ email: "nobody@example.com" });
  assert.deepEqual(none, { ok: false, reason: "not_found" });
});

test("승인된 신청에 발급하면 토큰이 나오고, 저장과 덤프에는 원문이 없다", async () => {
  const { fake, invites, ready, operator, owner } = setup();
  await ready;
  const r = await invites.issueInvite({ email: EMAIL });
  assert.equal(r.ok, true);
  assert.equal(r.token.length, 43);
  const text = dumpText(fake);
  assert.equal(text.includes(r.token), false, "저장 항목에 토큰 원문이 없다");
  assert.equal(text.includes(hashInviteToken(r.token)), true, "해시는 저장된다");
  assert.equal(r.expiresAt, 1_000_000 + INVITE_TTL_SECONDS);
});

test("두 번째 발급(재발급 아님)은 거부한다", async () => {
  const { invites, ready, operator, owner } = setup();
  await ready;
  await invites.issueInvite({ email: EMAIL });
  const again = await invites.issueInvite({ email: EMAIL });
  assert.deepEqual(again, { ok: false, reason: "already_issued" });
});

test("GET 확인은 상태를 바꾸지 않는다(쓰기 명령이 없고 저장 덤프가 같다)", async () => {
  const { fake, invites, ready, operator, owner } = setup();
  await ready;
  const { token } = await invites.issueInvite({ email: EMAIL });
  const beforeDump = JSON.stringify(fake.dump());
  const callsBefore = fake.client.calls.length;
  for (let i = 0; i < 3; i += 1) {
    const r = await invites.inspectInvite({ token });
    assert.equal(r.ok, true);
  }
  const writes = fake.client.calls.slice(callsBefore).filter((name) => name !== "GetCommand");
  assert.deepEqual(writes, [], "확인 중 쓰기 명령이 없다");
  assert.equal(JSON.stringify(fake.dump()), beforeDump);
  // 확인 뒤에도 소비는 가능해야 한다(확인이 토큰을 태우지 않았다).
  assert.equal((await invites.consumeInvite({ token })).ok, true);
});

test("동시 소비 2건 중 1건만 성공하고 나머지는 consumed를 받는다", async () => {
  const { invites, ready, operator, owner } = setup();
  await ready;
  const { token } = await invites.issueInvite({ email: EMAIL });
  const [a, b] = await Promise.all([invites.consumeInvite({ token }), invites.consumeInvite({ token })]);
  const results = [a, b];
  assert.equal(results.filter((r) => r.ok).length, 1, "정확히 한 번만 성공");
  const loser = results.find((r) => !r.ok);
  assert.equal(loser.reason, "consumed");
  // 소비 뒤의 세 번째 시도도 거부된다.
  assert.equal((await invites.consumeInvite({ token })).reason, "consumed");
  assert.equal((await invites.inspectInvite({ token })).reason, "consumed");
});

test("만료 경계값(δ 적용): 판정 시각 + δ >= tokenExpiresAt 이면 거부하고, 그보다 1초 앞이면 통과한다", async () => {
  const { fake, invites, ready, setTime, operator, owner } = setup();
  await ready;
  const { token, expiresAt } = await invites.issueInvite({ email: EMAIL });

  setTime(expiresAt - EXPIRY_GRACE_SECONDS - 1);
  assert.equal((await invites.inspectInvite({ token })).ok, true, "δ 여유 구간 진입 1초 전은 유효");

  setTime(expiresAt - EXPIRY_GRACE_SECONDS);
  assert.equal((await invites.inspectInvite({ token })).reason, "expired", "여유 구간 진입 시점(판정 + δ = 만료)은 거부");
  setTime(expiresAt);
  assert.equal((await invites.inspectInvite({ token })).reason, "expired", "만료 시각 정각은 거부");
  const beforeConsume = dumpText(fake);
  assert.equal((await invites.consumeInvite({ token })).reason, "expired");
  assert.equal(dumpText(fake), beforeConsume, "만료 거부는 쓰기를 남기지 않는다");
});

test("만료 전 소비는 성공하고 소비 시각을 남긴다(TTL 72시간)", async () => {
  const { invites, ready, setTime, operator, owner } = setup();
  await ready;
  const { token, expiresAt } = await invites.issueInvite({ email: EMAIL });
  setTime(expiresAt - 60);
  const r = await invites.consumeInvite({ token });
  assert.equal(r.ok, true);
  assert.equal(r.email, EMAIL);
  assert.equal(r.name, "초대받는 사람");
  assert.equal(typeof r.signupTicket, "string");
  assert.equal(r.signupTicketExpiresAt, expiresAt - 60 + 24 * 60 * 60);
});

test("재발급 이후 이전 토큰은 즉시 거부되고 새 토큰만 유효하다", async () => {
  const { invites, ready, operator, owner } = setup();
  await ready;
  const oldToken = (await invites.issueInvite({ email: EMAIL })).token;
  const re = await operator.reissueInvite(owner, { email: EMAIL });
  assert.equal(re.ok, true);
  assert.equal(re.inviteGen, 2);

  assert.equal((await invites.inspectInvite({ token: oldToken })).reason, "replaced", "이전 토큰 확인 거부");
  assert.equal((await invites.consumeInvite({ token: oldToken })).reason, "replaced", "이전 토큰 소비 거부");
  assert.equal((await invites.inspectInvite({ token: re.token })).ok, true, "새 토큰은 유효");
  assert.equal((await invites.consumeInvite({ token: re.token })).ok, true);
});

test("재발급은 Owner 컨텍스트가 없거나 일반 객체면 거부하고 상태를 바꾸지 않는다", async () => {
  const { fake, invites, ready, operator, owner } = setup();
  await ready;
  const { token } = await invites.issueInvite({ email: EMAIL });
  const before = dumpText(fake);
  await assert.rejects(operator.reissueInvite(undefined, { email: EMAIL }), BetaInputError);
  await assert.rejects(operator.reissueInvite({ ownerApproved: true }, { email: EMAIL }), BetaInputError, "일반 객체 위조는 거부");
  await assert.rejects(operator.reissueInvite({ ...owner }, { email: EMAIL }), BetaInputError, "복사본은 거부");
  assert.equal(dumpText(fake), before);
  assert.equal((await invites.consumeInvite({ token })).ok, true, "기존 토큰은 그대로 유효");
});

test("소비된 신청은 재발급하지 않는다(already_consumed)", async () => {
  const { invites, ready, operator, owner } = setup();
  await ready;
  const { token } = await invites.issueInvite({ email: EMAIL });
  await invites.consumeInvite({ token });
  const re = await operator.reissueInvite(owner, { email: EMAIL });
  assert.deepEqual(re, { ok: false, reason: "already_consumed" });
});

test("형식이 틀린 토큰은 저장소를 조회하지 않고 invalid로 거부한다", async () => {
  const { fake, invites, ready, operator, owner } = setup();
  await ready;
  const callsBefore = fake.client.calls.length;
  const r = await invites.inspectInvite({ token: "not-a-real-token" });
  assert.deepEqual(r, { ok: false, reason: "invalid" });
  assert.equal(fake.client.calls.length, callsBefore, "DB 호출이 없다");
});

test("잘못된 토큰(형식은 맞음)은 invalid이고 오류 객체를 만들지 않는다", async () => {
  const { invites, ready, operator, owner } = setup();
  await ready;
  const fakeToken = "A".repeat(43);
  const r = await invites.consumeInvite({ token: fakeToken });
  assert.deepEqual(r, { ok: false, reason: "invalid" });
});

test("재발급 실패 경로: 조건이 안 맞으면 changed로 끝나고 기존 상태를 덮지 않는다", async () => {
  const { invites, ready, operator, owner } = setup();
  await ready;
  await invites.issueInvite({ email: EMAIL });
  // 같은 세대에서 두 번 재발급 요청이 동시에 와도 한 번만 세대가 올라간다.
  const [a, b] = await Promise.all([
    operator.reissueInvite(owner, { email: EMAIL }),
    operator.reissueInvite(owner, { email: EMAIL }),
  ]);
  assert.equal([a, b].filter((r) => r.ok).length, 1);
  const loser = [a, b].find((r) => !r.ok);
  assert.equal(loser.reason, "changed");
});

// B-M01: 소비 UpdateItem 직전 서버 시각 기준 만료 판정 (조건 "tokenExpiresAt > :at").
test("소비 UpdateItem 조건에 만료 판정이 있고, 기준 시각 :at은 소비 직전 서버 시각이다", async () => {
  const { fake, invites, ready, setTime, now } = setup();
  await ready;
  const issued = await invites.issueInvite({ email: EMAIL });
  setTime(issued.expiresAt - EXPIRY_GRACE_SECONDS - 5);
  let seen = null;
  // 소비는 신청 Update와 티켓 Put을 한 트랜잭션으로 보낸다(D475-M01). 그 안의 신청 Update를 본다.
  fake.client.hook = async (name, input) => {
    if (name === "TransactWriteCommand") {
      const up = input.TransactItems.find((i) => i.Update && String(i.Update.ConditionExpression).includes("#consumedAt"));
      if (up) seen = up.Update;
    }
  };
  const r = await invites.consumeInvite({ token: issued.token });
  assert.equal(r.ok, true);
  assert.ok(seen, "소비 트랜잭션의 신청 Update가 호출됐다");
  assert.match(seen.ConditionExpression, /#tokenExpiresAt > :limit/);
  const limit = seen.ExpressionAttributeValues[":limit"];
  assert.equal(limit, issued.expiresAt - 5, "한계 시각 = 소비 직전 now() + δ");
  assert.equal(limit < issued.expiresAt, true, "한계 시각은 만료 시각보다 앞이다");
  void now;
});

test("소비 판정이 만료로 실패하면 가입 티켓 조회 항목을 쓰지 않는다(쓰기 전에 거절, D475-M01)", async () => {
  const { fake, invites, ready, setTime, now } = setup();
  await ready;
  const issued = await invites.issueInvite({ email: EMAIL });
  // 소비 안의 순서: resolveToken(통과) → 티켓 토큰 생성(randomBytes) → 소비 직전 시각 읽기(at) → 만료 판정.
  // 티켓 토큰 생성 때 시계를 만료 시각으로 옮기면, resolveToken은 이미 통과했고 소비의 at 판정(invite-store.mjs 소비 만료 검사)만 실패한다.
  let moved = false;
  const consumer = createInviteStore({
    client: fake.client,
    commands,
    tableName: TABLE,
    now,
    randomBytes: (n) => {
      if (!moved) {
        moved = true;
        setTime(issued.expiresAt);
      }
      return crypto.randomBytes(n);
    },
  });
  const r = await consumer.consumeInvite({ token: issued.token });
  assert.equal(moved, true, "티켓 토큰 생성(소비 중)에서 시계를 옮겼다");
  assert.equal(r.ok, false);
  assert.equal(r.reason, "expired", "소비의 at 판정에서 만료로 거절한다");
  assert.equal(fake.dump().some((row) => row.item.pk.startsWith("BetaSignupTicket#")), false, "가입 티켓 조회 항목이 생기지 않는다");
  const app = fake.dump().find((row) => row.item.pk.startsWith("BetaApplication#")).item;
  assert.equal(app.signupTicketHash, undefined, "신청에는 가입 티켓이 연결되지 않는다");
  assert.equal((await invites.inspectInvite({ token: issued.token })).reason, "expired");
});
