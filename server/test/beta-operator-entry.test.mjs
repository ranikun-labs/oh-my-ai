// 운영자 진입점 테스트와 경계 정적 시험 (RPL-464, Owner 결정 2026-12-15). fake DynamoDB만 쓴다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeDynamo, commands as baseCommands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createOperatorEntry, OPERATOR_ACTIONS } from "../beta/operator-entry.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { hashInviteToken } from "../beta/invite-token.mjs";
import { applicationPk, tokenLookupPk } from "../beta/common.mjs";

const TABLE = "beta-operator-entry-test";
const EMAIL = "entry-user@example.com";
const PLAIN_EMAIL_RE = /entry-user@example\.com|@example\.com/;

// 테스트용 Scan 명령. fake-dynamo는 ScanCommand를 지원하지 않으므로, 같은 입력을 fake 항목 목록으로 흉내 낸다.
class ScanCommand { constructor(input) { this.input = input; } }
const commands = { ...baseCommands, ScanCommand };

function scanOver(fake) {
  return async (cmd) => {
    const { FilterExpression, ExpressionAttributeValues: v = {} } = cmd.input;
    const rows = fake.dump().filter((r) => r.table === TABLE && String(r.item.pk ?? "").startsWith(v[":p"] ?? ""));
    const filtered = rows.filter((r) => (v[":s"] === undefined ? true : r.item.status === v[":s"]));
    if (FilterExpression === undefined) throw new Error("scan filter missing");
    return { Items: filtered.map((r) => r.item) };
  };
}

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const logs = [];
  const client = { send: (cmd) => (cmd instanceof ScanCommand ? scanOver(fake)(cmd) : fake.client.send(cmd)), config: fake.client.config };
  const entry = createOperatorEntry({ client, commands, tableName: TABLE, now: () => t, logger: { log: (line) => logs.push(line) } });
  const apps = createApplicationStore({ ...opts, client });
  const invites = createInviteStore({ ...opts, client });
  const ctx = (id = "req-1") => ({ awsRequestId: id });
  return { fake, entry, apps, invites, client, logs, ctx, setTime: (v) => { t = v; } };
}

const dumpText = (fake) => JSON.stringify(fake.dump());
// 결정 요청은 신청 ID를 함께 보낸다(D475-R8-M01). 저장된 신청의 ID를 읽는다.
const appId = (s) => s.fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item.applicationId;

test("허용되지 않은 동작은 쓰기 없이 거부한다", async () => {
  const s = setup();
  const before = dumpText(s.fake);
  const r = await s.entry.handle({ action: "drop-table" }, s.ctx());
  assert.deepEqual(r, { ok: false, reason: "unknown_action" });
  assert.equal(dumpText(s.fake), before);
  assert.deepEqual(OPERATOR_ACTIONS, ["list", "approve", "reject", "reissue", "delete-request", "resend-invite"]);
});

test("payload의 isOwner·role·accountId는 인증 근거로 쓰지 않는다(무시한다)", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  // 플래그가 false여도, 같은 동작이 같은 결과를 낸다. 인증은 IAM 도달 자체다.
  const r = await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-entry", isOwner: false, role: "viewer", accountId: "acct-x" }, s.ctx());
  assert.equal(r.ok, true);
  assert.equal(r.status, "approved");
});

test("승인은 같은 결정이 다시 와도 멱등이고, 반대 결정은 already_decided로 거부한다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  const first = await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-entry" }, s.ctx());
  const again = await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-entry" }, s.ctx());
  const flip = await s.entry.handle({ action: "reject", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-entry" }, s.ctx());
  assert.equal(first.changed, true);
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(flip.ok, false);
  assert.equal(flip.reason, "already_decided");
  assert.equal(flip.status, "approved");
});

