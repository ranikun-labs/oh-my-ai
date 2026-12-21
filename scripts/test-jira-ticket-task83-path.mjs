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
import { handleJiraTicketRuntimeInput } from "./lib/jira-ticket-runtime-entry.mjs";

// 두 원장 모두 테스트 전용 임시 디렉터리를 쓴다(사용자 state에 기록하지 않음).
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "jira-preview-ledger-"));
process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "jira-task83-ledger-"));

const fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/task-83-path-fixtures.json", import.meta.url), "utf8"));
const contract = Object.fromEntries(CONTRACT_FIELDS.map((f) => [f, f === "Summary" ? "§8.3 일반 Task 경로 테스트" : `Verified ${f}`]));
const SITE = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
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
const SOURCE_REF = { docs_main_sha: "b3a84d9", path: "docs/governance/jira-field-taxonomy.md" };
assert.equal(task83EffectiveError({ status: "EFFECTIVE", effective_from: "2026-10-15T15:03:00+09:00", source_ref: SOURCE_REF }), null);
// source_ref가 없으면 발효 근거를 추적할 수 없으므로 차단한다.
assert.match(task83EffectiveError({ status: "EFFECTIVE", effective_from: "2026-10-15T15:03:00+09:00" }), /source_ref/);
// "수락됨"·accepted는 EFFECTIVE가 아니다(매핑은 런타임이 docs main의 effective_from으로 한다).
assert.match(task83EffectiveError({ status: "ACCEPTED", effective_from: "2026-10-15T15:03:00+09:00", source_ref: SOURCE_REF }), /미발효/);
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
  // RPL-569: Legacy 경로는 실제 Create Metadata 증거가 있어야 Search한다(Bug 유형 증거 포함).
  const bug = { ...structuredClone(fixture.base_metadata), issue_type: "Bug", create_metadata: { source: "live_jira_create_metadata", project: "RPL", issue_type: "Bug", issue_type_id: "10012", observed_at: new Date().toISOString(), can_create: true, fields: { summary: { required: true }, project: { required: true }, issuetype: { required: true }, priority: { required: false, allowedValues: [{ id: "3", name: "High" }] } } } };
  const step = beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata: bug, capabilities: CAPS, runtime_evidence: SITE });
  assert.equal(step.required_action?.type, "jira.search_required", "Bug without task_83 keeps the existing contract");
  console.log("PASS: non-task-type-keeps-legacy-contract");
}

// 10) §8.3 설정이 없는 Task는 기존 Legacy 요청을 그대로 만든다(Target 필드 없음).
{
  const calls = counters();
  const legacyTask = { ...structuredClone(fixture.base_metadata), create_metadata: { source: "live_jira_create_metadata", project: "RPL", issue_type: "Task", issue_type_id: "10010", observed_at: new Date().toISOString(), can_create: true, fields: { summary: { required: true }, project: { required: true }, issuetype: { required: true }, priority: { required: false, allowedValues: [{ id: "3", name: "High" }] } } } };
  await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls), contract, metadata: legacyTask, approval: APPROVED });
  assert.equal(calls.create, 1);
  assert.ok(!("fields" in calls.createRequests[0]), "no task_83 means no Target fields in the Create request");
  console.log("PASS: task-without-task83-unchanged-legacy-request");
}

// 11) 실제 CLI 진입점(handleJiraTicketRuntimeInput)을 이벤트 단계마다 JSON 경계를 거쳐 밟는다.
// 상태는 매 단계 JSON 왕복으로 넘긴다(런타임이 상태를 저장·복원하는 것과 같다).
const wire = (s) => JSON.parse(JSON.stringify(s));
function runtimeStep(event) {
  return handleJiraTicketRuntimeInput(event);
}
function walkToCreate(metadata) {
  const start = runtimeStep({ event: "start", runtime: "codex", contract, metadata, capabilities: CAPS, runtime_evidence: SITE });
  assert.equal(start.required_action?.type, "jira.search_required");
  const searched = runtimeStep({ event: "search_result", state: wire(start.state), result: { tool_call_count: 1, status: "none" } });
  assert.equal(searched.required_action?.type, "preview_required");
  const approved = runtimeStep({ event: "approval", state: wire(searched.state), approval: { status: "approved", preview_id: searched.state.preview_id } });
  assert.equal(approved.required_action?.type, "jira.create_required");
  return approved;
}

