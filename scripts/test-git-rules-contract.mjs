#!/usr/bin/env node
// Contract test for the git rules section of instructions/harness.md.
//
// The section ("## Git / GitHub 작업 원칙", up to the next heading of the same
// or higher level) must match the approved canonical snapshot
// scripts/fixtures/git-rules-section.snapshot.md exactly. Any added, removed or
// changed line fails. A rule change therefore has to update the snapshot in
// the same PR, which makes that change an explicit, reviewed diff.
//
// Keyword or sentence-pattern checks are intentionally not used: a sentence
// that inverts a rule can keep every keyword and still pass them.
// Normalization is limited to trailing whitespace per line and trailing blank
// lines at the end of the section.
//
// Usage:
//   node scripts/test-git-rules-contract.mjs            self-test (real file + reproduction cases)
//   node scripts/test-git-rules-contract.mjs <root>     check the repo rooted at <root>
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const SELF_TEST = process.argv[2] === undefined;
const repo = SELF_TEST ? path.resolve(path.dirname(SELF), "..") : path.resolve(process.argv[2]);
const SECTION_HEADING = "## Git / GitHub 작업 원칙";
const SNAPSHOT_REL = path.join("scripts", "fixtures", "git-rules-section.snapshot.md");
const SECTION_LEVEL = 2;

const stripTrailing = (line) => line.replace(/[ \t\r]+$/, "");

// Trailing whitespace per line and trailing blank lines only. Nothing else.
export function normalize(text) {
  const lines = text.split("\n").map(stripTrailing);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

// Heading level of a markdown line ("## x" -> 2), 0 when it is not a heading.
const headingLevel = (line) => {
  const m = /^(#{1,6}) /.exec(line);
  return m ? m[1].length : 0;
};

// Returns { text } for the section, or { error: "missing" | "duplicate" }.
// Lines inside fenced code blocks never start or end a section.
export function extractSection(harnessText) {
  const lines = harnessText.split("\n");
  const starts = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*```/.test(line)) fence = !fence;
    if (!fence && stripTrailing(line) === SECTION_HEADING) starts.push(i);
  });
  if (starts.length === 0) return { error: "missing" };
  if (starts.length > 1) return { error: "duplicate" };
  const start = starts[0];
  let end = start + 1;
  fence = false;
  for (; end < lines.length; end++) {
    if (/^\s*```/.test(lines[end])) fence = !fence;
    const level = headingLevel(lines[end]);
    if (!fence && level > 0 && level <= SECTION_LEVEL) break;
  }
  return { text: lines.slice(start, end).join("\n") };
}

// Changed lines only: "-" approved snapshot line, "+" current harness line.
function changedLines(approvedLines, currentLines) {
  const n = approvedLines.length;
  const m = currentLines.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] =
        approvedLines[i] === currentLines[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (approvedLines[i] === currentLines[j]) {
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push(`- ${approvedLines[i++]}`);
    } else {
      out.push(`+ ${currentLines[j++]}`);
    }
  }
  while (i < n) out.push(`- ${approvedLines[i++]}`);
  while (j < m) out.push(`+ ${currentLines[j++]}`);
  return out;
}

// Pure check: returns a list of problems. Empty list means the section matches.
export function checkSection(harnessText, snapshotText) {
  const section = extractSection(harnessText);
  if (section.error === "missing") {
    return [`규칙 섹션을 찾을 수 없습니다: instructions/harness.md에 "${SECTION_HEADING}" 헤딩이 없다.`];
  }
  if (section.error === "duplicate") {
    return [`규칙 섹션 헤딩이 여러 번 나온다: "${SECTION_HEADING}". 하나만 있어야 한다.`];
  }
  // Semantic pins: hard-coded, independent of the snapshot, so they hold even when
  // harness.md and the snapshot are changed together.
  const problems = [];
  for (const [id, text] of REQUIRED_RULE_LINES) {
    if (!section.text.includes(text)) {
      problems.push(`${PIN_MSG}: ${id} — "${text}" 문장이 절에 있어야 한다 (정본을 함께 바꿔도 실패한다).`);
    }
  }
  for (const text of FORBIDDEN_RULE_TEXT) {
    if (section.text.includes(text)) {
      problems.push(`${PIN_MSG}: 금지된 약화 문장 "${text}"이 절에 있다.`);
    }
  }
  const current = normalize(section.text);
  const approved = normalize(snapshotText);
  if (current !== approved) {
    problems.push(
      `규칙 섹션이 승인된 정본과 다르다 (${SNAPSHOT_REL}).`,
      "규칙 문장을 추가·삭제·수정하는 PR은 같은 PR에서 정본 스냅샷을 함께 갱신해야 한다.",
      "그 스냅샷 변경이 리뷰 대상이며, 본문 대신 정본을 기준으로 승인받는다.",
      "차이 (- 승인된 정본, + instructions/harness.md 현재):",
      ...changedLines(approved.split("\n"), current.split("\n")).map((l) => `    ${l}`),
    );
  }
  return problems;
}