test("같은 결정 상태라도 결정 근거가 다르면 멱등 성공이 아니라 already_decided로 거부한다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-ref-A" }, s.ctx());
  const other = await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-ref-B" }, s.ctx());
  assert.equal(other.ok, false);
  assert.equal(other.reason, "already_decided");
  assert.equal(other.status, "approved");
});

test("연결 항목이 다른 신청 것이면 아무것도 지우지 않는다(조건부 트랜잭션 전체 취소)", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-link" }, s.ctx());
  const issued = await s.invites.issueInvite({ email: EMAIL });
  const { applicationId } = s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) });
  // 연결 항목을 다른 신청 포인터로 바꿔 둔다(손상 상황 가정).
  s.fake.rawPut(TABLE, { pk: tokenLookupPk(hashInviteToken(issued.token)), applicationPk: "BetaApplication#other", createdAt: 1 });
  const before = dumpText(s.fake);
  const r = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx());
  assert.equal(r.deleted, false);
  assert.equal(dumpText(s.fake), before, "아무것도 지우지 않았다");
});

test("없는 신청에 대한 승인·거절은 not_found이고 쓰지 않는다", async () => {
  const s = setup();
  const r = await s.entry.handle({ action: "approve", email: "nobody@example.com", applicationId: "no-such-id", decisionRef: "RPL-464-x" }, s.ctx());
  assert.deepEqual(r, { ok: false, reason: "not_found" });
});

test("결정 근거(decisionRef)가 없으면 invalid_input으로 거부한다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  const r = await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s) }, s.ctx());
  assert.equal(r.ok, false);
  assert.equal(r.reason, "invalid_input");
});

test("목록은 상태로 거르고 개인정보(이메일·이름)를 싣지 않는다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.apps.submitApplication({ email: "second@example.com", name: "둘째" });
  await s.apps.decideApplication({ owner: (await import("../beta/owner-context.mjs")).createOwnerContext({ approvalRef: "RPL-464-list" }), email: EMAIL, decision: "approved", decisionRef: "RPL-464-list" });
  const all = await s.entry.handle({ action: "list" }, s.ctx());
  assert.equal(all.ok, true);
  assert.equal(all.items.length, 2);
  const pending = await s.entry.handle({ action: "list", status: "pending" }, s.ctx());
  assert.equal(pending.items.length, 1);
  assert.equal(JSON.stringify(all).match(PLAIN_EMAIL_RE), null, "목록 응답에 이메일이 없다");
  assert.equal(JSON.stringify(all).includes("엔트리"), false, "목록 응답에 이름이 없다");
});

test("재발급은 이전 토큰을 무효로 하고, 새 토큰은 응답으로만 나간다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-re" }, s.ctx());
  const issued = await s.invites.issueInvite({ email: EMAIL });
  const r = await s.entry.handle({ action: "reissue", email: EMAIL }, s.ctx("req-re"));
  assert.equal(r.ok, true);
  assert.equal(typeof r.token, "string");
  assert.notEqual(r.token, issued.token);
  assert.equal(r.inviteGen, 2);
  const old = await s.invites.inspectInvite({ token: issued.token });
  assert.equal(old.ok, false);
  assert.equal(old.reason, "replaced");
  assert.equal(s.fake.dump().some((row) => JSON.stringify(row).includes(r.token)), false, "토큰 원문은 저장하지 않는다");
  assert.equal(hashInviteToken(r.token).length > 0, true);
});

test("삭제 요청은 신청과 연결 항목을 지우고, 다시 요청하면 not_found로 멱등이다", async () => {
  const s = setup();
  const { applicationId } = await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-del" }, s.ctx());
  await s.invites.issueInvite({ email: EMAIL });
  const first = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx());
  assert.deepEqual(first, { ok: true, deleted: true });
  assert.equal(s.fake.dump().filter((r) => r.table === TABLE && String(r.item.pk ?? "").startsWith("BetaApplication#")).length, 0);
  const second = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx());
  assert.deepEqual(second, { ok: true, deleted: false, reason: "not_found" });
});

