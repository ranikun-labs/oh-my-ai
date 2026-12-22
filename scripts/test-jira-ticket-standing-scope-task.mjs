#!/usr/bin/env node
// RPL-225 standing scope(정본 §8.3 확장 개정) 오프라인 시험.
// 확인하는 것: Task + §8.3 발효 + standing_scope 근거 + 중복 없음 + 메타데이터 통과 + 승인 레벨 비-careful이면
// 건별 승인 왕복 없이 Create 허가가 나온다. 그 밖의 모든 조건은 기존 건별 승인 경로로 간다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_FIELDS, applyJiraPreviewApproval, applyJiraSearchResult, beginJiraTicketCreateWorkflow,
  standingScopeDecision,
} from "./lib/jira-ticket-create-workflow.mjs";

// 두 원장 모두 테스트 전용 임시 디렉터리를 쓴다(사용자 state 디렉터리에 쓰지 않는다).
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-task-preview-"));
process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-task-request-"));

const fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/task-83-path-fixtures.json", import.meta.url), "utf8"));
const contract = Object.fromEntries(CONTRACT_FIELDS.map((f) => [f, f === "Summary" ? "RPL-225 standing scope 시험" : `Verified ${f}`]));
const SITE = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
const CAPS = {
  "jira.search": { available: true, connection_verified: true },
  "jira.create": { available: true, connection_verified: true },
  "jira.read": { available: true, connection_verified: true },
};
const AUTHORITY = { kind: "standing_scope", authority_ref: "RPL-225 Owner 지시 2026-12-22", scope: "RPL Task 신규 생성" };
const NONE = { status: "none", tool_call_count: 1 };

let seq = 0;
// 시나리오마다 새 §8.3 Metadata를 만든다. request_id는 고유, observed_at은 실행 시점이다.
function task83Metadata(mutate = () => {}) {
  const base = structuredClone(fixture.base_task_83);
  base.request_id = `rpl225-task-${process.pid}-${++seq}`;
  base.create_metadata.observed_at = new Date().toISOString();
  mutate(base);
  return { ...structuredClone(fixture.base_metadata), task_83: base };
}

const begin = (metadata, extra = {}) => beginJiraTicketCreateWorkflow({
  runtime: "codex", contract, metadata, capabilities: CAPS, runtime_evidence: SITE, ...extra,
});

// 1. 조건 충족 → 승인 왕복 없이 create_required, Evidence에 standing_scope 표시
{
  const step = begin(task83Metadata(), { approval_level: "report", authority: AUTHORITY });
  const result = applyJiraSearchResult(step.state, NONE);
  assert.equal(result.required_action.type, "jira.create_required", "eligible Task goes straight to Create");
  assert.equal(result.report.approval_status, "approved");
  assert.equal(result.report.approval_source, "standing_scope");
  assert.equal(result.report.authority_ref, AUTHORITY.authority_ref);
  assert.equal(result.state.preview_status, "consumed", "synthetic approval consumes the preview once");
  console.log("PASS: eligible-task-skips-preview-approval");
}

// 2. careful → 건별 승인
{
  const step = begin(task83Metadata(), { approval_level: "careful", authority: AUTHORITY });
  const result = applyJiraSearchResult(step.state, NONE);
  assert.equal(result.required_action.type, "preview_required", "careful keeps per-preview approval");
  console.log("PASS: careful-keeps-per-preview");
}

// 3. approval_level 없음·오타 → 건별 승인
for (const level of [undefined, "Report", "owner", ""]) {
  const step = begin(task83Metadata(), { ...(level === undefined ? {} : { approval_level: level }), authority: AUTHORITY });
  const result = applyJiraSearchResult(step.state, NONE);
  assert.equal(result.required_action.type, "preview_required", `level ${JSON.stringify(level)} is careful`);
}
console.log("PASS: missing-or-unknown-level-per-preview");

// 4. Bug·Sub-task·Epic은 standing scope 대상이 아니다(순수 판정). 발효 증거 입력 수단이 없어 Bug는 항상 거부.
{
  const base = { approvalLevel: "delegate", authority: AUTHORITY, effective: fixture.base_task_83.effective,
    duplicateVerdict: "none", metadataValid: true, requestIdAvailable: true, issueTypeId: "10010" };
  for (const issueType of ["Bug", "Sub-task", "Epic"]) {
    const decision = standingScopeDecision({ ...base, issueType });
    assert.equal(decision.eligible, false, `${issueType} is not eligible`);
  }
  console.log("PASS: bug-subtask-epic-not-eligible");
}

