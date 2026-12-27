#!/usr/bin/env node
// 채팅 F1(30초 안에 파악) 요약의 🔴 "없음" 오표기 회귀 테스트.
// 회귀 배경: Owner 결정이 0개라 🔴에 "없음"을 쓰면, 실제 막힌 항목(BLOCKED/FAIL 등)이 🟡·⚪에 있어도 통과했다.
// 규칙: 막힌 항목이 하나라도 있으면 🔴에 올려야 하며, 🔴이 "없음"인데 막힌 표지가 밖에 있으면 실패해야 한다.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateChatSummary } from "./f1-report-advisory.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptsDir, "..");

const cleanNone = `# 빌드 — 지금 할 일
> 전체 목표 속 의미 한 줄

## 🔴 1. 막힌 것/Owner 결정: 없음
지금 정하실 것은 0개입니다.

## 🟡 2~3. 다음 순서
| # | 할 일 | 상태·누가 |
|---|---|---|
| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |

## ⚪ 나중에
- 없음

---
지금 정하실 것은 0개입니다.
`;

// 실제 막힘이 🟡 행에 있는데 🔴은 "없음"인 경우 (회귀 재현 케이스)
const blockerHiddenUnderNone = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | 배포 검증 | BLOCKED · CI 실패로 진행 불가 |",
);

// ⚪에 FAIL 표지가 숨은 경우
const failHiddenInLater = cleanNone.replace("- 없음", "- 통합 테스트 FAIL 상태로 남아 있음");

// 막힘을 🔴에 올린 올바른 형식
const blockerShown = blockerHiddenUnderNone
  .replace("## 🔴 1. 막힌 것/Owner 결정: 없음", "## 🔴 1. 막힌 것/Owner 결정 (결정마다 1줄)")
  .replace("지금 정하실 것은 0개입니다.\n", "- 배포 검증: CI 실패로 BLOCKED · 바뀌는 것: 배포 재시도 · 되돌리기: 해당 없음 · 원인 수정 후 진행합니다.\n\n지금 정하실 것은 1개입니다.\n")
  .replace("지금 정하실 것은 0개입니다.\n", "지금 정하실 것은 1개입니다.\n");

const cases = [
  { name: "정상: 🔴 없음 + 막힘 없음", md: cleanNone, valid: true },
  { name: "회귀: 🔴 없음인데 🟡에 BLOCKED", md: blockerHiddenUnderNone, valid: false, errorIncludes: "🔴" },
  { name: "회귀: 🔴 없음인데 ⚪에 FAIL", md: failHiddenInLater, valid: false, errorIncludes: "🔴" },
  { name: "정상: 막힘을 🔴에 1줄로 올림", md: blockerShown, valid: true },
];

for (const c of cases) {
  const result = validateChatSummary(c.md);
  assert.equal(result.valid, c.valid, `${c.name}: ${JSON.stringify(result.errors)}`);
  if (!c.valid) {
    assert.ok(result.errors.some((e) => e.includes(c.errorIncludes)), `${c.name}: error must point at 🔴 (${JSON.stringify(result.errors)})`);
  }
}

// CLI 경로도 같은 판정을 해야 한다(스킬 절차가 호출하는 진입점).
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "f1-chat-"));
const bad = path.join(tmp, "bad.md");
fs.writeFileSync(bad, blockerHiddenUnderNone);
const cli = spawnSync(process.execPath, [path.join(scriptsDir, "f1-report-advisory.mjs"), "--chat-summary", bad], { encoding: "utf8" });
assert.equal(cli.status, 1, `CLI must reject hidden blocker under 없음: ${cli.stdout}${cli.stderr}`);
fs.rmSync(tmp, { recursive: true, force: true });

// (a) 🔴 "없음"인데 🟡 표에 CI 실패가 있으면 실패해야 한다(BLOCKED 표지 없이 "실패"만 쓴 경우).
const ciFailureUnderNone = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | Required CI | CI 실패 · 재실행 필요 |",
);
// (b) "PASS · 차단 없음"처럼 차단이 없다는 서술은 막힘으로 보지 않아야 한다(오탐 금지).
const negatedBlockerWording = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | 로컬 검증 재실행 | PASS · 차단 없음 |",
);
const cases2 = [
  { name: "회귀(a): 🔴 없음인데 🟡 표에 CI 실패", md: ciFailureUnderNone, valid: false, errorIncludes: "🔴" },
  { name: "회귀(b): PASS·차단 없음은 통과", md: negatedBlockerWording, valid: true },
];
for (const c of cases2) {
  const result = validateChatSummary(c.md);
  assert.equal(result.valid, c.valid, `${c.name}: ${JSON.stringify(result.errors)}`);
  if (!c.valid) {
    assert.ok(result.errors.some((e) => e.includes(c.errorIncludes)), `${c.name}: error must point at 🔴 (${JSON.stringify(result.errors)})`);
  }
}

