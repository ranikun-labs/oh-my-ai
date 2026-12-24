// RPL-650: Owner 확인 창(ask)을 낸 병합의 요청과 실행 결과를 상태 디렉터리에 한 줄씩 남긴다.
// - requested: 가드가 확인 창을 냈을 때(PreToolUse).
// - merged: 같은 tool_use_id 의 Bash 명령이 끝났고 응답 stdout 이 merged:true 이며 종료 코드가 0(또는 없음)일 때만.
// - ended: 그 밖의 종료(중단·실패·HEAD 불일치 등). 병합 여부는 이 기록으로 확인되지 않으니 PR 상태를 직접 보라는 뜻이다.
// - 기록에는 시각·저장소·PR 번호·HEAD·권한 모드·tool_use_id·단계만 남긴다. 명령 원문·비밀값은 남기지 않는다.
// - 허용한 사람은 이 기록으로 증명되지 않는다(확인 창 응답을 남기는 경로가 없다).
// - 기록 실패는 판정을 바꾸지 않는다(호출자가 try/catch 로 감싼다). HOME·XDG_STATE_HOME 이 없는 환경(테스트)은 기록하지 않는다.
// - 로그 크기: 1MB 를 넘으면 기존 파일을 .1 로 한 번 옮기고 새로 쓴다(한 세대 회전, 더 오래된 기록은 버린다).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const OWNER_CONFIRM_AUDIT_BASENAME = "owner-confirm-audit.log";
export const OWNER_CONFIRM_AUDIT_MAX_BYTES = 1_000_000;
export const MERGED_NOTE = "Owner 확인 창을 거쳐 병합됐습니다. 보고에 '확인 창 허용, 허용 주체는 기록으로 증명되지 않음'이라고 적으세요.";
export const ENDED_NOTE = "확인 창을 거친 병합 명령이 끝났지만 병합 여부는 이 기록으로 확인되지 않습니다. PR 상태를 직접 확인하세요.";

export function ownerConfirmAuditPath(env = process.env) {
  if (!env.XDG_STATE_HOME && !env.HOME) return null;
  const stateHome = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), ".local", "state");
  return path.join(stateHome, "oh-my-ai", OWNER_CONFIRM_AUDIT_BASENAME);
}

// 한 줄을 덧붙인다. 경로가 없거나 쓸 수 없으면 예외를 던진다(호출자가 판정과 분리해 무시한다).
export function appendOwnerConfirmAudit(record, env = process.env) {
  const file = ownerConfirmAuditPath(env);
  if (!file) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file) && fs.statSync(file).size > OWNER_CONFIRM_AUDIT_MAX_BYTES) fs.renameSync(file, `${file}.1`);
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, { encoding: "utf8", mode: 0o600 });
  return true;
}

function readRecords(env) {
  const file = ownerConfirmAuditPath(env);
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

// 응답이 "병합 성공"으로 확인되는지: 중단·0 아닌 종료 코드는 실패, 그 밖은 stdout JSON 의 merged:true 가 있어야 한다.
export function isMergedToolResponse(response) {
  if (!response || typeof response !== "object") return false;
  if (response.interrupted) return false;
  if (typeof response.exit_code === "number" && response.exit_code !== 0) return false;
  let body;
  try {
    body = JSON.parse(String(response.stdout ?? ""));
  } catch {
    return false;
  }
  return body !== null && typeof body === "object" && body.merged === true;
}

// PostToolUse: 같은 tool_use_id 의 requested 가 있고 아직 최종 단계가 없으면 merged 또는 ended 를 남기고 AI 안내를 돌려준다.
// 대상 PR 이 requested 와 다르면 아무것도 남기지 않는다(다른 PR 을 병합으로 적을 수 없다).
export function ownerConfirmPostToolUse(hookEvent, { env = process.env, mergeTargetsOf } = {}) {
  if (!hookEvent || hookEvent.tool_name !== "Bash" || typeof hookEvent.tool_use_id !== "string" || hookEvent.tool_use_id === "") return null;
  const id = hookEvent.tool_use_id;
  const records = readRecords(env);
  const req = records.find((r) => r.stage === "requested" && r.tool_use_id === id);
  if (!req || records.some((r) => (r.stage === "merged" || r.stage === "ended") && r.tool_use_id === id)) return null;
  const targets = mergeTargetsOf ? mergeTargetsOf(String(hookEvent.tool_input?.command ?? ""), hookEvent.cwd ?? process.cwd()) : [];
  if (targets.length !== 1 || targets[0].repo !== req.repo || targets[0].pr !== req.pr) return null;
  const merged = isMergedToolResponse(hookEvent.tool_response);
  appendOwnerConfirmAudit({ stage: merged ? "merged" : "ended", repo: req.repo, pr: req.pr, head: req.head, permission_mode: req.permission_mode, tool_use_id: id }, env);
  return merged ? MERGED_NOTE : ENDED_NOTE;
}
