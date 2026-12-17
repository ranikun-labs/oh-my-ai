#!/usr/bin/env node
// RPL-534 AC4: docs/harness/runtime-enforcement-matrix.md 표 계약 테스트.
// 단언: 표 헤더·7개 규칙 행 존재, 칸 값은 허용 값만, '강제'·'서버 강제' 칸은 실제 존재하는 파일:줄 근거를 가진다.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC = path.join(ROOT, "docs/harness/runtime-enforcement-matrix.md");

const HEADER = ["규칙", "근거 Jira", "Claude Code", "Codex", "ChatGPT(웹/앱, 하네스 훅 없음)", "강제 수단(파일:줄)", "비고"];
const RUNTIME_COLS = [2, 3, 4];
const ALLOWED = new Set(["강제", "서버 강제", "안내", "UNKNOWN"]);
const RULE_KEYWORDS = [
  /같은 원인 2회/u,
  /테스트 은폐/u,
  /F4 시간 한도/u,
  /검수 영수증/u,
  /master\/main 직접 push/u,
  /--role/u,
  /즉시 크리티컬 보고/u,
];
const CITATION = /([\w.\/-]+\.(?:mjs|json|yml|md)):(\d+)(?:-(\d+))?/gu;

const text = readFileSync(DOC, "utf8");
const lines = text.split("\n");

const headerIndex = lines.findIndex(line => line.startsWith("|") && line.includes("| 규칙 |"));
assert.ok(headerIndex >= 0, "매트릭스 표 헤더가 없다");

const header = lines[headerIndex].split("|").slice(1, -1).map(cell => cell.trim());
assert.deepEqual(header, HEADER, "표 헤더 열이 계약과 다르다");

const rows = [];
for (let i = headerIndex + 2; i < lines.length && lines[i].startsWith("|"); i += 1) {
  const cells = lines[i].split("|").slice(1, -1).map(cell => cell.trim());
  assert.equal(cells.length, HEADER.length, `행 열 수 불일치(${i + 1}행): ${cells.length}`);
  rows.push({ line: i + 1, cells });
}

assert.equal(rows.length, 7, `규칙 행은 7개여야 한다(현재 ${rows.length})`);

for (const keyword of RULE_KEYWORDS) {
  const row = rows.find(r => keyword.test(r.cells[0]));
  assert.ok(row, `규칙 행 누락: ${keyword}`);
}

const countLines = new Map();
function lineCountOf(relPath) {
  if (!countLines.has(relPath)) {
    const abs = path.join(ROOT, relPath);
    assert.ok(existsSync(abs), `근거 파일이 없다: ${relPath}`);
    countLines.set(relPath, readFileSync(abs, "utf8").split("\n").length);
  }
  return countLines.get(relPath);
}

for (const row of rows) {
  const label = `${row.line}행(${row.cells[0]})`;
  for (const col of RUNTIME_COLS) {
    const value = row.cells[col];
    assert.ok(ALLOWED.has(value), `${label} ${HEADER[col]} 칸 값이 허용 밖: "${value}"`);
  }
  const evidence = row.cells[5];
  const citations = [...evidence.matchAll(CITATION)];
  const needsEvidence = row.cells.some((_, col) => RUNTIME_COLS.includes(col) && ["강제", "서버 강제"].includes(row.cells[col]));
  if (needsEvidence) {
    assert.ok(citations.length > 0, `${label}: 강제 칸이 있는데 파일:줄 근거가 없다`);
  }
  for (const match of citations) {
    const [, relPath, startText, endText] = match;
    const start = Number(startText);
    const end = endText ? Number(endText) : start;
    const count = lineCountOf(relPath);
    assert.ok(start >= 1 && end >= start && end <= count, `${label}: 근거 줄 범위가 파일과 맞지 않는다 ${relPath}:${startText}-${endText ?? startText} (파일 ${count}줄)`);
  }
}

const footnote = text.slice(text.indexOf("## 검증 수준"), text.indexOf("## 매트릭스"));
assert.match(footnote, /정적 분석/u, "각주에 정적 분석 구분이 없다");
assert.match(footnote, /NOT_RUN/u, "각주에 런타임 관찰 NOT_RUN 표기가 없다");

console.log(`runtime-enforcement-matrix contract: PASS (rows ${rows.length})`);
