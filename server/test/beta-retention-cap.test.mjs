// 승인 신청 90일 보관 상한의 세 발송 경로 검사 (RPL-464 m01). fake DynamoDB와 가짜 sender만 쓴다. 실제 SES·AWS를 호출하지 않는다.
// 계약:
//   - 최초 발급(invite-store issueInvite, sendApprovalInvite), 수동 재발급(operator reissueInvite), 재발송(resendFailedInvite)은
//     결정 시각(decidedAt) + 90일을 넘으면 쓰지 않고 거부한다. 사전 검사뿐 아니라 쓰기 조건에도 같은 상한이 들어간다.
//   - 상한 거부는 소비 여부를 드러내지 않는다(소비된 신청도 reason은 expired).
//   - 권한 근거(미소비 토큰 교체 계약)는 바꾸지 않는다. 상한은 별개의 판단이다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createInviteSender, SendRejectedError, RETENTION_EXPIRED } from "../beta/invite-send.mjs";
import { createOperator } from "../beta/operator.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
import { RETENTION_SECONDS, sendRecordPk, applicationPk } from "../beta/common.mjs";

const OWNER = createOwnerContext({ approvalRef: "RPL-464-m01-retention-cap-test" });
const TABLE = "beta-retention-cap-test";
const EMAIL = "retention-cap@example.com";

// 공유 fake를 직접 쓴다. 베타 쓰기는 SDK 재시도가 꺼진 클라이언트여야 하므로 maxAttempts를 1로 둔다.
function setup({ senderImpl } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  fake.client.config = { maxAttempts: 1 };
  const state = { t: 1_000_000 };
  const now = () => state.t;
  const opts = { client: fake.client, commands, tableName: TABLE, now };
  const apps = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const calls = [];
  const sender = {
    calls,
    async sendInvite(args) {
      calls.push(args);
      if (senderImpl) return senderImpl(args, calls.length);
      return { messageId: `msg-${calls.length}` };
    },
  };
  const sendFlow = createInviteSender({ ...opts, inviteStore, sender });
  const operator = createOperator({ ...opts, identityPort: {} });
  const ready = (async () => {
    const sub = await apps.submitApplication({ email: EMAIL, name: "상한 대상", introduction: "", ageConfirmed: true });
    await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-m01" });
    return sub;
  })();
  return { fake, state, inviteStore, sender, sendFlow, operator, ready };
}

const appRow = (fake) => fake.dump().find((r) => r.item.pk === applicationPk(EMAIL))?.item;
const tokenRows = (fake) => fake.dump().filter((r) => String(r.item.pk).startsWith("BetaInviteToken#"));
const recordOf = (fake, applicationId) => fake.dump().find((r) => r.item.pk === sendRecordPk(applicationId))?.item;

test("(1) 최초 발급: 상한 직전은 허용하고, 상한 시각부터는 거부하며 아무것도 쓰지 않는다", async () => {
  const ok = setup();
  await ok.ready;
  const cap = appRow(ok.fake).decidedAt + RETENTION_SECONDS;
  ok.state.t = cap - 1;
  const issued = await ok.inviteStore.issueInvite({ email: EMAIL });
  assert.equal(issued.ok, true, "상한 1초 전에는 발급된다");

  const s = setup();
  await s.ready;
  const cap2 = appRow(s.fake).decidedAt + RETENTION_SECONDS;
  s.state.t = cap2;
  const late = await s.inviteStore.issueInvite({ email: EMAIL });
  assert.deepEqual(late, { ok: false, reason: "expired" });
  assert.equal(appRow(s.fake).currentTokenHash, undefined, "거부된 발급은 토큰 해시를 남기지 않는다");
  assert.equal(tokenRows(s.fake).length, 0, "거부된 발급은 토큰 조회 항목을 남기지 않는다");
});

test("(2) 발송 흐름의 최초 발송: 상한을 넘으면 발송 기록·토큰·sender 호출이 모두 없다", async () => {
  const s = setup();
  await s.ready;
  s.state.t = appRow(s.fake).decidedAt + RETENTION_SECONDS;
  const r = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.deepEqual(r, { status: RETENTION_EXPIRED });
  assert.equal(s.sender.calls.length, 0, "sender를 부르지 않는다");
  assert.equal(tokenRows(s.fake).length, 0);
  assert.equal(appRow(s.fake).sendClaimedAt, undefined, "선점 시각도 쓰지 않는다");
  assert.equal(s.fake.dump().filter((x) => String(x.item.pk).startsWith("BetaInviteSend#")).length, 0, "발송 기록을 만들지 않는다");
});

