// RPL-351: Stop 단계 bare-reference advisory. 보고에서 "🟡 RPL-348 병합"처럼 번호만 쓰고 무엇인지 설명하지 않은 줄을 찾아
// systemMessage 로 경고한다. 표현 원칙("링크 + 한 줄 설명")을 Owner 가 읽는 답변에서 지키게 하려는 장치다.
// advisory 전용이다: decision/block 을 절대 반환하지 않는다. 모든 오류는 fail-open(null)이다.
// 연결은 scripts/oh-my-ai.mjs 에 있다: Stop 은 사람 화면에 경고하고, 다음 UserPromptSubmit 은 AI에게 알린다.
//
// 참조 토큰: RPL-숫자, #숫자, owner/repo#숫자, GitHub PR/issue URL, Jira browse URL.
// "설명 없음" 판정(한 줄 기준): 아래를 빼고 남은 글자를 센다.
//   - 인라인 코드(`...`)는 통째로 무시한다. 마크다운 링크 [text](url)는 text만 남긴다.
//   - 참조 토큰·URL, 목록 기호·이모지·구두점·기호.
//   - 짧은 상태어: 병합, 머지, 완료, 진행 중, 닫힘, 대기, 성공, 실패, 통과, 보류, merged, closed, done, open, pending.
//   - 남은 글자가 한글 4자 미만이고 영문 단어 2개 미만이면 "설명 없음"으로 본다.
// 오탐 제외(검사하지 않는 줄): 펜스 코드 블록(```) 안, 표 행(|로 시작), 인용 줄(>로 시작), conventional commit 접두 줄(feat(, fix: 등).
// 길이 제한: 한 줄이 2000자를 넘으면 검사하지 않고 건너뛴다(정규식 백트래킹으로 Stop 훅이 느려지는 것을 막는다). 이 줄은 경고 대상이 아니다.
// 한계: 한글 4자 기준은 거친 근사다. 짧은 설명 "병합 완료 확인"처럼 4자 미만이면 경고할 수 있고, 번호 뒤에 길게 늘어놓은 무의미한 말은 통과시킬 수 있다.

import { lastAssistantTextFromTranscript } from "./korean-report-guard.mjs";

export const BARE_REF_PREFIX = "[HARNESS:bare-ref]";

