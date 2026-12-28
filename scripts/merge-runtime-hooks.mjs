#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

function usage() {
  console.error("usage: merge-runtime-hooks.mjs --mode <check|plan|merge|enabled> --runtime <claude|codex> --target <path> [--source <path>] [--config <path>]");
  process.exit(2);
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1] ?? null;
}

const mode = argument("--mode");
const runtime = argument("--runtime");
const sourcePath = argument("--source");
const targetPath = argument("--target");
const configPath = argument("--config");
if (!mode || !runtime || !targetPath || !["claude", "codex"].includes(runtime) || !["check", "plan", "merge", "enabled"].includes(mode)) usage();
if (["check", "plan", "merge"].includes(mode) && !sourcePath) usage();

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normaliseMatcher(matcher) {
  if (matcher === undefined) return "no_matcher";
  if (typeof matcher !== "string") return null;
  const value = matcher.trim();
  if (value === "Skill" || value === "^Skill$") return "Skill";
  return `literal:${value}`;
}

function normaliseCommand(command) {
  if (typeof command !== "string") return null;
  return command
    .trim()
    // Double-quoted and unquoted HOME paths expand to the same executable. A
    // single-quoted $HOME does not, so it is deliberately not normalised.
    .replace(/"\$(?:HOME|\{HOME\})\/\.local\/bin\/oh-my-ai"|\$(?:HOME|\{HOME\})\/\.local\/bin\/oh-my-ai/g, "<oh-my-ai>")
    .replace(/"\$(?:HOME|\{HOME\})\/\.local\/bin\/harness-event"|\$(?:HOME|\{HOME\})\/\.local\/bin\/harness-event/g, "<harness-event>")
    .replace(/\s+/g, " ");
}

function isWrapperOperation(command, expectedRuntime, event) {
  const value = normaliseCommand(command);
  return value === `if [ -x <oh-my-ai> ]; then <oh-my-ai> hook ${expectedRuntime} ${event}; else cat >/dev/null 2>&1 || :; fi`;
}

// RPL-629: Bash 가드 훅은 실행 파일이 없을 때 병합으로 볼 수 있는 호출을 막는다. 원본 명령(claude/settings.json)의 정규화된 전체 형태다.
// 이 명령을 다시 바꿀 때는 지금 형태를 지우지 말고 새 형태를 더한다. 지우면 이미 설치된 환경이 사용자 수정본(충돌)으로 판정된다.
const BLOCKING_GUARD_COMMANDS = [
  String.raw`if [ -x <oh-my-ai> ]; then <oh-my-ai> hook claude PreToolUse; else I=$(LC_ALL=C sed -E 's/"(cwd|transcript_path)" *: *"[^"]*"//g' 2>/dev/null) || I=; case "$I" in ''|*[Mm][Ee][Rr][Gg][Ee]*) echo "병합 가드 실행 파일(<oh-my-ai>)이 없어 병합으로 볼 수 있는 호출을 막았습니다. oh-my-ai 저장소에서 make install-shared 로 다시 설치한 뒤 실행하세요." >&2; exit 2;; esac; fi`,
];

function isBlockingGuardOperation(command) {
  return BLOCKING_GUARD_COMMANDS.includes(normaliseCommand(command));
}

function isLegacyRoutingOperation(command, expectedRuntime) {
  const value = normaliseCommand(command);
  const format = expectedRuntime === "claude" ? "claude-json" : "text";
  const settingsPath = expectedRuntime === "claude" ? "~/.claude/settings.json" : "~/.codex/hooks.json";
  const repositoryAssignment = `REPO="$(dirname "$(dirname "$(readlink -f ${settingsPath})")")"`;
  const commandPrefix = `${repositoryAssignment}; node "$REPO/scripts/prompt-routing-hook.mjs"`;

  // These are the complete command forms emitted by the pre-wrapper installer.
  // Do not widen this to a prefix match: a command before, after, or inside the
  // legacy operation is user-owned customization and must remain untouched.
  return [
    `${commandPrefix} --format=${format} || true`,
    `${commandPrefix} --format ${format} || true`,
    `${commandPrefix} --format=${format}`,
    `${commandPrefix} --format ${format}`,
  ].includes(value);
}

