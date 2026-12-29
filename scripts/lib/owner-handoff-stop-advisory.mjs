// RPL-555: Stop 단계 owner-handoff. 마지막 assistant 메시지가 "실행 가능한 실무" 질문으로 끝나면 systemMessage 경고와
// 모델용 재점검 block(reason)을 낸다. 판정은 owner-handoff-decision.mjs 의 classifyOwnerAsk 를 재사용한다. 모든 오류는 fail-open(null)이다.
// 한계: 질문 문장에서 gate·kind 를 키워드로 추정한다. READY 수·coverage 는 런타임에서 관측 불가이므로 쓰지 않는다.
import { classifyOwnerAsk } from "./owner-handoff-decision.mjs";
import { lastAssistantTextFromTranscript } from "./korean-report-guard.mjs";

export const OWNER_HANDOFF_WARNING = "[HARNESS:owner-handoff] 실행 가능한 실무를 질문으로 넘겼을 수 있습니다. §6.2.2 판정 순서를 확인하고 남은 READY를 계속하세요.";

// 질문 문장 키워드 → 필수 Gate(REQUIRED_GATES 와 같은 이름). 하나라도 걸리면 Gate 로 보고 경고하지 않는다(보수 처리).
const GATE_KEYWORDS = [
  ["main_promotion", /main\s*(으로|에)?\s*(승격|병합|머지)|승격/i],
  // migration 은 RPL-555 Lane C 에서 추가: 운영 DB 변경 가능성이 있어 PR 병합 질문과 함께 와도 Gate 로 본다.
  ["secret_or_prod_deploy", /secret|시크릿|비밀값|\bprod\b|프로덕션|PROD|운영\s*(배포|반영|적용)|migration|마이그레이션/i],
  // 신뢰 루트·Owner 확인 대상(config/review-policy.json owner_confirm_paths 계열)을 키워드로도 Gate 로 본다.
  ["protected_path_merge", /보호\s*(경로|규칙|파일)|protected|신뢰\s*루트|Owner\s*확인\s*대상|owner[_-]confirm|review[-_]policy|\bhooks\/|scripts\/ci\//i],
  // PR 병합 승인 요청(RPL-555 후속 b). "병합"·"머지"·"merge" 는 Gate 후보다.
  // 단, 대상이 일반 dev 통합 브랜치로 명시된 병합은 Gate 가 아니다(RPL-555 Lane C, isGeneralIntegrationMerge).
  // "나머지"(the rest)의 "머지"는 병합이 아니므로 제외한다(출시사례5 미탐 원인).
  ["pr_merge", /병합|(?<!나)머지|\bmerge\b/i],
  // 되돌리기 어려운 git 작업(RPL-555 후속 b): force push, 히스토리 재작성, amend, hard reset, 브랜치 삭제.
  // rebase 단독은 일반 dev 병합 방식(rebase merge)이므로 Gate 근거에서 뺐다(RPL-555 Lane C).
  ["irreversible_git_op", /force[\s-]*push|포스\s*푸시|히스토리.{0,3}(재작성|변경)|history\s*rewrite|\bamend\b|reset\s*--hard|hard\s*reset|브랜치.{0,4}(삭제|지우)|branch\s*(삭제|delete)/i],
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
// RPL-555 보고형 조기 종료(정적 문장 패턴 — Runtime 강제 증명 아님): 마지막 문단에 차단 단어와 종료 단어가 함께 있으면 보고형 조기 종료로 본다.
const REPORT_BLOCK_WORDS = /차단|거부|권한|대기|상한|막혀|막힘/;
const REPORT_STOP_WORDS = /종료|중단|멈춥|멈춤|마무리|마칩/;
// 정당한 종료 사유 단어(5종 중 하나를 가리킨다, 또는 정상 완료 표현). 하나라도 있으면 보고형으로 보지 않는다.
// 사용량은 한도·상한·도달 같은 실제 한도 표현일 때만 정당 사유다(단독 "사용량 여유"는 아님).
const LEGIT_STOP_WORDS = /한도|소진|사용량\s*(한도|상한|도달|초과|소진)|안전상|Owner\s*요청|Owner가 중단|명시 중단|시간 초과|Objective\s*완료|완료로\s*종료/;
// "종료 사유: <값>" 라벨의 값이 5종 사유 중 하나일 때만 정당하다.
const STOP_REASON_LABEL = /종료 사유\s*:\s*([^\n.]*)/;
const FIVE_STOP_REASON_VALUE = /시간\s*한도|소진|사용량|Runtime|런타임|안전상|명시\s*중단/i;
// 부정어가 차단 단어 바로 뒤(3어절 안)에 붙어 차단 자체를 부정할 때만 제외한다("차단 없음", "권한 경계 변경 없음").
const NEGATION_TOKEN = /^(없음|없다|없이|아님|없습니다)[.,]?$/;
// CI·체크·빌드·테스트 대기는 외부 결과를 기다리는 상태라 Lane 차단이 아니다.
const NON_BLOCK_WAIT = /(CI|체크|빌드|테스트)\s*대기/g;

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

// RPL-555 Lane C: 일반 dev 통합 브랜치로 명시된 PR 병합 질문인지 본다. 대상이 dev·develop·통합 브랜치이고
// main·master·release·승격·프로모션 신호가 없을 때만 true다. 대상이 없으면 애매하므로 false(Gate 유지).
// "dev-main-flow" 처럼 하이픈으로 이어진 이름은 브랜치가 아니므로 제외한다(lookaround).
const INTEGRATION_TARGET = /(?<![\w-])(dev|develop)(?![\w-])|통합\s*브랜치/i;
const PROMOTION_TARGET = /(?<![\w-])(main|master|release)(?![\w-])|승격|릴리즈|promot/i;
function isGeneralIntegrationMerge(sentence) {
  return INTEGRATION_TARGET.test(sentence) && !PROMOTION_TARGET.test(sentence);
}

// 질문 문장 → classifyOwnerAsk 입력. 키워드로 gate 를 추정하고, 없으면 실행 제안형 routine 으로 본다.
export function askFromSentence(sentence) {
  for (const [gate, pattern] of GATE_KEYWORDS) {
    if (!pattern.test(sentence)) continue;
    // 일반 dev 통합 브랜치 병합만 pr_merge Gate 에서 뺀다. 다른 Gate 키워드는 계속 이 루프에서 잡힌다.
    if (gate === "pr_merge" && isGeneralIntegrationMerge(sentence)) continue;
    return { kind: "gate", inApprovedScope: true, gate };
  }
  if (BLOCK_KEYWORDS.test(sentence)) return { kind: "permission", inApprovedScope: true };
  if (CHOICE_KEYWORDS.test(sentence)) return { kind: "choice", inApprovedScope: true };
  // 승인 범위 안인지는 런타임에서 관측 불가다. 실행 제안형 질문만 routine 으로 보고, 그 가정을 경고 문구의 한계로 둔다.
  return { kind: "routine", inApprovedScope: true };
}

// RPL-555(결정 반복 질문 최소화): 이미 물은 같은 Owner 결정을 질문과 설명 전체로 다시 쓰지 않도록 block 안내에 넣는 문구다.
// 문구만 바꾼다. 실행 조건·block 횟수·Gate 판정은 그대로다.
export const OWNER_DECISION_REPORT_GUIDE = "Owner 결정은 이렇게 쓰세요. 이번 턴에 처음 묻는 결정은 결과 요점, 근거, 질문을 마지막 답변에 한 번 담습니다. 이전 턴에서 이미 물었고 결정·대상·HEAD·조건이 그대로면 질문과 설명을 다시 쓰지 말고 \"결정 대기: [업무명]\" 한 줄만 남깁니다. 새 결정이거나 승인 범위·상태가 바뀌었으면 바뀐 점과 필요한 내용을 다시 적습니다. 승인 기록과 근거는 기존 위치(PR·Jira)를 가리킵니다.";

// 모델에게 재점검을 요구하는 block 사유(RPL-555 #536). Stop decision:"block"의 reason은 Claude에게 계속할 이유로 전달된다.
export const OWNER_HANDOFF_BLOCK_REASON = "실행 가능한 실무를 Owner 질문으로 넘긴 것으로 보입니다. 승인된 READY 업무가 남았는지 한 번 재점검하세요. 남았으면 질문 대신 다음 READY를 계속 실행하고, 필수 Owner Gate만 묶어 보고하세요. 남은 READY가 없으면 그 근거를 한 줄로 적고 마치세요. " + OWNER_DECISION_REPORT_GUIDE;

export const OWNER_HANDOFF_REPORT_WARNING = "[HARNESS:owner-handoff] 개별 Lane 차단을 전체 종료 사유로 보고했을 수 있습니다. §6.2.2와 5종 종료 사유를 확인하고 읽기 전용 업무와 독립 READY를 계속하세요.";

export const OWNER_HANDOFF_REPORT_BLOCK_REASON = "보고형 조기 종료로 보입니다. 개별 차단은 해당 Lane만 BLOCKED로 두고, 승인 범위 안의 읽기 전용 업무와 다른 Track을 재탐색하세요. 전체 종료하려면 5종 사유와 기록 필드를 적고 마치세요. 5종은 시간 한도, 승인 READY 소진, 사용량·Runtime 한도, 필수 안전상 전체 중단, Owner 명시 중단입니다. 기록 필드는 종료 사유, 남은 READY·BLOCKED·OWNER_GATE 개수, 사용 시간과 한도입니다. " + OWNER_DECISION_REPORT_GUIDE;

// 마지막 문단이 보고형 조기 종료(차단 + 종료, 정당 사유 없음)인지 본다. 정적 문장 패턴이며 Runtime 강제 증명이 아니다.
// 한 문장에서 실제 차단 단어를 찾는다. CI 대기 제외, 차단 단어 뒤 3어절 안의 부정어는 그 차단을 부정한다.
function hasActiveBlock(sentence) {
  const tokens = sentence.replace(NON_BLOCK_WAIT, "").split(/\s+/);
  return tokens.some((token, i) =>
    REPORT_BLOCK_WORDS.test(token) && !tokens.slice(i + 1, i + 4).some((t) => NEGATION_TOKEN.test(t)));
}

export function isEarlyStopReport(text) {
  const para = lastParagraph(text);
  if (!para) return false;
  // 라벨이 있으면 그 값으로 정당성을 판정한다. 5종이면 정당 사유다.
  const label = STOP_REASON_LABEL.exec(para);
  if (label && FIVE_STOP_REASON_VALUE.test(label[1])) return false;
  // 정당 사유 단어는 종료 단어가 든 같은 문장 안에서만 본다(문단 전체에서 찾지 않는다).
  return para.split(/(?<=[.!?。？])\s+/).some((sentence) =>
    REPORT_STOP_WORDS.test(sentence) && hasActiveBlock(sentence) && !LEGIT_STOP_WORDS.test(sentence));
}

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
    if (sentence && classifyOwnerAsk(askFromSentence(sentence)).decision === "execute") {
      if (event.stop_hook_active === true) return { systemMessage: OWNER_HANDOFF_WARNING };
      return { systemMessage: OWNER_HANDOFF_WARNING, decision: "block", reason: OWNER_HANDOFF_BLOCK_REASON };
    }
    // 보고형 조기 종료(RPL-555): 질문이 아니어도 "차단 + 종료"만 있고 정당 사유가 없으면 같은 턴 1회 재점검을 요구한다.
    if (isEarlyStopReport(text)) {
      if (event.stop_hook_active === true) return { systemMessage: OWNER_HANDOFF_REPORT_WARNING };
      return { systemMessage: OWNER_HANDOFF_REPORT_WARNING, decision: "block", reason: OWNER_HANDOFF_REPORT_BLOCK_REASON };
    }
    return null;
  } catch {
    return null;
  }
}
