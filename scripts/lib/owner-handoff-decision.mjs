// RPL-555: Owner 질문 전 판정 순서와 턴 종료 규칙의 순수 함수. I/O 없음.
import crypto from "node:crypto";
// 정본은 docs/harness/communication-spec.md §6.2.2. 이 모듈은 문서 규칙을 결정적으로 재현할 뿐,
// Runtime이 실제로 이 규칙을 강제한다는 증명이 아니다.

// 필수 Gate(§6.2.2 ①). 예시이며 instructions/harness.md Owner 확인 대상과 dev-main-flow 승인 경계를 포함한다.
// 목록 밖 이름과 애매한 입력은 모두 bundle_gate로 보수 처리한다.
export const REQUIRED_GATES = Object.freeze([
  "product_decision",        // 제품 결정
  "permission_config",       // 권한·설정 변경
  "protected_path_merge",    // 보호 경로 병합
  "cost_payment",            // 비용·유료 결제
  "secret_or_prod_deploy",   // Secret·운영 배포·PROD
  "jira_create_preview",     // Jira 신규 생성 미리보기 승인
  "you_core_delegation",     // YOU-CORE 위임
  "main_promotion",          // main 승격
  "product_security",        // 실제 제품 보안·권한·인증
  "actor_dispatch",          // Actor dispatch·Writer 재배정
  "pr_merge",                // PR 병합 승인 요청(대상 불명확 또는 Owner 확인 대상. 일반 dev 통합 브랜치 병합은 Gate 아님, RPL-555)
  "irreversible_git_op",     // force push·히스토리 재작성·hard reset·브랜치 삭제 등 되돌리기 어려운 git 작업
]);

const GATE_SET = new Set(REQUIRED_GATES);

// 판정 순서(§6.2.2 ①~③)를 위에서부터 적용한다. 앞 단계에서 걸리면 뒤로 내려가지 않는다. 애매하면 bundle_gate다.
//  1) gate 필드가 있거나 kind가 gate면 필수 Gate → bundle_gate (승인 범위 안이어도 실행 금지)
//  2) 승인 범위 밖 → 새 Owner 승인 필요 → bundle_gate
//  3) 권한 부족(kind permission) 또는 차단 근거(blockEvidence) → verify_block (근거 없으면 확인 먼저)
//  4) 승인 범위 안 routine, 차단 근거 없음 → execute
//  그 밖의 kind는 보수적으로 bundle_gate다.
export function classifyOwnerAsk(ask) {
  const a = ask ?? {};
  const hasGate = a.gate !== undefined || a.kind === "gate";
  if (hasGate) {
    const known = GATE_SET.has(a.gate);
    return {
      decision: "bundle_gate",
      reason: known
        ? `필수 Gate(${a.gate}): Checkpoint 묶음 질문에 넣는다`
        : `Gate 이름이 목록에 없거나 불명확(${a.gate ?? "미지정"}): 보수적으로 Checkpoint 묶음 질문에 넣는다`,
    };
  }
  if (a.inApprovedScope !== true) {
    return {
      decision: "bundle_gate",
      reason: "승인 범위 밖 행동: 새 Owner 승인이 필요하므로 Checkpoint 묶음 질문에 넣는다",
    };
  }
  const hasEvidence = typeof a.blockEvidence === "string" && a.blockEvidence.trim().length > 0;
  if (a.kind === "permission" || hasEvidence) {
    if (!hasEvidence) {
      return {
        decision: "verify_block",
        reason: "권한 부족으로 보임: 근거 확인 먼저 (거부 메시지·도구 결과를 확인하기 전에는 Owner에게 묻지 않는다)",
      };
    }
    return {
      decision: "verify_block",
      reason: "차단 근거 확인됨: 근거와 필요한 Owner 행동을 함께 보고한다",
    };
  }
  if (a.kind === "routine") {
    return {
      decision: "execute",
      reason: "승인 범위 안 실행 가능 작업: 묻지 않고 실행한다",
    };
  }
  return {
    decision: "bundle_gate",
    reason: `판정할 수 없는 kind(${a.kind ?? "미지정"}): 보수적으로 Checkpoint 묶음 질문에 넣는다`,
  };
}

