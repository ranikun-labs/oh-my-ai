// RPL-650: Owner 확인 창(ask)을 낸 병합과 실제 실행을 상태 디렉터리에 한 줄씩 남긴다.
// - requested: 가드가 확인 창을 냈을 때(PreToolUse). executed: 같은 tool_use_id 의 Bash 호출이 끝났을 때(PostToolUse).
// - 기록에는 시각·저장소·PR 번호·HEAD·권한 모드·tool_use_id·단계만 남긴다. 명령 원문·비밀값은 남기지 않는다.
// - 허용한 사람은 이 기록으로 증명되지 않는다(확인 창 응답을 남기는 경로가 없다).
// - 기록 실패는 판정을 바꾸지 않는다(호출자가 try/catch 로 감싼다). HOME·XDG_STATE_HOME 이 없는 환경(테스트)은 기록하지 않는다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const OWNER_CONFIRM_AUDIT_BASENAME = "owner-confirm-audit.log";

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

// PostToolUse: 같은 tool_use_id 의 requested 가 있고 아직 executed 가 없으며 명령이 실제로 끝났으면 executed 를 남기고 AI 안내를 돌려준다.
export function ownerConfirmPostToolUse(hookEvent, { env = process.env, mergeTargetsOf } = {}) {
  if (!hookEvent || hookEvent.tool_name !== "Bash" || typeof hookEvent.tool_use_id !== "string") return null;
  if (hookEvent.tool_response?.interrupted) return null;
  const records = readRecords(env);
  const id = hookEvent.tool_use_id;
  const req = records.find((r) => r.stage === "requested" && r.tool_use_id === id);
  if (!req || records.some((r) => r.stage === "executed" && r.tool_use_id === id)) return null;
  const targets = mergeTargetsOf ? mergeTargetsOf(String(hookEvent.tool_input?.command ?? ""), hookEvent.cwd ?? process.cwd()) : [];
  if (targets.length !== 1 || targets[0].repo !== req.repo || targets[0].pr !== req.pr) return null;
  appendOwnerConfirmAudit({ stage: "executed", repo: req.repo, pr: req.pr, head: req.head, permission_mode: req.permission_mode, tool_use_id: id }, env);
  return "Owner 확인 창을 거쳐 병합됐습니다. 보고에 '확인 창 허용, 허용 주체는 기록으로 증명되지 않음'이라고 적으세요.";
}
