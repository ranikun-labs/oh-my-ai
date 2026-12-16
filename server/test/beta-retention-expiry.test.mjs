// 보관 기간·대기 신청 만료 시험 (RPL-464 Phase 3).
// 승인 근거: RPL-464 Jira 코멘트 11623·11624(2026-12-16 Owner 결정).
//   - 대기 신청: 최대 30일. 논리 만료는 pendingExpiresAt 기준이며 모든 읽기·승인에서 강제한다.
//   - 거절·미가입 신청과 가입 완료 신청: 결정·가입 뒤 최대 90일.
// DynamoDB TTL은 비동기 삭제다. 논리 만료는 TTL에 기대지 않는다. 물리 파기 기한은 TTL 의존이며 보장하지 않는다.
// fake DynamoDB와 가짜 sender·Identity만 쓴다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createInviteSender } from "../beta/invite-send.mjs";
import { createOperatorEntry } from "../beta/operator-entry.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
import { applicationPk, tokenLookupPk, signupTicketPk } from "../beta/common.mjs";

const TABLE = "beta-retention-expiry-test";
const EMAIL = "retention@example.com";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-retention" });
const DAY = 24 * 60 * 60;
const PENDING_DAYS = 30;
const RETENTION_DAYS = 90;

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const now = () => t;
  const opts = { client: fake.client, commands, tableName: TABLE, now };
  const sender = { calls: [], async sendInvite(args) { sender.calls.push(args); return { messageId: `m-${sender.calls.length}` }; } };
  const apps = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const sendFlow = createInviteSender({ ...opts, inviteStore, sender });
  const entry = createOperatorEntry({ client: fake.client, commands, tableName: TABLE, now, logger: { log: () => {} } });
  return { fake, apps, inviteStore, sendFlow, entry, sender, setTime: (v) => { t = v; }, now: () => t };
}

const appRow = (s) => s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) });
const rowsWithPrefix = (s, prefix) => s.fake.dump().filter((r) => r.table === TABLE && String(r.item.pk).startsWith(prefix));

test("[보관 P3-1] 대기 신청은 생성 시점에 30일 TTL과 대기 만료 시각을 가진다", async () => {
  const s = setup();
  const t0 = s.now();
  await s.apps.submitApplication({ email: EMAIL, name: "대기 신청" });
  const row = appRow(s);
  assert.equal(row.pendingExpiresAt, t0 + PENDING_DAYS * DAY, "대기 만료 시각은 생성 + 30일이다");
  assert.equal(row.ttl, t0 + PENDING_DAYS * DAY, "물리 삭제 후보 TTL도 같은 30일이다(대기 신청에 TTL이 없던 결함)");
});

test("[보관 P3-2] 중복 신청은 대기 만료 시각을 연장하지 않는다", async () => {
  const s = setup();
  const t0 = s.now();
  await s.apps.submitApplication({ email: EMAIL, name: "첫 신청" });
  s.setTime(t0 + 10 * DAY);
  const again = await s.apps.submitApplication({ email: EMAIL, name: "두 번째 신청" });
  assert.equal(again.created, false, "살아 있는 대기 신청은 그대로 돌려준다");
  assert.equal(appRow(s).pendingExpiresAt, t0 + PENDING_DAYS * DAY, "만료 시각이 연장되지 않았다");
});

test("[보관 P3-3] 만료 시각에 도달하면 승인은 조건부 쓰기로 실패하고 신청 상태는 그대로다", async () => {
  const s = setup();
  const t0 = s.now();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "만료 경쟁" });
  s.setTime(t0 + PENDING_DAYS * DAY);
  const r = await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-expired-approve" });
  assert.equal(r.changed, false, "만료된 대기 신청은 승인되지 않는다");
  assert.equal(r.reason, "expired", "거부 사유는 만료다");
  assert.equal(appRow(s).status, "pending", "저장된 상태는 pending 그대로다(부분 쓰기 없음)");
  assert.equal(appRow(s).applicationId, a.applicationId, "신청 ID도 바뀌지 않았다");
  assert.equal(appRow(s).decisionRef, undefined, "승인 근거가 기록되지 않았다");
});