test("(3) 수동 재발급: 상한 직전은 허용하고, 상한 시각부터는 거부하며 토큰을 바꾸지 않는다", async () => {
  const s = setup();
  await s.ready;
  const decidedAt = appRow(s.fake).decidedAt;
  await s.inviteStore.issueInvite({ email: EMAIL });
  const before = appRow(s.fake).currentTokenHash;

  s.state.t = decidedAt + RETENTION_SECONDS - 1;
  const ok = await s.operator.reissueInvite(OWNER, { email: EMAIL });
  assert.equal(ok.ok, true, "상한 1초 전에는 재발급된다");
  assert.notEqual(appRow(s.fake).currentTokenHash, before);
  const afterOk = appRow(s.fake).currentTokenHash;

  s.state.t = decidedAt + RETENTION_SECONDS;
  const late = await s.operator.reissueInvite(OWNER, { email: EMAIL });
  assert.deepEqual(late, { ok: false, reason: "expired" });
  assert.equal(appRow(s.fake).currentTokenHash, afterOk, "거부된 재발급은 현재 토큰을 바꾸지 않는다");
});

test("(3a) 수동 재발급: 소비된 신청도 상한 뒤에는 already_consumed가 아니라 expired로 거부한다(소비 상태 비노출)", async () => {
  const s = setup();
  await s.ready;
  const decidedAt = appRow(s.fake).decidedAt;
  const issued = await s.inviteStore.issueInvite({ email: EMAIL });
  const consumed = await s.inviteStore.consumeInvite({ token: issued.token });
  assert.equal(consumed.ok, true, "전제: 발급된 토큰을 소비했다");

  s.state.t = decidedAt + RETENTION_SECONDS;
  const late = await s.operator.reissueInvite(OWNER, { email: EMAIL });
  assert.deepEqual(late, { ok: false, reason: "expired" }, "상한 뒤에는 소비 여부를 밝히지 않는다");
});

test("(4) 재발송: 상한 직전은 허용하고, 상한 시각부터는 거부하며 기록과 토큰을 바꾸지 않는다", async () => {
  const s = setup({ senderImpl: async () => { throw new SendRejectedError("주소 거부"); } });
  const { applicationId } = await s.ready;
  const decidedAt = appRow(s.fake).decidedAt;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(recordOf(s.fake, applicationId).status, "send_failed");

  s.state.t = decidedAt + RETENTION_SECONDS - 1;
  s.sender.calls.length = 0;
  s.sender.sendInvite = async (args) => { s.sender.calls.push(args); return { messageId: "msg-ok" }; };
  const ok = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId });
  assert.equal(ok.status, "sent", "상한 1초 전에는 재발송된다");

  // 상한 뒤: 이미 sent이므로 다시 실패 상태로 만든 뒤 시험한다.
  const s2 = setup({ senderImpl: async () => { throw new SendRejectedError("주소 거부"); } });
  const { applicationId: id2 } = await s2.ready;
  const decidedAt2 = appRow(s2.fake).decidedAt;
  await s2.sendFlow.sendApprovalInvite({ email: EMAIL });
  const tokenBefore = appRow(s2.fake).currentTokenHash;
  s2.state.t = decidedAt2 + RETENTION_SECONDS;
  const late = await s2.sendFlow.resendFailedInvite({ email: EMAIL, applicationId: id2 });
  assert.deepEqual(late, { status: "resend_rejected", reason: "expired" });
  assert.equal(s2.sender.calls.length, 1, "상한 뒤 sender를 부르지 않는다");
  assert.equal(recordOf(s2.fake, id2).status, "send_failed", "거부는 발송 기록을 바꾸지 않는다");
  assert.equal(appRow(s2.fake).currentTokenHash, tokenBefore, "거부는 토큰을 바꾸지 않는다");
});

