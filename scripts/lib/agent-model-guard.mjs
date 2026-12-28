// RPL-142: 작성·검수 Agent(harness-writer, independent-reviewer)를 발효된 모델 정책 밖의 모델·강도로 띄우면
// 실행 전에 거부한다. Claude Code PreToolUse(tool_name Agent 또는 옛 이름 Task)에서만 쓰인다.
//
// 한계(docs/contracts/model-policy.md의 "Agent 모델 가드" 절과 같다):
// - 역할은 subagent_type 이름으로만 안다. 일반 Agent에게 검수를 맡기면 역할을 몰라 막지 못한다.
// - 요청된 model·effort 값만 검사한다. 실제 적용된 모델과 실제 강도는 확인하지 못한다(UNKNOWN).
// - 별칭(opus 등)은 정책에 등록된 같은 family의 최신 version으로 푼다. 런타임이 더 새 모델로 풀면 어긋난다.
//   정확히 고정하려면 환경 변수 ANTHROPIC_DEFAULT_<이름>_MODEL 이나 정확한 모델 ID를 쓴다.
//
// 공개 코드에는 별칭과 모델 ID의 대응을 적지 않는다. 역할별 모델·등급 값도 적지 않는다(정책 파일에만 있다).
import fs from "node:fs";
import path from "node:path";
import {
  APPROVED_SHA_ENV, INSTALL_RECORD_FILE, TRUSTED_SOURCE_ENV, describeApproval, loadExecutionPolicy, readInstalledCapabilities,
  resolveApprovedSha, resolveExecutionPolicyPath, resolveModelSelection,
} from "./model-policy.mjs";

export const AGENT_TOOL_NAMES = Object.freeze(["Agent", "Task"]);
// subagent_type의 마지막 구간(콜론 뒤)을 정규화한 이름 -> 정책 역할.
export const AGENT_ROLE_BY_SUBAGENT = Object.freeze({
  "harness-writer": "writer",
  "independent-reviewer": "reviewer",
});
const ALIAS_FAMILIES = Object.freeze(["opus", "haiku", "sonnet", "fable"]);
const PROVIDER = "anthropic";
const MODE = "standard";

const present = value => typeof value === "string" && value.trim().length > 0;

// Claude Code(2.1.140+)는 subagent_type을 대소문자·구분자 무시로 맞춘다. 같은 규칙으로 비교한다:
// 마지막 비어 있지 않은 콜론 구간을 NFKC 정규화 → 소문자 → 영문·숫자 아닌 문자 제거.
// "independent-reviewer-helper"처럼 이름이 더 긴 Agent는 키가 달라 통과한다.
export function agentNameKey(raw) {
  const parts = String(raw).normalize("NFKC").split(":");
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const key = parts[i].toLowerCase().replace(/[^a-z0-9]/g, "");
    if (key !== "") return key;
  }
  return "";
}
const ROLE_BY_KEY = Object.freeze(Object.fromEntries(
  Object.entries(AGENT_ROLE_BY_SUBAGENT).map(([name, role]) => [agentNameKey(name), role]),
));

// 역할이 없는 Agent는 null(통과). 입력 형태가 이상하면 역할을 모르므로 null이다.
export function subagentRoleOf(toolName, toolInput) {
  if (!AGENT_TOOL_NAMES.includes(toolName)) return null;
  const raw = toolInput && typeof toolInput === "object" ? toolInput.subagent_type : undefined;
  if (typeof raw !== "string") return null;
  const key = agentNameKey(raw);
  return Object.hasOwn(ROLE_BY_KEY, key) ? ROLE_BY_KEY[key] : null;
}

// 값이 켜져 있는지(빈 값·0·false·no·off는 꺼짐).
const switchedOn = value => typeof value === "string" && value.trim() !== "" && !["0", "false", "no", "off"].includes(value.trim().toLowerCase());

// "5-5", "5", "5.1" 같은 version을 숫자 구간별로 비교한다. 숫자 구간은 숫자로, 나머지는 문자열로 비교한다.
function versionParts(version) {
  return String(version).split(/[.\-_]/).map(part => (/^\d+$/.test(part) ? Number(part) : part));
}
function compareVersions(a, b) {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const p = x[i];
    const q = y[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (typeof p === typeof q) {
      if (p < q) return -1;
      if (p > q) return 1;
      continue;
    }
    return typeof p === "number" ? 1 : -1;
  }
  return 0;
}

