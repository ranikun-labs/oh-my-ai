// RPL-544 P1: 저장된 검수 기록 재평가(replay) 도구. 읽기 전용이다.
// 각 기록을 (1) 현행 checkReceipt 와 (2) P2 후보 규칙으로 둘 다 평가해 차이를 분류한다.
// P2 후보 규칙: 관측 강도(effective) UNKNOWN 만으로는 차단하지 않는다. 대신 "요청 강도"를 정책 대조에 쓴다.
//   요청 모델·요청 강도 적격성, 독립성, 판정, HEAD, 등급 하향, Delta 규칙은 현행과 같다(같은 checkReceipt 를 그대로 쓴다).
//   요청 강도를 판단할 수 없으면(형식 밖·UNKNOWN) 후보 규칙도 적용하지 않는다(자동 적격 처리 금지).
//   외부 검수 기록은 대상이 아니다(현행 외부 규칙 그대로).
// 이 규칙은 이 파일 안에서만 쓴다. 병합 경로(verifyReviewReceipt·병합 가드·pr-finish)에 연결하지 않는다.
// 오프라인 사실만 쓴다: 파일 쓰기·GitHub 호출 없음. PR 실제 HEAD·base·CI·Owner 승인은 확인하지 않으므로 UNKNOWN(오프라인)이다.
import fs from "node:fs";
import path from "node:path";
import { EFFORT_LEVELS } from "./model-policy.mjs";
import { checkReceipt, buildCheckContext, effortFields, requestedEligibilityApplies, EFFORT_UNKNOWN, EXTERNAL_PROVIDER, RECEIPT_REASON, EVIDENCE_PATH } from "./review-receipt.mjs";

export const OFFLINE_UNKNOWN = "UNKNOWN(오프라인)";
// 과거 예외 병합 기록. 재평가 결과와 무관하게 "정상 검수 완료"로 표기하지 않는다.
export const HISTORICAL_EXCEPTION_PRS = Object.freeze([490, 491]);

// R2 M-01: 후보 판정은 기록 사본을 만들지 않는다(요청 강도를 관측 필드에 넣어 runtime_observed 처럼 보이게 하지 않는다).
// 대신 checkReceipt 에 eligibilityEffort:"requested" 를 넘겨, 관측 UNKNOWN 인 현재 기록·Delta 기준 full 의 검수자 판정에만 요청 강도를 쓴다.
// 관측 강도는 출력에서 그대로 UNKNOWN 이다. 후보 결과 basis 는 "requested-eligibility"(요청 적격성) 또는 "current"(현행과 같은 판정)다.
export { requestedEligibilityApplies };

// 분류: a(이전 차단 → 신규 허용), b(이전 허용 → 신규 차단), same-allow, same-block.
// intended: a 이면서 현행 차단 사유가 증거 부족(강도 미확인)이고 관측 강도가 UNKNOWN 인 내부 기록일 때만 참.
// weakening: a 인데 intended 가 아니면 안전 경계 약화 의심 사유를 남긴다(독립성·HEAD·MAJOR·판정 등 다른 사유의 차단이 풀림).
export function classifyReplay(receipt, current, candidate) {
  if (current.ok && candidate.ok) return { category: "same-allow", intended: false, weakening: [] };
  if (!current.ok && !candidate.ok) return { category: "same-block", intended: false, weakening: [] };
  if (current.ok && !candidate.ok) return { category: "b", intended: false, weakening: [] };
  const unknownInternal = receipt?.reviewer_provider !== EXTERNAL_PROVIDER && effortFields(receipt ?? {}).effective === EFFORT_UNKNOWN;
  const intended = current.reason === RECEIPT_REASON.evidence && unknownInternal;
  const weakening = intended ? [] : [`증거 부족 외 사유(${current.reason ?? "알 수 없음"})의 차단이 후보 규칙에서 풀림: ${current.message ?? ""}`];
  return { category: "a", intended, weakening };
}

const brief = (r) => (r.ok ? { ok: true, evidence: r.evidence ?? null } : { ok: false, reason: r.reason, message: r.message });

