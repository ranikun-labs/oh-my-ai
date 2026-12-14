#!/usr/bin/env node
// Governance v1.4 §8.3 일반 RPL Task 경로 offline 테스트.
// 확인하는 것: 발효 전 차단, 발효 후 Create 1회와 재조회, 요청 ID 중복 차단, 불명확 응답 시 재생성 금지, 비 Task 유형의 기존 계약 유지.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_FIELDS, beginJiraTicketCreateWorkflow, runJiraTicketCreateWorkflow, task83EffectiveError,
} from "./lib/jira-ticket-create-workflow.mjs";

// 두 원장 모두 테스트 전용 임시 디렉터리를 쓴다(사용자 state에 기록하지 않음).
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "jira-preview-ledger-"));
process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "jira-task83-ledger-"));

const fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/task-83-path-fixtures.json", import.meta.url), "utf8"));
const contract = Object.fromEntries(CONTRACT_FIELDS.map((f) => [f, f === "Summary" ? "§8.3 일반 Task 경로 테스트" : `Verified ${f}`]));
const SITE = { jira_site_origin: "https://jira.example" };
const CAPS = {
  "jira.search": { available: true, connection_verified: true },
  "jira.create": { available: true, connection_verified: true },
  "jira.read": { available: true, connection_verified: true },
};
const APPROVED = { status: "approved", current: true };

let seq = 0;
// 시나리오마다 새 Metadata를 만든다. observed_at은 실행 시점, request_id는 고유값이다.
function build(mutateTask83 = () => {}, metaOverrides = {}) {
  const base = structuredClone(fixture.base_task_83);
  base.request_id = `task83-test-${process.pid}-${++seq}`;
  base.create_metadata.observed_at = new Date().toISOString();
  mutateTask83(base);
  return { ...structuredClone(fixture.base_metadata), task_83: base, ...metaOverrides };
}

function counters() {
  return { search: 0, create: 0, read: 0, createRequests: [] };
}

function adapterFor(calls, { search = { status: "none" }, create, read, caps = CAPS } = {}) {
  return {
    runtime: "codex",
    capabilities: caps,
    runtime_evidence: SITE,
    async search() { calls.search += 1; return { tool_call_count: 1, ...search }; },
    async create(request) {
      calls.create += 1;
      calls.createRequests.push(request);
      if (create === "throw") throw new Error("fixture create timeout");
      return { tool_call_count: 1, ...(create ?? { ...fixture.create_ok, summary: contract.Summary }) };
    },
    async read() {
      calls.read += 1;
      if (read === "throw") throw new Error("fixture read timeout");
      return read === undefined ? { tool_call_count: 1, ...fixture.read_ok } : read === null ? null : { tool_call_count: 1, ...read };
    },
  };
}

function assertBlockedBeforeSearch(name, metadata, reasonPattern) {
  const calls = counters();
  const step = beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata, capabilities: CAPS, runtime_evidence: SITE });
  assert.equal(step.required_action, null, `${name}: must block before Search`);
  assert.equal(step.report.search_attempted, false, `${name}: search must not run`);
  assert.equal(step.report.approval_status, "blocked", `${name}: approval blocked`);
  assert.equal(step.report.create_call_count, 0, `${name}: no Create`);
  assert.match(step.report.allowed_next_step, reasonPattern, `${name}: reason`);
  assert.equal(calls.create, 0);
  console.log(`PASS: ${name}`);
}

// 1) 발효 판정(순수 함수): PROPOSED, null, 미래 날짜는 모두 차단한다.
assert.match(task83EffectiveError({ status: "PROPOSED", effective_from: null }), /미발효/);
assert.match(task83EffectiveError({ status: "EFFECTIVE", effective_from: null }), /effective_from/);
assert.match(task83EffectiveError({ status: "EFFECTIVE", effective_from: "2999-01-01T00:00:00Z" }), /effective_from/);
assert.match(task83EffectiveError(null), /발효 상태 없음/);
assert.equal(task83EffectiveError({ status: "EFFECTIVE", effective_from: "2026-10-15T15:03:00+09:00" }), null);
console.log("PASS: effective-gate-pure-decision");

// 2) 발효 전 차단: 검색·Create 모두 0회, 기존 경로로 돌아가지 않는다.
assertBlockedBeforeSearch("pre-effective-proposed-blocked",
  build((t) => { t.effective = { status: "PROPOSED", effective_from: null }; }), /미발효/);
assertBlockedBeforeSearch("pre-effective-null-date-blocked",
  build((t) => { t.effective = { status: "EFFECTIVE", effective_from: null }; }), /effective_from/);

// 3) 발효 후 정상: 검색 1회, Create 1회, 반환 키 재조회 1회, 저장된 옵션 ID 일치를 확인한다.
{
  const calls = counters();
  const metadata = build();
  const report = await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls), contract, metadata, approval: APPROVED });
  assert.equal(calls.search, 1); assert.equal(calls.create, 1); assert.equal(calls.read, 1);
  assert.equal(report.mutation_status, "applied");
  assert.equal(report.verification_status, "verified");
  assert.equal(report.actual_issue_key, "RPL-901");
  assert.equal(report.task_83_status, "created_and_read_back");
  assert.equal(report.automatic_retry, false);
  // Product·Component·Concern은 fields로만 보내고, 레거시 분류 필드와 Description 우회는 없다.
  const request = calls.createRequests[0];
  assert.deepEqual(request.fields, {
    customfield_10108: { id: "10001" }, customfield_10109: { id: "10101" }, customfield_10110: [{ id: "20001" }],
  });
  for (const legacy of ["customfield_10042", "customfield_10043", "customfield_10044"]) assert.ok(!(legacy in request.fields));
  assert.ok(!/customfield_1010[89]|customfield_10110/.test(request.description), "Target 필드 ID를 Description에 적지 않는다");
  console.log("PASS: effective-create-once-and-read-back-verified");
}

