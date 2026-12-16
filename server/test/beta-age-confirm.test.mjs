// 만 14세 이상 자기확인 시험 (RPL-464 Phase 5, Owner 결정 Jira 코멘트 11629).
// 규칙: 공개 신청 API는 ageConfirmed가 명시적 true일 때만 받는다. 누락·false·"true"·1은 입력 오류다.
// 저장하는 것은 확인 시각(ageConfirmedAt)뿐이다. 생년월일은 받지도 저장하지도 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createBetaHttpHandlers } from "../beta/http-handlers.mjs";
import { createSignupGate } from "../beta/signup-gate.mjs";
import { applicationPk } from "../beta/common.mjs";

const TABLE = "beta-age-confirm-test";
const ORIGIN = "https://beta.invalid";
const EMAIL = "age-check@example.com";

const okIdentity = () => ({ reserveSignup: async (input) => ({ generation: 1, ticketHash: input.ticketHash, ticketExpiresAt: new Date(input.ticketExpiresAt * 1000).toISOString() }) });

function setup() {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const applicationStore = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const gate = createSignupGate({ inviteStore, identityPort: okIdentity(), now: () => t });
  const handlers = createBetaHttpHandlers({ stores: { applicationStore, inviteStore, acceptInvite: gate.acceptInvite }, flags: { BETA_PUBLIC_API: true }, allowedOrigins: [ORIGIN] });
  return { fake, handlers };
}

const applyEvent = (body) => ({
  requestContext: { http: { method: "POST", path: "/beta/apply" } },
  headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify(body),
  isBase64Encoded: false,
});

test("[나이] ageConfirmed가 없으면 신청을 거부하고 신청 레코드를 만들지 않는다", async () => {
  const s = setup();
  const r = await s.handlers.handleApply(applyEvent({ email: EMAIL, name: "나이 누락" }));
  assert.equal(r.statusCode, 400, "입력 오류로 거부한다");
  assert.equal(s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) }), undefined, "레코드를 만들지 않는다");
});

for (const [label, value] of [["false", false], ["문자열 \"true\"", "true"], ["숫자 1", 1], ["null", null]]) {
  test(`[나이] ageConfirmed가 ${label}이면 거부한다(명시적 true만 허용)`, async () => {
    const s = setup();
    const r = await s.handlers.handleApply(applyEvent({ email: EMAIL, name: "나이 값", ageConfirmed: value }));
    assert.equal(r.statusCode, 400);
    assert.equal(s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) }), undefined, "레코드를 만들지 않는다");
  });
}

test("[나이] ageConfirmed가 true이면 접수하고 확인 시각만 저장한다(생년월일 필드 없음)", async () => {
  const s = setup();
  const r = await s.handlers.handleApply(applyEvent({ email: EMAIL, name: "확인", ageConfirmed: true, birthDate: "1990-01-01" }));
  assert.equal(r.statusCode, 200);
  const row = s.fake.rawGet(TABLE, { pk: applicationPk(EMAIL) });
  assert.equal(typeof row.ageConfirmedAt, "number", "확인 시각을 저장한다");
  assert.equal(row.birthDate, undefined, "요청에 들어온 생년월일 필드는 저장하지 않는다");
  assert.equal(JSON.stringify(s.fake.dump()).includes("1990-01-01"), false, "생년월일 값이 저장 덤프에 없다");
});
