#!/usr/bin/env node
// RPL-334: push / PR 생성 뒤 CI 대기 안내 hook 의 판정과 실제 hook 진입점 동작을 검증한다. 네트워크 없음.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CI_WATCH_NOTICE, ciWatchNotice } from "./lib/ci-watch-notice.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bash = (command, response = { stdout: "", stderr: "" }) => ({ tool_name: "Bash", tool_input: { command }, tool_response: response, cwd: root });

const cases = [
  ["git push → 안내", bash("git push -u origin HEAD:claude/x"), true],
  ["git push --force-with-lease → 안내", bash("git push --force-with-lease=b:abc origin HEAD:b"), true],
  ["gh pr create → 안내", bash("gh pr create --fill"), true],
  ["gh api pulls POST → 안내", bash("gh api -X POST repos/o/r/pulls -f title=t -f head=h -f base=master"), true],
  ["셸 래핑된 git push → 안내", bash("bash -c 'git push origin HEAD'"), true],
  ["git push --dry-run → 없음", bash("git push --dry-run origin HEAD"), false],
  ["git push -n → 없음", bash("git push -n origin HEAD"), false],
  ["Everything up-to-date → 없음", bash("git push", { stdout: "", stderr: "Everything up-to-date" }), false],
  ["무관한 명령 → 없음", bash("git status && ls"), false],
  ["git pull → 없음", bash("git pull --rebase origin master"), false],
  ["gh pr view → 없음", bash("gh pr view 12"), false],
  ["도구 실패(is_error) → 없음", bash("git push origin HEAD", { is_error: true }), false],
  ["도구 중단(interrupted) → 없음", bash("git push origin HEAD", { interrupted: true }), false],
  ["비 Bash 도구 → 없음", { tool_name: "Edit", tool_input: { command: "git push" } }, false],
];

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`PASS ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}\n  ${error.message.split("\n")[0]}`); }
}

for (const [name, event, expected] of cases) {
  check(`unit: ${name}`, () => assert.equal(ciWatchNotice(event), expected ? CI_WATCH_NOTICE : ""));
}
check("unit: 안내 문구는 한국어 한 줄이고 ci-watch / pr-finish 를 가리킨다", () => {
  assert.equal(CI_WATCH_NOTICE.includes("\n"), false);
  assert.match(CI_WATCH_NOTICE, /ci-watch/);
  assert.match(CI_WATCH_NOTICE, /oh-my-ai pr-finish/);
});

// 실제 hook 진입점: 기존 PostToolUse 출력(Jira 추적 등)을 깨지 않고 additionalContext 에 한 줄이 붙는지 본다.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-watch-hook-"));
function hook(event) {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "oh-my-ai.mjs"), "hook", "claude", "PostToolUse"], {
    cwd: root,
    input: JSON.stringify(event),
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, "cfg") },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}
const ctx = out => out.hookSpecificOutput?.additionalContext ?? "";
for (const [name, event, expected] of cases) {
  check(`hook: ${name}`, () => {
    const context = ctx(hook({ hook_event_name: "PostToolUse", session_id: "s", ...event }));
    if (expected) assert.ok(context.includes(CI_WATCH_NOTICE), `notice missing: ${context}`);
    else assert.ok(!context.includes(CI_WATCH_NOTICE), `unexpected notice: ${context}`);
  });
}
check("hook: 깨진 stdin 이어도 exit 0, 안내 없음 (fail-open)", () => {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "oh-my-ai.mjs"), "hook", "claude", "PostToolUse"], { cwd: root, input: "{not json", encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, "state") } });
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes(CI_WATCH_NOTICE));
});

// RPL-338: 실제 병합 허용 조건에 보호 규칙 파일 재평가와 같은 HEAD 조건이 있어야 한다.
check("skill: 병합 조건에 보호 규칙 재평가·같은 HEAD 조건 명시", () => {
  const skill = fs.readFileSync(path.join(root, "skills", "ci-watch", "SKILL.md"), "utf8");
  assert.match(skill, /보호 규칙 파일\(정본 스냅샷, 승인 검사 스크립트·워크플로, 계약 테스트\)을 바꾼 PR은 병합 직전 Owner 승인 재평가\(rules-snapshot 승인 검사\)를 통과한 뒤에만 실제 병합한다/);
  assert.match(skill, /필수 체크와 저장소 규칙을 검수한 같은 HEAD에서 충족해야 한다/);
  // 두 조건은 "둘 중 하나" 선택지가 아니라 항상 적용되는 AND 조건이어야 한다: 별도 4번 항목 아래에 있어야 한다.
  const iEither = skill.indexOf("둘 중 하나가 이미 있을 때만");
  const iAll = skill.indexOf("\n4. 병합까지 쓰는 경우 3번과 별개로, 아래를 모두 충족해야 한다");
  const iProt = skill.indexOf("보호 규칙 파일(정본 스냅샷");
  const iHead = skill.indexOf("필수 체크와 저장소 규칙을 검수한 같은 HEAD");
  const iEnd = skill.indexOf("\n## 종료 코드별 행동");
  assert.ok(iEither >= 0 && iAll > iEither, "AND 조건 항목(4번)이 선택지(3번) 뒤에 있어야 한다");
  assert.ok(iProt > iAll && iHead > iAll && iProt < iEnd && iHead < iEnd, "두 조건은 4번 항목 아래에 있어야 한다");
});

fs.rmSync(home, { recursive: true, force: true });
console.log(`\nci-watch hook tests: ${failed ? "FAILED" : "all passed"}`);
process.exitCode = failed ? 1 : 0;
