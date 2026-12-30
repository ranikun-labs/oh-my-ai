// RPL-196: deterministic pre-publish check for Tech Hive drafts.
// Compares an approved original research draft with the body about to be
// published, unit by unit (not section titles only). Pure functions; no I/O.
// It cannot prove the author actually read a source, only that cited sources,
// structure and approved content survive. LLM quality scoring is out of scope.

const NUMBER_TOKEN = /(?<![\w.])[-+]?\d+(?:[.,]\d+)?\s?(?:%|ms|초|분|시간|개월|일|원|만원|억|배|개|건|명|bp|x|GB|MB|KB|TB|req\/s|rps|fps|px)(?![\w])/giu;
const URL_TOKEN = /https?:\/\/[^\s<>"')\]]+/g;
const DIAGRAM_LANGS = new Set(["mermaid", "plantuml", "dot", "graphviz"]);
const MATH_LANGS = new Set(["math", "latex", "tex", "katex"]);
const BOX_DRAWING = /[┌┐└┘├┤│─╔╗╚╝║═▢▣]/;

// ── 선형 시간 스캐너 (RPL-373) ─────────────────────────────────────────
// 정규식 `열기[\s\S]*?닫기`는 닫는 토큰이 없을 때 열기마다 끝까지 다시 훑어 O(n²)가 되고,
// `열기[^>]*href="…"[^>]*>`는 `>`가 없을 때 더 나빠진다(25KB에서 12초).
// 아래 함수들은 같은 매칭 규칙을 indexOf·이진 탐색으로 구현한다. 닫는 토큰이 없으면
// 뒤에 오는 열기도 매칭될 수 없으므로 즉시 멈춘다. 실패 시나리오마다 같은 결과를 내는지는
// scripts/test-tech-hive-publish-check.mjs의 동등성 테스트로 확인한다.

function replaceSpans(text, spans, replacement) {
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start) + replacement(span);
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

// 정규식 `open(…)close` (lazy). open/close는 g 플래그 정규식. minBody는 `[\s\S]+?`의 최소 길이.
// tagEnd이면 open 뒤 첫 `>`까지를 여는 태그로 보고 본문은 그 다음부터 시작한다 (`[^>]*>`).
function pairSpans(text, { open, close, minBody = 0, tagEnd = false }) {
  const spans = [];
  open.lastIndex = 0;
  let match;
  while ((match = open.exec(text))) {
    let bodyStart = match.index + match[0].length;
    if (tagEnd) {
      const gt = text.indexOf(">", bodyStart);
      if (gt === -1) break;
      bodyStart = gt + 1;
    }
    close.lastIndex = bodyStart + minBody;
    const found = close.exec(text);
    if (!found) break;
    const end = found.index + found[0].length;
    spans.push({ start: match.index, end, open: match, body: text.slice(bodyStart, found.index), full: text.slice(match.index, end) });
    open.lastIndex = end;
  }
  return spans;
}

// 여러 열기 종류가 섞인 정규식 `A|B` (각 쌍의 본문은 minBody 이상). 정규식과 같이 왼쪽에서
// 먼저 성공한 매칭을 취하고, 실패한 종류는 뒤에서도 실패하므로 그 종류를 버린다.
function altPairSpans(text, kinds, minBody) {
  const spans = [];
  const next = kinds.map(() => undefined); // undefined: 다시 찾아야 함, null: 더 없음
  let cursor = 0;
  for (;;) {
    let best = -1;
    for (let k = 0; k < kinds.length; k++) {
      if (next[k] === undefined || (next[k] && next[k].index < cursor)) {
        kinds[k].open.lastIndex = cursor;
        next[k] = kinds[k].open.exec(text) || null;
      }
      if (next[k] && (best < 0 || next[k].index < next[best].index)) best = k;
    }
    if (best < 0) break;
    const match = next[best];
    const bodyStart = match.index + match[0].length;
    kinds[best].close.lastIndex = bodyStart + minBody;
    const found = kinds[best].close.exec(text);
    if (!found) {
      next[best] = null;
      continue;
    }
    const end = found.index + found[0].length;
    spans.push({ start: match.index, end, body: text.slice(bodyStart, found.index) });
    cursor = end;
  }
  return spans;
}

function lowerBound(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function indexesOf(text, re) {
  const out = [];
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  let match;
  while ((match = g.exec(text))) out.push({ at: match.index, len: match[0].length });
  return out;
}

// 정규식 `열기[^>]*ATTR="([^"]*)"[^>]*>` (+ 선택적 `([\s\S]*?)닫기`).
// ATTR 캡처는 `>`를 넘을 수 있다(정규식 그대로). 열기 i에 대해 `>` 앞의 ATTR 중 가장 뒤쪽 것이 이긴다.
function attrSpans(text, { open, attr, nonEmpty = false, close = null }) {
  const gts = indexesOf(text, />/g).map((x) => x.at);
  const quotes = indexesOf(text, /"/g).map((x) => x.at);
  const closes = close ? indexesOf(text, close) : [];
  const closeAt = closes.map((x) => x.at);
  const candidates = [];
  for (const { at: p, len: attrLen } of indexesOf(text, attr)) {
    const q = quotes[lowerBound(quotes, p + attrLen)];
    if (q === undefined || (nonEmpty && q === p + attrLen)) continue;
    const gt = gts[lowerBound(gts, q + 1)];
    if (gt === undefined) continue;
    let end = gt + 1;
    let body;
    if (close) {
      const idx = lowerBound(closeAt, gt + 1);
      if (idx >= closes.length) continue;
      end = closes[idx].at + closes[idx].len;
      body = text.slice(gt + 1, closes[idx].at);
    }
    candidates.push({ p, end, cap: text.slice(p + attrLen, q), body });
  }
  const candidateAt = candidates.map((c) => c.p);
  const spans = [];
  open.lastIndex = 0;
  let match;
  while ((match = open.exec(text))) {
    const start = match.index;
    const from = start + match[0].length;
    const gt = gts[lowerBound(gts, from)];
    if (gt === undefined) break;
    const idx = lowerBound(candidateAt, gt) - 1;
    if (idx >= 0 && candidates[idx].p >= from) {
      const c = candidates[idx];
      spans.push({ start, end: c.end, cap: c.cap, body: c.body });
      open.lastIndex = c.end;
    } else {
      open.lastIndex = start + 1;
    }
  }
  return spans;
}

// 정규식 `<[^>]+>` → " ". `<>`는 태그가 아니다.
function stripTags(text) {
  let out = "";
  let cursor = 0;
  const lt = /</g;
  let match;
  while ((match = lt.exec(text))) {
    const gt = text.indexOf(">", match.index + 1);
    if (gt === -1) break;
    if (gt === match.index + 1) continue;
    out += `${text.slice(cursor, match.index)} `;
    cursor = gt + 1;
    lt.lastIndex = cursor;
  }
  return out + text.slice(cursor);
}

export function plainText(text) {
  const raw = String(text);
  const cdata = replaceSpans(raw, pairSpans(raw, { open: /<!\[CDATA\[/g, close: /\]\]>/g }), (span) => span.body);
  const params = replaceSpans(cdata, pairSpans(cdata, { open: /<ac:parameter/g, close: /<\/ac:parameter>/g, tagEnd: true }), () => " ");
  const anchors = replaceSpans(params, attrSpans(params, { open: /<a\s/gi, attr: /href="/gi }), (span) => ` ${span.cap} `);
  return stripTags(anchors)
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const squash = (text) => plainText(text).replace(/\s+/g, "");

function fencedBlocks(markdown) {
  return pairSpans(markdown, { open: /^```([^\n`]*)\n/gm, close: /^```\s*$/gm }).map((span) => ({
    lang: span.open[1].trim().toLowerCase(),
    body: span.body,
    start: span.start,
    end: span.end,
  }));
}

function htmlMacroBlocks(html) {
  return attrSpans(html, { open: /<ac:structured-macro/g, attr: /ac:name="/g, nonEmpty: true, close: /<\/ac:structured-macro>/g }).map((span) => {
    const name = span.cap.toLowerCase();
    const inner = span.body;
    const lang = (inner.match(/<ac:parameter ac:name="language">([^<]*)<\/ac:parameter>/) || [])[1] || "";
    const cdata = pairSpans(inner, { open: /<!\[CDATA\[/g, close: /\]\]>/g })[0];
    const body = cdata ? cdata.body : "";
    return { macro: name, lang: (name === "code" ? lang : name).toLowerCase(), body, start: span.start, end: span.end };
  });
}

function withoutRanges(text, ranges) {
  let out = "";
  let cursor = 0;
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    out += text.slice(cursor, range.start);
    cursor = Math.max(cursor, range.end);
  }
  return out + text.slice(cursor);
}

function markdownTables(text) {
  const tables = [];
  let current = [];
  const flush = () => {
    if (current.length >= 2) tables.push(current);
    current = [];
  };
  for (const line of text.split("\n")) {
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      current.push(line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => plainText(cell)));
    } else flush();
  }
  flush();
  return tables;
}

function htmlTables(text) {
  const tables = [];
  for (const table of pairSpans(text, { open: /<table/gi, close: /<\/table>/gi }).map((span) => span.full)) {
    const rows = pairSpans(table, { open: /<tr/gi, close: /<\/tr>/gi }).map((row) =>
      pairSpans(row.full, { open: /<t[hd]/gi, close: /<\/t[hd]>/gi, tagEnd: true }).map((cell) => plainText(cell.full)));
    if (rows.length) tables.push(rows);
  }
  return tables;
}

// 정규식 `[[({]+\s*"?([^\])}"\n]+?)"?\s*[\])}]+` 과 `([A-Za-z가-힣][\w가-힣]*)\s*(?:-->|---|->|==>)`를
// 같은 결과를 내는 선형 스캔으로 바꾼다 (RPL-373). 자세한 근거는 아래 각 함수 주석.
function diagramLabels(source) {
  const labels = new Set();
  for (const label of bracketLabels(source)) labels.add(label.trim());
  if (labels.size === 0) {
    for (const label of arrowLabels(source)) labels.add(label);
  }
  return [...labels].filter(Boolean);
}

const isWsChar = (ch) => /\s/.test(ch);
const isTerminatorChar = (ch) => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";

// 정규식 `\s*`를 한 번에 건너뛰는 인덱스: wsEnd[i] = i부터 연속된 \s의 끝.
function wsRunEnds(text) {
  const n = text.length;
  const ends = new Int32Array(n + 1);
  ends[n] = n;
  for (let i = n - 1; i >= 0; i--) ends[i] = isWsChar(text[i]) ? ends[i + 1] : i;
  return ends;
}

// `[[({]+\s*"?(X+?)"?\s*[\])}]+` (X = `\]`, `)`, `}`, `"`, `\n`이 아닌 문자).
// 같은 B 문자 run의 모든 시작 위치는 같은 결과이므로 run마다 첫 시작만 판정하면 된다.
function bracketLabels(text) {
  const n = text.length;
  const isB = (ch) => ch === "[" || ch === "(" || ch === "{";
  const isC = (ch) => ch === "]" || ch === ")" || ch === "}";
  const isX = (ch) => !isC(ch) && ch !== '"' && ch !== "\n";
  const wsEnd = wsRunEnds(text);
  const nonX = new Int32Array(n + 2); // nonX[i]: i 이상에서 X가 아닌 첫 위치(없으면 n)
  nonX[n] = n;
  for (let i = n - 1; i >= 0; i--) nonX[i] = isX(text[i]) ? nonX[i + 1] : i;
  const cRunEnd = new Int32Array(n + 1); // 닫는 괄호 연속 run의 끝
  cRunEnd[n] = n;
  for (let i = n - 1; i >= 0; i--) cRunEnd[i] = isC(text[i]) ? cRunEnd[i + 1] : i;
  // 정규식 `"?\s*[\])}]+` 가 c에서 매칭되면 그 끝, 아니면 -1.
  const tailEnd = (c) => {
    if (c >= n) return -1;
    const j = text[c] === '"' ? wsEnd[c + 1] : wsEnd[c];
    return j < n && isC(text[j]) ? cRunEnd[j] : -1;
  };
  const INF = n + 2;
  const nextTail = new Int32Array(n + 2);
  nextTail[n] = INF;
  nextTail[n + 1] = INF;
  for (let x = n - 1; x >= 0; x--) nextTail[x] = tailEnd(x) >= 0 ? x : nextTail[x + 1];
  // 그룹이 g0에서 시작할 수 있는지: 최소 c(>g0)의 꼬리가 X 구간 안에 있어야 한다.
  const groupOk = (g0) => g0 < n && nonX[g0] > g0 && nextTail[g0 + 1] <= nonX[g0];
  const labels = [];
  let i = 0;
  while (i < n) {
    if (!isB(text[i])) {
      i++;
      continue;
    }
    const a = i;
    let p = a;
    while (p < n && isB(text[p])) p++;
    let g0 = -1;
    // B run 전체를 쓰는 경우(가장 긴 시도 먼저): 뒤따르는 \s*, 그다음 "?
    for (let y = wsEnd[p]; y >= p; y--) {
      const candidate = y < n && text[y] === '"' ? y + 1 : y;
      if (groupOk(candidate)) {
        g0 = candidate;
        break;
      }
    }
    // 그 외에는 B run을 일부만 쓰는 경우. 이때 그룹은 B 문자 바로 뒤에서 시작한다.
    for (let q = p - 1; g0 < 0 && q > a; q--) if (groupOk(q)) g0 = q;
    if (g0 < 0) {
      i = p;
      continue;
    }
    const c = nextTail[g0 + 1];
    labels.push(text.slice(g0, c));
    i = tailEnd(c);
  }
  return labels;
}

// `([A-Za-z가-힣][\w가-힣]*)\s*(?:-->|---|->|==>)`. 단어 run 안의 시작 위치는 결과가 같으므로
// run의 첫 글자만 판정한다.
function arrowLabels(text) {
  const n = text.length;
  const isWord = (ch) => /[\w가-힣]/.test(ch);
  const isLetter = (ch) => /[A-Za-z가-힣]/.test(ch);
  const labels = [];
  let i = 0;
  while (i < n) {
    if (!isWord(text[i])) {
      i++;
      continue;
    }
    let r = i;
    while (r < n && isWord(text[r])) r++;
    let first = i;
    while (first < r && !isLetter(text[first])) first++;
    if (first < r) {
      let e = r;
      while (e < n && isWsChar(text[e])) e++;
      const arrow = text.startsWith("-->", e) || text.startsWith("---", e) || text.startsWith("==>", e) ? 3
        : text.startsWith("->", e) ? 2 : 0;
      if (arrow) {
        labels.push(text.slice(first, r));
        i = e + arrow;
        continue;
      }
    }
    i = r;
  }
  return labels;
}

// 정규식 `^#{1,6}\s+(.+?)\s*#*\s*$`(m 플래그)를 선형으로 구현한다 (RPL-373).
// 꼬리 `\s*#*\s*$`가 c에서 성공하는지와 그 끝(정규식의 우선순위 순서 결과)을 O(1)로 계산하고,
// 캡처는 `\s+`를 줄여 가며 가장 긴 것부터 시도한다. 제목 줄 사이의 \s 구간은 서로 겹치지 않는다.
function headingCaptures(text) {
  const n = text.length;
  // UTF-16 인덱스 기준으로 채운다. Uint8Array.from(text, …)은 코드 포인트로 순회해 서로게이트 쌍(이모지)에서 어긋난다 (RPL-373 F1).
  const ws = new Uint8Array(n);
  const term = new Uint8Array(n);
  for (let z = 0; z < n; z++) {
    ws[z] = isWsChar(text[z]) ? 1 : 0;
    term[z] = isTerminatorChar(text[z]) ? 1 : 0;
  }
  const wsEnd = wsRunEnds(text);
  const hashEnd = new Int32Array(n + 1);
  hashEnd[n] = n;
  for (let i = n - 1; i >= 0; i--) hashEnd[i] = text[i] === "#" ? hashEnd[i + 1] : i;
  const termOrEnd = new Int32Array(n + 1); // i 이상에서 첫 줄바꿈 문자 또는 끝
  termOrEnd[n] = n;
  for (let i = n - 1; i >= 0; i--) termOrEnd[i] = term[i] ? i : termOrEnd[i + 1];
  const prevTermOrEnd = new Int32Array(n + 1); // i 이하에서 마지막 줄바꿈 문자 또는 끝(없으면 -1)
  let last = -1;
  for (let i = 0; i <= n; i++) {
    if (i === n || term[i]) last = i;
    prevTermOrEnd[i] = last;
  }
  // 정규식 `\s*#*\s*$`가 c에서 매칭될 때의 끝. 실패하면 -1.
  const tailEnd = (c) => {
    const a = wsEnd[c];
    const b = hashEnd[a];
    if (b > a) {
      const y3 = prevTermOrEnd[wsEnd[b]];
      if (y3 >= b) return y3;
    }
    if (a === n) return n;
    const q = prevTermOrEnd[a];
    return q >= c ? q : -1;
  };
  const nextT = new Int32Array(n + 2);
  nextT[n + 1] = n + 2;
  nextT[n] = tailEnd(n) >= 0 ? n : n + 2;
  for (let x = n - 1; x >= 0; x--) nextT[x] = tailEnd(x) >= 0 ? x : nextT[x + 1];
  const captures = [];
  let i = 0;
  while (i < n) {
    if (text[i] !== "#" || !(i === 0 || term[i - 1])) {
      i++;
      continue;
    }
    const k = hashEnd[i] - i;
    const p0 = i + k;
    if (k < 1 || k > 6 || p0 >= n || !ws[p0]) {
      i++;
      continue;
    }
    const w = wsEnd[p0];
    let cap = null;
    let c = -1;
    for (let p = w; p > p0 && cap === null; p--) {
      if (p >= n || term[p]) continue;
      const cc = nextT[p + 1];
      if (cc <= termOrEnd[p]) {
        c = cc;
        cap = text.slice(p, cc);
      }
    }
    if (cap === null) {
      i++;
      continue;
    }
    captures.push(cap);
    i = tailEnd(c);
  }
  return captures;
}

function headings(text) {
  const found = headingCaptures(text).map((cap) => plainText(cap));
  for (const span of pairSpans(text, { open: /<h[1-6]/gi, close: /<\/h[1-6]>/gi, tagEnd: true })) found.push(plainText(span.body));
  return found.filter(Boolean);
}

function mathExpressions(prose) {
  const found = pairSpans(prose, { open: /\$\$/g, close: /\$\$/g, minBody: 1 }).map((span) => span.body);
  const parens = altPairSpans(prose, [
    { open: /\\\(/g, close: /\\\)/g },
    { open: /\\\[/g, close: /\\\]/g },
  ], 1);
  for (const span of parens) found.push(span.body);
  return found.map((expr) => expr.trim()).filter(Boolean);
}

// RPL-429: 승인 원본 문장은 개수와 무관하게 전부 초안에 남아야 한다. 한 문장이라도 빠지면 누락(BLOCK)이다.
// 문장은 아래 순서로만 "형식 변경"으로 낮춘다. 각 단계는 초안 문장 하나를 원본 문장 하나에만 대응시킨다(1:1).
//   1) 그대로 포함: 통과. 이 문장을 담은 초안 문장은 이미 대응된 것으로 표시한다.
//   2) 정규화 후 포함: 공백 전부·문장부호·따옴표·강조(*_`~)·URL 제거, 소문자화 후 포함하면
//      "표기만 변경"(format_changed). 숫자 사이의 `.`·`,`는 소수점·천단위이므로 지우지 않는다.
//      `-`는 부호일 수 있어 보존한다.
//   3) 근사 일치: 단어 집합 A(원본 문장)와 B(아직 대응되지 않은 초안 문장)에 대해
//      |A∩B| / max(|A|,|B|) ≥ 0.8인 문장 중 가장 높은 것을 고른다. 0.8은 단어 6개 중 1개 교체(0.83)는
//      허용하고, 2개 이상 빠지거나 바뀐 요약(0.67 이하)은 누락으로 보는 경계다.
//      공유되지 않은 단어 중 "핵심 토큰"이 있으면 근사로 보지 않는다(isKeyToken, approximateScore 참고).
//      - 숫자: 단위 없는 숫자(3 → 5, 1,000 → 1000)는 NUMBER_TOKEN이 잡지 못하므로 여기서 막는다.
//        영문 수사(one…twenty·hundred·thousand·zero·once·twice·dozen·million·billion), 한글 수사(한·두·세…열, 하나·둘·셋…, 단위 붙은 형태 포함).
//      - 부정: not·no·never·cannot(can't 포함)·without 등, 한글 않·못·없·아니, 독립 토큰 '안',
//        금지형 '마라/말 것'(마·말 계열), RPL-442: 말아야/말아야지/말자/말지, 안된다/안되/안돼.
//        '마음·말하다·말씀'은 정확히 일치하지 않으므로 부정이 아니다.
//        한쪽에만 있는 접두어 불·미·비는 나머지 단어가 반대쪽에 있을 때만 막는다
//        (불가능↔가능, 미지원↔지원). RPL-442: 영문 un·in·im·dis·non도 어근(3자 이상)이 반대쪽에 있을 때만
//        막는다(unsupported↔supported, inactive↔active. interest·import·under·display는 어근이 없으면 무시).
//        미국·비용처럼 대응 단어가 없으면 무시.
//      - 조건어: only·first·unless·except·always·never, 한글 만(정확히 일치)·먼저·반드시·항상.
//      - 어순: 공유 내용 토큰(2글자 이상)의 상대 순서가 뒤바뀌면(A…B ↔ B…A) 근사로 보지 않는다.
//        RPL-442: 영문 기능어(the·in·for 등)는 순서 비교에서 뺀다. 구절 삽입은 어순 역전이 아니다.
//      알려진 한계(미해결): 반의어(before/after, must/may, enabled/disabled, 증가/감소)는 단어 집합만으로
//      구분할 수 없어 잡지 않는다. 반의어 한 단어 교체는 근사 일치로 PASS될 수 있으며, 사람 검토가 필요하다.
//      근사 일치는 원본 문장 수의 20%(최소 1)까지만 허용한다. 넘는 문장은 누락이다.
//   4) 그 외: 누락(missing).
// 1:1 대응이 없으면 초안 문장 하나가 near-duplicate 원본 여러 개를 동시에 만족해 누락이 PASS로 뒤집힌다.
const PROSE_SIMILARITY = 0.8;
const PROSE_SIMILAR_CAP = 0.2;
const PROSE_NOISE = /[*_`~"'“”‘’「」『』!?;:。、…()[\]{}]|(?<!\d)[.,]|[.,](?!\d)/gu;
const NEGATION_EN = new Set(["not", "no", "never", "none", "nor", "cannot", "without", "neither", "nothing", "nobody", "nowhere", "unable"]);
const NEGATION_KO = ["않", "못", "없", "아니"];
// 독립 부정 토큰과 금지형 어미(하지 마라, 실행하지 말 것). '마'/'말' 계열은 정확히 이 형태만 본다. 마음·말하다는 제외.
// RPL-442: 금지형 '말아야/말아야지/말자/말지'와 부착형 '안된다/안되/안돼'도 부정이다. 마음·말하다·말씀은 정확히 일치하지 않으므로 제외된다.
const NEGATION_KO_TOKEN = /^(?:(?:안|마|말)(?:라|세요|십시오|시오|아라|아요|아|고|라고)?|안(?:된다|되|돼)|말(?:아야지?|자|지))$/u;
const NEGATION_PREFIXES_KO = ["불", "미", "비"];
// RPL-442: 영문 부정 접두어. 어근이 3자 이상이고 반대 문장에 있을 때만 뒤집힘으로 본다 (interest·import·under·display 오탐 방지).
const NEGATION_PREFIXES_EN = ["un", "in", "im", "dis", "non"];
const NUMBER_WORDS_EN = new Set(["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "hundred", "thousand", "million", "billion", "once", "twice", "dozen"]);
// RPL-442: 어순 비교에서 제외하는 방향 없는 영문 기능어(관사·be동사·전치사 in/of/for, 접속사). 구절 삽입(in every region)을
// 어순 역전으로 오판하지 않게 한다. 방향성 전치사(from·to·by·with·on·at)는 빼서 순서 비교에 남긴다
// (from A to B ↔ to A from B 같은 방향 전치 역전을 BLOCK하기 위함).
const FUNCTION_WORDS_EN = new Set(["the", "a", "an", "in", "of", "for", "is", "are", "be", "and", "or", "as"]);
// 한글 수사 단독, 또는 수사 + 단위(세개·두번) + 선택적 조사(세개의). 세대·한다는 매칭되지 않는다.
const NUMBER_WORDS_KO = /^(?:한|두|세|네|다섯|여섯|일곱|여덟|아홉|열|하나|둘|셋|넷|스물|서른|백|천)(?:개|명|번|가지|건|곳|단계|회|배|시간|년|개월)?(?:의|은|는|이|가|을|를|에|도)?$/u;
const CONDITION_EN = new Set(["only", "first", "unless", "except", "always", "never"]);
const CONDITION_KO = /^(?:만|먼저|반드시|항상)$/u;

const stripUrls = (text) => text.replace(URL_TOKEN, " ");
const normProse = (text) => stripUrls(text).normalize("NFC").replace(PROSE_NOISE, "").replace(/\s+/g, "").toLowerCase();
// 축약형은 부정이 드러나도록 먼저 펼친다: can't → cannot, don't/isn't → do not/is not.
const expandContractions = (text) => text.replace(/\bcan['’]t\b/gi, "cannot").replace(/\b([A-Za-z]+)n['’]t\b/gi, "$1 not");
// 어순을 보존한 토큰 목록. 집합은 proseTokenSet으로 만든다.
const proseTokenList = (text) => expandContractions(stripUrls(text).normalize("NFC"))
  .replace(PROSE_NOISE, " ").split(/\s+/).filter(Boolean).map((token) => token.toLowerCase());
const toTokenSet = (list) => ({ list, set: new Set(list) });
const isNegation = (token) => NEGATION_EN.has(token) || NEGATION_KO.some((mark) => token.includes(mark)) || NEGATION_KO_TOKEN.test(token);
const hasDigit = (token) => /\p{N}/u.test(token);
const isNumberWord = (token) => NUMBER_WORDS_EN.has(token) || NUMBER_WORDS_KO.test(token);
const isConditionWord = (token) => CONDITION_EN.has(token) || CONDITION_KO.test(token);
// 근사로 넘기면 안 되는 토큰. 공유되지 않은 단어에 이것이 있으면 의미가 바뀐 것이다.
const isKeyToken = (token) => hasDigit(token) || isNegation(token) || isNumberWord(token) || isConditionWord(token);
const isContentToken = (token) => [...token].length >= 2 && /[\p{L}\p{N}]/u.test(token);

function tokenOverlap(a, b) {
  const size = Math.max(a.size, b.size);
  if (size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / size;
}

// `from`에만 있는 단어에서 부정 접두어를 뗀 나머지가 `to`에 있으면 true (불가능 vs 가능, unsupported vs supported).
// minRest: 나머지 어근의 최소 길이(글자 수). 한글은 2, 영문은 3 (interest→terest 같은 우연한 일치를 막는다).
function prefixFlipped(from, to, prefixes, minRest) {
  for (const token of from) {
    if (to.has(token)) continue;
    for (const prefix of prefixes) {
      const rest = token.slice(prefix.length);
      if (token.startsWith(prefix) && [...rest].length >= minRest && to.has(rest)) return true;
    }
  }
  return false;
}

// 공유 내용 토큰 쌍 중 원본 순서와 초안 순서가 뒤바뀐 쌍이 하나라도 있으면 true (A…B ↔ B…A).
// 영문 기능어는 순서 비교에서 뺀다 (RPL-442).
function orderSwapped(aList, bList, bSet) {
  const firstA = new Map();
  aList.forEach((token, i) => { if (!firstA.has(token)) firstA.set(token, i); });
  const firstB = new Map();
  bList.forEach((token, i) => { if (!firstB.has(token)) firstB.set(token, i); });
  const shared = [...firstA.keys()].filter((token) => bSet.has(token) && isContentToken(token) && !FUNCTION_WORDS_EN.has(token));
  shared.sort((x, y) => firstA.get(x) - firstA.get(y));
  for (let i = 0; i < shared.length; i++) {
    for (let j = i + 1; j < shared.length; j++) {
      if (firstB.get(shared[i]) > firstB.get(shared[j])) return true;
    }
  }
  return false;
}

// 근사 일치 점수(a: 원본 문장, b: 초안 문장, 각각 {list, set}). 공유되지 않은 핵심 토큰, 접두어 반전,
// 어순 역전이 있으면 0(불일치)을 돌려준다.
// 알려진 한계: 반의어(before/after, must/may, enabled/disabled)는 판별하지 않는다. 단어 집합 비교로는 구분할 수 없다.
function approximateScore(a, b) {
  for (const token of a.set) if (!b.set.has(token) && isKeyToken(token)) return 0;
  for (const token of b.set) if (!a.set.has(token) && isKeyToken(token)) return 0;
  if (prefixFlipped(a.set, b.set, NEGATION_PREFIXES_KO, 2) || prefixFlipped(b.set, a.set, NEGATION_PREFIXES_KO, 2)) return 0;
  if (prefixFlipped(a.set, b.set, NEGATION_PREFIXES_EN, 3) || prefixFlipped(b.set, a.set, NEGATION_PREFIXES_EN, 3)) return 0;
  const score = tokenOverlap(a.set, b.set);
  if (score >= PROSE_SIMILARITY && orderSwapped(a.list, b.list, b.set)) return 0;
  return score;
}

// 문장 목록을 1:1로 분류한다. 결과 순서는 원본 문장 순서를 따른다.
function classifyProse(needles, facts) {
  const result = { normalized: [], similar: [], gone: [] };
  const claimed = new Set(); // 이미 어떤 원본 문장에 대응된 초안 문장 인덱스
  const claimFirst = (value) => {
    if (value === "") return;
    const at = facts.sentenceNorm.findIndex((norm, i) => !claimed.has(i) && norm.includes(value));
    if (at >= 0) claimed.add(at);
  };
  const approximate = [];
  // 1차: 그대로·정규화 일치를 먼저 확정하고, 대응 초안 문장을 점유한다.
  for (const needle of needles) {
    const value = normProse(needle);
    if (boundedIncludes(facts.plain, normCell(needle))) {
      claimFirst(value);
    } else if (value !== "" && facts.proseNorm.includes(value)) {
      result.normalized.push(needle);
      claimFirst(value);
    } else {
      approximate.push(needle);
    }
  }
  // 2차: 남은 문장을 근사 일치로 대응한다. 점유된 초안 문장은 다시 쓰지 않는다.
  const cap = Math.max(1, Math.floor(needles.length * PROSE_SIMILAR_CAP));
  for (const needle of approximate) {
    const tokens = toTokenSet(proseTokenList(needle));
    let best = -1;
    let bestScore = 0;
    facts.sentenceTokens.forEach((candidate, i) => {
      if (claimed.has(i)) return;
      const score = approximateScore(tokens, candidate);
      if (score >= PROSE_SIMILARITY && score > bestScore) {
        best = i;
        bestScore = score;
      }
    });
    if (best >= 0 && result.similar.length < cap) {
      claimed.add(best);
      result.similar.push(needle);
    } else {
      result.gone.push(needle);
    }
  }
  return result;
}

// keepLinks: 초안 쪽 후보는 URL이 든 문장도 포함한다(URL은 토큰·정규화 단계에서 제거). 원본 쪽은 기존처럼 제외한다.
function proseSentences(prose, { keepLinks = false } = {}) {
  const noTables = replaceSpans(prose, pairSpans(prose, { open: /<table/gi, close: /<\/table>/gi }), () => "\n");
  const noHeadings = replaceSpans(noTables, pairSpans(noTables, { open: /<h[1-6]/gi, close: /<\/h[1-6]>/gi }), () => "\n");
  const text = replaceSpans(
    noHeadings.replace(/<\/(p|li|div)>|<br\s*\/?>/gi, "\n"),
    pairSpans(noHeadings.replace(/<\/(p|li|div)>|<br\s*\/?>/gi, "\n"), { open: /\$\$/g, close: /\$\$/g, minBody: 1 }),
    () => "\n",
  );
  const sentences = [];
  for (const line of text.split("\n")) {
    if (/^\s*(\||#)/.test(line)) continue;
    const plain = plainText(line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ""));
    for (const sentence of plain.split(/(?<=[.!?。])\s+/)) {
      const value = sentence.trim();
      if (value.length >= 15 && (keepLinks || !/https?:\/\//.test(value))) sentences.push(value);
    }
  }
  return [...new Set(sentences)];
}

/** Splits a document into the content units that must survive publication. */
export function extractUnits(text) {
  const source = String(text);
  const fences = fencedBlocks(source);
  const macros = htmlMacroBlocks(source);
  const prose = withoutRanges(source, [...fences, ...macros]);
  const units = [];
  for (const heading of headings(source)) units.push({ kind: "heading", label: heading, needles: [heading] });
  const tables = [...markdownTables(prose), ...htmlTables(prose)];
  for (const rows of tables) {
    const cells = rows.flat().filter((cell) => cell && /[\p{L}\p{N}]/u.test(cell));
    units.push({ kind: "table", label: `표: ${rows[0].filter(Boolean).slice(0, 4).join(" / ")}`, needles: cells, match: "cell" });
  }
  for (const block of [...fences, ...macros.filter((m) => ["code", "mermaid", "mathblock", "math", "plantuml"].includes(m.macro))]) {
    const lines = block.body.split("\n").map((line) => line.trim()).filter(Boolean);
    if (DIAGRAM_LANGS.has(block.lang) || block.macro === "mermaid" || block.macro === "plantuml") {
      units.push({ kind: "diagram", label: `구조도(${block.lang || block.macro})`, needles: diagramLabels(block.body), source: block.body, match: "label" });
    } else if (MATH_LANGS.has(block.lang) || block.macro === "mathblock" || block.macro === "math") {
      units.push({ kind: "formula", label: `수식: ${lines[0] || ""}`.slice(0, 80), needles: [block.body], squash: true });
    } else if (BOX_DRAWING.test(block.body)) {
      units.push({ kind: "ui", label: `UI 예시: ${plainText(lines[0] || "").slice(0, 40)}`, needles: lines, match: "line" });
    } else {
      units.push({ kind: "code", label: `코드(${block.lang || "plain"}): ${(lines[0] || "").slice(0, 60)}`, needles: lines, match: "line" });
    }
  }
  for (const expr of mathExpressions(prose)) {
    units.push({ kind: "formula", label: `수식: ${expr.split("\n")[0]}`.slice(0, 80), needles: [expr], squash: true });
  }
  const proseText = plainText(replaceSpans(prose, pairSpans(prose, { open: /\$\$/g, close: /\$\$/g, minBody: 1 }), () => " "));
  for (const token of new Set(proseText.match(NUMBER_TOKEN) || [])) {
    units.push({ kind: "number", label: token.trim(), needles: [token.trim()], match: "number" });
  }
  for (const url of new Set(source.match(URL_TOKEN) || [])) units.push({ kind: "link", label: url, needles: [url] });
  // RPL-684: 승인 원본의 그림은 이름이 있으면 이름으로, 없으면 개수로 초안과 맞춘다.
  for (const el of visualElements(prose)) {
    units.push({ kind: "visual", label: el.name ? `그림: ${el.name}` : `그림(이름 없음): ${el.kind}`, name: el.name, needles: [] });
  }
  const sentences = proseSentences(prose);
  if (sentences.length > 0) units.push({ kind: "prose", label: "본문 문장", needles: sentences });
  return units;
}

const normCell = (text) => plainText(text).replace(/\s+/g, " ").trim();
const normNumber = (token) => token.replace(/\s+/g, "");

function codeLinesOf(raw) {
  const blocks = [...fencedBlocks(raw), ...htmlMacroBlocks(raw).filter((m) => m.macro === "code")];
  return {
    count: blocks.length,
    lines: new Set(blocks.flatMap((block) => block.body.split("\n").map(normCell).filter(Boolean))),
    diagramLabels: new Set(blocks.filter((b) => DIAGRAM_LANGS.has(b.lang)).flatMap((b) => diagramLabels(b.body).map(normCell))),
  };
}

function draftFacts(draft) {
  const raw = String(draft);
  const fences = fencedBlocks(raw);
  const macros = htmlMacroBlocks(raw);
  const prose = withoutRanges(raw, [...fences, ...macros]);
  const code = codeLinesOf(raw);
  const plain = plainText(raw);
  const draftSentences = proseSentences(withoutRanges(raw, [...fences, ...macros]), { keepLinks: true });
  return {
    raw,
    plain,
    squashed: squash(raw),
    proseNorm: normProse(plain),
    sentenceNorm: draftSentences.map(normProse),
    sentenceTokens: draftSentences.map((sentence) => toTokenSet(proseTokenList(sentence))),
    // Value-level views: a changed value must not hide inside a longer string.
    cells: new Set([...markdownTables(prose), ...htmlTables(prose)].flat(2).map(normCell).filter(Boolean)),
    codeLines: code.lines,
    codeBlockCount: code.count,
    diagramLabels: code.diagramLabels,
    numbers: new Set((plain.match(NUMBER_TOKEN) || []).map(normNumber)),
    hasTable: markdownTables(raw).length > 0 || /<table[\s>]/i.test(raw),
    hasDiagramSource: /```\s*(mermaid|plantuml|dot|graphviz)\b/i.test(raw) || /ac:name="(mermaid[^"]*|plantuml|drawio|gliffy|inc-drawio)"/i.test(raw),
    hasVisual: /<svg[\s>]/i.test(raw) || /ac:name="(drawio|gliffy|inc-drawio|mermaid[^"]*)"/i.test(raw) || /<ac:image[\s>]/i.test(raw),
    hasMath: pairSpans(raw, { open: /\$\$/g, close: /\$\$/g, minBody: 1 }).length > 0 || /ac:name="(mathblock|math|latex[^"]*|mathinline)"/i.test(raw),
    visuals: draftVisuals(prose),
  };
}

// Substring match that refuses to see "250ms" inside "1250ms" or "35%" inside "-35%".
function boundedIncludes(haystack, needle) {
  if (!needle) return true;
  const startsDigit = /^\d/.test(needle);
  const endsDigit = /\d$/.test(needle);
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const prev = haystack[at - 1] ?? "";
    const next = haystack[at + needle.length] ?? "";
    if (/[A-Za-z0-9_]/.test(prev) || (startsDigit && /[-+.,]/.test(prev))) continue;
    if (/[A-Za-z0-9_]/.test(next) || (endsDigit && /^[.,%]/.test(next) && /\d/.test(haystack[at + needle.length + 1] ?? ""))) continue;
    if (endsDigit && /\d/.test(next)) continue;
    return true;
  }
  return false;
}

function present(needle, facts, unit) {
  const value = normCell(needle);
  if (value === "") return true;
  switch (unit.match) {
    case "number":
      return facts.numbers.has(normNumber(value));
    case "cell":
      // Cells compare cell-to-cell while the draft keeps tables; text fallback only if all tables became text.
      return facts.cells.has(value) || (!facts.hasTable && boundedIncludes(facts.plain, value));
    case "label":
      return facts.diagramLabels.has(value) || facts.cells.has(value)
        || (!facts.hasDiagramSource && boundedIncludes(facts.plain, value));
    case "line":
      return facts.codeLines.has(value) || (facts.codeBlockCount === 0 && boundedIncludes(facts.plain, value));
    default:
      if (unit.squash) return boundedIncludes(facts.squashed, squash(needle));
      return boundedIncludes(facts.plain, value);
  }
}

export function baselineFacts(draft) {
  const facts = draftFacts(draft);
  const urls = (facts.raw.match(URL_TOKEN) || []).filter((url) => !/atlassian\.net/i.test(url));
  return {
    source_evidence: urls.length > 0,
    structure: facts.hasTable || facts.hasDiagramSource || facts.hasVisual || fencedBlocks(facts.raw).length > 0 || htmlMacroBlocks(facts.raw).some((m) => m.macro === "code"),
  };
}

/**
 * @returns {{verdict: "PASS"|"BLOCK", compared_against_original: boolean,
 *   baseline: {source_evidence: boolean, structure: boolean},
 *   missing: object[], format_changed: object[], render_unverified: object[]}}
 */
export function checkPublishDraft(draft, { original } = {}) {
  const facts = draftFacts(draft);
  const baseline = baselineFacts(draft);
  const missing = [];
  const formatChanged = [];
  const renderUnverified = [];
  if (!baseline.source_evidence) missing.push({ kind: "baseline", label: "원문 조회 근거(외부 원문 URL)가 없음" });
  if (!baseline.structure) missing.push({ kind: "baseline", label: "구조도·표·코드 같은 구조 자료가 없음" });

  if (typeof original === "string" && original.trim()) {
    const visualUnits = [];
    for (const unit of extractUnits(original)) {
      if (unit.kind === "visual") {
        visualUnits.push(unit);
        continue;
      }
      if (unit.kind === "prose") {
        const { normalized, similar, gone } = classifyProse(unit.needles, facts);
        if (normalized.length > 0) formatChanged.push({ kind: "prose", label: `${unit.label} 표기만 변경(문장부호·공백·강조)`, detail: `${normalized.length}/${unit.needles.length}문장` });
        if (similar.length > 0) formatChanged.push({ kind: "prose", label: `${unit.label} 일부 수정`, detail: `${similar.length}/${unit.needles.length}문장` });
        if (gone.length > 0) {
          missing.push({ kind: "prose", label: unit.label, detail: gone.slice(0, 12).join(", ") + (gone.length > 12 ? ` 외 ${gone.length - 12}건` : "") });
        }
        continue;
      }
      const absent = unit.needles.filter((needle) => !present(needle, facts, unit));
      if (absent.length > 0) {
        missing.push({ kind: unit.kind, label: unit.label, detail: absent.slice(0, 12).join(", ") + (absent.length > 12 ? ` 외 ${absent.length - 12}건` : "") });
        continue;
      }
      if (unit.kind === "diagram") {
        if (!facts.hasDiagramSource) formatChanged.push({ kind: "diagram", label: unit.label, detail: "원본 다이어그램 소스 → 다른 표현(라벨 보존)" });
        renderUnverified.push({ kind: "diagram", label: unit.label });
      } else if (unit.kind === "formula") {
        const sameNotation = /\$\$/.test(facts.raw) && facts.raw.includes(unit.needles[0]);
        if (!sameNotation) formatChanged.push({ kind: "formula", label: unit.label, detail: facts.hasMath ? "LaTeX → Confluence 수식 매크로" : "수식 → 일반 텍스트" });
        renderUnverified.push({ kind: "formula", label: unit.label });
      } else if (unit.kind === "table" && !unit.needles.every((cell) => facts.cells.has(normCell(cell)))) {
        formatChanged.push({ kind: "table", label: unit.label, detail: "표 → 일반 텍스트(셀 내용 보존)" });
      } else if (unit.kind === "ui") {
        renderUnverified.push({ kind: "ui", label: unit.label });
      }
    }
    matchVisualUnits(visualUnits, facts.visuals, missing, renderUnverified);
  }
  return {
    verdict: missing.length === 0 ? "PASS" : "BLOCK",
    compared_against_original: typeof original === "string" && original.trim() !== "",
    baseline,
    missing,
    format_changed: formatChanged,
    render_unverified: renderUnverified,
  };
}

export function formatReport(report) {
  const line = (item) => `  - [${item.kind}] ${item.label}${item.detail ? ` — ${item.detail}` : ""}`;
  const out = [
    `Tech Hive 게시 전 검사: ${report.verdict}${report.compared_against_original ? "" : " (승인 원본 비교 NOT_RUN: 기본 기준만 검사)"}`,
    `실제 누락: ${report.missing.length}`,
    ...report.missing.slice(0, 20).map(line),
    `표현 형식만 변경: ${report.format_changed.length}`,
    ...report.format_changed.map(line),
    `렌더링 미확인: ${report.render_unverified.length} (Confluence 화면 확인 전까지 NOT_RUN)`,
    ...report.render_unverified.map(line),
  ];
  if (report.missing.length > 20) out.splice(22, 0, `  … 외 ${report.missing.length - 20}건`);
  return out.join("\n");
}

// ── RPL-684: 시각 자료(그림·원본) 검사 ─────────────────────────────────
// 그림은 본문에 보이는 이미지(figure media-single, 원격 URL 마크다운 이미지·img, svg, ac:image)만 센다.
// media-group(파일 카드)은 그림이 아니다. 로컬 경로와 data: 이미지는 게시된 본문에서 보이지 않으므로 세지 않는다.
// 모든 탐색은 indexOf·길이 상한이 있는 짧은 정규식만 쓴다 (RPL-373).

const PENDING_VISUAL = "[시각 자료 첨부 예정:";
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|html?)$/i;
const LOCAL_FIGURE_MESSAGE = "로컬 경로 그림은 게시되지 않음. 첨부 예정 표시나 첨부 그림으로 바꾸세요";
const NAME_UNKNOWN_MESSAGE = "이름을 알 수 없어 개수로 대응. visual 검사로 확인";

