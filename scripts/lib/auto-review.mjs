// RPL-541 S2: AUTO 독립 검수 보호 장치(오프라인 PoC).
// 원칙:
// - 기본은 MANUAL(기존 외부 독립 검수). AUTO 는 Owner 가 PR·Task·F4 범위를 명시 위임했을 때만 열린다.
// - 이 모듈은 네트워크·API Key·실제 모델 호출을 하지 않는다. 실제 호출은 호출자가 주입한 transport 가 한다(테스트는 가짜 transport).
// - 실행 전 가드가 모두 통과해야 transport 를 부른다. 하나라도 실패하면 호출하지 않는다(fail-closed).
// - 결과는 항상 advisory 다. 이 PoC 는 독립 검수 증거로 인정하지 않는다. 인정 조건은 evaluateEvidenceAcceptance 로만 계산한다(정책 파일은 바꾸지 않는다).
// - 병합 경계(merge-boundary)와 검수 증명 체계는 이 PoC 가 건드리지 않는다(RPL-401 에서 영수증은 제거됨).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// 보호 경로 판정 정본(RPL-541). 읽기 전용으로만 쓴다. merge-boundary.mjs 자체는 수정하지 않는다.
import { isOwnerConfirmPath, isBoundaryPath } from "./merge-boundary.mjs";

export const AUTO_REVIEW_ENV = "HARNESS_AUTO_REVIEW";
export const AUTO_REVIEW_MODES = Object.freeze(["MANUAL", "AUTO"]);
export const DEFAULT_AUTO_REVIEW_MODE = "MANUAL";

// 보호 경로 하한선(legacy). 정본 판정(isOwnerConfirmPath·isBoundaryPath)에 더해 항상 보호로 남긴다.
// 끝이 "/"면 디렉터리 접두사, "*"가 있으면 세그먼트 안에서만 매칭하는 글롭, 그 밖은 정확한 파일 경로다.
// scripts/lib/auto-review*.mjs 는 AUTO 가드 자신이다. 이 파일을 바꾸는 PR을 AUTO 로 검수하지 않는다(RPL-541 MINOR-1).
export const PROTECTED_AUTO_PATHS = Object.freeze([
  "scripts/ci/",
  ".github/workflows/",
  "config/review-policy.json",
  "scripts/test-git-rules-contract.mjs",
  "scripts/lib/auto-review*.mjs",
]);

