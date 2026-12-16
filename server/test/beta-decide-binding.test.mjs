// 승인·거절의 신청 ID 결합 시험 (RPL-464, D475-R8-M01). fake DynamoDB만 쓴다. AWS를 호출하지 않는다.
// 재현: 신청 A(대기) → 30일 경과로 만료 → 같은 이메일의 신청 B가 A를 대체 → A의 늦은 승인·거절 요청이 B를 결정하면 안 된다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createOperatorEntry } from "../beta/operator-entry.mjs";
import { PENDING_RETENTION_SECONDS } from "../beta/common.mjs";

const TABLE = "beta-decide-binding-test";
const EMAIL = "decide-binding@example.com";
const CTX = { awsRequestId: "req-decide-binding" };

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const apps = createApplicationStore(opts);
  const entry = createOperatorEntry({ client: fake.client, commands, tableName: TABLE, now: () => t, logger: { log: () => {} } });
  const itemNow = () => fake.dump().find((r) => r.item.pk.startsWith("BetaApplication#")).item;
  return { fake, apps, entry, itemNow, setTime: (v) => { t = v; }, now: () => t };
}

// 신청 A를 만들고 대기 기간을 넘겨 만료시킨 뒤, 같은 이메일로 신청 B를 만든다.
async function replacedByB(s) {
  const a = await s.apps.submitApplication({ email: EMAIL, name: "옛 신청", introduction: "베타 테스트" });
  s.setTime(s.now() + PENDING_RETENTION_SECONDS + 1);
  const b = await s.apps.submitApplication({ email: EMAIL, name: "새 신청", introduction: "베타 테스트" });
  assert.equal(b.created, true, "전제: 만료된 A 자리에 B가 만들어졌다");
  assert.notEqual(b.applicationId, a.applicationId, "전제: B는 A와 다른 신청이다");
  return { a, b };
}

for (const action of ["approve", "reject"]) {
  // FAIL→PASS: 이전 코드는 옛 신청 ID를 확인하지 않아 B가 결정됐다. 지금은 mismatch로 거부하고 B는 대기 그대로다.
  test(`옛 신청 A의 ${action} 요청은 같은 이메일의 새 신청 B를 결정하지 못한다`, async () => {
    const s = setup();
    const { a, b } = await replacedByB(s);
    const r = await s.entry.handle({ action, email: EMAIL, applicationId: a.applicationId, decisionRef: "RPL-464-late-a" }, CTX);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "mismatch");
    const item = s.itemNow();
    assert.equal(item.applicationId, b.applicationId, "B가 그대로 남아 있다");
    assert.equal(item.status, "pending", "B는 결정되지 않았다");
    assert.equal(item.decisionRef, undefined, "결정 근거가 기록되지 않았다");
  });

  // 대조군: 같은 경로에서 현재 신청 B의 ID로 요청하면 결정이 적용된다. 결합이 정상 신청을 막지 않는다는 확인이다.
  test(`현재 신청 B의 ${action} 요청은 정상 적용된다(결합 대조군)`, async () => {
    const s = setup();
    const { b } = await replacedByB(s);
    const r = await s.entry.handle({ action, email: EMAIL, applicationId: b.applicationId, decisionRef: "RPL-464-current-b" }, CTX);
    assert.equal(r.ok, true);
    assert.equal(s.itemNow().status, action === "approve" ? "approved" : "rejected");
  });
}

test("신청 ID가 없는 승인·거절 요청은 쓰기 없이 거부한다", async () => {
  const s = setup();
  await replacedByB(s);
  const before = JSON.stringify(s.fake.dump());
  const r = await s.entry.handle({ action: "approve", email: EMAIL, decisionRef: "RPL-464-no-id" }, CTX);
  assert.deepEqual(r, { ok: false, reason: "application_id_required" });
  assert.equal(JSON.stringify(s.fake.dump()), before, "쓰기가 없었다");
});
