// RPL-364: 가드 판정 중 예외가 나면 허용하지 않고 거부한다. 관련 있는 호출만 거부하고, 무관한 호출은 기존대로 둔다.
// 관련성은 두 조건의 합집합이다: (1) 가드가 신호로 쓰는 글자가 있거나, (2) Bash 명령을 글자만으로 확정할 수 없음(가려진 입력).
// 병합 가드의 안쪽 판정 catch 와 바깥 PreToolUse 처리가 이 같은 기준을 쓴다. 안내용(advisory) 훅은 이 함수를 쓰지 않는다.
import { PRE_TOOL_USE_MATCHER } from "./jira-tracking-guard.mjs";

// 병합 가드가 쓰는 신호 글자(병합 가드 판정과 같은 목록). 바깥 판정도 이 목록을 그대로 쓴다.
export const MERGE_SIGNAL_RE = /merge|pulls|\bpr\b|\bgh\b|\bapi\b|alias|extension|\bPUT\b|sha=|xargs|parallel|\beval\b/i;
// Jira·push·PR 가드 신호(Bash 는 push 와 PR 이 떨어져 있어도 잡는다).
const PUSH_OR_PR_RE = /\bpush\b|\bgh\b|\bpr\b|jira|atlassian/i;
const APPROVAL_RE = /HARNESS_(?:APPROVAL_LEVEL|RUN_MODE|PRESET)/u;
// 글자만으로 뜻을 확정할 수 있는 명령: 영문·숫자·공백과 경로·옵션에 흔한 기호만 쓴다.
// 변수·치환·이스케이프·따옴표·괄호·리다이렉트·파이프 등 이 밖의 문자는 실제 실행 대상을 글자로 확정하지 못한다.
const PLAIN_COMMAND_RE = /^[A-Za-z0-9 _.\/:=@,+%-]{1,300}$/u;
// 명령 해석 오류와 가드 내부 예외를 구분하는 코드다. 아래의 거부 판정은 내부 예외에 쓴다.
export const COMMAND_PARSE_FAILED = "ERR_COMMAND_PARSE_FAILED";
// 공용 분석기(jira-tracking-guard.mjs)가 던지는 해석 실패는 코드가 없어 문구로 가린다. 문구 전체가 같을 때만 해석 실패다.
// 분석기에 새 throw 가 생기거나 문구가 바뀌면 test-merge-boundary-guard-exception.mjs 가 실패한다.
const ANALYZER_PARSE_FAILURES = [
  /^unterminated command substitution$/u,
  /^unterminated backtick substitution$/u,
  /^command nesting deeper than \d+$/u,
];
export function isCommandParseFailure(error) {
  if (error?.code !== undefined) return error.code === COMMAND_PARSE_FAILED;
  return error?.name === "Error" && ANALYZER_PARSE_FAILURES.some((re) => re.test(String(error.message)));
}

export const GUARD_RECOVERY_HINT = "같은 명령을 다시 실행하거나 Owner에게 확인하세요. 계속 막히면 별도 터미널에서 이전 커밋으로 되돌린 뒤 재설치하세요.";
const JIRA_TOOL_RE = new RegExp(PRE_TOOL_USE_MATCHER, "u");

function toolText(event) {
  try {
    return JSON.stringify(event.tool_input ?? {});
  } catch {
    return null;
  }
}

// Bash 명령이 글자만으로 관련 여부를 확정할 수 없는지(가려진 입력). command 가 문자열이 아니면 확정할 수 없다.
export function bashOpaque(command) {
  return typeof command !== "string" || !PLAIN_COMMAND_RE.test(command);
}

// kind: "merge" | "approval" | "jira". 알 수 없는 kind 는 보수적으로 관련 있다고 본다.
export function guardRelevant(event, kind) {
  if (!event || typeof event !== "object") return false;
  const tool = String(event.tool_name ?? "");
  const text = toolText(event);
  if (text === null) return true;
  const command = tool === "Bash" ? event.tool_input?.command : undefined;
  if (tool === "Bash" && bashOpaque(command)) return true;
  if (kind === "merge") return tool === "Bash" && MERGE_SIGNAL_RE.test(text);
  if (kind === "approval") return APPROVAL_RE.test(text);
  if (kind === "jira") {
    if (tool === "Bash") return PUSH_OR_PR_RE.test(text);
    return JIRA_TOOL_RE.test(tool);
  }
  return true;
}

// 관련 있는 호출이면 거부 출력(PreToolUse)을 돌려준다. 관련 없으면 null(호출자는 그대로 진행한다).
export function guardFailureDecision(event, guardName, kind) {
  if (!guardRelevant(event, kind)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `${guardName} 판정 중 내부 오류가 나 허용하지 않고 차단합니다(RPL-364). ${GUARD_RECOVERY_HINT}`,
    },
  };
}