// entries: [{ receipt, ctx?, expect?, file?, loadError? }]. expect 가 없으면 기록 자신의 repo·pr·head_sha(오프라인 기준).
export function replayReceipts({ entries, policy, privatePolicy = null, branchPolicy = null }) {
  const items = [];
  for (const e of entries) {
    const r = e.receipt;
    if (e.loadError || !r) {
      items.push({ file: e.file ?? null, pr: r?.pr ?? null, error: e.loadError ?? "기록 없음", category: "error", intended: false, weakening: [] });
      continue;
    }
    const expect = e.expect ?? { repo: r.repo, pr: r.pr, sha: r.head_sha };
    const opts = { repo: expect.repo, branchPolicy };
    const ctx = e.ctx ?? null;
    let current;
    let candidate;
    try {
      current = brief(checkReceipt(r, expect, policy, privatePolicy, ctx, opts));
      const usesRequested = requestedEligibilityApplies(r)
        || (r.review_kind === "delta" && Array.isArray(ctx?.fulls) && ctx.fulls.some(requestedEligibilityApplies));
      candidate = brief(checkReceipt(r, expect, policy, privatePolicy, ctx, { ...opts, eligibilityEffort: "requested" }));
      candidate.basis = usesRequested ? "requested-eligibility" : "current";
      // 요청 적격성으로 통과한 결과에 관측 증거 라벨이 붙지 않게 한다(관측은 UNKNOWN 그대로).
      if (candidate.ok && usesRequested && candidate.evidence !== EVIDENCE_PATH.unknownAdvisory) candidate.evidence = EVIDENCE_PATH.unknownNoCondition;
    } catch (err) {
      items.push({ file: e.file ?? null, pr: r.pr, error: err.message, category: "error", intended: false, weakening: [] });
      continue;
    }
    const c = classifyReplay(r, current, candidate);
    items.push({
      file: e.file ?? null, pr: r.pr, head_sha: r.head_sha, grade: r.grade, provider: r.reviewer_provider ?? "claude",
      observedEffort: effortFields(r).effective, requestedEffort: effortFields(r).requested ?? null,
      current, candidate, ...c,
      historicalException: HISTORICAL_EXCEPTION_PRS.includes(r.pr),
      offline: { head: e.expect ? "fixture" : OFFLINE_UNKNOWN, base: OFFLINE_UNKNOWN, ci: OFFLINE_UNKNOWN, ownerApproval: OFFLINE_UNKNOWN },
    });
  }
  const count = (k) => items.filter((i) => i.category === k).length;
  return {
    items,
    summary: {
      total: items.length, a: count("a"), b: count("b"), sameAllow: count("same-allow"), sameBlock: count("same-block"), error: count("error"),
      intended: items.filter((i) => i.intended).length, weakening: items.filter((i) => i.weakening.length > 0).length,
    },
  };
}

function readRegularJson(file) {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error("일반 파일이 아닙니다");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// dir = <root>/<owner>/<repo>. 최신 기록(pr-N.json)만 읽고, 맥락(full 이력)은 같은 root 에서 읽는다. 쓰기 없음.
export function loadReplayEntries(dir, { cwd = process.cwd() } = {}) {
  const root = path.resolve(dir, "..", "..");
  const names = fs.readdirSync(dir).filter((n) => /^pr-\d+\.json$/.test(n)).sort((x, y) => Number(x.slice(3, -5)) - Number(y.slice(3, -5)));
  return names.map((name) => {
    const file = path.join(dir, name);
    let receipt;
    try {
      receipt = readRegularJson(file);
    } catch (e) {
      return { file, loadError: `기록을 읽지 못함: ${e.message}` };
    }
    try {
      return { file, receipt, ctx: buildCheckContext(receipt, { root, cwd }) };
    } catch (e) {
      return { file, receipt, loadError: `맥락(이력)을 읽지 못함: ${e.message}` };
    }
  });
}

export function formatReplay(result, target) {
  const s = result.summary;
  const prs = (k) => result.items.filter((i) => i.category === k).map((i) => `#${i.pr ?? "?"}`).join(" ") || "없음";
  const lines = [
    `재평가 대상: ${target} (읽기 전용, 병합 판정 아님)`,
    `기록 ${s.total}건: (a) 이전 차단→신규 허용 ${s.a} · (b) 이전 허용→신규 차단 ${s.b} · 양쪽 허용 ${s.sameAllow} · 양쪽 차단 ${s.sameBlock} · 읽기 오류 ${s.error}`,
    `(c) 변경 의도 해당 ${s.intended}건 · (d) 안전 경계 약화 의심 ${s.weakening}건`,
    `(a) ${prs("a")}`,
    `(b) ${prs("b")}`,
    `양쪽 허용 ${prs("same-allow")}`,
    `양쪽 차단 ${prs("same-block")}`,
    `읽기 오류 ${prs("error")}`,
    `PR 실제 HEAD·base·필수 CI·Owner 승인: ${OFFLINE_UNKNOWN}`,
  ];
  for (const i of result.items) {
    if (i.weakening.length > 0) lines.push(`(d) #${i.pr}: ${i.weakening.join(" / ")}`);
    if (i.category === "error") lines.push(`오류 #${i.pr ?? "?"}: ${i.error}`);
    if (i.historicalException) lines.push(`#${i.pr}: 과거 예외 병합 기록. 재평가 결과와 무관하게 정상 검수 완료로 표기하지 않음 (현행 ${i.current?.ok ? "허용" : "차단"} / 후보 ${i.candidate?.ok ? "허용" : "차단"})`);
  }
  for (const i of result.items.filter((x) => x.category === "a" || x.category === "b")) {
    lines.push(`#${i.pr} ${i.category} [${i.grade}/${i.provider}] 관측 강도 ${i.observedEffort} · 현행: ${i.current.ok ? "허용" : `${i.current.reason}`} → 후보(${i.candidate.basis === "requested-eligibility" ? "요청 적격성, 관측 증거 아님" : "현행 판정"}): ${i.candidate.ok ? "허용" : `${i.candidate.reason}`}`);
  }
  return lines.join("\n");
}
