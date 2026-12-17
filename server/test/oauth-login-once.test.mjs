// [폐기: DEC-168, 런타임 미사용] 이 시험은 폐기된 1회용 표식 모듈(oauth/login-once.mjs)을 검증한다. 런타임 경로와 무관하다. 이력 보존용으로 남긴다.
// 로그인 1회용 세션 표식 시험 (RPL-447, 독립 검수 MAJOR 보강): 창(300초) 안에서도 직전 사용자의 세션이 재사용되면 안 된다.
// 시나리오: A 연결 → 즉시 FE 로그아웃 → C 로그인 → /authorize. A 계정으로 code가 발급되지 않아야 한다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { newBindSecret, storedBindSecretHash, BIND_COOKIE_NAME } from "../oauth/bind.mjs";
import { createLoginOnce } from "../oauth/login-once.mjs";
import { buildInteractionPolicy } from "../oauth/provider-config.mjs";

class PutCommand { constructor(input) { this.input = input; } }
class DeleteCommand { constructor(input) { this.input = input; } }
const cmds = { PutCommand, DeleteCommand };
const NOW = 1_800_000_000;
const CLIENT = "once-client";

/** 조건부 삭제를 실제로 평가하는 메모리 저장소(accountId·clientId·expiresAt 조건). 비동기 경계에서 경쟁이 생기도록 한 틱 양보한다. */
function memory() {
  const items = new Map();
  return { items, async send(cmd) {
    await Promise.resolve();
    if (cmd instanceof PutCommand) { items.set(cmd.input.Item.pk, structuredClone(cmd.input.Item)); return {}; }
    if (cmd instanceof DeleteCommand) {
      const cur = items.get(cmd.input.Key.pk); const v = cmd.input.ExpressionAttributeValues;
      if (!cur || cur.accountId !== v[":acc"] || cur.clientId !== v[":cid"] || !(cur.expiresAt > v[":at"])) { const e = new Error("c"); e.name = "ConditionalCheckFailedException"; throw e; }
      items.delete(cmd.input.Key.pk); return {};
    }
    throw new Error("unexpected");
  } };
}
const once = (client, now = () => NOW) => createLoginOnce({ client, commands: cmds, tableName: "t", now });
const hashOf = (secret) => storedBindSecretHash(secret);

async function loginPrompt(policy, { accountId, secret, loginTs = NOW - 5 }) {
  const ctx = { oidc: { session: { accountId, loginTs }, client: { clientId: CLIENT }, params: {}, entities: {} }, cookies: { get: (n) => (n === BIND_COOKIE_NAME ? secret : undefined) } };
  for (const check of policy.get("login").checks) {
    if (check.reason !== "no_session" && check.reason !== "login_not_fresh") continue;
    if ((await check.check(ctx)) === true) return check.reason;
  }
  return false;
}

