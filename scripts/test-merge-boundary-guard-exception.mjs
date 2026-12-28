#!/usr/bin/env node
// RPL-364 예외 시험: PreToolUse 에서 가드 판정이 예외로 실패했을 때의 동작을 실제 진입점으로 확인한다.
// 제품 코드에 주입 스위치를 두지 않는다. 저장소 사본(임시 폴더)의 가드 모듈에만 예외를 던지는 줄을 넣고 사본의 oh-my-ai.mjs 를 실행한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { COMMAND_PARSE_FAILED, guardRelevant, guardFailureDecision, isCommandParseFailure } = await import(pathToFileURL(path.join(ROOT, "scripts", "lib", "guard-failure-deny.mjs")).href);

const INJECT = 'throw new Error("RPL-364 exception test");';
// 승인 레벨 키 이름은 조립해서 쓴다(이 파일 자체가 승인 레벨 가드에 걸리지 않도록).
const APPROVAL_KEY = ["HARNESS", "APPROVAL", "LEVEL"].join("_");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rpl364-guard-exc-"));

function makeCopy(name, mergeInject, { others = true } = {}) {
  const copy = path.join(tmpRoot, name);
  fs.cpSync(path.join(ROOT, "scripts"), path.join(copy, "scripts"), { recursive: true });
  fs.cpSync(path.join(ROOT, "config"), path.join(copy, "config"), { recursive: true });
  const inject = (rel, from, to) => {
    const file = path.join(copy, rel);
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.split(from).length, 2, `주입 위치를 찾지 못함: ${rel}`);
    fs.writeFileSync(file, text.replace(from, to));
  };
  mergeInject(inject);
  if (!others) return copy;
  // 사본에서만 승인 레벨·Jira 가드도 판정 중 예외를 던지게 한다.
  inject("scripts/lib/approval-level-guard.mjs", "export function evaluateApprovalLevelGuard(event) {", `export function evaluateApprovalLevelGuard(event) {\n  ${INJECT}`);
  inject("scripts/lib/jira-tracking-guard.mjs", "    decision = evaluate(event, options);", `    ${INJECT}`);
  return copy;
}

// 복사본 A: 병합 가드 바깥(함수 진입 직후)에서 예외.
const outerCopy = makeCopy("outer", (inject) => {
  inject("scripts/lib/merge-boundary-guard.mjs", "export function evaluateMergeBoundaryGuard(hookInput, env = process.env, deps = {}) {", `export function evaluateMergeBoundaryGuard(hookInput, env = process.env, deps = {}) {\n  ${INJECT}`);
});
// 복사본 B: 병합 가드 안쪽 판정 try 안에서 예외. 시간 예산 소진과 같은 메시지로도 한 번 낸다(같은 catch 로 온다).
const innerCopy = makeCopy("inner", (inject) => {
  inject("scripts/lib/merge-boundary-guard.mjs", "    const stats = { raw: command, unquotedGh: 0, analyzedGh: 0 };", '    throw new Error("훅 시간 예산이 다 되어 GitHub 읽기를 중단합니다");\n    const stats = { raw: command, unquotedGh: 0, analyzedGh: 0 };');
});

// 복사본 C: push 가드의 명령 분석에서만 내부 예외.
const pushCopy = makeCopy("push", (inject) => {
  inject("scripts/lib/push-guard.mjs", "    commands = collectCommands(command);", `    ${INJECT}`);
}, { others: false });

function runHook(copy, event) {
  const state = path.join(copy, "state");
  const r = spawnSync(process.execPath, [path.join(copy, "scripts", "oh-my-ai.mjs"), "hook", "claude", "PreToolUse"], {
    cwd: copy,
    input: JSON.stringify(event),
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, XDG_STATE_HOME: state, HOME: state },
  });
  assert.equal(r.status, 0, `hook exit ${r.status}: ${String(r.stderr).slice(0, 300)}`);
  const lines = String(r.stdout).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  return lines.find((o) => o?.hookSpecificOutput?.permissionDecision === "deny")?.hookSpecificOutput ?? null;
}

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`not ok - ${name}\n${String(error?.message ?? error).slice(0, 800)}`);
  }
}

check("병합 가드 바깥 예외: 병합 호출은 거부된다", () => {
  const d = runHook(outerCopy, { tool_name: "Bash", tool_input: { command: "gh api -X PUT repos/o/r/pulls/1/merge" } });
  assert.ok(d, "deny 없음");
  assert.match(d.permissionDecisionReason, /병합 가드 판정 중 내부 오류/u);
  assert.match(d.permissionDecisionReason, /이전 커밋으로 되돌린/u);
});

check("병합 가드 바깥 예외: 평범한 단순 조회는 막히지 않는다", () => {
  assert.equal(runHook(outerCopy, { tool_name: "Bash", tool_input: { command: "ls -la" } }), null);
});

check("병합 가드 바깥 예외: 읽기 도구 호출은 막히지 않는다", () => {
  assert.equal(runHook(outerCopy, { tool_name: "Read", tool_input: { file_path: "docs/a.md" } }), null);
});

check("병합 가드 바깥 예외: 변수가 든 Bash 는 글자만으로 확정할 수 없으므로 거부된다", () => {
  const d = runHook(outerCopy, { tool_name: "Bash", tool_input: { command: "echo ${RPL364_UNSET_FOR_TEST}" } });
  assert.ok(d, "deny 없음");
  assert.equal(d.permissionDecision, "deny");
});

