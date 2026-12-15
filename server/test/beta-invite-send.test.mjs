// 베타 초대 발송 멱등 테스트 (RPL-464). fake DynamoDB와 가짜 sender만 쓴다. 실제 SES는 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createInviteSender, SendRejectedError } from "../beta/invite-send.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-send-test";
const EMAIL = "send-test@example.com";

function setup({ approve = true, senderImpl } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const calls = [];
  const sender = {
    calls,
    async sendInvite(args) {
      calls.push(args);
      if (senderImpl) return senderImpl(args, calls.length);
      return { messageId: "msg-test-1" };
    },
  };
  const sendFlow = createInviteSender({ ...opts, inviteStore, sender });
  const ready = (async () => {
    await apps.submitApplication({ email: EMAIL, name: "발송 대상", introduction: "" });
    if (approve) await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-send" });
  })();
  return { fake, apps, inviteStore, sender, sendFlow, ready };
}

// 테스트 중 로그·표준 출력에 찍힌 문자열을 모두 모은다.
async function captureOutput(fn) {
  const chunks = [];
  const saved = {};
  for (const m of ["log", "info", "warn", "error", "debug"]) {
    saved[m] = console[m];
    console[m] = (...a) => chunks.push(a.map(String).join(" "));
  }
  const savedOut = process.stdout.write;
  const savedErr = process.stderr.write;
  process.stdout.write = (s) => { chunks.push(String(s)); return true; };
  process.stderr.write = (s) => { chunks.push(String(s)); return true; };
  try {
    return { result: await fn(), text: chunks.join("\n") };
  } finally {
    for (const m of Object.keys(saved)) console[m] = saved[m];
    process.stdout.write = savedOut;
    process.stderr.write = savedErr;
  }
}

test("같은 승인 요청이 2번 와도 초대 발송은 1회다", async () => {
  // setup에서는 승인하지 않고, 아래에서 승인 요청을 직접 두 번 보낸다.
  const { apps, sendFlow, sender, ready } = setup({ approve: false });
  await ready;
  // 승인 요청 2회: 전이는 한 번만 일어난다.
  const a1 = await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-send" });
  const a2 = await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-send" });
  assert.equal(a1.changed, true);
  assert.equal(a2.changed, false);
  // 발송 요청 2회
  const s1 = await sendFlow.sendApprovalInvite({ email: EMAIL });
  const s2 = await sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(s1.status, "sent");
  assert.equal(s2.status, "already_handled");
  assert.equal(s2.sendState, "sent");
  assert.equal(sender.calls.length, 1, "sender는 한 번만 호출된다");
});

test("발송된 토큰은 sender가 받은 원문이며 저장된 해시로 소비된다", async () => {
  const { sendFlow, sender, inviteStore, ready } = setup();
  await ready;
  await sendFlow.sendApprovalInvite({ email: EMAIL });
  const { token } = sender.calls[0];
  assert.equal(sender.calls[0].to, EMAIL);
  assert.equal(sender.calls[0].idempotencyKey.length, 64, "idempotency 키는 해시다");
  const consumed = await inviteStore.consumeInvite({ token });
  assert.equal(consumed.ok, true, "sender가 받은 토큰으로 소비 가능");
});

test("send_unknown은 자동으로 다시 보내지 않는다", async () => {
  const { sendFlow, sender, ready, fake } = setup({
    senderImpl: async () => { const e = new Error("socket timeout"); e.name = "TimeoutError"; throw e; },
  });
  await ready;
  const first = await sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(first.status, "send_unknown");
  const second = await sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(second.status, "already_handled");
  assert.equal(second.sendState, "send_unknown");
  assert.equal(sender.calls.length, 1, "send_unknown 뒤 재발송 호출이 없다");
  const rec = fake.dump().find((r) => r.item.status === "send_unknown");
  assert.ok(rec, "발송 기록은 send_unknown으로 남는다");
});

test("send_failed(확실히 미발송)도 자동 재발송하지 않는다", async () => {
  const { sendFlow, sender, ready } = setup({
    senderImpl: async () => { throw new SendRejectedError("주소 거부"); },
  });
  await ready;
  const first = await sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(first.status, "send_failed");
  const second = await sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(second.status, "already_handled");
  assert.equal(second.sendState, "send_failed");
  assert.equal(sender.calls.length, 1);
});

test("미승인 신청은 발송 기록도 sender 호출도 만들지 않는다", async () => {
  const { sendFlow, sender, fake, ready } = setup({ approve: false });
  await ready;
  const r = await sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(r.status, "not_approved");
  assert.equal(sender.calls.length, 0);
  assert.equal(fake.dump().some((row) => row.item.status === "pending_send"), false);
});

test("이미 수동 발급된 신청은 토큰 원문을 얻을 수 없어 send_failed로 남고 발송하지 않는다", async () => {
  const { sendFlow, inviteStore, sender, ready } = setup();
  await ready;
  await inviteStore.issueInvite({ email: EMAIL });
  const r = await sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.equal(r.status, "send_failed");
  assert.equal(r.reason, "already_issued");
  assert.equal(sender.calls.length, 0);
});

test("토큰 원문은 저장 덤프·반환값·로그/표준출력 어디에도 남지 않는다", async () => {
  const { sendFlow, sender, fake, ready } = setup({
    senderImpl: async (args) => {
      // sender 내부에서 로그를 찍는 실수를 가정해도 원문이 있는 경로만 sender에 한정된다는 점을 확인하기 위해
      // 여기서는 로그를 찍지 않는다. 모듈 자체의 출력만 검사한다.
      return { messageId: `m-${args.idempotencyKey.slice(0, 8)}` };
    },
  });
  await ready;
  const { result, text } = await captureOutput(async () => {
    const r1 = await sendFlow.sendApprovalInvite({ email: EMAIL });
    const r2 = await sendFlow.sendApprovalInvite({ email: EMAIL });
    return [r1, r2];
  });
  const token = sender.calls[0].token;
  assert.equal(JSON.stringify(result).includes(token), false, "반환값에 원문 없음");
  assert.equal(text.includes(token), false, "로그·표준출력에 원문 없음");
  assert.equal(JSON.stringify(fake.dump()).includes(token), false, "저장 덤프에 원문 없음");
});

test("오류 경로(send_unknown·send_failed)의 반환과 기록에도 토큰 원문과 오류 메시지가 없다", async () => {
  const secretish = "x".repeat(43);
  const { sendFlow, fake, ready } = setup({
    senderImpl: async () => {
      const e = new Error(`mail body contains ${secretish}`);
      e.name = "SesThrottle";
      throw e;
    },
  });
  await ready;
  const { result, text } = await captureOutput(() => sendFlow.sendApprovalInvite({ email: EMAIL }));
  assert.equal(result.status, "send_unknown");
  assert.equal(JSON.stringify(result).includes(secretish), false);
  assert.equal(text.includes(secretish), false);
  assert.equal(JSON.stringify(fake.dump()).includes(secretish), false, "오류 메시지 원문을 저장하지 않는다");
  const rec = fake.dump().find((r) => r.item.status === "send_unknown");
  assert.equal(rec.item.reason, "SesThrottle", "오류 이름만 짧게 남긴다");
});