function baseName(ref) {
  if (!ref) return null;
  const clean = String(ref).trim().split(/\s+/)[0].split(/[?#]/)[0];
  return clean.split(/[\\/]/).pop() || null;
}

const isRemoteRef = (ref) => /^https?:\/\//i.test(String(ref).trim());

function altName(alt) {
  const value = String(alt ?? "").trim();
  return IMAGE_EXT.test(value) ? value : null;
}

function attrOf(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return match ? match[1] : null;
}

// 여는 태그가 media-single인 figure만 돌려준다. 파일 카드(media-group)는 제외한다.
function figureSpans(text) {
  return pairSpans(text, { open: /<figure\b/gi, close: /<\/figure>/gi, tagEnd: true })
    .filter((span) => span.full.slice(0, span.full.indexOf(">") + 1).includes('data-type="media-single"'));
}

// 앞에서부터 한 번만 훑는다: `<`마다 다음 `>`까지만 본다 (`<[^>]*…>`는 닫는 `>`가 없을 때 O(n²)가 된다).
function mediaTags(text) {
  const out = [];
  let pos = 0;
  for (;;) {
    const lt = text.indexOf("<", pos);
    if (lt === -1) break;
    const gt = text.indexOf(">", lt + 1);
    if (gt === -1) break;
    const tag = text.slice(lt, gt + 1);
    if (tag.includes('data-type="media"')) {
      out.push({
        at: lt,
        id: attrOf(tag, "data-id")?.toLowerCase() ?? null,
        collection: attrOf(tag, "data-collection"),
        alt: attrOf(tag, "data-alt"),
      });
    }
    pos = gt + 1;
  }
  return out;
}

function indexesAll(text, needle) {
  const out = [];
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) out.push(at);
  return out;
}

// 본문(또는 원본 prose)의 그림 요소. local은 보이지 않는 로컬 경로·data: 이미지다.
// <img\b[^>]{0,2000}> 과 같은 구간({at, end})을 선형으로 찾는다. 다음 '>' 위치를 캐시해,
// 닫는 '>'가 없는 "<img"마다 2000자씩 다시 읽지 않는다(시작점마다 최대 2000자 스캔 방지).
export function imgTags(text) {
  const out = [];
  const open = /<img\b/gi;
  let gt = -2; // 캐시: 시작점 이후 첫 '>'의 위치(-1은 없음)
  let m;
  while ((m = open.exec(text))) {
    const from = m.index + m[0].length;
    if (gt !== -1 && gt < from) gt = text.indexOf(">", from);
    if (gt === -1 || gt - from > 2000) continue;
    out.push({ at: m.index, end: gt + 1 });
    open.lastIndex = gt + 1;
  }
  return out;
}

function visualElements(prose) {
  const els = [];
  for (const span of figureSpans(prose)) {
    const media = mediaTags(span.full)[0];
    if (media) els.push({ kind: "figure", name: altName(media.alt), local: false });
  }
  // 길이 상한은 선형 시간을 위한 것이다 (열린 기호가 많은 입력에서 시작점당 스캔을 제한).
  for (const match of prose.matchAll(/!\[([^\]\n]{0,300})\]\(([^)\n]{0,1000})\)/g)) {
    const ref = match[2].trim().split(/\s+/)[0] ?? "";
    els.push({ kind: "markdown", name: baseName(ref), local: !isRemoteRef(ref) });
  }
  for (const { at, end } of imgTags(prose)) {
    const src = attrOf(prose.slice(at, end), "src") ?? "";
    els.push({ kind: "img", name: baseName(src), local: !isRemoteRef(src) });
  }
  pairSpans(prose, { open: /<svg\b/gi, close: /<\/svg>/gi, tagEnd: true }).forEach(() => els.push({ kind: "svg", name: null, local: false }));
  const opens = indexesAll(prose, "<ac:image");
  const closes = indexesAll(prose, "</ac:image>");
  opens.forEach((at, i) => {
    const close = closes[lowerBound(closes, at)] ?? Infinity;
    const end = Math.min(close, opens[i + 1] ?? Infinity, prose.length);
    const file = prose.slice(at, end).match(/ri:filename="([^"]*)"/);
    els.push({ kind: "acimage", name: file ? baseName(file[1]) : null, local: false });
  });
  return els;
}

