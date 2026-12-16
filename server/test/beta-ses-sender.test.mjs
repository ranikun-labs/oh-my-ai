// 초대 메일 SES 발송 시험 (RPL-464 Phase 4). 설계: ses-minimal-design.md 2장·4장.
// 실제 SES를 호출하지 않는다. SendEmail 명령을 기록하는 가짜 클라이언트만 쓴다.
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
import { createSesSender, encodeDisplayName } from "../beta/ses-sender.mjs";
import { renderInviteMail } from "../beta/mail-templates.mjs";

const TABLE = "beta-ses-sender-test";
const EMAIL = "ses-invite@example.com";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-ses" });
const BASE = "https://invite.example.invalid/invite";
const SENDER_OPTS = {
  fromAddress: "invite@notify.ranikunlabs.com",
  fromDisplayName: "Ranikun Labs · Dev AI",
  configurationSet: "beta-invite-set",
  replyTo: "support@ranikunlabs.com",
  inviteBaseUrl: BASE,
  serviceName: "Dev AI MCP",
  supportContact: "support@ranikunlabs.com",
};

class SendEmailCommand { constructor(input) { this.input = input; } }

// 가짜 SES 클라이언트. 호출 기록만 남기고 실제 네트워크를 쓰지 않는다. maxAttempts는 SDK 재시도 설정 판독용이다.
function stubSes({ impl, maxAttempts = 1 } = {}) {
  const calls = [];
  return {
    calls,
    client: {
      config: { maxAttempts },
      async send(cmd) {
        calls.push(cmd.input);
        if (impl) return impl(cmd.input);
        return { MessageId: `ses-msg-${calls.length}` };
      },
    },
  };
}

function setup({ ses }) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const now = () => t;
  const opts = { client: fake.client, commands, tableName: TABLE, now };
  const apps = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const sender = createSesSender({ client: ses.client, SendEmailCommand, ...SENDER_OPTS });
  const sendFlow = createInviteSender({ ...opts, inviteStore, sender });
  const entry = createOperatorEntry({ client: fake.client, commands, tableName: TABLE, now, logger: { log: () => {} } });
  return { fake, apps, inviteStore, sendFlow, entry, ses };
}

