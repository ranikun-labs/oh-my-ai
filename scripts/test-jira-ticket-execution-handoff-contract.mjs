#!/usr/bin/env node
// RPL-225: Jira 티켓 생성 → dev-main-flow 연결 계약의 문구 일치 테스트.
// 문구 계약 테스트이며 Runtime 실행 증명이 아니다. 실제 연결이 동작하는지는 증명하지 않는다(실행 경로는 test-jira-ticket-handoff-path.mjs).
// 확인하는 것: 다섯 곳(communication-spec 6.2.1, communication-spec 1.3, execution-policy 계약, jira-ticket F.1, dev-main-flow 진입)이
// 같은 네 조건(parent=Primary Jira, Owner 원문 포함, Repo 동일, Writer 동일)을 각각 쓰고, Owner 원문 근거 인용 규칙을 쓰는지,
// 옛 문장("delegate면 후속 티켓은 묻지 않고 생성")이 없는지.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
// Returns the text from the first marker up to (not including) the end marker. Missing markers fail the test.
function section(doc, startMarker, endMarker) {
  const start = doc.indexOf(startMarker);
  assert.ok(start >= 0, `start marker missing: ${startMarker}`);
  const end = endMarker ? doc.indexOf(endMarker, start + startMarker.length) : doc.length;
  assert.ok(end > start, `end marker missing: ${endMarker}`);
  return doc.slice(start, end);
}

const harness = read("instructions/harness.md");
const policy = read("instructions/execution-policy.md");
const spec = read("docs/harness/communication-spec.md");
const ticketSkill = read("skills/jira-ticket/SKILL.md");
const devFlow = read("skills/dev-main-flow/SKILL.md");
const OLD = "후속 티켓은 묻지 않고 생성";
const generated = ["CLAUDE.md", "AGENTS.md", "claude/CLAUDE.md"].map(read);

// The five places and the slice of each that states the connection conditions.
const places = {
  "communication-spec 6.2.1": section(spec, "좁은 예외(RPL-225)", "\n- **범위 확장 금지.**"),
  "communication-spec 1.3": section(spec, "생성 권한이 있으면:", "\n- **생성 권한이 없거나"),
  "execution-policy 계약": section(policy, "## Jira 티켓 생성 계약 (RPL-225)", "## 진행 방식 (Run mode)"),
  "jira-ticket F.1": section(ticketSkill, "## F.1 Execution handoff", "## G. Ambiguous"),
  "dev-main-flow 진입": section(devFlow, "A ticket created through `jira-ticket`", "Otherwise ask once."),
};

