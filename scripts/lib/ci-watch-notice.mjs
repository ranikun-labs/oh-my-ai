// RPL-334: git push / PR 생성이 성공하면 "CI를 지켜보라"는 안내 한 줄만 낸다.
// hook 은 알림만 한다. 대기·네트워크 호출·병합은 하지 않는다(절차는 ci-watch 스킬, 실행은 `oh-my-ai pr-finish`).
// 판정 실패는 호출자가 fail-open 으로 처리한다(이 모듈은 예외를 던질 수 있다).
import { commandEvents, parseShellCommands } from "./jira-tracking-guard.mjs";

export const CI_WATCH_NOTICE = "CI가 시작됐을 수 있습니다. ci-watch 스킬로 백그라운드 대기(oh-my-ai pr-finish)를 시작하세요.";

const DRY_RUN_FLAGS = new Set(["--dry-run", "-n"]);

// 한 줄 명령 안의 push 가 전부 --dry-run 이면 true. push 가 하나라도 실제 실행이면 false.
function everyPushIsDryRun(command) {
  const pushes = parseShellCommands(command).commands.filter(words => words.includes("push"));
  return pushes.length > 0 && pushes.every(words => words.some(word => DRY_RUN_FLAGS.has(word)));
}

function toolSucceeded(event) {
  const response = event.tool_response;
  if (response && typeof response === "object") {
    if (response.is_error === true || response.interrupted === true) return false;
    if (Number.isInteger(response.exit_code) && response.exit_code !== 0) return false;
    if (Number.isInteger(response.exitCode) && response.exitCode !== 0) return false;
  }
  return true;
}

// 반환: 안내 문자열 또는 "" (해당 없음).
export function ciWatchNotice(event) {
  if (event?.tool_name !== "Bash" || !toolSucceeded(event)) return "";
  const command = String(event.tool_input?.command ?? "");
  if (!command) return "";
  const actions = commandEvents(command, event.cwd || process.cwd()).filter(item => item.action).map(item => item.action);
  if (!actions.length) return "";
  const r = event.tool_response;
  const output = typeof r === "string" ? r : `${r?.stdout ?? ""}\n${r?.stderr ?? ""}`;
  const pushOnly = actions.every(action => action === "git push");
  if (pushOnly && (everyPushIsDryRun(command) || /Everything up-to-date/u.test(output))) return "";
  return CI_WATCH_NOTICE;
}
