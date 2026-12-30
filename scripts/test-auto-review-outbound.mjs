#!/usr/bin/env node
// RPL-541: 외부 전송 검사(scripts/lib/auto-review-outbound.mjs) 테스트. 오프라인이다. 네트워크·실제 키·유료 호출을 하지 않는다.
// 가짜 비밀값은 소스에 완성된 형태로 두지 않고, 조각을 이어 만든다. 실패 메시지에도 값은 나오지 않아야 한다.
import assert from "node:assert/strict";
import { checkOutbound, outboundReason } from "./lib/auto-review-outbound.mjs";
import { buildReviewRequest } from "./lib/auto-review-request.mjs";
import { API_URL, OAUTH_URL, runAutoReviewCi } from "./auto-review-ci.mjs";

// ---- 가짜 값(조각 이어 붙이기). 실제 자격 증명이 아니다. ----
const TAIL = "Qz7Lm3Vb9Xk2Hd5P";
const F = {
  aws: ["AKIA", "QZ7LM3VB9XK2HD5P"].join(""),
  ghp: ["ghp", "_", "Qz7Lm3Vb9Xk2Hd5PqW8rT4yN6uJ1cA0s"].join(""),
  sk: ["sk", "-ant-api03-", "Qz7Lm3Vb9Xk2Hd5PqW8rT"].join(""),
  slack: ["xox", "b-", "1234567890", "-Qz7Lm3Vb9Xk"].join(""),
  google: ["AI", "za", "SyQz7Lm3Vb9Xk2Hd5PqW8rT4yN6uJ1cA0sXY"].join(""),
  jwt: ["eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiJRejdMbTNWYjkifQ", ".", "Qz7Lm3Vb9Xk2Hd5PqW8"].join(""),
  pem: ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("") + "\nMIIEow" + TAIL + "\n-----END RSA PRIVATE KEY-----",
  url: ["postgres", "://", "dbuser", ":", TAIL, "@db.internal"].join(""),
  authHeader: ["authorization", ": ", TAIL, "1"].join(""),
};

const block = (text, path = "src/a.mjs") => checkOutbound({ files: [{ path, patch: text }], texts: [] });
const blocked = (text, kind) => {
  const r = block(text);
  assert.equal(r.ok, false, `막아야 하는데 통과함`);
  if (kind) assert.equal(r.kind, kind);
  return r;
};
const passes = (text, path) => assert.deepEqual(block(text, path), { ok: true }, "막으면 안 되는데 막힘");

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL ${name}: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

// ---- (가) 형식이 분명한 비밀값 ----
await check("(가) 개인키 블록을 막는다(추가 줄)", () => blocked(`+${F.pem}`, "개인키 블록"));
await check("(가) 서비스 토큰(sk-, ghp_, AKIA, xox, AIza, JWT)을 막는다", () => {
  for (const v of [F.sk, F.ghp, F.aws, F.slack, F.google, F.jwt]) blocked(`+const x = "${v}";`, "서비스 토큰·키");
});
await check("(가) Authorization 헤더의 실제 값을 막는다", () => blocked(`+${F.authHeader}`, "인증 헤더 값"));
await check("(가) 자격 증명이 든 접속 URL을 막는다", () => blocked(`+url=${F.url}`, "접속 URL 자격 증명"));
await check("(가) 문맥 줄(공백 시작)과 삭제 줄(-)의 토큰도 막는다", () => {
  blocked(` ${F.sk}`);
  blocked(`-const k = "${F.ghp}";`);
});

