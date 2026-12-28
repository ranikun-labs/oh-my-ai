#!/usr/bin/env node
// RPL-364 계약 시험: 병합·push·Jira 가드가 판정 전에 함께 읽는 파일은 Owner 확인 경로(또는 근거와 함께 등록된 advisory 예외)여야 한다.
// 진입점은 손 목록이 아니라 설정 파일의 훅 명령에서 읽는다. 그 파일이 정적 import 로 따라가는 모든 파일을 실제 isOwnerConfirmPath 로 판정한다.
// 동적 로드(import(...), require(...))가 있는 파일은 실패시키고, 정당한 것만 이유와 함께 허용 목록에 둔다.
// 이 파일은 보호 이름(test-merge-boundary*)이라 Owner 확인 대상이며, 일반 CI(scripts/test-*.mjs 실행)가 실행한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { isOwnerConfirmPath } = await import(pathToFileURL(path.join(ROOT, "scripts", "lib", "merge-boundary.mjs")).href);
const { guardFailureDecision, guardRelevant } = await import(pathToFileURL(path.join(ROOT, "scripts", "lib", "guard-failure-deny.mjs")).href);
const policy = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "review-policy.json"), "utf8"));
const delta = policy.delta;
const exceptions = new Set((delta.owner_confirm_exceptions ?? []).map((e) => e.path));

// 설정 파일의 훅 명령에서 진입점을 얻는다. 설치된 훅 명령이 실행하는 파일만 본다.
const HOOK_SETTINGS = ["claude/settings.json", ".claude/settings.json", "codex/hooks.json"].filter((f) => fs.existsSync(path.join(ROOT, f)));
function hookEntries() {
  const out = new Set();
  for (const rel of HOOK_SETTINGS) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const m of text.matchAll(/scripts\/[A-Za-z0-9_./-]+\.(?:mjs|sh)/g)) out.add(m[0]);
    if (/oh-my-ai\\?"?\s+hook\s/u.test(text) || /oh-my-ai hook /u.test(text)) out.add("scripts/oh-my-ai.mjs");
    if (/harness-event/u.test(text)) out.add("scripts/harness-event.mjs");
  }
  return [...out].sort();
}
// 설정 파일에 없는 가드 진입점: pre-push(git 훅 설치 경로)와 pr-finish(CLI). 이유를 적는다.
const EXTRA_ENTRIES = new Map([
  ["scripts/pr-finish.mjs", "PR 병합 CLI 진입점(훅 설정이 아니라 명령으로 실행)"],
  ["scripts/git-identity-guard.mjs", "커밋·push 신원 가드(설치기가 git 훅·명령으로 연결)"],
  ["scripts/merge-runtime-hooks.mjs", "런타임 설정에 훅을 등록하는 설치 단계 진입점"],
  ["scripts/jira-tracking-pre-push.mjs", "git pre-push 훅 진입점(설치기가 git 훅으로 연결)"],
]);
// 설치·자동 갱신 파일(정적 import 밖에서 실행되는 것).
const INSTALL_FILES = [
  "setup.sh",
  "scripts/lib/one-command-install.mjs",
  "scripts/fix-plugin-install-paths.sh",
  "scripts/cloud-setup-model-policy.sh",
  "scripts/lib/session-start-auto-update.mjs",
  "scripts/lib/update-channel.mjs",
];
// 의도된 빈 보호 글롭: 일치 파일이 없어도 되는 것만 사유와 함께 적는다. 사유 없이 추가하지 않는다.
const INTENTIONAL_EMPTY = new Map([
  ["scripts/merge-boundary*.mjs", "신뢰 루트(GATE_OWNER_TRUST_ROOTS)와 같은 이름 규칙. 현재 병합 경계 모듈은 scripts/lib 아래에 있다."],
  ["scripts/lib/*pre-push*.mjs", "pre-push 가드 모듈 이름 자리. 현재 pre-push 진입점은 scripts/jira-tracking-pre-push.mjs 하나다."],
]);
// 정당한 동적 로드: 이 목록 밖의 동적 로드는 실패한다.
const DYNAMIC_OK = new Map([
  ["scripts/lib/session-start-auto-update.mjs", "동적 import 문자열은 자식 프로세스(node -e) 안의 설치 점검 코드이며, 이 프로세스가 모듈을 동적으로 로드하지 않는다."],
]);

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\b[^;'"]*?from\s*["'](\.{1,2}\/[^"']+)["']|(?:^|\n)\s*import\s*["'](\.{1,2}\/[^"']+)["']/g;

function staticClosure(entries) {
  const seen = new Set();
  const queue = entries.map((e) => path.join(ROOT, e));
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || !fs.existsSync(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(IMPORT_RE)) queue.push(path.resolve(path.dirname(file), m[1] ?? m[2]));
  }
  return [...seen].map((f) => path.relative(ROOT, f).split(path.sep).join("/")).sort();
}

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) walk(full, out);
    else out.push(path.relative(ROOT, full).split(path.sep).join("/"));
  }
  return out;
}

// 글롭 의미는 merge-boundary.mjs 의 globToRe 와 같다(**, *).
const escapeRe = (s) => s.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
const globToRe = (glob) => new RegExp(`^${glob.split("**").map((part) => part.split("*").map(escapeRe).join("[^/]*")).join(".*")}$`);

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`not ok - ${name}\n${String(error?.message ?? error).slice(0, 2000)}`);
  }
}

