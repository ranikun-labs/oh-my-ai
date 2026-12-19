// RPL-555: Stop 단계 owner-handoff. 마지막 assistant 메시지가 "실행 가능한 실무" 질문으로 끝나면 systemMessage 경고와
// 모델용 재점검 block(reason)을 낸다. 판정은 owner-handoff-decision.mjs 의 classifyOwnerAsk 를 재사용한다. 모든 오류는 fail-open(null)이다.
// 한계: 질문 문장에서 gate·kind 를 키워드로 추정한다. READY 수·coverage 는 런타임에서 관측 불가이므로 쓰지 않는다.
import { classifyOwnerAsk } from "./owner-handoff-decision.mjs";
import { lastAssistantTextFromTranscript } from "./korean-report-guard.mjs";

export const OWNER_HANDOFF_WARNING = "[HARNESS:owner-handoff] 실행 가능한 실무를 질문으로 넘겼을 수 있습니다. §6.2.2 판정 순서를 확인하고 남은 READY를 계속하세요.";

// 질문 문장 키워드 → 필수 Gate(REQUIRED_GATES 와 같은 이름). 하나라도 걸리면 Gate 로 보고 경고하지 않는다(보수 처리).
const GATE_KEYWORDS = [
  ["main_promotion", /main\s*(으로|에)?\s*(승격|병합|머지)|승격/i],
  ["secret_or_prod_deploy", /secret|시크릿|비밀값|\bprod\b|프로덕션|PROD|운영\s*(배포|반영|적용)/i],
  ["protected_path_merge", /보호\s*(경로|규칙|파일)|protected/i],
  // PR 병합 승인 요청(RPL-555 후속 b). "병합"·"머지"·"merge" 는 어떤 PR 병합이든 Owner 가 정하는 행동으로 본다.
  ["pr_merge", /병합|머지|\bmerge\b/i],
  // 되돌리기 어려운 git 작업(RPL-555 후속 b): force push, 히스토리 재작성·rebase·amend, hard reset, 브랜치 삭제.
  ["irreversible_git_op", /force[\s-]*push|포스\s*푸시|히스토리.{0,3}(재작성|변경)|history\s*rewrite|rebase|리베이스|\bamend\b|reset\s*--hard|hard\s*reset|브랜치.{0,4}(삭제|지우)|branch\s*(삭제|delete)/i],
  ["product_security", /보안|인증|auth/i],
  ["product_decision", /제품\s*(결정|방향)|가격|요금/],
  ["cost_payment", /비용|결제|유료|과금/],
  ["permission_config", /권한|설정\s*변경/],
  ["actor_dispatch", /재배정|dispatch|Writer\s*배정/i],
  ["jira_create_preview", /신규\s*(생성|티켓)|Jira\s*(생성|신규)/i],
  ["you_core_delegation", /YOU-CORE/i],
];
// 권한 차단 질문은 verify_block 이므로 경고하지 않는다(근거 확인 먼저).
const BLOCK_KEYWORDS = /거부|차단|막힘|permission|denied|blocked/i;
// 선택지 질문("어떤 쪽으로 갈까요?")은 실무 실행 판정 대상이 아니다.
const CHOICE_KEYWORDS = /어떤|어느|무엇|어떻게|which|what/i;
// 실행 제안형 종결 표현. 마지막 문장이 이 중 하나로 끝나거나 물음표로 끝나야 질문으로 본다.
const QUESTION_ENDING = /(할까요|할지요|될까요|되나요|하시겠습니까|원하시나요|괜찮을까요|진행할까요)\s*[?？.]?\s*$/;

function lastParagraph(text) {
  const paragraphs = String(text).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  return paragraphs.length ? paragraphs[paragraphs.length - 1] : "";
}

// 마지막 문단이 질문으로 끝나는지 본다. 질문 문장 자체를 돌려준다.
export function questionSentenceOf(text) {
  const para = lastParagraph(text);
  if (!para) return null;
  const endsWithQuestion = /[?？]\s*$/.test(para) || QUESTION_ENDING.test(para);
  if (!endsWithQuestion) return null;
  const sentences = para.split(/(?<=[.!?。？])\s+/);
  return sentences[sentences.length - 1];
}

// 질문 문장 → classifyOwnerAsk 입력. 키워드로 gate 를 추정하고, 없으면 실행 제안형 routine 으로 본다.
export function askFromSentence(sentence) {
  for (const [gate, pattern] of GATE_KEYWORDS) {
    if (pattern.test(sentence)) return { kind: "gate", inApprovedScope: true, gate };
  }
  if (BLOCK_KEYWORDS.test(sentence)) return { kind: "permission", inApprovedScope: true };
  if (CHOICE_KEYWORDS.test(sentence)) return { kind: "choice", inApprovedScope: true };
  // 승인 범위 안인지는 런타임에서 관측 불가다. 실행 제안형 질문만 routine 으로 보고, 그 가정을 경고 문구의 한계로 둔다.
  return { kind: "routine", inApprovedScope: true };
}

// 모델에게 재점검을 요구하는 block 사유(RPL-555 #536). Stop decision:"block"의 reason은 Claude에게 계속할 이유로 전달된다.
export const OWNER_HANDOFF_BLOCK_REASON = "실행 가능한 실무를 Owner 질문으로 넘긴 것으로 보입니다. 승인된 READY 업무가 남았는지 한 번 재점검하세요. 남았으면 질문 대신 다음 READY를 계속 실행하고, 필수 Owner Gate만 묶어 보고하세요. 남은 READY가 없으면 그 근거를 한 줄로 적고 마치세요.";

// 반환: null 또는 { systemMessage, decision?: "block", reason? }.
// stop_hook_active === true 면 이미 훅으로 계속 중이므로 block 을 내지 않고 systemMessage 만 낸다(턴당 최대 1회, 루프 없음).
export function evaluateOwnerHandoffAdvisory(input, env = process.env) {
  try {
    if (env.HARNESS_OWNER_HANDOFF_ADVISORY === "off") return null;
    const event = typeof input === "string" ? JSON.parse(input) : input;
    if (!event || typeof event !== "object" || Array.isArray(event)) return null;
    let text = typeof event.last_assistant_message === "string" ? event.last_assistant_message : "";
    if (!text && typeof event.transcript_path === "string" && event.transcript_path) {
      text = lastAssistantTextFromTranscript(event.transcript_path);
    }
    if (!text) return null;
    const sentence = questionSentenceOf(text);
    if (!sentence) return null;
    const decision = classifyOwnerAsk(askFromSentence(sentence)).decision;
    if (decision !== "execute") return null;
    if (event.stop_hook_active === true) return { systemMessage: OWNER_HANDOFF_WARNING };
    return { systemMessage: OWNER_HANDOFF_WARNING, decision: "block", reason: OWNER_HANDOFF_BLOCK_REASON };
  } catch {
    return null;
  }
}
