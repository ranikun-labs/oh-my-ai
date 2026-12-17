#!/usr/bin/env node
// RPL-500 회귀 테스트: 전역 훅 진입점(`oh-my-ai hook claude PreToolUse`)이 push 가드를 실제로 적용하는지 확인한다.
// 실제 Claude PreToolUse JSON 형식(hook_event_name·cwd·tool_name·tool_input.command)을 stdin으로 넣는다.
// 차단 판정 자체는 test-push-guard.mjs가 맡고, 여기서는 디스패치 연결과 응답 형식만 본다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "oh-my-ai.mjs");

// 임시 저장소를 cwd로 쓴다. 현재 브랜치 판정이 실제 git을 타게 하기 위함이다.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "rpl500-dispatch-"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "rpl500-home-"));
spawnSync("git", ["-C", work, "init", "-q", "-b", "feat/x"]);

function hookInput(command) {
  return JSON.stringify({
    session_id: "rpl500-test",
    transcript_path: path.join(work, "none.jsonl"),
    cwd: work,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: "toolu_rpl500_test",
  });
}

function dispatch(command) {
  // RPL-520: 호출자의 클라우드 세션 변수(CLAUDE_CODE_REMOTE)가 비클라우드 기대 케이스를 바꾸지 않도록 자식 env에서 제거한다.
  const childEnv = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, "state"), OH_MY_AI_WORK_START_RUNTIME: "" };
  delete childEnv.CLAUDE_CODE_REMOTE;
  const r = spawnSync(process.execPath, [cli, "hook", "claude", "PreToolUse"], {
    input: hookInput(command),
    encoding: "utf8",
    cwd: work,
    timeout: 20000,
    env: childEnv,
  });
  const lines = String(r.stdout || "").split("\n").filter(Boolean);
  const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  return {
    status: r.status,
    lines,
    decision: last?.hookSpecificOutput?.permissionDecision ?? null,
    reason: String(last?.hookSpecificOutput?.permissionDecisionReason ?? ""),
  };
}

const cases = [
  ["(a) git push origin HEAD:master", "git push origin HEAD:master", "deny"],
  ["(b) git push origin master", "git push origin master", "deny"],
  ["(c) git push -u origin HEAD:claude/x", "git push -u origin HEAD:claude/x", "allow"],
  ["(d) git status", "git status", "allow"],
  ["(e) gh pr merge (기존 병합 가드 경로)", "gh pr merge 1 --rebase", "deny"],
  ["(f) gh api merge 직접 호출 (영수증 없음)", `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/1/merge -f merge_method=rebase -f sha=${"a".repeat(40)}`, "deny"],
  ["(g) 따옴표 미종결 push (해석 실패 fail-closed)", "git push origin 'HEAD:master", "deny"],
];

let failures = 0;
const report = [];
for (const [label, command, expected] of cases) {
  const got = dispatch(command);
  // push 가드(RPL-185) 판정인지 사유 표식으로 구분한다. 다른 가드(RPL-392 등)의 deny로 통과하면 안 된다.
  const isPushCase = command.startsWith("git push");
  const sourceOk = !(isPushCase && expected === "deny") || got.reason.includes("(RPL-185)");
  const ok = got.status === 0 && got.lines.length <= 1 && got.decision === (expected === "deny" ? "deny" : null) && sourceOk;
  if (!ok) failures += 1;
  report.push(`${ok ? "PASS" : "FAIL"} ${label}: 기대 ${expected}, 실제 decision=${got.decision} 출력줄=${got.lines.length}`);
}

// 현재 브랜치가 master이면 인자 없는 push는 차단돼야 한다.
spawnSync("git", ["-C", work, "checkout", "-q", "-b", "master"]);
const onMaster = dispatch("git push");
const onMasterOk = onMaster.status === 0 && onMaster.lines.length === 1 && onMaster.decision === "deny" && onMaster.reason.includes("(RPL-185)");
if (!onMasterOk) failures += 1;
report.push(`${onMasterOk ? "PASS" : "FAIL"} (h) master 위 git push: 기대 deny, 실제 decision=${onMaster.decision} 출력줄=${onMaster.lines.length}`);

fs.rmSync(work, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });

for (const line of report) console.log(line);
assert.equal(failures, 0, `${failures}건 실패`);
console.log(`push-guard-dispatch: PASS (케이스 ${cases.length + 1})`);
