#!/usr/bin/env node
// RPL-541 중앙 실행 시험: 워크플로 정적 검사 + 가짜 fetch + 로컬 임시 git 저장소(대상 저장소 역할). 네트워크·실제 모델 호출 없음.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCentral, buildSummaryMd } from "./auto-review-central.mjs";
import { PROMPT_VERSION } from "./lib/auto-review-request.mjs";
import { CENTRAL_REPOS, centralBaselineLine } from "./lib/auto-review-central.mjs";

const REPO = "ranikun-labs/platform-services";
const OMA = "ranikun-labs/oh-my-ai";
const PR = 12;
const CHANGED = "src/test/feature/report.test.ts";

let passed = 0;
async function t(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

const git = (cwd, args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], { encoding: "utf8" }).trim();

// 대상 저장소 역할의 로컬 git: base 커밋(dev) + PR head 커밋(CHANGED 추가). refs/pull/12/head 를 만든다.
function makeTargetRepo() {
  const dir = mkdtempSync(join(tmpdir(), "central-src-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "readme.md"), "base\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]);
  mkdirSync(join(dir, "src", "test", "feature"), { recursive: true });
  writeFileSync(join(dir, CHANGED), "export const x = 1;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "head"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", `refs/pull/${PR}/head`, head]);
  return { dir, base, head };
}

const verdictText = (paths) =>
  JSON.stringify({ verdict: "MERGE_READY", blocker: 0, major: 0, minor: 0, reviewed_files: paths, findings: [], missing_context: [], coverage: ["logic", "contract", "authz", "idempotency", "concurrency", "data", "regression", "deploy_rollback", "tests"].map((item) => ({ item, status: "CHECKED", note: "확인" })) });

// 가짜 fetch. 라우팅은 URL 로 한다. 호출 기록은 counts 에 남긴다.
function makeFetch(o) {
  const counts = { messages: 0, pulls: 0, runsQueried: 0, total: 0, bodies: [], jobs: 0, logs: 0 };
  const fetchImpl = async (url, init = {}) => {
    counts.total += 1;
    const u = String(url);
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (u.includes("oidc.example.test")) return json({ value: "JWT-FAKE" });
    if (u.endsWith("/oauth/token")) return json({ access_token: "ACCESS-FAKE" });
    if (u.endsWith("/v1/messages")) {
      counts.messages += 1;
      counts.bodies.push(String(init.body ?? ""));
      return json({ model: "claude-observed", stop_reason: "end_turn", content: [{ type: "text", text: verdictText(o.replyPaths ?? o.paths) }], usage: { input_tokens: 1, output_tokens: 1 } });
    }
    // 대상 실행의 job 목록과 로그(실행 ID + 7000 이 job ID). 로그 본문은 o.logs[실행 ID] 로 준다.
    if (u.includes(`/repos/${OMA}/actions/runs/`) && u.includes("/jobs")) {
      counts.jobs += 1;
      const runId = Number(u.split("/actions/runs/")[1].split("/")[0]);
      return json({ jobs: [{ id: runId + 7000, name: "central-review" }] });
    }
    if (u.includes(`/repos/${OMA}/actions/jobs/`) && u.includes("/logs")) {
      counts.logs += 1;
      if (o.logStatus) return { ok: false, status: o.logStatus, text: async () => "", json: async () => ({}) };
      const jobId = Number(u.split("/actions/jobs/")[1].split("/")[0]);
      const text = o.logs?.[jobId - 7000] ?? "";
      return { ok: true, status: 200, text: async () => text, json: async () => ({}) };
    }
    if (u.includes(`/repos/${OMA}/actions/workflows/`)) {
      counts.runsQueried += 1;
      if (o.runsFail) return json({}, 500);
      const page = Number(new URL(u).searchParams.get("page") ?? "1");
      // 현재 실행(id 999, light 이름)을 목록에 포함한다. 추가 실행은 o.priorRuns 로 넣는다.
      const current = { id: o.currentId ?? 999, display_title: `central:${REPO}#${PR}@${o.currentHead ?? target.head}:light`, conclusion: null, head_branch: "dev" };
      const all = [current, ...(o.priorRuns ?? [])];
      if (o.runsBody) return json(o.runsBody(page, all));
      const chunk = all.slice((page - 1) * 100, page * 100);
      return json({ total_count: all.length, workflow_runs: chunk });
    }
    if (u.includes(`/repos/${REPO}/pulls/${PR}/files`)) {
      if (o.filesFail) return json({}, 500);
      return json(o.paths.map((filename) => ({ filename })));
    }
    if (u.endsWith(`/repos/${REPO}/pulls/${PR}`)) {
      counts.pulls += 1;
      const f = counts.pulls >= 2 && o.changeHeadAfterFirst ? { ...o.facts, headSha: "d".repeat(40) } : o.facts;
      return json({ state: f.state, merged: f.merged, base: { ref: f.baseRef, sha: f.baseSha }, head: { sha: f.headSha, repo: { full_name: f.fork ? "someone/fork" : REPO } }, title: f.title, body: f.body });
    }
    if (u.endsWith(`/repos/${REPO}`)) return json({ visibility: o.visibility ?? "public" });
    return json({}, 404);
  };
  return { fetchImpl, counts };
}