function looksLikeCustomisedLegacyRoutingOperation(command) {
  const value = normaliseCommand(command) ?? "";
  // An incidental text mention is not evidence of ownership. Require the
  // legacy executable shape before treating a non-canonical command as an
  // ambiguous customization that must be preserved as a conflict.
  return value.includes("node \"$REPO/scripts/prompt-routing-hook.mjs\"")
    && value.includes("REPO=");
}

function isSkillUsageOperation(command) {
  const value = normaliseCommand(command);
  return value === "S=$(jq -r '.tool_input.skill // empty' 2>/dev/null); [ -n \"$S\" ] && <harness-event> emit skill-start --skill \"$S\" --runtime claude; true";
}

function looksLikeCustomisedManagedOperation(operation, command) {
  const value = normaliseCommand(command) ?? "";
  if (operation.id.endsWith("session-start-routing")) {
    return value.includes("<oh-my-ai> hook claude SessionStart");
  }
  if (operation.id.endsWith("user-prompt-routing")) {
    return value.includes(`<oh-my-ai> hook ${operation.runtime} UserPromptSubmit`)
      || looksLikeCustomisedLegacyRoutingOperation(command);
  }
  if (operation.id.endsWith("skill-usage")) {
    return value.includes("<harness-event> emit skill-start");
  }
  if (operation.id.endsWith("context-checkpoint-session-start")) {
    return value.includes(`<oh-my-ai> hook ${operation.runtime} SessionStart`);
  }
  if (operation.id.endsWith("decision-queue-activity")) {
    return value.includes(`<oh-my-ai> hook ${operation.runtime} PostToolUse`);
  }
  if (operation.id.endsWith("context-checkpoint-activity")) {
    return value.includes(`<oh-my-ai> hook ${operation.runtime} PostToolUse`);
  }
  if (operation.id.endsWith("context-checkpoint-session-end")) {
    return value.includes(`<oh-my-ai> hook ${operation.runtime} SessionEnd`);
  }
  if (operation.id.endsWith("agent-model-guard")) {
    return value.includes(`<oh-my-ai> hook ${operation.runtime} PreToolUse`);
  }
  if (operation.id.endsWith("korean-report-guard")) {
    return value.includes("<oh-my-ai> hook claude Stop");
  }
  if (operation.id.endsWith("jira-tracking-guard")) {
    return value.includes(`<oh-my-ai> hook ${operation.runtime} PreToolUse`);
  }
  return false;
}

// RPL-142: 두 역할 Agent 가드 명령(claude/settings.json과 같은 문자열). 실행 파일이 없을 때는 Bash 가드처럼
// 입력을 보고 막는다. 판정 대상은 subagent_type 필드의 마지막 비어 있지 않은 콜론 구간이다(이름 정규화는 판정 모듈과 같다).
// 이 명령을 바꿀 때는 지금 형태를 지우지 말고 새 형태를 더한다(설치본이 충돌로 판정되지 않게).
const AGENT_GUARD_COMMAND = String.raw`if [ -x "$HOME/.local/bin/oh-my-ai" ]; then "$HOME/.local/bin/oh-my-ai" hook claude PreToolUse; else I=$(cat 2>/dev/null) || I=; S=$(printf '%s' "$I" | LC_ALL=C tr -d '\n' | LC_ALL=C sed -nE 's/.*"subagent_type" *: *"([^"]*)".*/\1/p' | head -n 1); K=$(printf '%s' "$S" | LC_ALL=C tr ':' '\n' | LC_ALL=C tr -cd 'a-zA-Z0-9\n' | LC_ALL=C tr 'A-Z' 'a-z' | LC_ALL=C grep -v '^$' | LC_ALL=C tail -n 1); case "$K" in harnesswriter|independentreviewer) echo "작성·검수 Agent 모델 가드 실행 파일(oh-my-ai)이 없어 두 역할 Agent 호출을 막았습니다. make install-shared 로 다시 설치한 뒤 실행하세요." >&2; exit 2;; esac; fi`;

function isAgentGuardOperation(command) {
  return normaliseCommand(command) === normaliseCommand(AGENT_GUARD_COMMAND);
}

