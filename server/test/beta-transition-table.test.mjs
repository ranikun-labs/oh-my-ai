// Owner 재발급·복구 상태 전이표 테스트 (RPL-464, B-D4M01 정합화).
// 전이표는 server/beta/operator.mjs 상단 주석과 PR #452 본문에 같은 내용으로 있다.
// 각 행은 (시작 상태 × 쓰기 결과 조합)이다. 쓰기 결과는 세 가지다: 성공, 조건 실패, 예외(적용 여부 불명).
// 예외는 두 종류로 나눈다: 적용되고 응답만 유실(applied-throw), 적용되지 않고 실패(unapplied-throw).
// fake DynamoDB를 감싸는 주입 계층만 쓴다. 공용 fake-dynamo.mjs는 건드리지 않는다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createOperator, createOwnerContext } from "../beta/operator.mjs";
import { createTable, isLive } from "../beta/common.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-transition-test";
const EMAIL = "transition@example.com";
const T0 = 1_000_000;

// 쓰기 종류는 식별 값(ExpressionAttributeValues 키)으로 나눈다.
function kindOf(input) {
  const v = input?.ExpressionAttributeValues;
  if (!v) return null;
  if (":gen" in v) return "reissue";
  if (":oldHash" in v) return "revert";
  if (":conf" in v && ":h" in v) return "confirm";
  if (":unconf" in v && ":old" in v) return "swap";
  return null;
}

function setup({ identity = [], account = false, plan = {}, failGetAfter = false, live = false, preset } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = T0;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const invites = createInviteStore(opts);
  const owner = createOwnerContext({ approvalRef: "RPL-464-transition" });
  let calls = 0;
  const identityPort = {
    async getSignupState() {
      const s = identity[calls] ?? "not_started";
      calls += 1;
      return s === "completed" ? { state: s, accountId: account ? "acct-transition-1" : null } : { state: s };
    },
  };
  const operator = createOperator({ ...opts, identityPort });

  // 주입 계층: 쓰기 한 번에 계획된 결과를 적용한다. 계획은 한 번만 쓰인다.
  const orig = fake.client.send;
  const armed = { ...plan };
  const state = { failNextGet: false };
  fake.client.send = async (cmd) => {
    const input = cmd?.input ?? {};
    if (input.Key && !input.ExpressionAttributeValues && state.failNextGet) {
      state.failNextGet = false;
      throw new Error("읽기 응답 유실");
    }
    // 트랜잭션(연결 항목 Put + 신청 Update)이면 그 안의 Update로 종류를 본다(D475-M01 이후 쓰기 경로).
    const isTx = Array.isArray(input.TransactItems);
    const txUpdate = isTx ? input.TransactItems.find((i) => i.Update)?.Update : undefined;
    const kind = kindOf(txUpdate ?? input);
    const mode = kind ? armed[kind] : undefined;
    if (mode) armed[kind] = undefined;
    if (mode === "cond") {
      if (isTx) {
        const e = new Error("트랜잭션 취소: 조건 실패");
        e.name = "TransactionCanceledException";
        e.CancellationReasons = input.TransactItems.map((i) => ({ Code: i.Update ? "ConditionalCheckFailed" : "None" }));
        throw e;
      }
      const e = new Error("조건 실패");
      e.name = "ConditionalCheckFailedException";
      throw e;
    }
    if (mode === "unapplied-throw") {
      if (failGetAfter) state.failNextGet = true;
      throw new Error("응답 유실(미적용)");
    }
    const out = await orig(cmd);
    if (mode === "applied-throw") {
      if (failGetAfter) state.failNextGet = true;
      throw new Error("응답 유실(적용됨)");
    }
    return out;
  };

  const record = () => fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item;
  const pkOf = () => record().pk;

  async function prepare() {
    await apps.submitApplication({ email: EMAIL, name: "전이 테스트" });
    await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-transition" });
    const issued = await invites.issueInvite({ email: EMAIL });
    const c = await invites.consumeInvite({ token: issued.token });
    assert.equal(c.ok, true);
    if (!live) t = c.signupTicketExpiresAt + 1; // 기본: 가입 티켓 만료 뒤
    if (preset === "unconfirmed") {
      const table = createTable({ client: fake.client, commands, tableName: TABLE });
      await table.updateIf({ pk: pkOf(), condition: "attribute_exists(#p)", update: "SET #c = :f", names: { "#p": "pk", "#c": "signupTicketConfirmed" }, values: { ":f": false } });
    }
    return { oldHash: record().signupTicketHash, oldExpires: record().signupTicketExpiresAt };
  }

  return { fake, operator, owner, record, prepare, setTime: (v) => { t = v; }, now: () => t, opts, apps, invites, arm: (p) => Object.assign(armed, p) };
}