// 첨부 예정 표시: {name, closed}. 닫는 대괄호가 없거나 200자를 넘어 떨어져 있으면 closed false다.
// 이름 조각은 200자로 자른다(표시가 많은 입력에서도 선형 시간).
function pendingVisualMarkers(text) {
  const out = [];
  let close = -2; // 캐시: 닫는 대괄호 위치(-1은 없음). 같은 위치를 반복해서 찾지 않는다.
  for (const at of indexesAll(text, PENDING_VISUAL)) {
    const start = at + PENDING_VISUAL.length;
    if (close !== -1 && close < start) close = text.indexOf("]", start);
    if (close === -1 || close - start > 200) out.push({ name: text.slice(start, start + 200).trim(), closed: false });
    else out.push({ name: text.slice(start, close).trim(), closed: true });
  }
  return out;
}

function pendingVisualNames(text) {
  return pendingVisualMarkers(text).map((m) => m.name);
}

function draftVisuals(prose) {
  const els = visualElements(prose);
  const visible = els.filter((el) => !el.local);
  return {
    names: new Set(visible.map((el) => el.name).filter(Boolean)),
    unknown: visible.filter((el) => !el.name).length,
    localNames: new Set(els.filter((el) => el.local && el.name).map((el) => el.name)),
    pending: new Set(pendingVisualNames(prose)),
  };
}

