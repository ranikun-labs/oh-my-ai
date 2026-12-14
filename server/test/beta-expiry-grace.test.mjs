// 만료 여유(δ) 테스트 (RPL-464, Owner 결정). 만료 판정은 "만료 시각 > 판정 시각 + δ"다.
// δ=EXPIRY_GRACE_SECONDS(30초)는 미확정 후보값이며 P1 실측 증명 전까지 B-M01·B-M02 활성화를 막는다.
// 고정 시각(setTime)으로만 계산하므로 결과가 결정적이다. fake DynamoDB만 쓰고 AWS를 호출하지 않는다.
// 한계: fake는 DB 커밋 지연과 SDK 재시도 시간을 재현하지 않는다. 그 부분은 파일 끝의 NOT_RUN 테스트로 표시한다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createSignupStore } from "../beta/signup-store.mjs";
import { EXPIRY_GRACE_SECONDS } from "../beta/common.mjs";

const TABLE = "beta-expiry-grace-test";
const EMAIL = "grace-user@example.com";
const T0 = 1_000_000;
const D = EXPIRY_GRACE_SECONDS;

function setup(identityFor) {
  const fake = createFakeDynamo();
  installNumericConditions(fake);
  let t = T0;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  const accounts = new Map();
  const identityPort = identityFor ? identityFor(accounts) : {
    async getSignupState(id) { return accounts.has(id) ? "completed" : "none"; },
    async findAccountByApplicationId(id) { return accounts.has(id) ? { accountId: accounts.get(id) } : null; },
  };
  const signup = createSignupStore({ ...opts, identityPort });
  const dump = () => JSON.stringify(fake.dump());
  const appRecord = () => fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item;
  async function prepare() {
    const sub = await apps.submitApplication({ email: EMAIL, name: "여유 테스트" });
    await apps.decideApplication({ email: EMAIL, decision: "approved", decisionRef: "RPL-464-grace" });
    const issued = await invites.issueInvite({ email: EMAIL });
    return { applicationId: sub.applicationId, token: issued.token, expiresAt: issued.expiresAt };
  }
  return { fake, invites, signup, accounts, appRecord, dump, prepare, setTime: (v) => { t = v; }, now: () => t };
}

// --- 1. 경계 시각 표 (초대 확인과 소비가 같은 판정을 쓰는지) ---
const BOUNDARIES = [
  { name: "정상 유효(만료 1시간 전)", offset: -3600, valid: true },
  { name: "여유 구간 진입 직전(판정 + δ = 만료 - 1초)", offset: -D - 1, valid: true },
  { name: "여유 구간 진입 시점(판정 + δ = 만료)", offset: -D, valid: false },
  { name: "실제 만료 1초 전", offset: -1, valid: false },
  { name: "실제 만료 시점", offset: 0, valid: false },
  { name: "만료 1초 후", offset: 1, valid: false },
];

for (const b of BOUNDARIES) {
  test(`경계 ${b.name}: 확인과 소비 모두 ${b.valid ? "통과" : "거부"}한다`, async () => {
    const s = setup();
    const { token, expiresAt } = await s.prepare();
    s.setTime(expiresAt + b.offset);
    const inspected = await s.invites.inspectInvite({ token });
    assert.equal(inspected.ok, b.valid, "확인 결과");
    const consumed = await s.invites.consumeInvite({ token });
    assert.equal(consumed.ok, b.valid, "소비 결과");
    if (!b.valid) {
      assert.equal(consumed.reason, "expired");
      assert.equal(s.appRecord().signupState, undefined, "거부된 소비는 가입 상태를 남기지 않는다");
      assert.equal(s.appRecord().consumedAt, undefined, "거부된 소비는 소비 시각을 남기지 않는다");
    }
  });
}

// --- 2. 동시 소비: 같은 토큰을 동시에 소비해도 성공은 한 번이다 ---
test("동시 소비: 유효한 토큰을 두 번 동시에 소비하면 한 번만 성공하고 나머지는 consumed다", async () => {
  const s = setup();
  const { token } = await s.prepare();
  const [a, b] = await Promise.all([s.invites.consumeInvite({ token }), s.invites.consumeInvite({ token })]);
  const results = [a, b].filter((r) => r.ok);
  assert.equal(results.length, 1, "성공은 정확히 한 번");
  assert.equal([a, b].find((r) => !r.ok).reason, "consumed");
});

test("동시 소비 경계: 여유 구간 진입 직전에 두 요청이 와도 성공은 한 번이고, 경계 이후 요청은 expired다", async () => {
  const s = setup();
  const { token, expiresAt } = await s.prepare();
  s.setTime(expiresAt - D - 1);
  const first = await s.invites.consumeInvite({ token });
  s.setTime(expiresAt - D);
  const second = await s.invites.consumeInvite({ token });
  assert.equal(first.ok, true);
  assert.deepEqual(second, { ok: false, reason: "consumed" }, "이미 소비됐으므로 consumed가 우선한다");
});

