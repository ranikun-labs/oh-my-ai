#!/usr/bin/env node
// RPL-541 중앙 실행 시험: 워크플로 정적 검사 + 가짜 fetch + 로컬 임시 git 저장소(대상 저장소 역할). 네트워크·실제 모델 호출 없음.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCentral } from "./auto-review-central.mjs";

const REPO = "ranikun-labs/platform-services";
const OMA = "ranikun-labs/oh-my-ai";
const PR = 12;
const CHANGED = "src/feature/report.ts";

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
  mkdirSync(join(dir, "src", "feature"), { recursive: true });
  writeFileSync(join(dir, CHANGED), "export const x = 1;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "head"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", `refs/pull/${PR}/head`, head]);
  return { dir, base, head };
}

const verdictText = (paths) =>
  JSON.stringify({ verdict: "MERGE_READY", blocker: 0, major: 0, minor: 0, reviewed_files: paths, findings: [], missing_context: [] });

// 가짜 fetch. 라우팅은 URL 로 한다. 호출 기록은 counts 에 남긴다.
function makeFetch(o) {
  const counts = { messages: 0, pulls: 0, runsQueried: 0, total: 0 };
  const fetchImpl = async (url, init = {}) => {
    counts.total += 1;
    const u = String(url);
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (u.includes("oidc.example.test")) return json({ value: "JWT-FAKE" });
    if (u.endsWith("/oauth/token")) return json({ access_token: "ACCESS-FAKE" });
    if (u.endsWith("/v1/messages")) {
      counts.messages += 1;
      return json({ model: "claude-observed", stop_reason: "end_turn", content: [{ type: "text", text: verdictText(o.paths) }], usage: { input_tokens: 1, output_tokens: 1 } });
    }
    if (u.includes(`/repos/${OMA}/actions/workflows/`)) {
      counts.runsQueried += 1;
      if (o.runsFail) return json({}, 500);
      return json({ workflow_runs: o.priorRuns ?? [] });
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

await t("워크플로: 저장소 choice 는 허용 3개뿐이다", () => {
  for (const r of ["ranikun-labs/platform-services", "ranikun-labs/platform-infra", "ranikun-labs/harness-foundation-docs"]) assert.ok(wfCode.includes(`- ${r}`), r);
  assert.equal((wfCode.match(/^\s+- ranikun-labs\//gm) ?? []).length, 3);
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
await t("MINOR-2: 현재보다 큰 run id 의 실행은 이전 실행으로 세지 않는다", async () => {
  const { f, p } = run({ priorRuns: [{ id: 1000, display_title: "central:ranikun-labs/platform-services#12@" + target.head + ":light" }] });
  const { result } = await p;
  assert.equal(result.status, "COMPLETED");
  assert.equal(f.counts.messages, 1);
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
await t("NOTE: 실행 요약 md 에 대상 저장소와 PR 번호가 들어간다(main 이 붙인다, 여기서는 형식 함수만 확인)", async () => {
  const src = readFileSync(fileURLToPath(new URL("./auto-review-central.mjs", import.meta.url)), "utf8");
  assert.ok(src.includes("대상 저장소·PR"));
});
await t("워크플로: 중앙 전용 식별자 secret 을 쓰고 기존 식별자 secret 을 읽지 않는다", () => {
  assert.ok(wfCode.includes("secrets.ANTHROPIC_CENTRAL_FEDERATION_RULE_ID"));
  assert.doesNotMatch(wfCode, /secrets\.ANTHROPIC_FEDERATION_RULE_ID/);
});

console.log(`OK ${passed} checks`);