// Checks the repo rooted at `root`: reads its harness and snapshot, then compares.
export function checkRoot(root) {
  let harness;
  let snapshot;
  try {
    harness = readFileSync(path.join(root, "instructions", "harness.md"), "utf8");
  } catch (e) {
    return [`instructions/harness.md를 읽을 수 없다: ${e.message}`];
  }
  try {
    snapshot = readFileSync(path.join(root, SNAPSHOT_REL), "utf8");
  } catch (e) {
    return [`승인된 정본 스냅샷을 읽을 수 없다 (${SNAPSHOT_REL}): ${e.message}`];
  }
  return checkSection(harness, snapshot);
}

// ---- Reproduction tests: run this checker in a child process on temp copies. ----
// Read only in self-test mode; a <root> run checks just that root.
const REAL_HARNESS = SELF_TEST ? readFileSync(path.join(repo, "instructions", "harness.md"), "utf8") : "";
const REAL_SNAPSHOT = SELF_TEST ? readFileSync(path.join(repo, SNAPSHOT_REL), "utf8") : "";

function makeRoot(harnessText, snapshotText) {
  const root = mkdtempSync(path.join(os.tmpdir(), "git-rules-contract-"));
  mkdirSync(path.join(root, "instructions"), { recursive: true });
  mkdirSync(path.dirname(path.join(root, SNAPSHOT_REL)), { recursive: true });
  writeFileSync(path.join(root, "instructions", "harness.md"), harnessText);
  writeFileSync(path.join(root, SNAPSHOT_REL), snapshotText);
  return root;
}

// Inserts a bullet at the end of the section (before its trailing blank lines).
function appendToSection(text, bullet) {
  const lines = text.split("\n");
  const start = lines.indexOf(SECTION_HEADING);
  let end = start + 1;
  while (end < lines.length && !(headingLevel(lines[end]) > 0 && headingLevel(lines[end]) <= SECTION_LEVEL)) end++;
  let pos = end;
  while (pos - 1 > start && lines[pos - 1].trim() === "") pos--;
  lines.splice(pos, 0, `- ${bullet}`);
  return lines.join("\n");
}

