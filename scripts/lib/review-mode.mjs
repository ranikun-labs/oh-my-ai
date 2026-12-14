// RPL-511: 검수 실행 모드(INTERNAL | EXTERNAL | ADAPTIVE) 해석.
// 검수 "등급"(low·standard·high·gate·expert)과는 별개 축이다. 등급은 위험의 크기, 모드는 어느 검수자를 쓸지다.
//
// 원칙:
// - 외부 검수 인정 조건은 review-receipt.mjs 의 외부 영수증 규칙을 그대로 가져다 쓴다(경계 파일·허용 등급·ADVISORY·통합 브랜치).
//   이 파일은 그 규칙을 복제·완화하지 않는다. 판정 로직은 읽기만 한다.
// - EXTERNAL 을 골라도 정책상 외부가 인정되지 않으면 INTERNAL 로 강등하고, 이유를 반환한다.
// - ADAPTIVE 는 결정적 규칙으로 추천만 한다. 외부 AI 를 자동 호출하지 않고, 최종 선택은 Owner 몫이다(owner_choice_required).
// - 입력(변경 파일·base·신호)은 호출자가 넘긴다. 이 모듈은 git·네트워크·외부 AI 를 호출하지 않는다.
import { DEFAULT_POLICY_PATH, isBoundaryPath, loadActiveBranchPolicy, unknownEffortAllowedFor, BASE_REF } from "./review-receipt.mjs";

export const REVIEW_MODES = Object.freeze(["INTERNAL", "EXTERNAL", "ADAPTIVE"]);
export const DEFAULT_REVIEW_MODE = "INTERNAL";
export const REVIEW_MODE_ENV = "HARNESS_REVIEW_MODE";
// ADAPTIVE 가 외부를 추천하는 반복 실패 횟수(같은 PR 의 지적이 이 횟수 이상 반복되면 새 관점을 권한다).
export const REPEATED_FAILURE_THRESHOLD = 2;

// 환경 변수 값을 모드로 바꾼다. 없거나 빈 값이면 기본값(default). 알 수 없는 값은 INTERNAL 로 떨어지고 경고를 남긴다(fail-safe: 외부로 넓히지 않는다).
export function resolveReviewMode(env = process.env) {
  const raw = env[REVIEW_MODE_ENV];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { value: DEFAULT_REVIEW_MODE, source: "default", warnings: [] };
  }
  const v = String(raw).trim().toUpperCase();
  if (REVIEW_MODES.includes(v)) return { value: v, source: "env", warnings: [] };
  return {
    value: DEFAULT_REVIEW_MODE,
    source: "invalid",
    warnings: [`${REVIEW_MODE_ENV}=${JSON.stringify(raw)}은(는) 허용되지 않습니다(허용: ${REVIEW_MODES.join("|")}) → ${DEFAULT_REVIEW_MODE} 사용`],
  };
}

// 이 PR 을 외부 검수로 받을 수 있는지. 외부 영수증 판정(externalCover)과 같은 조건을 같은 순서로 본다.
// 반환: { ok, reason }. reason 은 사람이 읽는 사유(강등 시 출력).
export function externalEligibility({ grade, repo, base, changedPaths, policy, branchPolicy = null }) {
  // 변경 파일 확인: 없거나 모호하면 외부 인정 불가(fail-closed).
  if (!Array.isArray(changedPaths) || changedPaths.length === 0
    || changedPaths.some((f) => typeof f !== "string" || f === "" || f.startsWith("/") || f.split("/").includes(".."))) {
    return { ok: false, reason: `변경 파일을 확인할 수 없어 외부 검수 불가(${BASE_REF} 기준 변경 목록 필요, fail-closed)` };
  }
  const boundary = changedPaths.filter((f) => isBoundaryPath(f, policy.delta));
  if (boundary.length > 0) {
    return { ok: false, reason: `안전 경계 파일이 바뀌어 외부 검수 불가(${boundary.slice(0, 3).join(", ")})` };
  }
  const bp = branchPolicy ?? loadActiveBranchPolicy(DEFAULT_POLICY_PATH);
  const allowed = bp?.externalReview?.allowedGrades ?? [];
  if (!allowed.includes(grade)) {
    return { ok: false, reason: `등급 ${grade}은(는) 외부 검수 허용 등급 밖(허용: ${allowed.join("·") || "없음"})` };
  }
  if (!unknownEffortAllowedFor(repo, base, grade, bp)) {
    return { ok: false, reason: `base(${base ?? "알 수 없음"})가 통합 브랜치가 아니거나 등급 증거 모드가 STRICT 라 외부 검수 불가` };
  }
  return { ok: true, reason: "외부 검수 인정 조건 충족" };
}

