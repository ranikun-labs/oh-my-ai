// 신청 세대 교체 경합 시험 (RPL-464, 외부 검수 R5 공통 불변조건).
// 불변조건: 모든 상태 변경과 외부 부수효과는 최초 확정한 신청 세대(applicationId)에 속해야 한다. 세대가 다르면 실패한다.
// 공통 시험 형태: 세대 A를 확정(읽음)한 뒤 A를 삭제하고 같은 이메일로 B를 만들어 승인한다. 그다음 A 세대 작업을 실행하면 실패해야 한다.
// fake DynamoDB와 가짜 sender·Identity만 쓴다. AWS와 SES는 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createInviteSender } from "../beta/invite-send.mjs";
import { createOperator } from "../beta/operator.mjs";
import { createOperatorEntry } from "../beta/operator-entry.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
import { createSignupStore } from "../beta/signup-store.mjs";
import { applicationPk, createTable, classifyCancellation, sendRecordPk } from "../beta/common.mjs";

const TABLE = "beta-generation-race-test";
const EMAIL = "generation-race@example.com";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-generation-race" });
const ACCOUNT_ID = "acct-generation-race-1";

function setup({ identityPort } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const now = () => t;
  const opts = { client: fake.client, commands, tableName: TABLE, now };
  const apps = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const operator = createOperator({ ...opts, identityPort: identityPort ?? {} });
  const entry = createOperatorEntry({ client: fake.client, commands, tableName: TABLE, now, logger: { log: () => {} } });
  const sender = {
    calls: [],
    async sendInvite(args) {
      sender.calls.push(args);
      return { messageId: "msg-generation-race" };
    },
  };
  const sendFlow = createInviteSender({ ...opts, inviteStore, sender });
  const signup = createSignupStore({ ...opts, identityPort: identityPort ?? {} });
  return { fake, apps, inviteStore, operator, entry, sender, sendFlow, signup, now, setTime: (v) => { t = v; } };
}

// 발송 기록 선점(Put)인지. 발송 흐름은 신청을 읽은 뒤 발급 전에 이 기록을 쓴다.
// 발송 기록 선점은 신청 확인과 함께 한 트랜잭션이다(R7 MAJOR-01). 발송 기록 항목을 담은 트랜잭션을 잡는다.
const isSendRecordClaim = (cmd) => cmd instanceof commands.TransactWriteCommand
  && cmd.input.TransactItems.some((op) => String(op.Put?.Item?.pk ?? "").startsWith("BetaInviteSend#"));
const isAppWrite = (cmd) => {
  const key = applicationPk(EMAIL);
  if (cmd instanceof commands.UpdateCommand) return cmd.input.Key?.pk === key;
  if (cmd instanceof commands.TransactWriteCommand) return cmd.input.TransactItems.some((i) => i.Update?.Key?.pk === key);
  return false;
};

// 첫 번째로 match(cmd)가 참인 쓰기 직전에 once()를 한 번 실행한다. once 안의 호출은 이미 fired이므로 그대로 통과한다.
async function raceOnWrite(s, match, once) {
  const orig = s.fake.client.send;
  const state = { fired: false };
  s.fake.client.send = async (cmd) => {
    if (!state.fired && match(cmd)) {
      state.fired = true;
      await once();
    }
    return orig.call(s.fake.client, cmd);
  };
  return { fired: () => state.fired, restore: () => { s.fake.client.send = orig; } };
}

// 세대 A 삭제 뒤 같은 이메일로 세대 B를 만들고 승인한다.
async function replaceWithB(s, aId) {
  const del = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId: aId }, { awsRequestId: "req-gen-del" });
  assert.deepEqual(del, { ok: true, deleted: true }, "세대 A가 실제로 삭제됐다");
  const b = await s.apps.submitApplication({ email: EMAIL, name: "세대 B" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-b" });
  s.bId = b.applicationId;
  return b;
}

const appRecord = (s) => s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) });
const linkedTo = (s, pk) => s.fake.dump().filter((row) => row.table === TABLE && row.item.applicationPk === pk);