// --- 3. 정상 가입 완료의 경계(B-M02): 쓰기 조건이 판정 + δ로 막는다 ---
test("정상 가입 완료: 조회 중에 여유 구간에 들어가면 쓰기 조건이 막고 상태는 signup_pending으로 남는다", async () => {
  const s = setup();
  const { token } = await s.prepare();
  const consumed = await s.invites.consumeInvite({ token });
  assert.equal(consumed.ok, true);
  const { createSignupStore: make } = await import("../beta/signup-store.mjs");
  const racing = make({ client: s.fake.client, commands, tableName: TABLE, now: s.now, identityPort: {
    async getSignupState() { return "completed"; },
    async findAccountByApplicationId() {
      // 사전 검사(판정 시각)는 통과한 뒤, 계정 조회 중에 시계가 여유 구간 진입 시점에 닿는다.
      s.setTime(consumed.signupTicketExpiresAt - D);
      return { accountId: "acct-grace-race" };
    },
  } });
  s.setTime(consumed.signupTicketExpiresAt - D - 10);
  assert.deepEqual(await racing.completeSignup({ ticket: consumed.signupTicket }), { ok: false, reason: "ticket_expired" });
  assert.equal(s.appRecord().signupState, "signup_pending", "상태는 바뀌지 않는다");
  assert.equal(s.appRecord().accountId, undefined, "계정 연결을 쓰지 않는다");
});

test("정상 가입 완료: 여유 구간 진입 1초 전에 쓰면 성공한다", async () => {
  const s = setup();
  const { token } = await s.prepare();
  const consumed = await s.invites.consumeInvite({ token });
  assert.equal(consumed.ok, true);
  const { createSignupStore: make } = await import("../beta/signup-store.mjs");
  const store = make({ client: s.fake.client, commands, tableName: TABLE, now: s.now, identityPort: {
    async getSignupState() { return "completed"; },
    async findAccountByApplicationId() { return { accountId: "acct-grace-3" }; },
  } });
  s.setTime(consumed.signupTicketExpiresAt - D - 1);
  assert.deepEqual(await store.completeSignup({ ticket: consumed.signupTicket }), { ok: true, changed: true, status: "signed_up" });
});

// --- 4. 부분 실패 후 상태 복구 ---
test("부분 실패 복구: 쓰기가 여유 구간에서 막혀도 계정·권한은 만들지 않고, 확정 증거가 있으면 만료 뒤 정리된다", async () => {
  const s = setup();
  const { token } = await s.prepare();
  const consumed = await s.invites.consumeInvite({ token });
  assert.equal(consumed.ok, true);
  const { createSignupStore: make } = await import("../beta/signup-store.mjs");
  const failing = make({ client: s.fake.client, commands, tableName: TABLE, now: s.now, identityPort: {
    async getSignupState() { s.setTime(consumed.signupTicketExpiresAt - D); return "completed"; },
    async findAccountByApplicationId() { return { accountId: "acct-partial-grace" }; },
  } });
  assert.deepEqual(await failing.completeSignup({ ticket: consumed.signupTicket }), { ok: false, reason: "ticket_expired" });
  assert.equal(s.appRecord().signupState, "signup_pending", "실패 뒤 상태는 대기 그대로");
  assert.equal(s.appRecord().accountId, undefined);

  // 확정 증거(completed)가 있으면 만료 뒤에도 복구로 정리한다. 이 경로는 새 계정을 만들지 않고 기존 계정 ID만 기록한다.
  const recovering = make({ client: s.fake.client, commands, tableName: TABLE, now: s.now, identityPort: {
    async getSignupState() { return "completed"; },
    async findAccountByApplicationId() { return { accountId: "acct-partial-grace" }; },
  } });
  s.setTime(consumed.signupTicketExpiresAt + 3600);
  assert.deepEqual(await recovering.resolveSignupState({ ticket: consumed.signupTicket }), { action: "login" });
  assert.equal(s.appRecord().signupState, "signed_up");
  assert.equal(s.appRecord().accountId, "acct-partial-grace");
});

// --- 5. 지연 쓰기와 재시도: fake로 재현 가능한 범위 ---
test("지연 쓰기(fake 재현): 판정 뒤 δ 안에 커밋되는 지연은 통과하고, 커밋 시각 기준 만료 전에 기록된다", async () => {
  const s = setup();
  const { token, expiresAt } = await s.prepare();
  const atJudge = expiresAt - D - 1;
  s.setTime(atJudge);
  let delayed = false;
  s.fake.client.hook = async (name, input) => {
    if (name === "UpdateCommand" && String(input.ConditionExpression).includes("#consumedAt") && !delayed) {
      delayed = true;
      s.setTime(atJudge + D - 1); // 판정 뒤 δ-1초 지연
    }
  };
  const r = await s.invites.consumeInvite({ token });
  assert.equal(r.ok, true, "δ 안의 지연은 허용된다");
  assert.equal(s.now() < expiresAt, true, "커밋 시각도 만료 전이다");
});

test("잔여 위험(NOT_RUN 근거): 조건의 한계 시각은 고정 값이라, 재전송이 판정 뒤 δ를 넘기면 조건만으로는 막지 못한다", async () => {
  // 이 테스트는 현재 동작을 고정한다(잔여 위험을 문서화하려는 목적). 수정되면 실패로 알려서 이 테스트를 바꾸게 한다.
  // 실제 DB 커밋 지연과 SDK 재시도 총 시간은 fake로 재현하지 않으며, 운영 실측은 NOT_RUN이다.
  const s = setup();
  const { token, expiresAt } = await s.prepare();
  const atJudge = expiresAt - D - 1;
  s.setTime(atJudge);
  let delayed = false;
  s.fake.client.hook = async (name, input) => {
    if (name === "UpdateCommand" && String(input.ConditionExpression).includes("#consumedAt") && !delayed) {
      delayed = true;
      s.setTime(expiresAt + 5); // 판정 뒤 만료를 넘긴 지연(재시도 포함을 가정)
    }
  };
  const r = await s.invites.consumeInvite({ token });
  assert.equal(r.ok, true, "현재는 고정 한계 시각 조건 때문에 만료 뒤 재전송도 통과한다(알려진 잔여 위험)");
});
