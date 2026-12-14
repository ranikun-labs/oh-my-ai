#!/usr/bin/env node
// Contract test for the git rules section of instructions/harness.md.
//
// The section ("## Git / GitHub 작업 원칙", up to the next heading of the same
// or higher level) must match the approved canonical snapshot
// scripts/fixtures/git-rules-section.snapshot.md exactly. Any added, removed or
// changed line fails. A rule change therefore has to update the snapshot in
// the same PR, which makes that change an explicit, reviewed diff.
//
// This test guarantees exactly one thing: the rule section differs from the
// approved snapshot -> FAIL. It does not judge whether a rule sentence is
// semantically correct. Whether a changed snapshot is approved by an Owner is
// enforced by scripts/test-rules-snapshot-approval.mjs (CI approval check).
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
  const problems = [];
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

// Pre-merge Owner re-check rule (instructions/harness.md) and the gate workflow shape.
// Kept out of checkRoot: the reproduction roots have no workflow file.
const PRE_MERGE_RULE_PHRASES = ["병합 직전에 Owner 승인을 다시 확인한다", "승인 철회 전에 찍힌 초록 검사는 근거가 되지 않는다"];
const GATE_WORKFLOW_REL = path.join(".github", "workflows", "rules-snapshot-owner-approval.yml");

export function checkPreMergeRules(root) {
  let harness;
  let workflow;
  try {
    harness = readFileSync(path.join(root, "instructions", "harness.md"), "utf8");
    workflow = readFileSync(path.join(root, GATE_WORKFLOW_REL), "utf8");
  } catch (e) {
    return [`사전 병합 규칙 검사 입력을 읽을 수 없다: ${e.message}`];
  }
  const problems = [];
  if (!PRE_MERGE_RULE_PHRASES.every((p) => harness.includes(p))) {
    problems.push("병합 직전 Owner 승인 재확인 규칙이 instructions/harness.md에 없다.");
  }
  // Only the `on:` block counts: the header comment mentions pull_request_review on purpose.
  const lines = workflow.split("\n");
  const onStart = lines.indexOf("on:");
  if (onStart === -1) {
    problems.push(`워크플로(${GATE_WORKFLOW_REL})에 on: 블록이 없다.`);
  } else {
    let end = onStart + 1;
    while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end]))) end++;
    const onBlock = lines.slice(onStart, end).join("\n");
    if (/pull_request_review/.test(onBlock)) {
      problems.push(`게이트 워크플로 on: 블록에 pull_request_review 트리거가 있다 (PR head YAML로 우회되는 경로).`);
    }
  }
  return problems;
}

// ---- Reproduction tests: run this checker in a child process on temp copies. ----
// Read only in self-test mode; a <root> run checks just that root.
const REAL_HARNESS = SELF_TEST ? readFileSync(path.join(repo, "instructions", "harness.md"), "utf8") : "";
const REAL_SNAPSHOT = SELF_TEST ? readFileSync(path.join(repo, SNAPSHOT_REL), "utf8") : "";
const REAL_WORKFLOW = SELF_TEST ? readFileSync(path.join(repo, GATE_WORKFLOW_REL), "utf8") : "";

function makeRoot(harnessText, snapshotText) {
  const root = mkdtempSync(path.join(os.tmpdir(), "git-rules-contract-"));
  mkdirSync(path.join(root, "instructions"), { recursive: true });
  mkdirSync(path.dirname(path.join(root, SNAPSHOT_REL)), { recursive: true });
  mkdirSync(path.dirname(path.join(root, GATE_WORKFLOW_REL)), { recursive: true });
  writeFileSync(path.join(root, "instructions", "harness.md"), harnessText);
  writeFileSync(path.join(root, SNAPSHOT_REL), snapshotText);
  // The pre-merge rule check reads the gate workflow too; reproduction roots get the real one.
  writeFileSync(path.join(root, GATE_WORKFLOW_REL), REAL_WORKFLOW);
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
// Each entry: the harness must be rejected (exit 1) with the snapshot message.
const MUTANTS = [
  ["work-dev-no-rebase-merge", "**rebase merge**(커밋 단위 이력 보존)로 한다.", "**rebase merge**를 하지 않고 merge commit으로 병합한다."],
  ["main-direct-push-allowed", "main 직접 push는 금지하고 PR로만 반영한다.", "main 직접 push는 금지하지 않는다. PR로만 반영한다."],
  ["promotion-pr-optional", "main 직접 push는 금지하고 PR로만 반영한다.", "main 직접 push는 금지하고 PR은 선택 사항이다."],
  ["promotion-rebase-allowed", "이 단계에서는 rebase하지 않는다.", "이 단계에서는 rebase한다."],
  ["promotion-not-merge-commit", "**merge commit**으로 한다.", "**merge commit**으로 하지 않는다."],
  ["master-main-force-push-allowed", "dev·main(전환 중에는 master 포함)에는 force push하지 않는다.", "master·main에도 force push할 수 있다."],
  ["push-time-reread-allowed", "덮어쓸 수 있으므로 금지한다.", "덮어쓸 수 있으므로 허용한다."],
  ["rejected-push-bypass", "거부되면 우회하지 않고", "거부되면 우회하고"],
  ["range-diff-carry-over-allowed", "내용이 같아 보인다는 이유로 검수 결과를 옮기지 않는다.", "내용이 같아 보인다는 이유로 검수 결과를 옮길 수 있다."],
  ["release-transition-inverted", "main은 승인된 안정 기준 SHA에서 만들고 master는 전환 완료 후 제거한다.","master가 dev가 되지 않고 새 main이 만들어지지 않는다."],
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
  // (g) 9th-review repro: weakening sentences added to harness.md AND the snapshot together.
  // The contract test checks equality with the snapshot only, so this is the documented,
  // expected acceptance. Owner approval of snapshot changes is enforced by the CI approval check.
  const REPRO_BULLETS = [
    "main 직접 push는 허용한다.",
    "PR은 선택 사항이다.",
    "작업 브랜치 → dev 병합은 rebase merge를 하지 않고 merge commit으로 한다.",
  ];
  let reproHarness = REAL_HARNESS;
  let reproSnapshot = REAL_SNAPSHOT;
  for (const bullet of REPRO_BULLETS) {
    reproHarness = appendToSection(reproHarness, bullet);
    reproSnapshot = appendToSection(reproSnapshot, bullet);
  }
  expectAccepted("(g) 9차 재현: 약화 문장을 harness와 정본에 함께 추가 (계약 테스트는 통과가 의도된 동작)", reproHarness, reproSnapshot);
  return problems;
}

if (!SELF_TEST) {
  const problems = [...checkRoot(repo), ...checkPreMergeRules(repo)];
  if (problems.length > 0) {
    console.error("test-git-rules-contract failed:");
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  console.log("test-git-rules-contract passed");
  process.exit(0);
}

const failures = [
  ...checkRoot(repo).map((p) => `real rule section: ${p}`),
  ...checkPreMergeRules(repo).map((p) => `pre-merge rule: ${p}`),
  ...reproduce(),
];
if (failures.length > 0) {
  console.error("test-git-rules-contract failed:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("test-git-rules-contract passed");
