#!/usr/bin/env node
// Contract test: the must-keep part of the generated Codex AGENTS.md must fit
// inside the Codex project-doc byte cap (32,768 bytes) with a 1 KiB margin.
// Codex drops everything after the cap when only the repository file is loaded,
// so safety/approval sections must sit before the detail sections, in this order.
// Usage: node scripts/test-codex-agents-size.mjs [path-to-AGENTS.md]
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, "AGENTS.md");
const CAP_BYTES = 32768;
const SAFE_BYTES = 31744; // 1 KiB margin for the must-keep part

// Must-keep sections, in required order. Missing, moved after the boundary,
// or reordered fails. The priority line is a must-keep line (F1).
const MUST_KEEP = [
  "# Codex adapter",
  "## 응답 스타일",
  "## 표현 원칙",
  "- **규칙 충돌 시 우선순위**",
  "## 대화 규칙",
  "## Core 플랫폼 계약",
  "## spec·결정·세션",
  "## 설치 상태",
  "## 실행 장애 복구",
  "## Execution Policy",
  "## Git / GitHub 작업 원칙",
  "## 문서 산출물 추적 정책",
];
// Single lines that must sit before the boundary: the truncation notice and the
// merge-approval rules. Checked by line because their section heading alone
// would still pass if the block were deleted or moved to a detail section.
const NOTICE = "마지막 절 `## ";
const MUST_KEEP_LINES = [NOTICE, "  - **보고만 하는 병합", "    - Owner 확인 대상은 "];
const DETAIL_BOUNDARY = "## 품질 기준";
// Quality lines with no full equivalent in the must-keep part. They sit right
// after the boundary, so only the real cap applies, not the 1 KiB margin.
const DELIVERED_LINES = ["- **증거 없이 단언 금지.**", "- **비판적 푸시백.**"];
// Detail sections that must stay after the boundary (they may be cut).
const DETAIL_AFTER_BOUNDARY = ["## 하네스 용어", "## 작업 라우팅", "## 스킬 사용 로그"];

const text = readFileSync(target, "utf8");
const failures = [];

// Character index of the start of a line that begins with needle, or -1.
function lineStartChar(needle) {
  const re = new RegExp("(^|\\n)" + needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const m = re.exec(text);
  return m ? m.index + m[1].length : -1;
}

const toBytes = (charIdx) => Buffer.byteLength(text.slice(0, charIdx), "utf8");
const lineStart = (needle) => {
  const c = lineStartChar(needle);
  return c < 0 ? -1 : toBytes(c);
};

let previous = -1;
for (const item of MUST_KEEP) {
  const start = lineStart(item);
  if (start < 0) {
    failures.push(`필수 항목이 없다: ${item}`);
    continue;
  }
  if (start <= previous) failures.push(`필수 항목 순서가 앞 항목보다 앞에 있다: ${item}`);
  // End of this item = next "## " heading after its start (or end of file).
  const startChar = lineStartChar(item);
  const nextChar = text.indexOf("\n## ", startChar + 1);
  const end = toBytes(nextChar < 0 ? text.length : nextChar);
  if (end > SAFE_BYTES) failures.push(`필수 항목 본문 끝(${end})이 ${SAFE_BYTES}바이트를 넘는다: ${item}`);
  previous = start;
}

const boundary = lineStart(DETAIL_BOUNDARY);
if (boundary < 0) failures.push(`상세 절 경계가 없다: ${DETAIL_BOUNDARY}`);
else if (boundary <= previous) failures.push(`상세 절 경계가 필수 항목 앞에 있다: ${DETAIL_BOUNDARY}`);
else if (boundary > SAFE_BYTES) failures.push(`필수 영역 끝(${boundary})이 ${SAFE_BYTES}바이트를 넘는다`);

// The quality rules (RPL-482) must fit under the real cap, so a Codex load keeps every
// rule. Measured to the end of the last "- " rule line, not the section end: the closing
// "마지막 절 ..." notice repeats the top notice, so it is not a rule (cap check only).
if (boundary >= 0) {
  const qualityStart = lineStartChar(DETAIL_BOUNDARY);
  const qualityEndChar = text.indexOf("\n## ", qualityStart + 1);
  const section = text.slice(qualityStart, qualityEndChar < 0 ? text.length : qualityEndChar);
  const lastRuleAt = section.lastIndexOf("\n- ");
  const lastRuleLineEnd = section.indexOf("\n", lastRuleAt + 1);
  const rulesEndChar = qualityStart + (lastRuleLineEnd < 0 ? section.length : lastRuleLineEnd);
  const rulesEnd = toBytes(rulesEndChar);
  if (lastRuleAt < 0 || rulesEnd > CAP_BYTES) failures.push(`품질 기준 규칙 끝(${rulesEnd})이 상한 ${CAP_BYTES}바이트를 넘는다`);
}

for (const item of MUST_KEEP_LINES) {
  const start = lineStart(item);
  if (start < 0) failures.push(`필수 줄이 없다: ${item}`);
  else if (boundary >= 0 && start > boundary) failures.push(`필수 줄이 상세 절 뒤에 있다: ${item}`);
}

// The notice tells readers which last section to look for, so it must name the real one.
const lastHeading = text.split("\n").filter((l) => l.startsWith("## ")).at(-1) ?? "";
for (const line of text.split("\n").filter((l) => l.startsWith(NOTICE))) {
  const named = line.split("`")[1];
  if (lastHeading !== named && !lastHeading.startsWith(`${named} — `)) {
    failures.push(`안내문의 마지막 절(${named})이 실제 마지막 절(${lastHeading})과 다르다`);
  }
}

for (const item of DELIVERED_LINES) {
  const startChar = lineStartChar(item);
  if (startChar < 0) {
    failures.push(`전달해야 할 줄이 없다: ${item}`);
    continue;
  }
  const nextChar = text.indexOf("\n", startChar);
  const end = toBytes(nextChar < 0 ? text.length : nextChar);
  if (end > CAP_BYTES) failures.push(`전달해야 할 줄의 끝(${end})이 상한 ${CAP_BYTES}바이트를 넘는다: ${item}`);
}

for (const item of DETAIL_AFTER_BOUNDARY) {
  const off = lineStart(item);
  if (off >= 0 && boundary >= 0 && off < boundary) failures.push(`상세 절이 필수 영역 앞에 있다: ${item}`);
}

if (failures.length) {
  console.error("FAIL test-codex-agents-size");
  for (const f of failures) console.error(`- ${f}`);
  process.exitCode = 1;
} else {
  console.log(`PASS test-codex-agents-size (필수 영역 끝 ${boundary} / 안전 ${SAFE_BYTES} / 상한 ${CAP_BYTES}바이트)`);
}
