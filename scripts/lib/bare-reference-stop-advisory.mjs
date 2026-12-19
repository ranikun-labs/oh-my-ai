// RPL-351: Stop 단계 bare-reference advisory. 보고에서 "🟡 RPL-348 병합"처럼 번호만 쓰고 무엇인지 설명하지 않은 줄을 찾아
// systemMessage 로 경고한다. 표현 원칙("링크 + 한 줄 설명")을 Owner 가 읽는 답변에서 지키게 하려는 장치다.
// advisory 전용이다: decision/block 을 절대 반환하지 않는다. 모든 오류는 fail-open(null)이다.
// 연결(Stop 훅 등록)은 이 모듈 밖의 별도 PR에서 한다.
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
