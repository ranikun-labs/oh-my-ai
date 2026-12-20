#!/usr/bin/env node
// RPL-119: 채팅 F1 요약의 "쉬운 말" advisory 회귀 테스트.
// 규칙 출처: docs/harness/communication-spec.md §1.1 — 내부 상태값·영어 약어는 본문에 그대로 쓰지 않고
// 원어는 괄호 안에만 둔다. 한 줄에는 사실 하나만 쓴다(긴 줄 지적).
// 상한 120자는 정본에 수치가 없어 임시로 둔 값이다. 이 테스트는 문구 검사만 확인하며 Runtime 강제가 아니다.
// 이 advisory는 valid 판정과 종료 코드를 바꾸지 않는다(기존 검사 결과 보존).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkChatPlainLanguage, validateChatSummary } from "./f1-report-advisory.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptsDir, "..");

const base = [
  "# 빌드 — 지금 할 일",
  "> 전체 목표 속 의미 한 줄",
  "",
  "## 🔴 1. 막힌 것/Owner 결정: 없음",
  "지금 정하실 것은 0개입니다.",
  "",
].join("\n");

const lineNumberOf = (markdown, text) => markdown.split("\n").indexOf(text) + 1;
const statusHits = (markdown) => checkChatPlainLanguage(markdown).advisories.filter((a) => a.kind === "STATUS_BARE");
const lengthHits = (markdown) => checkChatPlainLanguage(markdown).advisories.filter((a) => a.kind === "LINE_TOO_LONG");

// 양성 1: 괄호 밖 NOT_RUN 단독 사용
const bareStatusLine = "검증은 NOT_RUN 상태입니다.";
const bareStatus = `${base}${bareStatusLine}\n`;
// 양성 2: 표 상태 칸에 원어만 있는 경우(정본은 `쉬운 말 (원어)` 형식)
const bareStatusInTable = `${base}| 항목 | 상태 |\n|---|---|\n| Required CI | PASS |\n`;
// 양성 3: 한 줄에 사실 여러 개를 몰아 쓴 121자 줄(표·링크 아님)
const overlongLine = "가".repeat(121);
const longProse = `${base}${overlongLine}\n`;

// 음성 1: 괄호 안 원어는 허용
const parenStatus = `${base}검증은 실행 안 함 (NOT_RUN) 입니다.\n`;
// 음성 2: 코드 블록 안 상태값은 검사하지 않는다
const fencedStatus = `${base}\`\`\`\nNOT_RUN\nPASS\n\`\`\`\n`;
// 음성 3: 표 행은 길이 검사에서 제외한다(상태 칸에는 쉬운 말 (원어)을 쓴다)
const longTableRow = `${base}| 항목 | 근거 |\n|---|---|\n| 검증 | 실행 안 함 (NOT_RUN) ${"나".repeat(150)} |\n`;
// 음성 4: 링크 줄은 길이 검사에서 제외한다
const longLinkLine = `- [RPL-119 · ${"나".repeat(120)}](https://example.com/rpl-119)`;
const longLink = `${base}${longLinkLine}\n`;
// 음성 5: 정확히 120자인 줄은 지적하지 않는다(경계값)
const exact120 = `${base}${"가".repeat(120)}\n`;

// 양성 검사
{
  const hits = statusHits(bareStatus);
  assert.equal(hits.length, 1, `괄호 밖 NOT_RUN은 1건 지적해야 한다: ${JSON.stringify(checkChatPlainLanguage(bareStatus))}`);
  assert.equal(hits[0].line, lineNumberOf(bareStatus, bareStatusLine), "지적 줄 번호가 원문과 맞아야 한다");
  assert.match(hits[0].detail, /NOT_RUN/u);
}
{
  const hits = statusHits(bareStatusInTable);
  assert.ok(hits.some((a) => /PASS/u.test(a.detail)), `표 상태 칸의 원어 PASS는 지적해야 한다: ${JSON.stringify(hits)}`);
}
{
  const hits = lengthHits(longProse);
  assert.equal(hits.length, 1, `121자 줄은 1건 지적해야 한다: ${JSON.stringify(checkChatPlainLanguage(longProse))}`);
  assert.equal(hits[0].line, lineNumberOf(longProse, overlongLine), "긴 줄 지적의 줄 번호가 맞아야 한다");
}