test("[발송] 세대 A의 발급 쓰기 직전에 A가 삭제되고 B가 승인되면 A 세대 발송은 토큰을 만들지 않는다", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-a" });
  let b;
  const race = await raceOnWrite(s, isSendRecordClaim, async () => { b = await replaceWithB(s, a.applicationId); });
  const outcome = await s.sendFlow.sendApprovalInvite({ email: EMAIL }).then((r) => ({ r }), (e) => ({ e }));
  race.restore();
  assert.equal(race.fired(), true, "경쟁 지점을 실제로 밟았다");
  assert.equal(s.sender.calls.length, 0, "세대 A 발송은 메일을 보내지 않는다");
  assert.notEqual(outcome.r?.status, "sent", "성공으로 보고하지 않는다");
  assert.equal(appRecord(s).applicationId, b.applicationId, "B가 그대로 남는다");
  assert.equal(appRecord(s).currentTokenHash, undefined, "B에는 발급 토큰이 없다");
  const recA = s.fake.rawGet(TABLE, { pk: sendRecordPk(a.applicationId) });
  assert.ok(recA === undefined || (recA.applicationId === a.applicationId && recA.status !== "sent"), "세대 A의 발송 기록은 없거나 실패로만 남는다");
});

test("[발송 기록 m04] 삭제 뒤 남은 옛 세대 발송 기록은 같은 이메일의 새 신청 발송을 막지 않는다", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-a2" });
  const first = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(first.status, "sent");
  // 삭제가 신청만 지우고 발송 기록은 남긴 상황(DeleteItem 거부로 기록을 못 지우는 경우)을 만든다.
  s.fake.rawDelete(TABLE, { pk: applicationPk(EMAIL) });
  const b = await s.apps.submitApplication({ email: EMAIL, name: "세대 B" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-b2" });
  assert.notEqual(b.applicationId, a.applicationId);
  const second = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(second.status, "sent", "새 신청(B)의 초대는 옛 기록 때문에 already_handled로 막히지 않는다");
  assert.equal(s.sender.calls.length, 2);
  const rec = s.fake.rawGet(TABLE, { pk: sendRecordPk(b.applicationId) });
  assert.equal(rec.applicationId, b.applicationId, "발송 기록은 새 신청(B)의 것이다");
});

test("[발급] 신청 A로 발급하다가 A가 삭제되고 B가 승인되면 B에 발급되지 않는다", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-issue" });
  let b;
  const race = await raceOnWrite(s, isAppWrite, async () => { b = await replaceWithB(s, a.applicationId); });
  const issued = await s.inviteStore.issueInvite({ email: EMAIL, applicationId: a.applicationId });
  race.restore();
  assert.equal(race.fired(), true);
  assert.equal(issued.ok, false, "세대 A의 발급은 성공하지 않는다");
  assert.equal(appRecord(s).applicationId, b.applicationId);
  assert.equal(appRecord(s).currentTokenHash, undefined);
  assert.deepEqual(linkedTo(s, applicationPk(EMAIL)), [], "B를 가리키는 연결 항목이 없다");
});

test("[재발급] 세대 A의 재발급 쓰기 직전에 A가 삭제되고 B가 승인되면 B에 토큰이 적용되지 않는다", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-reissue" });
  await s.inviteStore.issueInvite({ email: EMAIL });
  let b;
  const race = await raceOnWrite(s, isAppWrite, async () => { b = await replaceWithB(s, a.applicationId); });
  const r = await s.operator.reissueInvite(OWNER, { email: EMAIL });
  race.restore();
  assert.equal(race.fired(), true);
  assert.equal(r.ok, false, "세대 A의 재발급은 성공하지 않는다");
  assert.equal(appRecord(s).applicationId, b.applicationId);
  assert.equal(appRecord(s).currentTokenHash, undefined, "B에는 재발급 토큰이 없다");
  assert.deepEqual(linkedTo(s, applicationPk(EMAIL)), [], "B를 가리키는 연결 항목이 없다");
});

test("[소비] 세대 A의 초대 소비 쓰기 직전에 A가 삭제되고 B가 승인되면 B는 소비·가입 티켓을 받지 않는다", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-consume" });
  const issued = await s.inviteStore.issueInvite({ email: EMAIL });
  let b;
  const race = await raceOnWrite(s, isAppWrite, async () => { b = await replaceWithB(s, a.applicationId); });
  const consumed = await s.inviteStore.consumeInvite({ token: issued.token });
  race.restore();
  assert.equal(race.fired(), true);
  assert.equal(consumed.ok, false, "세대 A의 소비는 성공하지 않는다");
  assert.equal(appRecord(s).applicationId, b.applicationId);
  assert.equal(appRecord(s).consumedAt, undefined, "B는 소비되지 않았다");
  assert.equal(appRecord(s).signupTicketHash, undefined, "B에는 가입 티켓이 없다");
  assert.deepEqual(linkedTo(s, applicationPk(EMAIL)), [], "B를 가리키는 연결 항목이 없다");
});

