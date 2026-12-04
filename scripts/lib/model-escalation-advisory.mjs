// RPL-262 advisory: (a) Agent 호출이 활성 정책의 기본 모델 밖의 모델을 요청하면 승격 사유를 요구하고,
// (b) 메모리 파일에 "기본값·앞으로·항상·default" 문구로 모델 정책을 적으려 하면 하네스(Jira·PR)로 옮기라고 경고한다.
// 차단하지 않는다(additionalContext만 반환). 정책 파일이 없거나 초안이면 (a)는 판정하지 않고 조용히 통과한다.
// 정책 파일의 내용·모델 ID는 경고에 복사하지 않는다. 요청된 model 값(잘라서)과 파일 이름만 쓴다.
import path from "node:path";
import { loadExecutionPolicy } from "./model-policy.mjs";

const AGENT_TOOLS = new Set(["Agent", "Task"]);
const MEMORY_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);
const MEMORY_PHRASE = /기본값|앞으로|항상|default/iu;
const MAX_ECHO_CHARS = 60;

// Claude memory 디렉터리(.claude/projects/<project>/memory/)와 MEMORY.md만 메모리 경로로 본다.
export function isMemoryPath(file) {
  if (typeof file !== "string" || file === "") return false;
  const normalized = file.replaceAll("\\", "/");
  return /(?:^|\/)\.claude\/projects\/[^/]+\/memory\//u.test(normalized) || path.posix.basename(normalized) === "MEMORY.md";
}

function defaultModelIds(policy) {
  const ids = new Set();
  for (const role of Object.values(policy?.roles ?? {})) {
    for (const rule of role?.default ?? []) {
      if (typeof rule?.model === "string" && rule.model !== "") ids.add(rule.model.toLowerCase());
    }
  }
  return ids;
}

// 정확히 같은 ID이거나, 짧은 별칭(예: "haiku")이 기본 ID 안에 들어 있으면 기본으로 본다.
// 별칭 판정은 휴리스틱이라 애매하면 경고 쪽으로 기운다(advisory이므로 허용).
export function isDefaultModel(requested, ids) {
  const value = requested.trim().toLowerCase();
  for (const id of ids) {
    if (id === value) return true;
    if (value.length >= 4 && id.includes(value)) return true;
  }
  return false;
}

function agentWarning(toolInput, env) {
  const model = toolInput.model;
  if (typeof model !== "string" || model.trim() === "") return null; // 모델 미지정(상속)은 무경고
  const loaded = loadExecutionPolicy(env);
  if (loaded.status !== "VALID") return null; // 정책 없음·초안·깨짐: 판정 불가, 조용히 통과
  const ids = defaultModelIds(loaded.policy);
  if (ids.size === 0 || isDefaultModel(model, ids)) return null;
  const echoed = model.trim().slice(0, MAX_ECHO_CHARS);
  return `[상위 모델 경고] Agent가 기본 모델 밖의 모델 "${echoed}"을 요청했습니다. `
    + "상위 모델은 같은 작업이 기본 모델에서 2회 실패한 뒤, 그 작업에 1회만 허용됩니다. "
    + "보고에 승격 사유(실패 2회 지점)와 대상 작업을 남기세요. 차단하지 않는 안내입니다.";
}

function memoryWarning(toolInput) {
  if (!isMemoryPath(toolInput.file_path)) return null;
  const texts = [
    toolInput.content,
    toolInput.new_string,
    ...(Array.isArray(toolInput.edits) ? toolInput.edits.map(edit => edit?.new_string) : []),
  ].filter(text => typeof text === "string");
  if (!texts.some(text => MEMORY_PHRASE.test(text))) return null;
  return "[메모리 정책 경고] 메모리에 기본값·앞으로·항상 같은 문구로 모델 정책을 적으려는 것으로 보입니다. "
    + "모델 정책과 기본값은 메모리가 아니라 하네스(Jira·PR)로 바꾸세요. 차단하지 않는 안내입니다.";
}

/**
 * Returns { handled, output }. handled=true means this tool belongs to the RPL-262 advisory and the
 * dispatcher should stop there (no Jira/Tech Hive gates apply to these tools). output is a PreToolUse
 * hook object with additionalContext, or null. Never throws; any failure is fail-open (handled, no output).
 */
export function evaluateModelEscalationHook(rawInput, env = process.env) {
  try {
    const event = JSON.parse(rawInput);
    const toolName = String(event?.tool_name ?? "");
    const isAgent = AGENT_TOOLS.has(toolName);
    if (!isAgent && !MEMORY_TOOLS.has(toolName)) return { handled: false, output: null };
    const toolInput = event?.tool_input && typeof event.tool_input === "object" ? event.tool_input : {};
    let warning = null;
    try {
      warning = isAgent ? agentWarning(toolInput, env) : memoryWarning(toolInput);
    } catch {
      warning = null; // advisory 실패는 도구 호출을 막지 않는다.
    }
    if (!warning) return { handled: true, output: null };
    return { handled: true, output: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: warning } } };
  } catch {
    // 깨진 입력은 이 advisory의 소관이 아니므로 기존 PreToolUse 흐름에 맡긴다.
    return { handled: false, output: null };
  }
}
