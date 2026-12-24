#!/usr/bin/env node
// RPL-650: Owner 확인 창(ask) 병합의 감사 기록과 모드별 판정 회귀 표.
// - 판정: 보호 경로 6종 × default·acceptEdits·auto → ask, plan·하위 에이전트·조회 실패·검수 기록 없음 → deny. 일반 문서 PR 은 pass.
// - 기록: ask 를 내면 requested 한 줄, 같은 tool_use_id 의 Bash 가 끝나면 merged(응답 merged:true, 종료 0) 또는 ended 한 줄. 명령 원문은 없다.
// - 기록 실패는 판정을 바꾸지 않는다. 감사 모듈은 보호 경로(merge-boundary*)에 있어야 하고, 가드가 전이적으로 import 하는 모듈도 보호 경로여야 한다.
// 네트워크에 닿지 않는다. 기록은 임시 XDG_STATE_HOME(os.tmpdir 아래)에만 쓴다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_POLICY_PATH, isOwnerConfirmPath, loadBranchPolicy, loadDeltaPolicy } from "./lib/merge-boundary.mjs";
import { evaluateMergeBoundaryGuard, mergeTargets } from "./lib/merge-boundary-guard.mjs";
import {
  OWNER_CONFIRM_AUDIT_MAX_BYTES,
  appendOwnerConfirmAudit,
  ownerConfirmPostToolUse,
} from "./lib/merge-boundary-owner-confirm-audit.mjs";

const SCRIPTS = path.dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = path.resolve(SCRIPTS, "..");
const REPO = "ranikun-labs/oh-my-ai";
const PR = 650;
const HEAD = "c".repeat(40);
const BASE_SHA = "d".repeat(40);
const CMD = `gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=rebase -f sha=${HEAD}`;
const CMD_OTHER_PR = `gh api -X PUT repos/${REPO}/pulls/${PR + 1}/merge -f merge_method=rebase -f sha=${HEAD}`;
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
  tool_use_id: o.id === undefined ? "toolu_test_1" : o.id,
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
const readLines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const post = (o = {}) => ({
  tool_name: "Bash",
  tool_use_id: o.id === undefined ? "toolu_a" : o.id,
  tool_input: { command: o.command ?? CMD },
  cwd: "/nonexistent",
  tool_response: o.response ?? { stdout: JSON.stringify({ merged: true, sha: HEAD }), exit_code: 0 },
});
const mt = (c, cwd) => mergeTargets(c, cwd);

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

