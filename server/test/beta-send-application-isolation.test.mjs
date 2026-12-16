// 신청 ID 기준 발송 격리 시험 (RPL-464, 외부 검수 R7 MAJOR-01).
// 결함: 세대 번호가 프로세스 로컬 시간 기반이라 Lambda 인스턴스 사이에서 순서가 뒤집힌다.
//   옛 신청 A의 지연 발송이 새 신청 B의 발송 기록을 "세대 번호가 더 크다"는 이유로 덮어쓴다.
// 수정 방향: 세대 순서 비교를 없애고 신청 ID(applicationId) 일치만으로 판정한다.
//   발송 선점은 "발송 기록 없음 + 현재 신청 ID가 읽은 값과 같고 승인 상태"를 한 트랜잭션으로 확인한다.
// 시험 기준은 행동이다: 발송 호출 횟수, 저장 덤프의 발송 기록, 반환 상태로 판정한다.
// fake DynamoDB와 가짜 sender만 쓴다. AWS와 SES를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createInviteSender } from "../beta/invite-send.mjs";
import { createOperatorEntry } from "../beta/operator-entry.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
import { applicationPk } from "../beta/common.mjs";

const TABLE = "beta-send-isolation-test";
const EMAIL = "send-isolation@example.com";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-send-isolation" });
const SEND_PREFIX = "BetaInviteSend#";

// 다른 Lambda 인스턴스 시뮬레이션: 쿼리 문자열로 모듈을 따로 적재하면 프로세스 로컬 상태가 분리된다.
let instanceSeq = 0;
async function loadStoreInstance() {
  instanceSeq += 1;
  return import(`../beta/application-store.mjs?isolation-instance=${instanceSeq}`);
}

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const now = () => t;
  const opts = { client: fake.client, commands, tableName: TABLE, now };
  const sender = {
    calls: [],
    async sendInvite(args) {
      sender.calls.push(args);
      return { messageId: `msg-isolation-${sender.calls.length}` };
    },
  };
  const apps = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const sendFlow = createInviteSender({ ...opts, inviteStore, sender });
  const entry = createOperatorEntry({ client: fake.client, commands, tableName: TABLE, now, logger: { log: () => {} } });
  return { fake, opts, apps, sender, sendFlow, entry, inviteStore, setTime: (v) => { t = v; } };
}

// 발송 기록 행(저장 덤프). 신청 이메일 원문은 행에 없다.
const sendRows = (s) => s.fake.dump().filter((row) => row.table === TABLE && String(row.item.pk).startsWith(SEND_PREFIX));
const appRow = (s) => s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) });

// 발송 기록을 건드리는 명령인지(단일 Put·Get·Update·Delete 또는 트랜잭션 항목). 키 파생 방식에 기대지 않는다.
function touchesSendRecord(cmd) {
  if (cmd instanceof commands.TransactWriteCommand) {
    return cmd.input.TransactItems.some((op) => {
      const spec = op.Put ?? op.Update ?? op.Delete ?? op.ConditionCheck;
      const pk = op.Put?.Item?.pk ?? spec?.Key?.pk;
      return String(pk ?? "").startsWith(SEND_PREFIX);
    });
  }
  const pk = cmd?.input?.Key?.pk ?? cmd?.input?.Item?.pk;
  return String(pk ?? "").startsWith(SEND_PREFIX);
}

// 첫 발송 기록 접근 직전에 once()를 정확히 한 번 실행한다(옛 작업이 신청을 읽은 뒤 멈춘 상황을 만든다).
function pauseBeforeFirstSendRecordTouch(s, once) {
  const orig = s.fake.client.send;
  const state = { fired: false };
  s.fake.client.send = async (cmd) => {
    if (!state.fired && touchesSendRecord(cmd)) {
      state.fired = true;
      await once();
    }
    return orig.call(s.fake.client, cmd);
  };
  return { fired: () => state.fired, restore: () => { s.fake.client.send = orig; } };
}

// 신청 A를 승인 상태로 만든다. 승인 뒤 A의 신청 ID를 돌려준다.
async function approvedApplication(s, apps = s.apps, ref = "RPL-464-isolation-a") {
  const a = await apps.submitApplication({ email: EMAIL, name: "신청 A" });
  await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: ref });
  return a.applicationId;
}

async function deleteApplication(s, applicationId) {
  const r = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, { awsRequestId: "req-isolation-del" });
  assert.deepEqual(r, { ok: true, deleted: true }, "전제: 옛 신청이 실제로 삭제됐다");
}