// 결과 확인: 기대값이 있는 키만 비교한다.
function assertResult(r, exp) {
  for (const k of Object.keys(exp)) {
    if (k === "token") continue;
    assert.equal(r[k], exp[k], `결과 ${k}`);
  }
}

// 기록 확인: "old" = 시작 시 해시, "new" = 이 요청이 쓴 새 해시, undefined = 확인 안 함.
function assertRecord(s, { hash, confirmed }, prior) {
  const rec = s.record();
  if (hash === "old") assert.equal(rec.signupTicketHash, prior.oldHash, "해시는 이전 세대");
  if (hash === "new") {
    assert.notEqual(rec.signupTicketHash, prior.oldHash, "해시는 새 세대");
    assert.notEqual(rec.signupTicketHash, undefined);
  }
  if (confirmed !== undefined) assert.equal(rec.signupTicketConfirmed, confirmed, "확정 표시");
}

const A = (over) => ({ start: "expired", identity: [], ...over });

// 전이표 (시작 상태 × 쓰기 결과). exp는 복구 결과, record는 저장 상태다.
const ROWS = [
  // [시작] 만료 티켓 → CAS(U) → 재조회 → 확정 쓰기(C)
  ["T01 CAS 성공 → 확정 성공", A({ identity: ["not_started", "not_started"] }), { ok: true, action: "resume_signup", issued: true }, { hash: "new", confirmed: true }],
  ["T02 CAS 조건 실패 → 진 쪽, 무변경", A({ identity: ["not_started"], plan: { swap: "cond" } }), { ok: false, reason: "state_unconfirmed" }, { hash: "old" }],
  ["T03 CAS 응답 유실(적용됨) → 내 세대로 계속 → 확정 성공", A({ identity: ["not_started", "not_started"], plan: { swap: "applied-throw" } }), { ok: true, action: "resume_signup", issued: true }, { hash: "new", confirmed: true }],
  ["T04 CAS 예외(미적용) → 재조회로 미적용 확인 → 무변경", A({ identity: ["not_started"], plan: { swap: "unapplied-throw" } }), { ok: false, reason: "state_unconfirmed" }, { hash: "old" }],
  ["T05 CAS 예외(미적용) + 재조회 실패 → 불명, 무변경 가정 없음", A({ identity: ["not_started"], plan: { swap: "unapplied-throw" }, failGetAfter: true }), { ok: false, reason: "state_unconfirmed", applied: "unknown" }, { hash: "old" }],
  ["T06 확정 쓰기 조건 실패(미적용) → 롤백 → 실패", A({ identity: ["not_started", "not_started"], plan: { confirm: "cond" } }), { ok: false, reason: "state_unconfirmed" }, { hash: "old", confirmed: true }],
  ["T07 확정 쓰기 응답 유실(적용됨) → 재조회 확정 확인 → 성공(롤백 금지)  [B-D4M01]", A({ identity: ["not_started", "not_started"], plan: { confirm: "applied-throw" } }), { ok: true, action: "resume_signup", issued: true }, { hash: "new", confirmed: true }],
  ["T08 확정 쓰기 예외(미적용) → 재조회 미적용 확인 → 롤백 → 실패", A({ identity: ["not_started", "not_started"], plan: { confirm: "unapplied-throw" } }), { ok: false, reason: "state_unconfirmed" }, { hash: "old", confirmed: true }],
  ["T09 확정 쓰기 예외 + 재조회 실패 → 불명, 롤백 안 함, 미확정 유지", A({ identity: ["not_started", "not_started"], plan: { confirm: "unapplied-throw" }, failGetAfter: true }), { ok: false, reason: "state_unconfirmed", applied: "unknown" }, { hash: "new", confirmed: false }],
  ["T10 재조회 in_progress → 롤백 성공 → 원래 사유", A({ identity: ["not_started", "in_progress"] }), { ok: false, reason: "identity_in_progress" }, { hash: "old", confirmed: true }],
  ["T11 재조회 in_progress + 롤백 조건 실패 → 되돌리지 않음", A({ identity: ["not_started", "in_progress"], plan: { revert: "cond" } }), { ok: false, reason: "rollback_failed", applied: "not_applied" }, { hash: "new", confirmed: false }],
  ["T12 재조회 in_progress + 롤백 예외 → 불명(applied unknown)", A({ identity: ["not_started", "in_progress"], plan: { revert: "unapplied-throw" } }), { ok: false, reason: "rollback_failed", applied: "unknown" }, { hash: "new", confirmed: false }],
  ["T13 재조회 completed → 확정 완료 복구(login), 새 계정 없음", A({ identity: ["not_started", "completed"], account: true }), { ok: true, action: "login" }, undefined],
  // [시작] 살아 있는 C, 미확정 U
  ["T14 살아 있는 티켓 + not_started → 운영자 재발급(살아 있어도 새 세대), 직전 티켓 무효", { start: "live", identity: ["not_started", "not_started"] }, { ok: true, action: "resume_signup", issued: true }, { hash: "new", confirmed: true }],
  ["T15 미확정 U 표시 → 만료와 무관하게 state_unconfirmed, 재조회 없음", A({ preset: "unconfirmed", identity: [] }), { ok: false, reason: "state_unconfirmed" }, { hash: "old", confirmed: false }],
  // [D-6, 계약 §3.11.6] 재발급은 not_started에서만. none, in_progress, unknown은 재발급 금지(쓰기 없음).
  ["T16 진입 none → 재발급 금지(identity_none), 쓰기 없음", A({ identity: ["none"], noWrite: true }), { ok: false, reason: "identity_none" }, { hash: "old" }],
  ["T17 진입 in_progress → 재발급 금지, 쓰기 없음", A({ identity: ["in_progress"], noWrite: true }), { ok: false, reason: "identity_in_progress" }, { hash: "old" }],
  ["T18 진입 unknown → 재발급 금지, 쓰기 없음", A({ identity: ["unknown"], noWrite: true }), { ok: false, reason: "identity_unknown" }, { hash: "old" }],
  ["T19 CAS 뒤 재조회 none → 확정하지 않고 되돌림(identity_none)", A({ identity: ["not_started", "none"] }), { ok: false, reason: "identity_none" }, { hash: "old" }],
];