const REF_PATTERNS = [
  /https?:\/\/github\.com\/\S+?\/(?:pull|issues)\/\d+\S*/g,
  /https?:\/\/\S+?\/browse\/[A-Z][A-Z0-9]+-\d+\S*/g,
  /(?<![\w.-])[\w.-]+\/[\w.-]+#\d+(?!\w)/g,
  /(?<![A-Za-z0-9])RPL-\d+(?![0-9])/g,
  /(?<![\w&/#])#\d+(?!\w)/g,
];
const URL_ANY = /https?:\/\/\S+/g;
const CODE_SPAN = /`[^`]*`/g;
const MD_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const STATE_WORDS = /진행\s*중|병합됨|병합|머지됨|머지|완료됨|완료|닫힘|대기|성공|실패|통과|보류|\b(?:merged|closed|done|open|pending)\b/giu;
const EMOJI = /[\p{Extended_Pictographic}\u200d\ufe0f]/gu;
const PUNCT = /[\p{P}\p{S}]/gu;
const HANGUL = /[\uac00-\ud7a3]/g;
const LATIN_WORD = /[A-Za-z]+/g;
// conventional commit 접두(feat(x): …, fix: …)와 그 목록형 변형은 커밋 메시지 인용으로 보고 제외한다.
const COMMIT_PREFIX = /^(?:[-*+]\s+)?(?:feat|fix|chore|docs|style|refactor|perf|test|build|ci|revert)(?:\(|!?:)/;
const MAX_LINE_LENGTH = 2000;

function hasReference(s) {
  return REF_PATTERNS.some((re) => s.search(re) >= 0);
}

function stripReferences(s) {
  return REF_PATTERNS.reduce((acc, re) => acc.replace(re, " "), s);
}

function hasDescription(line) {
  let s = line.replace(CODE_SPAN, " ");
  s = s.replace(MD_LINK, "$1");
  s = s.replace(URL_ANY, " ");
  s = stripReferences(s);
  s = s.replace(STATE_WORDS, " ").replace(EMOJI, " ").replace(PUNCT, " ");
  const hangul = (s.match(HANGUL) || []).length;
  const latinWords = (s.match(LATIN_WORD) || []).length;
  return hangul >= 4 || latinWords >= 2;
}

// 검사 대상 줄만 남긴다. 펜스 코드 블록, 표 행, 인용 줄, 커밋 메시지 인용 줄은 뺀다.
function checkableLines(text) {
  const out = [];
  let fence = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      fence = !fence;
      continue;
    }
    if (fence || !line) continue;
    if (line.startsWith("|") || line.startsWith(">")) continue;
    if (COMMIT_PREFIX.test(line)) continue;
    if (line.length > MAX_LINE_LENGTH) continue;
    out.push(line);
  }
  return out;
}

// 설명 없이 참조 토큰만 있는 줄 목록을 돌려준다. 참조가 없거나 설명이 있으면 제외한다.
export function findBareReferences(text) {
  try {
    if (typeof text !== "string" || !text) return [];
    const hits = [];
    for (const line of checkableLines(text)) {
      // 인라인 코드 안의 토큰은 참조로 세지 않는다.
      if (!hasReference(line.replace(CODE_SPAN, " "))) continue;
      if (hasDescription(line)) continue;
      hits.push(line);
    }
    return hits;
  } catch {
    return [];
  }
}

function clip(line, max = 60) {
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

// 반환: null 또는 { systemMessage }. decision/block 은 절대 넣지 않는다(advisory).
export function evaluateBareReferenceAdvisory(input, env = process.env) {
  try {
    if (env.HARNESS_BARE_REF_ADVISORY === "off") return null;
    const event = typeof input === "string" ? JSON.parse(input) : input;
    if (!event || typeof event !== "object" || Array.isArray(event)) return null;
    let text = typeof event.last_assistant_message === "string" ? event.last_assistant_message : "";
    if (!text && typeof event.transcript_path === "string" && event.transcript_path) {
      text = lastAssistantTextFromTranscript(event.transcript_path);
    }
    if (!text) return null;
    const lines = findBareReferences(text);
    if (!lines.length) return null;
    const summary = lines.slice(0, 3).map((l) => clip(l)).join(" / ");
    return {
      systemMessage: `${BARE_REF_PREFIX} 설명 없이 번호만 쓴 참조가 있습니다: ${summary}. 다음 답변에서 '링크 + 한 줄 설명'으로 고치세요.`,
    };
  } catch {
    return null;
  }
}

// GitHub 참조의 최대 길이: 소유자 39자 + "/" + 저장소 100자 + "#" + 번호 9자. 이보다 길면 정상 참조가 아니므로 자른다.
const MAX_REFERENCE_LENGTH = 150;

// 줄에서 참조 번호만 뽑는다. 주소는 번호(owner/repo#1, ABC-1)로 줄이고, 뒤에 붙은 글이나 쿼리는 버린다.
function referenceIds(line) {
  const ids = [];
  const take = (id) => {
    ids.push(clip(id, MAX_REFERENCE_LENGTH));
    return " ";
  };
  let s = line.replace(CODE_SPAN, " ");
  // 링크 글자에 번호가 있으면 주소는 세지 않는다(같은 참조가 두 번 나오는 것을 막는다).
  s = s.replace(MD_LINK, (link, label) => (hasReference(label) ? label : link));
  s = s.replace(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)\S*/g, (_, repo, n) => take(`${repo}#${n}`));
  s = s.replace(/https?:\/\/\S+?\/browse\/([A-Z][A-Z0-9]+-\d+)\S*/g, (_, key) => take(key));
  s = s.replace(URL_ANY, " ");
  for (const re of REF_PATTERNS.slice(2)) s = s.replace(re, take);
  return ids;
}

// 다음 사용자 입력(UserPromptSubmit) 때 AI에게 줄 한 줄 알림. 알릴 것이 없으면 ""를 돌려준다.
// Stop 의 systemMessage 는 사람 화면에만 보이므로, 직전 답변을 transcript 에서 다시 읽어 AI 문맥으로 전달한다.
// 사용자 프롬프트는 보지 않는다. 답변 본문은 옮기지 않고 참조 번호만 최대 3개 적는다. 모든 오류는 fail-open("")이다.
export function bareReferenceNextTurnNotice(input, env = process.env) {
  try {
    if (env.HARNESS_BARE_REF_ADVISORY === "off") return "";
    const event = typeof input === "string" ? JSON.parse(input) : input;
    if (typeof event?.transcript_path !== "string" || !event.transcript_path) return "";
    const lines = findBareReferences(lastAssistantTextFromTranscript(event.transcript_path));
    const ids = [...new Set(lines.flatMap(referenceIds))];
    if (!ids.length) return "";
    const more = ids.length > 3 ? ` 외 ${ids.length - 3}개` : "";
    return `${BARE_REF_PREFIX} 직전 답변에 설명 없이 번호만 쓴 참조가 있습니다: ${ids.slice(0, 3).join(", ")}${more}. 이번 답변부터 '링크 + 한 줄 설명'으로 쓰세요. 이 알림에 따로 답하지는 마세요.`;
  } catch {
    return "";
  }
}
