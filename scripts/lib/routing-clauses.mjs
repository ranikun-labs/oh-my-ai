// 자연어 라우팅 공통 전처리 (RPL-113).
// Hook(scripts/lib/routing-status.mjs)과 MCP(server/src/tools/harness-route.mjs)가 같은 규칙을 쓴다.
//
// 규칙
// 1) 인용 구간("/research", `/design`, 「…」)은 명령 요청이 아니므로 제거한다.
// 2) 문장을 마침표·물음표·세미콜론·줄바꿈으로 나눈 뒤, 부정 표현(하지 마, 말고, 금지 …) 앞 절은
//    "부정 절", 마지막 절은 "명시 절"로 본다. 부정 절의 일치는 실행 후보가 아니다.
// 3) 스킬 이름만 언급하는 메타 질문(예: "research 스킬이 뭐야?")은 행동 동사가 없으면 실행 후보가 아니다.
// 4) 같은 스킬이 부정 절과 명시 절에 모두 걸리면 범위가 불명확하므로 ambiguous로 두고 실행하지 않는다.
//
// 이 모듈은 순수 함수만 둔다(파일·네트워크·상태 없음). 서버 패키지에도 포함된다(scripts/lib).

const QUOTED_SPAN = /"[^"\n]*"|“[^”\n]*”|`[^`\n]*`|(?<![a-z0-9])'[^'\n]*'|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』/g;

// 부정 표현. 매치 바로 앞 절이 부정 절이 된다.
const NEGATION = /하지\s*말고|하지\s*(?:마|말|않)|하지않|말고|안\s*(?:해|하|할)(?=\s|$|[.,!?])|금지|필요\s*(?:가\s*)?없|말아(?:라|줘|요)?|\s없이(?=\s|$|[.,!?])/g;

const SENTENCE_END = /[.!?;\n]+/;

// 스킬 이름 언급 뒤에 "스킬·명령"이 붙은 질문 형태(메타 질문).
const META_MENTION = /(?:research|design|리서치|tech-?\s?hive|테크\s?하이브)\s*(?:스킬|명령)/;

// 행동 동사. 메타 질문이라도 이것이 있으면 실제 요청으로 본다.
const ACTION_VERB = /해\s*줘|해\s*주세요|해주세요|하자|해라|부탁|만들|써\s*줘|써서|작성|정리해|조사해|검토해|추천해|분석해|등록해|반영해|요약해|비교해|보고해/;

export function stripQuotedSpans(text) {
  return String(text ?? "").replace(QUOTED_SPAN, " ");
}

/**
 * 입력을 명시 절과 부정 절로 나눈다.
 * 반환: { cleaned, affText, negText, metaQuestion }
 * - cleaned: 소문자화 + 인용 제거 전문
 * - affText: 명시 절만 이은 문자열
 * - negText: 부정 절만 이은 문자열
 * - metaQuestion: 스킬 이름 언급 질문이고 행동 동사가 없을 때 true
 */
export function analyzeRouting(input) {
  const cleaned = stripQuotedSpans(input).toLowerCase();
  const affirmative = [];
  const negated = [];

  for (const sentence of cleaned.split(SENTENCE_END)) {
    let cursor = 0;
    for (const match of sentence.matchAll(NEGATION)) {
      negated.push(sentence.slice(cursor, match.index));
      cursor = match.index + match[0].length;
    }
    affirmative.push(sentence.slice(cursor));
  }

  return {
    cleaned,
    affText: affirmative.join("\n"),
    negText: negated.join("\n"),
    metaQuestion: META_MENTION.test(cleaned) && !ACTION_VERB.test(cleaned),
  };
}

/** 값 목록 중 text(소문자)에 포함된 값을 원래 표기로 돌려준다. */
export function matchValues(text, values) {
  const hits = [];
  for (const value of values) {
    const needle = String(value).toLowerCase().trim();
    if (needle !== "" && text.includes(needle)) hits.push(value);
  }
  return hits;
}

/** 패턴 중 하나라도 text에 맞으면 true. 잘못된 패턴은 무시한다(다른 스킬 라우팅을 막지 않는다). */
export function patternHit(text, patterns) {
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern, "i").test(text)) return true;
    } catch {
      // 잘못된 자문 패턴은 건너뛴다.
    }
  }
  return false;
}

/**
 * 한 절차·스킬의 키워드 일치를 명시/부정으로 나눈다.
 * 반환: { affirmative: [...], negated: [...] }
 */
export function classifyKeywordMatches(analysis, values) {
  return {
    affirmative: matchValues(analysis.affText, values),
    negated: matchValues(analysis.negText, values),
  };
}