// 음성 검사
assert.equal(statusHits(parenStatus).length, 0, "괄호 안 NOT_RUN은 지적하지 않는다");
assert.equal(statusHits(fencedStatus).length, 0, "코드 블록 안 상태값은 지적하지 않는다");
assert.equal(lengthHits(longTableRow).length, 0, "표 행은 길이 검사에서 제외한다");
assert.equal(lengthHits(longLink).length, 0, "링크 줄은 길이 검사에서 제외한다");
assert.equal(lengthHits(exact120).length, 0, "정확히 120자 줄은 지적하지 않는다");

// 음성 6: 긴 줄이라도 SHA(40자 16진수)를 포함하면 길이 검사에서 제외한다(RPL-119 예외: SHA).
const shaLine = `${base}기준 HEAD ${"9aba9ceddcee3d81daae141bf478d61b92a4993a"} 에서 검증했고 나머지 설명은 ${"가".repeat(90)}\n`;
// 음성 7: 긴 줄이라도 파일 경로(확장자 포함)를 포함하면 길이 검사에서 제외한다(RPL-119 예외: 경로).
const pathLine = `${base}변경 파일은 skills/engineering-communication-ko/SKILL.md 이고 나머지 설명은 ${"가".repeat(90)}\n`;
// 양성 4: SHA·경로 예외는 해당 토큰이 없는 긴 한글 문장에는 적용하지 않는다(기존 121자 양성 유지).
const sha = "9aba9ceddcee3d81daae141bf478d61b92a4993a";
assert.equal(sha.length, 40, "테스트 SHA 길이 확인");
assert.equal(lengthHits(shaLine).length, 0, "SHA가 포함된 긴 줄은 길이 검사에서 제외한다");
assert.equal(lengthHits(pathLine).length, 0, "파일 경로가 포함된 긴 줄은 길이 검사에서 제외한다");
assert.equal(lengthHits(longProse).length, 1, "SHA·경로가 없는 121자 한글 줄은 여전히 지적한다");

// 기존 검사 결과 보존: advisory가 생겨도 valid는 바뀌지 않는다.
assert.equal(validateChatSummary(bareStatus).valid, true, "쉬운 말 advisory는 valid를 바꾸지 않는다");
assert.equal(validateChatSummary(longProse).valid, true, "긴 줄 advisory는 valid를 바꾸지 않는다");

// CLI: advisory 줄을 출력하되 종료 코드는 기존과 같다(지적 있어도 0).
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "f1-plain-"));
try {
  const bareFile = path.join(tmp, "bare.md");
  fs.writeFileSync(bareFile, bareStatus);
  const bareCli = spawnSync(process.execPath, [path.join(scriptsDir, "f1-report-advisory.mjs"), "--chat-summary", bareFile], { encoding: "utf8" });
  assert.equal(bareCli.status, 0, `advisory 지적만으로 종료 코드가 바뀌면 안 된다: ${bareCli.stdout}${bareCli.stderr}`);
  assert.match(bareCli.stdout, /advisory_plain_language: line \d+: STATUS_BARE/u);
  assert.match(bareCli.stdout, /f1_chat_summary_blockers_valid:/u);

  const parenFile = path.join(tmp, "paren.md");
  fs.writeFileSync(parenFile, parenStatus);
  const parenCli = spawnSync(process.execPath, [path.join(scriptsDir, "f1-report-advisory.mjs"), "--chat-summary", parenFile], { encoding: "utf8" });
  assert.equal(parenCli.status, 0, `${parenCli.stdout}${parenCli.stderr}`);
  assert.doesNotMatch(parenCli.stdout, /advisory_plain_language:/u, "괄호 안 원어만 있으면 advisory 줄이 없어야 한다");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 정본 채팅 예시(docs/examples)는 valid 판정이 그대로여야 한다. 쉬운 말 지적 개수는 보고하며 fixture는 고치지 않는다.
const example = path.join(repoRoot, "docs", "examples", "f1-human-summary-rpl119.md");
assert.equal(validateChatSummary(fs.readFileSync(example, "utf8")).valid, true, "채팅 예시는 기존과 같이 valid여야 한다");

console.log("test-f1-chat-plain-language: PASS");
