#!/usr/bin/env node
// RPL-541 범위 확대 시험: deep 에서 일반 코드 PR 의 비밀값 차단(인증 교환·Messages 0회)과 비밀값 제거 시 1회.
// 가짜 fetch 와 로컬 임시 git 저장소만 쓴다. 네트워크·실제 모델 호출 없음. 값은 조각을 이어 만들고 출력하지 않는다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCentral } from "./auto-review-central.mjs";
import * as request from "./lib/auto-review-request.mjs";

// 요청 모듈이 COVERAGE_ITEMS 를 내보내면 모든 항목을 CHECKED 로 채운 coverage 를 넣는다. 없으면 넣지 않는다(병합 순서와 무관).
const COVERAGE = Array.isArray(request.COVERAGE_ITEMS)
  ? request.COVERAGE_ITEMS.map((c) => ({ item: typeof c === "string" ? c : c.id, status: "CHECKED", note: "시험 근거" }))
  : null;

const REPO = "ranikun-labs/platform-services";
const OMA = "ranikun-labs/oh-my-ai";
const PR = 12;
const CHANGED = "src/main/kotlin/Client.kt";
const FAKE = "Qz7Lm3" + "Vb9Xk2" + "Hd5Pqw"; // 형태만 맞는 가짜 값

const git = (cwd, args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], { encoding: "utf8" }).trim();

function makeTarget(file, content) {
  const dir = mkdtempSync(join(tmpdir(), "central-scope-src-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "readme.md"), "base\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]);
  mkdirSync(join(dir, dirname(file)), { recursive: true });
  writeFileSync(join(dir, file), content);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "head"]);
  const head = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", `refs/pull/${PR}/head`, head]);
  return { dir, base, head };
}

function makeFetch(target, file, prev) {
  const counts = { oauth: 0, messages: 0 };
  const fetchImpl = async (url) => {
    const u = String(url);
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (u.includes("oidc.example.test")) return json({ value: "JWT-FAKE" });
    if (u.endsWith("/oauth/token")) {
      counts.oauth += 1;
      return json({ access_token: "ACCESS-FAKE" });
    }
    if (u.endsWith("/v1/messages")) {
      counts.messages += 1;
      const text = JSON.stringify({ verdict: "MERGE_READY", blocker: 0, major: 0, minor: 0, reviewed_files: [file], findings: [], missing_context: [], ...(COVERAGE ? { coverage: COVERAGE } : {}) });
      return json({ model: "claude-observed", stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } });
    }
    if (u.includes(`/repos/${OMA}/actions/workflows/`)) {
      return json({ total_count: 1, workflow_runs: [{ id: 999, display_title: `central:${REPO}#${PR}@${target.head}:deep` }] });
    }
    if (u.includes(`/repos/${REPO}/pulls/${PR}/files`)) return json([{ filename: file, ...(prev ? { previous_filename: prev } : {}) }]);
    if (u.endsWith(`/repos/${REPO}/pulls/${PR}`)) {
      return json({ state: "open", merged: false, base: { ref: "dev", sha: target.base }, head: { sha: target.head, repo: { full_name: REPO } }, title: "기능 추가", body: "목적 본문" });
    }
    if (u.endsWith(`/repos/${REPO}`)) return json({ visibility: "public" });
    return json({}, 404);
  };
  return { fetchImpl, counts };
}

const env = (target) => ({
  REPO,
  PR: String(PR),
  HEAD: target.head,
  DEPTH: "deep",
  GITHUB_RUN_ID: "999",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_REPOSITORY: OMA,
  AI_REVIEW_MODEL: "claude-test-model",
  AI_REVIEW_EFFORT: "low",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "REQ-FAKE",
  ANTHROPIC_FEDERATION_RULE_ID: "fdrl_FAKE",
  ANTHROPIC_ORGANIZATION_ID: "org-FAKE",
});

async function scenario(content, file = CHANGED, prev = null) {
  const target = makeTarget(file, content);
  const f = makeFetch(target, file, prev);
  const r = await runCentral({ env: env(target), fetchImpl: f.fetchImpl, token: "tok-fake", targetUrlFor: () => target.dir, workRoot: tmpdir() });
  return { result: r.result, counts: f.counts };
}

const withSecret = `package x\n\nval apiKey = "${FAKE}"\n`;
const withoutSecret = `package x\n\nval apiLimit = 25\n`;

const blocked = await scenario(withSecret);
assert.equal(blocked.counts.oauth, 0, "비밀값 PR: 인증 교환 0회");
assert.equal(blocked.counts.messages, 0, "비밀값 PR: Messages 0회");
assert.equal(blocked.result.api_calls, 0, "비밀값 PR: api_calls 0");
console.log("PASS deep 일반 코드 비밀값 PR: 인증 교환·Messages 0회");

const clean = await scenario(withoutSecret);
assert.equal(clean.counts.messages, 1, "비밀값 제거 PR: Messages 정확히 1회");
console.log("PASS deep 일반 코드 비밀값 제거 PR: Messages 정확히 1회");

assert.equal(clean.result.status, "COMPLETED", "비밀값 제거 PR: 결과 COMPLETED");
console.log("PASS deep 일반 코드 비밀값 제거 PR: 결과 COMPLETED");

// 비공개 경로 회귀(deep): 인증 교환·Messages 0회로 끝나야 한다. 대소문자 변형·옛 경로·키 파일·Terraform 상태 포함.
const PRIVATE = [
  ["config/.ENV", null],
  ["config/.env.local", null],
  ["keys/server.pem", null],
  ["infra/prod.tfvars", null],
  ["infra/terraform.tfstate", null],
  ["infra/terraform.tfstate.backup", null],
  ["config/Credentials.json", null],
  ["docs/readme.md", "config/.env"],
  ["docs/readme.md", "Keys/Server.PEM"],
];
for (const [file, prev] of PRIVATE) {
  const r = await scenario("x=1\n", file, prev);
  assert.equal(r.counts.oauth, 0, "비공개 경로 인증 교환 0회: " + file);
  assert.equal(r.counts.messages, 0, "비공개 경로 Messages 0회: " + file);
  assert.equal(r.result.api_calls, 0, "비공개 경로 api_calls 0: " + file);
}
console.log("PASS deep 비공개 경로(대소문자·옛 경로·키·tfstate 포함): 인증 교환·Messages 0회");

// 정규식 인자 안의 비밀값이 든 일반 코드 PR: runCentral 수준에서 인증 교환·Messages 0회
{
  const SECRET_RX = "Qz7Lm3" + "Vb9Xk2" + "Hd5Pqw";
  const rx = await scenario("package x\n\nval passwordPattern = Regex(\"" + SECRET_RX + "(?:x)[*\")\n");
  assert.equal(rx.counts.oauth, 0, "정규식 안 비밀값 PR: 인증 교환 0회");
  assert.equal(rx.counts.messages, 0, "정규식 안 비밀값 PR: Messages 0회");
  assert.equal(rx.result.api_calls, 0, "정규식 안 비밀값 PR: api_calls 0");
  console.log("PASS deep 정규식 인자 안 비밀값 PR: 인증 교환·Messages 0회");
}

console.log("OK " + (2 + 1 + PRIVATE.length + 1) + " checks");