test("(5) 재발송 경쟁: 사전 검사는 상한 전에 통과했지만 쓰기 직전에 상한을 넘으면 쓰지 않고 거부한다", async () => {
  const s = setup({ senderImpl: async () => { throw new SendRejectedError("주소 거부"); } });
  const { applicationId } = await s.ready;
  const decidedAt = appRow(s.fake).decidedAt;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(s.sender.calls.length, 1);
  const tokenBefore = appRow(s.fake).currentTokenHash;

  // 사전 검사(at)는 상한 1초 전에 읽힌다. 발송 기록을 읽은 뒤(쓰기 직전) 시계가 상한을 넘는다.
  s.state.t = decidedAt + RETENTION_SECONDS - 1;
  const recordPk = sendRecordPk(applicationId);
  let raced = false;
  s.fake.client.hook = async (name, input) => {
    if (!raced && name === "GetCommand" && input.Key?.pk === recordPk) {
      raced = true;
      s.state.t = decidedAt + RETENTION_SECONDS;
    }
  };
  const r = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId });
  s.fake.client.hook = null;

  assert.equal(raced, true, "전제: 쓰기 직전 시계 전진이 실제로 일어났다");
  assert.deepEqual(r, { status: "resend_rejected", reason: "expired" }, "쓰기 조건이 상한을 막아 재발송이 거부된다");
  assert.equal(s.sender.calls.length, 1, "sender를 다시 부르지 않는다");
  assert.equal(recordOf(s.fake, applicationId).status, "send_failed", "발송 기록은 send_failed 그대로다");
  assert.equal(appRow(s.fake).currentTokenHash, tokenBefore, "토큰을 바꾸지 않는다");
  assert.equal(tokenRows(s.fake).length, 1, "새 토큰 조회 항목을 남기지 않는다(최초 실패 때 것 1개뿐)");
});

// R8-m01: 첫 시도가 TransactionConflict로 실패하고, 재시도 직전에 시계가 상한을 넘는 경우.
// 재시도는 쓰기 시점 조건을 다시 만들지 않으므로 옛 하한으로 커밋될 수 있었다. 수정 뒤에는 상한 경로가 재시도하지 않고 실패로 돌려준다.
test("(6) 최초 발급 재시도: 첫 시도 충돌 뒤 재시도 직전에 상한이 지나면 커밋하지 않는다", async () => {
  const s = setup();
  await s.ready;
  const cap = appRow(s.fake).decidedAt + RETENTION_SECONDS;
  s.state.t = cap - 1;
  s.fake.client.txConflictNext = 1;
  let txCalls = 0;
  s.fake.client.hook = async (name) => {
    if (name !== "TransactWriteCommand") return;
    txCalls += 1;
    if (txCalls === 2) s.state.t = cap;
  };
  let res;
  try {
    res = await s.inviteStore.issueInvite({ email: EMAIL });
  } catch (err) {
    res = { threw: err?.name ?? "Error" };
  } finally {
    s.fake.client.hook = null;
  }
  assert.ok(!(res && res.ok === true), "상한이 지난 뒤에는 발급이 성공으로 나가지 않는다");
  assert.equal(appRow(s.fake).currentTokenHash, undefined, "상한 뒤 토큰 해시를 쓰지 않는다");
  assert.equal(tokenRows(s.fake).length, 0, "상한 뒤 토큰 조회 항목을 쓰지 않는다");
});

test("(7) 재발송 재시도: 첫 시도 충돌 뒤 재시도 직전에 상한이 지나면 재발송하지 않는다", async () => {
  const s = setup({ senderImpl: async () => { throw new SendRejectedError("주소 거부"); } });
  const { applicationId } = await s.ready;
  const cap = appRow(s.fake).decidedAt + RETENTION_SECONDS;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  const tokenBefore = appRow(s.fake).currentTokenHash;
  s.state.t = cap - 1;
  s.fake.client.txConflictNext = 1;
  let txCalls = 0;
  s.fake.client.hook = async (name) => {
    if (name !== "TransactWriteCommand") return;
    txCalls += 1;
    if (txCalls === 2) s.state.t = cap;
  };
  let res;
  try {
    res = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId });
  } catch (err) {
    res = { threw: err?.name ?? "Error" };
  } finally {
    s.fake.client.hook = null;
  }
  assert.ok(!(res && res.status === "sent"), "상한이 지난 뒤에는 재발송이 성공으로 나가지 않는다");
  assert.equal(s.sender.calls.length, 1, "sender를 다시 부르지 않는다");
  assert.equal(appRow(s.fake).currentTokenHash, tokenBefore, "상한 뒤 토큰을 바꾸지 않는다");
  assert.equal(recordOf(s.fake, applicationId).status, "send_failed", "발송 기록은 send_failed 그대로다");
});
