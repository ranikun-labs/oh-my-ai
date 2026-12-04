#!/usr/bin/env node
// RPL-262 fixtures: Agent 상위 모델 승격 경고와 메모리 정책 기록 경고가 경고만 하고(차단 없음),
// 정책이 없거나 초안이면 조용히 통과하며, 실제 디스패처 경로와 settings 연결까지 살아 있는지 검증한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateModelEscalationHook, isMemoryPath, isDefaultModel } from "./lib/model-escalation-advisory.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const root = mkdtempSync(path.join(tmpdir(), "rpl262-escalation-"));
const home = path.join(root, "home");
const xdg = path.join(root, "xdg");
const cwd = path.join(root, "work");
mkdirSync(home);
mkdirSync(path.join(xdg, "oh-my-ai"), { recursive: true });
mkdirSync(cwd);
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: path.join(home, ".state") };

// 공개 레포 규칙: 실제 모델 ID 대신 example-* 이름만 쓴다.
const tuple = (model, effort, mode) => ({ provider: "example", model, effort, mode });
const ACTIVE = {
  schema_version: 1,
  policy_version: "v1",
  previous_version: null,
  status: "ACTIVE",
  approved_by: "owner-fixture",
  approved_at: "2026-11-25T00:00:00Z",
  models: [
    { provider: "example", family: "example-family", version: "1", id: "example-small", enabled: true,
      efforts: { low: true, medium: true, high: true, xhigh: false, max: false }, modes: { standard: true, fast: false } },
    { provider: "example", family: "example-family", version: "2", id: "example-large", enabled: true,
      efforts: { low: true, medium: true, high: true, xhigh: true, max: true }, modes: { standard: true, fast: true } },
  ],
  roles: {
    writer: {
      allowed: [tuple("example-small", "high", "standard"), tuple("example-large", "high", "fast")],
      default: [{ runtime: "*", risk: "*", ...tuple("example-small", "high", "standard") }],
    },
  },
  cost_limits: {},
  substitutions: [],
  evaluation_ref: null,
};
const policyFile = path.join(xdg, "oh-my-ai", "model-policy.json");
const writePolicy = (policy) => writeFileSync(policyFile, JSON.stringify(policy));
const agent = (model, extra = {}) => JSON.stringify({
  tool_name: "Agent", tool_input: { prompt: "구현만 한다", ...(model === undefined ? {} : { model }), ...extra }, cwd,
});
const contextOf = (result) => result.output?.hookSpecificOutput?.additionalContext ?? "";

