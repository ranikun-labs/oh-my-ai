// 베타 CORS 시험 (RPL-464, Owner 결정 2026-12-16 B안, Infra #97 계약). fake DynamoDB만 쓴다. AWS·브라우저를 호출하지 않는다.
// 계약: 허용 Origin이 정확히 일치할 때만 CORS 헤더를 붙인다. OPTIONS는 204(허용) 또는 403(불일치·없음)이며 저장소를 호출하지 않는다.
// 스위치 OFF면 OPTIONS도 404이고 헤더를 붙이지 않는다. 그 밖의 메서드는 405를 유지한다. Authorization은 허용 헤더가 아니다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createBetaHttpHandlers, parseBetaAllowedOrigins, validateBetaOrigin, CORS_MAX_AGE_SECONDS } from "../beta/http-handlers.mjs";
import { createSignupGate } from "../beta/signup-gate.mjs";

const TABLE = "beta-cors-test";
const ORIGIN = "https://beta.invalid";
const CORS_KEYS = ["access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-methods", "access-control-allow-headers", "access-control-max-age", "vary"];

// 공유 fake 위에 핸들러를 만든다. 저장소 호출 횟수는 fake의 명령 기록(client.calls)으로 본다.
function setup({ flagOn = true } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  fake.client.config = { maxAttempts: 1 };
  const t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const applicationStore = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const identityPort = { reserveSignup: async (input) => ({ generation: 1, ticketHash: input.ticketHash, ticketExpiresAt: new Date(input.ticketExpiresAt * 1000).toISOString() }) };
  const gate = createSignupGate({ inviteStore, identityPort, now: () => t });
  const handlers = createBetaHttpHandlers({
    stores: { applicationStore, inviteStore, acceptInvite: gate.acceptInvite },
    flags: { BETA_PUBLIC_API: flagOn },
    allowedOrigins: parseBetaAllowedOrigins(ORIGIN),
  });
  return { fake, handlers };
}

const ev = (method, path, headers = {}, body) => ({
  requestContext: { http: { method, path } },
  headers,
  ...(body === undefined ? {} : { body: JSON.stringify(body), isBase64Encoded: false }),
});

const ROUTES = [
  ["handleApply", "/beta/apply"],
  ["handleInspect", "/beta/invite"],
  ["handleAccept", "/beta/invite/accept"],
];

const lower = (headers = {}) => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
const hasCors = (headers) => CORS_KEYS.some((k) => Object.prototype.hasOwnProperty.call(lower(headers), k));

test("(1) 허용 Origin의 OPTIONS는 세 경로 모두 204와 정확한 CORS 헤더를 돌려준다", async () => {
  const s = setup();
  for (const [fn, path] of ROUTES) {
    const r = await s.handlers[fn](ev("OPTIONS", path, { origin: ORIGIN }));
    assert.equal(r.statusCode, 204, `${path} OPTIONS는 204`);
    const h = lower(r.headers);
    assert.equal(h["access-control-allow-origin"], ORIGIN, "요청 Origin과 정확히 같은 값");
    assert.equal(h["access-control-allow-credentials"], "true");
    assert.equal(h["access-control-allow-methods"], "POST");
    assert.equal(h["access-control-allow-headers"], "content-type");
    assert.equal(h["access-control-max-age"], String(CORS_MAX_AGE_SECONDS));
    assert.equal(h.vary, "Origin");
    assert.equal(r.body, "", "204는 본문이 없다");
  }
});

test("(2) OPTIONS 처리 중에는 저장소·Dynamo 호출이 0회다(스파이)", async () => {
  const s = setup();
  const before = s.fake.client.calls.length;
  for (const [fn, path] of ROUTES) {
    await s.handlers[fn](ev("OPTIONS", path, { origin: ORIGIN }));
    await s.handlers[fn](ev("OPTIONS", path, { origin: "https://evil.invalid" }));
  }
  assert.equal(s.fake.client.calls.length - before, 0, "OPTIONS는 어떤 저장소 명령도 보내지 않는다");
});

test("(3) 다른 Origin·변형 Origin·Origin 없음의 OPTIONS는 403이고 CORS 헤더가 없다", async () => {
  const s = setup();
  const variants = [
    "https://evil.invalid",
    "https://BETA.invalid",
    "http://beta.invalid",
    "https://beta.invalid.",
    "https://sub.beta.invalid",
    "https://beta.invalid:443",
    "https://beta.invalid/",
    "https://beta.invalid.evil.invalid",
    "null",
    "",
  ];
  for (const [fn, path] of ROUTES) {
    for (const origin of variants) {
      const r = await s.handlers[fn](ev("OPTIONS", path, { origin }));
      assert.equal(r.statusCode, 403, `${path} / ${origin || "(빈 값)"}`);
      assert.equal(hasCors(r.headers), false, `${path} / ${origin || "(빈 값)"}: CORS 헤더 없음`);
    }
    const none = await s.handlers[fn](ev("OPTIONS", path, {}));
    assert.equal(none.statusCode, 403, "Origin 헤더가 없으면 403");
    assert.equal(hasCors(none.headers), false);
  }
});