describe("로그인 1회용 표식", () => {
  test("A 연결 → 즉시 로그아웃 → C 로그인 → /authorize: 창 안이어도 A 세션으로 재사용되지 않는다", async () => {
    const client = memory(); const lo = once(client); const policy = buildInteractionPolicy({ hasReusableConsent: async () => true }, { loginOnce: lo, now: () => NOW });
    const secretA = newBindSecret();
    await lo.arm({ bindSecretHash: hashOf(secretA), accountId: "account-A", clientId: CLIENT }); // A의 로그인 콜백
    assert.ok(await loginPrompt(policy, { accountId: "account-A", secret: secretA }), "R5-m1 (a): step2 뒤에도 새 /authorize는 Identity 로그인을 다시 거친다(표식으로 재사용하지 않음)");
    // FE 로그아웃(AS 세션은 남음). C가 같은 기기에서 새 인가를 시작한다. C의 로그인은 아직 끝나지 않았다.
    const secretC = newBindSecret(); // 로그아웃으로 쿠키가 바뀌었거나, 같은 쿠키여도 표식은 이미 소비됐다
    assert.ok(await loginPrompt(policy, { accountId: "account-A", secret: secretC }), "다른 쿠키: A 세션 재사용 금지");
    assert.ok(await loginPrompt(policy, { accountId: "account-A", secret: secretA }), "같은 쿠키여도 두 번째는 재사용 금지");
  });

  test("정상 흐름은 반복 로그인 루프에 빠지지 않는다: 로그인 뒤 재개(resume)는 막지 않는다(새 /authorize는 로그인을 다시 거친다)", async () => {
    const client = memory(); const lo = once(client); const policy = buildInteractionPolicy({ hasReusableConsent: async () => true }, { loginOnce: lo, now: () => NOW });
    const secret = newBindSecret();
    await lo.arm({ bindSecretHash: hashOf(secret), accountId: "a", clientId: CLIENT });
    assert.ok(await loginPrompt(policy, { accountId: "a", secret }), "R5-m1 (a): 새 /authorize는 로그인을 다시 요구한다");
    // 같은 /authorize가 동의 화면을 거쳐 재개되면 result가 있고, 이미 소비된 표식 때문에 로그인을 다시 요구하면 안 된다.
    const resumeCtx = { oidc: { session: { accountId: "a", loginTs: NOW - 5 }, client: { clientId: CLIENT }, params: {}, entities: {}, result: { consent: {} } }, cookies: { get: () => secret } };
    for (const check of policy.get("login").checks) if (check.reason === "login_not_fresh") assert.equal(await check.check(resumeCtx), false);
  });

  test("경쟁: 같은 표식으로 동시에 두 /authorize가 와도 하나만 소비한다", async () => {
    const client = memory(); const lo = once(client); const secret = newBindSecret();
    await lo.arm({ bindSecretHash: hashOf(secret), accountId: "a", clientId: CLIENT });
    const results = await Promise.all(Array.from({ length: 8 }, () => lo.consume({ bindSecret: secret, accountId: "a", clientId: CLIENT })));
    assert.equal(results.filter(Boolean).length, 1);
  });

  test("계정·클라이언트가 다르면 소비되지 않고 표식은 남는다. 만료된 표식도 거부한다", async () => {
    const client = memory(); let t = NOW; const lo = once(client, () => t); const secret = newBindSecret();
    await lo.arm({ bindSecretHash: hashOf(secret), accountId: "a", clientId: CLIENT });
    assert.equal(await lo.consume({ bindSecret: secret, accountId: "other", clientId: CLIENT }), false);
    assert.equal(await lo.consume({ bindSecret: secret, accountId: "a", clientId: "other" }), false);
    assert.equal(client.items.size, 1);
    t = NOW + 301;
    assert.equal(await lo.consume({ bindSecret: secret, accountId: "a", clientId: CLIENT }), false);
  });

  test("저장소 오류·주입 없음·쿠키 없음은 모두 로그인으로 간다(fail-closed)", async () => {
    const failing = { async send() { throw new Error("boom"); } };
    const secret = newBindSecret();
    const p1 = buildInteractionPolicy({ hasReusableConsent: async () => true }, { loginOnce: once(failing), now: () => NOW });
    assert.ok(await loginPrompt(p1, { accountId: "a", secret }));
    const p2 = buildInteractionPolicy({ hasReusableConsent: async () => true }, { now: () => NOW });
    assert.ok(await loginPrompt(p2, { accountId: "a", secret }), "주입이 없으면 재사용하지 않는다");
    const lo = once(memory()); await lo.arm({ bindSecretHash: hashOf(secret), accountId: "a", clientId: CLIENT });
    const p3 = buildInteractionPolicy({ hasReusableConsent: async () => true }, { loginOnce: lo, now: () => NOW });
    assert.ok(await loginPrompt(p3, { accountId: "a", secret: undefined }), "쿠키가 없으면 재사용하지 않는다");
  });

  test("표식 키에 bindSecret 원문은 저장되지 않는다", async () => {
    const client = memory(); const lo = once(client); const secret = newBindSecret();
    await lo.arm({ bindSecretHash: hashOf(secret), accountId: "a", clientId: CLIENT });
    assert.equal(JSON.stringify([...client.items]).includes(secret), false);
  });
});
