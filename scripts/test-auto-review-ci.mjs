#!/usr/bin/env node
// RPL-541: CI transport(scripts/auto-review-ci.mjs) 테스트. 가짜 fetch·가짜 git 만 쓴다. 네트워크·실제 키·모델 호출 없음.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API_URL, exitCodeFor, renderComment, runAutoReviewCi } from "./auto-review-ci.mjs";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const KEY = "sk-ant-FAKE-KEY-FOR-TEST-ONLY-123456";
const REPO = "ranikun-labs/oh-my-ai";
// 형식만 맞는 가짜 값이다(실제 모델 ID 아님). 모델은 Environment 변수 AI_REVIEW_MODEL 로만 들어온다.
const REQUEST_MODEL = "claude-test-model";

let passed = 0;
async function t(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

// 가짜 git: name-only 호출이면 경로 목록(NUL 구분), 아니면 patch 문자열.
const fakeGit = (paths) => (args) => (args.includes("--name-only") ? paths.join("\0") + "\0" : `+change in ${args[args.length - 1]}\n`);
const goodVerdict = (paths, over = {}) =>
  JSON.stringify({ verdict: "MERGE_READY", blocker: 0, major: 0, minor: 0, reviewed_files: paths, ...over });
const okResponse = (paths, over = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    model: "claude-observed-model",
    stop_reason: "end_turn",
    content: [{ type: "text", text: goodVerdict(paths) }],
    usage: { input_tokens: 1234, output_tokens: 56 },
    ...over,
  }),
});
const failResponse = (status, message = "x") => ({ ok: false, status, json: async () => ({ error: { message } }) });

function harness(response, paths = ["src/foo.mjs"]) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    return response;
  };
  const run = (env = { ANTHROPIC_API_KEY: KEY, AI_REVIEW_MODEL: REQUEST_MODEL }, p = paths) =>
    runAutoReviewCi({ repo: REPO, pr: 541, headSha: HEAD, baseSha: BASE, env, fetchImpl, git: fakeGit(p) });
  return { calls, run };
}

await t("키가 없으면 호출 0회, NOT_RUN", async () => {
  const h = harness(okResponse(["src/foo.mjs"]));
  const r = await h.run({ AI_REVIEW_MODEL: REQUEST_MODEL });
  assert.equal(h.calls.length, 0);
  assert.equal(r.status, "NOT_RUN");
  assert.match(r.reason, /키 없음/);
  assert.equal(r.advisory, true);
});

await t("모델 미설정이면 호출 0회, NOT_RUN", async () => {
  const h = harness(okResponse(["src/foo.mjs"]));
  const r = await h.run({ ANTHROPIC_API_KEY: KEY });
  assert.equal(h.calls.length, 0);
  assert.equal(r.status, "NOT_RUN");
  assert.equal(r.reason, "모델 미설정(AI_REVIEW_MODEL)");
  assert.equal(r.model.requested, null);
});

await t("모델 형식 오류면 호출 0회, NOT_RUN", async () => {
  for (const bad of ["gpt-4", "claude-", "claude-UPPER", "claude-x y", `claude-${"a".repeat(65)}`, ""]) {
    const h = harness(okResponse(["src/foo.mjs"]));
    const r = await h.run({ ANTHROPIC_API_KEY: KEY, AI_REVIEW_MODEL: bad });
    assert.equal(h.calls.length, 0, bad);
    assert.equal(r.status, "NOT_RUN", bad);
  }
});

await t("마커가 renderComment 첫 줄에 HEAD 와 함께 들어간다", async () => {
  const r = await harness(okResponse(["src/foo.mjs"])).run();
  const lines = renderComment(r).split("\n");
  assert.equal(lines[0], `<!-- auto-review-advisory head=${HEAD} -->`);
  assert.equal(lines[1], "ADVISORY — 병합 자격 없음, 독립 검수 영수증 아님");
});

await t("보호 경로면 호출 0회, BLOCKED", async () => {
  const p = ["src/foo.mjs", ".github/workflows/x.yml"];
  const h = harness(okResponse(p), p);
  const r = await h.run();
  assert.equal(h.calls.length, 0);
  assert.equal(r.status, "BLOCKED");
  assert.match(r.reason, /보호 경로/);
});

await t("잘못된 입력(짧은 SHA)은 호출 0회, BLOCKED", async () => {
  const calls = [];
  const r = await runAutoReviewCi({ repo: REPO, pr: 541, headSha: "abc", baseSha: BASE, env: { ANTHROPIC_API_KEY: KEY, AI_REVIEW_MODEL: REQUEST_MODEL }, fetchImpl: async () => calls.push(1), git: fakeGit(["src/foo.mjs"]) });
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
});

