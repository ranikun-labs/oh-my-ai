#!/usr/bin/env node
// RPL-261 fixture: 위임 프롬프트 advisory 훅이 경고만 하고, 무관한 파일·깨진 입력은 조용히 통과하는지 검증한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePromptPreflightHook } from "./prompt-preflight-hook.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const root = mkdtempSync(path.join(tmpdir(), "rpl261-prompt-preflight-"));
const cwd = path.join(root, "work");
mkdirSync(cwd);

const COMPLETE = [
  "Preflight: senior 1회 완료",
  "역할: 구현은 에이전트 병렬, 세션은 계획·종합.",
  "병렬 분할: 독립 파일 3개를 나눠 처리한다.",
  "테스트는 1회만 실행한다.",
  "시간 제한: 15분 안에 끝내고 15분에 중단한다.",
].join("\n");
const MISSING_ALL = "아래 파일을 고쳐라. 결과만 알려 달라.";

const writeFile = (name, text) => {
  writeFileSync(path.join(cwd, name), text);
  return name;
};
const writeInput = name => JSON.stringify({ tool_name: "Write", tool_input: { file_path: path.join(cwd, name) }, cwd });
const contextOf = result => result?.hookSpecificOutput?.additionalContext ?? "";

try {
  // 1) 표시 없는 프롬프트 → 경고 (빠진 항목 3개와 파일 이름이 들어간다)
  const bare = writeFile("codex-review-bare.md", MISSING_ALL);
  const warned = evaluatePromptPreflightHook(writeInput(bare));
  assert.ok(warned, "prompt without markers must warn");
  assert.equal(warned.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(contextOf(warned), /Preflight: senior 표시/u);
  assert.match(contextOf(warned), /병렬 분할 지시/u);
  assert.match(contextOf(warned), /시간 제한/u);
  assert.match(contextOf(warned), /codex-review-bare\.md/u);
  assert.doesNotMatch(contextOf(warned), /아래 파일을 고쳐라/u, "warning must not copy prompt content");
  console.log("PASS 표시 없는 프롬프트는 경고한다");

  // 2) 모두 있는 프롬프트 → 경고 없음
  const complete = writeFile("prompt-release-complete.md", COMPLETE);
  assert.equal(evaluatePromptPreflightHook(writeInput(complete)), null, "complete prompt must not warn");
  console.log("PASS 세 항목이 모두 있으면 경고하지 않는다");

  // 3) 일부만 빠진 프롬프트 → 빠진 항목만 경고
  const partial = writeFile("codex-partial.md", "Preflight: senior 1회 완료\n병렬 분할 완료");
  const partialWarn = contextOf(evaluatePromptPreflightHook(writeInput(partial)));
  assert.match(partialWarn, /시간 제한/u);
  assert.doesNotMatch(partialWarn, /Preflight: senior 표시|병렬 분할 지시/u);
  console.log("PASS 일부만 빠지면 빠진 항목만 경고한다");

  // RPL-262 (a) 4번째 필수 줄: 역할 줄(구현은 에이전트 병렬, 세션은 계획·종합) 누락 경고, 있으면 통과
  const withoutRole = writeFile("codex-no-role.md", COMPLETE.replace(/^역할:.*\n/mu, ""));
  assert.match(contextOf(evaluatePromptPreflightHook(writeInput(withoutRole))), /역할 줄/u, "missing role line must warn");
  assert.equal(evaluatePromptPreflightHook(writeInput(writeFile("codex-role-ok.md", COMPLETE))), null);
  console.log("PASS RPL-262 역할 줄 누락은 경고하고, 있으면 통과한다");

  // RPL-262 (b) 테스트 1회 누락 경고
  const withoutOnce = writeFile("codex-no-once.md", COMPLETE.replace(/^테스트는 1회만.*\n/mu, ""));
  assert.match(contextOf(evaluatePromptPreflightHook(writeInput(withoutOnce))), /테스트 1회/u, "missing 테스트 1회 must warn");
  console.log("PASS RPL-262 테스트 1회 누락은 경고한다");

  // RPL-262 (c) 시간 판정: "1시간"은 시간 제한으로 인정, 단독 "중단하지 말고"는 시간 제한이 아니다
  const hourLimit = writeFile("codex-hour.md", COMPLETE.replace(/^시간 제한:.*$/mu, "시간 제한: 1시간 안에 끝낸다."));
  assert.equal(evaluatePromptPreflightHook(writeInput(hourLimit)), null, "1시간 must count as a time limit");
  const stopNotLimit = writeFile("codex-stop-not-limit.md", COMPLETE.replace(/^시간 제한:.*$/mu, "중단하지 말고 계속 진행한다."));
  assert.match(contextOf(evaluatePromptPreflightHook(writeInput(stopNotLimit))), /시간 제한/u, "bare 중단 must not count as a time limit");
  console.log("PASS RPL-262 1시간은 인정하고, '중단하지 말고'는 시간 제한으로 세지 않는다");

  // RPL-262 (d) 단일 작업이면 병렬 분할을 강제하지 않는다
  const singleTask = writeFile("codex-single.md", COMPLETE.replace(/^병렬 분할:.*$/mu, "단일 작업이므로 병렬 분할 없음."));
  assert.equal(evaluatePromptPreflightHook(writeInput(singleTask)), null, "단일 작업 must satisfy the parallel line");
  console.log("PASS RPL-262 단일 작업은 병렬 분할 없이 통과한다");

  // RPL-262 (e) MultiEdit도 같은 규칙으로 검사한다
  writeFileSync(path.join(cwd, "codex-multi-bare.md"), MISSING_ALL);
  const multiBare = JSON.stringify({ tool_name: "MultiEdit", tool_input: { file_path: path.join(cwd, "codex-multi-bare.md"), edits: [] }, cwd });
  assert.match(contextOf(evaluatePromptPreflightHook(multiBare)), /codex-multi-bare\.md/u);
  writeFileSync(path.join(cwd, "codex-multi-ok.md"), COMPLETE);
  const multiOk = JSON.stringify({ tool_name: "MultiEdit", tool_input: { file_path: path.join(cwd, "codex-multi-ok.md"), edits: [] }, cwd });
  assert.equal(evaluatePromptPreflightHook(multiOk), null);
  console.log("PASS RPL-262 MultiEdit 경로도 같은 규칙으로 검사한다");

  // 4) 무관한 파일(.mjs, README.md, 이름이 맞지 않는 .md) → 아무것도 하지 않는다
  for (const name of ["helper.mjs", "README.md", "notes.md"]) {
    const other = writeFile(name, MISSING_ALL);
    assert.equal(evaluatePromptPreflightHook(writeInput(other)), null, `${name} must be ignored`);
  }
  // Edit도 같은 규칙으로 동작한다. 무관한 Write 도구·Bash 입력은 무시한다.
  const editRelated = writeFile("README.md", MISSING_ALL);
  assert.equal(evaluatePromptPreflightHook(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: path.join(cwd, editRelated) }, cwd })), null);
  assert.equal(evaluatePromptPreflightHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo codex-x.md" }, cwd })), null);
  console.log("PASS 무관한 파일과 도구는 아무것도 하지 않는다");

  // 5) 깨진 입력 → 예외 없이 조용히 통과
  const broken = [
    "",
    "not json{",
    "null",
    JSON.stringify({ tool_name: "Write" }),
    JSON.stringify({ tool_name: "Write", tool_input: { file_path: 42 }, cwd }),
    JSON.stringify({ tool_name: "Write", tool_input: { file_path: path.join(cwd, "codex-missing.md") }, cwd }),
    JSON.stringify({ tool_name: "apply_patch", tool_input: { command: 123 }, cwd }),
  ];
  for (const raw of broken) {
    assert.equal(evaluatePromptPreflightHook(raw), null, `broken input must pass silently: ${raw.slice(0, 40)}`);
  }
  console.log("PASS 깨진 입력은 조용히 통과한다");

  // 6) Codex apply_patch: 패치 본문의 Add/Update File 경로를 본다
  const patchMissing = JSON.stringify({
    tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Add File: codex-new.md\n+아래 파일을 고쳐라\n*** End Patch\n" },
    cwd,
  });
  // 실제 파일이 있어야 본문을 읽는다. 패치가 적용된 뒤 PostToolUse 시점을 흉내 낸다.
  writeFileSync(path.join(cwd, "codex-new.md"), MISSING_ALL);
  assert.match(contextOf(evaluatePromptPreflightHook(patchMissing)), /codex-new\.md/u);
  const patchComplete = JSON.stringify({
    tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: prompt-codex-done.md\n*** End Patch\n" },
    cwd,
  });
  writeFileSync(path.join(cwd, "prompt-codex-done.md"), COMPLETE);
  assert.equal(evaluatePromptPreflightHook(patchComplete), null);
  console.log("PASS Codex apply_patch 경로를 읽어 같은 규칙으로 검사한다");

  // 7) 실제 디스패처 경로: oh-my-ai hook claude PostToolUse가 additionalContext를 낸다.
  //    HOME을 임시 디렉터리로 돌려 사용자 상태 파일을 건드리지 않는다.
  const home = path.join(root, "home");
  mkdirSync(home);
  const dispatchEnv = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, ".state") };
  const dispatchHook = (runtime, payload) => spawnSync(process.execPath, [path.join(repoRoot, "scripts", "oh-my-ai.mjs"), "hook", runtime, "PostToolUse"], {
    input: payload,
    cwd,
    env: dispatchEnv,
    encoding: "utf8",
    timeout: 15000,
  });
  // 실제 런타임 payload 모양(hook_event_name·session_id 포함)으로 디스패처를 돌린다.
  const claudePayload = JSON.stringify({
    hook_event_name: "PostToolUse", session_id: "rpl261-claude", cwd,
    tool_name: "Write", tool_input: { file_path: path.join(cwd, bare) },
  });
  const claude = dispatchHook("claude", claudePayload);
  assert.equal(claude.status, 0, `claude dispatcher must exit 0: ${claude.stderr}`);
  const claudeOut = JSON.parse(claude.stdout.trim().split("\n").at(-1));
  assert.match(claudeOut.hookSpecificOutput.additionalContext, /Prompt Preflight 경고/u);

  const codex = dispatchHook("codex", JSON.stringify({
    hook_event_name: "PostToolUse", session_id: "rpl261-codex", cwd,
    tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Update File: codex-partial.md\n*** End Patch\n" },
    tool_response: { output: "ok" }, tool_use_id: "rpl261-codex-patch",
  }));
  assert.equal(codex.status, 0, `codex dispatcher must exit 0: ${codex.stderr}`);
  const codexOut = JSON.parse(codex.stdout.trim().split("\n").at(-1));
  assert.match(codexOut.hookSpecificOutput.additionalContext, /codex-partial\.md/u);

  const quiet = dispatchHook("claude", "{broken");
  assert.equal(quiet.status, 0, "broken input must not fail the dispatcher");
  console.log("PASS 디스패처 end-to-end: Claude·Codex 경고 출력, 깨진 입력은 종료 코드 0");

  console.log("prompt-preflight-hook fixtures: 12/12 PASS");
} finally {
  rmSync(root, { recursive: true, force: true });
}
