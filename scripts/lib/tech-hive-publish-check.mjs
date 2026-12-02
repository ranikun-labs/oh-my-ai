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

export function plainText(text) {
  return String(text)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<ac:parameter[^>]*>[\s\S]*?<\/ac:parameter>/g, " ")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>/gi, " $1 ")
    .replace(/<[^>]+>/g, " ")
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
  const blocks = [];
  const re = /^```([^\n`]*)\n([\s\S]*?)^```\s*$/gm;
  let match;
  while ((match = re.exec(markdown))) {
    blocks.push({ lang: match[1].trim().toLowerCase(), body: match[2], start: match.index, end: re.lastIndex });
  }
  return blocks;
}

function htmlMacroBlocks(html) {
  const blocks = [];
  const re = /<ac:structured-macro[^>]*ac:name="([^"]+)"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g;
  let match;
  while ((match = re.exec(html))) {
    const name = match[1].toLowerCase();
    const lang = (match[2].match(/<ac:parameter ac:name="language">([^<]*)<\/ac:parameter>/) || [])[1] || "";
    const body = (match[2].match(/<!\[CDATA\[([\s\S]*?)\]\]>/) || [])[1] || "";
    blocks.push({ macro: name, lang: (name === "code" ? lang : name).toLowerCase(), body, start: match.index, end: re.lastIndex });
  }
  return blocks;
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
  for (const table of text.match(/<table[\s\S]*?<\/table>/gi) || []) {
    const rows = (table.match(/<tr[\s\S]*?<\/tr>/gi) || []).map((row) =>
      (row.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) || []).map((cell) => plainText(cell)));
    if (rows.length) tables.push(rows);
  }
  return tables;
}

function diagramLabels(source) {
  const labels = new Set();
  for (const match of source.matchAll(/[[({]+\s*"?([^\])}"\n]+?)"?\s*[\])}]+/g)) labels.add(match[1].trim());
  if (labels.size === 0) {
    for (const match of source.matchAll(/([A-Za-z가-힣][\w가-힣]*)\s*(?:-->|---|->|==>)/g)) labels.add(match[1]);
  }
  return [...labels].filter(Boolean);
}

function headings(text) {
  const found = [];
  for (const match of text.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) found.push(plainText(match[1]));
  for (const match of text.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)) found.push(plainText(match[1]));
  return found.filter(Boolean);
}

function mathExpressions(prose) {
  const found = [];
  for (const match of prose.matchAll(/\$\$([\s\S]+?)\$\$/g)) found.push(match[1]);
  for (const match of prose.matchAll(/\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g)) found.push(match[1] || match[2]);
  return found.map((expr) => expr.trim()).filter(Boolean);
}

// Up to 20% (at least one) of approved prose sentences may be lightly edited (typo, link
// text); more than that is a re-summary of approved research.
const PROSE_TOLERANCE = 0.2;

function proseSentences(prose) {
  const text = prose
    .replace(/<table[\s\S]*?<\/table>/gi, "\n").replace(/<h[1-6][\s\S]*?<\/h[1-6]>/gi, "\n")
    .replace(/<\/(p|li|div)>|<br\s*\/?>/gi, "\n").replace(/\$\$[\s\S]+?\$\$/g, "\n");
  const sentences = [];
  for (const line of text.split("\n")) {
    if (/^\s*(\||#)/.test(line)) continue;
    const plain = plainText(line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ""));
    for (const sentence of plain.split(/(?<=[.!?。])\s+/)) {
      const value = sentence.trim();
      if (value.length >= 15 && !/https?:\/\//.test(value)) sentences.push(value);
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
  const proseText = plainText(prose.replace(/\$\$[\s\S]+?\$\$/g, " "));
  for (const token of new Set(proseText.match(NUMBER_TOKEN) || [])) {
    units.push({ kind: "number", label: token.trim(), needles: [token.trim()], match: "number" });
  }
  for (const url of new Set(source.match(URL_TOKEN) || [])) units.push({ kind: "link", label: url, needles: [url] });
  const sentences = proseSentences(prose);
  if (sentences.length > 0) units.push({ kind: "prose", label: "본문 문장", needles: sentences, tolerance: PROSE_TOLERANCE });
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
  return {
    raw,
    plain,
    squashed: squash(raw),
    // Value-level views: a changed value must not hide inside a longer string.
    cells: new Set([...markdownTables(prose), ...htmlTables(prose)].flat(2).map(normCell).filter(Boolean)),
    codeLines: code.lines,
    codeBlockCount: code.count,
    diagramLabels: code.diagramLabels,
    numbers: new Set((plain.match(NUMBER_TOKEN) || []).map(normNumber)),
    hasTable: markdownTables(raw).length > 0 || /<table[\s>]/i.test(raw),
    hasDiagramSource: /```\s*(mermaid|plantuml|dot|graphviz)\b/i.test(raw) || /ac:name="(mermaid[^"]*|plantuml|drawio|gliffy|inc-drawio)"/i.test(raw),
    hasVisual: /<svg[\s>]/i.test(raw) || /ac:name="(drawio|gliffy|inc-drawio|mermaid[^"]*)"/i.test(raw) || /<ac:image[\s>]/i.test(raw),
    hasMath: /\$\$[\s\S]+?\$\$/.test(raw) || /ac:name="(mathblock|math|latex[^"]*|mathinline)"/i.test(raw),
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
    for (const unit of extractUnits(original)) {
      const absent = unit.needles.filter((needle) => !present(needle, facts, unit));
      if (unit.tolerance !== undefined && absent.length > 0 && absent.length <= Math.max(1, Math.floor(unit.needles.length * unit.tolerance))) {
        formatChanged.push({ kind: unit.kind, label: `${unit.label} 일부 수정`, detail: `${absent.length}/${unit.needles.length}문장` });
        continue;
      }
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