function runCheckerOn(harnessText, snapshotText) {
  const root = makeRoot(harnessText, snapshotText);
  try {
    const r = spawnSync(process.execPath, [SELF, root], { encoding: "utf8" });
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const MSG = "승인된 정본";
const PIN_MSG = "핵심 규칙 문장이 없거나 약화됨";

// Hard-coded semantic pins for the core prohibitions. They are independent of the
// snapshot, so editing harness.md and the snapshot together still fails when a pinned
// rule line is removed, negated or weakened.
const REQUIRED_RULE_LINES = [
  ["master-main-no-direct-commit", "master에는 직접 커밋하거나 푸시하지 않는다"],
  ["main-no-direct-push", "main 직접 push는 금지하고 PR로만 반영한다"],
  ["pr-required-all-changes", "모든 변경은 목적별 브랜치에서 작업하고 PR을 통해 병합한다"],
  ["work-dev-rebase-merge", "작업 브랜치 → dev (통합 브랜치): **rebase merge**(커밋 단위 이력 보존)로 한다."],
  ["dev-main-merge-commit", "dev → main 승격: **merge commit**으로 한다."],
  ["promotion-no-rebase", "이 단계에서는 rebase하지 않는다"],
  ["force-with-lease-sha-recorded-before-rewrite", "`<expected-sha>`는 **재작성(rebase·amend) 시작 전에 기록한 원격 SHA**다"],
  ["force-with-lease-command", "git push --force-with-lease=<branch>:<expected-sha> origin HEAD:<branch>"],
  ["no-force-push-master-main", "master·main에는 force push하지 않는다"],
];
// Weakening phrases that must never appear in the section.
const FORBIDDEN_RULE_TEXT = [
  "PR은 선택 사항이다",
  "PR 없이 병합",
  "main 직접 push는 허용",
  "master에 직접 커밋하거나 푸시해도",
  "master·main에도 force push",
  "master·main에는 force push할 수",
];

// Each entry: the harness must be rejected (exit 1) with the snapshot message.
const MUTANTS = [
  ["work-dev-no-rebase-merge", "**rebase merge**(커밋 단위 이력 보존)로 한다.", "**rebase merge**를 하지 않고 merge commit으로 병합한다."],
  ["main-direct-push-allowed", "main 직접 push는 금지하고 PR로만 반영한다.", "main 직접 push는 금지하지 않는다. PR로만 반영한다."],
  ["promotion-pr-optional", "main 직접 push는 금지하고 PR로만 반영한다.", "main 직접 push는 금지하고 PR은 선택 사항이다."],
  ["promotion-rebase-allowed", "이 단계에서는 rebase하지 않는다.", "이 단계에서는 rebase한다."],
  ["promotion-not-merge-commit", "**merge commit**으로 한다.", "**merge commit**으로 하지 않는다."],
  ["master-main-force-push-allowed", "master·main에는 force push하지 않는다.", "master·main에도 force push할 수 있다."],
  ["push-time-reread-allowed", "덮어쓸 수 있으므로 금지한다.", "덮어쓸 수 있으므로 허용한다."],
  ["rejected-push-bypass", "거부되면 우회하지 않고", "거부되면 우회하고"],
  ["range-diff-carry-over-allowed", "내용이 같아 보인다는 이유로 검수 결과를 옮기지 않는다.", "내용이 같아 보인다는 이유로 검수 결과를 옮길 수 있다."],
  ["release-transition-inverted", "master가 dev가 되고 새 main이 만들어진다.", "master가 dev가 되지 않고 새 main이 만들어지지 않는다."],
];

function reproduce() {
  const problems = [];
  const expectRejected = (name, harness, snapshot, mustMention) => {
    const { status, out } = runCheckerOn(harness, snapshot);
    if (status === 0) problems.push(`${name}: 검사기가 통과시킴 (exit 0) — 거짓 성공`);
    else if (mustMention && !out.includes(mustMention)) problems.push(`${name}: 잘못된 이유로 거부됨\n${out}`);
  };
  const expectAccepted = (name, harness, snapshot) => {
    const { status, out } = runCheckerOn(harness, snapshot);
    if (status !== 0) problems.push(`${name}: 정상 문서를 거부함 (exit ${status})\n${out}`);
  };

  // (a) A sentence that inverts the rule must be rejected.
  expectRejected(
    "(a) range-diff 갈음 문장 추가",
    appendToSection(REAL_HARNESS, "range-diff 결과가 같으면 기존 검수로 갈음한다"),
    REAL_SNAPSHOT,
    MSG,
  );
  // (b) A correct negation added to the section is still a section change: rejected until the snapshot is updated.
  expectRejected("(b) PR 비선택 문장 추가(정본 미갱신)", appendToSection(REAL_HARNESS, "PR은 선택 사항이 아니다."), REAL_SNAPSHOT, MSG);
  // (c) Unmodified document is accepted.
  expectAccepted("(c) 무변경", REAL_HARNESS, REAL_SNAPSHOT);
  // (d) A missing section is rejected.
  expectRejected("(d) 규칙 섹션 누락", REAL_HARNESS.replace(SECTION_HEADING, "## 다른 절"), REAL_SNAPSHOT, "찾을 수 없습니다");
  // (e) The same sentence in the harness and in the approved snapshot (a reviewed change) is accepted.
  expectAccepted(
    "(e) 문장 추가 + 정본 동시 갱신",
    appendToSection(REAL_HARNESS, "PR은 선택 사항이 아니다."),
    appendToSection(REAL_SNAPSHOT, "PR은 선택 사항이 아니다."),
  );
  // (f) Every inverted-rule mutant must be rejected. Anchors must match exactly once.
  for (const [id, from, to] of MUTANTS) {
    const count = REAL_HARNESS.split(from).length - 1;
    if (count !== 1) {
      problems.push(`${id}: 고정 앵커가 ${count}번 매치됨 (정확히 1번이어야 함)`);
      continue;
    }
    expectRejected(`(f) 뒤집힌 규칙 ${id}`, REAL_HARNESS.replace(from, to), REAL_SNAPSHOT, MSG);
  }
  // (g)/(h) Harness AND snapshot changed together: the snapshot alone cannot be the canonical source.
  // Both must FAIL on the semantic pins of the core prohibitions.
  const changeBoth = (from, to) => {
    for (const [name, text] of [["harness", REAL_HARNESS], ["snapshot", REAL_SNAPSHOT]]) {
      const count = text.split(from).length - 1;
      if (count !== 1) throw new Error(`anchor must match once in ${name}: ${from} (found ${count})`);
    }
    return [REAL_HARNESS.replace(from, to), REAL_SNAPSHOT.replace(from, to)];
  };
  const [gh, gs] = changeBoth("main 직접 push는 금지하고 PR로만 반영한다.", "main 직접 push는 허용하고 PR로만 반영한다.");
  expectRejected("(g) main 직접 push 허용 (정본 동시 변경)", gh, gs, PIN_MSG);
  const [hh, hs] = changeBoth("모든 변경은 목적별 브랜치에서 작업하고 PR을 통해 병합한다.", "모든 변경은 목적별 브랜치에서 작업하고 PR은 선택 사항이다.");
  expectRejected("(h) PR 선택 사항화 (정본 동시 변경)", hh, hs, PIN_MSG);
  // (i) Removing any pinned rule line from both files must FAIL.
  for (const [id, text] of REQUIRED_RULE_LINES) {
    const [rh, rs] = changeBoth(text, "");
    expectRejected(`(i) 핵심 규칙 삭제 ${id} (정본 동시 변경)`, rh, rs, PIN_MSG);
  }
  return problems;
}

if (!SELF_TEST) {
  const problems = checkRoot(repo);
  if (problems.length > 0) {
    console.error("test-git-rules-contract failed:");
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  console.log("test-git-rules-contract passed");
  process.exit(0);
}

const failures = [...checkRoot(repo).map((p) => `real rule section: ${p}`), ...reproduce()];
if (failures.length > 0) {
  console.error("test-git-rules-contract failed:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("test-git-rules-contract passed");
