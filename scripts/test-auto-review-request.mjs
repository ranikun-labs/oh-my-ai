#!/usr/bin/env node
// RPL-541: AUTO 검수 요청 생성·응답 검증·실패 분류·정책 로드 테스트(오프라인).
// 가짜 응답 객체만 쓴다. 네트워크·API Key·실제 모델 호출을 하지 않는다.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReviewRequest, parseReviewResponse, classifyApiFailure } from "./lib/auto-review-request.mjs";
import { loadAutoReviewPolicy, DEFAULT_REVIEW_POLICY_PATH } from "./lib/auto-review.mjs";

const HEAD = "a".repeat(40);
const MODEL = "review-model-fake";
const SENTINEL = "SENTINEL-DO-NOT-ECHO";

function baseReq(over = {}) {
  return {
    pr: 541,
    headSha: HEAD,
    files: [{ path: "docs/a.md", patch: "+hello" }],
    model: MODEL,
    effort: "high",
    maxInputBytes: 100000,
    maxTokens: 2000,
    ...over,
  };
}

const verdict = (over = {}) => ({
  verdict: "MERGE_READY",
  blocker: 0,
  major: 0,
  minor: 0,
  reviewed_files: ["docs/a.md"],
  ...over,
});

// Messages API 응답 모양의 가짜 객체. text 블록 하나에 판정 JSON 문자열을 넣는다.
const apiResponse = (body, over = {}) => ({
  model: "resp-model-fake",
  stop_reason: "end_turn",
  content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
  ...over,
});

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

// ---- buildReviewRequest ----

await check("요청 생성: 정상 입력이면 blocked 아님, 모델·max_tokens 설정, 도구 필드 없음", () => {
  const r = buildReviewRequest(baseReq());
  assert.equal(r.blocked, false);
  assert.equal(r.request.model, MODEL);
  assert.equal(r.request.max_tokens, 2000);
  assert.ok(Array.isArray(r.request.messages) && r.request.messages.length >= 1);
  assert.equal("tools" in r.request, false, "도구 필드가 있다");
});

await check("요청 생성: PR 제목·본문·커밋 메시지를 요청에 넣지 않는다", () => {
  const r = buildReviewRequest(baseReq({ pr: { number: 541, title: "TITLE-LEAK", body: "BODY-LEAK", commits: ["COMMIT-LEAK"] } }));
  assert.equal(r.blocked, false);
  const s = JSON.stringify(r.request);
  for (const leak of ["TITLE-LEAK", "BODY-LEAK", "COMMIT-LEAK"]) assert.ok(!s.includes(leak), `누출: ${leak}`);
});

await check("요청 생성: diff 는 무작위 경계로 감싸 신뢰할 수 없는 데이터로 표시한다", () => {
  const r1 = buildReviewRequest(baseReq());
  const r2 = buildReviewRequest(baseReq());
  const text1 = JSON.stringify(r1.request);
  const nonce1 = /UNTRUSTED-DIFF-([0-9a-f]{16,})/.exec(text1)?.[1];
  assert.ok(nonce1, "경계 문자열이 없다");
  assert.equal(text1.split(nonce1).length - 1, 2, "경계 시작·끝이 짝으로 있어야 한다");
  assert.ok(r1.request.system.includes("신뢰할 수 없는"), "system 에 불신 데이터 안내가 없다");
  const nonce2 = /UNTRUSTED-DIFF-([0-9a-f]{16,})/.exec(JSON.stringify(r2.request))?.[1];
  assert.notEqual(nonce1, nonce2, "경계가 매번 같다");
});

await check("요청 생성: 입력 바이트 상한을 넘으면 blocked(사유에 상한 포함)", () => {
  const r = buildReviewRequest(baseReq({ maxInputBytes: 10 }));
  assert.equal(r.blocked, true);
  assert.match(r.reason, /상한/);
});