await t("정상 응답이면 호출 1회, advisory 결과", async () => {
  const h = harness(okResponse(["src/foo.mjs"]));
  const r = await h.run();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, API_URL);
  const { init } = h.calls[0];
  assert.equal(init.method, "POST");
  assert.equal(init.headers["x-api-key"], KEY);
  assert.equal(init.headers["anthropic-version"], "2026-10-21");
  assert.equal(init.headers["content-type"], "application/json");
  const body = JSON.parse(init.body);
  assert.equal(body.model, REQUEST_MODEL);
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.tools, undefined);
  assert.equal(body.effort, undefined);
  // RPL-541: 추론 강도는 최상위 effort 가 아니라 output_config.effort 로 보낸다(CI 는 medium 고정).
  assert.deepEqual(body.output_config, { effort: "medium" });
  assert.equal(r.status, "COMPLETED");
  assert.equal(r.verdict, "MERGE_READY");
  assert.equal(r.advisory, true);
  assert.equal(r.receipt_recorded, false);
  assert.equal(r.effort.requested, "medium");
  assert.equal(r.effort.observed, null);
  assert.equal(r.model.requested, REQUEST_MODEL);
  assert.equal(r.model.observed, "claude-observed-model");
  assert.deepEqual(r.usage, { input_tokens: 1234, output_tokens: 56 });
  assert.equal(r.cost, "UNKNOWN");
  assert.equal(r.api_calls, 1);
  const md = renderComment(r);
  assert.equal(md.split("\n")[1], "ADVISORY — 병합 자격 없음, 독립 검수 영수증 아님");
  assert.match(md, /추론 강도: 요청 medium \/ 실제 UNKNOWN/);
});

for (const [status, kind] of [[429, "API_OR_USAGE"], [401, "API_ACCESS"]]) {
  await t(`${status} 는 ${kind} 로 분류되고 PASS 가 아니다`, async () => {
    const h = harness(failResponse(status, `secret-body-${KEY}`));
    const r = await h.run();
    assert.equal(h.calls.length, 1);
    assert.equal(r.status, "ERROR");
    assert.equal(r.failure.kind, kind);
    assert.equal(r.verdict, null);
    assert.ok(!JSON.stringify(r).includes("secret-body"));
  });
}

await t("잘린 응답(max_tokens)은 ERROR 이고 PASS 가 아니다", async () => {
  const h = harness(okResponse(["src/foo.mjs"], { stop_reason: "max_tokens" }));
  const r = await h.run();
  assert.equal(r.status, "ERROR");
  assert.equal(r.verdict, null);
  assert.equal(h.calls.length, 1);
});

await t("네트워크 오류는 재시도 없이 ERROR", async () => {
  const h = harness(new Error(`boom ${KEY}`));
  const r = await h.run();
  assert.equal(h.calls.length, 1);
  assert.equal(r.status, "ERROR");
  assert.equal(r.failure.kind, "API_OR_USAGE");
  assert.ok(!JSON.stringify(r).includes(KEY));
});

await t("키 문자열이 결과·코멘트·stdout 어디에도 없다", async () => {
  let written = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (s) => {
    written += s;
    return true;
  };
  let results;
  try {
    results = [
      await harness(okResponse(["src/foo.mjs"])).run(),
      await harness(failResponse(401, KEY)).run(),
      await harness(new Error(KEY)).run(),
      await harness(okResponse(["src/foo.mjs"], { model: KEY })).run(),
    ];
  } finally {
    process.stdout.write = orig;
  }
  for (const r of results) {
    assert.ok(!JSON.stringify(r).includes(KEY));
    assert.ok(!renderComment(r).includes(KEY));
  }
  assert.ok(!written.includes(KEY));
});