const target = makeTargetRepo();
const facts = (over = {}) => ({ state: "open", merged: false, baseRef: "dev", baseSha: target.base, headSha: target.head, fork: false, title: "기능 추가", body: "목적 본문", ...over });
const baseEnv = (over = {}) => ({
  REPO,
  PR: String(PR),
  HEAD: target.head,
  DEPTH: "light",
  GITHUB_RUN_ID: "999",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_REPOSITORY: OMA,
  AI_REVIEW_MODEL: "claude-test-model",
  AI_REVIEW_EFFORT: "low",
  // 형식만 맞는 가짜 값이다.
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "REQ-FAKE",
  ANTHROPIC_FEDERATION_RULE_ID: "fdrl_FAKE",
  ANTHROPIC_ORGANIZATION_ID: "org-FAKE",
  ...over,
});
const run = (fetchOpts, envOver = {}) => {
  const f = makeFetch({ paths: [CHANGED], facts: facts(), ...fetchOpts });
  return { f, p: runCentral({ env: baseEnv(envOver), fetchImpl: f.fetchImpl, token: "tok-fake", targetUrlFor: () => target.dir, workRoot: tmpdir() }) };
};

// ---- 워크플로 정적 검사 ----
const WF = readFileSync(fileURLToPath(new URL("../.github/workflows/auto-review-central.yml", import.meta.url)), "utf8");
const wfCode = WF.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

await t("워크플로: workflow_dispatch 만 있고 pull_request_target·pull_request 트리거가 없다", () => {
  assert.match(wfCode, /on:\n\s+workflow_dispatch:/);
  assert.doesNotMatch(wfCode, /pull_request/);
});