// 2. 감사 기록 (임시 상태 디렉터리)
const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "rpl650-audit-"));
const env = { XDG_STATE_HOME: stateHome };
const auditFile = path.join(stateHome, "oh-my-ai", "owner-confirm-audit.log");
{
  const r = guard(hook({ mode: "auto", id: "toolu_a" }), deps([PATHS[0]]), env);
  assert.equal(verdict(r), "ask");
  const lines = readLines(auditFile);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].stage, "requested");
  assert.equal(lines[0].repo, REPO);
  assert.equal(lines[0].pr, PR);
  assert.equal(lines[0].head, HEAD);
  assert.equal(lines[0].permission_mode, "auto");
  assert.equal(lines[0].tool_use_id, "toolu_a");
  assert.ok(!fs.readFileSync(auditFile, "utf8").includes("merge_method"), "명령 원문을 남기지 않는다");
  ok("ask 를 내면 requested 한 줄(시각·저장소·PR·HEAD·모드·tool_use_id), 명령 원문 없음");

  const note = ownerConfirmPostToolUse(post(), { env, mergeTargetsOf: mt });
  assert.ok(note && note.includes("허용 주체는 기록으로 증명되지 않음"), "merged 안내 문구");
  const after = readLines(auditFile);
  assert.equal(after.length, 2);
  assert.equal(after[1].stage, "merged");
  assert.equal(after[1].tool_use_id, "toolu_a");
  assert.equal(ownerConfirmPostToolUse(post(), { env, mergeTargetsOf: mt }), null, "최종 단계는 한 번만 기록");
  ok("응답 merged:true·종료 0 이면 merged 한 줄과 허용 주체 증명 안내, 같은 호출은 한 번만");
}
// 3. 실패 응답은 merged 로 쓰지 않는다(ended)
{
  const cases = [
    { id: "toolu_exit1", response: { stdout: JSON.stringify({ message: "HEAD mismatch", status: 409 }), stderr: "gh: 409", exit_code: 1 }, name: "종료 코드 1·HEAD 불일치 409" },
    { id: "toolu_int", response: { stdout: JSON.stringify({ merged: true }), interrupted: true }, name: "중단(interrupted)" },
    { id: "toolu_nomerged", response: { stdout: "not json" }, name: "응답이 JSON 이 아님" },
    { id: "toolu_false", response: { stdout: JSON.stringify({ merged: false }), exit_code: 0 }, name: "merged:false" },
  ];
  for (const c of cases) {
    assert.equal(verdict(guard(hook({ id: c.id, mode: "default" }), deps([PATHS[1]]), env)), "ask", c.name);
    const note = ownerConfirmPostToolUse(post({ id: c.id, response: c.response }), { env, mergeTargetsOf: mt });
    assert.ok(note && note.includes("병합 여부는 이 기록으로 확인되지 않습니다"), `${c.name}: ended 안내`);
    const last = readLines(auditFile).filter((r) => r.tool_use_id === c.id).pop();
    assert.equal(last.stage, "ended", `${c.name}: ended 로 기록`);
  }
  ok("종료 코드 1(HEAD 불일치 409)·중단·JSON 아님·merged:false 는 merged 가 아니라 ended 로 기록");
}
// 4. 대상 PR 이 다르거나 tool_use_id 가 없으면 아무것도 남기지 않는다
{
  const before = readLines(auditFile).length;
  assert.equal(ownerConfirmPostToolUse(post({ id: "toolu_a", command: CMD_OTHER_PR }), { env, mergeTargetsOf: mt }), null, "다른 PR 명령에 같은 id 를 붙이지 않는다");
  assert.equal(ownerConfirmPostToolUse(post({ id: "" }), { env, mergeTargetsOf: mt }), null, "빈 tool_use_id");
  assert.equal(ownerConfirmPostToolUse({ ...post(), tool_use_id: undefined }, { env, mergeTargetsOf: mt }), null, "tool_use_id 없음");
  assert.equal(readLines(auditFile).length, before, "기록이 늘지 않는다");
  ok("대상 PR 이 다르거나 tool_use_id 가 없으면 기록하지 않는다");
}
// 5. 요청에 tool_use_id 가 없으면 실행 쪽이 짝을 찾지 못해 아무 기록도 남지 않는다
{
  assert.equal(verdict(guard(hook({ id: null, mode: "default" }), deps([PATHS[2]]), env)), "ask", "tool_use_id 없는 요청도 판정은 ask");
  assert.equal(ownerConfirmPostToolUse(post({ id: null }), { env, mergeTargetsOf: mt }), null);
  ok("요청에 tool_use_id 가 없어도 판정은 ask, 실행 기록은 짝이 없어 남지 않는다");
}
// 6. 기록 실패는 판정을 바꾸지 않는다
{
  const r = guard(hook({ mode: "default" }), deps([PATHS[1]], { audit: () => { throw new Error("disk full"); } }), env);
  assert.equal(verdict(r), "ask", "기록이 실패해도 ask 그대로");
  ok("기록 실패(쓰기 예외)는 판정을 바꾸지 않는다(ask 유지)");
}
// 7. 로그 회전: 1MB 를 넘으면 한 세대만 옮긴다
{
  const rotEnv = { XDG_STATE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "rpl650-rot-")) };
  const rotFile = path.join(rotEnv.XDG_STATE_HOME, "oh-my-ai", "owner-confirm-audit.log");
  fs.mkdirSync(path.dirname(rotFile), { recursive: true });
  fs.writeFileSync(rotFile, "x".repeat(OWNER_CONFIRM_AUDIT_MAX_BYTES + 1));
  appendOwnerConfirmAudit({ stage: "requested", repo: REPO, pr: PR, head: HEAD, permission_mode: "default", tool_use_id: "t" }, rotEnv);
  assert.ok(fs.existsSync(`${rotFile}.1`), "이전 로그가 .1 로 옮겨진다");
  assert.equal(readLines(rotFile).length, 1, "새 로그에는 새 줄 한 개");
  fs.rmSync(rotEnv.XDG_STATE_HOME, { recursive: true, force: true });
  ok("로그가 1MB 를 넘으면 .1 로 한 번 옮기고 새로 쓴다");
}
fs.rmSync(stateHome, { recursive: true, force: true });

// 8. 전이 보호: 감사 모듈과 가드가 전이적으로 import 하는 저장소 모듈은 보호 경로여야 한다.
// 알려진 기존 gap(수정하지 않고 보고만): 아래 목록은 이 PR 이전부터 빠져 있던 모듈이다. 목록이 늘면 실패한다.
const KNOWN_UNPROTECTED_PRE_EXISTING = ["scripts/lib/remote-redaction.mjs"];
{
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g)) walk(path.normalize(path.join(path.dirname(rel), m[1])));
  };
  walk("scripts/lib/merge-boundary-guard.mjs");
  walk("scripts/lib/merge-boundary-owner-confirm-audit.mjs");
  const unprotected = [...seen].filter((f) => !isOwnerConfirmPath(f, policy)).sort();
  assert.deepEqual(unprotected, KNOWN_UNPROTECTED_PRE_EXISTING, "가드 전이 import 중 보호 경로가 아닌 모듈(기존 gap 목록과 다름)");
  assert.ok(seen.has("scripts/lib/merge-boundary-owner-confirm-audit.mjs"));
  ok("가드가 전이적으로 import 하는 모듈은 보호 경로 판정을 받는다(기존 gap 1개는 목록으로 고정, 신규 빠짐은 실패)");
}
console.log(`all ${n} groups passed`);