// 모드별 검수 경로를 정한다.
// signals (ADAPTIVE 추천에만 쓴다. 호출자가 실제로 관측한 값만 넘긴다. 값이 없거나 형식이 틀리면 신호 없음으로 본다):
//   usageLimited: 내부 검수자가 사용 한도에 걸렸는가 (boolean)
//   reviewerConflict: 독립 검수자 판정이 서로 충돌하는가 (boolean)
//   repeatedFailures: 같은 PR 에서 연속으로 지적이 남은 라운드 수 (number)
// 반환:
//   requested: 입력 모드, route: 실제 경로(INTERNAL|EXTERNAL, ADAPTIVE 이면 null),
//   recommendation: 결정적 추천(INTERNAL|EXTERNAL), downgraded: EXTERNAL 요청이 강등됐는가,
//   owner_choice_required: ADAPTIVE 면 true, auto_external_call: 항상 false, reasons: 사유 목록.
export function decideReviewRoute({ mode, grade, repo, base, changedPaths, signals = {}, policy, branchPolicy = null }) {
  const requested = REVIEW_MODES.includes(mode) ? mode : DEFAULT_REVIEW_MODE;
  const elig = externalEligibility({ grade, repo, base, changedPaths, policy, branchPolicy });
  const base_out = { requested, auto_external_call: false, external_eligible: elig.ok };

  if (requested === "INTERNAL") {
    return { ...base_out, route: "INTERNAL", recommendation: "INTERNAL", downgraded: false, owner_choice_required: false, reasons: ["내부 독립 검수(기본)"] };
  }

  if (requested === "EXTERNAL") {
    if (elig.ok) {
      return { ...base_out, route: "EXTERNAL", recommendation: "EXTERNAL", downgraded: false, owner_choice_required: false, reasons: ["외부 검수 선택: 인정 조건 충족"] };
    }
    return { ...base_out, route: "INTERNAL", recommendation: "INTERNAL", downgraded: true, owner_choice_required: false, reasons: [`외부 검수 요청을 내부 검수로 강등: ${elig.reason}`] };
  }

  // ADAPTIVE: 외부 인정 불가면 INTERNAL. 가능하면 신호로 추천한다. 최종 경로는 Owner 가 정한다(route null).
  const s = signals ?? {};
  const usageLimited = s.usageLimited === true;
  const conflict = s.reviewerConflict === true;
  const failures = typeof s.repeatedFailures === "number" && Number.isFinite(s.repeatedFailures) ? s.repeatedFailures : 0;
  if (!elig.ok) {
    return { ...base_out, route: null, recommendation: "INTERNAL", downgraded: false, owner_choice_required: true, reasons: [`외부 검수 불가: ${elig.reason}`] };
  }
  if (usageLimited) {
    return { ...base_out, route: null, recommendation: "EXTERNAL", downgraded: false, owner_choice_required: true, reasons: ["내부 검수자 사용 한도 도달 → 대체 경로(외부) 추천"] };
  }
  if (conflict) {
    return { ...base_out, route: null, recommendation: "EXTERNAL", downgraded: false, owner_choice_required: true, reasons: ["독립 검수자 판단 충돌 → 제3 의견(외부) 추천"] };
  }
  if (failures >= REPEATED_FAILURE_THRESHOLD) {
    return { ...base_out, route: null, recommendation: "EXTERNAL", downgraded: false, owner_choice_required: true, reasons: [`같은 PR 지적 ${failures}회 반복 → 새 관점(외부) 추천`] };
  }
  return { ...base_out, route: null, recommendation: "INTERNAL", downgraded: false, owner_choice_required: true, reasons: ["특이 신호 없음 → 기존 내부 검수 유지 추천"] };
}
