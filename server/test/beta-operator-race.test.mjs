// Owner 복구 경합·롤백·재시도 확인 테스트 (RPL-464, 외부 Delta 검수 B-D2M01·B-D2m01·B-D2m02).
// fake DynamoDB와 가짜 identityPort만 쓴다. AWS를 호출하지 않는다. 시계는 setTime으로 고정한다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createOperator, createOwnerContext } from "../beta/operator.mjs";
import { createTable, ClientUnverifiedError, isLive } from "../beta/common.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-operator-race-test";
const EMAIL = "race-owner@example.com";
const T0 = 1_000_000;

function setup(script) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = T0;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  const owner = createOwnerContext({ approvalRef: "RPL-464-race-test" });
  const log = { calls: 0 };
  // script(callIndex, ctx): Identity 조회 응답. ctx.run()으로 같은 시점에 다른 요청(B)을 끼워 넣을 수 있다.
  const identityPort = {
    async getSignupState() {
      log.calls += 1;
      return script(log.calls, log);
    },
    async findAccountByApplicationId() { return null; },
  };
  const operator = createOperator({ ...opts, identityPort });
  const record = () => fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item;
  async function consumedExpired() {
    await apps.submitApplication({ email: EMAIL, name: "경합 테스트" });
    await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-race" });
    const issued = await invites.issueInvite({ email: EMAIL });
    const c = await invites.consumeInvite({ token: issued.token });
    assert.equal(c.ok, true);
    t = c.signupTicketExpiresAt + 1; // 가입 티켓 만료 뒤 Owner 복구 대상
    return { oldHash: record().signupTicketHash };
  }
  return { fake, opts, operator, owner, record, consumedExpired, setTime: (v) => { t = v; }, now: () => t, log };
}

const REVERT_CONDITION = "#signupTicketHash = :new AND #signupTicketConfirmed = :unconf AND #signupState = :pending AND #applicationId = :aid"; // 롤백 조건(상태 전이표, 읽은 세대 포함)

// --- B-D2M01: 진 요청은 확정 완료가 아니면 성공하지 않는다 ---
// 순서(게이트): B는 A의 CAS 전에 만료된 티켓을 읽고 Identity 상태를 기다린다. A가 CAS를 이긴 뒤 A의 재조회 전에 B의 CAS가 진다.
const SWAP_CONDITION = "#signupState = :pending AND #signupTicketHash = :old AND attribute_not_exists(#accountId)";
function raceScenario(aSecondState) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = T0;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  const owner = createOwnerContext({ approvalRef: "RPL-464-race-order" });
  let resolveBRead; const bReadDone = new Promise((r) => { resolveBRead = r; });
  let resolveASwap; const aSwapDone = new Promise((r) => { resolveASwap = r; });
  let aSwapped = false;
  let bP = null;
  let bOperator = null;
  const aPort = {
    async getSignupState() {
      if (!bP) bP = bOperator.recoverSignupTicket(owner, { email: EMAIL }); // B는 A의 CAS 전에 시작한다
      return "not_started";
    },
    async findAccountByApplicationId() { return null; },
  };
  let aCalls = 0;
  const aPort2 = {
    async getSignupState() {
      aCalls += 1;
      if (aCalls === 1) return aPort.getSignupState();
      resolveASwap(); // A가 CAS를 이긴 뒤: 이제 B의 CAS가 진다
      const bResult = await bP;
      return aSecondState(bResult);
    },
    async findAccountByApplicationId() { return null; },
  };
  const bPort = {
    async getSignupState() {
      resolveBRead(); // B는 만료 티켓을 읽었다
      await aSwapDone;
      return "not_started";
    },
    async findAccountByApplicationId() { return null; },
  };
  const operator = createOperator({ ...opts, identityPort: aPort2 });
  bOperator = createOperator({ ...opts, identityPort: bPort });
  fake.client.hook = async (name, input) => {
    // A의 CAS(첫 번째 스왑)는 B가 읽은 뒤에 실행한다. B의 스왑은 A 이후라 게이트를 거치지 않는다.
    if (name === "UpdateCommand" && input.ConditionExpression === SWAP_CONDITION && !aSwapped) {
      aSwapped = true;
      await bReadDone;
    }
  };
  const record = () => fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item;
  return {
    fake, opts, owner, operator, record,
    async prepare() {
      await apps.submitApplication({ email: EMAIL, name: "경합 테스트" });
      await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-race" });
      const issued = await invites.issueInvite({ email: EMAIL });
      const c = await invites.consumeInvite({ token: issued.token });
      assert.equal(c.ok, true);
      t = c.signupTicketExpiresAt + 1;
      return { oldHash: record().signupTicketHash, now: () => t };
    },
    getB: () => bP,
  };
}