test("삭제 요청은 applicationId가 없으면 invalid_input으로 거부하고 아무것도 지우지 않는다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  const before = dumpText(s.fake);
  const r = await s.entry.handle({ action: "delete-request", email: EMAIL }, s.ctx());
  assert.deepEqual(r, { ok: false, reason: "invalid_input" });
  assert.equal(dumpText(s.fake), before);
});

test("옛 applicationId로 보낸 늦은 삭제는 같은 이메일의 새 신청을 지우지 않는다", async () => {
  const s = setup();
  const old = await s.apps.submitApplication({ email: EMAIL, name: "옛 신청" });
  const first = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId: old.applicationId }, s.ctx());
  assert.deepEqual(first, { ok: true, deleted: true });
  const fresh = await s.apps.submitApplication({ email: EMAIL, name: "새 신청" });
  assert.notEqual(fresh.applicationId, old.applicationId);
  const late = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId: old.applicationId }, s.ctx("req-late"));
  assert.deepEqual(late, { ok: true, deleted: false, reason: "mismatch" });
  const left = s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) });
  assert.equal(left?.applicationId, fresh.applicationId, "새 신청이 살아 있다");
});

test("삭제와 새 신청이 경쟁해도(조건 확인 직전에 교체) 새 신청은 살아남는다", async () => {
  const s = setup();
  const old = await s.apps.submitApplication({ email: EMAIL, name: "옛 신청" });
  // 늦은 삭제가 신청을 읽은 뒤(조건부 쓰기 직전) 다른 요청이 옛 신청을 지우고 새 신청을 만든다.
  const origSend = s.client.send;
  let raced = false;
  let fresh;
  s.client.send = async (cmd) => {
    if (!raced && cmd instanceof commands.TransactWriteCommand) {
      raced = true;
      await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId: old.applicationId }, s.ctx("req-winner"));
      fresh = await s.apps.submitApplication({ email: EMAIL, name: "새 신청" });
    }
    return origSend(cmd);
  };
  const late = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId: old.applicationId }, s.ctx("req-loser"));
  s.client.send = origSend;
  assert.equal(raced, true, "경쟁 지점을 실제로 밟았다");
  assert.equal(late.deleted, false);
  const left = s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) });
  assert.equal(left?.applicationId, fresh.applicationId, "경쟁 뒤에도 새 신청이 남는다");
});

// 이 신청 항목에 쓰는 명령인지(단독 UpdateCommand 또는 트랜잭션 안의 Update). 경쟁 지점을 잡는 데 쓴다.
function isAppWrite(cmd, email) {
  const key = applicationPk(email);
  if (cmd instanceof commands.UpdateCommand) return cmd.input.Key?.pk === key;
  if (cmd instanceof commands.TransactWriteCommand) return cmd.input.TransactItems.some((i) => i.Update?.Key?.pk === key);
  return false;
}

const linkedLeft = (s, email) => s.fake.dump().filter((row) => row.table === TABLE && row.item.applicationPk === applicationPk(email));