// 요청 model을 정확한 모델 ID로 푼다. 실패하면 { code }를 돌려준다.
function resolveRequestedModel(raw, policy, env) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") return { code: "MODEL_MISSING" };
  if (value.toLowerCase() === "inherit") return { code: "MODEL_INHERIT" };
  if (value.startsWith("claude-")) return { id: value };

  const alias = value.toLowerCase();
  if (!ALIAS_FAMILIES.includes(alias)) return { code: "MODEL_ALIAS_UNRESOLVED" };
  const fromEnv = typeof env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`] === "string"
    ? env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`].trim()
    : "";
  if (fromEnv !== "") {
    if (fromEnv.toLowerCase() === "inherit") return { code: "MODEL_INHERIT" };
    return { id: fromEnv };
  }

  const candidates = (Array.isArray(policy.models) ? policy.models : [])
    .filter(model => model && model.provider === PROVIDER && typeof model.family === "string"
      && model.family.toLowerCase() === alias && model.enabled === true)
    .sort((a, b) => compareVersions(b.version, a.version));
  if (candidates.length === 0) return { code: "MODEL_ALIAS_UNRESOLVED" };
  if (candidates.length > 1 && compareVersions(candidates[0].version, candidates[1].version) === 0) {
    return { code: "MODEL_ALIAS_AMBIGUOUS" };
  }
  return { id: candidates[0].id };
}

const deny = (code, reasons = []) => ({ status: "DENY", code, reasons });
const ALLOW = Object.freeze({ status: "ALLOW", code: "ALLOW", reasons: [] });

/**
 * 판정 한 번. role은 writer 또는 reviewer, toolInput은 Agent 호출의 tool_input이다.
 * options.load는 시험용 주입점이다(기본: loadExecutionPolicy). 판정 예외는 호출자가 거부로 바꾼다.
 */
export function judgeAgentModel({ role, toolInput, env = process.env, load = loadExecutionPolicy } = {}) {
  const input = toolInput && typeof toolInput === "object" ? toolInput : {};

  // 1) 정책을 전혀 쓰지 않는 환경은 기존 계약대로 통과한다: 정책 파일 없음 + 승인 SHA 없음 + 설치 기록 없음.
  // 강제 모델이 켜져 있으면 요청한 model·effort가 무시되므로 요청값을 검사해도 의미가 없다.
  if (switchedOn(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE)) return deny("SUBAGENT_MODEL_FORCED");

  const loaded = load(env);
  const execPath = resolveExecutionPolicyPath(env).path;
  const approved = resolveApprovedSha(env);
  const recordExists = fs.existsSync(path.join(path.dirname(execPath), INSTALL_RECORD_FILE));
  const shaSet = present(env[APPROVED_SHA_ENV]);
  // 신뢰 출처 변수가 있으면 정책을 쓰도록 설정된 것이다(Owner가 클라우드 환경에 설정한다. 저장소는 기본으로 설정하지 않는다).
  const trustedSourceSet = present(env[TRUSTED_SOURCE_ENV]);
  if (loaded.status === "POLICY_MISSING" && !recordExists && !shaSet && !trustedSourceSet && approved.error?.code === "INSTALL_SHA_MISSING") {
    return ALLOW;
  }

  // 2) 정책을 쓰도록 설정됐다면 발효된 정책이어야 한다.
  if (loaded.status !== "VALID") return deny(loaded.status);
  if (approved.error) return deny(approved.error.code);
  // 설치 커밋과 승인 SHA의 판정은 ohmyai models status의 approval_drift 함수를 그대로 쓴다.
  // 판정 불가(null)도 거부한다: 설정된 정책의 출처를 증명하지 못한 상태다(fail-closed).
  const drift = describeApproval(env, loaded.path).approval_drift;
  if (drift === true) return deny("APPROVAL_DRIFT");
  if (drift !== false) return deny("APPROVAL_UNKNOWN");

  // 3) 모델.
  const model = resolveRequestedModel(input.model, loaded.policy, env);
  if (model.code) return deny(model.code);

  // 4) 강도.
  const effort = typeof input.effort === "string" ? input.effort.trim() : "";
  if (effort === "") return deny("EFFORT_MISSING");
  if (effort.toLowerCase() === "inherit") return deny("EFFORT_INHERIT");

  // 5) 기존 resolveModelSelection을 그대로 쓴다. 설치된 runtime capabilities가 없으면 resolver가 RUNTIME_UNSUPPORTED로 막는다.
  const caps = readInstalledCapabilities(env);
  if (caps.state === "invalid") return deny("RUNTIME_CAPABILITIES_INVALID");
  const verdict = resolveModelSelection({
    policy: loaded.policy,
    role,
    requested: { provider: PROVIDER, model: model.id, effort, mode: MODE },
    runtimeCapabilities: caps.value,
  });
  if (verdict.status !== "ALLOW") return deny(verdict.code);
  return ALLOW;
}