{
  // 정상 경로: start → search → approval → create → read 를 CLI 진입점으로 끝까지 밟는다.
  const approved = walkToCreate(build());
  const created = runtimeStep({ event: "create_result", state: wire(approved.state),
    result: { tool_call_count: 1, ...fixture.create_ok, summary: contract.Summary } });
  assert.equal(created.required_action?.type, "jira.read_required");
  const read = runtimeStep({ event: "read_result", state: wire(created.state), result: { tool_call_count: 1, ...fixture.read_ok } });
  assert.equal(read.report.verification_status, "verified", "CLI read_result must verify §8.3 Task, not quarantine");
  assert.equal(read.report.mutation_status, "applied");
  assert.equal(read.report.task_83_status, "created_and_read_back");
  assert.equal(read.report.actual_issue_key, "RPL-901");
  console.log("PASS: cli-task83-happy-path-start-to-read-verified");
}
{
  // 저장값 불일치: CLI read_result에서 격리되고 자동 재시도·Legacy 대체가 없다.
  const approved = walkToCreate(build());
  const created = runtimeStep({ event: "create_result", state: wire(approved.state),
    result: { tool_call_count: 1, ...fixture.create_ok, summary: contract.Summary } });
  const read = runtimeStep({ event: "read_result", state: wire(created.state), result: { tool_call_count: 1,
    key: "RPL-901", issue_type_id: "10010", fields: { customfield_10108: { id: "99999" },
      customfield_10109: { id: "10101" }, customfield_10110: [{ id: "20001" }] } } });
  assert.equal(read.report.task_83_status, "quarantined");
  assert.equal(read.report.mutation_status, "possibly_applied");
  assert.equal(read.report.automatic_retry, false);
  assert.match(read.report.allowed_next_step, /Legacy 대체 없음/);
  console.log("PASS: cli-task83-stored-option-mismatch-quarantined");
}

// 12) MINOR-3: 승인 직전에 metadata가 바뀌면 승인 Preview가 무효가 되어 Create가 나가지 않는다.
{
  const approvedStep = walkToCreate(build());
  // walkToCreate는 승인까지 한다. 승인 전 단계에서 바뀐 경우를 보려고 search 결과까지만 다시 만든다.
  const metadata = build();
  const start = runtimeStep({ event: "start", runtime: "codex", contract, metadata, capabilities: CAPS, runtime_evidence: SITE });
  const searched = runtimeStep({ event: "search_result", state: wire(start.state), result: { tool_call_count: 1, status: "none" } });
  const changed = wire(searched.state);
  changed.metadata.task_83.selection.concerns = [];
  const approval = runtimeStep({ event: "approval", state: changed, approval: { status: "approved", preview_id: searched.state.preview_id } });
  assert.equal(approval.required_action, null, "changed metadata must not emit Create");
  assert.equal(approval.report.approval_status, "stale_or_missing");
  assert.equal(approval.report.create_call_count, 0);
  assert.ok(approvedStep);
  console.log("PASS: metadata-changed-after-preview-blocks-create");
}

// 13) MINOR-3: 원장 쓰기 실패(ledger_error)는 Create를 허가하지 않는다(fail-closed).
{
  const blockedFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "task83-bad-ledger-")), "not-a-dir");
  fs.writeFileSync(blockedFile, "x");
  const previous = process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR;
  process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = path.join(blockedFile, "child");
  try {
    const calls = counters();
    const report = await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls), contract, metadata: build(), approval: APPROVED });
    assert.equal(calls.create, 0, "ledger_error must not allow Create");
    assert.equal(report.approval_status, "blocked");
    assert.match(report.allowed_next_step, /fail-closed/);
  } finally {
    process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = previous;
  }
  console.log("PASS: ledger-error-blocks-create-fail-closed");
}

// 14) MINOR-3: G3 Target 설정과 §8.3을 함께 쓰면 검색 전에 차단한다.
{
  const metadata = build(() => {}, { target_create: { mode: "single_supervised" } });
  const calls = counters();
  const report = await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls), contract, metadata, approval: APPROVED });
  assert.equal(calls.search, 0);
  assert.equal(calls.create, 0);
  assert.equal(report.approval_status, "blocked");
  console.log("PASS: g3-and-task83-together-blocked-before-search");
}

// 15) MINOR-3: Create 결과가 늦게 도착(이미 Issue가 기록된 뒤)하면 격리하고 기록된 키를 유지한다.
{
  const approved = walkToCreate(build());
  const created = runtimeStep({ event: "create_result", state: wire(approved.state),
    result: { tool_call_count: 1, ...fixture.create_ok, summary: contract.Summary } });
  const late = runtimeStep({ event: "create_result", state: wire(created.state),
    result: { tool_call_count: 1, kind: "created", key: "RPL-777", url: "https://jira.example/browse/RPL-777", project: "RPL", summary: contract.Summary } });
  assert.equal(late.report.task_83_status, "quarantined");
  assert.equal(late.report.actual_issue_key, "RPL-901", "recorded Issue key must be kept");
  assert.equal(late.report.automatic_retry, false);
  console.log("PASS: late-create-result-quarantined-recorded-key-kept");
}

// 16) MINOR-3: workflow 단위에서 미래 effective_from은 검색 전에 차단한다.
{
  const calls = counters();
  const metadata = build((t) => { t.effective = { ...t.effective, effective_from: "2999-01-01T00:00:00+09:00" }; });
  const report = await runJiraTicketCreateWorkflow({ adapter: adapterFor(calls), contract, metadata, approval: APPROVED });
  assert.equal(calls.search, 0); assert.equal(calls.create, 0);
  assert.equal(report.approval_status, "blocked");
  assert.match(report.allowed_next_step, /effective_from/);
  console.log("PASS: future-effective-from-blocked-at-workflow");
}

console.log("jira-ticket §8.3 Task path offline fixtures passed");