// Four connection conditions, each as a pattern that must match inside every place.
const CONDITIONS = {
  "parent=Primary Jira": /parent[^\n]{0,40}Primary Jira/,
  "Owner 원문 포함": /Owner(?: 원문|'s original approval)[^\n]{0,120}(포함|includes)/,
  "Repo 동일": /Repo[^\n]{0,12}(같다|동일|equals|matches)/,
  "Writer 동일": /Writer[^\n]{0,60}(같다|same as|equals)/,
};

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}\n  ${error.message.split("\n")[0]}`);
  }
}

check("old delegate sentence is gone from source and generated instructions", () => {
  for (const doc of [harness, policy, spec, ticketSkill, devFlow, ...generated]) {
    assert.ok(!doc.includes(OLD), "old sentence still present");
  }
});

// RPL-225 (2026-12-20): a child ticket's independent run is not a new approval when the Owner's original text already covers that kind of child work.
// The stale wording below ("always a new Writer assignment needing new Owner approval") must not come back.
// Stale wording: "always new Owner approval" (first pass) and "switch Primary" (second pass, conflicts with Foundation §3:
// one Writer session modifies one Primary Jira issue). Neither may come back in any source.
const STALE_CHILD_RULE = [
  "새 Writer 배정이며 새 Owner 승인 대상이다",
  "새 Writer 배정으로 새 Owner 승인 대상",
  "a new Writer assignment and needs new Owner approval",
  "항상 새 Owner 승인",
  "Primary를 전환",
  "switch Primary",
  "한 번에 Primary 하나만",
  "동시에 하려면 다른 Writer",
];
check("stale child-ticket wording (always new approval, switch Primary, parallel-writer question) is gone from all sources", () => {
  for (const doc of [harness, policy, spec, ticketSkill, devFlow, ...generated]) {
    for (const stale of STALE_CHILD_RULE) {
      assert.ok(!doc.includes(stale), `stale wording still present: ${stale}`);
    }
  }
});

// The new rule's core phrases must appear in each of the five places:
// new Writer assignment, existing Owner text covers the child work, not-covered-or-unquotable asks new approval, one child = one PR.
const CHILD_RULE_CORE = [
  "새 Writer 배정",
  "기존 Owner 승인 원문이 그 하위 작업을 포함하면",
  "포함하지 않거나 인용할 수 없으면 새 Owner 승인",
  "하위 작업 1개는 PR 1개다",
];
for (const [place, text] of Object.entries(places)) {
  check(`${place}: child-ticket rule (new Writer assignment, existing approval covers it, unquotable or uncovered asks approval, one PR per child) is stated`, () => {
    for (const phrase of CHILD_RULE_CORE) {
      assert.ok(text.includes(phrase), `${place} is missing: ${phrase}`);
    }
  });
}

check("harness.md ticket rule: reuse without asking, new ticket needs preview_id approval", () => {
  const line = harness.split("\n").find((l) => l.includes("티켓 먼저 제안"));
  assert.ok(line, "ticket line missing");
  assert.match(line, /기존 티켓 재사용은 묻지 않고/);
  assert.match(line, /preview_id/);
});

for (const [place, text] of Object.entries(places)) {
  check(`${place}: all four connection conditions are stated`, () => {
    for (const [name, pattern] of Object.entries(CONDITIONS)) {
      assert.match(text, pattern, `${place} is missing condition: ${name}`);
    }
  });
}

// RPL-225 R4: the work item stays the delegated parent Primary (Foundation ai-session-governance §3, §4.1), in all five places.
const COMMON = {
  "작업 대상 = parent Primary 유지": /작업 대상은 위임된 parent Primary 그대로/,
  "Foundation §3 출처 인용": /ai-session-governance\.md §3/,
  "Owner 원문 인용 + 출처": /Owner 원문 인용[^\n]{0,120}\(Jira 코멘트 ID 또는 대화 위치\)/,
  "인용 불가 시 확인 못 함 + 1회 질문": /확인 못 함[^\n]{0,40}1회 묻는다/,
  "예외 대상 = Preview 승인 + read-back 확인 티켓": /Preview 승인으로 생성·read-back 확인된 티켓/,
};
for (const [place, text] of Object.entries(places)) {
  check(`${place}: common scope, source, citation, and restriction rules are stated`, () => {
    for (const [name, pattern] of Object.entries(COMMON)) {
      assert.match(text, pattern, `${place} is missing: ${name}`);
    }
  });
}
check("jira-ticket F.1 explains the CLI stop hint is before the four-condition decision", () => {
  assert.match(places["jira-ticket F.1"], /CLI의 stop 안내는 F\.1 판정 전 단계/);
});

check("Owner 원문 citation rule is in jira-ticket F.1 and execution-policy 4(b)", () => {
  for (const [place, text] of [["jira-ticket F.1", places["jira-ticket F.1"]], ["execution-policy 계약", places["execution-policy 계약"]]]) {
    assert.match(text, /Owner 원문 인용[^\n]{0,80}/, `${place}: Owner 원문 quote rule missing`);
    assert.match(text, /(Jira 코멘트 ID|대화 위치)/, `${place}: citation source missing`);
    assert.match(text, /확인 못 함/, `${place}: unverifiable fallback missing`);
  }
});

check("execution-policy 계약 and communication-spec 6.2.1 cross-reference each other", () => {
  assert.match(places["execution-policy 계약"], /6\.2\.1/);
  assert.match(places["communication-spec 6.2.1"], /skills\/jira-ticket` F\.1/);
});