test("[보관 P3-4] 읽기는 만료된 대기 신청을 대기로 보여주지 않는다(논리 만료)", async () => {
  const s = setup();
  const t0 = s.now();
  await s.apps.submitApplication({ email: EMAIL, name: "읽기 만료" });
  s.setTime(t0 + PENDING_DAYS * DAY - 1);
  assert.equal((await s.apps.getApplication({ email: EMAIL })).status, "pending", "만료 직전에는 대기다");
  s.setTime(t0 + PENDING_DAYS * DAY);
  assert.equal((await s.apps.getApplication({ email: EMAIL })).status, "expired", "만료 시각부터는 expired로 읽힌다");
});

test("[보관 P3-5] 만료 뒤 다시 신청하면 새 신청 ID가 생기고 새 30일이 시작한다", async () => {
  const s = setup();
  const t0 = s.now();
  const first = await s.apps.submitApplication({ email: EMAIL, name: "옛 신청" });
  s.setTime(t0 + PENDING_DAYS * DAY + 1);
  const again = await s.apps.submitApplication({ email: EMAIL, name: "새 신청" });
  assert.equal(again.created, true, "만료된 대기 신청 자리에 새 신청을 만든다");
  assert.notEqual(again.applicationId, first.applicationId, "새 신청 ID다");
  assert.equal(appRow(s).pendingExpiresAt, t0 + PENDING_DAYS * DAY + 1 + PENDING_DAYS * DAY, "새 대기 기간은 재신청 시각부터 30일이다");
  assert.equal(appRow(s).name, "새 신청", "이름은 새 신청의 것이다");
});

test("[보관 P3-6] 승인 뒤 토큰 조회 항목은 토큰 만료 시각을 TTL로 가진다(연결 항목 보관 기한)", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "토큰 TTL" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-token-ttl" });
  const issued = await s.inviteStore.issueInvite({ email: EMAIL });
  assert.equal(issued.ok, true, "전제: 발급 성공");
  const links = rowsWithPrefix(s, "BetaInviteToken#");
  assert.equal(links.length, 1, "전제: 토큰 조회 항목 1개");
  assert.equal(links[0].item.ttl, issued.expiresAt, "토큰 조회 항목 TTL은 토큰 만료 시각이다(TTL이 없던 결함)");
});

test("[보관 P3-7] 가입 티켓 연결 항목은 티켓 만료 시각을 TTL로 가진다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "티켓 TTL" });
  await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-ticket-ttl" });
  const issued = await s.inviteStore.issueInvite({ email: EMAIL });
  const consumed = await s.inviteStore.consumeInvite({ token: issued.token });
  assert.equal(consumed.ok, true, "전제: 소비 성공");
  const links = rowsWithPrefix(s, "BetaSignupTicket#");
  assert.equal(links.length, 1, "전제: 가입 티켓 연결 항목 1개");
  assert.equal(links[0].item.ttl, consumed.signupTicketExpiresAt, "티켓 연결 항목 TTL은 티켓 만료 시각이다(TTL이 없던 결함)");
});

test("[보관 P3-8] 삭제된 신청의 지연 승인은 기록을 되살리지 않는다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "삭제 뒤 승인" });
  const del = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId: appRow(s).applicationId }, { awsRequestId: "req-p3-del" });
  assert.deepEqual(del, { ok: true, deleted: true }, "전제: 삭제됨");
  const r = await s.apps.decideApplication({ owner: OWNER, email: EMAIL, decision: "approved", decisionRef: "RPL-464-revive" });
  assert.equal(r.changed, false, "삭제된 신청은 승인되지 않는다");
  assert.equal(appRow(s), undefined, "삭제된 신청 레코드가 다시 생기지 않는다");
});

test("[보관 P3-9] 만료된 대기 신청의 지연 발송은 기록을 만들지 않는다", async () => {
  const s = setup();
  const t0 = s.now();
  await s.apps.submitApplication({ email: EMAIL, name: "만료 뒤 발송" });
  s.setTime(t0 + PENDING_DAYS * DAY);
  const r = await s.sendFlow.sendApprovalInvite({ email: EMAIL });
  assert.notEqual(r.status, "sent", "대기 중인 신청은 발송하지 않는다");
  assert.equal(s.sender.calls.length, 0);
  assert.deepEqual(rowsWithPrefix(s, "BetaInviteSend#"), [], "발송 기록을 만들지 않는다");
});