await check("요청 생성: patch 가 없으면(undefined) blocked", () => {
  const r = buildReviewRequest(baseReq({ files: [{ path: "docs/a.md" }] }));
  assert.equal(r.blocked, true);
  assert.match(r.reason, /patch/);
});

await check("요청 생성: patch 가 null 이면 blocked", () => {
  const r = buildReviewRequest(baseReq({ files: [{ path: "docs/a.md", patch: null }] }));
  assert.equal(r.blocked, true);
});

await check("요청 생성: 잘림 표시(truncated)가 있으면 blocked", () => {
  const r = buildReviewRequest(baseReq({ files: [{ path: "docs/a.md", patch: "+x", truncated: true }] }));
  assert.equal(r.blocked, true);
  assert.match(r.reason, /잘림/);
});

await check("요청 생성: 파일 목록이 비었거나 HEAD 형식이 틀리면 blocked", () => {
  assert.equal(buildReviewRequest(baseReq({ files: [] })).blocked, true);
  assert.equal(buildReviewRequest(baseReq({ headSha: "abc" })).blocked, true);
});

// ---- parseReviewResponse ----

const CHANGED = ["docs/a.md"];

await check("응답 검증: 정상 MERGE_READY 는 OK, 응답 model 을 기록, 관측 강도는 null(UNKNOWN)", () => {
  const r = parseReviewResponse(apiResponse(verdict()), CHANGED);
  assert.equal(r.status, "OK");
  assert.equal(r.verdict, "MERGE_READY");
  assert.equal(r.model, "resp-model-fake");
  assert.equal(r.effortObserved, null);
});

await check("응답 검증: 응답에 model 이 없으면 null", () => {
  const r = parseReviewResponse(apiResponse(verdict(), { model: undefined }), CHANGED);
  assert.equal(r.status, "OK");
  assert.equal(r.model, null);
});