check("jira-ticket F.1 drops the unverifiable scope tests and keeps the approval boundary", () => {
  assert.ok(!ticketSkill.includes("the scope names this RPL key"), "unverifiable scope test still present");
  assert.ok(!ticketSkill.includes("explicitly covers the new ticket"), "unverifiable coverage test still present");
  assert.ok(ticketSkill.includes("Creation approval is not implementation"), "approval boundary sentence missing");
});

// RPL-213 (Owner 2026-12-20): V0.1 duplicate guard is same-host scope only; not an atomic guard.
// The Ledger limit entry spans sub-bullets; take the block up to the next top-level bullet.
const ledgerLine = section(ticketSkill, "- **Ledger limit", "\n- **Metadata verification limit");
check("jira-ticket Ledger limit states the same-host scope (RPL-213)", () => {
  assert.ok(ledgerLine.length > 0, "Ledger limit block missing");
  assert.match(ledgerLine, /같은 호스트|same host/);
});

check("jira-ticket Ledger limit states the cross-host residual duplicate risk (RPL-213)", () => {
  assert.match(ledgerLine, /두 호스트|two hosts|multiple hosts|across hosts/);
  assert.match(ledgerLine, /중복|duplicate/);
});

check("jira-ticket Ledger limit disclaims atomic duplicate prevention (RPL-213)", () => {
  assert.match(ledgerLine, /원자적 중복 방지(가|로)? (아니다|아닙니다)|not (an )?atomic/);
});

check("jira-ticket does not claim atomic or guaranteed duplicate prevention anywhere", () => {
  assert.ok(!/원자적 중복 방지(를|을|가)? (제공|보장|한다|된다|합니다)/.test(ticketSkill), "atomic duplicate-prevention claim present");
  assert.ok(!/중복[^\n]{0,20}(막는다|막습니다|방지한다|방지합니다|보장한다|보장합니다)/.test(ticketSkill), "duplicate prevention claim present");
  assert.ok(!/\b(guarantees?|ensures?)\b[^\n]{0,40}\bduplicates?\b/i.test(ticketSkill), "duplicate guarantee claim present");
});

check("PR/Jira write row mentions Preview approval for new Jira creation", () => {
  const row = policy.split("\n").find((l) => l.startsWith("| PR 생성·병합·Jira 쓰기 "));
  assert.ok(row, "row missing");
  assert.match(row, /Jira 신규 생성은 Preview 승인/);
});

// RPL-680: whole-project search, parent/link decision in the Preview, and read-back of parent and links.
const ticketPreview = read("skills/jira-ticket/templates/mcp-create-preview.md");
check("new ticket rules (whole-project search, parent/link decision, read-back) are stated", () => {
  assert.ok(ticketSkill.includes("whole RPL project (JQL)"), "jira-ticket B must state whole-project search");
  assert.ok(ticketSkill.includes("The Preview also states a parent decision"), "jira-ticket C must state the parent decision");
  assert.ok(ticketSkill.includes("confirm that its parent and links equal the"), "jira-ticket F must read back parent and links");
  assert.ok(ticketPreview.includes("- Parent (key, or `none` + one-line reason):"), "Preview template must have a Parent line");
  assert.ok(ticketPreview.includes("- Related issues to link (key + link type, or `none`):"), "Preview template must have a Related issues line");
  assert.ok(policy.includes("검색은 RPL 프로젝트 전체(JQL)"), "execution-policy item 1 must state whole-project search");
  assert.ok(policy.includes("Foundation Portfolio Governance v1.4 §3.8"), "execution-policy item 3 must point to Foundation §3.8");
  assert.ok(harness.includes("프로젝트 전체 중복 검색"), "harness 티켓 먼저 제안 must state whole-project search");
  assert.ok(ticketSkill.includes("Before the Preview, confirm the work has its own completion criteria"), "jira-ticket C must check separate completion criteria");
  assert.ok(policy.includes("기존 티켓·상위와 별개인 완료 조건이 있을 때만 새로 만들고"), "execution-policy 3 must state the separate completion criteria rule");
});

if (failures) {
  console.log(`execution handoff contract: ${failures} FAIL`);
  process.exit(1);
}
console.log("execution handoff contract: PASS (phrase contract only, not runtime proof)");