// (d) 🔴 본문이 굵은 글씨 **없음** 이어도 "없음"으로 읽어야 한다. 그러면 🟡의 CI 실패는 막혀야 한다(우회 금지).
const boldNoneWithCiFailure = cleanNone
  .replace("## 🔴 1. 막힌 것/Owner 결정: 없음\n지금 정하실 것은 0개입니다.\n", "## 🔴 1. 막힌 것/Owner 결정\n**없음**\n")
  .replace("| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |", "| 2 | Required CI | CI 실패 · 재실행 필요 |");
// (e) "CI 실패 원인 수정 완료"가 PASS 근거와 같은 줄에 있으면 막힌 표지가 아니므로 통과해야 한다(오탐 금지).
const ciFailureResolvedWithPass = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | Required CI | CI 실패 원인 수정 완료 · PASS |",
);
const cases3 = [
  { name: "회귀(d): 🔴 **없음**(굵게)인데 🟡에 CI 실패", md: boldNoneWithCiFailure, valid: false, errorIncludes: "🔴" },
  { name: "회귀(e): CI 실패 원인 수정 완료 + PASS 는 통과", md: ciFailureResolvedWithPass, valid: true },
];
for (const c of cases3) {
  const result = validateChatSummary(c.md);
  assert.equal(result.valid, c.valid, `${c.name}: ${JSON.stringify(result.errors)}`);
  if (!c.valid) {
    assert.ok(result.errors.some((e) => e.includes(c.errorIncludes)), `${c.name}: error must point at 🔴 (${JSON.stringify(result.errors)})`);
  }
}

// (c) 채팅 요약 모드와 다른 검사 옵션을 섞으면 검사를 건너뛰지 말고 인자 오류(exit 2)로 거부해야 한다.
const mixedDir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "f1-mixed-"));
const mixedFile = path.join(mixedDir, "clean.md");
fs.writeFileSync(mixedFile, cleanNone);
for (const extra of [["--ai-status-only"], ["--require-ai-status"], ["--observation-coverage", "complete"], ["--usage-observation-json", mixedFile]]) {
  const mixed = spawnSync(process.execPath, [path.join(scriptsDir, "f1-report-advisory.mjs"), "--chat-summary", ...extra, mixedFile], { encoding: "utf8" });
  assert.equal(mixed.status, 2, `--chat-summary with ${extra[0]} must be rejected, not silently skip checks: ${mixed.stdout}${mixed.stderr}`);
}
fs.rmSync(mixedDir, { recursive: true, force: true });

// 정본 예시가 아니라 채팅 예시 파일도 같은 규칙을 통과해야 한다.
const example = path.join(repoRoot, "docs", "examples", "f1-human-summary-rpl119.md");
assert.equal(validateChatSummary(fs.readFileSync(example, "utf8")).valid, true, "chat example must pass the chat summary check");

// (a) 규칙: 막힌 항목이 있으면 🔴 "없음"을 쓰지 않는다는 문장이 스킬 정본에 있어야 한다.
const skill = fs.readFileSync(path.join(repoRoot, "skills", "engineering-communication-ko", "SKILL.md"), "utf8");
assert.ok(
  skill.includes("막힌 항목이 하나라도 있으면") && /🔴[^\n]*없음[^\n]*막힌/u.test(skill.replace(/\n/gu, " ")) === true,
  "engineering-communication-ko 정본은 막힌 항목이 있으면 🔴 '없음'을 쓰지 않는다는 규칙을 가져야 한다",
);
// (a-2) 호출 절차: 스킬이 채팅 요약 검사 명령을 직접 안내해야 실제 보고 전에 검사를 돌린다.
assert.ok(
  skill.includes("node <oh-my-ai 루트>/scripts/f1-report-advisory.mjs --chat-summary"),
  "engineering-communication-ko 정본은 채팅 요약 검사 명령(--chat-summary)을 절차로 안내해야 한다",
);