function legacyMatch(p, entry) {
  if (entry.endsWith("/")) return p.startsWith(entry);
  if (entry.includes("*")) {
    const re = new RegExp("^" + entry.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
    return re.test(p);
  }
  return p === entry;
}

const SCOPES = Object.freeze(["PR", "TASK", "F4"]);
// 고정 HEAD 는 기존 계약과 같은 소문자 40자 전체 SHA 만 인정한다.
const FULL_SHA = /^[0-9a-f]{40}$/;

// 위임 범위 검증. 모드 해석(resolveAutoReviewMode)과 실행 가드(guardAutoReview)가 이 함수 하나만 쓴다(M-01).
// 반환: { ok, reason }. 빈 객체·필드 누락·알 수 없는 scope 는 모두 ok:false.
export function validateDelegation(d) {
  if (!d || typeof d !== "object") return { ok: false, reason: "위임 범위 없음" };
  if (!SCOPES.includes(d.scope)) return { ok: false, reason: "위임 scope 가 PR·TASK·F4 가 아님" };
  if (typeof d.id !== "string" || d.id.trim() === "") return { ok: false, reason: "위임 id 누락" };
  if (typeof d.owner !== "string" || d.owner.trim() === "") return { ok: false, reason: "위임 owner 누락" };
  return { ok: true, reason: `Owner 위임 범위 ${d.scope}:${d.id}` };
}

// 로컬(프로세스 내) 진행 중 키 집합. 동시 호출 중복 방지의 최소 구현이다.
// 프로세스 간·재시작 간 중복 방지는 Adapter 책임이다(docs/contracts/auto-review.md §4). Redis·DB·분산 락은 쓰지 않는다.
const localInFlight = new Set();

// 모드 해석. AUTO 는 환경 변수가 AUTO 이고, 위임 검증이 통과할 때만 성립한다. 그 밖은 MANUAL.
export function resolveAutoReviewMode(env = {}, delegation = null) {
  const raw = env?.[AUTO_REVIEW_ENV];
  const v = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (v === "" || !AUTO_REVIEW_MODES.includes(v)) {
    return { value: DEFAULT_AUTO_REVIEW_MODE, reason: v === "" ? "기본값(MANUAL)" : `알 수 없는 값(${raw})은 MANUAL 로 대체` };
  }
  if (v === "MANUAL") return { value: "MANUAL", reason: "명시 MANUAL" };
  const dv = validateDelegation(delegation);
  if (!dv.ok) return { value: DEFAULT_AUTO_REVIEW_MODE, reason: `${dv.reason} → MANUAL` };
  return { value: "AUTO", reason: dv.reason };
}

export const DEFAULT_REVIEW_POLICY_PATH = fileURLToPath(new URL("../../config/review-policy.json", import.meta.url));

// 정책 파일을 읽는다. 읽기 실패·JSON 형식 오류면 null 을 돌려준다(호출자는 null 을 fail-closed 로 처리한다).
// 이 함수는 파일 내용을 오류 메시지로 노출하지 않는다.
export function loadAutoReviewPolicy(policyPath = DEFAULT_REVIEW_POLICY_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(policyPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

let defaultPolicyCache;
function defaultPolicy() {
  if (defaultPolicyCache === undefined) defaultPolicyCache = loadAutoReviewPolicy();
  return defaultPolicyCache;
}

// 보호 경로 판정(정본). policy 를 생략하면 config/review-policy.json 을 쓴다. null·형식 오류면 모든 경로를 보호로 본다(fail-closed).
// 판정 순서: 비정규 경로 → legacy 하한선 → 정책의 isOwnerConfirmPath(대소문자 원형·소문자 모두).
// dry-run 리포트도 같은 판정을 쓰도록 export 한다(RPL-541 dry-run).
export function isProtectedAutoPath(p, policy = defaultPolicy()) {
  if (typeof p !== "string" || p === "") return true;
  // 절대 경로·상위 이동·역슬래시·빈 세그먼트는 정규화 없이 판정할 수 없으므로 보호로 본다.
  if (p.startsWith("/") || p.includes("\\") || p.split("/").some((s) => s === "" || s === "." || s === "..")) return true;
  // 원형과 소문자 모두에 하한 목록을 적용한다(RPL-541 MINOR-a). "Scripts/lib/Auto-Review.mjs" 같은 변형을 놓치지 않는다.
  const forms = [p, p.toLowerCase()];
  if (forms.some((f) => PROTECTED_AUTO_PATHS.some((x) => legacyMatch(f, x)))) return true;
  if (!policy || typeof policy !== "object") return true;
  return forms.some((f) => {
    if (isOwnerConfirmPath(f, policy)) return true;
    // 경계 판정(instructions·계약·스킬 등)도 보호와 같이 본다. 판정이 예외를 내면 보호로 본다(fail-closed).
    try {
      return isBoundaryPath(f, policy.delta) === true;
    } catch {
      return true;
    }
  });
}

// RPL-541 DESIGN: 참고용 CI AI 검수(라벨 경로)의 입력 허용 목록. 정본은 이 코드 상수다.
// 병합 보호·필수 독립 검수·AUTO 증거 인정과 다른 경계다(docs/contracts/auto-review.md §1). 목록을 넓히려면 시험과 계약을 같이 고친다.
export const ADVISORY_ALLOWED_PATHS = Object.freeze([
  "scripts/test-design-agent.mjs",
  "scripts/test-design-agent-content.mjs",
  "scripts/test-design-agent-copy.mjs",
  "scripts/test-design-agent-craft.mjs",
  "scripts/test-design-agent-defects.mjs",
  "scripts/test-design-agent-expert.mjs",
  "scripts/test-design-agent-external.mjs",
  "scripts/test-design-agent-knowledge.mjs",
  "scripts/test-design-agent-link.mjs",
  "scripts/test-design-agent-plan.mjs",
  "scripts/test-design-agent-required.mjs",
  "scripts/test-design-agent-truth.mjs",
]);
const ADVISORY_ALLOWED_SET = new Set(ADVISORY_ALLOWED_PATHS);

// 참고 검수 입력 차단 판정. true 면 차단(BLOCKED)이다. 기존 isProtectedAutoPath 를 바꾸지 않고, 그 결과를 한 번 더 좁히기만 한다.
// isProtectedAutoPath 가 false 면 false. true 여도 아래를 모두 만족할 때만 false(허용)다.
//   (1) 경로가 허용 목록과 글자 하나 다르지 않게 같다(글롭·접두어·대소문자 변형 금지)
//   (2) 정책이 정상 객체다  (3) isOwnerConfirmPath 가 false 다. 예외가 나면 차단(fail-closed).
// policy 를 생략하면 기본 정책, null 이면 차단이다.
export function isAdvisoryBlockedPath(p, policy = defaultPolicy()) {
  if (!isProtectedAutoPath(p, policy)) return false;
  if (typeof p !== "string" || !ADVISORY_ALLOWED_SET.has(p)) return true;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return true;
  try {
    // 정책 owner_confirm_paths 에 파일(또는 글롭)이 직접 적혀 있으면 차단한다. isOwnerConfirmPath 는 테스트 글롭(owner_confirm_test_globs)에 든 파일을 예외로 빼므로, 명시 등록을 따로 본다.
    const listed = policy.delta?.owner_confirm_paths;
    if (!Array.isArray(listed) || listed.some((g) => typeof g !== "string" || globOf(g).test(p))) return true;
    return isOwnerConfirmPath(p, policy) !== false;
  } catch {
    return true;
  }
}
// merge-boundary.mjs 의 globToRe 와 같은 뜻(** 는 여러 세그먼트, * 는 한 세그먼트). 그 모듈은 이 함수를 내보내지 않으므로 여기에 같은 규칙을 둔다.
const globOf = (glob) => new RegExp(`^${glob.split("**").map((part) => part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*")}$`);

// 실행 전 가드. 반환: { run, reason, blocked: [사유...] }. 모든 조건을 다 본 뒤 결정한다(사유를 빠뜨리지 않기 위해).
export function guardAutoReview(input = {}) {
  const blocked = [];
  if (input.mode !== "AUTO") blocked.push("모드가 AUTO 가 아님(MANUAL)");
  const dv = validateDelegation(input.delegation);
  if (!dv.ok) blocked.push(`위임 검증 실패: ${dv.reason}`);
  const head = input.headSha;
  if (typeof head !== "string" || !FULL_SHA.test(head) || head !== input.expectedHeadSha) blocked.push("고정 HEAD 불일치·형식 오류 또는 확인 불가(소문자 40자 전체 SHA 필요)");
  const paths = Array.isArray(input.changedPaths) ? input.changedPaths : [];
  if (paths.length === 0 || paths.some((p) => typeof p !== "string" || p === "")) blocked.push("변경 파일 확인 불가");
  const prot = paths.filter((p) => isProtectedAutoPath(p, input.policy));
  if (prot.length > 0) blocked.push(`보호 경로 포함(AUTO 불가): ${prot.slice(0, 3).join(", ")}`);
  if (!input.writerId || !input.reviewerId || input.writerId === input.reviewerId) blocked.push("Reviewer 가 Writer 와 같거나 식별 불가(독립성)");
  // 키 상태를 알 수 없으면 차단한다(M-02). 호출자가 준 진행 키 목록이 배열이 아니거나 dedupeKey 가 없으면 판정 불가다.
  if (typeof input.dedupeKey !== "string" || input.dedupeKey === "") blocked.push("중복 검사 키 없음(판정 불가)");
  if (!Array.isArray(input.inFlightKeys)) blocked.push("진행 중 키 상태 확인 불가(판정 불가)");
  else if (input.inFlightKeys.includes(input.dedupeKey)) blocked.push("같은 검수 키가 진행 중(중복 실행 방지)");
  if (typeof input.dedupeKey === "string" && localInFlight.has(input.dedupeKey)) blocked.push("같은 검수 키가 이 프로세스에서 진행 중(중복 실행 방지)");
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
  // 키 선점은 await 전에 동기적으로 한다. 같은 키의 두 번째 호출은 위 가드에서 막힌다(M-02). 성공·실패 모두 finally 에서 해제한다.
  localInFlight.add(input.dedupeKey);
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
  } finally {
    localInFlight.delete(input.dedupeKey);
  }
}

// 향후 독립 검수 증거 인정 조건. PoC 에서는 riskGradeApproved 가 false 라 항상 인정하지 않는다.
// 조건: 관측 모델·강도(runtime_observed), 고정 HEAD 결속, Writer 와 다른 주체, 예산·중복 방지 증거, 승인된 위험 등급.
// UNKNOWN 문자열은 관측 증거가 아니다(빈 값과 같이 누락으로 본다).
// 이 함수는 "미래 적격성 계산"이다. 현재 PoC 결과의 인정은 아래 CURRENT_ADVISORY_STATUS 로 고정되며 이 함수로 바꾸지 않는다.
export const CURRENT_ADVISORY_STATUS = "ADVISORY_NOT_ACCEPTED";
const isObserved = (v) => typeof v === "string" && v.trim() !== "" && v.trim().toUpperCase() !== "UNKNOWN";

export function evaluateEvidenceAcceptance(evidence = {}, { riskGradeApproved = false } = {}) {
  const missing = [];
  if (!isObserved(evidence.observedModel)) missing.push("runtime_observed_model");
  if (!isObserved(evidence.observedReasoning)) missing.push("runtime_observed_reasoning");
  if (typeof evidence.headSha !== "string" || evidence.headSha === "") missing.push("pinned_head");
  if (!evidence.writerId || !evidence.reviewerId || evidence.writerId === evidence.reviewerId) missing.push("independent_reviewer");
  if (evidence.budgetEvidence !== true) missing.push("budget_evidence");
  if (evidence.dedupeEvidence !== true) missing.push("dedupe_evidence");
  if (riskGradeApproved !== true) missing.push("approved_risk_grade");
  return { accepted: missing.length === 0, missing };
}