async function approve(s) {
  const a = await s.apps.submitApplication({ email: EMAIL, name: "발송 대상" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-ses-approve" });
  return a.applicationId;
}

// 출력(표준출력·표준오류·콘솔)을 모두 모은다.
async function captureOutput(fn) {
  const chunks = [];
  const saved = {};
  for (const m of ["log", "info", "warn", "error", "debug"]) {
    saved[m] = console[m];
    console[m] = (...a) => chunks.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  }
  const savedOut = process.stdout.write;
  const savedErr = process.stderr.write;
  process.stdout.write = (c) => { chunks.push(String(c)); return true; };
  process.stderr.write = (c) => { chunks.push(String(c)); return true; };
  try {
    return { result: await fn(), text: chunks.join("\n") };
  } finally {
    for (const m of Object.keys(saved)) console[m] = saved[m];
    process.stdout.write = savedOut;
    process.stderr.write = savedErr;
  }
}

test("[SES] 승인 1건은 SendEmail을 정확히 1회 호출하고 발송 기록에 메시지 ID를 남긴다", async () => {
  const ses = stubSes();
  const s = setup({ ses });
  await approve(s);
  const r = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(r.status, "sent");
  assert.equal(ses.calls.length, 1, "SendEmail은 한 번이다");
  assert.deepEqual(ses.calls[0].Destination.ToAddresses, [EMAIL], "수신자는 신청 이메일 하나다");
  assert.equal(ses.calls[0].FromEmailAddress, `${encodeDisplayName(SENDER_OPTS.fromDisplayName)} <${SENDER_OPTS.fromAddress}>`, "발신 표시 이름은 RFC 2047로 인코딩하고 주소는 설정값이다");
  assert.equal(ses.calls[0].ConfigurationSetName, SENDER_OPTS.configurationSet, "구성 세트는 고정값이다");
  assert.deepEqual(ses.calls[0].EmailTags, [{ Name: "ses_notify", Value: "beta-invite" }], "태그에 주소·신청 ID가 없다");
  const rec = s.fake.dump().find((row) => String(row.item.pk).startsWith("BetaInviteSend#"));
  assert.equal(rec.item.status, "sent");
  assert.equal(rec.item.messageId, "ses-msg-1", "메시지 ID를 저장한다");
});

// FAIL→PASS(m02): 이전 코드는 비ASCII 표시 이름을 따옴표 안에 그대로 넣었다. 지금은 RFC 2047 encoded-word로 쓴다.
test("[SES] 발신 표시 이름(비ASCII)은 RFC 2047 encoded-word로 인코딩되고 주소는 고정 주소로 남는다", async () => {
  const ses = stubSes();
  const s = setup({ ses });
  await approve(s);
  await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  const from = ses.calls[0].FromEmailAddress;
  const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?= </.exec(from);
  assert.ok(m, "표시 이름이 encoded-word 형식이다");
  assert.equal(Buffer.from(m[1], "base64").toString("utf8"), SENDER_OPTS.fromDisplayName, "디코딩하면 설정한 표시 이름과 같다");
  assert.equal(from.includes('"'), false, "encoded-word는 따옴표로 감싸지 않는다");
  assert.equal(/[\r\n]/.test(from), false, "발신 값에 줄바꿈이 없다(헤더 주입 방지)");
  assert.equal(from.endsWith(`<${SENDER_OPTS.fromAddress}>`), true, "주소는 고정 값이다(IAM ses:FromAddress 고정과 같은 주소)");
  assert.equal(ses.calls[0].ReplyToAddresses[0], "support@ranikunlabs.com", "Reply-To는 설정값이다");
});

test("[SES] 같은 신청의 재호출은 SendEmail을 다시 부르지 않는다(신청 ID 멱등)", async () => {
  const ses = stubSes();
  const s = setup({ ses });
  const aId = await approve(s);
  await s.sendFlow.sendApprovalInvite({ email: EMAIL, applicationId: aId });
  const again = await s.sendFlow.sendApprovalInvite({ email: EMAIL, applicationId: aId });
  assert.equal(again.status, "already_handled");
  assert.equal(ses.calls.length, 1, "두 번째 호출은 메일을 보내지 않는다");
});

test("[SES] MessageRejected는 확실히 나가지 않은 것이므로 send_failed이고 재호출해도 다시 보내지 않는다", async () => {
  const ses = stubSes({ impl: async () => { const e = new Error("rejected"); e.name = "MessageRejected"; throw e; } });
  const s = setup({ ses });
  await approve(s);
  const first = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(first.status, "send_failed", "거부는 실패로 기록한다(거짓 성공 없음)");
  const second = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(second.status, "already_handled");
  assert.equal(second.sendState, "send_failed");
  assert.equal(ses.calls.length, 1, "자동 재발송 없음");
});

test("[SES] 타임아웃 같은 결과 불명 오류는 send_unknown이고 자동 재발송하지 않는다", async () => {
  const ses = stubSes({ impl: async () => { const e = new Error("socket hang up"); e.name = "TimeoutError"; throw e; } });
  const s = setup({ ses });
  await approve(s);
  const first = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(first.status, "send_unknown", "결과를 모르면 성공으로도 실패로도 단정하지 않는다");
  const second = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(second.status, "already_handled");
  assert.equal(ses.calls.length, 1);
});

test("[SES] SDK 재시도가 켜진 클라이언트는 SendEmail 전에 거부한다(중복 발송 방지)", async () => {
  const ses = stubSes({ maxAttempts: 3 });
  const s = setup({ ses });
  await approve(s);
  const r = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(ses.calls.length, 0, "재시도가 켜진 클라이언트로는 메일을 보내지 않는다");
  assert.equal(r.status, "send_failed", "호출 전 거부는 확실히 미발송이므로 실패로 기록한다");
});

test("[SES] 메일 본문은 입력된 치환 값만 쓰고 링크 토큰은 fragment에만 있다", async () => {
  const mail = renderInviteMail({
    inviteUrl: `${BASE}#t=TOKEN123`,
    expiresHours: 72,
    serviceName: SENDER_OPTS.serviceName,
    supportContact: SENDER_OPTS.supportContact,
  });
  assert.ok(mail.text.includes(`${BASE}#t=TOKEN123`), "링크는 설정된 기준 URL과 fragment 토큰을 가진다");
  assert.equal(mail.text.includes(EMAIL), false, "본문에 수신 주소를 넣지 않는다");
  assert.equal(/[\r\n]/.test(mail.subject), false, "제목에 줄바꿈이 없다(헤더 주입 방지)");
  assert.throws(() => renderInviteMail({ inviteUrl: "http://evil.example/x#t=1", expiresHours: 72, serviceName: "s", supportContact: "c" }), /https/, "https 기준 URL만 허용");
  assert.throws(() => renderInviteMail({ inviteUrl: `${BASE}#t=1`, expiresHours: 72, serviceName: "a\r\nBcc: x@y", supportContact: "c" }), /제목|줄바꿈/, "서비스 이름의 줄바꿈을 거부한다");
});

test("[SES] 발송 과정의 로그·표준출력에는 이메일 주소와 토큰이 없다", async () => {
  const ses = stubSes();
  const s = setup({ ses });
  await approve(s);
  const { result, text } = await captureOutput(() => s.sendFlow.sendApprovalInvite({ email: EMAIL }));
  assert.equal(result.status, "sent");
  const token = ses.calls[0].Content.Simple.Body.Text.Data.match(/#t=([A-Za-z0-9_-]+)/)[1];
  assert.equal(text.includes(EMAIL), false, "로그에 이메일이 없다");
  assert.equal(text.includes(token), false, "로그에 토큰이 없다");
  assert.equal(JSON.stringify(s.fake.dump()).includes(token), false, "저장 항목에 토큰 원문이 없다");
});