// 1) 이름이 같은 그림은 이름으로 맞춘다. 2) 이름이 다른 것으로 확인된 그림과는 맞추지 않는다.
// 3) 남은 원본 그림은 초안의 "이름을 모르는 그림" 개수로만 맞춘다. 로컬 경로 그림은 게시되지 않은 것으로 BLOCK.
function matchVisualUnits(units, visuals, missing, renderUnverified) {
  const later = [];
  for (const unit of units) {
    if (!unit.name) {
      later.push({ unit, named: false });
    } else if (visuals.pending.has(unit.name)) {
      renderUnverified.push({ kind: "visual", label: unit.label, detail: "첨부 전" });
    } else if (visuals.names.has(unit.name)) {
      renderUnverified.push({ kind: "visual", label: unit.label });
    } else if (visuals.localNames.has(unit.name)) {
      missing.push({ kind: "visual", label: unit.label, detail: LOCAL_FIGURE_MESSAGE });
    } else {
      later.push({ unit, named: true });
    }
  }
  let pool = visuals.unknown;
  for (const { unit, named } of later) {
    if (pool > 0) {
      pool -= 1;
      renderUnverified.push({ kind: "visual", label: unit.label, detail: named ? NAME_UNKNOWN_MESSAGE : "이름이 없어 개수로 대응" });
    } else {
      missing.push({ kind: "visual", label: unit.label, detail: named ? "같은 이름의 그림이 없고 이름을 모르는 그림도 부족함" : "초안에 그림 개수가 부족함" });
    }
  }
}

