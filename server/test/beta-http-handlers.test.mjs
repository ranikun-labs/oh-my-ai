// 베타 공개 HTTP 핸들러 테스트 (RPL-464). Function URL 형태 event를 직접 만든다. fake DynamoDB만 쓴다. AWS를 호출하지 않는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeDynamo, commands } from "./oauth/fake-dynamo.mjs";
import { installNumericConditions } from "./beta-numeric-conditions.test.mjs";
import { createApplicationStore } from "../beta/application-store.mjs";
import { createInviteStore } from "../beta/invite-store.mjs";
import { createBetaHttpHandlers, SIGNUP_COOKIE } from "../beta/http-handlers.mjs";
import { createSignupGate } from "../beta/signup-gate.mjs";
import { createOwnerContext } from "../beta/owner-context.mjs";
const OWNER = createOwnerContext({ approvalRef: "RPL-464-test-decide" });

// 테스트용 Identity 예약 응답(항상 확정). 실제 Identity 연결은 이 PR 범위 밖이다.
const okIdentity = () => ({ reserveSignup: async (input) => ({ generation: 1, ticketHash: input.ticketHash, ticketExpiresAt: new Date(input.ticketExpiresAt * 1000).toISOString() }) });

const TABLE = "beta-http-test";
const ORIGIN = "https://beta.invalid";
const EMAIL = "http-user@example.com";

function setup({ flagOn = true, counting = false } = {}) {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  let t = 1_000_000;
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => t };
  const applicationStore = createApplicationStore(opts);
  const inviteStore = createInviteStore(opts);
  const calls = { apply: 0, inspect: 0, consume: 0 };
  const countedInvite = {
    inspectInvite: (...a) => { calls.inspect += 1; return inviteStore.inspectInvite(...a); },
    consumeInvite: (...a) => { calls.consume += 1; return inviteStore.consumeInvite(...a); },
    recordReservedGeneration: (...a) => inviteStore.recordReservedGeneration(...a),
  };
  const gateInvite = counting ? countedInvite : inviteStore;
  const gate = createSignupGate({ inviteStore: gateInvite, identityPort: okIdentity(), now: () => t });
  const stores = counting
    ? { applicationStore: { submitApplication: (...a) => { calls.apply += 1; return applicationStore.submitApplication(...a); } }, inviteStore: countedInvite, acceptInvite: gate.acceptInvite }
    : { applicationStore, inviteStore, acceptInvite: gate.acceptInvite };
  const handlers = createBetaHttpHandlers({ stores, flags: { BETA_PUBLIC_API: flagOn }, allowedOrigins: [ORIGIN] });
  return { fake, handlers, applicationStore, inviteStore, calls, setTime: (v) => { t = v; }, now: () => t, dumpText: () => JSON.stringify(fake.dump()) };
}

const postEvent = (path, body, headers = {}) => ({
  requestContext: { http: { method: "POST", path } },
  headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
  isBase64Encoded: false,
});
// 확인은 POST 본문으로 토큰을 받는다(URL 쿼리에는 받지 않는다).
const inspectEvent = (token, headers = {}) => postEvent("/beta/invite", token === undefined ? {} : { token }, headers);

async function readyToken(s, email = EMAIL) {
  await s.applicationStore.submitApplication({ email, name: "테스트 사용자" });
  await s.applicationStore.decideApplication({ owner: OWNER, email, decision: "approved", decisionRef: "RPL-464-http" });
  const issued = await s.inviteStore.issueInvite({ email });
  return issued.token;
}

async function captureOutput(fn) {
  const chunks = [];
  const saved = {};
  for (const m of ["log", "info", "warn", "error", "debug"]) {
    saved[m] = console[m];
    console[m] = (...a) => chunks.push(a.map(String).join(" "));
  }
  const savedOut = process.stdout.write;
  const savedErr = process.stderr.write;
  process.stdout.write = (c) => { chunks.push(String(c)); return true; };
  process.stderr.write = (c) => { chunks.push(String(c)); return true; };
  try {
    return { result: await fn(), text: chunks.join("\n") };
  } finally {
    for (const m of Object.keys(saved)) console[m] = saved[m];
    process.stdout.write = savedOut;
    process.stderr.write = savedErr;
  }
}

// --- 기능 스위치 ---

test("스위치가 OFF이면 세 핸들러 모두 404이고 저장소를 호출하지 않는다", async () => {
  const s = setup({ flagOn: false, counting: true });
  const token = await readyToken(s);
  const before = s.dumpText();
  const results = [
    await s.handlers.handleApply(postEvent("/beta/apply", { email: "x@example.com", name: "x", ageConfirmed: true })),
    await s.handlers.handleInspect(inspectEvent(token)),
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token })),
  ];
  for (const r of results) assert.equal(r.statusCode, 404);
  assert.deepEqual(s.calls, { apply: 0, inspect: 0, consume: 0 }, "저장소 호출이 없다");
  assert.equal(s.dumpText(), before, "저장 상태가 바뀌지 않는다");
});