// 5. 중복 similar·unclear → Create 0
for (const status of ["similar", "unclear"]) {
  const step = begin(task83Metadata(), { approval_level: "delegate", authority: AUTHORITY });
  const result = applyJiraSearchResult(step.state, status === "similar"
    ? { status: "similar", tool_call_count: 1, issue: null } : { status: "unclear", tool_call_count: 1 });
  assert.notEqual(result.required_action?.type, "jira.create_required", `${status}: no Create`);
  assert.equal(result.report.create_call_count ?? 0, 0);
}
console.log("PASS: similar-or-unclear-no-create");

// 6. authority_ref 빈 값 → 건별 승인
{
  const step = begin(task83Metadata(), { approval_level: "report", authority: { ...AUTHORITY, authority_ref: "" } });
  const result = applyJiraSearchResult(step.state, NONE);
  assert.equal(result.required_action.type, "preview_required", "empty authority_ref falls back to per-preview");
  console.log("PASS: empty-authority-ref-per-preview");
}

// 7. §8.3 발효 증거가 없는 Task(task_83 설정 없음) → 건별 승인, 발효 확인 실패도 같은 판정
{
  const legacy = structuredClone(fixture.base_metadata);
  const decision = standingScopeDecision({ issueType: "Task", issueTypeId: "10010", authority: AUTHORITY, approvalLevel: "report",
    effective: undefined, duplicateVerdict: "none", metadataValid: true, requestIdAvailable: true });
  assert.equal(decision.eligible, false, "no effective evidence is not eligible");
  const step = begin(legacy, { approval_level: "report", authority: AUTHORITY });
  const result = applyJiraSearchResult(step.state, NONE);
  assert.notEqual(result.required_action?.type, "jira.create_required", "no §8.3 config never auto-approves");
  console.log("PASS: effective-missing-per-preview");
}

// 8. 승인 객체에 standing 근거를 넣는 호출은 거부한다(판정 경로 우회 금지)
{
  const step = begin(task83Metadata(), { approval_level: "careful", authority: AUTHORITY });
  const search = applyJiraSearchResult(step.state, NONE);
  assert.equal(search.required_action.type, "preview_required");
  for (const forged of [
    { status: "approved", preview_id: search.state.preview_id, authority: AUTHORITY },
    { status: "approved", preview_id: search.state.preview_id, source: "standing_scope", authority_ref: AUTHORITY.authority_ref },
  ]) {
    const result = applyJiraPreviewApproval(structuredClone(search.state), forged);
    assert.notEqual(result.required_action?.type, "jira.create_required", "forged standing approval refused");
    assert.equal(result.report.approval_status, "blocked");
  }
  console.log("PASS: forged-standing-approval-refused");
}

// 9. 합성 승인은 한 번만 쓴다: 저장본 재적재·재검색으로 다시 Create 허가가 나오지 않는다
{
  const step = begin(task83Metadata(), { approval_level: "delegate", authority: AUTHORITY });
  const first = applyJiraSearchResult(step.state, NONE);
  assert.equal(first.required_action.type, "jira.create_required");
  const reloaded = JSON.parse(JSON.stringify(first.state));
  const again = applyJiraSearchResult(reloaded, NONE);
  assert.notEqual(again.required_action?.type, "jira.create_required", "reloaded state does not re-authorize Create");
  const reapprove = applyJiraPreviewApproval(JSON.parse(JSON.stringify(first.state)), { status: "approved", preview_id: first.state.preview_id });
  assert.notEqual(reapprove.required_action?.type, "jira.create_required", "consumed preview is not re-approved");
  console.log("PASS: synthetic-approval-not-reusable");
}

// 10. 승인 레벨은 Preview 해시에 묶인다: 레벨을 바꾸면 건별 승인 기록이 무효다
{
  const step = begin(task83Metadata(), { approval_level: "careful", authority: AUTHORITY });
  const search = applyJiraSearchResult(step.state, NONE);
  assert.equal(search.required_action.type, "preview_required");
  const changed = structuredClone(search.state);
  changed.approval_level = "report";
  const result = applyJiraPreviewApproval(changed, { status: "approved", preview_id: search.state.preview_id });
  assert.notEqual(result.required_action?.type, "jira.create_required", "level change invalidates the approved preview");
  console.log("PASS: approval-level-bound-to-preview-hash");
}

console.log("jira-ticket standing scope (Task) offline cases passed: 10 groups");