// ---- (나) 비밀번호·secret·token·api key 에 실제 값으로 보이는 상수 ----
await check("(나) YAML·.env·properties·HCL·JSON·코드 형식의 실제 값을 막는다", () => {
  blocked(`+  password: "${TAIL}"`, "비밀번호·토큰 값 할당");
  blocked(`+DB_PASSWORD=${TAIL}`, "비밀번호·토큰 값 할당");
  blocked(`+db.password=${TAIL}`, "비밀번호·토큰 값 할당");
  blocked(`+password = "${TAIL}"`, "비밀번호·토큰 값 할당");
  blocked(`+  "api_key": "${TAIL}"`, "비밀번호·토큰 값 할당");
  blocked(`+const token = "${TAIL}";`, "비밀번호·토큰 값 할당");
});
await check("(나) 막으면 안 되는 것: 타입 선언·호출·환경 변수 참조·빈 값·placeholder·예시 값", () => {
  for (const line of [
    "+token: string;",
    "+  token?: string | null",
    "+const token = getToken(req);",
    "+password = process.env.DB_PASSWORD",
    "+API_KEY=${{ secrets.API_KEY }}",
    "+token: ${VAR_TOKEN1234}",
    '+password: ""',
    "+password: <placeholder-value-123>",
    "+API_KEY=example-key-123456",
    '+token: "your-token-here-12"',
    "+비밀번호 재설정 흐름을 고침",
  ]) passes(line);
});
await check("(나) 막으면 안 되는 것: 공개 인증서 블록과 sk- 가 단어 중간에 든 일반 식별자", () => {
  passes(`+-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUA${TAIL}\n-----END CERTIFICATE-----`);
  passes("+const label = 'risk-management-tool-2024abc';");
});

// ---- (다) 비공개 자료 경로 ----
await check("(다) 비공개 자료 경로를 내용과 무관하게 막는다", () => {
  for (const path of [
    ".env",
    "config/.env.production",
    "certs/server.pem",
    "certs/server.key",
    "certs/a.p12",
    "certs/a.pfx",
    "certs/a.jks",
    "infra/prod.tfvars",
    "infra/terraform.tfstate.backup",
    "profiles/local/settings.json",
    "config/credentials.json",
    "home/id_rsa",
  ]) {
    const r = checkOutbound({ files: [{ path, patch: "+x = 1" }], texts: [] });
    assert.equal(r.ok, false, path);
    assert.equal(r.kind, "비공개 자료 파일");
  }
});
await check("(다) .env.example 은 경로는 허용하고 내용은 검사한다", () => {
  passes("+DB_PASSWORD=changeme", ".env.example");
  const r = block(`+DB_PASSWORD=${TAIL}`, ".env.example");
  assert.equal(r.ok, false);
});
await check("(다) 비슷한 이름의 일반 파일은 막지 않는다", () => {
  passes("+export const a = 1;", "src/token-utils.mjs");
  passes("+# guide", "docs/credentials-guide.md");
});

// ---- 목적(제목·본문)과 삭제 줄 ----
await check("목적(제목·본문)에 든 비밀값을 막는다", () => {
  const r = checkOutbound({ files: [{ path: "a.mjs", patch: "+x" }], texts: [{ label: "PR 본문", text: `설명\n${F.sk}` }] });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "서비스 토큰·키");
  assert.equal(r.path, "PR 본문");
});
await check("목적 제목의 비밀번호 할당을 막는다", () => {
  const r = checkOutbound({ files: [{ path: "a.mjs", patch: "+x" }], texts: [{ label: "PR 제목", text: `password: ${TAIL}` }] });
  assert.equal(r.ok, false);
});

// ---- 판정 불가: 절대 ok:true 로 넘기지 않는다 ----
await check("판정 불가: 입력 형식이 이상하면 ok:false, kind 판정 불가", () => {
  const bad = [
    undefined,
    null,
    {},
    { files: "x", texts: [] },
    { files: [], texts: undefined },
    { files: [{ path: "a.mjs" }], texts: [] },
    { files: [{ path: 3, patch: "+x" }], texts: [] },
    { files: [], texts: [{ label: "PR 제목" }] },
    { files: [], texts: [null] },
  ];
  for (const input of bad) {
    const r = checkOutbound(input);
    assert.equal(r.ok, false);
    assert.equal(r.kind, "판정 불가");
  }
});
await check("판정 불가: 검사 중 예외(getter 가 던짐)도 ok:false 로 바뀐다", () => {
  const evil = {};
  Object.defineProperty(evil, "path", { get() { throw new Error("boom"); }, enumerable: true });
  const r = checkOutbound({ files: [evil], texts: [] });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "판정 불가");
});
await check("아무것도 없는 입력은 통과한다(판정 가능한 빈 입력)", () => {
  assert.deepEqual(checkOutbound({ files: [], texts: [] }), { ok: true });
});