test("재발급 경쟁: A가 CAS에서 이기고 재조회 전에 B가 지면 B는 성공하지 않는다(state_unconfirmed)", async () => {
  const s = raceScenario(() => "not_started");
  await s.prepare();
  const aResult = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.equal(aResult.ok, true);
  assert.equal(aResult.action, "resume_signup");
  assert.equal(aResult.issued, true, "A는 새 티켓을 받는다");
  const bResult = await s.getB();
  assert.deepEqual(bResult, { ok: false, reason: "state_unconfirmed" }, "진 요청은 resume을 돌려주지 않는다");
});

test("재발급 경쟁 뒤 A가 롤백하면 유효한 가입 티켓이 남지 않는다", async () => {
  const s = raceScenario(() => "in_progress"); // A의 재조회가 진행 중이면 A는 자기 티켓을 되돌린다
  const { oldHash, now } = await s.prepare();
  const aResult = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.deepEqual(aResult, { ok: false, reason: "identity_in_progress" });
  const bResult = await s.getB();
  assert.notEqual(bResult?.ok, true, "B는 성공하지 않는다");
  assert.equal(s.record().signupTicketHash, oldHash, "세대 전체가 이전 값으로 돌아갔다");
  assert.equal(isLive(now(), s.record().signupTicketExpiresAt), false, "되돌린 뒤 유효한 티켓이 없다");
});

// --- B-D2m01: 롤백 쓰기 예외는 적용 여부 미확정으로 보고한다 ---
test("롤백 쓰기가 예외면 rollback_failed와 applied:unknown을 돌려준다(성공·resume 아님)", async () => {
  const s = setup((n) => (n === 2 ? "in_progress" : "not_started"));
  await s.consumedExpired();
  s.fake.client.hook = async (name, input) => {
    if (name === "UpdateCommand" && input.ConditionExpression === REVERT_CONDITION) throw new Error("일시 오류");
  };
  assert.deepEqual(await s.operator.recoverSignupTicket(s.owner, { email: EMAIL }), { ok: false, reason: "rollback_failed", applied: "unknown" });
});

test("Identity 재조회 예외 뒤 롤백 쓰기도 예외면 rollback_failed와 applied:unknown을 돌려준다", async () => {
  const s = setup((n) => { if (n === 2) throw new Error("재조회 실패"); return "not_started"; });
  await s.consumedExpired();
  s.fake.client.hook = async (name, input) => {
    if (name === "UpdateCommand" && input.ConditionExpression === REVERT_CONDITION) throw new Error("일시 오류");
  };
  assert.deepEqual(await s.operator.recoverSignupTicket(s.owner, { email: EMAIL }), { ok: false, reason: "rollback_failed", applied: "unknown" });
});

test("롤백 조건이 실패하면(다른 요청이 먼저 해시를 바꿈) applied:not_applied로 돌려준다", async () => {
  const s = setup((n) => (n === 2 ? "in_progress" : "not_started"));
  await s.consumedExpired();
  const table = createTable({ client: s.fake.client, commands, tableName: TABLE });
  let changed = false;
  s.fake.client.hook = async (name, input) => {
    if (name === "UpdateCommand" && input.ConditionExpression === REVERT_CONDITION && !changed) {
      changed = true;
      // 롤백 직전에 다른 쪽이 해시를 바꾼 상황(조건 불일치)을 만든다. 훅 안의 쓰기는 훅을 다시 부르지 않도록 한 번만 한다.
      s.fake.client.hook = null;
      await table.updateIf({ pk: s.record().pk, condition: "attribute_exists(#p)", update: "SET #h = :x", names: { "#p": "pk", "#h": "signupTicketHash" }, values: { ":x": "C".repeat(43) } });
    }
  };
  assert.deepEqual(await s.operator.recoverSignupTicket(s.owner, { email: EMAIL }), { ok: false, reason: "rollback_failed", applied: "not_applied" });
});

