// RPL-161: Claude PreToolUse guard for direct Jira issue creation through MCP.
// Blocks mcp__*__createJiraIssue calls whose additional_fields leave a required
// classification field empty, for projects listed in the personal config below.
// Scope is the AI creation path only: Jira-wide "required" settings were tried
// before and caused problems, so nothing is enforced on the Jira side.
//
// Personal, never committed: ${XDG_CONFIG_HOME:-~/.config}/oh-my-ai/jira-create-guard.json
// Missing config = no-op. Broken config or unreadable stdin = one warning, allow (fail-open).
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

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const nonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

// Empty = missing, null, blank string, [], or an object with neither a non-empty id nor value.
function isEmptyValue(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return isEmptyValue(value.id) && isEmptyValue(value.value);
  return false;
}

// Accept a field by its customfield id OR its exact display name.
function fieldPresent(fields, field) {
  return (nonEmptyString(field.id) && !isEmptyValue(fields[field.id]))
    || (nonEmptyString(field.name) && !isEmptyValue(fields[field.name]));
}

function validateConfig(data) {
  if (!data || typeof data !== "object" || Array.isArray(data) || !data.projects
    || typeof data.projects !== "object" || Array.isArray(data.projects)) {
    return "config must be an object with a projects object";
  }
  for (const [key, project] of Object.entries(data.projects)) {
    if (!project || typeof project !== "object" || !Array.isArray(project.required)) {
      return `projects.${key}.required must be an array`;
    }
    for (const field of project.required) {
      if (!field || typeof field !== "object" || !(nonEmptyString(field.id) || nonEmptyString(field.name))) {
        return `projects.${key}.required entries need an id or name`;
      }
    }
    if (project.exempt_issue_types !== undefined
      && (!Array.isArray(project.exempt_issue_types) || !project.exempt_issue_types.every((t) => typeof t === "string"))) {
      return `projects.${key}.exempt_issue_types must be an array of strings`;
    }
  }
  return null;
}

// Returns { config: null } when absent, { config } when valid, or { warning } on fail-open errors.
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
  const problem = validateConfig(data);
  return problem ? { warning: `설정 파일 형식 오류(${file}): ${problem}` } : { config: data };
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
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}

/**
 * Evaluate one PreToolUse hook input (raw JSON string).
 * Returns { output } to deny, { warning } for a fail-open notice, or {} to allow. Never throws.
 */
export function evaluateJiraCreateGuard(rawInput, env = process.env) {
  try {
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

    const projectKey = typeof input.projectKey === "string" ? input.projectKey.trim() : "";
    if (!projectKey || !hasOwn(loaded.config.projects, projectKey)) return {};
    const project = loaded.config.projects[projectKey];

    // Either key may carry the issue type; exempt if either names an exempt type.
    const issueTypes = [input.issueTypeName, input.issueType]
      .filter((value) => typeof value === "string").map((value) => value.trim());
    if (issueTypes.some((type) => type !== "" && (project.exempt_issue_types ?? []).includes(type))) return {};

    const fields = normalizeFields(input.additional_fields);
    const missing = project.required.filter((field) => !fieldPresent(fields, field)).map((field) => field.name || field.id);
    if (missing.length === 0) return {};

    return {
      output: deny(
        `Jira 티켓 생성 전 필수 분류 검사에서 막았습니다. 프로젝트 ${projectKey}에서 다음 필드가 비어 있습니다: `
        + `${missing.join(", ")}. jira-ticket 스킬을 사용하거나 additional_fields에 해당 값을 채운 뒤 다시 호출하세요. `
        + "하위 작업(Sub-task)은 이 검사에서 제외됩니다.",
      ),
    };
  } catch {
    return { warning: "Jira 생성 검사: 내부 오류로 검사를 건너뛰었습니다(fail-open)." };
  }
}