// ── 시각 자료 게시 판정 (visual 하위 명령) ──────────────────────────────

export class VisualInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "VisualInputError";
  }
}

export const VISUAL_STEPS = ["prepare", "attach", "body", "download", "render"];
const MEDIA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF_CATEGORY = {
  link: "스타일·링크", script: "스크립트", img: "이미지·미디어", image: "이미지·미디어",
  source: "이미지·미디어", embed: "이미지·미디어", video: "이미지·미디어", audio: "이미지·미디어",
  iframe: "프레임", use: "참조", css: "CSS 글꼴·이미지",
};
const ADVICE = {
  prepare: "지금 고친 뒤 다시 올리세요. 다시 올리면 미디어 ID가 바뀌므로 본문·다운로드·렌더도 이 파일에 대해 다시 확인하세요.",
  attachMissing: "지금 올리세요. 다시 올리면 미디어 ID가 바뀌므로 본문·다운로드·렌더도 이 파일에 대해 다시 확인하세요.",
  attachListAgain: "목록을 끝까지 다시 조회하세요. 다시 올리지 마세요.",
  attachDuplicate: "같은 이름 첨부가 여러 건입니다. 사람이 확인하세요. 다시 올리지 마세요.",
  attachSize: "로컬 파일을 준비한 뒤 크기를 비교하세요.",
  body: "이 그림·원본 카드를 본문에 다시 넣으세요. 미디어 ID는 업로드 응답 값을 쓰세요.",
  bodyNoId: "업로드 응답의 미디어 ID를 manifest에 기록한 뒤 본문에 넣으세요.",
  download: "다시 내려받아 해시를 비교하세요.",
  render: "이 그림이 보이는 표면을 다시 관찰하세요.",
  renderStale: "본문 수정 뒤에 다시 관찰하세요.",
  renderTime: "getConfluenceContent 응답 JSON을 --body로 주세요. 본문 수정 시각(metadata.version.createdAt)이 있어야 관찰을 현재 본문과 비교할 수 있습니다.",
};