test("[Identity 완료 복구] 세대 A가 가입 티켓을 받은 뒤 완료 확정을 읽는 사이 A가 삭제되고 B가 생기면 B를 가입 완료로 바꾸지 않는다", async () => {
  let s;
  let hooked = false;
  const identityPort = {
    async getSignupState() { return "completed"; },
    async findAccountByApplicationId() {
      if (!hooked) {
        hooked = true;
        // 완료 확정을 읽은 뒤 세대가 바뀐다. 새 세대 B는 가입 티켓을 가진 상태(signup_pending)까지 간다.
        // 옛 구현은 다시 읽은 B의 티켓 해시로 완료를 쓰므로, 이 조건에서 B를 가입 완료로 바꿀 수 있었다.
        await replaceWithB(s, appRecord(s).applicationId);
        const bIssued = await s.inviteStore.issueInvite({ email: EMAIL });
        await s.inviteStore.consumeInvite({ token: bIssued.token });
      }
      return { accountId: ACCOUNT_ID };
    },
  };
  s = setup({ identityPort });
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-complete" });
  const issued = await s.inviteStore.issueInvite({ email: EMAIL });
  const consumed = await s.inviteStore.consumeInvite({ token: issued.token });
  assert.equal(consumed.ok, true, "전제: 세대 A가 가입 티켓을 받았다");
  const r = await s.operator.recoverSignupTicket(OWNER, { email: EMAIL }).then((x) => x, (e) => ({ threw: e.name }));
  assert.equal(hooked, true, "완료 확정 뒤 세대 교체를 실제로 일으켰다");
  assert.notEqual(r.ok, true, "세대 A의 완료 복구는 성공으로 보고하지 않는다");
  const after = appRecord(s);
  assert.equal(after.applicationId, s.bId, "B가 남아 있다");
  assert.notEqual(after.signupState, "signed_up", "B를 가입 완료로 바꾸지 않는다");
  assert.equal(after.accountId, undefined, "B에 계정 ID가 연결되지 않는다");
  assert.notEqual(after.applicationId, a.applicationId, "세대 A는 삭제되었다");
});

test("[롤백] 세대 A가 가입 티켓을 기록한 뒤 롤백 쓰기 직전에 A가 삭제되고 B가 승인되면 B 레코드를 되돌리지 않는다", async () => {
  let s;
  let stateReads = 0;
  const identityPort = {
    // 첫 확인은 not_started(재발급 경로 진입), 티켓 기록 뒤 두 번째 확인이 실패하면 operator는 방금 기록한 티켓을 롤백한다.
    async getSignupState() {
      stateReads += 1;
      if (stateReads === 1) return "not_started";
      throw new Error("identity unavailable");
    },
    async findAccountByApplicationId() { return null; },
  };
  s = setup({ identityPort });
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-rollback" });
  const issued = await s.inviteStore.issueInvite({ email: EMAIL });
  const consumed = await s.inviteStore.consumeInvite({ token: issued.token });
  assert.equal(consumed.ok, true, "전제: 세대 A가 가입 티켓을 기록했다");
  let b;
  // 롤백 쓰기(옛 해시 복원 Update)만 골라 그 직전에 세대를 바꾼다.
  const isRollbackWrite = (cmd) => isAppWrite(cmd) && cmd instanceof commands.UpdateCommand && String(cmd.input.UpdateExpression).includes(":oldHash");
  const race = await raceOnWrite(s, isRollbackWrite, async () => { b = await replaceWithB(s, a.applicationId); });
  const r = await s.operator.recoverSignupTicket(OWNER, { email: EMAIL }).then((x) => x, (e) => ({ threw: e.name }));
  race.restore();
  assert.equal(race.fired(), true, "롤백 쓰기 직전에 세대 교체를 실제로 일으켰다");
  assert.notEqual(r.ok, true, "세대 A의 복구는 성공으로 보고하지 않는다");
  const after = appRecord(s);
  assert.equal(after.applicationId, s.bId, "B가 남아 있다");
  assert.equal(after.signupTicketHash, undefined, "A의 롤백이 B 레코드에 티켓 해시를 쓰지 않는다");
  assert.notEqual(after.signupState, "signed_up", "B를 가입 완료로 바꾸지 않는다");
  // 주의: 롤백은 재기록된 티켓 행을 지우지 않는다(옛 구현과 같음). 그 행은 A 토큰 해시로만 식별되며 B의 상태를 바꾸지 않는다.
});

