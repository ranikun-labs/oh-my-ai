// 공용 기기 계정 혼동 방지 시험 (RPL-447, 독립 검수 MAJOR): /authorize가 AS 세션 하나만 보고 Identity 로그인을 건너뛰어
// 로그아웃한 계정 A의 동의로 다음 사용자 C에게 code를 발급할 수 있었다. 로그인이 신선하지 않은 세션은 로그인 프롬프트를 요청해야 한다.
// 프롬프트가 요청되면 consent-flow가 loginStart(Identity 로그인 브리지)로 보낸다. 동의 재사용(consent 프롬프트)은 그대로다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildInteractionPolicy, LOGIN_FRESH_SECONDS_DEFAULT } from "../oauth/provider-config.mjs";

const NOW = 1_800_000_000;
const loginOnce = { consume: async () => true }; // 표식이 있는 경우의 대역(1회용 규칙은 oauth-login-once.test.mjs가 본다)
const consent = { hasReusableConsent: async () => true }; // 동의 재사용은 유효하다고 둔다(화면 생략 경로)

/** 로그인 프롬프트의 모든 검사를 돌려, 하나라도 프롬프트를 요청하면 true. */
async function loginPromptRequested(policy, ctx) {
  for (const check of policy.get("login").checks) {
    // 세션 유무(no_session)와 이 변경의 신선도 검사만 본다. 나머지(max_age·id_token_hint 등)는 요청 파라미터가 필요한 별개 검사다.
    if (check.reason !== "no_session" && check.reason !== "login_not_fresh") continue;
    if ((await check.check(ctx)) === true) return check.reason;
  }
  return false;
}
const ctxOf = (session, extra = {}) => ({ oidc: { session, client: { clientId: "c" }, params: {}, entities: {}, ...extra } });

describe("로그인 신선도: 세션이 있어도 오래된 로그인은 Identity 로그인을 다시 거친다", () => {
  test("A 연결 → 로그아웃 → C 로그인 → /authorize: A의 오래된 세션(1시간 전)은 로그인 프롬프트를 요청한다", async () => {
    const policy = buildInteractionPolicy(consent, { now: () => NOW });
    const reason = await loginPromptRequested(policy, ctxOf({ accountId: "account-A", loginTs: NOW - 3600 }));
    assert.ok(reason, "세션이 있다는 이유로 Identity 로그인을 건너뛰면 안 된다");
  });

  test("방금(신선도 창 안) 로그인으로 만든 세션도 새 /authorize는 로그인을 다시 요구한다(R5-m1 (a), 1회 예외 폐지)", async () => {
    const policy = buildInteractionPolicy(consent, { now: () => NOW, loginOnce });
    assert.ok(await loginPromptRequested(policy, ctxOf({ accountId: "account-A", loginTs: NOW - 10 })), "창 안이어도 세션만으로 계정을 정하지 않는다");
  });

  test("경계: 창과 같아도 새 /authorize는 로그인을 요청하고, 1초 넘으면 요청한다(R5-m1 (a))", async () => {
    const policy = buildInteractionPolicy(consent, { now: () => NOW, loginOnce });
    assert.ok(await loginPromptRequested(policy, ctxOf({ accountId: "a", loginTs: NOW - LOGIN_FRESH_SECONDS_DEFAULT })));
    assert.ok(await loginPromptRequested(policy, ctxOf({ accountId: "a", loginTs: NOW - LOGIN_FRESH_SECONDS_DEFAULT - 1 })));
  });

  test("loginTs가 없거나 숫자가 아니면 오래된 것으로 본다(fail-closed)", async () => {
    const policy = buildInteractionPolicy(consent, { now: () => NOW });
    assert.ok(await loginPromptRequested(policy, ctxOf({ accountId: "a" })));
    assert.ok(await loginPromptRequested(policy, ctxOf({ accountId: "a", loginTs: "x" })));
  });

  test("세션이 없으면 기존대로 로그인 프롬프트다", async () => {
    const policy = buildInteractionPolicy(consent, { now: () => NOW });
    assert.ok(await loginPromptRequested(policy, ctxOf({})));
  });

  test("창은 설정으로 줄일 수 있다", async () => {
    const policy = buildInteractionPolicy(consent, { now: () => NOW, loginFreshSeconds: 5 });
    assert.ok(await loginPromptRequested(policy, ctxOf({ accountId: "a", loginTs: NOW - 6 })));
  });

  test("동의 재사용 검사는 그대로다(화면 생략 유지): 신선한 세션 + 유효한 동의는 consent 프롬프트를 요청하지 않는다", async () => {
    const policy = buildInteractionPolicy(consent, { now: () => NOW });
    const ctx = { oidc: { session: { accountId: "a", loginTs: NOW - 5, grantIdFor: () => undefined }, client: { clientId: "c" }, params: {}, provider: { Grant: { adapter: {} } } } };
    for (const check of policy.get("consent").checks) {
      if (check.reason === "consent_not_reusable") assert.equal(await check.check(ctx), false);
    }
  });
});