// 본문 HTML 주석(<!-- -->) 제거. 닫히지 않은 주석은 끝까지 주석으로 본다. indexOf만 쓰므로 선형이다.
function stripHtmlComments(html) {
  let out = "";
  let pos = 0;
  for (;;) {
    const open = html.indexOf("<!--", pos);
    if (open < 0) return out + html.slice(pos);
    out += `${html.slice(pos, open)} `;
    const close = html.indexOf("-->", open + 4);
    if (close < 0) return out;
    pos = close + 3;
  }
}

const ENTITY_NAMES = { amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">" };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (all, body) => {
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
    }
    return ENTITY_NAMES[body.toLowerCase()] ?? all;
  });
}

// href가 이 페이지(cid)의 첨부(name)를 가리키는지. 네트워크 조회 없이 문자열·URL 구문만 본다.
// 허용: 상대 경로, 또는 https://*.atlassian.net. 경로는 정확히 /wiki/download/attachments/<cid>/<name>.
function hrefPointsHere(raw, cid, name) {
  const h = decodeEntities(raw).trim();
  let u;
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith("//")) {
      u = new URL(h.startsWith("//") ? `https:${h}` : h);
      if (u.protocol !== "https:" || !u.hostname.endsWith(".atlassian.net") || u.username || u.password) return false;
    } else {
      u = new URL(h, "https://relative.invalid");
    }
  } catch {
    return false;
  }
  const parts = u.pathname.split("/");
  if (parts.length !== 6 || parts[1] !== "wiki" || parts[2] !== "download" || parts[3] !== "attachments" || parts[4] !== cid) return false;
  let decoded;
  try {
    decoded = decodeURIComponent(parts[5]);
  } catch {
    return false; // 깨진 % 인코딩은 던지지 않고 링크로 인정하지 않는다
  }
  return decoded === name;
}