try {
  // 1) 정책 파일이 없으면 판정하지 않고 조용히 통과한다(fail-open)
  assert.deepEqual(evaluateModelEscalationHook(agent("example-large"), env), { handled: true, output: null });
  console.log("PASS 정책 파일이 없으면 Agent 모델을 판정하지 않고 통과한다");

  // 2) 초안(DRAFT) 정책은 실행 권한이 없으므로 판정하지 않는다
  writePolicy({ ...ACTIVE, status: "DRAFT", approved_by: undefined, approved_at: undefined });
  assert.equal(evaluateModelEscalationHook(agent("example-large"), env).output, null, "draft policy must stay silent");
  console.log("PASS 초안 정책은 판정하지 않고 통과한다");

  writePolicy(ACTIVE);

  // 3) 기본 모델 요청은 무경고
  assert.equal(evaluateModelEscalationHook(agent("example-small"), env).output, null, "default model must be silent");
  // 4) 모델 미지정(상속)은 무경고
  assert.equal(evaluateModelEscalationHook(agent(undefined), env).output, null, "unspecified model must be silent");
  console.log("PASS 기본 모델과 모델 미지정은 무경고다");

  // 5) 기본 밖 상위 모델 요청은 승격 사유를 요구하는 경고를 낸다(차단하지 않는다: handled는 true지만 decision 필드가 없다)
  const escalated = evaluateModelEscalationHook(agent("example-large"), env);
  assert.equal(escalated.handled, true);
  assert.match(contextOf(escalated), /상위 모델 경고/u);
  assert.match(contextOf(escalated), /승격 사유/u);
  assert.doesNotMatch(JSON.stringify(escalated.output), /permissionDecision/u, "advisory must never deny");
  console.log("PASS 기본 밖 상위 모델은 승격 사유 요구 경고를 내고 차단하지 않는다");

  // 6) 정책 ID를 복사하지 않는다: 경고에는 요청 값만 들어가고 정책 파일의 다른 내용은 없다
  assert.doesNotMatch(contextOf(escalated), /owner-fixture|evaluation|cost_limits/u);

  // 7) 짧은 별칭은 기본 ID 안에 있으면 기본으로 본다. 다른 계열은 경고한다.
  assert.equal(isDefaultModel("example-sm", new Set(["example-small"])), true, "partial alias inside default id is default");
  assert.equal(isDefaultModel("ex", new Set(["example-small"])), false, "too-short value is never a default alias");
  assert.equal(isDefaultModel("opus", new Set(["example-small"])), false, "other family is escalation");
  console.log("PASS 별칭 판정: 기본 ID 안의 긴 별칭은 기본, 짧은 값과 다른 계열은 경고");

  // 8) 잘못된 정책 파일은 판정하지 않고 통과한다
  writeFileSync(policyFile, "{not json");
  assert.equal(evaluateModelEscalationHook(agent("example-large"), env).output, null, "broken policy must pass silently");
  writePolicy(ACTIVE);
  console.log("PASS 깨진 정책 파일은 조용히 통과한다");

  // 9) 메모리 경로: 정책 문구가 있으면 하네스로 옮기라고 경고, 문구가 없으면 무경고
  const memoryDir = path.join(home, ".claude", "projects", "-work", "memory");
  mkdirSync(memoryDir, { recursive: true });
  const memoryFile = path.join(memoryDir, "model-default.md");
  const writeMemory = (content) => JSON.stringify({ tool_name: "Write", tool_input: { file_path: memoryFile, content }, cwd });
  const warnedMemory = evaluateModelEscalationHook(writeMemory("앞으로 기본값은 상위 모델로 쓴다."), env);
  assert.match(contextOf(warnedMemory), /메모리 정책 경고/u);
  assert.match(contextOf(warnedMemory), /하네스\(Jira·PR\)/u);
  assert.doesNotMatch(contextOf(warnedMemory), /상위 모델로 쓴다/u, "memory warning must not copy the content");
  assert.equal(evaluateModelEscalationHook(writeMemory("이번만 상위 모델로 해 본다."), env).output, null, "one-off wording is not a default phrase");
  console.log("PASS 메모리 경로의 기본값·앞으로 문구는 하네스로 옮기라고 경고한다");

  // 10) Edit·MultiEdit의 new_string도 같은 규칙으로 본다
  const editMemory = JSON.stringify({ tool_name: "Edit", tool_input: { file_path: memoryFile, old_string: "a", new_string: "항상 큰 모델" }, cwd });
  assert.match(contextOf(evaluateModelEscalationHook(editMemory, env)), /메모리 정책 경고/u);
  const multiMemory = JSON.stringify({
    tool_name: "MultiEdit",
    tool_input: { file_path: memoryFile, edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "default: large" }] },
    cwd,
  });
  assert.match(contextOf(evaluateModelEscalationHook(multiMemory, env)), /메모리 정책 경고/u);
  console.log("PASS Edit·MultiEdit의 문구도 같은 규칙으로 검사한다");

  // 11) 메모리 밖 경로(일반 문서)에 같은 문구를 써도 무경고
  const docFile = path.join(cwd, "notes.md");
  assert.equal(evaluateModelEscalationHook(JSON.stringify({ tool_name: "Write", tool_input: { file_path: docFile, content: "항상 기본값" }, cwd }), env).output, null);
  assert.equal(isMemoryPath(docFile), false);
  assert.equal(isMemoryPath(path.join(home, ".claude", "projects", "p", "memory", "x.md")), true);
  assert.equal(isMemoryPath("/anywhere/MEMORY.md"), true);
  console.log("PASS 메모리 경로가 아닌 파일은 무경고다");

  // 12) 관련 없는 도구와 깨진 입력은 handled=false로 기존 흐름에 맡긴다
  assert.deepEqual(evaluateModelEscalationHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }), env), { handled: false, output: null });
  assert.deepEqual(evaluateModelEscalationHook("{broken", env), { handled: false, output: null });
  console.log("PASS 관련 없는 도구와 깨진 입력은 기존 PreToolUse 흐름으로 넘긴다");

  // 13) 실제 디스패처 경로: oh-my-ai hook claude PreToolUse가 additionalContext를 낸다
  const dispatch = (payload) => spawnSync(process.execPath, [path.join(repoRoot, "scripts", "oh-my-ai.mjs"), "hook", "claude", "PreToolUse"], {
    input: payload, cwd, env, encoding: "utf8", timeout: 15000,
  });
  const viaAgent = dispatch(agent("example-large"));
  assert.equal(viaAgent.status, 0, viaAgent.stderr);
  const parsed = JSON.parse(viaAgent.stdout.trim().split("\n").at(-1));
  assert.equal(parsed.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.match(parsed.hookSpecificOutput.additionalContext, /상위 모델 경고/u);
  assert.equal(dispatch(agent("example-small")).stdout, "", "default model through the dispatcher must print nothing");
  assert.equal(dispatch("{broken").status, 0, "broken input must not fail the dispatcher");
  console.log("PASS 디스패처 end-to-end: Agent 상위 모델은 경고, 기본 모델과 깨진 입력은 무출력·종료 0");

  // 14) 연결 확인: claude/settings.json에 Agent·Write·Edit·MultiEdit가 PreToolUse 훅으로 등록돼 있다
  const settings = JSON.parse(readFileSync(path.join(repoRoot, "claude", "settings.json"), "utf8"));
  const group = settings.hooks.PreToolUse.find((entry) => /Agent/u.test(entry.matcher ?? ""));
  assert.ok(group, "PreToolUse group for Agent must exist");
  for (const name of ["Agent", "Write", "Edit", "MultiEdit"]) assert.match(group.matcher, new RegExp(name, "u"));
  assert.match(group.hooks[0].command, /hook claude PreToolUse/u);
  console.log("PASS settings 연결: Agent·Write·Edit·MultiEdit가 PreToolUse 훅으로 등록돼 있다");

  console.log("model-escalation-advisory fixtures: 14/14 PASS");
} finally {
  rmSync(root, { recursive: true, force: true });
}
