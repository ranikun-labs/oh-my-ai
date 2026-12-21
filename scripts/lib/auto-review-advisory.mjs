// RPL-541 A안: AUTO 검수 결과를 advisory 기록으로 만든다(순수 함수, 네트워크·파일 쓰기 없음).
// 원칙:
// - 이 기록은 병합 자격을 만들지 않는다. mergeEligible 은 항상 false 다.
// - 증거 검증은 auto-review.mjs 의 evaluateEvidenceAcceptance 를 재사용한다(모델·강도·독립성·고정 HEAD·예산·중복 방지).
// - approved_risk_grade 는 Owner 가 따로 승인하는 항목이라 이 기록에서는 항상 누락이다. 누락 목록(missing)에는 넣지 않고 riskGradeApproved:false 로 따로 적는다.
// - 런타임 관측 값(observedModel·observedReasoning)은 검수 응답(parsed)에서만 온다. 호출자가 준 증거 필드로 바꿀 수 없다.
// - 결과 disposition: ADVISORY_ONLY 는 모든 증거가 충족되고 low·standard 이며 보호 경로가 없을 때만이다. 그 밖은 MANUAL_REQUIRED(fail-closed).
// - 정책 파일·신뢰 루트·병합 가드·Review Receipt 는 읽기만 하고 바꾸지 않는다.
import { CURRENT_ADVISORY_STATUS, evaluateEvidenceAcceptance, isProtectedAutoPath, validateDelegation } from "./auto-review.mjs";

const FULL_SHA = /^[0-9a-f]{40}$/;
// 저장소 이름은 경로 조각으로도 쓰이므로 엄격히 제한한다("..", 앞의 ".", 슬래시 금지).
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const ELIGIBLE_GRADES = Object.freeze(["low", "standard"]);
const SECRET_KEY_NAME = /api[_-]?key|secret|token|password/i;

// 중첩 객체·배열까지 재귀로 비밀값 필드명을 찾는다. 반환: 첫 번째 경로 문자열(값은 반환하지 않는다) 또는 null.
export function findSecretKeyPath(value, path = "$") {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findSecretKeyPath(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) {
      if (SECRET_KEY_NAME.test(k)) return `${path}.${k}`;
      const hit = findSecretKeyPath(value[k], `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

export function isValidRepo(repo) {
  return typeof repo === "string" && REPO.test(repo) && !repo.includes("..");
}

export function buildAdvisoryRecord(input = {}) {
  const reasons = [];
  const repo = isValidRepo(input.repo) ? input.repo : null;
  const pr = Number.isInteger(input.pr) && input.pr > 0 ? input.pr : null;
  const headSha = typeof input.headSha === "string" && FULL_SHA.test(input.headSha) ? input.headSha : null;
  const runId = typeof input.runId === "string" && input.runId.trim() !== "" ? input.runId.trim() : null;
  const dedupeKey = repo && pr && headSha && runId ? `${repo}#${pr}@${headSha}:${runId}` : null;
  if (!dedupeKey) reasons.push("저장소·PR·고정 HEAD·실행 ID 중 확인 불가한 값이 있다");

  const grade = typeof input.grade === "string" ? input.grade : null;
  if (!ELIGIBLE_GRADES.includes(grade)) reasons.push(`등급 ${grade ?? "없음"} 은 인정 범위 밖이다(low·standard 만 검토, high·gate 는 수동)`);

  const changed = Array.isArray(input.changedPaths) ? input.changedPaths : [];
  if (changed.length === 0 || changed.some((p) => typeof p !== "string" || p === "")) reasons.push("변경 파일 확인 불가");
  const protectedPaths = changed.filter((p) => isProtectedAutoPath(p));
  if (protectedPaths.length > 0) reasons.push(`보호 경로 포함(인정 범위 제외): ${protectedPaths.slice(0, 3).join(", ")}`);

  const d = validateDelegation(input.delegation);
  if (!d.ok) reasons.push(`위임 검증 실패: ${d.reason}`);

  const parsed = input.parsed && typeof input.parsed === "object" ? input.parsed : {};
  if (parsed.status !== "OK") reasons.push("검수 응답 검증 실패(ERROR)");
  if (parsed.verdict !== "MERGE_READY") reasons.push(`검수 판정이 MERGE_READY 가 아니다(${parsed.verdict ?? "없음"})`);
  if (parsed.status === "OK" && Array.isArray(parsed.reviewedFiles)) {
    const reviewed = new Set(parsed.reviewedFiles);
    const expected = new Set(changed);
    if (reviewed.size !== expected.size || [...reviewed].some((f) => !expected.has(f))) reasons.push("검수한 파일 목록이 실제 변경 파일과 다르다");
  }

  const ev = input.evidence && typeof input.evidence === "object" ? input.evidence : {};
  if (headSha && ev.headSha !== headSha) reasons.push("증거의 고정 HEAD 가 검수 HEAD 와 다르다");

  const acceptance = evaluateEvidenceAcceptance(
    {
      observedModel: parsed.model ?? null,
      observedReasoning: parsed.effortObserved ?? null,
      headSha: ev.headSha ?? null,
      writerId: ev.writerId,
      reviewerId: ev.reviewerId,
      budgetEvidence: ev.budgetEvidence === true,
      dedupeEvidence: ev.dedupeEvidence === true,
    },
    { riskGradeApproved: false },
  );
  const missing = acceptance.missing.filter((k) => k !== "approved_risk_grade");
  if (missing.length > 0) reasons.push(`증거 부족(수동 처리): ${missing.join(", ")}`);

  const disposition = reasons.length === 0 && dedupeKey ? "ADVISORY_ONLY" : "MANUAL_REQUIRED";
  return {
    kind: "auto-review-advisory",
    advisory: true,
    status: CURRENT_ADVISORY_STATUS,
    disposition,
    reasons,
    missing,
    riskGradeApproved: false,
    repo,
    pr,
    headSha,
    runId,
    runUrl: typeof input.runUrl === "string" && input.runUrl !== "" ? input.runUrl : null,
    grade,
    verdict: parsed.verdict ?? null,
    counts: parsed.counts ?? null,
    observedModel: parsed.model ?? null,
    observedReasoning: parsed.effortObserved ?? null,
    dedupeKey,
    // 병합 자격은 이 기록에서 만들지 않는다. 항상 false.
    mergeEligible: false,
  };
}