// 여는 태그(<a ...>)에서 실제 href 속성 값만 읽는다. 속성을 앞에서부터 하나씩 읽어
// data-href나 따옴표 값 안의 "href=" 글자는 건너뛴다. 각 단계가 최소 한 글자를 넘어가므로 선형이다.
// 없으면 null, 값이 없으면 "" 를 돌려준다. 같은 이름이 여럿이면 첫 번째가 이긴다(HTML 파서와 같다).
function readHrefAttr(open) {
  const attr = /\s*([^\s=>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;
  const end = open.length - 1; // 닫는 '>'의 위치
  let pos = 2; // "<a" 다음
  while (pos < end) {
    attr.lastIndex = pos;
    const m = attr.exec(open);
    if (!m) {
      pos += 1;
      continue;
    }
    if (m[1].toLowerCase() === "href") return m[2] ?? m[3] ?? m[4] ?? "";
    pos = attr.lastIndex;
  }
  return null;
}

// 본문에 이 페이지 첨부를 가리키는 실제 <a href>가 있는지. 주석 안 링크와 빈 링크 글자는 제외한다.
function hasAttachmentLink(html, cid, name) {
  const src = stripHtmlComments(html);
  const anchor = /<a\s/gi;
  let m;
  while ((m = anchor.exec(src))) {
    const chunk = src.slice(m.index, m.index + 4000);
    const head = /^<a\s[^>]{0,2000}>/i.exec(chunk);
    if (!head) continue;
    const href = readHrefAttr(head[0]);
    if (href === null) continue;
    const after = chunk.slice(head[0].length);
    const end = /<\/a\s{0,10}>/i.exec(after);
    if (!end) continue;
    if (stripTags(after.slice(0, end.index)).trim() === "") continue;
    if (hrefPointsHere(href, cid, name)) return true;
  }
  return false;
}

function validName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 255 && name === name.trim()
    && name !== "." && !name.includes("..") && !/[\\/\u0000]/.test(name);
}

// manifest 검사. 잘못되면 VisualInputError(종료 2). media_id는 없거나 null이어도 된다(업로드 전).
export function parseVisualManifest(input) {
  const bad = (why) => {
    throw new VisualInputError(why);
  };
  if (!input || typeof input !== "object" || input.schema !== 1) bad("schema는 1이어야 합니다");
  if (typeof input.content_id !== "string" || !/^\d+$/.test(input.content_id)) bad("content_id는 숫자 문자열이어야 합니다");
  if (!Array.isArray(input.files) || input.files.length === 0) bad("files가 비어 있습니다");
  const files = input.files.map((f, i) => {
    if (!f || typeof f !== "object") bad(`files[${i}]가 객체가 아닙니다`);
    if (!validName(f.name)) bad(`files[${i}].name이 잘못되었습니다(경로 구분자·..·빈 이름 금지)`);
    if (f.role !== "preview" && f.role !== "source") bad(`files[${i}].role은 preview 또는 source여야 합니다`);
    if (typeof f.path !== "string" || f.path.trim() === "") bad(`files[${i}].path가 없습니다`);
    const hasId = f.media_id !== undefined && f.media_id !== null && f.media_id !== "";
    if (hasId && (typeof f.media_id !== "string" || !MEDIA_UUID.test(f.media_id))) bad(`files[${i}].media_id 형식이 잘못되었습니다`);
    const source = f.source === undefined ? [] : f.source;
    if (!Array.isArray(source) || source.some((s) => typeof s !== "string")) bad(`files[${i}].source는 파일 이름 배열이어야 합니다`);
    return {
      name: f.name,
      role: f.role,
      path: f.path,
      media_id: hasId ? f.media_id.toLowerCase() : null,
      source,
      source_note: typeof f.source_note === "string" ? f.source_note.trim() : "",
    };
  });
  const byName = new Map();
  for (const f of files) {
    if (byName.has(f.name)) bad("파일 이름이 중복됩니다");
    byName.set(f.name, f);
  }
  const linked = new Set();
  for (const f of files.filter((x) => x.role === "preview")) {
    if (f.source.length === 0 && !f.source_note) bad("preview에 원본(source) 연결 또는 source_note가 없습니다");
    for (const s of f.source) {
      const target = byName.get(s);
      if (!target || target.role !== "source") bad("preview의 source가 원본 파일을 가리키지 않습니다");
      linked.add(s);
    }
  }
  for (const f of files.filter((x) => x.role === "source")) {
    if (!linked.has(f.name)) bad("원본이 어떤 그림에도 연결되지 않았습니다");
  }
  return { schema: 1, content_id: input.content_id, files };
}

// 첨부 목록 응답을 {results, incomplete}로 정규화한다. 다음 페이지 표시가 있으면 incomplete다.
export function normalizeAttachments(raw) {
  const results = Array.isArray(raw) ? raw
    : Array.isArray(raw?.data?.results) ? raw.data.results
      : Array.isArray(raw?.results) ? raw.results : null;
  if (!results) throw new VisualInputError("첨부 목록 형식이 아닙니다");
  const present = (v) => v !== undefined && v !== null && v !== false && v !== "";
  const scopes = [raw, raw?.data].filter((o) => o && typeof o === "object" && !Array.isArray(o));
  const incomplete = scopes.some((o) => present(o.cursor) || present(o.next) || present(o.nextCursor)
    || present(o.next_cursor) || present(o._links?.next)
    || (o.pageInfo && typeof o.pageInfo === "object" && o.pageInfo.hasNextPage !== false));
  return { results, incomplete };
}

// 렌더 관찰 결과 검사. 잘못되면 VisualInputError(종료 2).
export function parseRenderObservations(raw) {
  const bad = (why) => {
    throw new VisualInputError(why);
  };
  if (!raw || !Array.isArray(raw.observations)) bad("observations 배열이 없습니다");
  return raw.observations.map((o) => {
    if (!o || typeof o !== "object") bad("observations 항목이 객체가 아닙니다");
    if (o.surface !== "pdf" && o.surface !== "web") bad("surface는 pdf 또는 web이어야 합니다");
    if (!Number.isFinite(Date.parse(o.observed_at))) bad("observed_at이 ISO 시각이 아닙니다");
    if (!Array.isArray(o.visible) || o.visible.some((v) => typeof v !== "string")) bad("visible은 파일 이름 배열이어야 합니다");
    const notVisible = o.not_visible === undefined ? [] : o.not_visible;
    if (!Array.isArray(notVisible) || notVisible.some((v) => typeof v !== "string")) bad("not_visible은 파일 이름 배열이어야 합니다");
    if (notVisible.some((v) => o.visible.includes(v))) bad("같은 관찰에서 한 그림이 visible과 not_visible에 동시에 있습니다");
    return { surface: o.surface, observed_at: o.observed_at, visible: o.visible, not_visible: notVisible };
  });
}

// HTML·SVG 원본이 읽는 상대 경로·외부 자원. 범주 이름 배열을 돌려준다(값 자체는 내보내지 않는다).
export function externalRefs(text) {
  const found = [];
  const needsBundle = (value) => {
    const v = String(value ?? "").trim();
    return v !== "" && !v.startsWith("#") && !/^data:/i.test(v);
  };
  const tagRe = /<(link|script|img|source|iframe|image|embed|video|audio|use)\b/gi;
  const attrRe = /\s(?:xlink:)?(?:href|src)\s*=\s*(["'])(.*?)\1/gi;
  let match;
  while ((match = tagRe.exec(text))) {
    const gt = text.indexOf(">", match.index);
    if (gt === -1) break;
    const tag = text.slice(match.index, gt + 1);
    attrRe.lastIndex = 0;
    let attr;
    while ((attr = attrRe.exec(tag))) {
      if (needsBundle(attr[2])) found.push(REF_CATEGORY[match[1].toLowerCase()]);
    }
    tagRe.lastIndex = gt + 1;
  }
  for (const m of text.matchAll(/url\(\s*["']?([^"')]{0,2000})["']?\s*\)/gi)) {
    if (needsBundle(m[1])) found.push(REF_CATEGORY.css);
  }
  for (const m of text.matchAll(/@import\s+["']([^"']{0,2000})["']/gi)) {
    if (needsBundle(m[1])) found.push(REF_CATEGORY.css);
  }
  return found;
}

const summarizeRefs = (cats) => {
  const counts = {};
  for (const c of cats) counts[c] = (counts[c] || 0) + 1;
  return Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ");
};

const SCOPE_TEXT = "파일·첨부·본문·다운로드와 PDF 또는 웹 한 화면의 그림 표시까지입니다. 모든 브라우저와 다른 계정 권한은 확인하지 않았습니다.";
const SURFACES = ["pdf", "web"];

// 표면별 그림의 최신 명시 기록을 합친다. 같은 시각이면 not_visible이 이긴다(visible을 먼저 적용하고 not_visible을 나중에 적용).
function surfaceStates(obs, names) {
  const wanted = new Set(names);
  const latest = new Map(SURFACES.map((s) => [s, new Map()]));
  for (const s of SURFACES) {
    const events = [];
    for (const o of obs) {
      if (o.surface !== s) continue;
      const t = Date.parse(o.observed_at);
      for (const n of o.visible) if (wanted.has(n)) events.push({ t, n, state: "visible", order: 0 });
      for (const n of o.not_visible) if (wanted.has(n)) events.push({ t, n, state: "not_visible", order: 1 });
    }
    events.sort((a, b) => a.t - b.t || a.order - b.order);
    for (const e of events) latest.get(s).set(e.n, e.state);
  }
  return { SURFACES, latest };
}

/**
 * 단계별 판정. 입력은 CLI가 읽어 넘긴다(이 함수는 I/O를 하지 않는다).
 * manifest: parseVisualManifest 결과. attachments: normalizeAttachments 결과 또는 undefined.
 * body: {html, id, updatedAt} 또는 undefined (updatedAt은 응답 JSON의 수정 시각, HTML이면 null).
 * downloads: Map(name → sha256 또는 null) 또는 undefined. downloadsSameAsLocal: 로컬 원본과 같은 실제 경로인 이름의 Set.
 * local: Map(name → {size, sha256, text}). render: parseRenderObservations 결과 또는 undefined.
 */
export function checkVisualPublish({ manifest, attachments, body, downloads, downloadsSameAsLocal, local, render }) {
  const cid = manifest.content_id;
  const all = manifest.files;
  const previews = all.filter((f) => f.role === "preview");
  const previewNames = previews.map((f) => f.name);
  const applies = (step, f) => (step === "render" ? f.role === "preview" : true);
  const status = {}; // status[name][step] = {status, reason, advice}
  for (const f of all) status[f.name] = {};
  const rec = (step, name, value, reason = "", advice = "") => {
    status[name][step] = { status: value, reason, advice };
  };
  const localOf = (name) => local?.get(name) ?? { size: null, sha256: null, text: null };

  for (const f of all) {
    const L = localOf(f.name);
    if (L.size === null) rec("prepare", f.name, "FAIL", "로컬 파일이 없음", ADVICE.prepare);
    else if (L.size === 0) rec("prepare", f.name, "FAIL", "빈 파일", ADVICE.prepare);
    else if (typeof L.text === "string") {
      const refs = externalRefs(L.text);
      if (refs.length > 0) rec("prepare", f.name, "FAIL", `상대 경로 또는 외부 자원 ${refs.length}건(${summarizeRefs(refs)}). 한 파일로 합쳐 다시 만드세요`, ADVICE.prepare);
      else rec("prepare", f.name, "PASS");
    } else rec("prepare", f.name, "PASS");
  }

  for (const f of all) {
    const L = localOf(f.name);
    if (!attachments) {
      rec("attach", f.name, "NOT_RUN", "첨부 목록 미제공", ADVICE.attachListAgain);
      continue;
    }
    const hits = attachments.results.filter((a) => a && typeof a === "object" && a.title === f.name);
    if (hits.length >= 2) {
      rec("attach", f.name, "FAIL", `같은 이름 첨부 ${hits.length}건(중복, 사람이 확인)`, ADVICE.attachDuplicate);
    } else if (hits.length === 0) {
      if (attachments.incomplete) rec("attach", f.name, "NOT_RUN", "목록이 완전하지 않아(다음 페이지) 없음으로 단정하지 않음", ADVICE.attachListAgain);
      else rec("attach", f.name, "FAIL", "첨부 없음", ADVICE.attachMissing);
    } else {
      const a = hits[0];
      const why = [];
      if (a.status !== "current") why.push("current 상태가 아님");
      if (String(a.contentId) !== cid) why.push("다른 페이지에 붙어 있음");
      if (L.size !== null && Number(a.fileSize) !== L.size) why.push("크기가 로컬 파일과 다름");
      if (why.length > 0) rec("attach", f.name, "FAIL", why.join(", "), ADVICE.attachMissing);
      else if (attachments.incomplete) rec("attach", f.name, "NOT_RUN", "목록이 더 있어 중복 여부를 확인하지 못함", ADVICE.attachListAgain);
      else if (L.size === null) rec("attach", f.name, "NOT_RUN", "로컬 파일이 없어 크기 비교 불가", ADVICE.attachSize);
      else rec("attach", f.name, "PASS");
    }
  }

  const bodyUnlisted = []; // 본문에 남은 manifest 밖 또는 깨진 첨부 예정 표시
  if (!body) {
    for (const f of all) rec("body", f.name, "NOT_RUN", "본문 미제공", ADVICE.body);
  } else if (body.id !== null && body.id !== undefined && String(body.id) !== cid) {
    for (const f of all) rec("body", f.name, "FAIL", "본문의 페이지 ID가 content_id와 다름", ADVICE.body);
  } else {
    const html = body.html;
    const markers = pendingVisualMarkers(html);
    const pending = markers.map((m) => m.name);
    // 본문에 첨부 예정 표시가 하나라도 남으면 body는 FAIL이다. manifest에 없는 이름, 이름이 깨진 표시도 포함한다.
    const listed = new Set(all.map((f) => f.name));
    for (const m of markers) {
      if (!m.closed || !m.name || !listed.has(m.name)) {
        bodyUnlisted.push({ name: m.name, label: m.closed && m.name ? m.name : "(이름이 깨진 표시)" });
      }
    }
    const figures = figureSpans(html);
    const figureMedia = figures.flatMap((span) => mediaTags(span.full));
    const cardMedia = mediaTags(html).filter((m) => !figures.some((s) => m.at >= s.start && m.at < s.end));
    const collection = `contentId-${cid}`;
    const plain = plainText(html);
    for (const f of all) {
      if (pending.includes(f.name)) {
        rec("body", f.name, "FAIL", "[시각 자료 첨부 예정] 표시가 본문에 남아 있음", ADVICE.body);
      } else if (f.role === "preview") {
        if (!f.media_id) rec("body", f.name, "NOT_RUN", "미디어 ID 없음", ADVICE.bodyNoId);
        else if (figureMedia.some((m) => m.id === f.media_id && m.collection === collection)) rec("body", f.name, "PASS");
        else if (cardMedia.some((m) => m.id === f.media_id)) rec("body", f.name, "FAIL", "그림이 그림 칸이 아니라 파일 카드(media-group)로만 있음", ADVICE.body);
        else if (figureMedia.some((m) => m.collection === collection)) rec("body", f.name, "FAIL", "본문 미디어 ID가 manifest와 다름(재업로드 후 본문 미갱신 가능)", ADVICE.body);
        else rec("body", f.name, "FAIL", "본문에 그림이 없음", ADVICE.body);
      } else if (f.media_id && cardMedia.some((m) => m.id === f.media_id && m.collection === collection)) {
        rec("body", f.name, "PASS");
      } else if (hasAttachmentLink(html, cid, f.name)) {
        // 파일 이름이 글자로만 있으면 통과하지 않는다. 이 페이지 첨부를 가리키는 실제 링크만 인정한다(MAJOR 2).
        if (f.media_id) rec("body", f.name, "PASS");
        else rec("body", f.name, "NOT_RUN", "미디어 ID 없음", ADVICE.bodyNoId);
      } else if (!f.media_id) {
        rec("body", f.name, "NOT_RUN", "미디어 ID 없음", ADVICE.bodyNoId);
      } else if (boundedIncludes(plain, normCell(f.name))) {
        rec("body", f.name, "FAIL", "파일 이름만 적혀 있고 열 수 있는 카드나 링크가 없음", ADVICE.body);
      } else {
        rec("body", f.name, "FAIL", "원본 파일 카드나 파일 이름이 본문에 없음", ADVICE.body);
      }
    }
  }

  for (const f of all) {
    const L = localOf(f.name);
    if (!downloads) rec("download", f.name, "NOT_RUN", "다운로드 폴더 미제공", ADVICE.download);
    else if (downloadsSameAsLocal?.has(f.name)) rec("download", f.name, "NOT_RUN", "로컬 원본과 같은 경로라 내려받은 증거가 아님", ADVICE.download);
    else if (L.sha256 === null) rec("download", f.name, "NOT_RUN", "로컬 파일이 없어 비교 불가", ADVICE.download);
    else if (!downloads.has(f.name) || downloads.get(f.name) === null) rec("download", f.name, "NOT_RUN", "내려받은 파일이 없음", ADVICE.download);
    else if (downloads.get(f.name) === L.sha256) rec("download", f.name, "PASS");
    else rec("download", f.name, "FAIL", "내려받은 파일의 sha256이 로컬 파일과 다름", ADVICE.download);
  }

  // 본문 수정 시각보다 먼저 본 관찰은 현재 본문의 증거가 아니다.
  // 수정 시각을 확인하지 못하면 관찰을 현재 본문과 비교할 수 없으므로 유효 관찰은 0개다(MAJOR 1).
  const observations = render ?? [];
  const bodyTimeOk = Boolean(body) && typeof body.updatedAt === "string" && Number.isFinite(Date.parse(body.updatedAt));
  const updatedMs = bodyTimeOk ? Date.parse(body.updatedAt) : Number.NaN;
  const usable = bodyTimeOk ? observations.filter((o) => Date.parse(o.observed_at) >= updatedMs) : [];
  const staleOnly = bodyTimeOk && observations.length > 0 && usable.length === 0;
  const { latest, SURFACES: surfaces } = surfaceStates(usable, previewNames);
  const stateOf = (s, n) => latest.get(s)?.get(n) ?? null;
  const surfaceFull = (s) => previewNames.every((n) => stateOf(s, n) === "visible");
  const surfaceHidden = (s, n) => stateOf(s, n) === "not_visible";
  const visibleCount = (s) => previewNames.filter((n) => stateOf(s, n) === "visible").length;
  // 한 표면에서 모든 그림이 보이면 그 표면으로 PASS. 아니면 확인이 가장 많은 표면 하나만 본다(동점은 pdf). 표면을 섞지 않는다.
  const fullName = surfaces.find((s) => surfaceFull(s));
  const chosen = fullName ?? [...surfaces].sort((a, b) => visibleCount(b) - visibleCount(a))[0];
  for (const f of previews) {
    const hiddenOn = surfaces.find((s) => surfaceHidden(s, f.name));
    if (observations.length === 0) rec("render", f.name, "NOT_RUN", "렌더 관찰 없음", ADVICE.render);
    else if (!bodyTimeOk) rec("render", f.name, "NOT_RUN", "본문 수정 시각을 확인하지 못해 현재 본문의 관찰인지 알 수 없음", ADVICE.renderTime);
    else if (staleOnly) rec("render", f.name, "NOT_RUN", "본문 마지막 수정 전 관찰", ADVICE.renderStale);
    else if (hiddenOn) rec("render", f.name, "FAIL", `${hiddenOn} 표면에서 보이지 않음`, ADVICE.render);
    else if (fullName) rec("render", f.name, "PASS");
    else if (stateOf(chosen, f.name) === "visible") rec("render", f.name, "PASS");
    else rec("render", f.name, "NOT_RUN", `${chosen} 표면에 기록 없음`, ADVICE.render);
  }
  // 표면별 한 화면 확인. 모든 그림이 보이면 PASS, 명시적으로 안 보이면 FAIL, 그 밖은 NOT_RUN(강제 실패 아님).
  const surfaceCheck = (s) => {
    if (!bodyTimeOk || usable.length === 0) return "NOT_RUN";
    if (surfaceFull(s)) return "PASS";
    if (previewNames.some((n) => surfaceHidden(s, n))) return "FAIL";
    return "NOT_RUN";
  };

  const steps = VISUAL_STEPS.map((step) => {
    const items = all.filter((f) => applies(step, f)).map((f) => ({ name: f.name, ...status[f.name][step] }));
    const failed = items.filter((x) => x.status === "FAIL");
    const notRun = items.filter((x) => x.status === "NOT_RUN");
    const extra = step === "body" ? bodyUnlisted.map((m) => `manifest에 없는 첨부 예정 표시가 남아 있음: ${m.label}`) : [];
    let value = "PASS";
    if (failed.length > 0 || extra.length > 0) value = "FAIL";
    else if (notRun.length > 0 || items.length === 0) value = "NOT_RUN";
    const problems = [...failed, ...notRun].map((x) => `${x.name}: ${x.reason}`);
    const parts = [...problems, ...extra];
    const detail = parts.length === 0 ? "모든 파일 통과" : parts.join("; ");
    return { step, status: value, detail };
  });

  const findings = [];
  for (const step of VISUAL_STEPS) {
    for (const f of all) {
      if (!applies(step, f)) continue;
      const s = status[f.name][step];
      if (s.status !== "PASS") findings.push({ kind: step, label: f.name, detail: s.reason });
    }
  }
  for (const m of bodyUnlisted) {
    findings.push({ kind: "body", label: m.label, detail: "manifest에 없는 첨부 예정 표시가 남아 있음" });
  }

  // 재개: 처음 PASS가 아닌 단계의 파일만. 안내는 파일별 상태에 맞춘다.
  const firstIdx = steps.findIndex((s) => s.status !== "PASS");
  let resume = null;
  if (firstIdx >= 0) {
    const from = steps[firstIdx].step;
    const files = all.filter((f) => applies(from, f) && status[f.name][from].status !== "PASS");
    const rerun = from === "prepare" ? VISUAL_STEPS
      : from === "attach" ? VISUAL_STEPS.slice(1)
        : VISUAL_STEPS.slice(VISUAL_STEPS.indexOf(from));
    resume = {
      content_id: cid,
      from_step: from,
      files: files.map((f) => f.name),
      steps_for_these_files: rerun,
      advice: [
        ...files.map((f) => ({ file: f.name, text: status[f.name][from].advice || "이 단계부터 이 파일만 다시 확인하세요." })),
        ...bodyUnlisted.map((m) => ({ file: m.label, text: "그 파일을 manifest에 추가해 올리거나, 필요 없는 표시면 본문에서 지우세요" })),
      ],
      unlisted_markers: bodyUnlisted.map((m) => m.label),
    };
  }

  const bodyTime = !body ? "미제공" : bodyTimeOk ? "확인됨" : "미확인";
  const verdict = steps.every((s) => s.status === "PASS") ? "COMPLETE" : "PARTIAL";
  return {
    verdict,
    content_id: cid,
    steps,
    findings,
    body_time_check: bodyTime,
    pdf_check: surfaceCheck("pdf"),
    web_screen_check: surfaceCheck("web"),
    account_check: "NOT_RUN(이 검사기가 확인하지 않음)",
    scope: SCOPE_TEXT,
    file_status: all.map((f) => ({
      name: f.name,
      role: f.role,
      steps: Object.fromEntries(VISUAL_STEPS.filter((s) => applies(s, f)).map((s) => [s, status[f.name][s].status])),
    })),
    resume,
  };
}

export function formatVisualReport(report) {
  const out = [
    `Tech Hive 시각 자료 게시 검사: ${report.verdict} (content_id ${report.content_id})`,
    ...report.steps.map((s) => `  - ${s.step}: ${s.status} — ${s.detail}`),
    `pdf 화면 확인: ${report.pdf_check}${report.pdf_check === "NOT_RUN" ? " (pdf 관찰 없음 또는 본문 수정 전 관찰)" : ""}`,
    `web 화면 확인: ${report.web_screen_check}${report.web_screen_check === "NOT_RUN" ? " (웹 화면 관찰 없음 또는 본문 수정 전 관찰)" : ""}`,
    `다른 계정 권한 확인: ${report.account_check}`,
  ];
  if (report.verdict === "COMPLETE") out.push(`완료 범위: ${SCOPE_TEXT}`);
  if (report.body_time_check === "미확인") out.push("본문 수정 시각 미확인: 렌더 관찰을 현재 본문과 비교할 수 없어 그림 표시는 확인되지 않은 것으로 봅니다.");
  if (report.resume) {
    const unlisted = report.resume.unlisted_markers?.length ? `, manifest 밖 표시 ${report.resume.unlisted_markers.join(", ")}` : "";
    out.push(`재개: 단계 ${report.resume.from_step}, 파일 ${report.resume.files.join(", ") || "없음"}${unlisted}`);
    for (const a of report.resume.advice) out.push(`  - ${a.file}: ${a.text}`);
  }
  return out.join("\n");
}
