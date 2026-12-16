// 초대 재발송 테스트 (RPL-464 V0.1, Owner 승인 2026-12-16). fake DynamoDB와 가짜 sender만 쓴다. 실제 SES·AWS를 호출하지 않는다.
// 계약: 발송 기록이 send_failed(확실히 미발송)일 때만 운영자가 명시적으로 재발송한다. send_unknown·sent·pending_send는 재발송하지 않는다.
// 같은 발송 기록(신청 ID 기준)을 조건부 전환(send_failed → pending_send)으로 다시 선점한다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands as baseCommands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createInviteSender, SendRejectedError } from "../beta/invite-send.mjs";
import { createOperatorEntry, OPERATOR_ACTIONS } from "../beta/operator-entry.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
import { RETENTION_SECONDS, sendRecordPk } from "../beta/common.mjs";

const OWNER = createOwnerContext({ approvalRef: "RPL-464-resend-test" });
const TABLE = "beta-resend-invite-test";
const EMAIL = "resend-test@example.com";
const DAY = 24 * 60 * 60;

// fake-dynamo는 ScanCommand를 지원하지 않는다. 운영자 목록 시험용으로 같은 입력을 fake 항목 목록으로 흉내 낸다.
class ScanCommand { constructor(input) { this.input = input; } }
const commands = { ...baseCommands, ScanCommand };

// 실패 뒤 재발송 테스트용 환경. t는 테스트가 직접 올릴 수 있는 서버 시각이다.
function setup({ senderImpl } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  const state = { t: 1_000_000 };
  const now = () => state.t;
  const txCommands = [];
  // 트랜잭션 입력을 기록한다(IAM 시험용). 실제 호출은 그대로 fake로 보낸다.
  const client = {
    config: fake.client.config,
    send(cmd) {
      if (cmd instanceof ScanCommand) {
        const v = cmd.input.ExpressionAttributeValues ?? {};
        const rows = fake.dump().filter((r) => r.table === TABLE && String(r.item.pk ?? "").startsWith(v[":p"] ?? ""));
        return Promise.resolve({ Items: rows.filter((r) => (v[":s"] === undefined ? true : r.item.status === v[":s"])).map((r) => r.item) });
      }
      if (cmd.input?.TransactItems) txCommands.push(cmd.input.TransactItems);
      return fake.client.send(cmd);
    },
  };
  const opts = { client, commands, tableName: TABLE, now };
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
  const logs = [];
  const entry = createOperatorEntry({ client, commands, tableName: TABLE, now, logger: { log: (l) => logs.push(l) }, inviteSendFlow: sendFlow });
  const ready = (async () => {
    const sub = await apps.submitApplication({ email: EMAIL, name: "재발송 대상", introduction: "", ageConfirmed: true });
    await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-resend" });
    return sub;
  })();
  return { fake, state, apps, inviteStore, sender, sendFlow, entry, logs, txCommands, ready };
}

const rejectOnce = async (args, n) => {
  if (n === 1) throw new SendRejectedError("주소 거부");
  return { messageId: `msg-${n}` };
};

const sendRecords = (fake) => fake.dump().filter((r) => String(r.item.pk).startsWith("BetaInviteSend#"));
const recordOf = (fake, applicationId) => fake.dump().find((r) => r.item.pk === sendRecordPk(applicationId))?.item;

test("(1) send_failed 뒤 재발송하면 성공하고, 옛 토큰은 무효가 된다", async () => {
  const s = setup({ senderImpl: rejectOnce });
  const { applicationId } = await s.ready;
  const first = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(first.status, "send_failed");
  const oldToken = s.sender.calls[0].token;

  const r = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId });
  assert.equal(r.status, "sent");
  assert.equal(s.sender.calls.length, 2, "재발송은 sender를 정확히 한 번 더 부른다");
  const newToken = s.sender.calls[1].token;
  assert.notEqual(newToken, oldToken);
  const old = await s.inviteStore.inspectInvite({ token: oldToken });
  assert.deepEqual(old, { ok: false, reason: "replaced" }, "옛 토큰은 재발송 뒤 거부된다");
  const fresh = await s.inviteStore.inspectInvite({ token: newToken });
  assert.equal(fresh.ok, true, "새 토큰은 유효하다");
  assert.equal(recordOf(s.fake, applicationId).status, "sent");
});