await t("워크플로: 저장소 choice 목록은 CENTRAL_REPOS 와 정확히 같다(순서 무관, 중복 없음)", () => {
  const options = [...wfCode.matchAll(/^\s+- (ranikun-labs\/\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual([...options].sort(), [...CENTRAL_REPOS].sort());
  assert.equal(new Set(options).size, options.length);
  assert.equal(CENTRAL_REPOS.length, 14);
});

await t("워크플로: 권한은 contents read, id-token write, actions read 세 개뿐이다", () => {
  const block = wfCode.slice(wfCode.indexOf("    permissions:\n      contents: read\n      id-token: write"));
  assert.ok(block.startsWith("    permissions:\n      contents: read\n      id-token: write\n      actions: read\n"));
  assert.equal((wfCode.match(/permissions:/g) ?? []).length, 2);
  assert.doesNotMatch(wfCode, /contents: write|pull-requests|issues: write/);
});

await t("워크플로: dev 에서 시작한 실행만, environment ai-review", () => {
  assert.ok(wfCode.includes("github.ref == 'refs/heads/dev'"));
  assert.ok(wfCode.includes("environment: ai-review"));
});

await t("워크플로: 외부 action 은 40자 SHA 로 고정되어 있다", () => {
  const uses = wfCode.split("\n").filter((l) => l.trim().startsWith("- uses:") || l.trim().startsWith("uses:"));
  assert.equal(uses.length, 2);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40} # v4\.4\.0/);
});

await t("워크플로: run 줄에는 식이 없고 입력은 env 로만 전달된다", () => {
  const runLines = wfCode.split("\n").filter((l) => l.trim().startsWith("run:"));
  assert.equal(runLines.length, 1);
  assert.ok(!runLines[0].includes("${{"));
  for (const k of ["REPO:", "PR:", "HEAD:", "DEPTH:"]) assert.ok(wfCode.includes(`          ${k} ${"${{"} inputs.`), k);
});

await t("워크플로: 체크아웃은 자격 증명을 남기지 않고, 라벨 워크플로와 같은 모델 규칙(deep 이 비면 UNSET)을 쓴다", () => {
  assert.ok(wfCode.includes("persist-credentials: false"));
  assert.ok(wfCode.includes("secrets.AI_REVIEW_DEEP_MODEL || 'UNSET'"));
});

await t("워크플로: 기본 깊이는 deep 이고 concurrency 는 repo+pr+head 기준이다", () => {
  assert.match(wfCode, /default: deep/);
  assert.ok(wfCode.includes("auto-review-central-${{ inputs.repo }}-${{ inputs.pr }}-${{ inputs.head }}"));
});

await t("워크플로: 키 이름·장기 API Key 를 읽지 않는다", () => {
  assert.doesNotMatch(wfCode, /ANTHROPIC_API_KEY/);
});

// ---- 실행 판정 (가짜 fetch + 로컬 git 대상) ----
await t("정상: 호출 1회, COMPLETED, 실행 요약 형식과 ADVISORY 문구", async () => {
  const { f, p } = run({});
  const { result, exitCode } = await p;
  assert.equal(result.status, "COMPLETED");
  assert.equal(f.counts.messages, 1);
  assert.equal(exitCode, 0);
});

await t("정상 결과 문구: ADVISORY 문구가 렌더링에 들어간다", async () => {
  const { renderComment } = await import("./auto-review-ci.mjs");
  const { result } = await run({}).p;
  assert.ok(renderComment(result).includes("ADVISORY — 병합 자격 없음, 독립 검수 영수증 아님"));
});

const blockedCases = [
  ["허용 목록 밖 저장소", {}, { REPO: "ranikun-labs/oh-my-ai" }],
  ["포크 PR", { facts: facts({ fork: true }) }],
  ["비공개 저장소", { visibility: "private" }],
  ["dev 가 아닌 대상", { facts: facts({ baseRef: "main" }) }],
  ["닫힌 PR", { facts: facts({ state: "closed" }) }],
  ["HEAD 불일치", { facts: facts({ headSha: "e".repeat(40) }) }],
  ["차단 경로(auth)", { paths: ["services/auth/login.ts"] }],
  ["차단 경로(terraform)", { paths: [CHANGED, "envs/dev/main.tf"] }],
  ["같은 키 이전 실행 있음", { priorRuns: [{ id: 1, display_title: `central:${REPO}#${PR}@${target.head}:light` }] }],
  ["이전 실행 조회 실패", { runsFail: true }],
  ["변경 파일 조회 실패", { filesFail: true }],
];
for (const [name, fo, envOver] of blockedCases) {
  await t(`차단 0회: ${name}`, async () => {
    const o = { paths: [CHANGED], facts: facts(), ...fo };
    if (fo.priorRuns) o.priorRuns = fo.priorRuns.map((r) => ({ ...r, display_title: `central:${REPO}#${PR}@${target.head}:light` }));
    const { f, p } = run(o, envOver ?? {});
    const { result, exitCode } = await p;
    assert.equal(result.status, "BLOCKED", name);
    assert.equal(f.counts.messages, 0, name);
    assert.equal(exitCode, 0, name);
  });
}

await t("차단 0회: 유료 호출 직전 PR HEAD 가 바뀌면 교환·호출 없음", async () => {
  const { f, p } = run({ changeHeadAfterFirst: true });
  const { result } = await p;
  assert.equal(result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});

await t("차단 0회: 입력 형식 오류(깊이 xhigh)면 네트워크 조회도 없음", async () => {
  const { f, p } = run({}, { DEPTH: "xhigh" });
  const { result } = await p;
  assert.equal(result.status, "BLOCKED");
  assert.equal(f.counts.total, 0);
});

await t("차단 결과에는 로컬 독립 검수 안내가 들어간다", async () => {
  const { result } = await run({ paths: ["envs/dev/main.tf"] }).p;
  assert.ok(result.reason.includes("로컬 독립 검수 사용"));
});

// ---- RPL-541 MAJOR-1·MINOR-1·MINOR-2·MINOR-5 회귀 ----
await t("MAJOR-1: 재실행(run_attempt 2)이면 조회 전에 BLOCKED, 네트워크 0회", async () => {
  const { f, p } = run({}, { GITHUB_RUN_ATTEMPT: "2" });
  const { result } = await p;
  assert.equal(result.status, "BLOCKED");
  assert.equal(f.counts.total, 0);
});
await t("MAJOR-1: run_attempt 가 없으면 BLOCKED", async () => {
  const { f, p } = run({}, { GITHUB_RUN_ATTEMPT: undefined });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.total, 0);
});
await t("MAJOR-1: PR 번호 01·0·부호 있는 값은 BLOCKED, 네트워크 0회", async () => {
  for (const pr of ["01", "0", "-3", "1e3", " 12"]) {
    const { f, p } = run({}, { PR: pr });
    assert.equal((await p).result.status, "BLOCKED", pr);
    assert.equal(f.counts.total, 0, pr);
  }
});
await t("MINOR-1: 중앙 전용 연결 식별자가 비면 NOT_RUN, 호출 0회, 기존 식별자로 대체하지 않음", async () => {
  const { f, p } = run({}, { ANTHROPIC_FEDERATION_RULE_ID: "" });
  const { result } = await p;
  assert.equal(result.status, "NOT_RUN");
  assert.equal(f.counts.messages, 0);
  assert.equal(f.counts.total, 0);
});
await t("MINOR-2 복구: 현재보다 큰 실행 번호의 같은 HEAD 실행은 이전 실행으로 세지 않아 호출한다", async () => {
  const { f, p } = run({ priorRuns: [{ id: 1000, display_title: `central:${REPO}#${PR}@${target.head}:light` }] });
  const { result } = await p;
  assert.equal(result.status, "COMPLETED");
  assert.equal(f.counts.messages, 1);
});
await t("MINOR-2 복구: 현재보다 작은 실행 번호의 같은 HEAD 실행이 있으면 호출 0회", async () => {
  const { f, p } = run({ priorRuns: [{ id: 500, display_title: `central:${REPO}#${PR}@${target.head}:light` }] });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("두 번 누르면 호출은 정확히 1회: 첫 실행(999, light)은 호출, 나중 실행(1000, deep)은 이전 실행(999)을 보고 호출 0회", async () => {
  const first = run({}, { GITHUB_RUN_ID: "999", DEPTH: "light" });
  const r1 = await first.p;
  assert.equal(r1.result.status, "COMPLETED");
  const second = run({ currentId: 1000, priorRuns: [{ id: 999, display_title: `central:${REPO}#${PR}@${target.head}:light` }] }, { GITHUB_RUN_ID: "1000", DEPTH: "deep" });
  const r2 = await second.p;
  assert.equal(r2.result.status, "BLOCKED");
  assert.equal(first.f.counts.messages + second.f.counts.messages, 1);
});
await t("MINOR-2: 현재 run id 가 숫자가 아니면 BLOCKED", async () => {
  const { f, p } = run({}, { GITHUB_RUN_ID: "abc" });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("MINOR-5: 형식이 틀린 head 는 결과에 null 로 표시된다", async () => {
  const { result } = await run({}, { HEAD: "NOTASHA" }).p;
  assert.equal(result.head_sha, null);
});
await t("NOTE: 실행 CLI 의 실제 출력 요약에 대상 저장소와 PR 번호가 표시된다(재실행으로 네트워크 없이 막히는 경로)", () => {
  const dir = mkdtempSync(join(tmpdir(), "central-summary-"));
  const summary = join(dir, "summary.md");
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./auto-review-central.mjs", import.meta.url))], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, REPO, PR: String(PR), HEAD: target.head, DEPTH: "light", GITHUB_RUN_ATTEMPT: "2", GITHUB_RUN_ID: "5", GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(summary, "utf8");
  assert.ok(text.includes(`- 대상 저장소·PR: ${REPO}#${PR}`), text.slice(0, 200));
  assert.ok(text.includes("- 상태: BLOCKED"));
});
await t("워크플로: 중앙 전용 식별자 secret 을 쓰고 기존 식별자 secret 을 읽지 않는다", () => {
  assert.ok(wfCode.includes("secrets.ANTHROPIC_CENTRAL_FEDERATION_RULE_ID"));
  assert.doesNotMatch(wfCode, /secrets\.ANTHROPIC_FEDERATION_RULE_ID/);
});

// ---- RPL-541 A·B·C (정본 지시 2026-12-30) ----
await t("A: 같은 저장소·PR·HEAD 의 light 실행이 있으면 deep 호출도 0회(깊이 무관 중복 판정)", async () => {
  const { f, p } = run({ priorRuns: [{ id: 500, display_title: `central:${REPO}#${PR}@${target.head}:light` }] }, { DEPTH: "deep" });
  const { result } = await p;
  assert.equal(result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("A: 같은 HEAD 의 deep 실행이 있으면 light 호출도 0회", async () => {
  const { f, p } = run({ priorRuns: [{ id: 500, display_title: `central:${REPO}#${PR}@${target.head}:deep` }] }, { DEPTH: "light" });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("A: 다른 HEAD 의 실행은 막지 않는다", async () => {
  const { f, p } = run({ priorRuns: [{ id: 500, display_title: `central:${REPO}#${PR}@${"f".repeat(40)}:deep` }] });
  assert.equal((await p).result.status, "COMPLETED");
  assert.equal(f.counts.messages, 1);
});
await t("B: 목록을 페이지로 전부 읽는다(101건째 실행이 같은 HEAD 면 막는다)", async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ id: 10 + i, display_title: `central:other/repo#${PR}@${"f".repeat(40)}:deep` }));
  const { f, p } = run({ priorRuns: [...many, { id: 700, display_title: `central:${REPO}#${PR}@${target.head}:deep` }] });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
  assert.ok(f.counts.runsQueried >= 2);
});
await t("B: total_count 보다 적게 모이면 호출 0회(확인 못 함)", async () => {
  const { f, p } = run({ runsBody: (page, all) => ({ total_count: all.length + 5, workflow_runs: all.slice((page - 1) * 100, page * 100) }) });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("B: 조회 중 total_count 가 바뀌면 호출 0회(두 번째 페이지가 필요한 목록)", async () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({ id: 10 + i, display_title: `central:other/repo#${PR}@${"f".repeat(40)}:deep` }));
  const { f, p } = run({ priorRuns: filler, runsBody: (page, all) => ({ total_count: page === 1 ? all.length : all.length + 1, workflow_runs: all.slice((page - 1) * 100, page * 100) }) });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("B: total_count 가 1000 을 넘으면 호출 0회", async () => {
  const { f, p } = run({ runsBody: (page, all) => ({ total_count: 1001, workflow_runs: all.slice((page - 1) * 100, page * 100) }) });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("B: 현재 실행이 목록에 없으면 호출 0회", async () => {
  const { f, p } = run({ runsBody: () => ({ total_count: 0, workflow_runs: [] }) });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("B: central: 로 시작하지 않는 실행 이름은 막는다(대소문자·앞 공백 포함, 호출 0회)", async () => {
  for (const title of ["Central:weird", " central:${REPO}#12@" + "a".repeat(40) + ":light", "other-workflow-run"]) {
    const { f, p } = run({ priorRuns: [{ id: 501, display_title: title }] });
    assert.equal((await p).result.status, "BLOCKED", title);
    assert.equal(f.counts.messages, 0, title);
  }
});
await t("B: 형식이 틀린 central: 이름(짧은 SHA·012)은 건너뛰고, 정상 실행은 호출한다", async () => {
  const { f, p } = run({ priorRuns: [
    { id: 300, display_title: `central:${REPO}#12@${"a".repeat(7)}:light` },
    { id: 301, display_title: `central:${REPO}#012@${target.head}:light` },
  ] });
  assert.equal((await p).result.status, "COMPLETED");
  assert.equal(f.counts.messages, 1);
});
await t("B: 입력 검사가 허용하는 값은 모두 실행 이름 정규식이 받는다(공백·대소문자 정규화 없음)", async () => {
  const { RUN_TITLE_RE } = await import("./auto-review-central.mjs");
  const { parseCentralInput, centralDedupeKey } = await import("./lib/auto-review-central.mjs");
  const samples = [];
  for (const repo of ["ranikun-labs/platform-services", "ranikun-labs/platform-infra", "ranikun-labs/harness-foundation-docs"]) {
    for (const pr of [1, 12, 999999999]) for (const depth of ["light", "deep"]) samples.push({ repo, pr, depth, head: "b".repeat(40) });
  }
  for (const x of samples) {
    const parsed = parseCentralInput(x);
    assert.equal(parsed.ok, true);
    const title = centralDedupeKey(parsed.input);
    const m = RUN_TITLE_RE.exec(title);
    assert.ok(m, title);
    assert.equal(`central:${m[1]}#${m[2]}@${m[3]}:${m[4]}`, title);
  }
  // 허용되지 않는 입력(앞뒤 공백, 대문자 HEAD)은 입력 검사에서 먼저 거절된다.
  assert.equal(parseCentralInput({ repo: " ranikun-labs/platform-services", pr: 12, depth: "light", head: "b".repeat(40) }).ok, false);
  assert.equal(parseCentralInput({ repo: "ranikun-labs/platform-services", pr: 12, depth: "light", head: "B".repeat(40) }).ok, false);
});
await t("B: 목록 조회 오류(페이지 2 실패)면 호출 0회", async () => {
  const { f, p } = run({ runsBody: (page, all) => (page === 1 ? { total_count: 101, workflow_runs: all.slice(0, 100) } : null) });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});
await t("C: 재실행(run_attempt 2)은 조회 없이 BLOCKED(회귀 유지)", async () => {
  const { f, p } = run({}, { GITHUB_RUN_ATTEMPT: "2" });
  assert.equal((await p).result.status, "BLOCKED");
  assert.equal(f.counts.runsQueried, 0);
});

// ---- RPL-541 로그 결과 블록: 접두어·마커 제거·모델 일치 (실행 로그에 남는 출력) ----
const { renderLogBlock } = await import("./auto-review-central.mjs");
const PREFIX = "[검수] ";
const logLines = (out) => out.split("\n");

await t("로그: 모든 줄 앞에 고정 접두어가 붙는다(빈 줄·CRLF 줄 나누기 포함)", () => {
  const out = renderLogBlock("첫 줄\r\n\n셋째\r넷째\u2028다섯째\u2029", { model: { requested: "a", observed: "a" } });
  const lines = logLines(out);
  assert.ok(lines.length >= 8, String(lines.length));
  for (const l of lines) assert.ok(l.startsWith(PREFIX), JSON.stringify(l));
  for (const s of ["첫 줄", "셋째", "넷째", "다섯째"]) assert.ok(lines.includes(`${PREFIX}${s}`), s);
});

await t("로그: ::add-mask::·\\r::warning·##[error]·U+2028·ANSI 입력이 워크플로 명령이 되지 못한다", () => {
  const md = "::add-mask::SECRET\r::warning::hit\n##[error]bad\u2028::stop-commands::tok\u2029\u001b[31mred\u001b[0m\u0007 end";
  const out = renderLogBlock(md, { model: {} });
  assert.doesNotMatch(out, /[\r\u2028\u2029\u001b\u0007]/);
  // 명령은 줄 맨 앞(0열)에서만 해석되므로, 모든 줄이 접두어로 시작하고 0열에 :: 나 ##[ 가 없으면 된다.
  for (const l of logLines(out)) {
    assert.ok(l.startsWith(PREFIX), l);
    assert.ok(!l.startsWith("::") && !l.startsWith("##["), l);
  }
  assert.ok(!out.includes("##["));
  assert.ok(out.includes(`${PREFIX}## [error]bad`));
  assert.ok(out.includes("::add-mask::SECRET"));
  assert.ok(out.includes("red"));
});

await t("로그: 탭은 제어 문자로 보지 않아 남긴다", () => {
  const out = renderLogBlock("a\tb", { model: {} });
  assert.ok(out.includes(`${PREFIX}a\tb`));
});

await t("로그: 숨은 HTML 마커 줄은 빠지고 본문은 남는다", () => {
  const out = renderLogBlock("<!-- auto-review-advisory head=abc -->\n- 상태: COMPLETED\n", { model: {} });
  assert.ok(!out.includes("<!--"));
  assert.ok(logLines(out).includes(`${PREFIX}- 상태: COMPLETED`));
});

await t("로그: 시작·끝 표시 줄이 순서대로 있고 본문은 그 사이에 든다", () => {
  const lines = logLines(renderLogBlock("본문", { model: {} }));
  const s = lines.indexOf(`${PREFIX}===== 결과 시작 =====`);
  const e = lines.indexOf(`${PREFIX}===== 결과 끝 =====`);
  assert.ok(s >= 0 && e > s);
  assert.equal(lines[s + 1], `${PREFIX}본문`);
});

await t("로그 모델 일치: 요청과 관측이 같으면 예", () => {
  const lines = logLines(renderLogBlock("", { model: { requested: "claude-x-1", observed: "claude-x-1" } }));
  assert.ok(lines.includes(`${PREFIX}- 모델 식별자 문자열 일치: 예`));
});

await t("로그 모델 일치: 다르면 아니오", () => {
  const lines = logLines(renderLogBlock("", { model: { requested: "claude-x-1", observed: "claude-x-2" } }));
  assert.ok(lines.includes(`${PREFIX}- 모델 식별자 문자열 일치: 아니오`));
});

await t("로그 모델 일치: 하나라도 비어 있거나 없으면 UNKNOWN", () => {
  for (const r of [{ model: { requested: "a", observed: null } }, { model: { requested: "", observed: "a" } }, { model: { requested: "  ", observed: "  " } }, {}, null]) {
    const lines = logLines(renderLogBlock("", r));
    assert.ok(lines.includes(`${PREFIX}- 모델 식별자 문자열 일치: UNKNOWN`), JSON.stringify(r));
  }
});

await t("로그: 모델 이름 자체는 결과 블록에 직접 쓰지 않는다", () => {
  const out = renderLogBlock("", { model: { requested: "claude-secret-name", observed: "claude-secret-name" } });
  assert.ok(!out.includes("claude-secret-name"));
});

await t("main 하위 프로세스: 상태 줄 뒤에 결과 블록이 나오고, 요약 파일은 이전처럼 마커를 유지하며 접두어가 없다", () => {
  const dir = mkdtempSync(join(tmpdir(), "central-log-"));
  const summary = join(dir, "summary.md");
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./auto-review-central.mjs", import.meta.url))], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, REPO, PR: String(PR), HEAD: target.head, DEPTH: "light", GITHUB_RUN_ATTEMPT: "2", GITHUB_RUN_ID: "5", GITHUB_STEP_SUMMARY: summary },
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split("\n");
  assert.equal(lines[0], "auto-review-central: BLOCKED");
  assert.equal(lines[1], `${PREFIX}===== 결과 시작 =====`);
  assert.ok(lines.some((l) => l.startsWith(`${PREFIX}- 상태: BLOCKED`)));
  assert.ok(lines.includes(`${PREFIX}- 모델 식별자 문자열 일치: UNKNOWN`));
  assert.ok(lines.includes(`${PREFIX}===== 결과 끝 =====`));
  assert.ok(!r.stdout.includes("<!--"));
  const text = readFileSync(summary, "utf8");
  assert.ok(text.startsWith(`- 대상 저장소·PR: ${REPO}#${PR}\n- 고위험 파일: UNKNOWN개.`), text.slice(0, 200));
  assert.ok(text.includes("- 상태: BLOCKED"));
  assert.ok(text.includes("- 요청 모델: ") && text.includes("- 관측 모델: "));
  assert.ok(text.includes("<!-- auto-review-advisory"));
  assert.ok(!text.includes("[검수]"));
  assert.ok(!r.stdout.includes("- 요청 모델: UNKNOWN"));
  assert.ok(lines.includes(`${PREFIX}- 요청 모델: (로그에서 가림)`));
});

// ---- RPL-541 MINOR-1·MINOR-2 (외부 검수): 로그의 모델 값 가림, 일치 줄 이름 ----
await t("가림: 요청·관측 모델 줄은 값 대신 고정 문구이고, 요청과 다른 관측 모델명도 로그에 없다", () => {
  const md = "- 요청 모델: claude-req-AAA\n- 관측 모델: claude-obs-BBB\n";
  const out = renderLogBlock(md, { model: { requested: "claude-req-AAA", observed: "claude-obs-BBB" } });
  const lines = logLines(out);
  assert.ok(lines.includes(`${PREFIX}- 요청 모델: (로그에서 가림)`));
  assert.ok(lines.includes(`${PREFIX}- 관측 모델: (로그에서 가림)`));
  assert.ok(!out.includes("claude-req-AAA") && !out.includes("claude-obs-BBB"));
});
await t("가림: 표시용으로 잘리거나 감싸진 모델 값도 두 줄 전체가 고정 문구로 바뀐다", () => {
  const md = "- 관측 모델: `claude-obs-BB…` (표시 변형)\n";
  const out = renderLogBlock(md, { model: { requested: "claude-req-AAA", observed: "claude-obs-BBB" } });
  assert.ok(logLines(out).includes(`${PREFIX}- 관측 모델: (로그에서 가림)`));
  assert.ok(!out.includes("claude-obs"));
});
await t("가림: 값이 비었거나 UNKNOWN이어도 같은 고정 문구를 쓴다", () => {
  const md = "- 요청 모델: UNKNOWN\n- 관측 모델: \n";
  const lines = logLines(renderLogBlock(md, { model: { requested: "", observed: null } }));
  assert.ok(lines.includes(`${PREFIX}- 요청 모델: (로그에서 가림)`));
  assert.ok(lines.includes(`${PREFIX}- 관측 모델: (로그에서 가림)`));
});
await t("가림: 지적 본문의 모델 식별자도 가리고, 긴 식별자가 짧은 식별자의 앞부분이어도 모두 가려진다", () => {
  const md = "지적: claude-x-long 과 claude-x 를 혼동\n";
  const out = renderLogBlock(md, { model: { requested: "claude-x", observed: "claude-x-long" } });
  assert.ok(!out.includes("claude-x"), out);
  assert.ok(logLines(out).includes(`${PREFIX}지적: (모델 식별자 가림) 과 (모델 식별자 가림) 를 혼동`));
});
await t("일치 줄: 새 이름 '- 모델 식별자 문자열 일치'를 쓰고 예전 이름은 쓰지 않는다", () => {
  const out = renderLogBlock("", { model: { requested: "a-1", observed: "a-1" } });
  assert.ok(logLines(out).includes(`${PREFIX}- 모델 식별자 문자열 일치: 예`));
  assert.ok(!out.includes("- 모델 일치:"));
});
await t("요약 유지: renderComment 는 요청·관측 모델 줄을 그대로 낸다(가림은 로그 블록에서만)", async () => {
  const { renderComment } = await import("./auto-review-ci.mjs");
  const md = renderComment({ status: "COMPLETED", model: { requested: "claude-req-AAA", observed: "claude-obs-BBB" } });
  assert.ok(md.includes("- 요청 모델:") && md.includes("claude-req-AAA"));
  assert.ok(md.includes("- 관측 모델:") && md.includes("claude-obs-BBB"));
});


// ---- RPL-541 중앙 DELTA 통합 시험: 가짜 fetch + 임시 git 체인(base → mid → head, 조상 아닌 alt) ----
const OLD = "docs/old.md";
const ISO = "2026-12-31T00:00:00.1234567Z ";
const OMA_RUNS = `https://github.com/${OMA}/actions/runs/`;
function makeChainRepo() {
  const dir = mkdtempSync(join(tmpdir(), "central-chain-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "readme.md"), "base\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]);
  writeFileSync(join(dir, OLD), "old change\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "mid"]);
  const mid = git(dir, ["rev-parse", "HEAD"]);
  mkdirSync(join(dir, "src", "test", "feature"), { recursive: true });
  writeFileSync(join(dir, CHANGED), "export const x = 2;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "head"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  // 조상이 아닌 대체 커밋(rebase 시뮬레이션): base 위에서 다시 만든다.
  git(dir, ["checkout", "-q", "--detach", base]);
  mkdirSync(join(dir, "src", "test", "feature"), { recursive: true });
  writeFileSync(join(dir, CHANGED), "export const x = 3;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "alt"]);
  const alt = git(dir, ["rev-parse", "HEAD"]);
  return { dir, base, mid, head, alt };
}
const logOf = (...lines) => lines.map((l) => `\uFEFF${ISO}${l}`).join("\n") + "\n";
const PRIOR = (id, sha) => ({ id, display_title: `central:${REPO}#${PR}@${sha}:light`, conclusion: "success", head_branch: "dev" });

// 체인의 한 HEAD 를 실행한다. PR 기준 ref 를 그 HEAD 로 맞춘 뒤 runCentral 을 돌린다.
async function runChain(chain, headSha, o = {}) {
  git(chain.dir, ["update-ref", `refs/pull/${PR}/head`, headSha]);
  const paths = o.paths ?? [OLD, CHANGED];
  const f = makeFetch({
    paths,
    replyPaths: o.replyPaths ?? paths,
    facts: facts({ baseSha: chain.base, headSha, ...(o.facts ?? {}) }),
    priorRuns: o.priorRuns ?? [],
    currentId: o.currentId ?? 999,
    currentHead: headSha,
    logs: o.logs,
    logStatus: o.logStatus,
  });
  const res = await runCentral({
    env: baseEnv({ HEAD: headSha, GITHUB_RUN_ID: String(o.currentId ?? 999), ...(o.envOver ?? {}) }),
    fetchImpl: f.fetchImpl,
    token: "tok-fake",
    targetUrlFor: () => chain.dir,
    workRoot: tmpdir(),
  });
  return { res, f };
}

const chain = makeChainRepo();
// 중간 커밋을 실제로 검수해 기준점 줄을 얻는다(모델 응답은 가짜, 나머지는 실제 경로).
const midRun = await runChain(chain, chain.mid, { currentId: 500, envOver: { GITHUB_RUN_ID: "500" }, paths: [OLD], replyPaths: [OLD] });
const midLine = centralBaselineLine({ result: midRun.res.result, repo: REPO, pr: PR, head: chain.mid, depth: "light", promptVersion: PROMPT_VERSION });
const midLog = logOf(midLine);

await t("중앙 DELTA(1): 이전 중앙 검수 기준점이 있으면 새 커밋 변경만 보내고, 요약에 이전 실행 줄을 쓴다", async () => {
  assert.equal(midRun.res.result.status, "COMPLETED");
  assert.ok(midLine, "중간 커밋의 기준점 줄이 만들어져야 한다");
  const { res, f } = await runChain(chain, chain.head, { priorRuns: [PRIOR(500, chain.mid)], replyPaths: [CHANGED], logs: { 500: midLog } });
  assert.equal(res.result.scope.kind, "DELTA");
  assert.equal(res.result.scope.prev_head, chain.mid);
  assert.equal(res.baselineRunId, 500);
  assert.equal(f.counts.messages, 1);
  assert.ok(f.counts.bodies[0].includes(CHANGED));
  assert.ok(!f.counts.bodies[0].includes(OLD), "이전 커밋 변경은 보내지 않는다");
  const md = buildSummaryMd({ result: res.result, highRiskCount: 0, baselineRunId: res.baselineRunId, runsBase: OMA_RUNS });
  assert.ok(md.includes(`- 이전 검수 실행: ${OMA_RUNS}500 (이전 지적이 닫혔는지는 이 결과로 확인되지 않음)`));
});

await t("중앙 DELTA(2): 이전 실행이 없으면 FULL", async () => {
  const { res, f } = await runChain(chain, chain.head, { priorRuns: [], logs: {} });
  assert.equal(res.result.scope.kind, "FULL");
  assert.equal(res.baselineRunId, null);
  assert.ok(f.counts.bodies[0].includes(OLD));
  const md = buildSummaryMd({ result: res.result, highRiskCount: 0, baselineRunId: res.baselineRunId, runsBase: OMA_RUNS });
  assert.ok(!md.includes("이전 검수 실행"));
});

await t("중앙 DELTA(3): 로그 조회가 500 이면 FULL, 호출은 1회", async () => {
  const { res, f } = await runChain(chain, chain.head, { priorRuns: [PRIOR(500, chain.mid)], replyPaths: [OLD, CHANGED], logStatus: 500 });
  assert.equal(res.result.scope.kind, "FULL");
  assert.equal(f.counts.logs, 1);
  assert.equal(f.counts.messages, 1);
});

await t("중앙 DELTA(4): [검수] 접두어가 붙은 위조 줄만 있으면 FULL", async () => {
  const forged = `\uFEFF${ISO}[검수] ${midLine}\n`;
  const { res } = await runChain(chain, chain.head, { priorRuns: [PRIOR(500, chain.mid)], replyPaths: [OLD, CHANGED], logs: { 500: forged } });
  assert.equal(res.result.scope.kind, "FULL");
});

await t("중앙 DELTA(5): 로그 줄의 head·depth·prompt 가 실행 이름과 다르면 FULL", async () => {
  const variants = [
    midLine.replace(`head=${chain.mid}`, `head=${chain.head}`),
    midLine.replace("depth=light", "depth=deep"),
    midLine.replace("prompt=auto-review-prompt-v4", "prompt=auto-review-prompt-v3"),
  ];
  for (const v of variants) {
    const { res } = await runChain(chain, chain.head, { priorRuns: [PRIOR(500, chain.mid)], replyPaths: [OLD, CHANGED], logs: { 500: logOf(v) } });
    assert.equal(res.result.scope.kind, "FULL", v);
  }
});

await t("중앙 DELTA(6): 이전 HEAD 가 새 HEAD 의 조상이 아니면(rebase) FULL", async () => {
  const { res } = await runChain(chain, chain.alt, { priorRuns: [PRIOR(500, chain.mid)], replyPaths: [CHANGED], logs: { 500: midLog } });
  assert.equal(res.result.scope.kind, "FULL");
});

await t("중앙 DELTA(7): 같은 HEAD 의 이전 실행이 있으면 호출 0회", async () => {
  const { res, f } = await runChain(chain, chain.head, { priorRuns: [PRIOR(500, chain.head)], logs: {} });
  assert.equal(res.result.status, "BLOCKED");
  assert.equal(f.counts.messages, 0);
});

await t("중앙 DELTA(8): 토큰 값은 결과·요약·로그 어디에도 없다", async () => {
  const { res } = await runChain(chain, chain.head, { priorRuns: [PRIOR(500, chain.mid)], replyPaths: [CHANGED], logs: { 500: midLog } });
  const md = buildSummaryMd({ result: res.result, highRiskCount: 0, baselineRunId: res.baselineRunId, runsBase: OMA_RUNS });
  for (const secret of ["tok-fake", "REQ-FAKE", "ACCESS-FAKE", "JWT-FAKE"]) {
    assert.ok(!JSON.stringify(res).includes(secret), secret);
    assert.ok(!md.includes(secret), secret);
    assert.ok(!midLog.includes(secret), secret);
  }
});

console.log(`OK ${passed} checks`);