const operationSpecs = [
  {
    id: "claude.session-start-routing",
    runtime: "claude",
    event: "SessionStart",
    matcher: "no_matcher",
    matches: (hook) => hook?.type === "command" && isWrapperOperation(hook.command, "claude", "SessionStart"),
  },
  {
    id: "claude.user-prompt-routing",
    runtime: "claude",
    event: "UserPromptSubmit",
    matcher: "no_matcher",
    matches: (hook) => hook?.type === "command" && (
      isWrapperOperation(hook.command, "claude", "UserPromptSubmit")
      || isLegacyRoutingOperation(hook.command, "claude")
    ),
  },
  {
    id: "codex.user-prompt-routing",
    runtime: "codex",
    event: "UserPromptSubmit",
    matcher: "no_matcher",
    matches: (hook) => hook?.type === "command" && (
      isWrapperOperation(hook.command, "codex", "UserPromptSubmit")
      || isLegacyRoutingOperation(hook.command, "codex")
    ),
  },
  {
    id: "codex.context-checkpoint-session-start",
    runtime: "codex",
    event: "SessionStart",
    matcher: "literal:startup|resume|clear",
    matches: (hook) => hook?.type === "command" && isWrapperOperation(hook.command, "codex", "SessionStart"),
  },
  {
    id: "codex.context-checkpoint-activity",
    runtime: "codex",
    event: "PostToolUse",
    matcher: "literal:apply_patch|Bash",
    matches: (hook) => hook?.type === "command" && isWrapperOperation(hook.command, "codex", "PostToolUse"),
  },
  {
    id: "codex.context-checkpoint-session-end",
    runtime: "codex",
    event: "SessionEnd",
    matcher: "no_matcher",
    matches: (hook) => hook?.type === "command" && isWrapperOperation(hook.command, "codex", "SessionEnd"),
  },
  {
    // RPL-389: AskUserQuestion 답을 결정 로그 대기 큐에 기록한다. 같은 PostToolUse 디스패처를 별도 matcher로 호출한다.
    id: "claude.decision-queue-activity",
    runtime: "claude",
    event: "PostToolUse",
    matcher: "literal:AskUserQuestion",
    matches: (hook) => hook?.type === "command" && isWrapperOperation(hook.command, "claude", "PostToolUse"),
  },
  {
    id: "claude.skill-usage",
    runtime: "claude",
    event: "PostToolUse",
    matcher: "Skill",
    matches: (hook) => hook?.type === "command" && isSkillUsageOperation(hook.command),
  },
  {
    id: "claude.context-checkpoint-activity",
    runtime: "claude",
    event: "PostToolUse",
    matcher: "literal:Write|Edit|MultiEdit|NotebookEdit|Bash",
    matches: (hook) => hook?.type === "command" && isWrapperOperation(hook.command, "claude", "PostToolUse"),
  },
  {
    id: "claude.jira-tracking-guard",
    runtime: "claude",
    event: "PreToolUse",
    matcher: "literal:^(Bash|mcp__claude-code-remote__create_session|mcp__.*[Aa]tlassian.*__(createJiraIssue|executeWrite|addOrEditJiraIssueComment)|mcp__.+__createJiraIssue)$",
    // RPL-483: matchers of earlier installs. Their wrapper hook is replaced by the current group, so it is not run twice.
    legacyMatchers: ["literal:^(Bash|mcp__claude-code-remote__create_session|mcp__.*[Aa]tlassian.*__(createJiraIssue|executeWrite)|mcp__.+__createJiraIssue)$"],
    // 앞의 형태는 RPL-629 이전 설치본이며 원본 명령으로 교체된다.
    matches: (hook) => hook?.type === "command" && (
      isWrapperOperation(hook.command, "claude", "PreToolUse")
      || isBlockingGuardOperation(hook.command)
    ),
  },
  {
    // RPL-142: 작성·검수 Agent 모델 가드. matcher가 달라 jira-tracking-guard와 구별된다.
    // 옛 설치본(검사 없는 wrapper)도 같은 operation으로 보고 새 명령으로 바꾼다.
    id: "claude.agent-model-guard",
    runtime: "claude",
    event: "PreToolUse",
    matcher: "literal:^(Agent|Task)$",
    matches: (hook) => hook?.type === "command" && (
      isWrapperOperation(hook.command, "claude", "PreToolUse")
      || isAgentGuardOperation(hook.command)
    ),
  },
  {
    id: "claude.korean-report-guard",
    runtime: "claude",
    event: "Stop",
    matcher: "no_matcher",
    matches: (hook) => hook?.type === "command" && isWrapperOperation(hook.command, "claude", "Stop"),
  },
  {
    id: "claude.context-checkpoint-session-end",
    runtime: "claude",
    event: "SessionEnd",
    matcher: "no_matcher",
    matches: (hook) => hook?.type === "command" && isWrapperOperation(hook.command, "claude", "SessionEnd"),
  },
];

