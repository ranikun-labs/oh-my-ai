// Advisory-only Jira-first detection; never authorizes a Skill or remote mutation.
// Do not treat a completed past action such as "추가해 줬어" as a request.
// English verbs count only as imperatives: at a sentence/colon start or after
// "please / can you / I want you to", so "Skill build 방법" stays a non-request.
const DEVELOPMENT_ACTION = /(?:시작하자|시작해|개발하자|구현하자|설계하자|만들자|개발해|구현해|설계해|생성해|생성하자|(?:개발|구현|설계|생성)\s*(?:좀\s*)?부탁(?:해|드려|합니다)|설계부터\s*진행해|(?:SKILL\s+md\s*)작성해|수정해|별도\s*(?:Jira\s*)?(?:티켓|이슈)(?:으로|로)\s*(?:개발|구현|작업)(?=\s*(?:[.!?。;]|$))|고쳐\s*(?:줘|주세요|주십시오|줄래|주실래요|주실\s*수\s*(?:있나요|있을까요))|개선해|변경해|처리해|추가해|만들어\s*(?:줘|주세요|주십시오|주실래요|주실\s*수\s*(?:있나요|있을까요))|진행시켜|고쳐줄래|구현까지|개발까지|작업\s*시작(?!하지)|바로\s*구현|개선만\s*해줘|수정\s*좀\s*부탁해|리팩터링해|리팩토링해|작업해|이어(?:서)?\s*(?:(?:개발|구현|수정|작업|처리)해|진행(?:해|하자))|계속\s*진행(?:해|하자)|재개(?:해|하자)|(?:^|[.!?:;。]\s*)\s*(?:please\s+|(?:can|could|would)\s+you\s+|I\s+(?:want|need|would\s+like)\s+you\s+to\s+)?(?:fix|implement|refactor|build|develop|design|create)\b)(?!\s*(?:(?:줬|주었|했|봤|보았)(?:어|어요|습니다|다|음|죠)|(?:놓은|둔)\s*상태))/i;
const DEVELOPMENT_TARGET = /(?:\b(?:RPL-[1-9][0-9]*|PR\s*#?\d+|carelog|finance|oauth|api|backend|frontend|f1|skills?|hooks?|adapters?|harness|infrastructure)\b|(?:티켓|Jira|지라)\s*(?:를\s*)?(?:만들어서|생성하고|생성해서|만들고)|로그인|결제|이체|서비스|기능|버그|오류|장애|인증|백엔드|프론트엔드|엔드포인트|이슈|토큰|검증|테스트|문서|설정|스킬|훅|하네스|어댑터|인프라|(?:리서치|연구|research)\s*(?:시스템|파이프라인|워크플로|system|pipeline|workflow)|별도\s*(?:Jira\s*)?(?:티켓|이슈)(?:으로|로)\s*(?:개발|구현|작업))/i;
const NO_IMPLEMENTATION = /(?:(?:구현|개발)까지(?:는)?\s*(?:하지|안(?=\s|해|돼|하|$|[.!?。;,])|필요\s*없)|작업\s*시작(?:은)?\s*(?:하지|안(?=\s|해|돼|하|$|[.!?。;,])|금지)|바로\s*구현(?:은)?\s*(?:안(?=\s|해|돼|하|$|[.!?。;,])|하지)|추가해\s*주지\s*(?:마|말|않)|만들(?:어\s*주)?지\s*(?:마|말|않)|진행(?:시키|시켜\s*주|해\s*주|하)지\s*(?:마|말|않)|(?:개발|구현|설계|생성|작성|수정|개선|작업|변경|처리|추가|리팩터링|리팩토링|재개)(?:하|해\s*주)?지\s*(?:마|말|않)|고치(?:지\s*(?:마|말|않)|어\s*주지\s*(?:마|말|않))|고쳐\s*주지\s*(?:마|말|않)|\b(?:do\s+not|don't|never)\s+(?:fix|implement|refactor|build|develop|design|create)\b)/i;
const EXPLANATION_ONLY = /(?:설명만|개념만|예시만|뭐야|뭔지|무엇인지|알려줘|\b(?:what\s+is|explain|concept\s+of)\b)/i;

// Noun-form requests such as "f1 개선" have no verb. Only a clause ending in the noun is treated as a request,
// so "Carelog OAuth 개선 아이디어만 설명해줘" stays a non-request.
const NOUN_FORM_ACTION_END = /(?:개선|구현|개발|수정|리팩터링|리팩토링|변경)(?:\s*(?:요청|작업|건))?$/u;

// The harness development entry point. An explicit invocation is a development request even without a verb,
// as in a GOAL document whose body states the work in prose (RPL-166 failure case).
const DEV_FLOW_INVOCATION = /(?:^|\s|\()[/$]dev-main-flow(?=\s|$|[.,;)])/iu;

const QUESTION = /\?\s*$/;
const POLITE_REQUEST = /(?:줘|주세요|줄래|부탁해|부탁드려|주십시오|주실래요|주실\s*수\s*(?:있나요|있을까요))\s*\?\s*$/;
const SCOPE_PIVOT = /\s+(?:대신|말고|그리고|하지만|그런데)\s*,?\s+|\(\s*|,\s*(?=(?:다른\s*(?:건|것|부분|이슈)|나머지(?:는)?|그\s*외|(?:다만|단)\s*(?:테스트|문서|설정)(?:는|은|을|를)|(?:테스트|문서|설정)(?:는|은|을|를)|기존\s*(?:코드|테스트|문서|파일)(?:는|은|을|를)))/u;

function splitRequestClausesWithOffsets(text) {
  const clauses = [];
  const sentencePattern = /[^.!?。;]+[.!?。;]?/gu;
  for (const sentence of text.matchAll(sentencePattern)) {
    const sentenceText = sentence[0];
    const explicitPivots = [...sentenceText.matchAll(new RegExp(SCOPE_PIVOT.source, "gu"))]
      .filter(match => sentenceText.slice(0, match.index).trim())
      .map(match => ({
        start: match.index,
        end: match.index + match[0].length,
        explicit: true,
        continuation: /대신|말고/u.exec(match[0])?.[0] ?? "",
        requiresIndependent: /그리고|하지만|그런데|\(/u.test(match[0]),
      }));
    const commas = [...sentenceText.matchAll(/,\s*/gu)]
      .map(match => ({ start: match.index, end: match.index + match[0].length, explicit: false }));
    const candidates = [...explicitPivots, ...commas]
      .sort((left, right) => left.start - right.start || Number(right.explicit) - Number(left.explicit));
    const pivots = [];
    let boundaryCursor = 0;
    for (const candidate of candidates) {
      if (candidate.explicit) {
        if (candidate.requiresIndependent && !areIndependentRequestScopes(
          sentenceText.slice(boundaryCursor, candidate.start),
          sentenceText.slice(candidate.end),
        )) continue;
        pivots.push(candidate);
        boundaryCursor = candidate.end;
        continue;
      }
      if (explicitPivots.some(pivot => candidate.start >= pivot.start && candidate.start < pivot.end)) continue;
      const left = sentenceText.slice(boundaryCursor, candidate.start);
      const right = sentenceText.slice(candidate.end);
      if (areIndependentRequestScopes(left, right)) {
        pivots.push(candidate);
        boundaryCursor = candidate.end;
      }
    }
    pivots.sort((left, right) => left.start - right.start);
    let cursor = 0;
    for (const pivot of pivots) {
      clauses.push({
        text: sentenceText.slice(cursor, pivot.start),
        start: sentence.index + cursor,
        end: sentence.index + pivot.start,
      });
      // Keep an explicit "instead / rather than" connector with the new
      // clause so an omitted target can inherit its preceding task context.
      cursor = pivot.continuation ? pivot.start : pivot.end;
    }
    clauses.push({
      text: sentenceText.slice(cursor),
      start: sentence.index + cursor,
      end: sentence.index + sentenceText.length,
    });
  }
  return clauses;
}

function actionMatch(text) {
  const direct = DEVELOPMENT_ACTION.exec(text);
  if (direct) return direct;
  const trimmed = text.replace(/[\s.!?。;,]+$/u, "");
  const noun = NOUN_FORM_ACTION_END.exec(trimmed);
  return noun ? { index: noun.index, 0: noun[0] } : null;
}

function requestScopeDetails(clause) {
  const request = clause.trim();
  const action = actionMatch(request);
  const withdrawal = NO_IMPLEMENTATION.exec(request);
  const marker = action ?? withdrawal;
  if (!marker) return null;
  const scope = scopeAroundAction(request, marker);
  const references = extractScopeReferences(scope);
  const normalized = normalizeScope(scope);
  if (!DEVELOPMENT_TARGET.test(scope) && references.size === 0) return null;
  return { scope, references, normalized };
}

function areIndependentRequestScopes(leftClause, rightClause) {
  const leftPositive = positiveRequestScope(leftClause);
  const rightPositive = positiveRequestScope(rightClause);
  if (rightPositive && !leftPositive) return true;
  if (!leftPositive && clauseHasTarget(leftClause) && hasDevelopmentAction(rightClause)) return true;
  if (hasPositiveAction(leftClause) && !clauseHasTarget(leftClause) &&
      clauseHasTarget(rightClause) && !rightPositive) return true;

  const left = requestScopeDetails(leftClause);
  const right = requestScopeDetails(rightClause);
  if (!left || !right) return false;
  if (left.references.size && right.references.size &&
      (left.references.size !== right.references.size ||
       [...left.references].some(reference => !right.references.has(reference)))) return true;
  return left.normalized !== right.normalized;
}

function clauseHasTarget(clause) {
  return DEVELOPMENT_TARGET.test(clause) || extractScopeReferences(clause).size > 0;
}

function hasPositiveAction(clause) {
  const request = clause.trim();
  return Boolean(request && !NO_IMPLEMENTATION.test(request) && !EXPLANATION_ONLY.test(request) &&
    !(QUESTION.test(request) && !POLITE_REQUEST.test(request)) && actionMatch(request));
}

function hasDevelopmentAction(clause) {
  return Boolean(actionMatch(clause));
}

function positiveRequestScope(clause) {
  const request = clause.trim();
  if (!request || NO_IMPLEMENTATION.test(request) || EXPLANATION_ONLY.test(request)) return null;
  if (QUESTION.test(request) && !POLITE_REQUEST.test(request)) return null;
  const action = actionMatch(request);
  if (!action) {
    if (!DEV_FLOW_INVOCATION.test(request)) return null;
    return { scope: request, references: extractScopeReferences(request) };
  }
  const references = extractScopeReferences(request);
  if (!DEVELOPMENT_TARGET.test(request) && references.size === 0) return null;
  const scope = scopeAroundAction(request, action);
  return { scope, references };
}

function scopeAroundAction(request, action) {
  const before = request.slice(0, action.index).trim();
  if (DEVELOPMENT_TARGET.test(before) || extractScopeReferences(before).size > 0) return before;
  return request.slice(action.index + action[0].length).trim();
}

function matchesWithdrawalScope(prior, correctionScope) {
  const priorReferences = extractScopeReferences(prior.scope);
  const correctionReferences = extractScopeReferences(correctionScope);
  if (correctionReferences.size && !priorReferences.size) return false;
  if (priorReferences.size && correctionReferences.size &&
      (priorReferences.size !== correctionReferences.size ||
       [...priorReferences].some(reference => !correctionReferences.has(reference)))) return false;
  const correctionTokens = new Set(normalizedScopeTokens(correctionScope));
  if (!correctionTokens.size) return true;
  const priorTokens = new Set(normalizedScopeTokens(prior.scope));
  if (!priorTokens.size) return false;

  // A broader correction withdraws an earlier request. A narrower correction
  // (for example, "don't fix the error" after "build the feature") is a
  // separate subtask and must not erase the earlier action.
  return [...correctionTokens].every(token => priorTokens.has(token));
}

function removeFinalWithdrawnRequest(prompt) {
  const correction = prompt.match(/[,.!?。;]\s*아니[,]?\s*([^.!?。;]+?)[.!?。;]?\s*$/u)
    ?? prompt.match(/[,.!?。;]\s*((?:취소할게|취소해줘|보류할게|보류해줘))[.!?。;]?\s*$/u);
  if (!correction) return prompt;
  const text = correction[1].trim();
  let genericWithdrawal = /^(?:그냥\s*)?(?:취소할게|취소해줘|보류할게|보류해줘|설명해줘)\s*$/u.test(text);
  const withdrawal = NO_IMPLEMENTATION.exec(text);
  if (!genericWithdrawal && !withdrawal) return prompt;

  const correctionScope = genericWithdrawal ? "" : text.slice(0, withdrawal.index);
  if (!DEVELOPMENT_TARGET.test(correctionScope) && extractScopeReferences(correctionScope).size === 0) {
    genericWithdrawal = true;
  }
  const correctionStart = correction.index + 1;
  const priorClauses = splitRequestClausesWithOffsets(prompt.slice(0, correctionStart));
  const targets = [];
  for (const clause of [...priorClauses].reverse()) {
    const prior = positiveRequestScope(clause.text);
    if (!prior) continue;
    if (genericWithdrawal) {
      const remaining = `${prompt.slice(0, clause.start)}${prompt.slice(clause.end, correction.index)}`;
      // The unscoped cancellation applies to the nearest request. Remove its
      // final connector as well, so it cannot suppress an earlier independent
      // request when clauses are evaluated again.
      return remaining.replace(/[\s,;]+$/u, "");
    }
    if (matchesWithdrawalScope(prior, correctionScope)) targets.push(clause);
  }
  if (!targets.length) return prompt;

  // Withdraw every earlier request in the explicitly named scope. Unrelated
  // requests remain active and must still trigger the advisory preflight.
  let result = prompt;
  for (const target of targets) {
    result = `${result.slice(0, target.start)} ${result.slice(target.end)}`;
  }
  return result;
}

function removeFinalExampleOnlyRequest(prompt) {
  const exampleOnly = prompt.match(/\s*\(\s*(?:실행|적용)하지\s*말고\s*예시만\s*\)[.!?。;]?\s*$/u);
  if (!exampleOnly) return prompt;
  const priorClauses = splitRequestClausesWithOffsets(prompt.slice(0, exampleOnly.index));
  const finalClause = priorClauses.at(-1);
  if (finalClause && positiveRequestScope(finalClause.text)) {
    const clause = finalClause;
    const remaining = `${prompt.slice(0, clause.start)}${prompt.slice(clause.end, exampleOnly.index)}`;
    return remaining.replace(/[\s,;]+$/u, "");
  }
  return prompt.slice(0, exampleOnly.index).replace(/[\s,;]+$/u, "");
}

function extractScopeReferences(text) {
  return new Set((text.match(/\b(?:RPL-[1-9][0-9]*|PR\s*#?\d+)\b/giu) ?? [])
    .map(reference => reference.toLowerCase().replace(/[\s#]+/g, "")));
}

function normalizedScopeTokens(text) {
  return text.toLowerCase()
    .replace(/\b(?:rpl-\d+|pr\s*#?\d+)\b/giu, " ")
    // These words identify a correction or refer back to an existing scope;
    // they must not make a same-target cancellation look like a new target.
    .replace(/(?:^|\s)(?:그|해당|사실|실은)(?=\s|$)/gu, " ")
    .replace(/[^\p{L}\p{N}#-]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .map(token => token.replace(/(?:은|는|이|가|을|를|에서|에|으로|로|와|과|도|만)$/u, ""))
    .map(token => token === "스킬" ? "skill" : token === "훅" ? "hook" : token)
    .filter(Boolean);
}

function normalizeScope(text) {
  const tokens = normalizedScopeTokens(text);

  // "기능" is a generic descriptor only when a concrete scope token remains.
  // Keep it when it is the sole target (e.g. "기능 만들어줘. 아니 기능 만들지 마").
  return (tokens.some(token => token !== "기능")
    ? tokens.filter(token => token !== "기능")
    : tokens).join(" ");
}

function retainRequestProse(text) {
  const prose = [];
  let openFence = null;
  let listIndent = 0;
  let listQuote = "";
  let quoteParagraph = false;
  // A quoted paragraph that itself carries a development action is a quoted request; a following
  // unquoted line without a blank line is then a new instruction, not part of the quote.
  let quoteParagraphAction = false;
  let pendingQuotedContext = false;
  for (const line of text.split(/\r\n?|\n/u)) {
    const listQuoteIndent = listIndent > 0 && listQuote === "" && line.startsWith(" ".repeat(listIndent))
      ? listIndent : 0;
    const quoteMarker = /^(?: {0,3}(?:(?:[-+*]|\d{1,9}[.)]) +)?(?: {0,3}>[ \t]?)+)/u.exec(line.slice(listQuoteIndent))?.[0];
    const quote = quoteMarker ? line.slice(0, listQuoteIndent) + quoteMarker : "";
    if (quote && !quoteParagraph) quoteParagraphAction = DEVELOPMENT_ACTION.test(line.slice(quote.length));
    const lazyQuote = quoteParagraph && !quoteParagraphAction && !quote && line.trim() !== ""
      && !/^ {0,3}(?:#{1,6} |[-+*] |\d{1,9}[.)] |`{3,}|~{3,}|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$)/u.test(line);
    quoteParagraph = (quote !== "" || lazyQuote) && line.slice(quote.length).trim() !== "";
    const quoteLevel = quote.replace(/[^>]/gu, "");
    let content = line.slice(quote.length);
    if (openFence && (openFence.quoteLevel !== quoteLevel
      || (openFence.indent > 0 && content.trim() !== "" && !content.startsWith(" ".repeat(openFence.indent))))) {
      openFence = null;
    }
    if (!openFence && (quoteLevel !== listQuote
      || (content.trim() !== "" && !content.startsWith(" ".repeat(listIndent))))) {
      listIndent = 0;
    }
    const list = !openFence && /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}/u.exec(content)?.[0];
    if (list) {
      listIndent = list.length;
      listQuote = quoteLevel;
    }
    content = content.slice(openFence?.indent ?? listIndent);
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(content);
    if (openFence) {
      if (fence && fence[1][0] === openFence.marker[0] && fence[1].length >= openFence.marker.length &&
          !fence[2].trim()) {
        openFence = null;
        quoteParagraph = false;
      }
      continue;
    }
    if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      openFence = { marker: fence[1], quoteLevel, indent: listIndent };
      quoteParagraph = false;
      prose.push(".");
      continue;
    }
    // Preserve the target title for explicit follow-ups and scoped withdrawals.
    const quoteText = line.slice(quote.length);
    if (!quote && !lazyQuote && line.trim() !== "" && pendingQuotedContext) {
      if (/^\s*(?:(?:이|위)\s*)?(?:요청의\s*)?(?:문장|문구|표현|맞춤법)\s*(?:을|를|은|는)?\s*(?:수정|고쳐|다듬|변경)|^\s*(?:fix|rewrite|edit)\s+(?:(?:the|this)\s+)?(?:wording|sentence|phrasing)\b/iu.test(line)) {
        prose.push(".");
      }
      pendingQuotedContext = false;
    }
    if ((quote || lazyQuote) && !pendingQuotedContext) {
      prose.push(".");
      pendingQuotedContext = true;
    }
    prose.push(quote || lazyQuote ? quoteText
      .replace(new RegExp(NO_IMPLEMENTATION.source, "giu"), "")
      .replace(new RegExp(EXPLANATION_ONLY.source, "giu"), "")
      .replace(new RegExp(DEVELOPMENT_ACTION.source, "giu"), "")
      .replace(/[.!?。;]/gu, " ") : line);
  }
  return prose.join("\n");
}

// A quoted command is data, not an instruction. Keep quoted artifact names
// without actions (e.g. 'Research Skill' 개발해줘) available as targets.
function maskQuotedCommands(prompt) {
  return prompt
    .replace(/“[^”]*”|‘[^’]*’|"[^"\r\n]*"|'[^'\r\n]*'|`[^`\r\n]*`/gu, value =>
      DEVELOPMENT_ACTION.test(value.slice(1, -1)) && DEVELOPMENT_TARGET.test(value)
        ? " ".repeat(value.length) : value);
}

export function needsJiraFirstDevelopmentPreflight(prompt) {
  if (typeof prompt !== "string") return false;
  // Normalize file references before recognizing quoted commands. A quoted
  // filename is a target; a quoted request is data, not an instruction.
  // Fenced examples and blockquotes (also inside list items) are data; keep only request prose.
  // Long GOAL documents put the request after a long preamble, so the window is 20000 chars.
  const content = prompt.trimStart();
  const leadingWhitespace = prompt.slice(0, prompt.length - content.length);
  const firstLineIndent = leadingWhitespace.slice(leadingWhitespace.lastIndexOf("\n") + 1);
  let limited = maskQuotedCommands(retainRequestProse(firstLineIndent + content.slice(0, 20000))
    .trim()
    .replace(/`(SKILL\.md)`/gi, "$1")
    .replace(/\bSKILL\.md\b/gi, "SKILL md"));
  if (!limited || !DEVELOPMENT_TARGET.test(limited)) return false;

  // Remove only the nearest request explicitly withdrawn by the final correction
  // or marked as example-only. Independent earlier actions remain eligible.
  // An explicit final withdrawal of ALL requests cancels every prior scope.
  if (/[,.!?。;]\s*(?:아니[,]?\s*)?(?:전부|모두)\s*(?:취소|보류)(?:할게|해줘)?[.!?。;]?\s*$/u.test(limited)) return false;
  limited = removeFinalExampleOnlyRequest(limited);
  limited = removeFinalWithdrawnRequest(limited);

  // Negation or explanation only suppresses its own clause, not a later
  // explicit development request in the same user message.
  return splitRequestClausesWithOffsets(limited)
    .some(clause => positiveRequestScope(clause.text) !== null);
}