// (b) 예시 순서: Source Merge 승인 요청은 Required CI와 독립 Review가 끝난 뒤에만 한다(NOT_RUN 상태에서 승인을 묻지 않는다).
const exampleLines = fs.readFileSync(example, "utf8").split(/\r?\n/u);
const mergeLines = exampleLines.filter((line) => line.includes("Source Merge"));
assert.ok(mergeLines.length > 0, "example must mention Source Merge");
for (const line of mergeLines) {
  assert.ok(!line.includes("승인하시면"), `Source Merge must not ask for approval before Required CI and independent Review finish: ${line}`);
  assert.ok(/끝난 뒤|이후/u.test(line), `Source Merge line must state it waits for Required CI and independent Review: ${line}`);
}

// (f) 회귀(MAJOR): 🔴 본문이 굵은 **없음**이고 "0개" 안내 줄이 함께 있어도 "없음"으로 읽어야 한다.
// 기존 구현은 본문 모든 줄이 "없음"일 때만 없음으로 봐서, 안내 줄 하나로 검사가 꺼져 🟡의 CI 실패가 통과했다.
const boldNoneWithGuidanceAndCiFailure = cleanNone
  .replace("## 🔴 1. 막힌 것/Owner 결정: 없음\n지금 정하실 것은 0개입니다.\n", "## 🔴 1. 막힌 것/Owner 결정\n**없음**\n지금 정하실 것은 0개입니다.\n")
  .replace("| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |", "| 2 | Required CI | CI 실패 · 재실행 필요 |");
// (g) 회귀(MAJOR): "PASS 미확인 · 재실행 필요"는 검증이 끝나지 않은 막힘이므로 🔴 "없음"과 함께 실패해야 한다.
const unverifiedPassWording = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | 로컬 검증 재실행 | PASS 미확인 · 재실행 필요 |",
);
// (h) 오탐 금지: "미확인 없음"처럼 미확인이 없다고 쓴 서술은 통과해야 한다.
const negatedUnverifiedWording = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | 로컬 검증 재실행 | PASS · 미확인 없음 |",
);
const cases4 = [
  { name: "회귀(f): 🔴 **없음** + 0개 안내 줄 + 🟡 CI 실패", md: boldNoneWithGuidanceAndCiFailure, valid: false, errorIncludes: "🔴" },
  { name: "회귀(g): PASS 미확인 · 재실행 필요", md: unverifiedPassWording, valid: false, errorIncludes: "🔴" },
  { name: "정상(h): PASS · 미확인 없음은 통과", md: negatedUnverifiedWording, valid: true },
];
for (const c of cases4) {
  const result = validateChatSummary(c.md);
  assert.equal(result.valid, c.valid, `${c.name}: ${JSON.stringify(result.errors)}`);
  if (!c.valid) {
    assert.ok(result.errors.some((e) => e.includes(c.errorIncludes)), `${c.name}: error must point at 🔴 (${JSON.stringify(result.errors)})`);
  }
}

// (i) 양성(RPL-119 후속): 과거 판정을 인용해 "쉬운 말(원어)" 형식으로 쓴 줄은 막힘이 아니므로 🔴 "없음"과 함께 통과해야 한다.
// 소통 규격 §1.1: 원어 상태값은 괄호 안에만 둔다. 괄호 안 인용을 막힘으로 세면 사실을 지워야만 통과하게 된다.
const quotedPastFailureInLater = cleanNone.replace("- 없음", "- Owner 가독성 판정은 기준 미달(FAIL)이었고 이번에 고쳤습니다.");
const quotedPastFailureInTable = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | 가독성 재검수 | 기준 미달 (FAIL) 후 수정 · PASS |",
);
// (j) 음성(범위 고정): 괄호 안 인용만 제외한다. 괄호 앞에 쉬운 말이 없는 원어 단독 칸, 괄호 밖 BLOCKED·FAIL은 계속 막혀야 한다.
const bareParenBlockedCell = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | 배포 | (BLOCKED) |",
);
const outsideBlockedCell = cleanNone.replace(
  "| 2 | 로컬 검증 재실행 | PASS · Main 직접 확인 |",
  "| 2 | 배포 | BLOCKED |",
);
const failOutsideParenInLater = cleanNone.replace("- 없음", "- 테스트 FAIL");
const cases5 = [
  { name: "정상(i): ⚪ 과거 판정 인용 기준 미달(FAIL) + 🔴 없음은 통과", md: quotedPastFailureInLater, valid: true },
  { name: "정상(i-2): 🟡 상태 칸 쉬운 말 (FAIL) + 🔴 없음은 통과", md: quotedPastFailureInTable, valid: true },
  { name: "회귀(j-1): 괄호 앞 쉬운 말 없는 (BLOCKED) 단독 칸은 막힘", md: bareParenBlockedCell, valid: false, errorIncludes: "🔴" },
  { name: "회귀(j-2): 괄호 밖 BLOCKED 칸은 막힘", md: outsideBlockedCell, valid: false, errorIncludes: "🔴" },
  { name: "회귀(j-3): 괄호 밖 테스트 FAIL은 막힘", md: failOutsideParenInLater, valid: false, errorIncludes: "🔴" },
];
for (const c of cases5) {
  const result = validateChatSummary(c.md);
  assert.equal(result.valid, c.valid, `${c.name}: ${JSON.stringify(result.errors)}`);
  if (!c.valid) {
    assert.ok(result.errors.some((e) => e.includes(c.errorIncludes)), `${c.name}: error must point at 🔴 (${JSON.stringify(result.errors)})`);
  }
}