function validateManagedHooks(settings) {
  if (!isObject(settings) || !isObject(settings.hooks)) {
    throw new Error("managed source must contain a hooks object");
  }
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) throw new Error(`managed ${event} hooks must be an array`);
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks)) {
        throw new Error(`managed ${event} hook group must contain a hooks array`);
      }
      for (const hook of group.hooks) {
        if (!isObject(hook) || typeof hook.type !== "string" || typeof hook.command !== "string") {
          throw new Error(`managed ${event} hook entry must be a command object`);
        }
      }
    }
  }
}

function buildOperations(managed) {
  const operations = [];
  const seenSourceHooks = new Set();
  for (const spec of operationSpecs.filter((candidate) => candidate.runtime === runtime)) {
    const sourceMatches = [];
    for (const [event, groups] of Object.entries(managed.hooks)) {
      if (event !== spec.event) continue;
      for (const group of groups) {
        if (normaliseMatcher(group.matcher) !== spec.matcher) continue;
        for (const hook of group.hooks) {
          if (spec.matches(hook)) sourceMatches.push({ group, hook });
        }
      }
    }
    if (sourceMatches.length !== 1) throw new Error(`managed source must contain exactly one ${spec.id} operation`);
    seenSourceHooks.add(sourceMatches[0].hook);
    operations.push({ ...spec, sourceGroup: sourceMatches[0].group, sourceHook: sourceMatches[0].hook });
  }

  // Source-owned hooks without a behavioural operation (currently the Claude
  // context notice) remain exact-source operations. This is intentionally
  // narrow: it does not claim arbitrary user commands as managed.
  for (const [event, groups] of Object.entries(managed.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        if (seenSourceHooks.has(hook)) continue;
        const matcher = normaliseMatcher(group.matcher);
        if (matcher === null) throw new Error(`managed ${event} matcher is unsupported`);
        const sourceCommand = normaliseCommand(hook.command);
        operations.push({
          id: `${runtime}.${event}.${matcher}.source-${operations.length}`,
          runtime,
          event,
          matcher,
          sourceGroup: group,
          sourceHook: hook,
          matches: (candidate) => candidate?.type === hook.type && normaliseCommand(candidate.command) === sourceCommand,
        });
      }
    }
  }
  return operations;
}

function relevantGroups(target, operation) {
  const groups = target.hooks?.[operation.event];
  if (groups === undefined) return [];
  if (!Array.isArray(groups)) throw new Error(`target ${operation.event} hooks must be an array when present`);
  const matching = groups.filter((group) => isObject(group) && normaliseMatcher(group.matcher) === operation.matcher);
  if (matching.some((group) => !Array.isArray(group.hooks))) {
    throw new Error(`target ${operation.event} hook group must contain a hooks array`);
  }
  return matching;
}

function operationState(target, operation) {
  const groups = relevantGroups(target, operation);
  const matches = [];
  let ambiguous = false;
  for (const group of groups) {
    for (const hook of group.hooks) {
      if (operation.matches(hook)) matches.push({ group, hook });
      else if (hook?.type === "command" && looksLikeCustomisedManagedOperation(operation, hook.command)) ambiguous = true;
    }
  }
  return { groups, matches, ambiguous };
}