const entries = [...new Set([...hookEntries(), ...EXTRA_ENTRIES.keys()])].sort();
const closure = staticClosure(entries);
const repoFiles = walk(ROOT);

check("설정 파일의 훅 명령에서 가드 진입점을 찾았다(oh-my-ai·push·병합 훅)", () => {
  assert.ok(HOOK_SETTINGS.length > 0, "훅 설정 파일이 없다");
  for (const must of ["scripts/oh-my-ai.mjs", "scripts/push-guard-hook.mjs", "scripts/gh-merge-allow-hook.mjs"]) {
    assert.ok(entries.includes(must), `설정 파일 훅 명령에서 ${must} 를 찾지 못함`);
  }
});

check("진입점과 설치 파일이 모두 존재한다", () => {
  const missing = entries.concat(INSTALL_FILES).filter((f) => !fs.existsSync(path.join(ROOT, f)));
  assert.deepEqual(missing, []);
});

check("훅·가드 진입점의 정적 import 전체와 설치 파일이 Owner 확인 경로 또는 등록된 예외다", () => {
  const targets = [...new Set([...closure, ...INSTALL_FILES])].sort();
  const unprotected = targets.filter((f) => !exceptions.has(f) && isOwnerConfirmPath(f, policy) !== true);
  assert.deepEqual(unprotected, [], `보호 밖 파일 ${unprotected.length}개(owner_confirm_paths 에 추가하거나 근거와 함께 예외 등록):\n${unprotected.join("\n")}`);
});

check("따라간 파일에 동적 로드가 없거나 허용 목록(이유 포함)에 있다", () => {
  const targets = [...new Set([...closure, ...INSTALL_FILES])].filter((f) => f.endsWith(".mjs") || f.endsWith(".js"));
  const bad = [];
  for (const f of targets) {
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    if (/\bimport\s*\(|\brequire\s*\(|\bcreateRequire\b/u.test(text) && !DYNAMIC_OK.has(f)) bad.push(f);
  }
  assert.deepEqual(bad, [], `동적 로드가 있는 파일(허용 목록에 이유와 함께 추가하거나 정적 import 로 바꾼다):\n${bad.join("\n")}`);
});

check("허용된 동적 로드 항목에는 이유가 있고 실제 파일이다", () => {
  for (const [f, why] of DYNAMIC_OK) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), f);
    assert.ok(why.length > 0, f);
  }
});

check("owner_confirm_paths 의 리터럴 경로는 실제로 존재한다", () => {
  const missing = delta.owner_confirm_paths.filter((g) => !/[*?]/u.test(g) && !fs.existsSync(path.join(ROOT, g)));
  assert.deepEqual(missing, []);
});

check("owner_confirm_paths 의 글롭은 파일을 하나 이상 잡거나 의도된 빈 글롭으로 표시되어 있다", () => {
  const empty = delta.owner_confirm_paths.filter((g) => /[*?]/u.test(g) && !repoFiles.some((f) => globToRe(g).test(f)));
  const unexplained = empty.filter((g) => !INTENTIONAL_EMPTY.has(g));
  assert.deepEqual(unexplained, [], `아무 파일도 잡지 않는 보호 글롭:\n${unexplained.join("\n")}`);
});

check("가드 이름 파일(shell-words-guard 등)은 글롭으로 보호된다", () => {
  for (const f of ["scripts/lib/shell-words-guard.mjs", "scripts/lib/guard-failure-deny.mjs", "scripts/lib/jira-tracking-guard.mjs"]) {
    assert.equal(isOwnerConfirmPath(f, policy), true, f);
  }
});

check("예외 목록에는 근거(class·basis)가 있다", () => {
  for (const e of delta.owner_confirm_exceptions ?? []) {
    assert.ok(typeof e.class === "string" && e.class.length > 0 && typeof e.basis === "string" && e.basis.length > 0, e.path);
  }
});

check("가드 판정 중 예외는 관련 호출에서 거부로 끝난다(무관한 호출은 통과)", () => {
  const merge = { tool_name: "Bash", tool_input: { command: "gh api -X PUT repos/o/r/pulls/1/merge" } };
  const unrelated = { tool_name: "Bash", tool_input: { command: "ls -la" } };
  const editOther = { tool_name: "Edit", tool_input: { file_path: "docs/x.md", new_string: "hello" } };
  assert.equal(guardFailureDecision(merge, "병합 가드", "merge")?.hookSpecificOutput?.permissionDecision, "deny");
  assert.equal(guardFailureDecision(unrelated, "병합 가드", "merge"), null);
  assert.equal(guardFailureDecision(editOther, "승인 레벨 가드", "approval"), null);
  assert.equal(guardRelevant({}, "merge"), false, "입력을 읽지 못한 호출은 판정 대상이 없다");
  const push = { tool_name: "Bash", tool_input: { command: "git -C /x status push" } };
  assert.equal(guardFailureDecision(push, "Jira 가드", "jira")?.hookSpecificOutput?.permissionDecision, "deny");
  assert.equal(guardFailureDecision({ tool_name: "Task", tool_input: { prompt: "x" } }, "Jira 가드", "jira"), null, "대상이 아닌 Task 는 거부하지 않는다");
});

if (failures > 0) {
  console.log(`\n${failures} 개 실패`);
  process.exit(1);
}
console.log("\nall ok");