test("(4) 스위치 OFF면 OPTIONS도 404이고 CORS 헤더를 붙이지 않는다", async () => {
  const s = setup({ flagOn: false });
  for (const [fn, path] of ROUTES) {
    const r = await s.handlers[fn](ev("OPTIONS", path, { origin: ORIGIN }));
    assert.equal(r.statusCode, 404);
    assert.equal(hasCors(r.headers), false);
  }
});

test("(5) 오류 응답에도 같은 CORS 헤더가 붙는다(405·400·성공)", async () => {
  const s = setup();
  const headers = { origin: ORIGIN, "content-type": "application/json" };
  const get = await s.handlers.handleApply(ev("GET", "/beta/apply", { origin: ORIGIN }));
  assert.equal(get.statusCode, 405);
  assert.equal(lower(get.headers)["access-control-allow-origin"], ORIGIN, "405에도 헤더");
  const bad = await s.handlers.handleApply({ requestContext: { http: { method: "POST", path: "/beta/apply" } }, headers, body: "{", isBase64Encoded: false });
  assert.equal(bad.statusCode, 400);
  assert.equal(lower(bad.headers)["access-control-allow-origin"], ORIGIN, "400에도 헤더");
  assert.equal(lower(bad.headers).vary, "Origin");
  const ok = await s.handlers.handleApply({ requestContext: { http: { method: "POST", path: "/beta/apply" } }, headers, body: JSON.stringify({ email: "cors-user@example.com", name: "n", ageConfirmed: true }), isBase64Encoded: false });
  assert.equal(ok.statusCode, 200);
  assert.equal(lower(ok.headers)["access-control-allow-origin"], ORIGIN, "성공 응답에도 헤더");
  assert.equal(lower(ok.headers)["cache-control"], "no-store", "보안 헤더는 그대로다");
});

test("(6) 다른 Origin의 POST는 403이고 CORS 헤더가 없다", async () => {
  const s = setup();
  const r = await s.handlers.handleApply({ requestContext: { http: { method: "POST", path: "/beta/apply" } }, headers: { origin: "https://evil.invalid", "content-type": "application/json" }, body: "{}", isBase64Encoded: false });
  assert.equal(r.statusCode, 403);
  assert.equal(hasCors(r.headers), false);
});

test("(7) 다른 메서드는 405를 유지한다(OPTIONS만 예외)", async () => {
  const s = setup();
  for (const [fn, path] of ROUTES) {
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const r = await s.handlers[fn](ev(method, path, { origin: ORIGIN }));
      assert.equal(r.statusCode, 405, `${method} ${path}`);
    }
  }
});

test("(8) Authorization은 허용 헤더가 아니며 허용 헤더는 content-type 하나다", async () => {
  const s = setup();
  const r = await s.handlers.handleApply(ev("OPTIONS", "/beta/apply", { origin: ORIGIN }));
  const allow = lower(r.headers)["access-control-allow-headers"];
  assert.equal(allow, "content-type");
  assert.equal(allow.toLowerCase().includes("authorization"), false);
});

test("(9) 허용 Origin 목록: 빈 값은 빈 목록이고, 쉼표로 여러 개를 받으며, 잘못된 형식은 거부한다", () => {
  assert.deepEqual(parseBetaAllowedOrigins(""), []);
  assert.deepEqual(parseBetaAllowedOrigins(undefined), []);
  assert.deepEqual(parseBetaAllowedOrigins(" https://a.invalid , https://b.invalid:8443 "), ["https://a.invalid", "https://b.invalid:8443"]);
  const bad = [
    "https://beta.invalid.",
    "https://*.invalid",
    "*",
    "http://beta.invalid",
    "https://BETA.invalid",
    "https://beta.invalid/",
    "https://xn--bcher-kva.example",
    "https://localhost",
    "beta.invalid",
  ];
  for (const origin of bad) assert.throws(() => validateBetaOrigin(origin), `${origin} 거부`);
});

test("(10) 잘못된 허용 Origin이 설정되면 핸들러 생성이 실패한다(fail-closed)", () => {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => 1 };
  const stores = { applicationStore: createApplicationStore(opts), inviteStore: createInviteStore(opts), acceptInvite: async () => ({ ok: false }) };
  assert.throws(() => createBetaHttpHandlers({ stores, flags: { BETA_PUBLIC_API: true }, allowedOrigins: ["https://*.invalid"] }));
});

test("(11) 허용 목록이 비어 있으면 어떤 Origin도 CORS 헤더를 받지 않는다", async () => {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => 1 };
  const inviteStore = createInviteStore(opts);
  const handlers = createBetaHttpHandlers({
    stores: { applicationStore: createApplicationStore(opts), inviteStore, acceptInvite: async () => ({ ok: false }) },
    flags: { BETA_PUBLIC_API: true },
    allowedOrigins: parseBetaAllowedOrigins(""),
  });
  const r = await handlers.handleApply(ev("OPTIONS", "/beta/apply", { origin: ORIGIN }));
  assert.equal(r.statusCode, 403);
  assert.equal(hasCors(r.headers), false);
});