test("스위치 값이 true가 아니면(문자열 'on' 등) OFF로 본다", async () => {
  const fake = createFakeDynamo({ schemas: { [TABLE]: ["pk"] } });
  installNumericConditions(fake);
  const opts = { client: fake.client, commands, tableName: TABLE, now: () => 1 };
  const h = createBetaHttpHandlers({
    stores: {
      applicationStore: createApplicationStore(opts),
      inviteStore: createInviteStore(opts),
      acceptInvite: createSignupGate({ inviteStore: createInviteStore(opts), identityPort: okIdentity(), now: opts.now }).acceptInvite,
    },
    flags: { BETA_PUBLIC_API: "on" },
    allowedOrigins: [ORIGIN],
  });
  assert.equal((await h.handleApply(postEvent("/beta/apply", { email: "a@example.com", name: "a" }))).statusCode, 404);
});

// --- 응답 헤더 ---

test("모든 응답에 Cache-Control: no-store와 Referrer-Policy: no-referrer가 있다(성공·실패·404·403 포함)", async () => {
  const s = setup();
  const token = await readyToken(s);
  const responses = [
    await s.handlers.handleApply(postEvent("/beta/apply", { email: EMAIL, name: "n", ageConfirmed: true })),
    await s.handlers.handleInspect(inspectEvent(token)),
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token })),
    await s.handlers.handleApply(postEvent("/beta/apply", { email: EMAIL, name: "n" }, { origin: "https://evil.invalid" })),
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", "not json")),
  ];
  for (const r of responses) {
    assert.equal(r.headers["Cache-Control"], "no-store");
    assert.equal(r.headers["Referrer-Policy"], "no-referrer");
  }
  const off = setup({ flagOn: false });
  const r404 = await off.handlers.handleInspect(inspectEvent("x"));
  assert.equal(r404.headers["Cache-Control"], "no-store");
  assert.equal(r404.headers["Referrer-Policy"], "no-referrer");
});

// --- 신청 응답 ---

test("신청과 재신청의 응답(상태 코드·헤더·본문)이 같고, 본문에 신청 정보가 없다", async () => {
  const s = setup();
  const first = await s.handlers.handleApply(postEvent("/beta/apply", { email: EMAIL, name: "최초", ageConfirmed: true }));
  const second = await s.handlers.handleApply(postEvent("/beta/apply", { email: EMAIL.toUpperCase(), name: "재신청", ageConfirmed: true }));
  assert.equal(first.statusCode, 200);
  assert.deepEqual(second, first);
  assert.equal(first.body, '{"status":"received"}');
  for (const leak of ["최초", "재신청", "pending", "applicationId", EMAIL]) assert.equal(first.body.includes(leak), false, leak);
});

test("신청 입력 검증: 이메일 형식·길이, 이름 누락은 일반 오류 응답이다", async () => {
  const s = setup();
  const bad = [
    postEvent("/beta/apply", { email: "not-an-email", name: "x" }),
    postEvent("/beta/apply", { email: `${"a".repeat(250)}@example.com`, name: "x" }),
    postEvent("/beta/apply", { email: EMAIL }),
  ];
  const outs = [];
  for (const e of bad) outs.push(await s.handlers.handleApply(e));
  for (const r of outs) {
    assert.equal(r.statusCode, 400);
    assert.equal(r.body, '{"error":"요청을 처리할 수 없다"}');
  }
});

test("신청 본문 제한: 크기 초과, Content-Type 불일치, 깨진 JSON은 거부한다", async () => {
  const s = setup();
  const longName = await s.handlers.handleApply(postEvent("/beta/apply", { email: EMAIL, name: "x".repeat(101), ageConfirmed: true }));
  assert.equal(longName.statusCode, 400, "이름 길이 상한(100) 초과");
  const big = await s.handlers.handleApply(postEvent("/beta/apply", { email: EMAIL, name: "x".repeat(5000), ageConfirmed: true }));
  assert.equal(big.statusCode, 413, "본문 크기 상한 초과");
  const huge = await s.handlers.handleApply(postEvent("/beta/apply", "x".repeat(5000)));
  assert.equal(huge.statusCode, 413);
  const ct = await s.handlers.handleApply(postEvent("/beta/apply", { email: EMAIL, name: "x" }, { "content-type": "text/plain" }));
  assert.equal(ct.statusCode, 415);
  const broken = await s.handlers.handleApply(postEvent("/beta/apply", "{nope"));
  assert.equal(broken.statusCode, 400);
});