test("[발송 M01] 늦게 도착한 옛 세대 발송은 이미 있는 새 세대의 발송 기록을 덮지 않는다", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-late-send" });
  // A가 신청을 읽은 뒤, 발송 기록에 처음 닿기 직전(읽기 또는 선점 쓰기)에 A를 지우고 B를 승인한다. B가 발송 기록을 먼저 만든다.
  // 옛 구현은 읽은 기록(B)과 세대가 다르다는 이유만으로 A가 덮어쓰게 했다.
  const orig = s.fake.client.send;
  let fired = false;
  s.fake.client.send = async (cmd) => {
    const touchesRecord = (cmd instanceof commands.GetCommand && String(cmd.input.Key?.pk ?? "").startsWith("BetaInviteSend#"))
      || isSendRecordClaim(cmd);
    if (!fired && touchesRecord) {
      fired = true;
      await replaceWithB(s, a.applicationId);
      const bSend = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
      assert.equal(bSend.status, "sent", "전제: 세대 B가 발송 기록을 만들었다");
    }
    return orig.call(s.fake.client, cmd);
  };
  const aSend = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  s.fake.client.send = orig;
  assert.equal(fired, true, "A가 발송 기록을 읽기 직전에 세대 교체를 실제로 일으켰다");
  assert.equal(aSend.status, "stale_application", "늦게 온 옛 신청 A는 새 기록을 덮지 못하고 옛 작업으로 판정된다");
  assert.equal(s.fake.rawGet(TABLE, { pk: sendRecordPk(s.bId) }).applicationId, s.bId, "발송 기록은 신청 B의 것이다");
  assert.equal(s.sender.calls.length, 1, "발송은 세대 B 한 번뿐이다");
});

test("[발송 키] 같은 이메일이라도 세대마다 발송 멱등 키가 다르다", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-key-a" });
  const aSend = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(aSend.status, "sent", "전제: 세대 A가 발송됐다");
  await replaceWithB(s, a.applicationId);
  const bSend = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(bSend.status, "sent", "세대 B도 발송된다");
  assert.equal(s.sender.calls.length, 2);
  assert.notEqual(s.sender.calls[0].idempotencyKey, s.sender.calls[1].idempotencyKey, "세대가 키에 들어 있다");
  assert.equal(s.sender.calls[1].idempotencyKey.length, 64, "키는 해시 형태를 유지한다");
});

test("[공개 완료 M02] 이전 세대의 공개 완료 요청은 같은 이메일의 새 세대가 이미 가입 완료돼도 성공을 반환하지 않는다", async () => {
  let s;
  let hooked = false;
  const identityPort = {
    async getSignupState() { return "completed"; },
    async findAccountByApplicationId() {
      if (!hooked) {
        hooked = true;
        // A의 완료 확인 뒤 세대 B를 만들고 B를 가입 완료까지 보낸다. 옛 구현은 같은 레코드의 완료 상태를 A의 성공으로 셌다.
        await replaceWithB(s, appRecord(s).applicationId);
        const bIssued = await s.inviteStore.issueInvite({ email: EMAIL });
        const bConsumed = await s.inviteStore.consumeInvite({ token: bIssued.token });
        const bDone = await s.signup.completeSignup({ ticket: bConsumed.signupTicket });
        assert.equal(bDone.ok, true, "전제: 세대 B가 가입 완료됐다");
      }
      return { accountId: ACCOUNT_ID };
    },
  };
  s = setup({ identityPort });
  await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-public-a" });
  const issued = await s.inviteStore.issueInvite({ email: EMAIL });
  const consumed = await s.inviteStore.consumeInvite({ token: issued.token });
  assert.equal(consumed.ok, true, "전제: 세대 A가 가입 티켓을 받았다");
  const r = await s.signup.completeSignup({ ticket: consumed.signupTicket });
  assert.equal(hooked, true, "A의 완료 확인 뒤 세대 교체를 실제로 일으켰다");
  assert.notEqual(r.ok, true, "옛 세대 A의 공개 완료는 성공으로 보고하지 않는다");
  assert.equal(appRecord(s).applicationId, s.bId, "B가 남아 있다");
  assert.equal(appRecord(s).signupState, "signed_up", "B의 가입 완료 상태는 그대로다");
});