test("(2) 같은 send_failed 기록에 재발송 두 건이 동시에 와도 sender는 한 번만 호출된다", async () => {
  const s = setup({ senderImpl: rejectOnce });
  const { applicationId } = await s.ready;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(s.sender.calls.length, 1);

  const [a, b] = await Promise.all([
    s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId }),
    s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, ["resend_rejected", "sent"], "한쪽만 성공하고 다른 쪽은 거부된다");
  assert.equal(s.sender.calls.length, 2, "최초 실패 1회 + 재발송 1회, 중복 발송 없음");
  assert.equal(sendRecords(s.fake).length, 1, "발송 기록은 신청마다 하나다");
});

test("(3) send_unknown(발송됐을 수 있음) 뒤에는 재발송을 거부한다", async () => {
  const s = setup({
    senderImpl: async () => { throw new Error("응답 유실"); },
  });
  const { applicationId } = await s.ready;
  const first = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(first.status, "send_unknown");
  const r = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId });
  assert.equal(r.status, "resend_rejected");
  assert.equal(r.sendState, "send_unknown");
  assert.equal(s.sender.calls.length, 1, "send_unknown 뒤 sender를 다시 부르지 않는다");

  const viaOp = await s.entry.handle({ action: "resend-invite", email: EMAIL, applicationId }, { awsRequestId: "req-unknown" });
  assert.equal(viaOp.ok, false);
  assert.equal(s.sender.calls.length, 1);
});

test("(4) 삭제된 신청은 재발송하지 않고 발송 기록을 되살리지 않는다. 만료된 신청도 거부한다", async () => {
  const s = setup({ senderImpl: rejectOnce });
  const { applicationId } = await s.ready;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  const del = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, { awsRequestId: "req-del" });
  assert.equal(del.deleted, true);
  const r = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId });
  assert.equal(r.status, "not_found");
  assert.equal(sendRecords(s.fake).length, 0, "삭제 뒤 발송 기록이 되살아나지 않는다");
  assert.equal(s.sender.calls.length, 1);

  // 만료(b): 승인 신청의 보관 상한(결정 시각 + 90일)이 지난 뒤에는 재발송하지 않고 기록을 바꾸지 않는다.
  const s2 = setup({ senderImpl: rejectOnce });
  const { applicationId: id2 } = await s2.ready;
  await s2.sendFlow.sendApprovalInvite({ email: EMAIL });
  const app = s2.fake.dump().find((x) => x.item.pk.startsWith("BetaApplication#")).item;
  s2.state.t = app.decidedAt + RETENTION_SECONDS;
  const late = await s2.sendFlow.resendFailedInvite({ email: EMAIL, applicationId: id2 });
  assert.deepEqual(late, { status: "resend_rejected", reason: "expired" });
  assert.equal(s2.sender.calls.length, 1, "보관 상한 뒤 sender를 부르지 않는다");
  assert.equal(recordOf(s2.fake, id2).status, "send_failed", "만료 거부는 기록을 바꾸지 않는다");
});