// --- B-D2m02: 재시도 확인은 시간에 민감한 쓰기 경로 전체에 적용된다 ---
const retryingClient = (fake) => ({ send: (c) => fake.client.send(c), config: { maxAttempts: 3 } });

test("재시도 켜진 클라이언트: 재발급(reissueInvite)은 쓰기 전에 client_unverified로 거부한다", async () => {
  const s = setup(() => "not_started");
  await s.consumedExpired();
  const op = createOperator({ ...s.opts, client: retryingClient(s.fake), identityPort: { getSignupState: async () => "not_started", findAccountByApplicationId: async () => null } });
  const before = JSON.stringify(s.fake.dump());
  const calls = s.fake.client.calls.length;
  assert.deepEqual(await op.reissueInvite(s.owner, { email: EMAIL }), { ok: false, reason: "client_unverified" });
  assert.equal(s.fake.client.calls.slice(calls).filter((n) => n !== "GetCommand").length, 0, "쓰기 명령을 보내지 않는다");
  assert.equal(JSON.stringify(s.fake.dump()), before);
});

test("재시도 켜진 클라이언트: 가입 티켓 복구(recoverSignupTicket)는 쓰기 전에 client_unverified로 거부한다", async () => {
  const s = setup(() => "not_started");
  await s.consumedExpired();
  const op = createOperator({ ...s.opts, client: retryingClient(s.fake), identityPort: { getSignupState: async () => "not_started", findAccountByApplicationId: async () => null } });
  const before = JSON.stringify(s.fake.dump());
  assert.deepEqual(await op.recoverSignupTicket(s.owner, { email: EMAIL }), { ok: false, reason: "client_unverified" });
  assert.equal(JSON.stringify(s.fake.dump()), before, "새 티켓도 롤백 흔적도 남지 않는다");
});

test("재시도 켜진 클라이언트: 초대 발급(issueInvite)은 쓰기 전에 client_unverified로 거부한다", async () => {
  const s = setup(() => "not_started");
  await s.opts.client.send; // 저장소 준비(정상 클라이언트)
  await (async () => {
    const apps = createApplicationStore(s.opts);
    await apps.submitApplication({ email: "issue-guard@example.com", name: "발급 가드" });
    await apps.decideApplication({ owner: OWNER, email: "issue-guard@example.com", decision: "approved", decisionRef: "RPL-464-guard" });
  })();
  const store = createInviteStore({ ...s.opts, client: retryingClient(s.fake) });
  const before = JSON.stringify(s.fake.dump());
  assert.deepEqual(await store.issueInvite({ email: "issue-guard@example.com" }), { ok: false, reason: "client_unverified" });
  assert.equal(JSON.stringify(s.fake.dump()), before, "발급 흔적이 남지 않는다");
});

test("쓰기 백스톱: 래퍼의 updateIf와 putIfAbsent는 확인 전 쓰기를 보내지 않고 ClientUnverifiedError를 던진다(롤백 경로 포함)", async () => {
  const s = setup(() => "not_started");
  await s.consumedExpired();
  const table = createTable({ client: retryingClient(s.fake), commands, tableName: TABLE });
  const calls = s.fake.client.calls.length;
  await assert.rejects(
    () => table.updateIf({ pk: s.record().pk, condition: "attribute_exists(#p)", update: "SET #h = :x", names: { "#p": "pk", "#h": "signupTicketHash" }, values: { ":x": "D".repeat(43) } }),
    (err) => err instanceof ClientUnverifiedError,
  );
  await assert.rejects(() => table.putIfAbsent({ pk: "BetaSignupTicket#x", createdAt: 1 }), (err) => err instanceof ClientUnverifiedError);
  assert.equal(s.fake.client.calls.slice(calls).filter((n) => n !== "GetCommand").length, 0, "쓰기 명령을 보내지 않는다");
});