// ---- 사유 문구: 값·길이·줄 내용이 나오지 않는다 ----
await check("사유 문구에 값이 나오지 않고 경로는 정리된다", () => {
  const dirty = `path\u0007${F.sk}/x`;
  const r = checkOutbound({ files: [{ path: dirty, patch: `+${F.sk}` }], texts: [] });
  const reason = outboundReason(r);
  assert.ok(reason.startsWith("외부 전송 차단: 서비스 토큰·키 의심("), reason);
  assert.ok(!reason.includes(TAIL) && !reason.includes(F.sk), "사유에 값이 나왔다");
  assert.ok(!/[\u0000-\u001F]/.test(reason), "제어 문자가 남았다");
});

// ---- buildReviewRequest 와 CI 경로 ----
const HEAD = "a".repeat(40);
const baseReq = (over = {}) => ({
  pr: 541,
  headSha: HEAD,
  files: [{ path: "src/a.mjs", patch: "+x = 1" }],
  model: "review-model-fake",
  effort: "high",
  maxInputBytes: 100000,
  maxTokens: 2000,
  ...over,
});

await check("buildReviewRequest: 패치의 비밀값이면 blocked, 사유에 값이 없다", () => {
  const r = buildReviewRequest(baseReq({ files: [{ path: "src/a.mjs", patch: `+k = "${F.ghp}"` }] }));
  assert.equal(r.blocked, true);
  assert.ok(r.reason.startsWith("외부 전송 차단"), r.reason);
  assert.ok(!r.reason.includes(F.ghp));
  assert.notEqual(r.overLimit, true);
});
await check("buildReviewRequest: 목적(제목·본문)의 비밀값이면 blocked", () => {
  const r = buildReviewRequest(baseReq({ purpose: { title: "제목", body: `본문 ${F.aws}`, truncated: false } }));
  assert.equal(r.blocked, true);
  assert.ok(!r.reason.includes(F.aws));
});
await check("buildReviewRequest: 안전한 입력은 그대로 요청을 만든다", () => {
  const r = buildReviewRequest(baseReq({ purpose: { title: "제목", body: "본문", truncated: false } }));
  assert.equal(r.blocked, false);
  assert.ok(r.request.messages[0].content.includes("제목"));
});

await check("CI: 막힌 요청은 인증 교환과 Messages 호출 0회로 끝난다", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    throw new Error("호출되면 안 됨");
  };
  const patch = `+const k = "${F.sk}";`;
  const git = (args) => (args.includes("--name-only") ? "src/a.mjs\0" : args.includes("merge-base") ? "" : patch);
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "REQ-FAKE-0001",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_FAKE",
    ANTHROPIC_ORGANIZATION_ID: "org-FAKE",
    AI_REVIEW_MODEL: "claude-test-model",
  };
  const r = await runAutoReviewCi({ repo: "ranikun-labs/oh-my-ai", pr: 541, headSha: HEAD, baseSha: "b".repeat(40), env, fetchImpl, git });
  assert.equal(calls.filter((c) => c.url === API_URL || c.url === OAUTH_URL).length, 0);
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
  assert.ok(String(r.reason).startsWith("외부 전송 차단"), String(r.reason));
  assert.ok(!JSON.stringify(r).includes(F.sk));
});

// ---- 큰 입력: 되돌아가기로 느려지지 않고 정상 종료 ----
await check("큰 입력(200KB 근처): 키워드·URL·인증 문자열 반복에도 정상 종료", () => {
  const big = [
    "token".repeat(40000),
    "a".repeat(200000),
    "x://".repeat(50000),
    "authorization:".repeat(15000),
    "password=" + "b".repeat(190000),
  ];
  for (const text of big) {
    const r = block(text);
    assert.equal(typeof r.ok, "boolean");
  }
  assert.equal(block("a".repeat(200000)).ok, true);
});

if (failures > 0) {
  console.log(`\n${failures}개 실패`);
  process.exit(1);
}
console.log("\n외부 전송 검사 시험 모두 통과");