test("옛 신청 A를 읽은 최초 발급이 A 삭제·B 승인 뒤 실행돼도 B에 발급되지 않는다(D475 MAJOR-1 잔여)", async () => {
  const s = setup();
  const a = await s.apps.submitApplication({ email: EMAIL, name: "신청 A" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-stale-a" }, s.ctx());
  const origSend = s.client.send;
  let raced = false;
  let del;
  let b;
  // 발급이 A를 읽은 뒤(조건부 트랜잭션 직전) A를 지우고, 같은 이메일로 B를 만들어 승인한다. 그다음 A의 발급 트랜잭션이 실행된다.
  s.client.send = async (cmd) => {
    if (!raced && isAppWrite(cmd, EMAIL)) {
      raced = true;
      del = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId: a.applicationId }, s.ctx("req-del-a"));
      b = await s.apps.submitApplication({ email: EMAIL, name: "신청 B" });
      await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-stale-b" }, s.ctx("req-approve-b"));
    }
    return origSend(cmd);
  };
  const issued = await s.invites.issueInvite({ email: EMAIL });
  s.client.send = origSend;
  assert.equal(raced, true, "경쟁 지점을 실제로 밟았다");
  assert.deepEqual(del, { ok: true, deleted: true });
  assert.notEqual(b.applicationId, a.applicationId, "B는 A와 다른 신청이다");
  assert.equal(issued.ok, false, "옛 신청(A)의 발급은 성공으로 반환되지 않는다");
  const recB = s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) });
  assert.equal(recB.applicationId, b.applicationId, "B가 그대로 남는다");
  assert.equal(recB.currentTokenHash, undefined, "B에는 발급 토큰이 적용되지 않는다");
  assert.deepEqual(linkedLeft(s, EMAIL), [], "B를 가리키는 연결 항목이 생기지 않는다");
});

test("최초 발급 쓰기 직전에 삭제가 끼면 발급 조회 항목이 남지 않고 발급은 실패한다(D475 MAJOR-1)", async () => {
  const s = setup();
  const { applicationId } = await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-first-issue" }, s.ctx());
  const origSend = s.client.send;
  let raced = false;
  let del;
  s.client.send = async (cmd) => {
    if (!raced && isAppWrite(cmd, EMAIL)) {
      raced = true;
      del = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx("req-del"));
    }
    return origSend(cmd);
  };
  const issued = await s.invites.issueInvite({ email: EMAIL });
  s.client.send = origSend;
  assert.equal(raced, true, "경쟁 지점을 실제로 밟았다");
  assert.deepEqual(del, { ok: true, deleted: true });
  assert.equal(issued.ok, false, "삭제된 신청은 발급되지 않는다");
  assert.deepEqual(linkedLeft(s, EMAIL), [], "발급 조회 항목이 남지 않는다");
});

test("재발급 쓰기 직전에 삭제가 끼어도 새 토큰 연결 항목이 고아로 남지 않는다(D475-M01)", async () => {
  const s = setup();
  const { applicationId } = await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-reissue-order" }, s.ctx());
  await s.invites.issueInvite({ email: EMAIL });
  const origSend = s.client.send;
  let raced = false;
  let del;
  s.client.send = async (cmd) => {
    if (!raced && isAppWrite(cmd, EMAIL)) {
      raced = true;
      del = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx("req-del"));
    }
    return origSend(cmd);
  };
  const r = await s.entry.handle({ action: "reissue", email: EMAIL }, s.ctx("req-reissue"));
  s.client.send = origSend;
  assert.equal(raced, true, "경쟁 지점을 실제로 밟았다");
  assert.deepEqual(del, { ok: true, deleted: true });
  assert.equal(r.ok, false, "삭제된 신청은 재발급되지 않는다");
  assert.deepEqual(linkedLeft(s, EMAIL), [], "이 신청을 가리키는 연결 항목이 남지 않는다");
});

test("가입 티켓 소비 직전에 삭제가 끼어도 티켓 연결 항목이 고아로 남지 않는다(D475-M01)", async () => {
  const s = setup();
  const { applicationId } = await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-consume-order" }, s.ctx());
  const issued = await s.invites.issueInvite({ email: EMAIL });
  const origSend = s.client.send;
  let raced = false;
  let del;
  s.client.send = async (cmd) => {
    if (!raced && isAppWrite(cmd, EMAIL)) {
      raced = true;
      del = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx("req-del"));
    }
    return origSend(cmd);
  };
  const consumed = await s.invites.consumeInvite({ token: issued.token });
  s.client.send = origSend;
  assert.equal(raced, true, "경쟁 지점을 실제로 밟았다");
  assert.deepEqual(del, { ok: true, deleted: true });
  assert.equal(consumed.ok, false, "삭제된 신청은 소비되지 않는다");
  assert.deepEqual(linkedLeft(s, EMAIL), [], "이 신청을 가리키는 연결 항목이 남지 않는다");
});