// --- 허용 Origin ---

test("POST 요청은 허용 Origin 밖이면 403이고 저장소를 호출하지 않는다", async () => {
  const s = setup({ counting: true });
  const evil = await s.handlers.handleApply(postEvent("/beta/apply", { email: EMAIL, name: "x" }, { origin: "https://evil.invalid" }));
  assert.equal(evil.statusCode, 403);
  const none = await s.handlers.handleApply({ ...postEvent("/beta/apply", { email: EMAIL, name: "x" }), headers: { "content-type": "application/json" } });
  assert.equal(none.statusCode, 403, "Origin 헤더가 없어도 거부");
  assert.equal(s.calls.apply, 0);
});

// --- 초대 확인(POST) ---

test("확인 토큰이 URL 쿼리로 오면 읽지 않고 400이며 저장소를 호출하지 않는다", async () => {
  const s = setup({ counting: true });
  const token = await readyToken(s);
  const r = await s.handlers.handleInspect({
    requestContext: { http: { method: "POST", path: "/beta/invite" } },
    headers: { "content-type": "application/json", origin: ORIGIN },
    queryStringParameters: { token },
    body: JSON.stringify({}),
    isBase64Encoded: false,
  });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.includes(token), false);
  assert.equal(s.calls.inspect, 0);
});

test("확인 요청은 GET이면 405이고 허용 Origin 밖이면 403이다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const get = await s.handlers.handleInspect({ requestContext: { http: { method: "GET", path: "/beta/invite" } }, headers: { origin: ORIGIN }, queryStringParameters: {} });
  assert.equal(get.statusCode, 405);
  const evil = await s.handlers.handleInspect(inspectEvent(token, { origin: "https://evil.invalid" }));
  assert.equal(evil.statusCode, 403);
});

test("확인(POST)은 상태를 바꾸지 않는다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const before = s.dumpText();
  const callsBefore = s.fake.client.calls.length;
  for (let i = 0; i < 3; i += 1) {
    const r = await s.handlers.handleInspect(inspectEvent(token));
    assert.equal(r.body, '{"valid":true}');
  }
  const writes = s.fake.client.calls.slice(callsBefore).filter((n) => n !== "GetCommand");
  assert.deepEqual(writes, []);
  assert.equal(s.dumpText(), before);
});

test("초대 확인(POST)의 무효 사유(invalid, consumed, expired, not_approved, 형식 오류)는 하나의 응답으로 합쳐진다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const reasons = [];
  reasons.push(await s.handlers.handleInspect(inspectEvent("A".repeat(43)))); // invalid
  reasons.push(await s.handlers.handleInspect(inspectEvent("short"))); // 형식 오류
  reasons.push(await s.handlers.handleInspect(inspectEvent())); // 토큰 없음
  await s.inviteStore.consumeInvite({ token });
  reasons.push(await s.handlers.handleInspect(inspectEvent(token))); // consumed
  await s.applicationStore.submitApplication({ email: "pend@example.com", name: "p" });
  const pendingIssue = await s.inviteStore.issueInvite({ email: "pend@example.com" }); // not_approved (issue 실패라 토큰 없음)
  assert.equal(pendingIssue.ok, false);
  const exp = await readyToken(s, "exp@example.com");
  s.setTime(s.now() + 72 * 3600);
  reasons.push(await s.handlers.handleInspect(inspectEvent(exp))); // expired
  const bodies = new Set(reasons.map((r) => r.body));
  assert.deepEqual([...bodies], ['{"valid":false}']);
  for (const r of reasons) assert.equal(r.statusCode, 200);
});

test("확인 토큰은 본문으로만 받고, 로그·오류 응답·저장에 토큰 원문이 나오지 않는다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const { result, text } = await captureOutput(async () => {
    const ok = await s.handlers.handleInspect(inspectEvent(token));
    const bad = await s.handlers.handleInspect(inspectEvent("Z".repeat(43)));
    return [ok, bad];
  });
  for (const r of result) assert.equal(JSON.stringify(r).includes(token), false, "응답에 원문 없음");
  assert.equal(text.includes(token), false, "로그·표준출력에 원문 없음");
  assert.equal(s.dumpText().includes(token), false, "저장에 원문 없음");
});

// --- 초대 수락(POST accept) ---

test("POST 동시 2건 중 1건만 성공하고 나머지는 같은 일반 오류를 받는다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const [a, b] = await Promise.all([
    s.handlers.handleAccept(postEvent("/beta/invite/accept", { token })),
    s.handlers.handleAccept(postEvent("/beta/invite/accept", { token })),
  ]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 400]);
  const loser = a.statusCode === 400 ? a : b;
  assert.equal(loser.body, '{"error":"요청을 처리할 수 없다"}');
});

