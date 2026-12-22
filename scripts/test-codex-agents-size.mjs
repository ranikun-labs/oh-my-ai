#!/usr/bin/env node
// Contract test: the must-keep part of the generated Codex AGENTS.md must fit
// inside the Codex project-doc byte cap (32,768 bytes) with a 1 KiB margin.
// Codex drops everything after the cap when only the repository file is loaded,
// so safety/approval sections must sit before the detail sections.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CAP_BYTES = 32768;
const SAFE_BYTES = 31744; // 1 KiB margin for the must-keep part

// Must-keep (가) sections, in required order. Removing or moving one fails.
const MUST_KEEP = [
  "# Codex adapter",
  "## 표현 원칙",
  "## 대화 규칙",
  "## Core 플랫폼 계약",
  "## spec·결정·세션",
  "## 설치 상태",
  "## 실행 장애 복구",
  "## Execution Policy",
  "## Git / GitHub 작업 원칙",
  "## 문서 산출물 추적 정책",
];
const LAST_MUST_KEEP_LINE = "  - staged 문서 검토:";
const DETAIL_BOUNDARY = "## 품질 기준";
// Detail sections that must stay after the boundary (they may be cut).
const DETAIL_AFTER_BOUNDARY = ["## 하네스 용어", "## 작업 라우팅", "## 스킬 사용 로그"];

const text = readFileSync(path.join(root, "AGENTS.md"), "utf8");
const bytes = Buffer.from(text, "utf8");
const failures = [];

function offsetOf(needle) {
  const idx = text.indexOf(needle);
  return idx < 0 ? -1 : Buffer.byteLength(text.slice(0, idx), "utf8");
}

for (const heading of MUST_KEEP) {
  const off = offsetOf(`\n${heading}`) >= 0 ? offsetOf(`\n${heading}`) : offsetOf(heading);
  if (off < 0) failures.push(`필수 절이 없다: ${heading}`);
  else if (off >= SAFE_BYTES) failures.push(`필수 절이 안전 구간(${SAFE_BYTES}바이트) 밖에 있다: ${heading} @${off}`);
}

const boundary = offsetOf(`\n${DETAIL_BOUNDARY}`);
if (boundary < 0) failures.push(`상세 절 경계가 없다: ${DETAIL_BOUNDARY}`);
else if (boundary > SAFE_BYTES) failures.push(`필수 영역 끝(${boundary})이 ${SAFE_BYTES}바이트를 넘는다`);

const lastLine = offsetOf(LAST_MUST_KEEP_LINE);
if (lastLine < 0) failures.push(`필수 영역 마지막 줄이 없다: ${LAST_MUST_KEEP_LINE}`);
else if (lastLine >= SAFE_BYTES) failures.push(`필수 영역 마지막 줄이 ${SAFE_BYTES}바이트 밖에 있다 @${lastLine}`);

for (const heading of DETAIL_AFTER_BOUNDARY) {
  const off = offsetOf(`\n${heading}`);
  if (off >= 0 && boundary >= 0 && off < boundary) failures.push(`상세 절이 필수 영역 앞에 있다: ${heading}`);
}

if (bytes.length > CAP_BYTES) {
  // Not a failure by itself: the tail may be cut. The must-keep checks above are the gate.
}

if (failures.length) {
  console.error("FAIL test-codex-agents-size");
  for (const f of failures) console.error(`- ${f}`);
  process.exitCode = 1;
} else {
  console.log(`PASS test-codex-agents-size (필수 영역 끝 ${boundary} / 안전 ${SAFE_BYTES} / 상한 ${CAP_BYTES}바이트)`);
}