// RPL-483: the managed wrapper hook under a legacy matcher (an earlier install). Only the exact managed command counts as
// replaceable; a customised command under a legacy matcher is ambiguous and preserved as a conflict.
function legacyState(target, operation) {
  const matches = [];
  let ambiguous = false;
  const groups = target.hooks?.[operation.event];
  if (!Array.isArray(groups) || !operation.legacyMatchers?.length) return { matches, ambiguous };
  for (const group of groups) {
    if (!isObject(group) || !operation.legacyMatchers.includes(normaliseMatcher(group.matcher))) continue;
    if (!Array.isArray(group.hooks)) throw new Error(`target ${operation.event} hook group must contain a hooks array`);
    for (const hook of group.hooks) {
      if (operation.matches(hook)) matches.push({ group, hook });
      else if (hook?.type === "command" && looksLikeCustomisedManagedOperation(operation, hook.command)) ambiguous = true;
    }
  }
  return { matches, ambiguous };
}

// RPL-401: 관리 훅은 명령뿐 아니라 제한 시간·실패 시 동작도 원본과 같아야 최신이다. 명령만 비교하면 이 값의 변경이 배포되지 않는다.
const MANAGED_HOOK_FIELDS = ["command", "timeout", "onFailure"];
const sameManagedFields = (hook, sourceHook) => MANAGED_HOOK_FIELDS.every((field) => hook[field] === sourceHook[field]);

function statusFor(target, operations) {
  if (!isObject(target)) return "conflict";
  if (!Object.hasOwn(target, "hooks")) return "incomplete";
  if (!isObject(target.hooks)) return "conflict";
  try {
    for (const operation of operations) {
      const legacy = legacyState(target, operation);
      if (legacy.ambiguous) return "conflict";
      if (legacy.matches.length) return "incomplete";
      const state = operationState(target, operation);
      if (state.ambiguous) return "conflict";
      if (state.matches.length !== 1) return "incomplete";
      if (!sameManagedFields(state.matches[0].hook, operation.sourceHook)) return "incomplete";
    }
  } catch {
    return "conflict";
  }
  return "ready";
}

function mergeManagedHooks(target, operations) {
  const merged = clone(target);
  if (!Object.hasOwn(merged, "hooks")) merged.hooks = {};
  if (!isObject(merged.hooks)) throw new Error("target hooks must be an object when present");

  let changed = false;
  for (const operation of operations) {
    if (!Object.hasOwn(merged.hooks, operation.event)) {
      merged.hooks[operation.event] = [];
      changed = true;
    }
    const legacy = legacyState(merged, operation);
    if (legacy.ambiguous) {
      throw new Error(`target contains a customised ${operation.id} hook under a legacy matcher; preserving it without replacement`);
    }
    if (legacy.matches.length) {
      // Remove the legacy managed hook and any group it empties. User hooks in the same group stay.
      const removed = new Set(legacy.matches.map((match) => match.hook));
      const legacyGroups = new Set(legacy.matches.map((match) => match.group));
      for (const group of legacyGroups) group.hooks = group.hooks.filter((hook) => !removed.has(hook));
      merged.hooks[operation.event] = merged.hooks[operation.event].filter((group) => !(legacyGroups.has(group) && group.hooks.length === 0));
      changed = true;
    }

    const state = operationState(merged, operation);
    if (state.ambiguous) {
      throw new Error(`target contains a customised ${operation.id} hook; preserving it without replacement`);
    }

    if (state.matches.length === 0) {
      const destination = state.groups[0];
      if (destination) destination.hooks.push(clone(operation.sourceHook));
      else {
        const group = clone(operation.sourceGroup);
        group.hooks = [clone(operation.sourceHook)];
        merged.hooks[operation.event].push(group);
      }
      changed = true;
      continue;
    }

    const retained = state.matches[0].hook;
    const duplicates = new Set(state.matches.slice(1).map((match) => match.hook));
    for (const group of state.groups) {
      group.hooks = group.hooks.flatMap((hook) => {
        if (hook === retained) return [clone(operation.sourceHook)];
        return duplicates.has(hook) ? [] : [hook];
      });
    }
    // A legacy command, duplicate, or outdated timeout/onFailure was normalised
    // to the one canonical source hook. Exact canonical reinstallation remains a byte-stable no-op.
    if (state.matches.length !== 1 || !sameManagedFields(retained, operation.sourceHook)) changed = true;
  }
  return { merged, changed };
}