// 신청 B를 (다른 인스턴스가) 만들고 승인한다. 인스턴스 시계가 뒤처져 세대 번호가 A보다 작아지는 상황을 만든다.
async function laterApplicationFromLaggingInstance(s, { ref = "RPL-464-isolation-b" } = {}) {
  const other = await loadStoreInstance();
  const laggingApps = other.createApplicationStore({ ...s.opts, now: () => 1_000_000 });
  const b = await laggingApps.submitApplication({ email: EMAIL, name: "신청 B" });
  await laggingApps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: ref });
  return b.applicationId;
}

test("(a) 서로 다른 Lambda 인스턴스의 요청 경쟁: 세대 번호가 역전돼도 옛 신청 A의 지연 발송이 B의 발송 기록을 만들거나 덮지 않는다", async () => {
  const s = setup();
  s.setTime(2_000_000);
  const aId = await approvedApplication(s);
  // A의 발송 작업이 신청을 읽은 뒤 멈춘다. 그 사이 A를 삭제하고, 시계가 뒤처진 다른 인스턴스가 B를 만들어 승인한다.
  let bId;
  const race = pauseBeforeFirstSendRecordTouch(s, async () => {
    await deleteApplication(s, aId);
    bId = await laggingApplicationAfterDelete(s);
  });
  const aSend = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  race.restore();
  assert.equal(race.fired(), true, "경쟁 지점을 실제로 밟았다");
  assert.notEqual(aSend.status, "sent", "옛 신청 A는 성공으로 보고하지 않는다");
  assert.equal(s.sender.calls.length, 0, "옛 신청 A는 메일을 보내지 않는다");
  assert.deepEqual(sendRows(s), [], "옛 신청 A의 지연 작업이 발송 기록을 남기지 않는다");
  // B의 초대는 여전히 정상적으로 나간다(옛 작업이 B 기록을 막거나 실패로 바꾸지 않았다).
  const bSend = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(bSend.status, "sent", "새 신청 B는 발송된다");
  assert.equal(s.sender.calls.length, 1);
  const rows = sendRows(s);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item.applicationId, bId, "발송 기록은 신청 B의 것이다");
});

test("(b) 이전 신청 작업의 지연 재개: 신청 ID를 붙여 실행한 옛 작업은 현재 신청(B)으로 발송하지 않는다", async () => {
  const s = setup();
  const aId = await approvedApplication(s);
  await deleteApplication(s, aId);
  const bId = await laterApplicationFromLaggingInstance(s);
  assert.notEqual(bId, aId, "전제: 신청 ID가 다르다");
  // 옛 작업은 자기 신청 ID(A)를 들고 다시 실행된다. 현재 신청은 B다.
  const r = await s.sendFlow.sendApprovalInvite({ email: EMAIL, applicationId: aId });
  assert.equal(r.status, "stale_application", "옛 신청 ID는 현재 신청과 다르므로 옛 작업으로 판정한다");
  assert.equal(s.sender.calls.length, 0, "B를 대신해 발송하지 않는다");
  assert.deepEqual(sendRows(s), [], "발송 기록을 만들지 않는다");
});

test("(c) 신규 신청 발송 기록 확정 이후 옛 작업 재시도: 옛 작업은 확정된 B의 발송 기록을 바꾸지 못한다", async () => {
  const s = setup();
  s.setTime(2_000_000);
  const aId = await approvedApplication(s);
  let bId;
  const race = pauseBeforeFirstSendRecordTouch(s, async () => {
    await deleteApplication(s, aId);
    bId = await laggingApplicationAfterDelete(s);
    // B의 초대 발송을 끝까지 마쳐 발송 기록을 "sent"로 확정한다.
    const bDone = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
    assert.equal(bDone.status, "sent", "전제: 신청 B의 발송 기록이 확정됐다");
  });
  const aRetry = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  race.restore();
  assert.equal(race.fired(), true, "A의 재시도가 발송 기록에 닿기 전에 B가 확정됐다");
  assert.notEqual(aRetry.status, "sent", "옛 작업 재시도는 성공으로 보고하지 않는다");
  assert.equal(s.sender.calls.length, 1, "발송은 신청 B 한 번뿐이다");
  const rows = sendRows(s);
  assert.equal(rows.length, 1, "발송 기록은 하나다");
  assert.equal(rows[0].item.applicationId, bId, "확정된 B 기록이 그대로 남는다");
  assert.equal(rows[0].item.status, "sent", "B 기록의 상태가 바뀌지 않는다");
});