// RPL-541 RESP: thinking 이 켜진 응답(thinking 블록 + text 1개)은 정상 판정이다. thinking 원문은 어디에도 싣지 않는다.
const THINK_SECRET = "THINKING-SECRET-DO-NOT-LEAK";
await t("thinking + text 응답은 COMPLETED 이고 thinking 원문이 결과·코멘트·stdout 에 없다", async () => {
  let written = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (s) => {
    written += s;
    return true;
  };
  let r;
  try {
    const content = [
      { type: "thinking", thinking: THINK_SECRET, signature: "sig-fake" },
      { type: "text", text: goodVerdict(["src/foo.mjs"]) },
    ];
    r = await harness({ ok: true, status: 200, json: async () => ({ model: "claude-observed-model", stop_reason: "end_turn", content, usage: { input_tokens: 10, output_tokens: 5 } }) }).run();
  } finally {
    process.stdout.write = orig;
  }
  assert.equal(r.status, "COMPLETED", r.reason);
  assert.equal(r.verdict, "MERGE_READY");
  assert.ok(!JSON.stringify(r).includes(THINK_SECRET));
  assert.ok(!renderComment(r).includes(THINK_SECRET));
  assert.ok(!written.includes(THINK_SECRET));
});

await t("thinking + tool_use 응답은 ERROR 이고 thinking 원문이 결과에 없다", async () => {
  const content = [
    { type: "thinking", thinking: THINK_SECRET, signature: "sig-fake" },
    { type: "tool_use", id: "t", name: "x", input: {} },
  ];
  const h = harness({ ok: true, status: 200, json: async () => ({ stop_reason: "end_turn", content }) });
  const r = await h.run();
  assert.equal(r.status, "ERROR");
  assert.equal(r.verdict, null);
  assert.ok(!JSON.stringify(r).includes(THINK_SECRET));
  assert.equal(h.calls.length, 1);
});

await t("thinking 만 있는 응답은 ERROR 이고 PASS 가 아니다", async () => {
  const content = [{ type: "thinking", thinking: THINK_SECRET, signature: "sig-fake" }];
  const r = await harness({ ok: true, status: 200, json: async () => ({ stop_reason: "end_turn", content }) }).run();
  assert.equal(r.status, "ERROR");
  assert.ok(!JSON.stringify(r).includes(THINK_SECRET));
});

await t("워크플로 YAML 정적 단언", async () => {
  const yml = readFileSync(fileURLToPath(new URL("../.github/workflows/auto-review-advisory.yml", import.meta.url)), "utf8");
  const code = yml.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  // MAJOR-1: pull_request 는 PR 쪽 YAML 을 실행하므로 쓰지 않는다. pull_request_target(base 의 YAML 실행)만 쓴다.
  assert.match(code, /on:\n  pull_request_target:\n    types: \[labeled\]\n/);
  assert.ok(!/\n  (push|workflow_dispatch|pull_request|schedule):/.test(code));
  assert.match(code, /\n    environment: ai-review\n/);
  assert.match(code, /github\.event\.label\.name == 'ai-review'/);
  assert.match(code, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(code, /permissions:\n  contents: read\n  pull-requests: write\n/);
  assert.equal((code.match(/^permissions:/gm) ?? []).length, 1);
  assert.match(code, /timeout-minutes: 10/);
  // 자격 증명 비보존, 같은 HEAD 재호출 방지, 모델은 Environment 변수에서만.
  assert.match(code, /persist-credentials: false/);
  assert.match(code, /id: dedupe/);
  assert.match(code, /auto-review-advisory head=\$\{HEAD_SHA\}/);
  assert.ok((code.match(/steps\.dedupe\.outputs\.skip != 'true'/g) ?? []).length >= 3);
  assert.match(code, /AI_REVIEW_MODEL: \$\{\{ vars\.AI_REVIEW_MODEL \}\}/);
  assert.ok(!/claude-[a-z0-9]+-[0-9]/.test(yml), "워크플로에 구체 모델 ID 금지");
  assert.match(code, /cancel-in-progress: false/);
  assert.match(code, /node-version: 22/);
  assert.equal((code.match(/secrets\./g) ?? []).length, 1);
  assert.match(code, /ANTHROPIC_API_KEY: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/);
  // 키는 검수 step 의 env 에만 있다. 다른 step 에는 없다.
  const steps = code.split(/\n      - /);
  assert.equal(steps.filter((s) => s.includes("ANTHROPIC_API_KEY")).length, 1);
  assert.ok(steps.find((s) => s.includes("ANTHROPIC_API_KEY")).includes("auto-review-ci.mjs"));
});

await t("MINOR-1: status ERROR 만 종료 코드가 0 이 아니다", async () => {
  assert.equal(exitCodeFor({ status: "ERROR" }), 1);
  for (const status of ["COMPLETED", "NOT_RUN", "BLOCKED"]) assert.equal(exitCodeFor({ status }), 0);
  const h = harness(failResponse(429));
  assert.equal(exitCodeFor(await h.run()), 1);
});

console.log(`OK ${passed} tests`);
