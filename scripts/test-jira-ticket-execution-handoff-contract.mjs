#!/usr/bin/env node
// RPL-225: Jira 티켓 생성 → dev-main-flow 연결 계약의 문구 일치 테스트.
// 문구 계약 테스트이며 Runtime 실행 증명이 아니다. 실제 연결이 동작하는지는 증명하지 않는다.
// 확인하는 것: 여러 정본 문서가 같은 연결 조건(preview_id 승인, parent=Primary Jira, Owner 원문, Repo 동일,
// 생성 승인 ≠ 구현 승인)을 같은 말로 쓰고 서로 참조하는지, 옛 문장("delegate면 후속 티켓은 묻지 않고 생성")이 없는지.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const harness = read("instructions/harness.md");
const policy = read("instructions/execution-policy.md");
const spec = read("docs/harness/communication-spec.md");
const ticketSkill = read("skills/jira-ticket/SKILL.md");
const devFlow = read("skills/dev-main-flow/SKILL.md");

const OLD = "후속 티켓은 묻지 않고 생성";
const generated = ["CLAUDE.md", "AGENTS.md", "claude/CLAUDE.md"].map(read);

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
    assert.ok(!doc.includes(OLD), `old sentence still present`);
  }
});

check("harness.md ticket rule: reuse without asking, new ticket needs preview_id approval", () => {
  const line = harness.split("\n").find((l) => l.includes("티켓 먼저 제안"));
  assert.ok(line, "ticket line missing");
  assert.match(line, /기존 티켓 재사용은 묻지 않고/);
  assert.match(line, /preview_id/);
});

check("execution-policy has the contract section with the three connection conditions", () => {
  assert.match(policy, /## Jira 티켓 생성 계약 \(RPL-225\)/);
  for (const phrase of ["parent 키", "Primary Jira", "Owner 원문", "Repo가 같다", "구현 승인", "6.2.1"]) {
    assert.ok(policy.includes(phrase), `execution-policy missing: ${phrase}`);
  }
});

check("communication-spec 6.2.1 has the narrow exception and cross-reference to jira-ticket F.1", () => {
  assert.match(spec, /좁은 예외\(RPL-225\)/);
  assert.match(spec, /parent 키가 그 Objective의 Primary Jira와 같고/);
  assert.match(spec, /Owner 원문이 이 하위 작업 종류를 포함하며/);
  assert.match(spec, /Repo가 같다/);
  assert.match(spec, /Writer가 바뀌면 예외가 아니다/);
  assert.match(spec, /skills\/jira-ticket` F\.1/);
});

check("communication-spec 1.3 points to the same three conditions", () => {
  assert.match(spec, /preview_id/);
  assert.match(spec, /parent 키 = Primary Jira, Owner 원문 포함, Repo 동일/);
});

check("jira-ticket F.1 uses the three conditions and drops the unverifiable scope test", () => {
  assert.match(ticketSkill, /## F\.1 Execution handoff/);
  for (const phrase of ["parent:", "Primary Jira", "Owner 원문", "Repo:", "Creation approval is not implementation"]) {
    assert.ok(ticketSkill.includes(phrase), `jira-ticket missing: ${phrase}`);
  }
  assert.ok(!ticketSkill.includes("the scope names this RPL key"), "unverifiable scope test still present");
  assert.ok(!ticketSkill.includes("explicitly covers the new ticket"), "unverifiable coverage test still present");
});

check("dev-main-flow entry condition uses the same three conditions and references jira-ticket", () => {
  for (const phrase of ["parent key", "Primary Jira", "Owner's original approval", "Repo matches", "jira-ticket"]) {
    assert.ok(devFlow.includes(phrase), `dev-main-flow missing: ${phrase}`);
  }
});

check("PR/Jira write row mentions Preview approval for new Jira creation", () => {
  const row = policy.split("\n").find((l) => l.startsWith("| PR 생성·병합·Jira 쓰기 "));
  assert.ok(row, "row missing");
  assert.match(row, /Jira 신규 생성은 Preview 승인/);
});

if (failures) {
  console.log(`execution handoff contract: ${failures} FAIL`);
  process.exit(1);
}
console.log("execution handoff contract: PASS (phrase contract only, not runtime proof)");
