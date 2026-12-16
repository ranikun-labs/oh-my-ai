// 베타 신청 저장소 테스트 (RPL-464). fake DynamoDB(server/test/oauth/fake-dynamo.mjs, RPL-448) 사용. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { BetaInputError } from "../beta/common.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

const TABLE = "beta-application-test";

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  fake.client.config = { maxAttempts: 1 }; // 쓰기 전 재시도 확인(common.mjs)을 통과하는 테스트 클라이언트
  let t = 1_000_000;
  const store = createApplicationStore({
    client: fake.client, commands, tableName: TABLE, now: () => t,
  });
  return { fake, store, setTime: (v) => { t = v; } };
}

test("신청 접수는 pending으로 저장하고 이메일을 정규화한다", async () => {
  const { store, fake } = setup();
  const r = await store.submitApplication({ email: "  Dev.Lead@Example.COM ", name: "  홍길동 ", introduction: "앱 개발자" });
  assert.equal(r.created, true);
  assert.equal(r.application.email, "dev.lead@example.com");
  assert.equal(r.application.name, "홍길동");
  assert.equal(r.application.status, "pending");
  const rows = fake.dump().filter((r) => String(r.item.pk).startsWith("BetaApplication#"));
  assert.equal(rows.length, 1);
  // 키에 이메일 원문을 쓰지 않는다(해시 키).
  assert.equal(rows[0].key.includes("dev.lead@example.com"), false);
});

test("같은 이메일로 다시 신청하면 기존 레코드를 돌려주고 새로 만들지 않는다", async () => {
  const { store, fake, setTime } = setup();
  const first = await store.submitApplication({ email: "a@example.com", name: "A", introduction: "첫 소개" });
  setTime(2_000_000);
  const second = await store.submitApplication({ email: "A@EXAMPLE.com", name: "B", introduction: "다른 소개" });
  assert.equal(second.created, false);
  assert.equal(second.application.createdAt, first.application.createdAt);
  assert.equal(second.application.name, "A", "두 번째 신청의 이름은 저장하지 않는다");
  assert.equal(fake.dump().filter((r) => String(r.item.pk).startsWith("BetaApplication#")).length, 1);
});

test("동시에 같은 이메일을 두 번 신청해도 레코드는 하나다", async () => {
  const { store, fake } = setup();
  const [a, b] = await Promise.all([
    store.submitApplication({ email: "race@example.com", name: "R" }),
    store.submitApplication({ email: "race@example.com", name: "R" }),
  ]);
  assert.equal([a.created, b.created].filter(Boolean).length, 1);
  assert.equal(fake.dump().filter((r) => String(r.item.pk).startsWith("BetaApplication#")).length, 1);
});

test("결정은 pending에서 한 번만 전이한다. 같은 승인 요청 2회는 changed가 한 번만 true다", async () => {
  const { store } = setup();
  await store.submitApplication({ email: "p@example.com", name: "P" });
  const first = await store.decideApplication({ owner: OWNER, email: "p@example.com", decision: "approved", decisionRef: "RPL-464-owner-1" });
  const second = await store.decideApplication({ owner: OWNER, email: "p@example.com", decision: "approved", decisionRef: "RPL-464-owner-1" });
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(second.status, "approved");
  assert.equal(second.sameDecision, true, "같은 근거의 재전송으로 판별된다");
});

test("승인 뒤의 거절 요청은 상태를 바꾸지 않는다(pending → approved | rejected만 허용)", async () => {
  const { store } = setup();
  await store.submitApplication({ email: "q@example.com", name: "Q" });
  await store.decideApplication({ owner: OWNER, email: "q@example.com", decision: "approved", decisionRef: "ref-1" });
  const r = await store.decideApplication({ owner: OWNER, email: "q@example.com", decision: "rejected", decisionRef: "ref-2" });
  assert.equal(r.changed, false);
  assert.equal(r.status, "approved");
  assert.equal(r.sameDecision, false);
  const view = await store.getApplication({ email: "q@example.com" });
  assert.equal(view.status, "approved");
});

test("결정 값이 approved/rejected가 아니거나 근거가 비면 거부한다", async () => {
  const { store } = setup();
  await store.submitApplication({ email: "v@example.com", name: "V" });
  await assert.rejects(
    store.decideApplication({ owner: OWNER, email: "v@example.com", decision: "pending", decisionRef: "x" }),
    BetaInputError,
  );
  await assert.rejects(
    store.decideApplication({ owner: OWNER, email: "v@example.com", decision: "approved", decisionRef: "  " }),
    BetaInputError,
  );
});

test("잘못된 이메일과 긴 입력은 저장 전에 거부하고 오류 메시지에 이메일을 넣지 않는다", async () => {
  const { store, fake } = setup();
  await assert.rejects(store.submitApplication({ email: "not-an-email", name: "N" }), (err) => {
    assert.equal(err.name, "BetaInputError");
    assert.equal(err.message.includes("not-an-email"), false);
    return true;
  });
  await assert.rejects(store.submitApplication({ email: "ok@example.com", name: "x".repeat(101) }), BetaInputError);
  await assert.rejects(store.submitApplication({ email: "ok@example.com", name: "N", introduction: "x".repeat(501) }), BetaInputError);
  assert.equal(fake.dump().filter((r) => String(r.item.pk).startsWith("BetaApplication#")).length, 0);
});

test("신청 뷰에는 초대 토큰 관련 필드가 없다", async () => {
  const { store } = setup();
  await store.submitApplication({ email: "view@example.com", name: "V" });
  const view = await store.getApplication({ email: "view@example.com" });
  for (const k of ["currentTokenHash", "tokenExpiresAt", "inviteGen", "consumedAt"]) {
    assert.equal(Object.hasOwn(view, k), false, k);
  }
});