test("(4a) 승인 뒤 대기 신청 30일 만료(pendingExpiresAt)를 지났어도 90일 보관 상한 전이면 재발송이 성공한다", async () => {
  const s = setup({ senderImpl: rejectOnce });
  const { applicationId } = await s.ready;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  const app = s.fake.dump().find((x) => x.item.pk.startsWith("BetaApplication#")).item;
  assert.ok(app.pendingExpiresAt <= app.decidedAt + DAY * 31, "전제: 시험 시각이 pendingExpiresAt 뒤다");
  s.state.t = app.pendingExpiresAt + DAY;
  assert.ok(s.state.t < app.decidedAt + RETENTION_SECONDS, "전제: 시험 시각이 90일 상한 전이다");
  const r = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId });
  assert.equal(r.status, "sent", "대기 신청 만료와 승인 뒤 재발송은 다른 기한이다");
  assert.equal(s.sender.calls.length, 2);
  assert.equal(recordOf(s.fake, applicationId).status, "sent");
});

test("(5) IAM: 재발송 트랜잭션에 ConditionCheck가 없다", async () => {
  const s = setup({ senderImpl: rejectOnce });
  const { applicationId } = await s.ready;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  s.txCommands.length = 0;
  const r = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId });
  assert.equal(r.status, "sent");
  assert.ok(s.txCommands.length >= 1, "재발송은 트랜잭션 쓰기를 쓴다");
  for (const items of s.txCommands) {
    for (const it of items) {
      assert.equal("ConditionCheck" in it, false, "ConditionCheck를 쓰지 않는다(운영자 역할 IAM 거부)");
    }
  }
});

test("(6) 운영자 응답과 목록은 실패를 성공으로 보이지 않게 보여주고, 개인정보와 토큰 원문을 싣지 않는다", async () => {
  const s = setup({ senderImpl: async () => { throw new SendRejectedError("주소 거부"); } });
  const { applicationId } = await s.ready;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });

  const list = await s.entry.handle({ action: "list" }, { awsRequestId: "req-list" });
  const row = list.items.find((x) => x.applicationId === applicationId);
  assert.ok(row, "목록에 신청이 있다");
  assert.equal(row.sendState, "send_failed", "목록에 발송 실패가 보인다");

  const r = await s.entry.handle({ action: "resend-invite", email: EMAIL, applicationId }, { awsRequestId: "req-resend" });
  assert.equal(r.ok, false, "재발송이 다시 실패하면 성공으로 응답하지 않는다");
  assert.equal(r.reason, "send_failed");

  const text = JSON.stringify([list, r]);
  assert.equal(/resend-test@example\.com/.test(text), false, "이메일 원문이 없다");
  assert.equal(/재발송 대상/.test(text), false, "이름이 없다");
  assert.equal(/"token"/.test(text), false, "실패 응답에 토큰이 없다");
  assert.equal(/"token"/.test(JSON.stringify(r)), false);
});

test("(7) 이전 신청 세대의 재발송은 새 신청을 건드리지 않는다", async () => {
  const s = setup({ senderImpl: rejectOnce });
  const { applicationId: oldId } = await s.ready;
  await s.sendFlow.sendApprovalInvite({ email: EMAIL, applicationId: oldId });
  // 옛 신청 삭제 후 같은 이메일로 새 신청이 승인되었다.
  await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId: oldId }, { awsRequestId: "req-old-del" });
  await s.apps.submitApplication({ email: EMAIL, name: "새 신청", introduction: "", ageConfirmed: true });
  const newId = s.fake.dump().find((x) => x.item.pk.startsWith("BetaApplication#")).item.applicationId;
  await s.entry.handle({ action: "approve", email: EMAIL, decisionRef: "RPL-464-regen" }, { awsRequestId: "req-approve" });

  const stale = await s.sendFlow.resendFailedInvite({ email: EMAIL, applicationId: oldId });
  assert.equal(stale.status, "stale_application");
  assert.equal(s.sender.calls.length, 1, "옛 세대 재발송은 sender를 부르지 않는다");
  assert.equal(recordOf(s.fake, newId), undefined, "새 신청의 발송 기록을 만들지 않는다");
});

test("운영자 동작 목록에 resend-invite가 추가된다", () => {
  assert.equal(OPERATOR_ACTIONS.includes("resend-invite"), true);
});
