#!/usr/bin/env node

// Advisory structure check for Korean F1 development reports. It does not
// verify the truth of URLs, SHAs, test results, reviewer independence, or gates.

import fs from "node:fs";
import { types as utilTypes } from "node:util";
import { pathToFileURL } from "node:url";
import { validateOpaqueIdentity } from "./lib/pending-handoff-identity.mjs";

const REQUIRED_SECTIONS = [
  "문제",
  "사용자에게 달라지는 점",
  "서비스 기능",
  "이번 변경",
  "검증",
  "아직 안 되는 것",
  "다음 행동",
  "근거",
];
const AI_STATUS_SECTION = "AI 실행 현황";
const AI_STATUS_HEADERS = [
  "agent id",
  "실제 역할",
  "실제 참여",
  "spawn events",
  "resume events",
  "continue events",
  "요청 model/reasoning/fast·출처",
  "운영 선호·출처",
  "실효 model/reasoning/fast·출처",
  "실제 작업·상태",
  "공식 토큰·비용·구간·출처",
];
const AI_STATUS_SUMMARY_LINES = [
  /^[-*] 관측 범위:[ \t]*(?:complete|partial|unknown)[ \t]*$/iu,
  /^[-*] 확인된 참여자 수:[ \t]*\d+[ \t]*$/u,
  /^[-*] 전체 참여자 수:[ \t]*(?:\d+|UNKNOWN)[ \t]*$/u,
];
const OBSERVATION_COVERAGES = new Set(["complete", "partial", "unknown"]);
const HTML_PRE_OPEN = /^<pre(?=[ \t/>])[^>]*>/iu;
const HTML_BLOCK_TAG = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t/>]|$)/iu;
const HTML_TAG_NAME = "[A-Za-z][A-Za-z0-9-]*";
const HTML_ATTRIBUTE = "[ \\t]+[^\\s\"'<>/=]+(?:[ \\t]*=[ \\t]*(?:\"[^\"]*\"|'[^']*'|[^ \\t\"'=<>`]+))?";
const HTML_TAG = `(?:</${HTML_TAG_NAME}[ \\t]*>|<${HTML_TAG_NAME}(?:${HTML_ATTRIBUTE})*[ \\t]*/?>)`;
const STANDALONE_HTML_TAG = new RegExp(`^ {0,3}${HTML_TAG}[ \\t]*$`, "u");
const THEMATIC_BREAK = /^ {0,3}(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/u;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/u;
const BLOCK_QUOTE_MARKER = /^ {0,3}>[ \t]?/u;
const LINK_REFERENCE_START = /^ {0,3}\[(?:[^\[\]\\]|\\.)+\]:/u;
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[((?:[^\[\]\\]|\\.)+)\]:[ \t]*(?:<([^<>]*)>|([^<> \t]+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/u;
// Recognize a plain-text line with a single full reference link. Other bracket
// or angle syntax may enclose apparent links in Markdown or HTML attributes.
const EXPLICIT_REFERENCE_LINK = /^([^\[\]<>]*)\[[^\[\]\\\x00<>]+\]\[((?:[^\[\]\\\x00<>]|\\[^\x00]){1,999})\][^\[\]<>]*$/u;
const MARKDOWN_LIST_ITEM = /^ {0,3}([-+*]|\d{1,9}[.)])[ \t]{1,4}(?=\S)/u;
const LIST_CONTEXT_ITEM = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)|$)/u;
const PARAGRAPH_INTERRUPTING_LIST_MARKER = /^(?:[-+*]|0*1[.)])$/u;
const F1_SECTION_HEADING = /^ {0,3}(#{1,2})(?:[ \t]+(.*))?$/u;

const EVIDENCE_STATUSES = new Set(["PASS", "FAIL", "NOT_RUN", "BLOCKED", "UNKNOWN"]);
const OWNER_STATUSES = new Set(["APPROVED", "PENDING", "BLOCKED", "UNKNOWN", "NOT_REQUIRED"]);
const STATUS_LABELS = ["Native Test", "CI", "Independent Review", "Runtime E2E", "Owner Gate"];
const REQUIRED_REPORT_FIELDS = [
  { section: "서비스 기능", label: "서비스명", requireDescription: true },
  { section: "서비스 기능", label: "기능명", requireDescription: true },
  { section: "서비스 기능", label: "현재 사용자 기능", requireDescription: true },
  { section: "이번 변경", label: "실제 변경" },
  { section: "검증", label: "구현 상태" },
  { section: "검증", label: "검증 상태" },
  { section: "검증", label: "문서 상태" },
  { section: "검증", label: "배포 상태" },
  { section: "아직 안 되는 것", label: "미지원 기능" },
  { section: "아직 안 되는 것", label: "미지원 이유" },
  { section: "다음 행동", label: "다음 목표" },
  { section: "다음 행동", label: "첫 행동" },
  { section: "다음 행동", label: "담당 Lane" },
  { section: "다음 행동", label: "필요 조건" },
];
const REPORT_LIST_LABELS = new Set([
  ...STATUS_LABELS.map((label) => label.toLowerCase()),
  ...REQUIRED_REPORT_FIELDS.map(({ label }) => label),
]);
const CODEX_USAGE_SOURCE = "Codex App Server JSON-RPC thread/tokenUsage/updated";
const MAX_USAGE_OBSERVATION_BYTES = 32 * 1024;

function leadingIndentation(line, startColumn = 0) {
  let columns = startColumn;
  let length = 0;
  for (const character of line) {
    if (character === " ") {
      columns += 1;
    } else if (character === "\t") {
      columns += 4 - (columns % 4);
    } else {
      break;
    }
    length += 1;
  }
  return { columns: columns - startColumn, length };
}

function isIndentedCodeLine(line) {
  return leadingIndentation(line).columns >= 4;
}

function relativeListLine(line, listIndent) {
  if (listIndent === 0) return line;
  const { columns, length } = leadingIndentation(line);
  return " ".repeat(Math.max(0, columns - listIndent)) + line.slice(length);
}

function readListContext(line, listIndent, canStartBlock, nextLine) {
  const match = LIST_CONTEXT_ITEM.exec(line);
  if (!match || THEMATIC_BREAK.test(line)) return null;
  const [prefix, leading, marker, spacing = ""] = match;
  const markerEnd = listIndent + leading.length + marker.length;
  const text = line.slice(prefix.length);
  if (!text) {
    // Content can join an empty item immediately, but not across a blank line.
    return canStartBlock && nextLine?.trim() ? { indent: markerEnd + 1, text } : null;
  }
  if (!canStartBlock && !PARAGRAPH_INTERRUPTING_LIST_MARKER.test(marker)) return null;
  const { columns: gap } = leadingIndentation(spacing, markerEnd);
  // Four or more spaces beyond the first padding column begin indented code in the item.
  const padding = gap > 4 ? 1 : gap;
  return { indent: markerEnd + padding, text: " ".repeat(gap - padding) + text };
}

function readContainerLeaf(line, listIndent, listItem, nextLine) {
  let text = listItem?.text ?? line;
  let quoteDepth = 0;
  let containsList = listItem !== null;
  let indent = listItem?.indent ?? listIndent;
  for (;;) {
    const quote = BLOCK_QUOTE_MARKER.exec(text);
    if (quote) {
      quoteDepth += 1;
      text = text.slice(quote[0].length);
      continue;
    }
    // The outer list item was already parsed with the active paragraph state.
    if (!containsList && quoteDepth === 0) break;
    const item = readListContext(text, indent, true, nextLine);
    if (!item) break;
    containsList = true;
    indent = item.indent;
    text = item.text;
  }
  return { text, quoteDepth, containsList, indent };
}

function readLinkReferenceEnd(lines, start, references) {
  let definition = lines[start];
  if (!LINK_REFERENCE_START.test(definition)) return -1;
  let match = LINK_REFERENCE_DEFINITION.exec(definition);
  let end = match ? start : -1;
  // The destination and optional title can each begin on the next physical line.
  for (let index = start + 1; index <= start + 2 && index < lines.length; index += 1) {
    const continuation = lines[index].trim();
    if (!continuation || THEMATIC_BREAK.test(lines[index])) break;
    definition += ` ${continuation}`;
    const continued = LINK_REFERENCE_DEFINITION.exec(definition);
    if (continued) {
      match = continued;
      end = index;
    }
  }
  if (references && match && (match[3] === undefined || hasBalancedLinkDestination(match[3]))) {
    const label = normalizeLinkReferenceLabel(match[1]);
    if (label && !references.has(label)) references.set(label, match[2] ?? match[3]);
  }
  return end;
}

function normalizeLinkReferenceLabel(label) {
  if (label.length > 999) return "";
  return label.trim().replace(/[ \t]+/gu, " ").replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

function hasBalancedLinkDestination(destination) {
  let depth = 0;
  for (const { 0: character, index } of destination.matchAll(/[()]/gu)) {
    if (isEscapedAt(destination, index)) continue;
    depth += character === "(" ? 1 : -1;
    if (depth < 0 || depth > 32) return false;
  }
  return depth === 0;
}

function readReferenceLinkLabels(line) {
  const item = MARKDOWN_LIST_ITEM.exec(line);
  const text = item ? line.slice(item[0].length).replace(/^\[[ xX]\][ \t]+/u, "") : line;
  const reference = EXPLICIT_REFERENCE_LINK.exec(text);
  if (!reference) return [];
  const [, prefix, label] = reference;
  if (isEscapedAt(prefix, prefix.length) || (prefix.endsWith("!") && !isEscapedAt(prefix, prefix.length - 1))) return [];
  return [normalizeLinkReferenceLabel(label)];
}

function parseFenceStart(line) {
  let index = 0;
  while (index < 3 && line[index] === " ") index += 1;
  const character = line[index];
  if (character !== String.fromCharCode(96) && character !== "~") return null;

  let end = index;
  while (line[end] === character) end += 1;
  if (end - index < 3) return null;
  if (character === String.fromCharCode(96) && line.indexOf(character, end) !== -1) return null;
  return { character, length: end - index };
}

function isFenceClosing(line, openFence) {
  let index = 0;
  while (index < 3 && line[index] === " ") index += 1;
  if (line[index] !== openFence.character) return false;

  let end = index;
  while (line[end] === openFence.character) end += 1;
  if (end - index < openFence.length) return false;

  for (; end < line.length; end += 1) {
    if (line[end] !== " " && line[end] !== "\t") return false;
  }
  return true;
}

// One document-level scan keeps heading and status visibility in the same Markdown context.
function isEscapedAt(text, index) {
  const backslash = String.fromCharCode(92);
  let count = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === backslash; cursor -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

function backtickRunLength(text, start) {
  const backtick = String.fromCharCode(96);
  let end = start;
  while (text[end] === backtick) end += 1;
  return end - start;
}

function isAtxHeadingLine(line) {
  let index = 0;
  while (index < 3 && line[index] === " ") index += 1;

  let level = 0;
  while (level < 6 && line[index] === "#") {
    index += 1;
    level += 1;
  }

  return level > 0 && (index === line.length || line[index] === " " || line[index] === "\t");
}

function startsHtmlBlock(line, atBlockBoundary) {
  // The pre scanner keeps blank lines inside the block and ignores comment-wrapped closers.
  if (HTML_PRE_OPEN.test(line.trimStart())) return false;
  return HTML_BLOCK_TAG.test(line) || (atBlockBoundary && STANDALONE_HTML_TAG.test(line));
}

function findRawHtmlBlockEnd(line) {
  const element = /^ {0,3}<(script|style|textarea)(?=[ \t>]|$)/iu.exec(line);
  if (element) return new RegExp(`</${element[1]}>`, "iu");
  if (/^ {0,3}<!--/u.test(line)) return /-->/u;
  if (/^ {0,3}<!\[CDATA\[/u.test(line)) return /\]\]>/u;
  if (/^ {0,3}<\?/u.test(line)) return /\?>/u;
  if (/^ {0,3}<![A-Z]/u.test(line)) return />/u;
  return null;
}

function findClosingBacktickRun(lines, startLine, startColumn, runLength, listIndent) {
  const backtick = String.fromCharCode(96);

  for (let lineIndex = startLine; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (lineIndex > startLine) {
      const blockLine = relativeListLine(line, listIndent);
      const marker = MARKDOWN_LIST_ITEM.exec(blockLine)?.[1];
      // Any sibling item ends the current item. An ordered list entering a
      // paragraph can interrupt it only when it starts at one.
      const startsListItem = marker !== undefined
        && (PARAGRAPH_INTERRUPTING_LIST_MARKER.test(marker) || leadingIndentation(line).columns < listIndent);
      // Indent alone continues a paragraph. Fences and headings can end it.
      if (line.trim().length === 0 || startsListItem
        || parseFenceStart(blockLine) !== null || isAtxHeadingLine(blockLine)) {
        return null;
      }
    }

    let cursor = lineIndex === startLine ? startColumn : 0;
    while (cursor < line.length) {
      const next = line.indexOf(backtick, cursor);
      if (next === -1) break;
      const length = backtickRunLength(line, next);
      if (length === runLength) return { lineIndex, end: next + length };
      cursor = next + length;
    }
  }

  return null;
}

function findHtmlPreCloseOutsideComment(line, insideHtmlComment) {
  let cursor = 0;
  // Raw pre text outside comments and wrapper tags. Only its visible text counts,
  // so "<pre><br></pre>" is structure and not evidence.
  let content = "";
  const hasContent = () => isVisibleCharacter(visibleTextOf(content));
  while (cursor < line.length) {
    if (insideHtmlComment) {
      const closeComment = line.indexOf("-->", cursor);
      if (closeComment === -1) return { end: null, insideHtmlComment: true, hasContent: hasContent() };
      insideHtmlComment = false;
      cursor = closeComment + 3;
      continue;
    }

    if (line.startsWith("<!--", cursor) && !isEscapedAt(line, cursor)) {
      insideHtmlComment = true;
      cursor += 4;
      continue;
    }

    const closePre = /^<\/pre\s*>/i.exec(line.slice(cursor));
    if (closePre) return { end: cursor + closePre[0].length, insideHtmlComment: false, hasContent: hasContent() };
    // <pre>/<code> wrapper tags carry no evidence by themselves.
    const wrapperTag = /^<(?:pre|\/?code)(?:[ \t]+[^<>\n]*)?>/iu.exec(line.slice(cursor));
    if (wrapperTag) {
      cursor += wrapperTag[0].length;
      continue;
    }
    content += line[cursor];
    cursor += 1;
  }
  return { end: null, insideHtmlComment, hasContent: hasContent() };
}

// A visible line that only carries status text, e.g. the text after a closed HTML comment.
function statusOnlyLine(statusText, lineIndex) {
  return {
    text: "",
    lineIndex,
    statusText,
    fieldText: "",
    tableText: "",
    heading: null,
    atxHeading: false,
    isProse: false,
    nestedReportEvidence: false,
    referenceLabels: [],
    quotedLeaf: null,
  };
}

function visibleMarkdownLines(markdown, statusEvidenceOnly = false, onOpaqueEvidence, classifyProse = false, linkReferences) {
  const sourceLines = String(markdown).split(/\r?\n/);
  const visibleLines = [];
  let openFence = null;
  let insideHtmlComment = false;
  let htmlPreListIndent = null;
  let rawHtmlBlock = null;
  let inlineCodeDelimiterLength = 0;
  let atBlockBoundary = true;
  let setextParagraph = null;
  let inTopLevelTable = false;
  let quotedParagraphDepth = 0;
  let quoteParagraphOpen = false;
  let inQuotedHtmlBlock = false;
  let linkReferenceEnd = -1;
  const listContexts = [];

  for (let lineIndex = 0; lineIndex < sourceLines.length; lineIndex += 1) {
    const sourceLine = sourceLines[lineIndex];
    const followsQuoteParagraph = quoteParagraphOpen;
    const followsQuotedHtmlBlock = inQuotedHtmlBlock;
    quoteParagraphOpen = false;
    inQuotedHtmlBlock = false;
    let line = sourceLine;
    let endedListItem = false;
    const { columns: lineIndent } = leadingIndentation(line);
    if (line.trim()) {
      while (listContexts.length && lineIndent < listContexts.at(-1).indent) {
        listContexts.pop();
        endedListItem = true;
      }
    }
    const parentItem = listContexts.at(-1);
    let listIndent = parentItem?.indent ?? 0;
    let blockLine = relativeListLine(line, listIndent);
    if (rawHtmlBlock !== null) {
      const hasContent = line.trim().length > 0;
      if (hasContent && lineIndent < rawHtmlBlock.listIndent) {
        // A raw HTML block cannot outlive the list item containing it.
        rawHtmlBlock = null;
      } else if (rawHtmlBlock.endPattern) {
        if (rawHtmlBlock.endPattern.test(line)) {
          // A multi-line comment's closing line can carry status text after "-->".
          const afterClose = rawHtmlBlock.comment ? line.slice(line.indexOf("-->") + 3) : "";
          if (visibleTextOf(afterClose).trim()) visibleLines.push(statusOnlyLine(afterClose, lineIndex));
          rawHtmlBlock = null;
        }
        continue;
      } else if (hasContent) {
        // Evidence reader only: a plain HTML block body is visible text, so
        // "<div>\nTests passed\n</div>" is evidence. Comments and hidden elements are
        // removed by visibleTextOf over the whole block, so text after a comment stays
        // visible. Heading lines stay non-evidence.
        if (onOpaqueEvidence) {
          visibleLines.push({ text: line, lineIndex, atxHeading: isAtxHeadingLine(line) });
        }
        continue;
      } else {
        rawHtmlBlock = null;
      }
    }
    if (openFence !== null) {
      const quotedContent = openFence.quoteDepth > 0
        ? readContainerLeaf(blockLine, listIndent, null, sourceLines[lineIndex + 1])
        : null;
      if ((line.trim() && listIndent < openFence.listIndent)
        || (quotedContent && quotedContent.quoteDepth < openFence.quoteDepth)) {
        // A fenced block ends when its enclosing list item or block quote ends.
        openFence = null;
      } else {
        const closingLine = quotedContent ? quotedContent.text : blockLine;
        if ((!quotedContent || (!quotedContent.containsList && quotedContent.quoteDepth === openFence.quoteDepth))
          && isFenceClosing(closingLine, openFence)) openFence = null;
        else if (onOpaqueEvidence && closingLine.trim()) onOpaqueEvidence();
        continue;
      }
    }

    if (htmlPreListIndent !== null) {
      if (line.trim() && listIndent < htmlPreListIndent) {
        htmlPreListIndent = null;
        insideHtmlComment = false;
        atBlockBoundary = true;
      } else {
        const preClose = findHtmlPreCloseOutsideComment(line, insideHtmlComment);
        if (preClose.hasContent) onOpaqueEvidence?.();
        insideHtmlComment = preClose.insideHtmlComment;
        if (preClose.end === null) continue;
        line = line.slice(preClose.end);
        listIndent = 0;
        blockLine = line;
        htmlPreListIndent = null;
        insideHtmlComment = false;
      }
    }

    if (setextParagraph && listIndent === 0 && line === sourceLine && !insideHtmlComment) {
      const underline = SETEXT_UNDERLINE.exec(line);
      if (underline) {
        // The entire preceding paragraph becomes the heading, not section evidence.
        const marker = underline[1].startsWith("=") ? "#" : "##";
        visibleLines.length = setextParagraph.start;
        visibleLines.push({
          heading: [marker, setextParagraph.title.trim()],
          headingStartLine: setextParagraph.lineIndex,
          lineIndex,
        });
        setextParagraph = null;
        inlineCodeDelimiterLength = 0;
        quotedParagraphDepth = 0;
        atBlockBoundary = true;
        continue;
      }
    }

    if (inlineCodeDelimiterLength === 0 && !insideHtmlComment && htmlPreListIndent === null
      && isIndentedCodeLine(blockLine) && line.trim().length > 0 && !setextParagraph) {
      onOpaqueEvidence?.();
      continue;
    }

    let listItem = null;
    if (inlineCodeDelimiterLength === 0 && !insideHtmlComment && htmlPreListIndent === null) {
      listItem = readListContext(blockLine, listIndent, atBlockBoundary || endedListItem || inTopLevelTable, sourceLines[lineIndex + 1]);
      const itemText = listItem?.text ?? blockLine;
      const itemIndent = listItem?.indent ?? listIndent;
      if (listItem) {
        const itemLabel = itemText.split(":", 1)[0].trim().toLowerCase();
        listContexts.push({
          indent: listItem.indent,
          reportContent: REPORT_LIST_LABELS.has(itemLabel),
        });
      }
      const fenceLeaf = readContainerLeaf(itemText, itemIndent, null, sourceLines[lineIndex + 1]);
      const listLeaf = listItem ? readContainerLeaf(blockLine, listIndent, listItem, sourceLines[lineIndex + 1]) : null;
      if (onOpaqueEvidence) {
        const leaf = listLeaf ?? fenceLeaf;
        const startsContainerBlock = leaf.containsList || (leaf.quoteDepth > 0 && (atBlockBoundary || leaf.quoteDepth > quotedParagraphDepth));
        if (startsContainerBlock && isIndentedCodeLine(leaf.text) && leaf.text.trim()) {
          onOpaqueEvidence();
          setextParagraph = null;
          inTopLevelTable = false;
          quotedParagraphDepth = 0;
          atBlockBoundary = true;
          continue;
        }
      }
      const fenceStart = fenceLeaf.containsList ? null : parseFenceStart(fenceLeaf.text);
      if (fenceStart !== null) {
        openFence = { ...fenceStart, listIndent: itemIndent, quoteDepth: fenceLeaf.quoteDepth };
        setextParagraph = null;
        inTopLevelTable = false;
        quotedParagraphDepth = 0;
        atBlockBoundary = true;
        continue;
      }
      // A block may start directly after a list marker and end with that item.
      const htmlLeaf = listLeaf?.quoteDepth === 0 ? listLeaf : null;
      const htmlLine = htmlLeaf?.text ?? blockLine;
      const htmlIndent = htmlLeaf?.indent ?? listIndent;
      // Result evidence can follow the comment terminator on the same line.
      const preserveCommentSuffix = onOpaqueEvidence && htmlLine.trimStart().startsWith("<!--");
      const rawEnd = preserveCommentSuffix ? null : findRawHtmlBlockEnd(htmlLine);
      if (rawEnd) {
        // Text after a comment closed on this line is outside the comment. Keep it as status
        // evidence; parseStatusLines removes the comment itself. A comment opening a list item
        // stays a raw HTML block, so only a comment at the start of the line counts here.
        const opensComment = blockLine.trimStart().startsWith("<!--");
        const commentStatus = opensComment && rawEnd.test(htmlLine) && visibleTextOf(blockLine).trim()
          ? blockLine
          : undefined;
        if (onOpaqueEvidence) visibleLines.push({ text: htmlLine, lineIndex });
        else if (commentStatus !== undefined) visibleLines.push(statusOnlyLine(commentStatus, lineIndex));
        if (!rawEnd.test(htmlLine)) rawHtmlBlock = { endPattern: rawEnd, listIndent: htmlIndent, comment: opensComment };
        setextParagraph = null;
        inTopLevelTable = false;
        quotedParagraphDepth = 0;
        atBlockBoundary = true;
        continue;
      }
      if (startsHtmlBlock(htmlLine, htmlLeaf !== null || atBlockBoundary)) {
        if (onOpaqueEvidence) visibleLines.push({ text: htmlLine, lineIndex });
        rawHtmlBlock = { endPattern: null, listIndent: htmlIndent };
        setextParagraph = null;
        inTopLevelTable = false;
        quotedParagraphDepth = 0;
        atBlockBoundary = true;
        continue;
      }
    }

    const { text: blockText, quoteDepth, containsList } = readContainerLeaf(blockLine, listIndent, listItem, sourceLines[lineIndex + 1]);
    if (linkReferences && atBlockBoundary && listIndent === 0 && !containsList && quoteDepth === 0
      && line === sourceLine && !insideHtmlComment && inlineCodeDelimiterLength === 0) {
      const end = readLinkReferenceEnd(sourceLines, lineIndex, linkReferences);
      if (end >= lineIndex) {
        lineIndex = end;
        setextParagraph = null;
        inTopLevelTable = false;
        quotedParagraphDepth = 0;
        continue;
      }
    }

    const tableLine = !insideHtmlComment;
    const headingCandidate = inlineCodeDelimiterLength === 0
      && !insideHtmlComment
      && htmlPreListIndent === null
      && listIndent === 0
      && line === sourceLine
      ? F1_SECTION_HEADING.exec(line)
      : null;
    if (headingCandidate?.[2]) {
      // Recognize closing hashes before removing inline markup from the title.
      line = line.replace(/[ \t]+#+[ \t]*$/u, "");
    }
    let visible = "";
    let statusVisible = "";
    let fieldVisible = "";
    // Preserve a boundary where hidden markup separates adjacent visible characters.
    let referenceText = "";
    let cursor = 0;
    const backtick = String.fromCharCode(96);

    while (cursor < line.length) {
      if (htmlPreListIndent !== null) {
        referenceText += "\x00";
        const preClose = findHtmlPreCloseOutsideComment(line.slice(cursor), insideHtmlComment);
        if (preClose.hasContent) onOpaqueEvidence?.();
        insideHtmlComment = preClose.insideHtmlComment;
        if (preClose.end === null) {
          cursor = line.length;
          break;
        }
        cursor += preClose.end;
        htmlPreListIndent = null;
        insideHtmlComment = false;
        continue;
      }

      if (insideHtmlComment) {
        referenceText += "\x00";
        const close = line.indexOf("-->", cursor);
        if (close === -1) break;
        insideHtmlComment = false;
        cursor = close + 3;
        continue;
      }

      if (inlineCodeDelimiterLength > 0) {
        referenceText += "\x00";
        const close = findClosingBacktickRun(sourceLines, lineIndex, cursor, inlineCodeDelimiterLength, listIndent);
        if (close !== null && close.lineIndex === lineIndex) {
          visible += line.slice(cursor, close.end);
          cursor = close.end;
          inlineCodeDelimiterLength = 0;
          continue;
        }

        visible += line.slice(cursor);
        cursor = line.length;
        continue;
      }

      if (line[cursor] === backtick && !isEscapedAt(line, cursor)) {
        referenceText += "\x00";
        const runLength = backtickRunLength(line, cursor);
        const close = findClosingBacktickRun(sourceLines, lineIndex, cursor + runLength, runLength, listContexts.at(-1)?.indent ?? 0);
        if (close !== null) {
          if (close.lineIndex === lineIndex) {
            const inlineCode = line.slice(cursor, close.end);
            visible += inlineCode;
            statusVisible += inlineCode;
            cursor = close.end;
          } else {
            visible += line.slice(cursor);
            cursor = line.length;
            inlineCodeDelimiterLength = runLength;
          }
          continue;
        }

        visible += line.slice(cursor);
        cursor = line.length;
        continue;
      }

      if (line.startsWith("<!--", cursor) && !isEscapedAt(line, cursor)) {
        insideHtmlComment = true;
        cursor += 4;
        continue;
      }

      const preOpen = HTML_PRE_OPEN.exec(line.slice(cursor));
      if (preOpen && !isEscapedAt(line, cursor)) {
        htmlPreListIndent = listItem?.indent ?? listIndent;
        cursor += preOpen[0].length;
        continue;
      }

      visible += line[cursor];
      statusVisible += line[cursor];
      fieldVisible += line[cursor];
      if (linkReferences) referenceText += line[cursor];
      cursor += 1;
    }

    const quotedSetext = quoteDepth > 0 && quoteDepth === quotedParagraphDepth && SETEXT_UNDERLINE.test(blockText);
    if (!linkReferences && lineIndex > linkReferenceEnd && atBlockBoundary && listIndent === 0 && !containsList && quoteDepth === 0) {
      linkReferenceEnd = readLinkReferenceEnd(sourceLines, lineIndex);
    }
    // Containers with an empty leaf or a heading have no paragraph for lazy continuation.
    const atxHeading = isAtxHeadingLine(blockText);
    const blankOrBlock = blockText.trim().length === 0 || atxHeading || quotedSetext
      || THEMATIC_BREAK.test(blockText) || HTML_PRE_OPEN.test(blockText.trimStart()) || lineIndex <= linkReferenceEnd;
    let isProse = false;
    let isQuoted = false;
    if (classifyProse || linkReferences) {
      const startsComment = blockText.trimStart().startsWith("<!--");
      inQuotedHtmlBlock = quoteDepth > 0 && blockText.trim().length > 0
        && (followsQuotedHtmlBlock || startsHtmlBlock(blockText, !followsQuoteParagraph));
      // An unmarked continuation belongs to a quoted paragraph until a new block starts.
      isQuoted = quoteDepth > 0 || (followsQuoteParagraph && !listItem && !startsComment);
      const visibleBlock = relativeListLine(visible, listIndent);
      const visibleItem = listItem && readListContext(visibleBlock, listIndent, true, sourceLines[lineIndex + 1]);
      const visibleLeaf = readContainerLeaf(visibleBlock, listIndent, visibleItem, sourceLines[lineIndex + 1]).text.trim();
      quoteParagraphOpen = isQuoted && !blankOrBlock && !startsComment && !inQuotedHtmlBlock && visibleLeaf.length > 0;
      isProse = !blankOrBlock && !isQuoted && visibleLeaf.length > 0 && hasVisibleText(stripHtmlTokens(visibleLeaf));
    }
    const hasTopLevelParagraphText = !blankOrBlock && !listItem && listIndent === 0
      && line === sourceLine && quoteDepth === 0 && !insideHtmlComment && htmlPreListIndent === null;
    if (!hasTopLevelParagraphText) {
      setextParagraph = null;
      inTopLevelTable = false;
    } else if (setextParagraph?.lines === 1 && /^[ |:\t-]+$/u.test(line) && !isIndentedCodeLine(line)
      && hasMarkdownTableDelimiter(splitMarkdownTableRow(sourceLines[lineIndex - 1]), splitMarkdownTableRow(line))) {
      setextParagraph = null;
      inTopLevelTable = true;
    } else if (setextParagraph) {
      setextParagraph.title += ` ${visible.trim()}`;
      setextParagraph.lines += 1;
    } else if (!inTopLevelTable && atBlockBoundary && !isIndentedCodeLine(line)) {
      setextParagraph = { start: visibleLines.length, lineIndex, title: visible.trim(), lines: 1 };
    }
    // Track whether a standalone HTML tag may start a block on the next line.
    atBlockBoundary = blankOrBlock || (listIndent > 0 && !atBlockBoundary && SETEXT_UNDERLINE.test(line));
    quotedParagraphDepth = !blankOrBlock && !containsList ? quoteDepth : 0;
    if (isIndentedCodeLine(statusEvidenceOnly ? relativeListLine(visible, listIndent) : visible)) continue;
    const nestedReportEvidence = parentItem?.reportContent && isIndentedCodeLine(line);
    visibleLines.push({
      text: visible,
      statusText: relativeListLine(statusVisible, listIndent),
      fieldText: fieldVisible,
      tableText: tableLine ? visible : "",
      heading: headingCandidate ? F1_SECTION_HEADING.exec(visible)?.slice(1) : null,
      atxHeading,
      isProse,
      nestedReportEvidence,
      referenceLabels: linkReferences && !isQuoted ? readReferenceLinkLabels(referenceText) : [],
      quotedLeaf: linkReferences && isQuoted ? { text: blockText, depth: quoteDepth } : null,
      lineIndex,
    });
  }

  return visibleLines;
}

export function readMarkdownEvidence(markdown, { proseOnly = false } = {}) {
  let hasOpaqueEvidence = false;
  const lines = visibleMarkdownLines(markdown, true, () => { hasOpaqueEvidence = true; }, proseOnly);
  // Strip list/quote markers so an empty container or bare rule is not evidence.
  const container = /^(?:(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)))+/u;
  const thematicBreak = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
  // A link reference definition may carry a title ("...", '...', or (...)).
  const referenceDefinition = /^\[[^\]\n]+\]:[ \t]*https?:\/\/[^\s<>]+(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?$/iu;
  // Evidence is visible text. Any HTML tag (wrappers, void elements like <hr>/<br>,
  // table/row/cell/section tags), comment, or &nbsp; is structure only, so a line
  // with nothing left after removing them carries no validation content.
  const candidates = lines
    .filter((line) => !line.heading && !line.atxHeading && (!proseOnly || line.isProse))
    .map((line) => line.text.trim())
    .filter((line) => !thematicBreak.test(line))
    .map((line) => line.replace(container, "").trim());
  // Evidence text is the normalized visible text, not the raw markup.
  const visible = visibleTextByLine(candidates);
  const text = visible
    .map((line, index) => ({ line: line.trim(), source: candidates[index] }))
    .filter(({ line, source }) => source && !thematicBreak.test(source)
      && !referenceDefinition.test(source) && isVisibleCharacter(line))
    .map(({ line }) => line)
    .join("\n");
  return { text, hasOpaqueEvidence };
}

// The single definition of "visible text" for evidence (advisory, not a security boundary).
// visibleTextOf normalizes HTML: comments, then hidden elements, then tags (text kept, attribute
// values never counted), then character references. Only the text that remains can be evidence.
// A character counts as visible if it is a letter, number, symbol, or punctuation mark.
// Whitespace, format characters (ZWSP, ZWNJ, BOM), and controls are invisible.
// Whitespace and invisible format characters are removed before the check, so entities that decode
// to them (ZeroWidthSpace, nbsp, ...) leave nothing visible.
const INVISIBLE_CHARACTERS = /[\s ­​-‍⁠﻿⁢-⁤]/gu;
function isVisibleCharacter(text) {
  return /[\p{L}\p{N}\p{S}\p{P}]/u.test(text.replace(INVISIBLE_CHARACTERS, ""));
}

function hasVisibleText(text) {
  return isVisibleCharacter(visibleTextOf(text));
}

// Comments and hidden elements are replaced by their newlines, so line counts never change.
// Inline code spans are literal Markdown text, so "`<reason ...>`" is not an HTML tag. Each span
// is protected while HTML is normalized, then restored unchanged (its line breaks become spaces).
const INLINE_CODE_SPAN = /(`+)([\s\S]*?[^`])\1(?!`)/gu;
const PROTECTED_SPAN = /(\d+)/gu;

function visibleTextOf(html) {
  const spans = [];
  const protectedHtml = String(html).replace(INLINE_CODE_SPAN, (span) => {
    spans.push(span.replace(/\n/gu, " "));
    return `${spans.length - 1}${keepLineBreaks(span)}`;
  });
  const withoutComments = protectedHtml.replace(/<!--[\s\S]*?-->/gu, keepLineBreaks);
  const withoutHidden = removeHiddenElements(withoutComments);
  const normalized = decodeHtmlCharacterReferences(stripHtmlTokens(withoutHidden));
  return normalized.replace(PROTECTED_SPAN, (marker, index) => spans[Number(index)]);
}

function keepLineBreaks(token) {
  return token.replace(/[^\n]/gu, "");
}

// Named references the evidence checks can meet. An unknown name is not decoded: it stays
// literal text, so it is not rejected and counts as visible text.
const NAMED_CHARACTER_REFERENCES = new Map([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", "\""], ["apos", "'"],
  ["nbsp", "\u00A0"], ["ensp", "\u2002"], ["emsp", "\u2003"], ["thinsp", "\u2009"],
  ["zwnj", "\u200C"], ["zwj", "\u200D"],
  ["ZeroWidthSpace", "\u200B"], ["ZeroWidthNonJoiner", "\u200C"], ["ZeroWidthJoiner", "\u200D"],
  ["NoBreak", "\u2060"], ["NonBreakingSpace", "\u00A0"], ["shy", "\u00AD"],
  ["InvisibleTimes", "\u2062"], ["InvisibleComma", "\u2063"], ["InvisiblePlus", "\u2064"],
  ["ThinSpace", "\u2009"], ["hairsp", "\u200A"], ["MediumSpace", "\u205F"],
  ["Tab", "\t"], ["NewLine", "\n"],
  ["copy", "\u00A9"], ["reg", "\u00AE"], ["trade", "\u2122"], ["check", "\u2713"], ["cross", "\u2717"],
  ["times", "\u00D7"], ["middot", "\u00B7"], ["bull", "\u2022"], ["hellip", "\u2026"],
  ["ndash", "\u2013"], ["mdash", "\u2014"], ["lsquo", "\u2018"], ["rsquo", "\u2019"],
  ["ldquo", "\u201C"], ["rdquo", "\u201D"], ["larr", "\u2190"], ["rarr", "\u2192"],
]);

// Decodes named, decimal, and hex references in one pass, so "&amp;#x2003;" stays literal text.
// A reference needs its ';' (CommonMark). Numeric code points outside Unicode scalar values decode
// to nothing. A decoded line break becomes a space so line counts stay aligned.
function decodeHtmlCharacterReferences(text) {
  return text.replace(/&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]*));/gu, (match, decimal, hex, name) => {
    if (name !== undefined) {
      const named = NAMED_CHARACTER_REFERENCES.get(name);
      return named === undefined ? match : named.replace(/[\r\n]/gu, " ");
    }
    const codePoint = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex, 16);
    const isScalarValue = codePoint > 0 && codePoint <= 0x10FFFF && (codePoint < 0xD800 || codePoint > 0xDFFF);
    if (!isScalarValue) return "";
    const decoded = String.fromCodePoint(codePoint);
    return /[\r\n]/u.test(decoded) ? " " : decoded;
  });
}

// Hidden elements: the `hidden` attribute, or inline style display:none / visibility:hidden.
// Their content is removed too. The match is non-greedy to the first closing tag of the same
// name, so nested same-name tags are out of scope for this advisory checker. A hidden tag with
// no closing tag removes only itself.
const HIDDEN_CANDIDATE_TAG = /<([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/gu;
const HTML_ATTRIBUTE_PAIR = /\s+([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;

function isHiddenAttributes(attributes) {
  for (const [, rawName, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(HTML_ATTRIBUTE_PAIR)) {
    const name = rawName.toLowerCase();
    if (name === "hidden") return true;
    const value = doubleQuoted ?? singleQuoted ?? unquoted ?? "";
    if (name === "style" && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(value)) return true;
  }
  return false;
}

function removeHiddenElements(html) {
  let out = html;
  let cursor = 0;
  for (;;) {
    HIDDEN_CANDIDATE_TAG.lastIndex = cursor;
    const open = HIDDEN_CANDIDATE_TAG.exec(out);
    if (!open) return out;
    const [openTag, name, attributes] = open;
    const afterOpen = open.index + openTag.length;
    if (!isHiddenAttributes(attributes)) {
      cursor = afterOpen;
      continue;
    }
    const closing = new RegExp(`</${name}\\s*>`, "giu");
    closing.lastIndex = afterOpen;
    const close = closing.exec(out);
    const end = close ? close.index + close[0].length : afterOpen;
    const removed = keepLineBreaks(out.slice(open.index, end));
    out = out.slice(0, open.index) + removed + out.slice(end);
    cursor = open.index + removed.length;
  }
}

// Normalizes the whole block at once, so a comment or hidden element can span blank lines.
// Line count is preserved so the caller can check each original line.
function visibleTextByLine(lines) {
  if (lines.length === 0) return [];
  return visibleTextOf(lines.join("\n")).split("\n");
}

// A small scanner, not a regex: quoted attribute values may contain '>' and newlines.
// Token text is replaced by its newlines so line numbers stay aligned.
function stripHtmlTokens(source) {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const end = source[index] === "<" ? readHtmlTokenEnd(source, index) : -1;
    if (end < 0) {
      out += source[index];
      index += 1;
    } else {
      out += source.slice(index, end).replace(/[^\n]/gu, "");
      index = end;
    }
  }
  return out;
}

const HTML_NAME_AT = /[A-Za-z][A-Za-z0-9-]*/yu;
// Attribute names are any run up to whitespace, '/', '=', quotes, '<' or '>' (non-ASCII included).
const HTML_ATTRIBUTE_NAME_AT = /[^\s"'<>/=]+/yu;
const HTML_UNQUOTED_VALUE_AT = /[^\s"'=<>`]+/yu;
const HTML_AUTOLINK_AT = /<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/yu;
const HTML_CLOSING_TAG_AT = /<\/[A-Za-z][A-Za-z0-9-]*[ \t\n\r\f]*>/yu;

function matchAt(pattern, source, index) {
  pattern.lastIndex = index;
  const match = pattern.exec(source);
  return match ? index + match[0].length : -1;
}

// Returns the index just past an HTML tag or comment starting at `start`, or -1 when the
// text at `start` is literal text. Incomplete tags are literal, as in CommonMark.
function readHtmlTokenEnd(source, start) {
  if (source.startsWith("<!--", start)) {
    const close = source.indexOf("-->", start + 4);
    return close < 0 ? -1 : close + 3;
  }
  // <scheme:...> is an autolink, which is text, not a tag.
  if (matchAt(HTML_AUTOLINK_AT, source, start) >= 0) return -1;
  const closing = matchAt(HTML_CLOSING_TAG_AT, source, start);
  if (closing >= 0) return closing;
  let index = matchAt(HTML_NAME_AT, source, start + 1);
  if (index < 0) return -1;
  const skipSpace = (position) => {
    let next = position;
    while (next < source.length && /[ \t\n\r\f]/u.test(source[next])) next += 1;
    return next;
  };
  for (;;) {
    const afterSpace = skipSpace(index);
    if (source[afterSpace] === ">") return afterSpace + 1;
    if (source[afterSpace] === "/" && source[afterSpace + 1] === ">") return afterSpace + 2;
    // Attributes need whitespace before them.
    if (afterSpace === index) return -1;
    const nameEnd = matchAt(HTML_ATTRIBUTE_NAME_AT, source, afterSpace);
    if (nameEnd < 0) return -1;
    index = nameEnd;
    const equals = skipSpace(index);
    if (source[equals] !== "=") continue;
    const valueStart = skipSpace(equals + 1);
    const quote = source[valueStart];
    if (quote === "\"" || quote === "'") {
      const close = source.indexOf(quote, valueStart + 1);
      if (close < 0) return -1;
      index = close + 1;
    } else {
      index = matchAt(HTML_UNQUOTED_VALUE_AT, source, valueStart);
      if (index < 0) return -1;
    }
  }
}

export function readTopLevelSectionHeadings(markdown) {
  return visibleMarkdownLines(markdown).flatMap(({ heading, headingStartLine, lineIndex }) => {
    if (!heading) return [];
    const [marker, title = ""] = heading;
    return [{ marker, title: title.trim(), startLine: headingStartLine ?? lineIndex, endLine: lineIndex }];
  });
}

function splitSections(markdown, statusEvidenceOnly = false, linkReferences) {
  const sections = new Map();
  const fieldSections = new Map();
  const duplicates = new Set();
  let current = null;
  const body = [];
  const fieldBody = [];
  const flush = () => {
    if (current === null) return;
    if (sections.has(current)) {
      duplicates.add(current);
      return;
    }
    sections.set(current, body.join("\n").trimEnd());
    fieldSections.set(current, [...fieldBody]);
  };

  for (const { text: line, statusText, fieldText, tableText, heading, nestedReportEvidence, referenceLabels, quotedLeaf, lineIndex } of visibleMarkdownLines(markdown, statusEvidenceOnly, undefined, false, linkReferences)) {
    if (heading) {
      flush();
      // A top-level heading ends the preceding section. Only named H2s open a report section.
      const [marker, title = ""] = heading;
      current = marker === "##" && title.trimEnd() ? title.trimEnd() : null;
      body.length = 0;
      fieldBody.length = 0;
    } else if (current !== null) {
      body.push(line);
      fieldBody.push({ text: line, fieldText, tableText, statusText, nestedReportEvidence, referenceLabels, quotedLeaf, lineIndex });
    }
  }
  flush();
  return { sections, fieldSections, duplicates };
}

function isReferenceOnly(value) {
  const remainder = String(value)
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/\bRPL-[1-9][0-9]*\b/giu, " ")
    .replace(/\bPR\s*#?\s*\d+\b/giu, " ")
    .replace(/\b[a-f0-9]{7,40}\b/giu, " ")
    .replace(/\b(?:jira|issue|commit|sha(?:1|256)?|hash|url|link)\b/giu, " ")
    .replace(/[^\p{L}\p{N}]/gu, "");
  return remainder.length === 0;
}

function isStructuralPlaceholder(value) {
  const lines = String(value).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return true;
  return lines.every((line) => /^(?:[-*](?:[ \t]*\[[ xX]?\])?|\[[ xX]?\])$/u.test(line));
}

function validateRequiredReportFields(sectionScan) {
  const errors = [];
  for (const field of REQUIRED_REPORT_FIELDS) {
    const occurrences = [];
    let repeatedOnLine = false;
    const explicitVisiblePattern = new RegExp("^[ \\t]*(?:[-*][ \\t]*)?" + field.label + "[ \\t]*:[ \\t]*(.*)$", "u");
    const explicitPattern = new RegExp("^[ \\t]*(?:[-*][ \\t]*)?" + field.label + "[ \\t]*:[ \\t]*(.*)$", "u");

    for (const [section, lines] of sectionScan.fieldSections) {
      for (const line of lines) {
        const visibleMatch = explicitVisiblePattern.exec(line.fieldText);
        if (!visibleMatch) continue;
        const repeatedLabelPattern = new RegExp(field.label + "[ \\t]*:", "gu");
        if ([...visibleMatch[1].matchAll(repeatedLabelPattern)].length > 0) repeatedOnLine = true;
        occurrences.push({ section, match: explicitPattern.exec(line.text) });
      }
    }

    if (occurrences.length === 0) {
      errors.push("missing required field: " + field.label);
      continue;
    }
    if (occurrences.length > 1 || repeatedOnLine) {
      errors.push("ambiguous duplicate field: " + field.label);
      continue;
    }

    const occurrence = occurrences[0];
    if (occurrence.section !== field.section || !occurrence.match) {
      errors.push("field must be a visible Markdown label in ## " + field.section + ": " + field.label);
      continue;
    }

    // Only visible text is a value: "<pre><br></pre>" or "<span hidden>x</span>" leaves the field empty.
    const value = visibleTextOf(occurrence.match[1]).trim();
    if (value.replaceAll(String.fromCharCode(96), "").trim().length === 0) {
      errors.push("empty required field: " + field.label);
      continue;
    }
    if (isStructuralPlaceholder(value.replaceAll(String.fromCharCode(96), ""))) {
      errors.push("placeholder-only required field: " + field.label);
      continue;
    }
    if (field.requireDescription && isReferenceOnly(value)) {
      errors.push(field.label + " must describe the service or user-visible function, not only Jira/PR references, URLs, or SHAs");
    }
  }
  return errors;
}

function splitMarkdownTableRow(line, allowSingleCell = false) {
  if (isAtxHeadingLine(line) || THEMATIC_BREAK.test(line) || /^ {0,3}(?:>|(?:[-+*]|\d{1,9}[.)])[ \t])/u.test(line)) return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  const leadingPipe = trimmed.startsWith("|");
  const trailingPipe = trimmed.endsWith("|") && !isEscapedAt(trimmed, trimmed.length - 1);
  const content = trimmed.slice(leadingPipe ? 1 : 0, trailingPipe ? -1 : undefined);

  const cells = [];
  let cell = "";
  let escaped = false;
  for (const character of content) {
    if (character === "|" && !escaped) {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
    if (character === "\\" && !escaped) escaped = true;
    else escaped = false;
  }
  if (!allowSingleCell && !leadingPipe && !trailingPipe && cells.length === 0) return null;
  cells.push(cell.trim());
  return cells;
}

function normalizeTableHeader(value) {
  return String(value)
    .replaceAll("`", "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase();
}

function hasMarkdownTableDelimiter(headers, separators) {
  return headers && separators && headers.length === separators.length
    && separators.every((cell) => /^:?-+:?$/u.test(cell));
}

function readAiStatusTable(lines, sourceLines, errors) {
  let table = null;
  for (let index = 0; index < lines.length - 1; index += 1) {
    const headerLineIndex = lines[index].lineIndex;
    if (lines[index + 1].lineIndex !== lines[index].lineIndex + 1) continue;
    const headers = splitMarkdownTableRow(lines[index].tableText);
    const separators = splitMarkdownTableRow(lines[index + 1].tableText);
    if (!hasMarkdownTableDelimiter(headers, separators)) continue;

    // Data rows inside any table cannot start a second table.
    const rows = [];
    let rowIndex = index + 2;
    for (; rowIndex < lines.length; rowIndex += 1) {
      if (lines[rowIndex].lineIndex !== lines[rowIndex - 1].lineIndex + 1) break;
      const cells = splitMarkdownTableRow(lines[rowIndex].tableText, true);
      if (!cells) break;
      rows.push(cells);
    }
    index = rowIndex - 1;

    const normalizedHeaders = headers.map(normalizeTableHeader);
    if (!AI_STATUS_HEADERS.every((header) => normalizedHeaders.includes(header))) continue;

    // Without a blank line, the table-shaped text lazily continues the final
    // bullet of the standard participant summary.
    const summaryStart = headerLineIndex - AI_STATUS_SUMMARY_LINES.length;
    if (summaryStart >= 0 && AI_STATUS_SUMMARY_LINES.every((pattern, offset) =>
      pattern.test(sourceLines[summaryStart + offset]))) continue;

    if (table) {
      errors.push("AI status must contain exactly one participant table");
      return null;
    }
    table = { headers: normalizedHeaders, rows };
  }

  if (!table) {
    errors.push("AI status must contain the required participant table");
  }
  return table;
}

function findAiStatusLabel(lines, label) {
  const pattern = new RegExp(`^[ \\t]*(?:[-*][ \\t]*)?${label}[ \\t]*:[ \\t]*(.*)$`, "iu");
  return lines.flatMap(({ text, fieldText }) => {
    // Locate the label outside code, but preserve inline formatting in its value.
    if (!pattern.test(fieldText)) return [];
    const match = pattern.exec(text);
    return match ? [match[1].trim().replaceAll("`", "")] : [];
  });
}

function normalizeParticipantId(participant) {
  if (typeof participant === "string") return participant.trim();
  if (participant && typeof participant === "object" && typeof participant.id === "string") {
    return participant.id.trim();
  }
  return null;
}

function validateAiStatus(markdown, options = {}) {
  const errors = [];
  const sectionScan = splitSections(markdown);
  if (sectionScan.duplicates.has(AI_STATUS_SECTION)) {
    errors.push(`duplicate AI status section: ## ${AI_STATUS_SECTION}`);
  }

  const lines = sectionScan.fieldSections.get(AI_STATUS_SECTION);
  if (lines === undefined) {
    errors.push(`missing required section: ## ${AI_STATUS_SECTION}`);
    return { valid: false, errors, scope: "AI_STATUS_ONLY" };
  }

  const coverage = options.observationCoverage ?? "unknown";
  if (typeof coverage !== "string" || !OBSERVATION_COVERAGES.has(coverage)) {
    errors.push("observationCoverage must be complete, partial, or unknown");
  }

  const coverageLabels = findAiStatusLabel(lines, "관측 범위");
  if (coverageLabels.length !== 1) {
    errors.push("AI status must have exactly one observation coverage line");
  } else if (coverageLabels[0].toLowerCase() !== String(coverage).toLowerCase()) {
    errors.push(`AI status observation coverage must match the supplied value: ${coverage}`);
  }

  const table = readAiStatusTable(lines, String(markdown).split(/\r?\n/u), errors);
  if (!table) {
    return { valid: false, errors, scope: "AI_STATUS_ONLY" };
  }

  for (const header of AI_STATUS_HEADERS) {
    if (table.headers.filter((value) => value === header).length > 1) {
      errors.push(`AI status table must not repeat required header: ${header}`);
    }
  }

  const headerIndexes = new Map(table.headers.map((header, index) => [header, index]));
  const indexOf = (header) => headerIndexes.get(header);
  const malformedRows = table.rows.filter((row) => row.length !== table.headers.length).length;
  if (malformedRows > 0) errors.push("AI status table rows must match the header column count");
  const rows = table.rows.filter((row) => row.length === table.headers.length);
  if (rows.length === 0) errors.push("AI status participant table must contain at least one participant row");

  const agentIds = [];
  const participantIds = [];
  let mainParticipantFound = false;
  let unknownParticipationCount = 0;
  for (const row of rows) {
    const participantId = row[indexOf("agent id")].replaceAll("`", "").trim();
    const role = row[indexOf("실제 역할")].replaceAll("`", "").trim();
    const participation = row[indexOf("실제 참여")].replaceAll("`", "").trim();
    if (!participantId) errors.push("AI status participant row must include an Agent ID");
    else agentIds.push(participantId);
    if (!role) errors.push(`AI status participant ${participantId || "UNKNOWN"} must include an actual role`);
    const isParticipant = /^(?:yes|true|1|예|참여)$/iu.test(participation);
    const isNonParticipant = /^(?:no|false|0|아니오|미참여)$/iu.test(participation);
    const isUnknownParticipation = /^unknown$/iu.test(participation);
    if (!isParticipant && !isNonParticipant && !isUnknownParticipation) {
      errors.push(`AI status participant ${participantId || "UNKNOWN"} must mark participation yes, no, or UNKNOWN`);
    }
    if (isParticipant) participantIds.push(participantId);
    if (isUnknownParticipation) unknownParticipationCount += 1;
    if (/\bmain\b/iu.test(role) && isParticipant) mainParticipantFound = true;

    for (const header of AI_STATUS_HEADERS.slice(6)) {
      const value = row[indexOf(header)].trim();
      if (!value) errors.push(`AI status ${header} must be explicit; use UNKNOWN when unavailable`);
    }
    const lifecycleCounts = [];
    for (const header of ["spawn events", "resume events", "continue events"]) {
      const value = row[indexOf(header)].trim();
      if (!/^(?:\d+|UNKNOWN)$/iu.test(value)) {
        errors.push(`AI status ${header} must be a non-negative count or UNKNOWN`);
      }
      lifecycleCounts.push(value.toUpperCase());
    }
    const hasObservedLifecycleEvent = lifecycleCounts.some((count) => /^\d+$/u.test(count) && /[1-9]/u.test(count));
    if (isNonParticipant && !hasObservedLifecycleEvent) {
      errors.push(`AI status nonparticipant ${participantId || "UNKNOWN"} must have an observed spawn, resume, or continue event with a positive count`);
    }
  }

  if (!mainParticipantFound) errors.push("AI status must include the participating Main row, including Main-only runs");
  if (new Set(agentIds).size !== agentIds.length) {
    errors.push("AI status must contain one row per unique Agent ID");
  }
  if (coverage === "complete" && unknownParticipationCount > 0) {
    errors.push("complete AI status coverage cannot include UNKNOWN participation rows");
  }

  const confirmedCounts = findAiStatusLabel(lines, "확인된 참여자 수");
  if (confirmedCounts.length !== 1 || !/^\d+$/u.test(confirmedCounts[0])) {
    errors.push("AI status must have one numeric confirmed participant count");
  } else if (Number(confirmedCounts[0]) !== participantIds.length) {
    errors.push("AI status confirmed participant count must match participant table rows");
  }

  const totalCounts = findAiStatusLabel(lines, "전체 참여자 수");
  if (totalCounts.length !== 1) {
    errors.push("AI status must have exactly one total participant count");
  } else if (coverage === "complete") {
    if (!/^\d+$/u.test(totalCounts[0]) || Number(totalCounts[0]) !== participantIds.length) {
      errors.push("complete AI status coverage must report the table row count as the total participant count");
    }
  } else if (totalCounts[0].toUpperCase() !== "UNKNOWN") {
    errors.push("partial or unknown AI status coverage must report total participants as UNKNOWN");
  }

  if (options.observedParticipants !== undefined) {
    if (!Array.isArray(options.observedParticipants)) {
      errors.push("observedParticipants must be an array when supplied");
    } else {
      const observedIds = options.observedParticipants.map(normalizeParticipantId);
      if (observedIds.some((id) => id === null || id.length === 0)) {
        errors.push("observedParticipants entries must be Agent IDs or objects with an id");
      }
      const validObservedIds = observedIds.filter((id) => id !== null && id.length > 0);
      if (new Set(validObservedIds).size !== validObservedIds.length) {
        errors.push("observedParticipants must not contain duplicate Agent IDs");
      }
      const observedSet = new Set(validObservedIds);
      const reportedSet = new Set(participantIds);
      for (const id of validObservedIds) {
        if (!reportedSet.has(id)) errors.push(`AI status does not confirm observed participant: ${id}`);
      }
      for (const id of participantIds) {
        if (!observedSet.has(id)) errors.push(`AI status participant is absent from observedParticipants: ${id}`);
      }
    }
  } else if (coverage === "complete") {
    errors.push("complete AI status coverage requires observedParticipants");
  }

  return { valid: errors.length === 0, errors, scope: "AI_STATUS_ONLY" };
}

function hasUsableContent(body) {
  if (!body) return false;
  // Tags, comments, and hidden elements are not content: "<span></span>" or "<span hidden>x</span>" is empty.
  const lines = visibleTextOf(body).split("\n").map((line) => line.trim()).filter((line) => isVisibleCharacter(line));
  return lines.some((line) => {
    if (/^[-*][ \t]*(?:\[\s*\][ \t]*)?$/.test(line)) return false;
    return !/^[-*]?\s*(none|없음|미정|n\/a)\.?$/i.test(line);
  });
}

function hasHttpUrl(text) {
  for (const [candidate, authorityAndPath] of text.matchAll(/(?<![\p{L}\p{N}+.\/\\-])https?:\/\/([^\s<>"'\x60]+)/giu)) {
    // Consume the full token before checking for a missing authority or a repeated scheme.
    if (/^(?:[/?#\\]|https?:\/\/)/i.test(authorityAndPath)) continue;
    try {
      const url = new URL(candidate.replace(/[),.;!*_~]+$/u, ""));
      if (/[a-z0-9]|^\[/i.test(url.hostname)) return true;
    } catch {
      // Continue looking for another reference after a malformed URL.
    }
  }
  return false;
}

function readSourceEvidenceText(lines) {
  const source = [];
  for (let index = 0; index < lines.length; index += 1) {
    const { text, quotedLeaf, lineIndex } = lines[index];
    if (quotedLeaf && LINK_REFERENCE_START.test(quotedLeaf.text)) {
      const definition = [quotedLeaf.text];
      for (const next of lines.slice(index + 1, index + 3)) {
        // A continuation must be on the next physical line in the same quote.
        if (next.lineIndex !== lineIndex + definition.length || next.quotedLeaf?.depth !== quotedLeaf.depth) break;
        definition.push(next.quotedLeaf.text);
      }
      const end = readLinkReferenceEnd(definition, 0);
      if (end >= 0) {
        index += end;
        continue;
      }
    }
    source.push(text);
  }
  return source.join("\n");
}

function hasLinkedReferenceUrl(labels, references) {
  return labels.some((label) => {
    const destination = references.get(label);
    return destination !== undefined && /^https?:\/\//iu.test(destination) && hasHttpUrl(destination);
  });
}

// communication-spec notation "쉬운 말(STATUS)": accepted only when the plain word is the
// matching entry for that exact status. Anything else is left as-is so it stays invalid.
const PLAIN_STATUS_WORDS = new Map([
  ["PASS", "통과"],
  ["FAIL", "실패"],
  ["NOT_RUN", "실행 안 함"],
  ["UNKNOWN", "확인 못 함"],
  ["BLOCKED", "막힘"],
  ["PENDING", "대기 중"],
  ["APPROVED", "승인됨"],
  ["NOT_REQUIRED", "필요 없음"],
]);
// Optional emphasis/code wrapper (same markers the bare form accepts) must open and close with the same marker.
const PLAIN_STATUS_PATTERN = /^(\*{1,3}|_{1,3}|`+)?(.+?)[ \t]*[(（]([A-Z_]+)[)）]\1(?=[ \t—-]|$)/u;

function unwrapPlainStatus(statusText) {
  const match = PLAIN_STATUS_PATTERN.exec(statusText);
  if (!match) return statusText;
  const [whole, , plain, status] = match;
  if (PLAIN_STATUS_WORDS.get(status) !== plain.trim()) return statusText;
  return status + statusText.slice(whole.length);
}

function parseStatusLines(lines) {
  const found = new Map();
  const canonicalLabels = new Map(STATUS_LABELS.map((label) => [label.toLowerCase(), label]));
  const labelPattern = new RegExp(
    `^(\\*{1,3}|_{1,3})?(${STATUS_LABELS.join("|")})[ \\t]*(?:(\\1)[ \\t]*)?:[ \\t]*(.*)$`,
    "i"
  );
  const statusPattern = /^(\*{1,3}|_{1,3}|`+)?([A-Z_]+)\1(?:[ \t]*[—-][ \t]*(.*))?[ \t]*$/i;
  for (const { statusText: rawLine, nestedReportEvidence, referenceLabels } of lines) {
    // Only visible text can carry status or evidence: HTML attributes and hidden elements do not count.
    const line = visibleTextOf(rawLine);
    const item = MARKDOWN_LIST_ITEM.exec(line);
    // A nested report-field list item can expose a contradiction, but is not
    // standalone evidence for a required status.
    if (nestedReportEvidence && !item) continue;
    const subject = item
      ? line.slice(item[0].length).replace(/^\[[ xX]\][ \t]+/u, "")
      : line.trimStart().replace(/^-(?=[A-Za-z])/u, "");
    const match = labelPattern.exec(subject);
    if (!match) continue;
    const [, emphasis, rawLabel, closedLabel, rawStatus] = match;
    let statusText = rawStatus;
    if (emphasis && !closedLabel) {
      // Emphasis can close after the colon, status, or entire status line.
      const closer = new RegExp(`${emphasis.replaceAll("*", "\\*")}(?=[ \\t—-]|$)`, "u");
      if (!closer.test(statusText) && emphasis !== "*") continue;
      statusText = statusText.replace(closer, "").trimStart();
    }
    const value = statusPattern.exec(unwrapPlainStatus(statusText));
    // A label followed by ordinary explanation is not an explicit status.
    if (!value) continue;
    const label = canonicalLabels.get(rawLabel.toLowerCase());
    const [, , status, detail] = value;
    const items = found.get(label) ?? [];
    items.push({ status: status.toUpperCase(), detail: (detail ?? "").trim(), nestedReportEvidence, referenceLabels });
    found.set(label, items);
  }
  return found;
}

function validateF1Report(markdown, options = {}) {
  const errors = [];
  const requireAiStatus = options?.requireAiStatus ?? false;
  if (typeof requireAiStatus !== "boolean") {
    errors.push("requireAiStatus must be a boolean");
  } else if (requireAiStatus) {
    errors.push(...validateAiStatus(markdown, options).errors);
  }
  const linkReferences = new Map();
  const sectionScan = splitSections(markdown, false, linkReferences);
  const sections = sectionScan.sections;
  for (const duplicate of sectionScan.duplicates) {
    if (REQUIRED_SECTIONS.includes(duplicate)) {
      errors.push(`duplicate required section: ## ${duplicate}`);
    }
  }

  for (const section of REQUIRED_SECTIONS) {
    if (!sections.has(section)) {
      errors.push(`missing required section: ## ${section}`);
    } else if (!hasUsableContent(sections.get(section))) {
      errors.push(`section must contain a concrete statement: ## ${section}`);
    }
  }

  errors.push(...validateRequiredReportFields(sectionScan));

  const statusSections = splitSections(markdown, true, linkReferences).fieldSections;
  const statusLines = parseStatusLines(statusSections.get("검증") ?? []);
  for (const label of STATUS_LABELS) {
    const entries = statusLines.get(label) ?? [];
    if (entries.length !== 1 || entries[0].nestedReportEvidence) {
      errors.push(`${label} must have exactly one explicit status line`);
      continue;
    }

    const { status, detail, referenceLabels } = entries[0];
    const hasEvidenceUrl = hasHttpUrl(detail) || hasLinkedReferenceUrl(referenceLabels, linkReferences);
    const allowed = label === "Owner Gate" ? OWNER_STATUSES : EVIDENCE_STATUSES;
    if (!allowed.has(status)) {
      errors.push(`${label} has unsupported status: ${status}`);
      continue;
    }

    if (detail.length === 0) {
      errors.push(`${label} ${status} requires evidence or a reason after an em dash`);
    }
    if (label === "Native Test" && status === "PASS" && !/(?:\bnode\b|\bnpm\b|\bmake\b|\bpytest\b|\bgo test\b|\bcargo test\b|\b\d+\/\d+\b)/i.test(detail)) {
      errors.push("Native Test PASS requires a command or a passed/total count");
    }
    if (label === "CI" && status === "PASS" && !hasEvidenceUrl) {
      errors.push("CI PASS requires a run URL");
    }
    if (label === "Owner Gate" && status === "APPROVED" && detail.length === 0) {
      errors.push("Owner Gate APPROVED requires an approval evidence reference");
    }
    if (label === "Owner Gate" && status === "APPROVED" && !hasEvidenceUrl && !/(?:\bRPL-[1-9][0-9]*\b|comment\s*#\d+)/i.test(detail)) {
      errors.push("Owner Gate APPROVED requires a linked issue, comment, or approval URL");
    }
    if (label === "Independent Review" && status === "PASS") {
      if (!/reviewer\s*[:=]\s*\S+/i.test(detail)) {
        errors.push("Independent Review PASS requires reviewer identity");
      }
      if (!/\bHEAD\b\s*[:=]?\s*[a-f0-9]{7,40}\b/i.test(detail)) {
        errors.push("Independent Review PASS requires the reviewed HEAD");
      }
    }
    if (label === "Runtime E2E" && status === "PASS") {
      if (!/runtime\s*[:=]\s*\S+/i.test(detail)) {
        errors.push("Runtime E2E PASS requires the runtime name");
      }
      if (!hasEvidenceUrl && !/\b[a-f0-9]{7,40}\b/i.test(detail)) {
        errors.push("Runtime E2E PASS requires an evidence URL or SHA");
      }
    }
  }

  const evidence = sections.get("근거") ?? "";
  const evidenceLines = sectionScan.fieldSections.get("근거") ?? [];
  const sourceText = readSourceEvidenceText(evidenceLines);
  const hasLinkedSourceUrl = evidenceLines.some(({ referenceLabels }) => hasLinkedReferenceUrl(referenceLabels, linkReferences));
  // Only visible text can be a URL or SHA: a hidden or commented-out reference does not count.
  const visibleSourceText = visibleTextOf(sourceText);
  if (hasUsableContent(evidence) && !hasHttpUrl(visibleSourceText) && !hasLinkedSourceUrl && !/\b[a-f0-9]{7,40}\b/i.test(visibleSourceText)) {
    errors.push("근거 must include a URL or a source SHA");
  }

  return { valid: errors.length === 0, errors };
}

function inspectF1DataObject(value, requiredKeys, optionalKeys = []) {
  try {
    if (utilTypes.isProxy(value) || value === null || typeof value !== "object"
      || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return null;
    const allowed = new Set([...requiredKeys, ...optionalKeys]);
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string" || !allowed.has(key))) return null;
    if (requiredKeys.some((key) => !Object.hasOwn(value, key))) return null;
    const result = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")
        || Object.hasOwn(descriptor, "get") || Object.hasOwn(descriptor, "set")) return null;
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return null;
  }
}

function isNonEmptyF1Label(value) {
  return typeof value === "string"
    && value.trim().length > 0
    && value.trim().toUpperCase() !== "UNKNOWN"
    && value.length <= 128
    && /^[\p{L}\p{N} ._@-]+$/u.test(value.trim());
}

function isF1AgentId(value) {
  return isNonEmptyF1Label(value)
    || (typeof value === "string" && value.length <= 128 && /^\/root(?:\/[a-z0-9_]+)*$/u.test(value.trim()));
}

function projectUsageCounterBreakdown(value) {
  const inspected = inspectF1DataObject(value, [
    "inputTokens",
    "cachedInputTokens",
    "outputTokens",
    "reasoningOutputTokens",
    "totalTokens",
  ], ["cacheWriteInputTokens"]);
  if (!inspected) return null;
  const projected = {};
  for (const key of ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"]) {
    if (!Number.isSafeInteger(inspected[key]) || inspected[key] < 0) return null;
    projected[key] = inspected[key];
  }
  if (Object.hasOwn(inspected, "cacheWriteInputTokens")) {
    if (!Number.isSafeInteger(inspected.cacheWriteInputTokens) || inspected.cacheWriteInputTokens < 0) return null;
    projected.cacheWriteInputTokens = inspected.cacheWriteInputTokens;
  } else {
    projected.cacheWriteInputTokens = "UNKNOWN";
  }
  return projected;
}

function formatUsageCounters(breakdown) {
  return `input=${breakdown.inputTokens}, cached_input=${breakdown.cachedInputTokens}, cache_write_input=${breakdown.cacheWriteInputTokens}, output=${breakdown.outputTokens}, reasoning_output=${breakdown.reasoningOutputTokens}, reported_total=${breakdown.totalTokens}`;
}

function unknownUsageCell(reason) {
  return `UNKNOWN — ${reason}; Agent execution tokens, model/reasoning/Fast, turn attribution, runtime/source verification, coverage, and cost remain UNKNOWN.`;
}

// This renders one opt-in adapter result into a pasteable F1 usage cell. Agent/role are caller assertions;
// the adapter event itself does not carry either identity and its token counters are not verified billing.
export function formatUsageObservationForF1(envelope, attribution) {
  const attributed = inspectF1DataObject(attribution, ["agent_id", "role"]);
  if (!attributed || !isF1AgentId(attributed.agent_id) || !isNonEmptyF1Label(attributed.role)) {
    return Object.freeze({
      agent_id: "UNKNOWN",
      role: "UNKNOWN",
      attribution: "UNKNOWN",
      usage_cell: unknownUsageCell("F1 row attribution was not supplied"),
    });
  }
  const row = Object.freeze({
    agent_id: attributed.agent_id.trim(),
    role: attributed.role.trim(),
    attribution: "CALLER_ASSERTED_F1_ROW; adapter event has no Agent/run ID",
  });
  const invocation = inspectF1DataObject(envelope, ["result", "usage_observation"]);
  if (!invocation || invocation.result === null || typeof invocation.result !== "object") {
    return Object.freeze({ ...row, usage_cell: unknownUsageCell("input is not one per-invocation adapter result") });
  }
  const observation = inspectF1DataObject(invocation.usage_observation, [
    "status", "source", "source_verification", "runtime_version", "coverage", "observed_at",
    "operation_window", "session_identity", "turn_attribution", "deduplication", "aggregation",
    "notification_count", "model", "reasoning_effort", "fast", "token_usage",
  ]);
  if (!observation) {
    return Object.freeze({ ...row, usage_cell: unknownUsageCell("usage observation shape is missing or invalid") });
  }
  const sessionIdentity = validateOpaqueIdentity(observation.session_identity);
  const absence = observation.status === "NO_NOTIFICATION_OBSERVED";
  if ((!absence && observation.status !== "UNVERIFIED_USAGE_NOTIFICATION")
    || observation.source !== CODEX_USAGE_SOURCE
    || observation.source_verification !== "UNKNOWN"
    || observation.runtime_version !== "UNKNOWN"
    || observation.coverage !== "UNKNOWN"
    || observation.turn_attribution !== "UNKNOWN"
    || observation.model !== "UNKNOWN"
    || observation.reasoning_effort !== "UNKNOWN"
    || observation.fast !== "UNKNOWN"
    || observation.deduplication !== "NOT_PERFORMED"
    || observation.aggregation !== "LATEST_NOTIFICATION_ONLY_NO_SUM"
    || !Number.isSafeInteger(observation.notification_count)
    || sessionIdentity.ok !== true || sessionIdentity.kind !== "session"
    || (absence
      ? observation.notification_count !== 0 || observation.token_usage !== null
      : observation.notification_count < 1)) {
    return Object.freeze({ ...row, usage_cell: unknownUsageCell("source, scope, or attribution evidence is incomplete") });
  }
  const canonicalTime = value => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value ? value : null;
  };
  const observedAt = canonicalTime(observation.observed_at);
  const operationWindow = inspectF1DataObject(observation.operation_window, ["started_at", "finished_at"]);
  const startedAt = canonicalTime(operationWindow?.started_at);
  const finishedAt = canonicalTime(operationWindow?.finished_at);
  if (!observedAt || !startedAt || !finishedAt || startedAt > observedAt || observedAt > finishedAt) {
    return Object.freeze({ ...row, usage_cell: unknownUsageCell("observation time window is missing or invalid") });
  }
  if (absence) {
    return Object.freeze({
      ...row,
      usage_cell: unknownUsageCell("no matching notification was observed in this operation window; this does not prove the run had no usage"),
    });
  }
  const tokenUsage = inspectF1DataObject(observation.token_usage, ["last", "total"]);
  const last = tokenUsage ? projectUsageCounterBreakdown(tokenUsage.last) : null;
  const total = tokenUsage ? projectUsageCounterBreakdown(tokenUsage.total) : null;
  if (!last || !total) {
    return Object.freeze({ ...row, usage_cell: unknownUsageCell("counter values are missing or invalid") });
  }
  const usageCell = [
    "Agent execution usage UNKNOWN (caller-attributed F1 row only; event has no Agent/run/turn attribution)",
    `unverified thread counters from ${CODEX_USAGE_SOURCE}`,
    `observed_at=${observedAt}; operation=${startedAt}..${finishedAt}`,
    `notifications=${observation.notification_count}; latest matched notification only; no deduplication or sum`,
    `last{${formatUsageCounters(last)}}`,
    `adapter_total_snapshot{${formatUsageCounters(total)}}`,
    "zero-versus-no-update meaning UNKNOWN; model/reasoning/Fast, runtime/source verification, and cost UNKNOWN",
  ].join("; ");
  return Object.freeze({ ...row, usage_cell: usageCell });
}

function readBoundedUsageInput(filename) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  const chunks = [];
  let totalBytes = 0;
  try {
    const inputStat = fs.fstatSync(fd);
    if (!inputStat.isFile() || inputStat.size > MAX_USAGE_OBSERVATION_BYTES) throw new Error("oversized input");
    while (true) {
      const buffer = Buffer.allocUnsafe(4096);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > MAX_USAGE_OBSERVATION_BYTES) throw new Error("oversized input");
      chunks.push(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

// 채팅 F1(30초 안에 파악) 요약 검사: 🔴 막힌 것/Owner 결정이 "없음"이면 막힌 표지가 🔴 밖에 없어야 한다.
// 막힌 항목을 🟡·⚪에 숨긴 채 "없음"을 쓰는 오표기를 잡는다. 구조 검사일 뿐 사실 진위는 보지 않는다.
const CHAT_RED_HEADING = /^##[ \t]+🔴/u;
// "미확인 · 재실행 필요"는 검증이 끝나지 않은 막힘이다(PASS가 붙어도 막힘으로 본다).
const CHAT_BLOCKER_MARKER = /\bBLOCKED\b|\bblocker\b|블로커|막힘|막힌|\bFAIL(?:ED|URE|S)?\b|\bfail(?:ed|ure)?\b|실패|차단|중단|미확인|재실행\s*필요/iu;
// "차단 없음", "FAIL 0건", "막힘 없습니다"처럼 막힘이 없다고 쓴 서술은 표지에서 먼저 지운다(오탐 방지).
const CHAT_NEGATED_BLOCKER = /(?:\bBLOCKED\b|\bblocker\b|블로커|막힘|막힌|\bFAIL(?:ED|URE|S)?\b|\bfail(?:ed|ure)?\b|실패|차단|중단|미확인|재실행\s*필요)\s*(?:은|는|이|가|도)?\s*(?:없음|없다|없습니다|없고|없이|아님|아니다|0\s*건|0개|없는|없어요)/giu;

// "CI 실패 원인 수정 완료 · PASS"처럼 실패를 해결했다는 근거(PASS)가 같은 줄에 있을 때만 해결된 실패로 본다.
const CHAT_RESOLVED_FAILURE = /(?:\bCI\s*)?(?:실패|FAIL(?:ED|URE|S)?)\s*(?:원인\s*)?(?:은|는|이|가)?\s*(?:수정|해결|복구)\s*(?:완료|됨|했습니다|함)/giu;
// 굵게·기울임·코드 표시를 걷어낸 뒤 "없음"/"none"인지 본다(예: **없음**).
const stripChatEmphasis = (text) => String(text).replace(/[*_`]/gu, "").trim();
// 소통 규격 §1.1: 쉬운 말 뒤 괄호 안에 원어 상태값을 둔다(예: "기준 미달(FAIL)"). 과거 판정을 인용한 이 원어는 막힘이 아니므로 먼저 걷는다.
// 범위는 한글 글자 바로 뒤(공백 허용)의 괄호 안 단일 상태 원어로 한정한다. 괄호 앞 쉬운 말이 없는 "(BLOCKED)" 단독 칸이나 괄호 밖 원어는 그대로 막힘이다.
const CHAT_QUOTED_STATUS = /(?<=[가-힣][ \t]*)[(（]\s*(?:FAIL(?:ED|URE|S)?|BLOCKED|blocker|fail(?:ed|ure)?)\s*[)）]/giu;
// 줄에 막힘 표지가 남는지: 막힘 없음 서술은 먼저 걷고, PASS 근거가 붙은 "수정 완료"만 해결된 실패로 본다.
function withoutClearedMarkers(line) {
  let scanned = String(line).replace(CHAT_QUOTED_STATUS, "").replace(CHAT_NEGATED_BLOCKER, " ");
  if (/\bPASS\b/u.test(line)) scanned = scanned.replace(CHAT_RESOLVED_FAILURE, " ");
  return scanned;
}
function blockerIn(line) {
  return CHAT_BLOCKER_MARKER.test(withoutClearedMarkers(line));
}
// 표가 아닌 문장에 남은 표지가 한글 "실패"뿐인지: 동작 설명·과거 판정에도 쓰는 말이라 이것만으로는 막힘이라고 단정하지 않는다.
// 알려진 한계: "CI 실패"처럼 현재 실패로 읽히는 짧은 문장도 표 밖이면 참고 지적으로만 남는다.
function onlyFailureWordInProse(line) {
  return !line.includes("|") && !CHAT_BLOCKER_MARKER.test(withoutClearedMarkers(line).replace(/실패/gu, " "));
}

function validateChatSummary(markdown) {
  const errors = [];
  // 참고 지적: valid 판정과 종료 코드를 바꾸지 않는다.
  const advisories = [];
  const lines = String(markdown).split(/\r?\n/u);
  const redIndex = lines.findIndex((line) => CHAT_RED_HEADING.test(line));
  if (redIndex === -1) {
    errors.push("chat summary must have a 🔴 section (막힌 것/Owner 결정)");
    return { valid: false, errors, advisories, scope: "CHAT_SUMMARY_BLOCKERS" };
  }
  let redEnd = lines.length;
  for (let index = redIndex + 1; index < lines.length; index += 1) {
    if (/^##[ \t]/u.test(lines[index])) {
      redEnd = index;
      break;
    }
  }
  const redBody = lines.slice(redIndex, redEnd);
  const redHeading = stripChatEmphasis(redBody[0]);
  const bodyLines = redBody.slice(1);
  // 🔴을 "없음"이라고 주장하는 신호: 제목이 ": 없음", 본문에 "없음" 한 줄, 또는 본문이 전부 "0개/0건" 안내뿐.
  // 안내 줄 하나 때문에 주장 자체를 끄면 굵은 **없음**과 CI 실패가 함께 있어도 통과하므로(우회) 신호를 이렇게 넓게 잡는다.
  const isNoneLine = (line) => /^(?:[-*]\s*)?(?:없음|none)\.?$/iu.test(stripChatEmphasis(line));
  const isZeroGuidance = (line) => /0\s*(?:개|건)/u.test(line) && !blockerIn(line);
  const claimsNone =
    /:\s*(?:없음|none)\s*$/iu.test(redHeading) ||
    bodyLines.some((line) => isNoneLine(line)) ||
    bodyLines.every((line) => !stripChatEmphasis(line) || isZeroGuidance(stripChatEmphasis(line)));
  if (claimsNone) {
    bodyLines.forEach((line, offset) => {
      if (blockerIn(line)) {
        errors.push(`🔴 is 없음 but a blocker sits inside 🔴 (line ${redIndex + 2 + offset}): ${line.trim()} — 없음 표기를 지우고 막힌 항목을 1줄씩 적는다`);
      }
    });
    lines.forEach((line, index) => {
      if (index >= redIndex && index < redEnd) return;
      if (!blockerIn(line)) return;
      if (onlyFailureWordInProse(line)) {
        advisories.push({
          line: index + 1,
          kind: "FAILURE_WORD",
          detail: `"실패"가 문장에 있음: ${line.trim()} — 지금 막힌 일이면 🔴에 1줄로 올린다`,
        });
      } else {
        errors.push(`🔴 is 없음 but a blocker is outside 🔴 (line ${index + 1}): ${line.trim()} — 막힌 항목은 🔴에 1줄로 올린다`);
      }
    });
  }
  return { valid: errors.length === 0, errors, advisories, scope: "CHAT_SUMMARY_BLOCKERS" };
}

// 쉬운 말 advisory(RPL-119): 채팅 요약의 문구를 본다. 정본 규칙(소통 규격 §1.1)을 문구로 확인할 뿐이며
// Runtime 강제가 아니다. 이 결과는 valid 판정과 종료 코드를 바꾸지 않는다.
// 상태값 목록 근거: 소통 규격 §1.1 표(PASS·FAIL·NOT_RUN·UNKNOWN·BLOCKED·PENDING·MERGE_READY),
// engineering-communication-ko 상태 목록(APPROVED·NOT_REQUIRED), Owner 지정 목록(CHANGES_REQUIRED·DONE_CANDIDATE·OWNER_GATE·REVIEW_ONLY).
const CHAT_PLAIN_STATUS_TOKENS = [
  "PASS", "FAIL", "NOT_RUN", "UNKNOWN", "BLOCKED", "PENDING", "MERGE_READY",
  "APPROVED", "NOT_REQUIRED", "CHANGES_REQUIRED", "DONE_CANDIDATE", "OWNER_GATE", "REVIEW_ONLY",
];
const CHAT_PLAIN_STATUS_PATTERN = new RegExp(`(?<![A-Za-z_])(?:${CHAT_PLAIN_STATUS_TOKENS.join("|")})(?![A-Za-z_])`, "gu");
// 정본(소통 규격)에 줄 길이 수치가 없어 임시 상한 120자를 쓴다(문자 수 기준). 수치가 정해지면 이 상수만 바꾼다.
const CHAT_LINE_MAX_CHARS = 120;
// 원어는 괄호 안에만 둔다. 한 단계 괄호(반각·전각)를 먼저 걷어낸 뒤 본다.
const CHAT_PARENTHESIZED = /\([^()]*\)|（[^（）]*）/gu;
const CHAT_LINK_OR_URL = /\]\(|https?:\/\//u;
// 길이 예외(RPL-119 Owner 결정): 40자 16진수 SHA, 확장자가 있는 파일 경로를 담은 줄은 줄 길이로 지적하지 않는다.
const CHAT_SHA_TOKEN = /(?<![0-9a-fA-F])[0-9a-f]{40}(?![0-9a-fA-F])/u;
const CHAT_PATH_TOKEN = /(?<![\p{L}\p{N}_.-])(?:\.{0,2}\/)?[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)+\.[A-Za-z0-9]{1,8}(?![\p{L}\p{N}_-])/u;

/**
 * 채팅 요약 문구 advisory: 괄호 밖 내부 상태값(STATUS_BARE)과 표·코드블록·링크를 뺀 긴 줄(LINE_TOO_LONG)을 지적한다.
 * 코드 블록(``` 또는 ~~~) 안은 검사하지 않는다. 문구 검사이며 사실 진위는 보지 않는다.
 */
export function checkChatPlainLanguage(markdown) {
  const lines = String(markdown).split(/\r?\n/u);
  const advisories = [];
  let openFence = null;
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    if (openFence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/u.exec(line);
      if (close && close[1][0] === openFence.char && close[1].length >= openFence.length) openFence = null;
      return;
    }
    const open = /^ {0,3}(?:[-*+]|\d{1,9}[.)])?[ \t]*(`{3,}|~{3,})/u.exec(line);
    if (open && !(open[1][0] === "`" && line.slice(open[0].length).includes("`"))) {
      openFence = { char: open[1][0], length: open[1].length };
      return;
    }

    const outside = line.replace(CHAT_PARENTHESIZED, " ");
    const tokens = [...new Set(outside.match(CHAT_PLAIN_STATUS_PATTERN) ?? [])];
    if (tokens.length > 0) {
      advisories.push({
        line: lineNo,
        kind: "STATUS_BARE",
        detail: `${tokens.join(", ")} 원어가 괄호 밖에 있음 — 쉬운 말 (원어) 형식으로 고친다`,
      });
    }

    const isTableRow = /^\s*\|/u.test(line);
    const isExemptLine = CHAT_LINK_OR_URL.test(line) || CHAT_SHA_TOKEN.test(line) || CHAT_PATH_TOKEN.test(line);
    const length = [...line.trimEnd()].length;
    if (!isTableRow && !isExemptLine && length > CHAT_LINE_MAX_CHARS) {
      advisories.push({
        line: lineNo,
        kind: "LINE_TOO_LONG",
        detail: `${length}자 > ${CHAT_LINE_MAX_CHARS}자 — 한 줄에 사실 하나만 남기고 나머지는 다음 줄로 내린다`,
      });
    }
  });
  return { advisories };
}

/**
 * 문자열 입력 순수 판정 함수 (CLI와 MCP harness_check가 같이 쓴다). 파일·표준입력을 읽지 않는다.
 * options.aiStatusOnly: AI 실행 현황 절만 검사. chatSummary: 채팅 요약의 🔴 막힘 표지 검사.
 * 반환: { valid, errors, scope, advisories } (scope·advisories는 chatSummary일 때만 있다).
 */
export function checkF1Report(markdown, { aiStatusOnly = false, chatSummary = false, options = {} } = {}) {
  if (chatSummary) return validateChatSummary(markdown);
  return aiStatusOnly
    ? validateAiStatus(markdown, { ...options, requireAiStatus: true })
    : validateF1Report(markdown, options);
}

function parseCliArguments(args) {
  const parsed = { file: null, options: {}, aiStatusOnly: false, chatSummary: false, usageObservation: null };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--chat-summary") {
      parsed.chatSummary = true;
    } else if (argument === "--require-ai-status") {
      parsed.options.requireAiStatus = true;
    } else if (argument === "--ai-status-only") {
      parsed.aiStatusOnly = true;
      parsed.options.requireAiStatus = true;
    } else if (argument === "--observed-participants-json" || argument === "--observation-coverage") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`missing value for ${argument}`);
      index += 1;
      if (argument === "--observation-coverage") {
        parsed.options.observationCoverage = value;
      } else {
        try {
          parsed.options.observedParticipants = JSON.parse(value);
        } catch {
          throw new Error("--observed-participants-json must contain valid JSON");
        }
      }
    } else if (argument === "--usage-observation-json" || argument === "--usage-agent-id" || argument === "--usage-role") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`missing value for ${argument}`);
      index += 1;
      parsed.usageObservation ??= {};
      const key = argument === "--usage-observation-json" ? "input" : argument === "--usage-agent-id" ? "agent_id" : "role";
      if (Object.hasOwn(parsed.usageObservation, key)) throw new Error(`duplicate option: ${argument}`);
      parsed.usageObservation[key] = value;
    } else if (argument.startsWith("--")) {
      throw new Error(`unknown option: ${argument}`);
    } else if (parsed.file === null) {
      parsed.file = argument;
    } else {
      throw new Error(`unexpected argument: ${argument}`);
    }
  }
  if ((parsed.options.observedParticipants !== undefined || parsed.options.observationCoverage !== undefined)
    && !parsed.options.requireAiStatus) {
    throw new Error("participant options require --require-ai-status or --ai-status-only");
  }
  if (parsed.chatSummary) {
    // 채팅 요약은 전용 검사다. 다른 검사 옵션과 섞으면 일부 검사가 조용히 건너뛰므로 거부한다.
    if (parsed.aiStatusOnly || parsed.options.requireAiStatus || parsed.options.observedParticipants !== undefined
      || parsed.options.observationCoverage !== undefined || parsed.usageObservation !== null) {
      throw new Error("--chat-summary cannot be combined with other check options (--require-ai-status, --ai-status-only, participant options, usage observation)");
    }
  }
  if (parsed.usageObservation !== null) {
    if (parsed.file !== null || parsed.aiStatusOnly || parsed.options.requireAiStatus
      || parsed.options.observedParticipants !== undefined || parsed.options.observationCoverage !== undefined
      || !Object.hasOwn(parsed.usageObservation, "input")
      || !Object.hasOwn(parsed.usageObservation, "agent_id")
      || !Object.hasOwn(parsed.usageObservation, "role")) {
      throw new Error("usage observation mode requires only --usage-observation-json, --usage-agent-id, and --usage-role");
    }
  }
  return parsed;
}

function main() {
  let parsed;
  try {
    parsed = parseCliArguments(process.argv.slice(2));
  } catch (error) {
    console.error("usage: node scripts/f1-report-advisory.mjs <report.md> [--require-ai-status] [--observed-participants-json '<json>'] [--observation-coverage complete|partial|unknown] [--ai-status-only]");
    console.error("       node scripts/f1-report-advisory.mjs --usage-observation-json <file> --usage-agent-id <id> --usage-role <role>");
    console.error(`invalid_arguments: ${error.message}`);
    process.exit(2);
  }
  if (parsed.usageObservation !== null) {
    let envelope;
    try {
      envelope = JSON.parse(readBoundedUsageInput(parsed.usageObservation.input));
    } catch (error) {
      console.error(`invalid_usage_observation: ${error.message === "oversized input" ? error.message : "input must be bounded valid JSON"}`);
      process.exit(2);
    }
    const formatted = formatUsageObservationForF1(envelope, {
      agent_id: parsed.usageObservation.agent_id,
      role: parsed.usageObservation.role,
    });
    console.log(JSON.stringify({
      mode: "MANUAL_F1_USAGE_CELL; not inserted into a report",
      ...formatted,
    }));
    return;
  }
  const { file } = parsed;
  if (!file) {
    console.error("usage: node scripts/f1-report-advisory.mjs <report.md> [--require-ai-status] [--observed-participants-json '<json>'] [--observation-coverage complete|partial|unknown] [--ai-status-only]");
    console.error("       node scripts/f1-report-advisory.mjs --usage-observation-json <file> --usage-agent-id <id> --usage-role <role>");
    process.exit(2);
  }
  if (!fs.existsSync(file)) {
    console.error(`missing_report: ${file}`);
    process.exit(3);
  }

  const markdown = fs.readFileSync(file, "utf8");
  if (parsed.chatSummary) {
    const chat = validateChatSummary(markdown);
    const plain = checkChatPlainLanguage(markdown);
    for (const advisory of chat.advisories) console.log(`advisory_blocker_wording: line ${advisory.line}: ${advisory.kind} — ${advisory.detail}`);
    if (!chat.valid) {
      for (const error of chat.errors) console.error(`invalid: ${error}`);
      for (const advisory of plain.advisories) console.log(`advisory_plain_language: line ${advisory.line}: ${advisory.kind} — ${advisory.detail}`);
      console.error("advisory_only: chat summary structure only; facts, URLs, SHAs, and review independence are not verified");
      process.exit(1);
    }
    console.log(`f1_chat_summary_blockers_valid: ${file}`);
    for (const advisory of plain.advisories) console.log(`advisory_plain_language: line ${advisory.line}: ${advisory.kind} — ${advisory.detail}`);
    console.log("advisory_only: chat summary structure only; this does not mean the eight-section F1 is valid");
    return;
  }
  const result = checkF1Report(markdown, { aiStatusOnly: parsed.aiStatusOnly, options: parsed.options });
  if (!result.valid) {
    for (const error of result.errors) console.error(`invalid: ${error}`);
    console.error("advisory_only: report facts, URLs, SHAs, and review independence are not verified");
    process.exit(1);
  }
  if (parsed.aiStatusOnly) {
    console.log(`f1_ai_status_structure_valid_partial: ${file}`);
    console.log("advisory_scope: AI_STATUS_ONLY; this does not mean the full eight-section F1 is valid");
  } else {
    console.log(`f1_report_structure_valid: ${file}`);
  }
  console.log("advisory_only: report facts, URLs, SHAs, and review independence are not verified");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

export { AI_STATUS_SECTION, REQUIRED_SECTIONS, validateAiStatus, validateF1Report, validateChatSummary, splitSections };