const REASON_KO = Object.freeze({
  POLICY_MISSING: "모델 정책 파일이 없는데 정책을 쓰도록 설정돼 있습니다",
  POLICY_INVALID: "모델 정책 파일이 깨졌거나 검증에 실패했습니다",
  POLICY_NOT_APPROVED: "모델 정책이 승인된 상태(ACTIVE)가 아닙니다",
  APPROVAL_DRIFT: "설치된 정책의 커밋이 승인된 커밋과 다릅니다",
  APPROVAL_UNKNOWN: "설치된 정책이 승인된 커밋과 같은지 확인할 수 없습니다",
  SOURCE_INVALID: "승인 커밋 설정 파일을 읽을 수 없습니다",
  INSTALL_SHA_MISSING: "승인된 커밋 SHA가 설정되지 않았습니다",
  INSTALL_SHA_MISMATCH: "승인된 커밋 SHA 설정이 서로 다릅니다",
  MODEL_MISSING: "model 값이 없습니다",
  MODEL_INHERIT: "model 값이 inherit입니다. 상속된 모델은 확인할 수 없습니다",
  MODEL_ALIAS_UNRESOLVED: "model 별칭을 정책의 모델로 풀 수 없습니다",
  MODEL_ALIAS_AMBIGUOUS: "model 별칭이 같은 버전의 모델 둘 이상으로 풀려 하나로 정할 수 없습니다",
  EFFORT_MISSING: "effort 값이 없습니다(Agent의 effort 입력은 Claude Code 2.1.292 이상에서만 지원합니다. 이전 버전이면 두 역할 호출은 모두 거부됩니다)",
  SUBAGENT_MODEL_FORCED: "CLAUDE_CODE_SUBAGENT_MODEL_FORCE가 켜져 있어 요청한 model·effort가 무시됩니다",
  EFFORT_INHERIT: "effort 값이 inherit입니다. 상속된 강도는 확인할 수 없습니다",
  RUNTIME_CAPABILITIES_INVALID: "설치된 실행 환경 정보가 잘못됐습니다",
  GUARD_ERROR: "판정 중 내부 오류가 났습니다",
});
const ROLE_KO = Object.freeze({ writer: "작성(writer)", reviewer: "검수(reviewer)" });

// 거부 메시지: 무엇이·왜(코드)와 해결 명령만 쓴다. 정책 파일 내용은 쓰지 않는다.
export function denyMessage(role, code) {
  const reason = REASON_KO[code] ?? "정책 밖 모델·강도 요청입니다";
  const risk = role === "reviewer"
    ? "ohmyai models default --role reviewer --runtime claude --grade <등급>"
    : "ohmyai models default --role writer --runtime claude --risk <low|medium|high>";
  return `${ROLE_KO[role] ?? role} 역할 Agent 호출을 거부했습니다. 사유: ${reason} (코드: ${code}). `
    + `해결: \`${risk}\` 로 허용되는 값을 확인하고, Agent 호출의 model과 effort를 그 값으로 직접 지정하세요.`;
}

/**
 * PreToolUse 입력(hookEvent)을 보고 거부 출력 객체 또는 null(통과)을 돌려준다. 예외를 던지지 않는다.
 * 역할이 없는 Agent는 정책을 읽기 전에 통과한다. 역할이 있는 Agent의 판정 예외는 거부다.
 */
export function evaluateAgentModelGuard(hookEvent, env = process.env, options = {}) {
  let role = null;
  try {
    role = subagentRoleOf(hookEvent?.tool_name, hookEvent?.tool_input);
  } catch {
    return null;
  }
  if (role === null) return null;

  let verdict;
  try {
    verdict = judgeAgentModel({ role, toolInput: hookEvent.tool_input, env, load: options.load });
  } catch {
    verdict = deny("GUARD_ERROR");
  }
  if (verdict.status === "ALLOW") return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: denyMessage(role, verdict.code),
    },
  };
}