test("(d) 삭제 이후 기록 재생성: 삭제된 신청의 지연 발송은 발송 기록을 되살리지 않는다", async () => {
  const s = setup();
  const aId = await approvedApplication(s);
  const race = pauseBeforeFirstSendRecordTouch(s, async () => {
    await deleteApplication(s, aId);
  });
  const r = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  race.restore();
  assert.equal(race.fired(), true, "발송 기록 접근 직전에 삭제를 실제로 일으켰다");
  assert.notEqual(r.status, "sent", "삭제된 신청은 성공으로 보고하지 않는다");
  assert.equal(s.sender.calls.length, 0, "삭제된 신청에는 메일을 보내지 않는다");
  assert.equal(appRow(s), undefined, "신청 레코드는 삭제 상태 그대로다");
  assert.deepEqual(sendRows(s), [], "삭제 뒤 발송 기록이 재생성되지 않는다");
});

test("(e) 신청별 멱등성과 다른 신청 기록 보호: 같은 신청 재시도는 한 번만 보내고, 옛 신청 재시도는 새 신청 기록을 바꾸지 않는다", async () => {
  const s = setup();
  s.setTime(2_000_000);
  const aId = await approvedApplication(s);
  const first = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(first.status, "sent", "전제: A가 발송됐다");
  // 가드: 같은 신청의 재시도는 발송 없이 이미 처리됨으로 돌려준다.
  const again = await s.sendFlow.sendApprovalInvite({ email: EMAIL, applicationId: aId });
  assert.equal(again.status, "already_handled", "같은 신청 재시도는 이미 처리됨이다");
  assert.equal(s.sender.calls.length, 1, "같은 신청은 한 번만 보낸다");
  await deleteApplication(s, aId);
  const bId = await laterApplicationFromLaggingInstance(s);
  const bSend = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(bSend.status, "sent", "새 신청 B는 자기 기록으로 발송된다");
  const before = JSON.stringify(sendRows(s));
  // 옛 신청 A의 재시도: B의 확정 기록을 덮거나 바꾸면 안 된다.
  const oldRetry = await s.sendFlow.sendApprovalInvite({ email: EMAIL, applicationId: aId });
  assert.equal(oldRetry.status, "stale_application", "옛 신청 재시도는 옛 작업으로 판정한다");
  assert.equal(JSON.stringify(sendRows(s)), before, "B의 발송 기록은 한 글자도 바뀌지 않는다");
  assert.equal(s.sender.calls.length, 2, "A 한 번, B 한 번이다");
  assert.equal(sendRows(s)[0].item.applicationId, bId);
});

// IAM 경계 시험(platform-infra #88 beta-devai-iam.tf): 운영자 역할은 dynamodb:ConditionCheckItem이 허용되지 않는다.
// 트랜잭션 안의 ConditionCheck 항목은 실제 AWS에서 AccessDenied가 된다. 모의 클라이언트가 같은 방식으로 거부해,
// 이 항목이 다시 들어오면 발송 경로가 실패한다(단위 시험은 IAM을 모델링하지 않으므로 이 시험이 막는다).
test("(IAM) 발송 선점 트랜잭션은 ConditionCheck 항목을 쓰지 않는다(운영자 역할은 ConditionCheckItem 거부)", async () => {
  const s = setup();
  const orig = s.fake.client.send;
  let rejected = 0;
  s.fake.client.send = async (cmd) => {
    if (cmd instanceof commands.TransactWriteCommand && cmd.input.TransactItems.some((op) => op.ConditionCheck)) {
      rejected += 1;
      const err = new Error("not authorized to perform: dynamodb:ConditionCheckItem");
      err.name = "AccessDeniedException";
      throw err;
    }
    return orig.call(s.fake.client, cmd);
  };
  await approvedApplication(s);
  const r = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  s.fake.client.send = orig;
  assert.equal(rejected, 0, "ConditionCheck 항목이 트랜잭션에 없다");
  assert.equal(r.status, "sent", "IAM이 막는 항목 없이 발송 선점이 성공한다");
  assert.equal(s.sender.calls.length, 1);
});

// 삭제 뒤 같은 이메일로 B를 만든다. 시계가 뒤처진 인스턴스를 쓴다.
async function laggingApplicationAfterDelete(s) {
  return laterApplicationFromLaggingInstance(s);
}
