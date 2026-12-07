// RPL-317: AI 가 스스로 승인 레벨(HARNESS_APPROVAL_LEVEL)을 바꾸지 못하게 하는 PreToolUse advisory 가드.
// 정의: instructions/execution-policy.md "승인 레벨". 레벨은 Owner 만 바꾼다.
//
// MISTAKE BARRIER, NOT A SECURITY BOUNDARY. 명령/내용 문자열만 본다. 간접 쓰기(base64 디코드, eval, 스크립트 안에서
// 조립한 키 이름, 다른 도구·MCP·외부 편집기)는 막지 못한다. 실제 방어선은 Owner 의 설정 소유권과 독립 검수다.
import { splitSegments } from "../git-identity-runtime-guard.mjs";

export const APPROVAL_LEVEL_DENY_REASON = "승인 레벨은 Owner만 바꿉니다. 변경이 필요하면 Owner에게 요청하세요.";

const KEY = "HARNESS_APPROVAL_LEVEL";
// 키에 값을 대입하는 형태. `=<v>` 같은 문서 자리표시자(`<`로 시작)와 값 없는 `=`(줄 끝·공백·백틱)는 대입이 아니다.
const ASSIGN_IN_CONTENT = new RegExp(`${KEY}[ \\t]*[=:][ \\t]*["']?[^<\\s\`"']`);
const ASSIGN_IN_COMMAND = new RegExp(`${KEY}[ \\t]*=`);
const READ_ONLY_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);
const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const has = (text) => ASSIGN_IN_CONTENT.test(String(text ?? ""));

function editChangesLevel(input) {
  if (typeof input.content === "string" && has(input.content)) return true; // Write
  if (typeof input.new_source === "string" && has(input.new_source)) return true; // NotebookEdit
  const pairs = [];
  if (typeof input.new_string === "string" || typeof input.old_string === "string") pairs.push(input);
  if (Array.isArray(input.edits)) pairs.push(...input.edits.filter((e) => e && typeof e === "object"));
  for (const pair of pairs) {
    if (has(pair.new_string)) return true;
    // 기존 대입 줄을 지우거나 바꾸는 편집도 레벨 변경이다.
    if (has(pair.old_string) && pair.old_string !== pair.new_string) return true;
  }
  return false;
}

function commandChangesLevel(command) {
  if (!ASSIGN_IN_COMMAND.test(command)) return false;
  for (const segment of splitSegments(command)) {
    if (!ASSIGN_IN_COMMAND.test(segment)) continue;
    const program = segment.split(/\s+/u)[0].replace(/^.*\//u, "");
    // grep/rg 로 키를 찾는 읽기 전용 호출은 허용한다. 리다이렉트가 붙으면 쓰기로 본다.
    if (READ_ONLY_PROGRAMS.has(program) && !segment.includes(">")) continue;
    return true;
  }
  return false;
}

export function evaluateApprovalLevelGuard(event) {
  const tool = event?.tool_name;
  const input = event?.tool_input;
  if (!input || typeof input !== "object") return null;
  let denied = false;
  if (EDIT_TOOLS.has(tool)) denied = editChangesLevel(input);
  else if (tool === "Bash" && typeof input.command === "string") denied = commandChangesLevel(input.command);
  if (!denied) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: APPROVAL_LEVEL_DENY_REASON,
    },
  };
}