test("accept 성공: 가입 티켓은 HttpOnly; Secure; SameSite=Lax 쿠키로만 나가고 본문에는 없다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const r = await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token }));
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, '{"status":"accepted"}');
  const setCookie = r.headers["Set-Cookie"];
  assert.match(setCookie, new RegExp(`^${SIGNUP_COOKIE}=[A-Za-z0-9_-]{43};`));
  for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/beta", "Max-Age=86400"]) {
    assert.ok(setCookie.includes(attr), attr);
  }
  const ticket = setCookie.slice(SIGNUP_COOKIE.length + 1, setCookie.indexOf(";"));
  assert.equal(r.body.includes(ticket), false, "본문에 티켓 없음");
});

test("accept 실패(소비됨, 잘못된 토큰, 형식 오류)는 같은 일반 오류 응답 하나로 합쳐진다", async () => {
  const s = setup();
  const token = await readyToken(s);
  await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token }));
  const outs = [
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token })), // consumed
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token: "A".repeat(43) })), // invalid
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token: "short" })), // 형식
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", {})), // 토큰 없음
  ];
  for (const r of outs) {
    assert.equal(r.statusCode, 400);
    assert.equal(r.body, '{"error":"요청을 처리할 수 없다"}');
    assert.equal(r.headers["Set-Cookie"], undefined);
  }
});

test("같은 이름의 쿠키가 2개 오면 거부하고 초대를 소비하지 않는다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const dup = await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token }, {
    cookie: `${SIGNUP_COOKIE}=${"A".repeat(43)}; ${SIGNUP_COOKIE}=${"B".repeat(43)}`,
  }));
  assert.equal(dup.statusCode, 400);
  assert.equal(dup.body, '{"error":"요청을 처리할 수 없다"}');
  // 초대는 그대로 남아 있어 쿠키 없이 정상 수락된다.
  const ok = await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token }));
  assert.equal(ok.statusCode, 200);
});

test("다른 이름의 쿠키만 있으면 거부하지 않는다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const r = await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token }, {
    cookie: `other=1; ${SIGNUP_COOKIE}x=2; session=abc`,
  }));
  assert.equal(r.statusCode, 200);
});

test("accept 토큰 원문은 로그·표준출력·오류 응답에 남지 않는다", async () => {
  const s = setup();
  const token = await readyToken(s);
  const { result, text } = await captureOutput(async () => [
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token })),
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token })),
    await s.handlers.handleAccept(postEvent("/beta/invite/accept", "{\"token\":\"" + token + "\"", {})),
  ]);
  for (const r of result) assert.equal(JSON.stringify(r).includes(token), false);
  assert.equal(text.includes(token), false);
});

// --- 정적 경계 ---

test("http-handlers.mjs는 operator.mjs를 import하지 않는다(정적 검사)", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "beta", "http-handlers.mjs"), "utf8");
  const imports = [...src.matchAll(/^\s*import[\s\S]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.deepEqual(imports.filter((p) => /operator/.test(p)), []);
});

// D-M02: 수락(accept)도 확인과 같이 쿼리 token을 거부한다. 정상 본문이 함께 와도 소비하지 않는다.
test("수락(accept)에 정상 본문과 ?token=을 함께 보내면 400으로 거부하고 소비 쓰기가 0회다", async () => {
  const s = setup({ counting: true });
  const token = await readyToken(s);
  const before = s.dumpText();
  const callsBefore = s.fake.client.calls.length;
  const r = await s.handlers.handleAccept({
    requestContext: { http: { method: "POST", path: "/beta/invite/accept" } },
    headers: { "content-type": "application/json", origin: ORIGIN },
    queryStringParameters: { token },
    body: JSON.stringify({ token }),
    isBase64Encoded: false,
  });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.includes(token), false, "응답에 토큰을 echo하지 않는다");
  assert.equal(s.calls.consume, 0, "소비 저장소 호출이 없다");
  const writes = s.fake.client.calls.slice(callsBefore).filter((n) => n !== "GetCommand");
  assert.deepEqual(writes, [], "쓰기 명령이 없다");
  assert.equal(s.dumpText(), before, "저장 상태가 바뀌지 않는다");
  // 같은 토큰을 쿼리 없이 본문으로 보내면 아직 소비 가능해야 한다(거부가 토큰을 망가뜨리지 않음).
  const ok = await s.handlers.handleAccept(postEvent("/beta/invite/accept", { token }));
  assert.equal(ok.statusCode, 200);
});