check("안쪽 판정 예외: 글자로 확정되지 않는 Bash 는 거부된다(수정 전에는 통과)", () => {
  const d = runHook(innerCopy, { tool_name: "Bash", tool_input: { command: "echo ${RPL364_UNSET_FOR_TEST}" } });
  assert.ok(d, "deny 없음");
  assert.match(d.permissionDecisionReason, /검수 기록 판정 중 오류/u);
});

check("안쪽 판정 예외: 거부 문구에 복구 안내가 있다", () => {
  const d = runHook(innerCopy, { tool_name: "Bash", tool_input: { command: "gh pr merge 1" } });
  assert.match(d?.permissionDecisionReason ?? "", /이전 커밋으로 되돌린/u);
});

check("push 가드 내부 예외: 글자로 확정되지 않는 git 명령은 복구 안내와 함께 거부되고, 평범한 조회는 통과한다", () => {
  const d = runHook(pushCopy, { tool_name: "Bash", tool_input: { command: 'git commit -m "x"' } });
  assert.ok(d, "deny 없음");
  assert.match(d.permissionDecisionReason, /push 가드 내부 오류/u);
  assert.match(d.permissionDecisionReason, /이전 커밋으로 되돌린/u);
  assert.equal(runHook(pushCopy, { tool_name: "Bash", tool_input: { command: "git status" } }), null);
});

check("오류 분류: 분석기가 직접 던지는 오류는 모두 해석 실패로 등록되어 있다", () => {
  const thrown = [];
  for (const rel of ["jira-tracking-guard.mjs", "push-guard.mjs"]) {
    const text = fs.readFileSync(path.join(ROOT, "scripts", "lib", rel), "utf8");
    for (const m of text.matchAll(/throw ([^;]+);/gu)) thrown.push(m[1]);
  }
  // 다시 던지기와 시간 초과(별도 코드)는 해석 실패가 아니다.
  const parse = thrown.filter((t) => t !== "error" && t !== "judgeTimeout()");
  assert.equal(parse.length, 4, `분석기의 throw 가 바뀌었다. 해석 실패인지 내부 예외인지 정해 등록한다:\n${parse.join("\n")}`);
  for (const t of parse) {
    const message = /new Error\(["`]([^"`]+)["`]\)/u.exec(t)?.[1].replace(/\$\{[^}]+\}/gu, "8");
    const error = Object.assign(new Error(message), t.includes("COMMAND_PARSE_FAILED") ? { code: COMMAND_PARSE_FAILED } : {});
    assert.equal(isCommandParseFailure(error), true, t);
  }
});

check("오류 분류: 내부 예외와 시간 초과는 해석 실패가 아니다", () => {
  for (const e of [new Error("RPL-364 exception test"), new TypeError("unterminated command substitution"), new RangeError("x"), null, undefined, "x",
    Object.assign(new Error("judgement time limit"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" }),
    Object.assign(new Error("unterminated command substitution"), { code: "ERR_OTHER" }), new Error("x unterminated command substitution")]) {
    assert.equal(isCommandParseFailure(e), false, String(e));
  }
});

check("안쪽 판정 예외: 시간 예산 소진 메시지도 같은 기준으로 거부된다", () => {
  const d = runHook(innerCopy, { tool_name: "Bash", tool_input: { command: "gh api -X PUT repos/o/r/pulls/1/merge" } });
  assert.ok(d, "deny 없음");
  assert.match(d.permissionDecisionReason, /검수 기록 판정 중 오류/u);
});

check("안쪽 판정 예외: 평범한 조회는 막히지 않는다", () => {
  assert.equal(runHook(innerCopy, { tool_name: "Bash", tool_input: { command: "ls -la" } }), null);
});

check("승인 레벨 가드 예외: 승인 레벨 키를 바꾸는 호출은 거부된다", () => {
  const d = runHook(outerCopy, { tool_name: "Bash", tool_input: { command: `export ${APPROVAL_KEY}=careful` } });
  assert.ok(d, "deny 없음");
  assert.match(d.permissionDecisionReason, /승인 레벨 가드 판정 중 내부 오류/u);
});

check("Jira 가드 예외: push 가 떨어져 있어도 Bash 명령은 거부된다", () => {
  const d = runHook(outerCopy, { tool_name: "Bash", tool_input: { command: "git -C /x status push" } });
  assert.ok(d, "deny 없음");
  assert.match(d.permissionDecisionReason, /Jira 가드 판정 중 내부 오류/u);
});

check("Jira 가드 예외: 대상이 아닌 Task 호출은 거부되지 않는다", () => {
  assert.equal(runHook(outerCopy, { tool_name: "Task", tool_input: { prompt: "x" } }), null);
});

check("Jira 가드 예외: 무관한 읽기 호출은 거부되지 않는다", () => {
  assert.equal(runHook(outerCopy, { tool_name: "Read", tool_input: { file_path: "docs/a.md" } }), null);
});

check("관련성 판정 단위: 글자로 확정되지 않는 Bash 는 관련 있다고 본다", () => {
  assert.equal(guardRelevant({ tool_name: "Bash", tool_input: { command: 'ls "x"' } }, "jira"), true);
  assert.equal(guardRelevant({ tool_name: "Bash", tool_input: { command: 5 } }, "merge"), true);
  assert.equal(guardRelevant({ tool_name: "Bash", tool_input: { command: "git status" } }, "merge"), false);
  assert.equal(guardRelevant({ tool_name: "Bash", tool_input: { command: "ls -la" } }, "approval"), false);
  assert.equal(guardFailureDecision({ tool_name: "Bash", tool_input: { command: "ls -la" } }, "병합 가드", "merge"), null);
});

fs.rmSync(tmpRoot, { recursive: true, force: true });
if (failures > 0) {
  console.log(`\n${failures} 개 실패`);
  process.exit(1);
}
console.log("\nall ok");