await check("응답 검증: MERGE_READY 인데 major 1 이면 ERROR", () => {
  const r = parseReviewResponse(apiResponse(verdict({ major: 1 })), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: MERGE_READY 인데 blocker 1 이면 ERROR", () => {
  const r = parseReviewResponse(apiResponse(verdict({ blocker: 1 })), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: CHANGES_REQUIRED 는 major 가 있어도 OK", () => {
  const r = parseReviewResponse(apiResponse(verdict({ verdict: "CHANGES_REQUIRED", major: 1 })), CHANGED);
  assert.equal(r.status, "OK");
  assert.equal(r.verdict, "CHANGES_REQUIRED");
});

await check("응답 검증: JSON 이 아니면 ERROR", () => {
  const r = parseReviewResponse(apiResponse("검토 결과는 좋습니다"), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: 코드 펜스로 감싼 JSON 은 엄격 파싱에서 ERROR", () => {
  const r = parseReviewResponse(apiResponse("```json\n" + JSON.stringify(verdict()) + "\n```"), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: reviewed_files 가 변경 파일과 다르면(누락) ERROR", () => {
  const r = parseReviewResponse(apiResponse(verdict({ reviewed_files: [] })), ["docs/a.md", "docs/b.md"]);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: reviewed_files 에 변경되지 않은 파일이 있으면 ERROR", () => {
  const r = parseReviewResponse(apiResponse(verdict({ reviewed_files: ["docs/a.md", "docs/x.md"] })), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: reviewed_files 에 중복이 있으면 ERROR", () => {
  const r = parseReviewResponse(apiResponse(verdict({ reviewed_files: ["docs/a.md", "docs/a.md"] })), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: 알 수 없는 verdict 값이면 ERROR", () => {
  const r = parseReviewResponse(apiResponse(verdict({ verdict: "PASS" })), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: 필드가 빠지면(minor 없음) ERROR", () => {
  const body = verdict();
  delete body.minor;
  assert.equal(parseReviewResponse(apiResponse(body), CHANGED).status, "ERROR");
});

await check("응답 검증: 알 수 없는 추가 필드가 있으면 ERROR(엄격 파싱)", () => {
  const r = parseReviewResponse(apiResponse(verdict({ extra: "x" })), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증: 음수·비정수 카운트면 ERROR", () => {
  assert.equal(parseReviewResponse(apiResponse(verdict({ minor: -1 })), CHANGED).status, "ERROR");
  assert.equal(parseReviewResponse(apiResponse(verdict({ blocker: 0.5 })), CHANGED).status, "ERROR");
});

await check("응답 검증: 도구 사용 블록(tool_use)이 있으면 ERROR", () => {
  const r = parseReviewResponse(apiResponse(verdict(), { content: [{ type: "tool_use", id: "t", name: "x", input: {} }] }), CHANGED);
  assert.equal(r.status, "ERROR");
});

// RPL-541 MINOR-3: end_turn 만 허용한다. 기대값은 이 규칙으로 바뀌었다.
await check("응답 검증 MINOR-3: stop_reason 이 end_turn 이 아니면 ERROR(max_tokens·refusal·pause_turn·null·누락)", () => {
  for (const sr of ["max_tokens", "refusal", "pause_turn", null, undefined]) {
    const r = parseReviewResponse(apiResponse(verdict(), { stop_reason: sr }), CHANGED);
    assert.equal(r.status, "ERROR", `stop_reason=${String(sr)}`);
  }
});

await check("응답 검증 MINOR-3: 최상위 키가 중복이면 ERROR(반례: CHANGES_REQUIRED 뒤 MERGE_READY 로 덮어써 통과시키지 않음)", () => {
  const text = '{"verdict":"CHANGES_REQUIRED","verdict":"MERGE_READY","blocker":0,"major":0,"minor":0,"reviewed_files":["docs/a.md"]}';
  const r = parseReviewResponse(apiResponse(text), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("응답 검증 MINOR-3: 이스케이프로 숨긴 중복 키도 디코드 후 비교해 ERROR", () => {
  const text = '{"verdict":"CHANGES_REQUIRED","verd\\u0069ct":"MERGE_READY","blocker":0,"major":0,"minor":0,"reviewed_files":["docs/a.md"]}';
  const r = parseReviewResponse(apiResponse(text), CHANGED);
  assert.equal(r.status, "ERROR");
});

// RPL-541 RESP: adaptive thinking 이 켜진 모델은 thinking·redacted_thinking 블록을 먼저 낸다. 이 블록만 무시하고, 나머지는 text 1개여야 한다.
const THINK_SECRET = "THINKING-SECRET-DO-NOT-LEAK";
const thinkBlock = { type: "thinking", thinking: THINK_SECRET, signature: "sig-fake" };
const redactedBlock = { type: "redacted_thinking", data: THINK_SECRET };
const textBlock = (body) => ({ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) });

await check("RESP-1: thinking + text 1개는 OK 이고 thinking 원문은 결과에 없다", () => {
  const r = parseReviewResponse(apiResponse(null, { content: [thinkBlock, textBlock(verdict())] }), CHANGED);
  assert.equal(r.status, "OK", r.reason);
  assert.equal(r.verdict, "MERGE_READY");
  assert.ok(!JSON.stringify(r).includes(THINK_SECRET), "thinking 원문이 결과에 실렸다");
});

await check("RESP-2: redacted_thinking + text 1개는 OK", () => {
  const r = parseReviewResponse(apiResponse(null, { content: [redactedBlock, textBlock(verdict())] }), CHANGED);
  assert.equal(r.status, "OK", r.reason);
  assert.ok(!JSON.stringify(r).includes(THINK_SECRET));
});

await check("RESP-3: thinking 만 있고 text 가 없으면 ERROR", () => {
  const r = parseReviewResponse(apiResponse(null, { content: [thinkBlock] }), CHANGED);
  assert.equal(r.status, "ERROR");
  assert.ok(!JSON.stringify(r).includes(THINK_SECRET), "오류 사유에 thinking 원문이 있다");
});

await check("RESP-4: thinking + tool_use 는 ERROR(tool_use 는 무시하지 않는다)", () => {
  const r = parseReviewResponse(apiResponse(null, { content: [thinkBlock, { type: "tool_use", id: "t", name: "x", input: {} }] }), CHANGED);
  assert.equal(r.status, "ERROR");
  assert.ok(!JSON.stringify(r).includes(THINK_SECRET));
});

await check("RESP-5: thinking + text 2개는 ERROR", () => {
  const r = parseReviewResponse(apiResponse(null, { content: [thinkBlock, textBlock(verdict()), textBlock(verdict())] }), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("RESP-6: thinking + text 라도 stop_reason 이 max_tokens 면 ERROR", () => {
  const r = parseReviewResponse(apiResponse(null, { content: [thinkBlock, textBlock(verdict())], stop_reason: "max_tokens" }), CHANGED);
  assert.equal(r.status, "ERROR");
});

await check("RESP-7: 알 수 없는 블록(null 항목 포함)은 thinking 으로 무시하지 않고 ERROR", () => {
  assert.equal(parseReviewResponse(apiResponse(null, { content: [null, textBlock(verdict())] }), CHANGED).status, "ERROR");
  assert.equal(parseReviewResponse(apiResponse(null, { content: [{ type: "server_tool_use" }, textBlock(verdict())] }), CHANGED).status, "ERROR");
});

// ---- buildReviewRequest effort (RPL-541 EFFORT) ----

await check("EFFORT-1: effort medium 이면 output_config.effort 로 보내고 최상위 effort 는 없다", () => {
  const r = buildReviewRequest(baseReq({ effort: "medium" }));
  assert.equal(r.blocked, false);
  assert.deepEqual(r.request.output_config, { effort: "medium" });
  assert.equal("effort" in r.request, false, "최상위 effort 필드가 있다");
  assert.equal(r.meta.requestedEffort, "medium");
});

await check("EFFORT-2: 허용값 low·medium·high·xhigh·max 는 모두 통과한다", () => {
  for (const e of ["low", "medium", "high", "xhigh", "max"]) {
    const r = buildReviewRequest(baseReq({ effort: e }));
    assert.equal(r.blocked, false, e);
    assert.equal(r.request.output_config.effort, e);
  }
});

await check("EFFORT-3: effort 가 null 이면 output_config 를 만들지 않는다(모델 기본값)", () => {
  const r = buildReviewRequest(baseReq({ effort: null }));
  assert.equal(r.blocked, false);
  assert.equal("output_config" in r.request, false);
  assert.equal(r.meta.requestedEffort, null);
});

await check("EFFORT-4: 허용 밖 effort 는 호출 전에 blocked(대소문자·빈 값·숫자·임의 문자열 포함)", () => {
  for (const e of ["MEDIUM", "turbo", "", " high", 1, true, {}]) {
    const r = buildReviewRequest(baseReq({ effort: e }));
    assert.equal(r.blocked, true, JSON.stringify(e));
    assert.match(r.reason, /추론 강도/);
  }
});

// ---- classifyApiFailure ----

const env = (r) => r.failureClass === "environment" && r.kind === "API_OR_USAGE";

await check("실패 분류: 400 잔액 부족(credit balance is too low)은 environment API_OR_USAGE", () => {
  const r = classifyApiFailure({ status: 400, errorType: "invalid_request_error", message: "Your credit balance is too low to access the API" });
  assert.ok(env(r));
  assert.equal(r.invariantKey, "auto-review:api:400");
});

await check("실패 분류: 400 spend limit 메시지도 environment API_OR_USAGE", () => {
  const r = classifyApiFailure({ status: 400, message: "Exceeded the monthly spend limit" });
  assert.ok(env(r));
});

await check("실패 분류: 429 는 environment API_OR_USAGE(spend cap 포함)", () => {
  const r = classifyApiFailure({ status: 429, message: "spend cap reached" });
  assert.ok(env(r));
  assert.equal(r.invariantKey, "auto-review:api:429");
});

await check("실패 분류: 402 는 environment API_OR_USAGE", () => {
  assert.ok(env(classifyApiFailure({ status: 402 })));
});

await check("실패 분류: 529·500 은 environment API_OR_USAGE", () => {
  assert.ok(env(classifyApiFailure({ status: 529 })));
  const r500 = classifyApiFailure({ status: 500 });
  assert.ok(env(r500));
  assert.equal(r500.invariantKey, "auto-review:api:500");
});

await check("실패 분류: 네트워크 오류는 environment API_OR_USAGE(network)", () => {
  const r = classifyApiFailure({ networkError: true });
  assert.ok(env(r));
  assert.equal(r.invariantKey, "auto-review:api:network");
});

// RPL-541 MINOR-2: 잔액·한도 400 외의 4xx 는 요청 결함(code)이고 고정 키를 가진다. 기대값을 이 규칙으로 바꾼다(이전 기대는 environment 였음).
await check("실패 분류 MINOR-2: 400 invalid_request·404·413·422 는 code 결함이고 auto-review:request:<status> 키를 가진다", () => {
  for (const s of [400, 404, 413, 422]) {
    const r = classifyApiFailure({ status: s, message: "messages: field required" });
    assert.equal(r.failureClass, "code", `status ${s}`);
    assert.equal(r.invariantKey, `auto-review:request:${s}`);
  }
});

await check("실패 분류 MINOR-2: 401·403 은 environment 로 분류한다(접근 거절)", () => {
  for (const s of [401, 403]) {
    const r = classifyApiFailure({ status: s });
    assert.equal(r.failureClass, "environment", `status ${s}`);
    assert.equal(r.invariantKey, `auto-review:api:${s}`);
  }
});

await check("실패 분류 MINOR-2: 상태 코드 없는 예외({} 포함)는 code 결함이고 unclassified 키를 가진다", () => {
  for (const x of [{}, { networkError: false }, { status: "400" }]) {
    const r = classifyApiFailure(x);
    assert.equal(r.failureClass, "code", JSON.stringify(x));
    assert.equal(r.invariantKey, "auto-review:request:unclassified");
  }
});

await check("실패 분류 MINOR-2: environment 로 가는 것은 명시 목록뿐이다(402·429·500·503·529·네트워크)", () => {
  for (const x of [{ status: 402 }, { status: 429 }, { status: 500 }, { status: 503 }, { status: 529 }, { networkError: true }]) {
    assert.equal(classifyApiFailure(x).failureClass, "environment", JSON.stringify(x));
  }
});

await check("실패 분류: 결과에 오류 메시지 원문을 싣지 않는다", () => {
  const r = classifyApiFailure({ status: 400, message: `credit balance is too low ${SENTINEL}` });
  assert.ok(!JSON.stringify(r).includes(SENTINEL));
});

// ---- 정책 로드(fail-closed 입력) ----

await check("정책 로드: 기본 경로의 config/review-policy.json 을 읽는다", () => {
  const p = loadAutoReviewPolicy();
  assert.notEqual(p, null);
  assert.ok(p.delta && Array.isArray(p.delta.owner_confirm_paths));
  assert.ok(DEFAULT_REVIEW_POLICY_PATH.endsWith("config/review-policy.json"));
});

await check("정책 로드: 없는 파일이면 null", () => {
  assert.equal(loadAutoReviewPolicy("/nonexistent-dir-541/review-policy.json"), null);
});

await check("정책 로드: JSON 형식이 틀리면 null(내용을 노출하지 않음)", () => {
  const dir = mkdtempSync(join(tmpdir(), "auto-review-policy-"));
  try {
    const f = join(dir, "bad.json");
    writeFileSync(f, `{"x": "${SENTINEL}",`);
    assert.equal(loadAutoReviewPolicy(f), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

if (failures > 0) {
  console.log(`FAILED: ${failures}`);
  process.exit(1);
}
console.log("OK");
