// 보존 상한 TTL 테스트 (RPL-464, Jira 코멘트 11555: 결정·가입 완료 뒤 최대 90일). fake DynamoDB만 쓴다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { RETENTION_SECONDS, TTL_ATTRIBUTE, applicationPk, createTable, markSignedUp } from "../beta/common.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-retention-test";

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  return { fake, apps: createApplicationStore(opts), client: fake.client, setTime: (v) => { t = v; } };
}

test("TTL 속성 이름은 ttl이고 상한은 90일이다", () => {
  assert.equal(TTL_ATTRIBUTE, "ttl");
  assert.equal(RETENTION_SECONDS, 90 * 24 * 60 * 60);
});

test("거절 결정은 결정 시각 + 90일을 ttl로 둔다", async () => {
  const s = setup();
  s.setTime(2_000_000);
  await s.apps.submitApplication({ email: "rej@example.com", name: "거절" });
  await s.apps.decideApplication({ owner: OWNER, email: "rej@example.com", decision: "rejected", decisionRef: "RPL-464-ttl" });
  const row = s.fake.rawGet(TABLE, { pk: applicationPk("rej@example.com") });
  assert.equal(row.ttl, 2_000_000 + RETENTION_SECONDS);
});

test("승인 결정도 결정 시각 + 90일을 ttl로 둔다(미가입 상한)", async () => {
  const s = setup();
  s.setTime(3_000_000);
  await s.apps.submitApplication({ email: "ok@example.com", name: "승인" });
  await s.apps.decideApplication({ owner: OWNER, email: "ok@example.com", decision: "approved", decisionRef: "RPL-464-ttl" });
  const row = s.fake.rawGet(TABLE, { pk: applicationPk("ok@example.com") });
  assert.equal(row.ttl, 3_000_000 + RETENTION_SECONDS);
});

// 변경(RPL-464 Phase 3): 이전에는 근거 없이 보류한 기대값(ttl 없음)이었다. Owner 결정(Jira 코멘트 11623, 2026-12-16)으로
// 대기 신청 최대 30일이 확정되어 기대값을 30일 TTL로 바꾼다. 상세 시험은 beta-retention-expiry.test.mjs에 있다.
test("대기(pending) 신청은 생성 + 30일을 ttl로 가진다(Owner 결정 11623)", async () => {
  const s = setup();
  await s.apps.submitApplication({ email: "wait@example.com", name: "대기" });
  const row = s.fake.rawGet(TABLE, { pk: applicationPk("wait@example.com") });
  assert.equal(row.ttl, 1_000_000 + 30 * 24 * 60 * 60);
});

test("가입 완료는 완료 시각 + 90일로 ttl을 다시 잡는다", async () => {
  const s = setup();
  const table = createTable({ client: s.client, commands, tableName: TABLE });
  const pk = applicationPk("done@example.com");
  s.setTime(4_000_000);
  await table.putIfAbsent({ pk, applicationId: "app-done", signupState: "signup_pending", signupTicketHash: "h".repeat(43), ttl: 1 });
  const app = { pk, applicationId: "app-done", signupTicketHash: "h".repeat(43) };
  const r = await markSignedUp(table, app, "acct-1", () => 4_000_000, { requireLiveTicket: false, applicationId: "app-done" });
  assert.equal(r.changed, true);
  const row = s.fake.rawGet(TABLE, { pk });
  assert.equal(row.ttl, 4_000_000 + RETENTION_SECONDS);
});