test("삭제 트랜잭션에 일시적 TransactionConflict가 나도 같은 입력으로 재시도해 삭제한다", async () => {
  const s = setup();
  const { applicationId } = await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-transient" }, s.ctx());
  await s.invites.issueInvite({ email: EMAIL });
  s.fake.client.txConflictNext = 1;
  const r = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx());
  assert.deepEqual(r, { ok: true, deleted: true });
  assert.deepEqual(linkedLeft(s, EMAIL), []);
});

test("감사 로그는 삭제 성공(ok)과 미적용(not_applied)을 구분하고 사유를 남긴다", async () => {
  const s = setup();
  const { applicationId } = await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-audit" }, s.ctx());
  await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx("req-ok"));
  const okLine = JSON.parse(s.logs.at(-1));
  assert.equal(okLine.outcome, "ok");
  assert.equal(okLine.reason, null);
  await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx("req-gone"));
  const goneLine = JSON.parse(s.logs.at(-1));
  assert.equal(goneLine.outcome, "not_applied");
  assert.equal(goneLine.reason, "not_found");
  assert.equal(PLAIN_EMAIL_RE.test(JSON.stringify(s.logs)), false, "로그에 이메일이 없다");
});

test("삭제 직전에 같은 신청이 재발급돼도(신청 ID 동일) 옛 토큰·새 토큰 연결 항목을 모두 지우고 남기지 않는다", async () => {
  const s = setup();
  const { applicationId } = await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-reissue-race" }, s.ctx());
  const first = await s.invites.issueInvite({ email: EMAIL });
  const oldLookup = tokenLookupPk(hashInviteToken(first.token));
  // 삭제가 신청을 읽은 뒤(트랜잭션 직전) 재발급이 토큰 해시를 H1에서 H2로 바꾼다. 신청 ID는 그대로다.
  const origSend = s.client.send;
  let raced = false;
  let reissued;
  s.client.send = async (cmd) => {
    if (!raced && cmd instanceof commands.TransactWriteCommand) {
      raced = true;
      reissued = await s.entry.handle({ action: "reissue", email: EMAIL }, s.ctx("req-reissue"));
    }
    return origSend(cmd);
  };
  const r = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx("req-del"));
  s.client.send = origSend;
  assert.equal(raced, true, "경쟁 지점을 실제로 밟았다");
  assert.equal(reissued.ok, true, "재발급이 실제로 성공했다");
  assert.deepEqual(r, { ok: true, deleted: true });
  assert.equal(s.fake.rawGet(TABLE, { pk: oldLookup }), undefined, "옛 토큰 연결 항목이 없다");
  const newLookup = tokenLookupPk(hashInviteToken(reissued.token));
  assert.equal(s.fake.rawGet(TABLE, { pk: newLookup }), undefined, "새 토큰 연결 항목이 없다");
  const leftover = s.fake.dump().filter((row) => row.table === TABLE && row.item.applicationPk === applicationPk(EMAIL));
  assert.deepEqual(leftover, [], "이 신청을 가리키는 항목이 하나도 남지 않는다");
});