// 4) 동일 요청 ID 중복 차단: 두 번째 시도는 Create를 부르지 않는다.
{
  const dupId = "task83-dup-check-001";
  const first = counters();
  await runJiraTicketCreateWorkflow({ adapter: adapterFor(first), contract,
    metadata: build((t) => { t.request_id = dupId; }), approval: APPROVED });
  assert.equal(first.create, 1);
  const second = counters();
  const report = await runJiraTicketCreateWorkflow({ adapter: adapterFor(second), contract,
    metadata: build((t) => { t.request_id = dupId; }), approval: APPROVED });
  assert.equal(second.create, 0, "duplicate request ID must not call Create");
  assert.equal(report.approval_status, "blocked");
  assert.match(report.allowed_next_step, /중복 차단/);
  console.log("PASS: duplicate-request-id-blocked-no-create");
}

// 5) 불명확한 응답: Create 중 시간 초과는 possibly_applied이고, 자동 재시도·재생성은 없다.
{
  const calls = counters();
  const report = await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls, { create: "throw" }),
    contract, metadata: build(), approval: APPROVED });
  assert.equal(calls.create, 1, "exactly one Create call, no retry");
  assert.equal(calls.read, 0);
  assert.equal(report.mutation_status, "possibly_applied");
  assert.equal(report.verification_status, "not_verifiable");
  assert.equal(report.automatic_retry, false);
  assert.equal(report.task_83_status, "quarantined");
  console.log("PASS: unclear-create-possibly-applied-no-regeneration");
}

// 6) 재조회 불일치: 저장된 Product 옵션이 다르면 격리하고 Legacy로 되돌리지 않는다.
{
  const calls = counters();
  const report = await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls, {
    read: { key: "RPL-901", issue_type_id: "10010", fields: { customfield_10108: { id: "99999" },
      customfield_10109: { id: "10101" }, customfield_10110: [{ id: "20001" }] } },
  }), contract, metadata: build(), approval: APPROVED });
  assert.equal(calls.create, 1); assert.equal(calls.read, 1);
  assert.equal(report.mutation_status, "possibly_applied");
  assert.equal(report.verification_status, "not_verifiable");
  assert.equal(report.task_83_status, "quarantined");
  assert.match(report.allowed_next_step, /Legacy 대체 없음/);
  console.log("PASS: read-option-mismatch-quarantined-no-legacy-fallback");
}

// 7) 재조회 응답에 Concern 필드가 없으면(생략) 검증된 것으로 보지 않는다.
{
  const calls = counters();
  const report = await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls, {
    read: { key: "RPL-901", issue_type_id: "10010", fields: { customfield_10108: { id: "10001" }, customfield_10109: { id: "10101" } } },
  }), contract, metadata: build(), approval: APPROVED });
  assert.equal(report.task_83_status, "quarantined");
  assert.equal(report.mutation_status, "possibly_applied");
  console.log("PASS: omitted-concern-field-not-verified");
}

// 8) Metadata 차단: 옵션이 실제 allowedValues에 없으면 검색 전에 막는다.
assertBlockedBeforeSearch("unknown-product-option-blocked",
  build((t) => { t.selection.product = { id: "99999", value: "Unknown" }; }), /옵션 ID\/값/);
assertBlockedBeforeSearch("legacy-field-required-blocked",
  build((t) => { t.create_metadata.fields.customfield_10042.required = true; }), /Legacy/);
assertBlockedBeforeSearch("unknown-required-field-not-guessed",
  build((t) => { t.create_metadata.fields.customfield_10045 = { required: true, hasDefaultValue: false, defaultValue: null, schema: { type: "array" } }; }),
  /추측하지 않고 차단/);
assertBlockedBeforeSearch("stale-metadata-blocked",
  build((t) => { t.create_metadata.observed_at = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(); }), /오래됨/);
assertBlockedBeforeSearch("create-permission-missing-blocked",
  build((t) => { t.create_metadata.can_create = false; }), /권한/);
assertBlockedBeforeSearch("authority-missing-blocked",
  build((t) => { t.authority_ref = ""; }), /승인된 상시 범위/);
assertBlockedBeforeSearch("non-task-type-with-task83-blocked",
  build(() => {}, { issue_type: "Bug" }), /일반 Task 한정/);

// 9) 비 Task 유형은 §8.3 없이 기존 계약을 그대로 탄다.
{
  const bug = { ...structuredClone(fixture.base_metadata), issue_type: "Bug" };
  const step = beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata: bug, capabilities: CAPS, runtime_evidence: SITE });
  assert.equal(step.required_action?.type, "jira.search_required", "Bug without task_83 keeps the existing contract");
  console.log("PASS: non-task-type-keeps-legacy-contract");
}

// 10) §8.3 설정이 없는 Task는 기존 Legacy 요청을 그대로 만든다(Target 필드 없음).
{
  const calls = counters();
  const legacyTask = { ...structuredClone(fixture.base_metadata) };
  await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls), contract, metadata: legacyTask, approval: APPROVED });
  assert.equal(calls.create, 1);
  assert.ok(!("fields" in calls.createRequests[0]), "no task_83 means no Target fields in the Create request");
  console.log("PASS: task-without-task83-unchanged-legacy-request");
}

console.log("jira-ticket §8.3 Task path offline fixtures passed");
