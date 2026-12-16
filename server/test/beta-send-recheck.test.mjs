// 발송 직전 재확인 시험 (RPL-464 Phase 4, 설계 ses-minimal-design.md 2.5 S-3). 기존 모듈만 쓴다.
// 실제 SES를 호출하지 않는다. 가짜 발송기만 쓴다.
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

const TABLE = "beta-send-recheck-test";
const EMAIL = "recheck@example.com";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-recheck" });

test("발급 뒤 발송 직전에 삭제되면 발송기를 부르지 않고 send_failed(deleted)로 남긴다", async () => {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const now = () => t;
  const opts = { client: fake.client, commands, tableName: TABLE, now };
  const apps = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const calls = [];
  const sender = { async sendInvite(args) { calls.push(args); return { messageId: "m-recheck" }; } };
  const sendFlow = createInviteSender({ ...opts, inviteStore, sender });
  const entry = createOperatorEntry({ client: fake.client, commands, tableName: TABLE, now, logger: { log: () => {} } });
  const a = await apps.submitApplication({ email: EMAIL, name: "재확인" });
  await apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-recheck-approve" });
  // 토큰 발급 트랜잭션이 끝난 뒤, 발송기 호출 전의 첫 명령에서 신청을 삭제한다.
  let issued = false;
  let fired = false;
  const orig = fake.client.send;
  fake.client.send = async (cmd) => {
    if (issued && !fired) {
      fired = true;
      const del = await entry.handle({ action: "delete-request", email: EMAIL, applicationId: a.applicationId }, { awsRequestId: "req-recheck-del" });
      assert.deepEqual(del, { ok: true, deleted: true }, "전제: 발송 직전 삭제");
    }
    const out = await orig.call(fake.client, cmd);
    if (cmd instanceof commands.TransactWriteCommand && cmd.input.TransactItems.some((op) => String(op.Put?.Item?.pk ?? "").startsWith("BetaInviteToken#"))) issued = true;
    return out;
  };
  const r = await sendFlow.sendApprovalInvite({ email: EMAIL });
  fake.client.send = orig;
  assert.equal(fired, true, "발급 뒤 발송 전에 삭제를 실제로 일으켰다");
  assert.equal(calls.length, 0, "삭제된 신청에는 메일을 보내지 않는다(죽은 링크 메일 방지)");
  assert.equal(r.status, "send_failed");
  assert.equal(r.reason, "deleted");
  assert.equal(fake.rawGet(TABLE, { pk: applicationPk(EMAIL) }), undefined, "신청은 삭제 상태 그대로다");
});
