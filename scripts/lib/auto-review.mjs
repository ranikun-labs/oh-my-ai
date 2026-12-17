// RPL-541 S2: AUTO 독립 검수 보호 장치(오프라인 PoC).
// 원칙:
// - 기본은 MANUAL(기존 외부 독립 검수). AUTO 는 Owner 가 PR·Task·F4 범위를 명시 위임했을 때만 열린다.
// - 이 모듈은 네트워크·API Key·실제 모델 호출을 하지 않는다. 실제 호출은 호출자가 주입한 transport 가 한다(테스트는 가짜 transport).
// - 실행 전 가드가 모두 통과해야 transport 를 부른다. 하나라도 실패하면 호출하지 않는다(fail-closed).
// - 결과는 항상 advisory 다. 이 PoC 는 독립 검수 증거로 인정하지 않는다. 인정 조건은 evaluateEvidenceAcceptance 로만 계산한다(정책 파일은 바꾸지 않는다).
// - 외부 검수 인정 조건(externalCoverProblem)과 Review Receipt 는 건드리지 않는다.

export const AUTO_REVIEW_ENV = "HARNESS_AUTO_REVIEW";
export const AUTO_REVIEW_MODES = Object.freeze(["MANUAL", "AUTO"]);
export const DEFAULT_AUTO_REVIEW_MODE = "MANUAL";

// 보호 경로: AUTO 검수 대상으로 열리지 않는다(Owner Gate·게이트 규칙 파일). 접두사(디렉터리)·정확한 파일 모두 이 목록으로 막는다.
export const PROTECTED_AUTO_PATHS = Object.freeze([
  "scripts/ci/",
  ".github/workflows/",
  "config/review-policy.json",
  "scripts/test-git-rules-contract.mjs",
]);

const SCOPES = Object.freeze(["PR", "TASK", "F4"]);

// 모드 해석. AUTO 는 환경 변수가 AUTO 이고, 위임 범위(scope·id·owner)가 모두 있을 때만 성립한다. 그 밖은 MANUAL.
export function resolveAutoReviewMode(env = {}, delegation = null) {
  const raw = env?.[AUTO_REVIEW_ENV];
  const v = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (v === "" || !AUTO_REVIEW_MODES.includes(v)) {
    return { value: DEFAULT_AUTO_REVIEW_MODE, reason: v === "" ? "기본값(MANUAL)" : `알 수 없는 값(${raw})은 MANUAL 로 대체` };
  }
  if (v === "MANUAL") return { value: "MANUAL", reason: "명시 MANUAL" };
  const d = delegation ?? {};
  const ok = SCOPES.includes(d.scope) && typeof d.id === "string" && d.id !== "" && typeof d.owner === "string" && d.owner !== "";
  if (!ok) return { value: DEFAULT_AUTO_REVIEW_MODE, reason: "위임 범위(scope·id·owner)가 없어 MANUAL" };
  return { value: "AUTO", reason: `Owner 위임 범위 ${d.scope}:${d.id}` };
}

function isProtected(p) {
  return PROTECTED_AUTO_PATHS.some((x) => (x.endsWith("/") ? p.startsWith(x) : p === x));
}

// 실행 전 가드. 반환: { run, reason, blocked: [사유...] }. 모든 조건을 다 본 뒤 결정한다(사유를 빠뜨리지 않기 위해).
export function guardAutoReview(input = {}) {
  const blocked = [];
  if (input.mode !== "AUTO") blocked.push("모드가 AUTO 가 아님(MANUAL)");
  if (!input.delegation) blocked.push("Owner 위임 범위 없음");
  const head = input.headSha;
  if (typeof head !== "string" || head === "" || head !== input.expectedHeadSha) blocked.push("고정 HEAD 불일치 또는 확인 불가");
  const paths = Array.isArray(input.changedPaths) ? input.changedPaths : [];
  if (paths.length === 0 || paths.some((p) => typeof p !== "string" || p === "")) blocked.push("변경 파일 확인 불가");
  const prot = paths.filter(isProtected);
  if (prot.length > 0) blocked.push(`보호 경로 포함(AUTO 불가): ${prot.slice(0, 3).join(", ")}`);
  if (!input.writerId || !input.reviewerId || input.writerId === input.reviewerId) blocked.push("Reviewer 가 Writer 와 같거나 식별 불가(독립성)");
  if (Array.isArray(input.inFlightKeys) && input.inFlightKeys.includes(input.dedupeKey)) blocked.push("같은 검수 키가 진행 중(중복 실행 방지)");
  const b = input.budget ?? {};
  if (!(Number.isFinite(b.used) && Number.isFinite(b.limit)) || b.used >= b.limit) blocked.push("API 예산 상한 도달 또는 확인 불가");
  return blocked.length === 0
    ? { run: true, reason: "가드 통과", blocked }
    : { run: false, reason: blocked[0], blocked };
}

// 실행. 가드가 막으면 transport 를 부르지 않는다. transport 는 주입받는다(실제 API 호출은 이 모듈 밖).
// 결과는 항상 advisory: true. 실패는 PASS 가 아니고 failureKind 로 분류한다(API·사용량 실패는 결함 반복 횟수와 따로 센다).
export async function runAutoReview({ transport, ...input }) {
  const g = guardAutoReview(input);
  if (!g.run) {
    return { status: "BLOCKED", advisory: true, reason: g.reason, blocked: g.blocked, transportCalls: 0 };
  }
  const req = { headSha: input.headSha, scope: input.delegation, changedPaths: input.changedPaths };
  try {
    const res = await transport(req);
    return {
      status: "COMPLETED",
      advisory: true,
      headSha: input.headSha,
      transportCalls: 1,
      evidence: {
        requestedModel: res?.model ?? null,
        // 관측 모델은 런타임이 확인한 값만 쓴다. 응답에 없으면 null(UNKNOWN)로 둔다.
        observedModel: res?.observedModel ?? null,
        writerId: input.writerId,
        reviewerId: input.reviewerId,
      },
      findings: res?.text ?? "",
    };
  } catch (e) {
    return {
      status: "ERROR",
      advisory: true,
      headSha: input.headSha,
      transportCalls: 1,
      failureKind: "API_OR_USAGE",
      reason: `transport 실패: ${String(e?.message ?? e).split("\n")[0]}`,
    };
  }
}

// 향후 독립 검수 증거 인정 조건. PoC 에서는 riskGradeApproved 가 false 라 항상 인정하지 않는다.
// 조건: 관측 모델·강도(runtime_observed), 고정 HEAD 결속, Writer 와 다른 주체, 예산·중복 방지 증거, 승인된 위험 등급.
export function evaluateEvidenceAcceptance(evidence = {}, { riskGradeApproved = false } = {}) {
  const missing = [];
  if (typeof evidence.observedModel !== "string" || evidence.observedModel === "") missing.push("runtime_observed_model");
  if (typeof evidence.observedReasoning !== "string" || evidence.observedReasoning === "") missing.push("runtime_observed_reasoning");
  if (typeof evidence.headSha !== "string" || evidence.headSha === "") missing.push("pinned_head");
  if (!evidence.writerId || !evidence.reviewerId || evidence.writerId === evidence.reviewerId) missing.push("independent_reviewer");
  if (evidence.budgetEvidence !== true) missing.push("budget_evidence");
  if (evidence.dedupeEvidence !== true) missing.push("dedupe_evidence");
  if (riskGradeApproved !== true) missing.push("approved_risk_grade");
  return { accepted: missing.length === 0, missing };
}