// 턴 종료 규칙(§6.2.2 턴 종료 규칙). 질문으로 goal/F4 턴을 끝낼 때의 위반을 찾는다.
//  ASKED_EXECUTABLE        질문 중 execute 판정이 있음
//  STOPPED_WITH_READY      질문으로 끝났고 승인 범위 안 READY가 남음
//  STOPPED_BEFORE_COVERAGE 질문으로 끝났고 bounded coverage 점검 전
//  MISSING_BLOCK_EVIDENCE  verify_block인데 차단 근거가 없음
export function evaluateTurnEnd(turn) {
  const t = turn ?? {};
  const questions = Array.isArray(t.questions) ? t.questions : [];
  const decisions = questions.map((q) => classifyOwnerAsk(q));
  const violations = [];
  if (decisions.some((d) => d.decision === "execute")) violations.push("ASKED_EXECUTABLE");
  if (t.endsWithQuestion && Number(t.readyRemaining) > 0) violations.push("STOPPED_WITH_READY");
  if (t.endsWithQuestion && t.coverageComplete !== true) violations.push("STOPPED_BEFORE_COVERAGE");
  const missingEvidence = questions.some((q, i) => decisions[i].decision === "verify_block"
    && !(typeof q.blockEvidence === "string" && q.blockEvidence.trim().length > 0));
  if (missingEvidence) violations.push("MISSING_BLOCK_EVIDENCE");
  return { ok: violations.length === 0, violations };
}

// RPL-555 기존 승인 재사용(§6.2.2 ⓪). 같은 질문에 이미 Owner 답이 있으면 재질문을 불필요로 본다.
// 근거는 결정 큐(owner-decision-queue.mjs approvalEvidenceOwnerDecisions)의 항목이다. 결정 로그가 기록되어 큐에서 비워진 결정은
// 근거가 없으므로 묻는다(안전 쪽). 질문 본문·저장소가 정확히 같을 때만 일치로 본다. 애매하면 ask다.
const FREE_TEXT_LABEL = "(자유 입력)";
const APPROVAL_ID_LENGTH = 12;

export function findPriorOwnerApproval(ask, approvals) {
  const ask_ = ask ?? {};
  const ask_question = typeof ask_.question === "string" ? normalize(ask_.question) : "";
  if (!ask_question) return { decision: "ask", reason: "질문 본문이 없어 기존 승인과 대조할 수 없음: 묻는다" };
  // Gate 질문은 기존 승인이 있어도 재사용하지 않는다(우회 금지). 필수 Gate·kind 미지정·gate 필드 있음 모두 묻는다.
  if (ask_.gate !== undefined || ask_.kind !== "routine") {
    return { decision: "ask", reason: "routine으로 명시되지 않았거나 Gate 필드가 있음: 기존 승인을 재사용하지 않는다" };
  }
  if (ask_.inApprovedScope !== true) {
    return { decision: "ask", reason: "승인 범위 밖으로 표시됨: 기존 승인을 재사용하지 않는다" };
  }
  if (typeof ask_.repo !== "string" || ask_.repo.trim() === "") {
    return { decision: "ask", reason: "저장소가 없어 같은 대상인지 확인할 수 없음: 묻는다" };
  }
  if (!Array.isArray(approvals)) {
    return { decision: "ask", reason: "승인 기록을 읽지 못함: 묻는다(안전 쪽)" };
  }
  const wanted = sha256(ask_question);
  const matches = [];
  for (const item of approvals) {
    if (!item || typeof item !== "object") continue;
    if (item.question_hash !== wanted) continue;
    if (item.repo !== ask_.repo) continue;
    matches.push(item);
  }
  if (matches.length === 0) {
    return { decision: "ask", reason: "같은 질문(같은 저장소)에 대한 기존 Owner 답이 없음: 묻는다" };
  }
  const labels = new Set(matches.map((m) => (typeof m.answer_label === "string" ? m.answer_label.trim() : "")));
  if (labels.size !== 1 || labels.has("") || labels.has(FREE_TEXT_LABEL)) {
    return { decision: "ask", reason: "기존 답이 여럿이거나 선택지 라벨이 아님(자유 입력): 묻는다" };
  }
  // 같은 질문에 여러 기록이 있으면 가장 최근 기록을 근거로 쓴다(라벨은 위에서 하나로 확인됨).
  const latest = matches.reduce((a, b) => (String(b.recorded_at ?? "") > String(a.recorded_at ?? "") ? b : a));
  const id = wanted.slice(0, APPROVAL_ID_LENGTH);
  return {
    decision: "reuse_unnecessary",
    reason: "같은 질문에 이미 Owner 답이 있고 승인 범위 안 routine이며 Gate가 아님: 재질문 불필요",
    evidence: { approval_id: id, recorded_at: String(latest.recorded_at ?? ""), answer_label: [...labels][0], repo: ask_.repo },
  };
}

function normalize(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}