for (const [name, row, exp, rec] of ROWS) {
  test(`전이표 ${name}`, async () => {
    const s = setup({ identity: row.identity, account: row.account, plan: row.plan, failGetAfter: row.failGetAfter, live: row.start === "live", preset: row.preset });
    const prior = await s.prepare();
    const callsBefore = s.fake.client.calls.length; // 쓰기 호출 spy: 이 복구 호출 안에서 보낸 쓰기 명령 수
    const r = await s.operator.recoverSignupTicket(s.owner, { email: "transition@example.com" });
    if (row.noWrite) {
      const writes = s.fake.client.calls.slice(callsBefore).filter((n) => n === "UpdateCommand" || n === "PutCommand").length;
      assert.equal(writes, 0, "쓰기 호출 0회(spy)");
    }
    assertResult(r, exp);
    if (r.ok === true && r.action === "resume_signup" && r.issued === true) {
      assert.equal(typeof r.ticket, "string", "새 티켓은 한 번 돌려준다");
      assert.equal(JSON.stringify(s.record()).includes(r.ticket), false, "저장소에는 원문 티켓이 없다");
    }
    if (rec) assertRecord(s, rec, prior);
    if (r.ok === false) assert.equal(typeof r.ticket, "undefined", "실패 응답에 티켓을 싣지 않는다");
    // 확정되지 않은 상태에서는 성공을 돌려주지 않는다(전이표 원칙).
    if (rec?.confirmed === false) assert.equal(r.ok, false);
  });
}

// 계약 값 5개를 서로 합치지 않는다. 알 수 없는 값은 거부한다.
test("getSignupState 값 5개(none, not_started, in_progress, completed, unknown)는 구분되고, 그 밖의 값은 거부된다", async () => {
  const { lookupSignupState } = await import("../beta/common.mjs");
  for (const v of ["none", "not_started", "in_progress", "completed", "unknown"]) {
    assert.equal((await lookupSignupState({ getSignupState: async () => ({ state: v }) }, "app-x", "a@example.com")).state, v);
  }
  await assert.rejects(() => lookupSignupState({ getSignupState: async () => ({ state: "started" }) }, "app-x", "a@example.com"));
});