test("[운영자 복구 M02] 복구 조건이 실패한 뒤 다른 세대가 가입 완료 상태면 login을 돌려주지 않는다", async () => {
  const s = setup({ identityPort: { async getSignupState() { return "not_started"; }, async findAccountByApplicationId() { return null; } } });
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-gen-op-login" });
  const issued = await s.inviteStore.issueInvite({ email: EMAIL });
  const consumed = await s.inviteStore.consumeInvite({ token: issued.token });
  assert.equal(consumed.ok, true, "전제: 세대 A가 소비됐다");
  let fired = false;
  const orig = s.fake.client.send;
  s.fake.client.send = async (cmd) => {
    // 복구의 재발급 쓰기(세대 A 조건) 직전에 세대를 B로 바꾸고, B를 가입 완료 상태로 둔다.
    if (!fired && isAppWrite(cmd)) {
      fired = true;
      const b = await replaceWithB(s, a.applicationId);
      const row = appRecord(s);
      s.fake.rawPut(TABLE, { ...row, signupState: "signed_up", signupTicketHash: "z".repeat(43), accountId: "acct-other-gen" });
      void b;
    }
    return orig.call(s.fake.client, cmd);
  };
  const r = await s.operator.recoverSignupTicket(OWNER, { email: EMAIL }).then((x) => x, (e) => ({ threw: e.name }));
  s.fake.client.send = orig;
  assert.equal(fired, true, "복구 쓰기 직전에 세대 교체를 실제로 일으켰다");
  assert.notEqual(r.action, "login", "다른 세대의 완료 상태를 이 요청의 로그인으로 돌려주지 않는다");
  assert.notEqual(r.ok, true, "세대 A의 복구는 성공으로 보고하지 않는다");
  assert.equal(appRecord(s).applicationId, s.bId, "B가 남아 있다");
  assert.equal(appRecord(s).accountId, "acct-other-gen", "B의 계정 연결은 그대로다");
});

// 변경(R7 MAJOR-01): 세대 번호 순서 비교를 없앴다. 옛 "새 세대 번호가 더 크다"는 성질은 더 이상 근거가 아니다.
// 신청의 정체는 신청 ID(applicationId)이고, 같은 이메일로 다시 만든 신청은 신청 ID가 달라야 한다.
test("[신청 ID 정체] 신청을 지우고 같은 이메일로 다시 만들면 신청 ID가 달라지고 세대 번호 필드는 쓰지 않는다", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "세대 A" });
  const b = await replaceWithB(s, a.applicationId);
  assert.notEqual(b.applicationId, a.applicationId, "새 신청은 새 신청 ID를 받는다");
  assert.equal(appRecord(s).generation, undefined, "세대 번호 필드를 쓰지 않는다");
});

test("[세대 번호 원자성] 같은 이메일 동시 신청 5건은 신청 레코드 1개만 남기고 세대 번호는 정수다", async () => {
  const s = setup();
  await Promise.all([1, 2, 3, 4, 5].map((i) => s.apps.submitApplication({ email: EMAIL, name: `동시 ${i}` })));
  const apps = s.fake.dump().filter((row) => row.item.pk === applicationPk(EMAIL));
  assert.equal(apps.length, 1, "신청 레코드는 하나다");
  assert.equal(typeof appRecord(s).applicationId, "string", "신청 ID가 하나의 신청 레코드에 붙어 있다");
});

test("[m01] 취소 사유가 섞여도 조건 실패가 있으면 쓰지 않은 것으로 판정하고 재시도하지 않는다", async () => {
  assert.equal(classifyCancellation([{ Code: "TransactionConflict" }, { Code: "ConditionalCheckFailed" }]), "condition");
  assert.equal(classifyCancellation([{ Code: "None" }, { Code: "TransactionConflict" }]), "conflict");
  assert.equal(classifyCancellation([{ Code: "ThrottlingError" }]), "other");
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "사유 혼합" });
  const table = createTable({ client: s.fake.client, commands, tableName: TABLE });
  const before = s.fake.client.calls.filter((n) => n === "TransactWriteCommand").length;
  s.fake.client.txReasonsNext = (items) => items.map((i) => (i.Update ? "ConditionalCheckFailed" : "TransactionConflict"));
  const r = await table.putAndUpdateIf({
    put: { pk: "BetaInviteToken#mix-test", applicationPk: applicationPk(EMAIL), createdAt: 1 },
    pk: applicationPk(EMAIL),
    condition: "attribute_exists(#pk)",
    update: "SET #x = :v",
    names: { "#pk": "pk", "#x": "x" },
    values: { ":v": 1 },
  });
  const calls = s.fake.client.calls.filter((n) => n === "TransactWriteCommand").length - before;
  assert.equal(r, false, "조건 실패가 있으면 쓰지 않은 것으로 본다");
  assert.equal(calls, 1, "조건 실패가 섞이면 재시도하지 않는다");
});