function atomicWrite(filePath, contents, existingMode) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(filePath)}.oh-my-ai.${process.pid}.${Date.now()}.tmp`);
  try {
    const descriptor = fs.openSync(temporary, "wx", existingMode ?? 0o600);
    try {
      fs.writeFileSync(descriptor, contents);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    if (existingMode !== undefined) fs.chmodSync(temporary, existingMode);
    fs.renameSync(temporary, filePath);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* no temporary file to remove */ }
    throw error;
  }
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  let result = "";
  for (const character of line) {
    if (quote === '"' && character === "\\" && !escaped) {
      escaped = true;
      result += character;
      continue;
    }
    if (!escaped && (character === '"' || character === "'")) quote = quote === character ? null : (quote ?? character);
    if (!quote && character === "#") break;
    result += character;
    escaped = false;
  }
  return result;
}

function codexHooksEnabled(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return "enabled";
  let section = "";
  let found = null;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const header = line.match(/^\[\s*([A-Za-z0-9_.-]+)\s*\]$/);
    if (header) {
      section = header[1];
      continue;
    }
    const assignment = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*?)\s*$/);
    if (!assignment) continue;
    const isHooksFlag = (section === "features" && assignment[1] === "hooks") || (section === "" && assignment[1] === "features.hooks");
    if (!isHooksFlag) continue;
    if (assignment[2] !== "true" && assignment[2] !== "false") return "unknown";
    if (found !== null && found !== assignment[2]) return "unknown";
    found = assignment[2];
  }
  return found === "false" ? "disabled" : "enabled";
}

function enabledStatus(target, targetExists) {
  if (runtime === "claude") {
    if (!targetExists) return "enabled";
    if (!isObject(target)) return "unknown";
    return target.disableAllHooks === true ? "disabled" : "enabled";
  }
  return codexHooksEnabled(configPath);
}

// 쓰기 판단의 단일 기준. plan(쓰기 전 점검)과 merge(실제 설치)가 모두 이 함수를 쓴다.
// changed=false 면 쓸 것이 없다. 충돌이면 throw 한다 (설치와 점검이 같은 충돌을 같은 방식으로 판정하기 위함).
function planMerge(target, targetStat, operations) {
  const currentStatus = statusFor(target, operations);
  if (currentStatus === "ready") return { changed: false };
  if (currentStatus === "conflict") throw new Error("target hook config has an ambiguous or malformed managed hook");

  const { merged, changed } = mergeManagedHooks(target, operations);
  if (!changed) return { changed: false };
  if (targetStat?.isSymbolicLink()) {
    throw new Error("target hook config is a symlink with missing managed hooks; preserving it without replacement");
  }
  return { changed: true, merged };
}

try {
  let target = {};
  let targetStat = null;
  try {
    targetStat = fs.lstatSync(targetPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (targetStat) {
    if (!targetStat.isFile() && !targetStat.isSymbolicLink()) throw new Error("target hook config is not a file");
    target = readJson(targetPath, "existing hook config");
  }
  if (!isObject(target)) throw new Error("existing hook config root must be an object");

  if (mode === "enabled") {
    console.log(enabledStatus(target, Boolean(targetStat)));
    process.exit(0);
  }

  const managed = readJson(sourcePath, "managed hook source");
  validateManagedHooks(managed);
  const operations = buildOperations(managed);
  if (mode === "check") {
    // 읽기 전용 상태 진단(setup.sh doctor용). 설치 판단에는 쓰지 않는다.
    console.log(statusFor(target, operations));
    process.exit(0);
  }

  // plan 과 merge 는 같은 판단(planMerge)을 쓴다. plan 은 쓰기 전 점검, merge 는 실제 쓰기다.
  const { merged, changed } = planMerge(target, targetStat, operations);
  if (mode === "plan") {
    console.log(changed ? "updated" : "ready");
    process.exit(0);
  }
  if (!changed) {
    console.log("ready");
    process.exit(0);
  }
  atomicWrite(targetPath, `${JSON.stringify(merged, null, 2)}\n`, targetStat?.mode);
  console.log("updated");
} catch (error) {
  console.error(`hook merge conflict: ${error.message}`);
  console.log("conflict");
  process.exitCode = 1;
}
