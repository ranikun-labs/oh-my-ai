#!/usr/bin/env node
// RPL-650: Owner 확인 창(ask) 병합의 감사 기록과 모드별 판정 회귀 표.
// - 판정: 보호 경로 6종 × default·acceptEdits·auto → ask, plan·하위 에이전트·조회 실패·검수 기록 없음 → deny. 일반 문서 PR 은 pass.
// - 기록: ask 를 내면 requested 한 줄, 같은 tool_use_id 의 Bash 가 끝나면 executed 한 줄(명령 원문 없음).
// - 기록 실패는 판정을 바꾸지 않는다.
// 네트워크에 닿지 않는다. 기록은 임시 XDG_STATE_HOME 에만 쓴다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_POLICY_PATH, loadBranchPolicy, loadDeltaPolicy } from "./lib/merge-boundary.mjs";
import { evaluateMergeBoundaryGuard, mergeTargets } from "./lib/merge-boundary-guard.mjs";
import { ownerConfirmPostToolUse } from "./lib/owner-confirm-audit.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 650;
const HEAD = "c".repeat(40);
const BASE_SHA = "d".repeat(40);
const CMD = `gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=rebase -f sha=${HEAD}`;
const file = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const policy = loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const DOC = "docs/context/x.md";
const REC = { author_association: "MEMBER", body: `Review: MERGE_READY\nHEAD: ${HEAD}\nWriter: ai-writer-1\nReviewer: ai-reviewer-1\nCI: run 1 success` };
const GREEN = { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] };
const PATHS = [
  "harness-foundation-docs/secret/prod.env",
  "src/auth/session.ts",
  "src/permission/policy.ts",
  "db/migration/V202.sql",
  ".github/workflows/ci.yml",
  "hooks/guard.mjs",
];
const facts = (files) => ({
  headSha: HEAD, headRef: "feat/RPL-650-x", headRepo: REPO, baseRef: "dev", baseRepo: REPO, baseSha: BASE_SHA,
  files, prAuthor: "ai-writer", mergeable: true, mergeableState: "clean", state: "open", title: "RPL-650 테스트 PR",
});
const hook = (o = {}) => ({
  tool_name: "Bash",
  tool_use_id: o.id ?? "toolu_test_1",
  tool_input: { command: o.command ?? CMD },
  cwd: "/nonexistent",
  permission_mode: o.mode ?? "default",
  ...(o.agent ? { agent_id: "sub-1" } : {}),
});
function deps(files, over = {}) {
  return {
    branchPolicy: file,
    delta: policy.delta,
    resolveBase: () => "dev",
    resolveBaseSha: () => BASE_SHA,
    prFacts: () => facts(files),
    listComments: () => [REC],
    listChecks: () => GREEN,
    listFiles: () => files.map((f) => ({ filename: f, status: "modified" })),
    listReviews: () => [],
    prTitle: () => "RPL-650 테스트 PR",
    ...over,
  };
}
const verdict = (r) => (r === null ? "pass" : r.hookSpecificOutput.permissionDecision);
const guard = (h, d, env = {}) => evaluateMergeBoundaryGuard(h, env, d);

let n = 0;
const ok = (name) => { n++; console.log(`ok - ${name}`); };

// 1. 판정 회귀 표
for (const p of PATHS) {
  const rows = [
    { mode: "default", want: "ask" },
    { mode: "acceptEdits", want: "ask" },
    { mode: "auto", want: "ask" },
    { mode: "plan", want: "deny" },
    { mode: "default", agent: true, want: "deny" },
  ];
  for (const row of rows) {
    assert.equal(verdict(guard(hook({ mode: row.mode, agent: row.agent }), deps([p]))), row.want, `${p} / ${row.mode}${row.agent ? " / agent" : ""}`);
  }
  assert.equal(verdict(guard(hook(), deps([p], { prFacts: () => null }))), "deny", `${p} / 조회 실패`);
  assert.equal(verdict(guard(hook(), deps([p], { listComments: () => [] }))), "deny", `${p} / 검수 기록 없음`);
}
ok("보호 경로 6종 × default·acceptEdits·auto→ask, plan·하위 에이전트·조회 실패·검수 기록 없음→deny");
assert.equal(verdict(guard(hook({ mode: "auto" }), deps([DOC]))), "pass");
ok("일반 문서 PR 은 auto 에서도 pass");

// 2. 감사 기록: requested·executed 한 줄씩, 명령 원문 없음
const stateHome = fs.mkdtempSync(path.join("/tmp/claude-0/s/578824025352/scratchpad", "rpl650-audit-"));
const env = { XDG_STATE_HOME: stateHome };
const auditFile = path.join(stateHome, "oh-my-ai", "owner-confirm-audit.log");
{
  const r = guard(hook({ mode: "auto", id: "toolu_a" }), deps([PATHS[0]]), env);
  assert.equal(verdict(r), "ask");
  const lines = fs.readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].stage, "requested");
  assert.equal(lines[0].repo, REPO);
  assert.equal(lines[0].pr, PR);
  assert.equal(lines[0].head, HEAD);
  assert.equal(lines[0].permission_mode, "auto");
  assert.equal(lines[0].tool_use_id, "toolu_a");
  assert.ok(!fs.readFileSync(auditFile, "utf8").includes("merge_method"), "명령 원문을 남기지 않는다");
  ok("ask 를 내면 requested 한 줄(시각·저장소·PR·HEAD·모드·tool_use_id), 명령 원문 없음");

  const post = { tool_name: "Bash", tool_use_id: "toolu_a", tool_input: { command: CMD }, cwd: "/nonexistent", tool_response: { stdout: "ok" } };
  const note = ownerConfirmPostToolUse(post, { env, mergeTargetsOf: (c, cwd) => mergeTargets(c, cwd) });
  assert.ok(note && note.includes("허용 주체는 기록으로 증명되지 않음"), "AI 안내 문구");
  const after = fs.readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(after.length, 2);
  assert.equal(after[1].stage, "executed");
  assert.equal(after[1].tool_use_id, "toolu_a");
  assert.equal(ownerConfirmPostToolUse(post, { env, mergeTargetsOf: (c, cwd) => mergeTargets(c, cwd) }), null, "executed 는 한 번만");
  ok("실행 뒤 executed 한 줄과 허용 주체 증명 안내, 같은 호출은 한 번만 기록");
}
// 3. 기록 실패는 판정을 바꾸지 않는다
{
  const r = guard(hook({ mode: "default" }), deps([PATHS[1]], { audit: () => { throw new Error("disk full"); } }), env);
  assert.equal(verdict(r), "ask", "기록이 실패해도 ask 그대로");
  ok("기록 실패(쓰기 예외)는 판정을 바꾸지 않는다(ask 유지)");
}
// 4. 실행되지 않았거나 중단된 호출은 executed 로 쓰지 않는다
{
  const before = fs.readFileSync(auditFile, "utf8").split("\n").filter(Boolean).length;
  const post = { tool_name: "Bash", tool_use_id: "toolu_none", tool_input: { command: CMD }, cwd: "/nonexistent", tool_response: {} };
  assert.equal(ownerConfirmPostToolUse(post, { env, mergeTargetsOf: (c, cwd) => mergeTargets(c, cwd) }), null);
  assert.equal(fs.readFileSync(auditFile, "utf8").split("\n").filter(Boolean).length, before);
  ok("requested 가 없는 tool_use_id 는 executed 를 남기지 않는다");
}
fs.rmSync(stateHome, { recursive: true, force: true });
console.log(`all ${n} groups passed`);