// --- B-D3M01: 재발급 중이거나 확정되지 않은 티켓은 만료 시각만으로 resume하지 않는다 ---
// 순서: A가 새 티켓 CAS에 성공한 뒤 Identity 재조회를 기다리는 사이, B가 처음으로 레코드를 읽는다.
test("재발급 미확정 구간: A의 CAS 뒤 재조회 전에 B가 레코드를 읽으면 B는 성공하지 않고, A가 롤백하면 유효한 티켓이 없다", async () => {
  let bResult = null;
  const s = setup((n) => {
    if (n === 2) {
      // A가 CAS를 이긴 뒤 재조회 중이다. B가 처음 레코드를 읽는다.
      return (async () => {
        bResult = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
        return "in_progress"; // A의 재조회가 진행 중이면 A는 자기 티켓을 되돌린다
      })();
    }
    return "not_started";
  });
  const { oldHash } = await s.consumedExpired();
  const aResult = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.deepEqual(bResult, { ok: false, reason: "state_unconfirmed" }, "B는 미확정 티켓을 resume으로 보지 않는다");
  assert.deepEqual(aResult, { ok: false, reason: "identity_in_progress" });
  assert.equal(s.record().signupTicketHash, oldHash, "A의 롤백으로 세대 전체가 돌아갔다");
  assert.equal(isLive(s.now(), s.record().signupTicketExpiresAt), false, "유효한 가입 티켓이 남지 않는다");
});

test("재발급 확정 뒤 다음 운영자 재발급은 새 세대를 내고 직전 티켓을 무효화한다(not_started, Foundation §3.11.6)", async () => {
  const s = setup((n) => (n === 2 ? "not_started" : "not_started"));
  await s.consumedExpired();
  const a = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.equal(a.ok, true);
  assert.equal(a.issued, true);
  const hashA = s.record().signupTicketHash;
  const again = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.deepEqual({ ok: again.ok, action: again.action, issued: again.issued }, { ok: true, action: "resume_signup", issued: true });
  assert.notEqual(s.record().signupTicketHash, hashA, "직전 세대의 해시는 교체되어 무효다");
});

test("살아 있는 정상 티켓이 있어도 운영자 재발급(not_started)은 새 티켓을 내고, 이전 티켓은 사용자 경로에서 거부된다", async () => {
  const s = setup(() => "not_started");
  const { ticket } = await apps0(s);
  const r = await s.operator.recoverSignupTicket(s.owner, { email: EMAIL });
  assert.equal(r.ok, true, "살아 있어도 재발급이 성공한다(쿠키를 잃은 사용자 복구)");
  assert.equal(r.issued, true);
  assert.equal(typeof r.ticket, "string");
  const { createSignupStore } = await import("../beta/signup-store.mjs");
  const store = createSignupStore({ ...s.opts, identityPort: { getSignupState: async () => "not_started", findAccountByApplicationId: async () => null } });
  assert.equal((await store.resolveSignupState({ ticket })).action, "invalid", "이전 티켓은 즉시 거부된다");
  assert.equal((await store.resolveSignupState({ ticket: r.ticket })).action, "resume_signup", "새 티켓은 유효하다");
});

// 정상 소비만 하고 시계는 그대로 둔다(티켓이 살아 있는 상태).
async function apps0(s) {
  const apps = createApplicationStore(s.opts);
  const invites = createInviteStore(s.opts);
  await apps.submitApplication({ email: EMAIL, name: "정상 소비" });
  await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-normal" });
  const issued = await invites.issueInvite({ email: EMAIL });
  const c = await invites.consumeInvite({ token: issued.token });
  assert.equal(c.ok, true);
  return { ticket: c.signupTicket };
}