test("삭제 조건이 계속 어긋나면 재시도 상한 뒤 conflict로 알리고 아무것도 지우지 않는다", async () => {
  const s = setup();
  const { applicationId } = await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  await s.entry.handle({ action: "approve", email: EMAIL, applicationId: appId(s), decisionRef: "RPL-464-conflict" }, s.ctx());
  await s.invites.issueInvite({ email: EMAIL });
  // 트랜잭션을 보낼 때마다 재발급해 조건을 매번 어긋나게 한다.
  const origSend = s.client.send;
  let attempts = 0;
  let reissuing = false; // 재발급도 트랜잭션을 쓰므로, 재발급 자신의 트랜잭션은 세지도 가로채지도 않는다.
  s.client.send = async (cmd) => {
    if (cmd instanceof commands.TransactWriteCommand && !reissuing) {
      attempts += 1;
      reissuing = true;
      try {
        await s.entry.handle({ action: "reissue", email: EMAIL }, s.ctx(`req-reissue-${attempts}`));
      } finally {
        reissuing = false;
      }
    }
    return origSend(cmd);
  };
  const r = await s.entry.handle({ action: "delete-request", email: EMAIL, applicationId }, s.ctx("req-del"));
  s.client.send = origSend;
  assert.deepEqual(r, { ok: true, deleted: false, reason: "conflict" });
  assert.equal(attempts, 3, "재시도 상한(3회)까지만 시도한다");
  assert.equal(s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) })?.applicationId, applicationId, "신청은 그대로 남는다");
});

test("감사 로그는 알 수 없는 동작 값을 그대로 쓰지 않고 unknown_action으로만 남긴다", async () => {
  const s = setup();
  const raw = "leak-me@example.com";
  const r = await s.entry.handle({ action: raw }, s.ctx("req-unk"));
  assert.deepEqual(r, { ok: false, reason: "unknown_action" });
  const text = s.logs.join("\n");
  assert.equal(text.includes(raw), false, "로그에 원문 동작 값이 없다");
  assert.match(text, /unknown_action/);
});

test("감사 로그에는 요청 ID와 동작·결과만 있고 이메일·토큰·이름이 없다", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: EMAIL, name: "엔트리" });
  const r = await s.entry.handle({ action: "reissue", email: EMAIL }, s.ctx("req-log"));
  const text = s.logs.join("\n");
  assert.ok(s.logs.length >= 1);
  assert.match(text, /req-log/);
  assert.equal(PLAIN_EMAIL_RE.test(text), false, "로그에 이메일이 없다");
  assert.equal(text.includes("엔트리"), false, "로그에 이름이 없다");
  if (r.token) assert.equal(text.includes(r.token), false, "로그에 토큰 원문이 없다");
});

test("요청 ID가 없어도 unknown으로 기록하고 동작한다", async () => {
  const s = setup();
  const r = await s.entry.handle({ action: "list" }, {});
  assert.equal(r.ok, true);
  assert.match(s.logs.join("\n"), /"requestId":"unknown"/);
});

// --- 경계 정적 시험 ---

const betaDir = join(dirname(fileURLToPath(import.meta.url)), "..", "beta");
const read = (name) => readFileSync(join(betaDir, name), "utf8");
const importsOf = (src) => [...src.matchAll(/^\s*import[\s\S]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
const PUBLIC_PATH = ["application-store.mjs", "invite-store.mjs", "signup-store.mjs", "public-response.mjs", "signup-gate.mjs", "http-handlers.mjs", "common.mjs", "invite-token.mjs"];

test("공개 경로 모듈은 운영자 진입점(operator-entry)을 import하지 않는다", () => {
  for (const name of PUBLIC_PATH) {
    const bad = importsOf(read(name)).filter((p) => /operator/.test(p));
    assert.deepEqual(bad, [], `${name}이 운영자 모듈을 import한다`);
  }
});

test("createOwnerContext는 운영 코드에서 operator-entry.mjs만 부른다(정의 파일 제외)", () => {
  const files = readdirSync(betaDir).filter((n) => n.endsWith(".mjs") && n !== "owner-context.mjs");
  const callers = files.filter((n) => /createOwnerContext\s*\(/.test(read(n)));
  assert.deepEqual(callers, ["operator-entry.mjs"]);
});

test("operator-entry.mjs에는 HTTP 경로나 공개 핸들러 import가 없다", () => {
  const imports = importsOf(read("operator-entry.mjs"));
  assert.equal(imports.some((p) => /http|function-url|api-gateway/.test(p)), false);
});