// (k) 오탐 금지(RPL-119): 실제 요약에서 동작 설명·과거 판정에 쓴 "실패"는 불합격이 아니라 참고 지적으로만 남긴다.
const failureWordLines = [
  "- 앞으로만 당기는 병합(`--ff-only`)만 하며, 실패하면 바꾸지 않고 끝납니다.",
  "- 스킬을 연결할 자리에 사용자 파일이 있으면 보존하고, 실패로 보고하며 종료 코드 1로 끝납니다.",
  "> Owner가 가독성 실패로 판정한 채팅 보고를 고치도록, 검사기가 문제 줄을 짚어 줍니다.",
];
for (const line of failureWordLines) {
  const md = cleanNone.replace("- 없음", line);
  const result = validateChatSummary(md);
  assert.equal(result.valid, true, `정상(k): ${line}: ${JSON.stringify(result.errors)}`);
  assert.deepEqual(result.advisories.map((a) => [a.line, a.kind]), [[md.split("\n").indexOf(line) + 1, "FAILURE_WORD"]], `참고 지적 1건: ${line}`);
}
// (l) 범위 고정: 표의 칸, "실패"와 함께 있는 다른 막힘 표지, 🔴 절 안의 "실패"는 계속 불합격이다.
const stillBlocked = [
  cleanNone.replace("PASS · Main 직접 확인", "CI 실패"),
  ...["CI 실패로 BLOCKED", "테스트 실패, FAIL 2건", "실패로 배포가 막힘", "실패해서 배포 차단", "실패 후 작업 중단", "실패 원인 미확인", "CI 실패, 재실행 필요"].map((text) => cleanNone.replace("- 없음", `- ${text}`)),
  cleanNone.replace("지금 정하실 것은 0개입니다.\n", "- CI 실패로 배포를 못 합니다.\n"),
];
for (const md of stillBlocked) {
  assert.notEqual(md, cleanNone, "시험 자료 치환이 실제로 일어나야 한다");
  assert.equal(validateChatSummary(md).valid, false, `회귀(l): 막힘이 통과하면 안 된다:\n${md}`);
}
// CLI: 참고 지적은 출력하되 종료 코드는 0이다.
const wordDir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "f1-word-"));
const wordFile = path.join(wordDir, "word.md");
fs.writeFileSync(wordFile, cleanNone.replace("- 없음", failureWordLines.join("\n")));
const wordCli = spawnSync(process.execPath, [path.join(scriptsDir, "f1-report-advisory.mjs"), "--chat-summary", wordFile], { encoding: "utf8" });
fs.rmSync(wordDir, { recursive: true, force: true });
assert.equal(wordCli.status, 0, `참고 지적만으로 종료 코드가 바뀌면 안 된다: ${wordCli.stdout}${wordCli.stderr}`);
assert.equal((wordCli.stdout.match(/^advisory_blocker_wording: line \d+: FAILURE_WORD/gmu) ?? []).length, 3, wordCli.stdout);

console.log(`f1-chat-summary-blockers: PASS (${cases.length + cases2.length} fixture + mixed-option CLI + example + 회귀(f)(g)(h) + 괄호 인용(i)(j) + 실패 문장(k)(l))`);