// 가입 진행(signup-store) 규칙: not_started+유효 → resume, not_started+만료 → 재발급 안내, none → reserve 재시도 전용(거부).
test("가입 진행: not_started는 유효하면 resume, 만료면 재발급 안내, none·in_progress·unknown은 거부한다", async () => {
  const { createSignupStore } = await import("../beta/signup-store.mjs");
  for (const [state, live, want] of [
    ["not_started", true, "resume"],
    ["not_started", false, { action: "owner_recovery_required" }],
    ["none", true, { action: "unavailable", reason: "reserve_retry_required" }],
    ["in_progress", true, { action: "unavailable", reason: "in_progress" }],
    ["unknown", true, { action: "unavailable", reason: "unknown" }],
  ]) {
    const s = setup({ live });
    await s.apps.submitApplication({ email: EMAIL, name: "가입 진행" });
    await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-signup-state" });
    const issued = await s.invites.issueInvite({ email: EMAIL });
    const c = await s.invites.consumeInvite({ token: issued.token });
    assert.equal(c.ok, true);
    const store = createSignupStore({ ...s.opts, identityPort: { getSignupState: async () => ({ state }) } });
    if (!live) s.setTime(c.signupTicketExpiresAt + 1);
    const r = await store.resolveSignupState({ ticket: c.signupTicket });
    if (want === "resume") assert.deepEqual(r, { action: "resume_signup", expiresAt: c.signupTicketExpiresAt }, `${state}`);
    else assert.deepEqual(r, want, `${state}/${live}`);
  }
});

// [B-D4M01] 확정 쓰기 응답 유실 뒤 경쟁 요청 B: A의 성공과 B의 resume이 같은 확정 세대를 본다. 롤백되지 않는다.
test("B-D4M01 경쟁: 확정 응답 유실 뒤 요청 B는 운영자 재발급으로 새 세대를 내고, A의 세대는 무효가 된다(롤백 충돌 없음)", async () => {
  const s = setup({ identity: ["not_started", "not_started", "not_started"], plan: { confirm: "applied-throw" } });
  const prior = await s.prepare();
  const a = await s.operator.recoverSignupTicket(s.owner, { email: "transition@example.com" });
  assert.equal(a.ok, true);
  assert.equal(a.issued, true);
  assertRecord(s, { hash: "new", confirmed: true }, prior);
  const aHash = s.record().signupTicketHash;
  const b = await s.operator.recoverSignupTicket(s.owner, { email: "transition@example.com" });
  assert.deepEqual({ ok: b.ok, action: b.action, issued: b.issued }, { ok: true, action: "resume_signup", issued: true }, "B는 not_started에서 새 세대를 낸다");
  assert.notEqual(s.record().signupTicketHash, aHash, "A의 세대는 무효가 된다");
  assert.equal(s.record().signupTicketConfirmed, true, "B의 새 세대는 확정 쓰기까지 끝났다");
});

// 재발급(초대 토큰 교체) 경로: 같은 원칙(응답 유실은 재조회로 판정, 적용됐으면 토큰을 돌려준다).
// 초대 발급은 정상 경로로 먼저 하고, 재발급 쓰기에만 계획을 건다.
async function reissueRow(plan, failGetAfter) {
  const s = setup({ failGetAfter });
  await s.apps.submitApplication({ email: "transition@example.com", name: "재발급" });
  await s.apps.decideApplication({ owner: OWNER, email: "transition@example.com", decision: "approved", decisionRef: "RPL-464-reissue" });
  await s.invites.issueInvite({ email: "transition@example.com" });
  const before = s.record().currentTokenHash;
  s.arm(plan);
  const r = await s.operator.reissueInvite(s.owner, { email: "transition@example.com" });
  return { r, before, rec: s.record() };
}

test("재발급 전이표 RI1 성공 → 새 토큰, 현재 해시 교체", async () => {
  const { r, before, rec } = await reissueRow({}, false);
  assert.equal(r.ok, true);
  assert.equal(typeof r.token, "string");
  assert.notEqual(rec.currentTokenHash, before);
});

test("재발급 전이표 RI2 응답 유실(적용됨) → 재조회로 적용 확인 → 새 토큰 돌려준다", async () => {
  const { r, before, rec } = await reissueRow({ reissue: "applied-throw" }, false);
  assert.equal(r.ok, true, "적용된 세대의 토큰을 잃지 않는다");
  assert.equal(typeof r.token, "string");
  assert.notEqual(rec.currentTokenHash, before);
});

test("재발급 전이표 RI3 조건 실패(미적용) → 재조회로 미적용 확인 → changed", async () => {
  const { r, before, rec } = await reissueRow({ reissue: "cond" }, false);
  assert.deepEqual({ ok: r.ok, reason: r.reason }, { ok: false, reason: "changed" });
  assert.equal(rec.currentTokenHash, before);
});

test("재발급 전이표 RI4 예외(미적용) + 재조회 실패 → state_unconfirmed(applied unknown), 토큰 미반환", async () => {
  const { r, before, rec } = await reissueRow({ reissue: "unapplied-throw" }, true);
  assert.deepEqual({ ok: r.ok, reason: r.reason, applied: r.applied }, { ok: false, reason: "state_unconfirmed", applied: "unknown" });
  assert.equal(r.token, undefined);
  assert.equal(rec.currentTokenHash, before);
});
