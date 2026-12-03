// RPL-161: Claude PreToolUse guard for direct Jira issue creation through MCP.
// Blocks mcp__*__createJiraIssue calls whose additional_fields leave a required
// classification field empty, for projects listed in the personal config below.
// Scope is the AI creation path only: Jira-wide "required" settings were tried
// before and caused problems, so nothing is enforced on the Jira side.
//
// Personal, never committed: ${XDG_CONFIG_HOME:-~/.config}/oh-my-ai/jira-create-guard.json
// Missing config = no-op. Broken file (JSON or top-level shape) = one warning, allow (fail-open).
// A project entry with a bad shape is skipped alone with a warning; other projects stay guarded.
// A valid config with an empty required field = deny.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CREATE_TOOL = /^mcp__.+__createJiraIssue$/;
const CONFIG_NAME = "jira-create-guard.json";

export function jiraCreateGuardConfigPath(env = process.env) {
  const xdg = env.XDG_CONFIG_HOME;
  const base = typeof xdg === "string" && path.isAbsolute(xdg)
    ? xdg : path.join(env.HOME || os.homedir(), ".config");
  return path.join(base, "oh-my-ai", CONFIG_NAME);
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === "string" && value.trim() !== "";
const normalizeType = (value) => value.trim().toLowerCase();

// A scalar is filled when it is a non-blank string or a finite number.
const isFilledScalar = (value) => nonEmptyString(value) || (typeof value === "number" && Number.isFinite(value));

// One entry is valid when it is a filled scalar, or an object with a filled id, value, or name.
function isValidEntry(entry) {
  if (isFilledScalar(entry)) return true;
  return isPlainObject(entry) && (isFilledScalar(entry.id) || isFilledScalar(entry.value) || isFilledScalar(entry.name));
}

// A field is filled only when its value is a valid entry, or an array holding at least one.
function isFilledValue(value) {
  return Array.isArray(value) ? value.some(isValidEntry) : isValidEntry(value);
}

// Accept a field by its customfield id OR its exact display name.
function fieldPresent(fields, field) {
  return (nonEmptyString(field.id) && isFilledValue(fields[field.id]))
    || (nonEmptyString(field.name) && isFilledValue(fields[field.name]));
}

// Returns null when the project entry is usable, or the reason it must be skipped.
function validateProject(project) {
  if (!isPlainObject(project) || !Array.isArray(project.required)) return "required must be an array";
  for (const field of project.required) {
    if (!isPlainObject(field) || !(nonEmptyString(field.id) || nonEmptyString(field.name))) {
      return "required entries need an id or name";
    }
  }
  if (project.exempt_issue_types !== undefined
    && (!Array.isArray(project.exempt_issue_types) || !project.exempt_issue_types.every((t) => typeof t === "string"))) {
    return "exempt_issue_types must be an array of strings";
  }
  return null;
}

// Returns { config: null } when absent, { warning } for file-level fail-open errors,
// or { config: { projects, invalid } } where invalid maps a skipped project key to its reason.
function loadConfig(env) {
  const file = jiraCreateGuardConfigPath(env);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { config: null };
    return { warning: `설정 파일을 읽지 못했습니다(${file}): ${error?.code || "read_error"}` };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { warning: `설정 파일 JSON 파싱에 실패했습니다(${file})` };
  }
  if (!isPlainObject(data) || !isPlainObject(data.projects)) {
    return { warning: `설정 파일 형식 오류(${file}): config must be an object with a projects object` };
  }
  // Maps, not objects, so a key such as "__proto__" cannot touch the prototype.
  const projects = new Map();
  const invalid = new Map();
  for (const [key, project] of Object.entries(data.projects)) {
    const problem = validateProject(project);
    if (problem) invalid.set(key, `${problem}; file ${file}`);
    else projects.set(key, project);
  }
  return { config: { projects, invalid } };
}

function normalizeFields(additionalFields) {
  let value = additionalFields;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {}; // Unparseable fields count as empty: the required values were not supplied.
    }
  }
  return isPlainObject(value) ? value : {};
}

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

const withNotes = (result, notes) => (notes.length === 0 ? result : { ...result, warning: notes.join("\n") });

// Returns { output } to deny, { warning } for notices, or {} to allow. May throw; the caller catches.
function decide(rawInput, env) {
  let event;
  try {
    event = JSON.parse(rawInput);
  } catch {
    return { warning: "Jira 생성 검사: hook 입력을 읽지 못해 검사를 건너뛰었습니다(fail-open)." };
  }
  if (!event || typeof event !== "object" || !CREATE_TOOL.test(String(event.tool_name ?? ""))) return {};

  const input = event.tool_input && typeof event.tool_input === "object" ? event.tool_input : {};
  const loaded = loadConfig(env);
  if (loaded.warning) return { warning: `Jira 생성 검사: ${loaded.warning}. 검사를 건너뛰었습니다(fail-open).` };
  if (!loaded.config) return {};

  const { projects, invalid } = loaded.config;
  const notes = [...invalid].map(([key, problem]) => `Jira 생성 검사: 프로젝트 ${key} 설정을 건너뜁니다(${problem}). 다른 프로젝트는 계속 검사합니다.`);

  const projectKey = typeof input.projectKey === "string" ? input.projectKey.trim() : "";
  const project = projects.get(projectKey);
  if (!project) return withNotes({}, notes);

  // Present issue-type keys must all name one exempt type. Conflicting values are not exempt.
  const issueTypes = [input.issueTypeName, input.issueType].filter(nonEmptyString).map(normalizeType);
  const exempt = new Set((project.exempt_issue_types ?? []).map(normalizeType));
  const onlyExemptType = issueTypes.length > 0
    && new Set(issueTypes).size === 1
    && issueTypes.every((type) => exempt.has(type));
  if (onlyExemptType) return withNotes({}, notes);

  const fields = normalizeFields(input.additional_fields);
  const missing = project.required.filter((field) => !fieldPresent(fields, field)).map((field) => field.name || field.id);
  if (missing.length === 0) return withNotes({}, notes);

  return withNotes({
    output: deny(
      `Jira 티켓 생성 전 필수 분류 검사에서 막았습니다. 프로젝트 ${projectKey}에서 다음 필드가 비어 있습니다: `
      + `${missing.join(", ")}. jira-ticket 스킬을 사용하거나 additional_fields에 해당 값을 채운 뒤 다시 호출하세요. `
      + "하위 작업(Sub-task)은 이 검사에서 제외됩니다.",
    ),
  }, notes);
}

/**
 * Evaluate one PreToolUse hook input (raw JSON string).
 * Returns { output } to deny, { warning } for fail-open or skipped-entry notices, or {} to allow.
 * A result may carry both output and warning. Never throws.
 */
export function evaluateJiraCreateGuard(rawInput, env = process.env) {
  try {
    return decide(rawInput, env);
  } catch {
    return { warning: "Jira 생성 검사: 내부 오류로 검사를 건너뛰었습니다(fail-open)." };
  }
}
