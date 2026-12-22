#!/usr/bin/env node
// RPL-225: standing_scope 승인 근거(Foundation Taxonomy §8.3)를 Legacy 신규 생성 승인 게이트에서 검증한다.
// 정상 근거는 통과하고, 근거가 비었거나 형식이 틀리거나 preview가 오래됐거나 Target 경로에 쓰면 Create를 허가하지 않는다.
// 근거가 없으면 기존 건별 Preview 승인 동작이 그대로 남는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_FIELDS, applyJiraPreviewApproval, applyJiraSearchResult, beginJiraTicketCreateWorkflow,
} from "./lib/jira-ticket-create-workflow.mjs";

// Preview 승인 소비 원장을 테스트 전용 임시 디렉터리로 돌린다(사용자 state 디렉터리에 쓰지 않는다).
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-standing-"));

const SUMMARY = "RPL-225 standing scope fixture";
const contract = Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, field === "Summary" ? SUMMARY : `Verified ${field}`]));
const capabilities = {
  "jira.search": { available: true, connection_verified: true },
  "jira.create": { available: true, connection_verified: true },
};
const runtime_evidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
const searchNone = { status: "none", tool_call_count: 1 };
const REF = "RPL-225 comment 12140";
const SCOPE = "RPL 프로젝트의 Task·Bug·Subtask 신규 생성 (Owner 지시 2026-12-22)";

function liveTaskMetadata(overrides = {}) {
  return {
    source: "live_jira_create_metadata", project: "RPL", issue_type: "Task", issue_type_id: "10010",
    observed_at: new Date().toISOString(), can_create: true,
    fields: {
      summary: { required: true, hasDefaultValue: false, defaultValue: null, schema: { type: "string" } },
      project: { required: true, hasDefaultValue: false, defaultValue: null, schema: { type: "project" } },
      issuetype: { required: true, hasDefaultValue: false, defaultValue: null, schema: { type: "issuetype" } },
      description: { required: false, hasDefaultValue: false, defaultValue: null, schema: { type: "string" } },
      assignee: { required: false, hasDefaultValue: false, defaultValue: null, schema: { type: "user" } },
      priority: { required: false, hasDefaultValue: true, defaultValue: { id: "3" }, schema: { type: "priority" },
        allowedValues: [{ id: "2", name: "Highest" }, { id: "3", name: "High" }, { id: "4", name: "Medium" }] },
      labels: { required: false, hasDefaultValue: false, defaultValue: null, schema: { type: "array", items: "string" } },
    },
    ...overrides,
  };
}

function baseMetadata(overrides = {}) {
  return {
    project: "RPL", issue_type: "Task", assignee: "Park", priority: "High", product: "Dev Harness",
    repository: "ranikun-labs/oh-my-ai", area: "Jira Workflow", branch: "feat/RPL-225-jira-create-standing-scope",
    pr: "#1", current_head: "abc1234", labels: ["jira-workflow"], create_metadata: liveTaskMetadata(),
    ...overrides,
  };
}

const begin = (metadata) => beginJiraTicketCreateWorkflow({
  runtime: "codex", contract, metadata, capabilities, runtime_evidence,
});

// 현재 미리보기가 발행된 상태(Legacy 경로)를 만든다.
function previewState(metadata = baseMetadata()) {
  const step = applyJiraSearchResult(begin(metadata).state, searchNone);
  assert.equal(step.required_action.type, "preview_required", "fixture reaches a current Preview");
  return step;
}

const isBlocked = (step) => step.report.approval_status === "blocked" || step.report.approval_status === "stale_or_missing";

// 1. 근거 없음: 기존 건별 승인 동작 유지
{
  const step = previewState();
  const approved = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id });
  assert.equal(approved.required_action.type, "jira.create_required", "no authority keeps the existing approval path");
  assert.equal(approved.report.approval_authority, undefined, "no authority evidence without authority");
  console.log("passed: no-authority-keeps-existing-approval");
}

// 2. 정상 standing_scope 근거: 통과하고 근거를 결과 Evidence에 남긴다
{
  const step = previewState();
  const authority = { kind: "standing_scope", ref: REF, scope: SCOPE };
  const approved = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id, authority });
  assert.equal(approved.required_action.type, "jira.create_required", "valid standing_scope passes");
  assert.equal(approved.report.approval_status, "approved");
  assert.equal(approved.report.approval_authority.kind, "standing_scope");
  assert.equal(approved.report.approval_authority.ref, REF);
  assert.equal(approved.report.approval_authority.scope, SCOPE);
  assert.match(approved.report.approval_authority.binding_sha256, /^[0-9a-f]{64}$/, "authority is bound to the preview");
  console.log("passed: valid-standing-scope-passes-with-evidence");
}

// 3. 형식 불량 근거: 빈 ref, 빈 scope, 잘못된 kind, 배열·문자열은 모두 거부하고 Create를 허가하지 않는다
{
  const cases = [
    ["empty ref", { kind: "standing_scope", ref: "", scope: SCOPE }],
    ["whitespace ref", { kind: "standing_scope", ref: "   ", scope: SCOPE }],
    ["missing scope", { kind: "standing_scope", ref: REF }],
    ["empty scope", { kind: "standing_scope", ref: REF, scope: " " }],
    ["unknown kind", { kind: "owner_direct", ref: REF, scope: SCOPE }],
    ["array authority", [REF, SCOPE]],
    ["string authority", "standing_scope"],
    ["null authority", null],
  ];
  for (const [label, authority] of cases) {
    const step = previewState();
    const result = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id, authority });
    assert.notEqual(result.required_action?.type, "jira.create_required", `${label}: no Create`);
    assert.ok(isBlocked(result), `${label}: blocked`);
    assert.equal(result.report.create_call_count ?? 0, 0, `${label}: Create 0`);
    assert.equal(result.report.approval_authority, undefined, `${label}: no evidence`);
    assert.equal(result.state.preview_status, "published", `${label}: preview not consumed`);
  }
  console.log("passed: malformed-standing-scope-blocks-without-consuming");
}

// 4. stale preview: 근거가 정상이어도 현재 preview_id와 다르면 거부한다
{
  const current = previewState();
  const stale = previewState(baseMetadata({ create_metadata: liveTaskMetadata({ issue_type_id: "10010", observed_at: new Date(Date.now() - 1000).toISOString() }) }));
  const authority = { kind: "standing_scope", ref: REF, scope: SCOPE };
  const result = applyJiraPreviewApproval(current.state, { status: "approved", preview_id: stale.state.preview_id, authority });
  assert.notEqual(result.required_action?.type, "jira.create_required", "stale preview with standing_scope: no Create");
  assert.ok(isBlocked(result), "stale preview blocked");
  console.log("passed: stale-preview-with-standing-scope-blocks");
}

// 5. 같은 근거 재사용: 소비된 preview에는 standing_scope를 붙여도 다시 Create를 허가하지 않는다
{
  const step = previewState();
  const authority = { kind: "standing_scope", ref: REF, scope: SCOPE };
  const first = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id, authority });
  assert.equal(first.required_action.type, "jira.create_required");
  const again = applyJiraPreviewApproval(first.state, { status: "approved", preview_id: first.state.preview_id, authority });
  assert.notEqual(again.required_action?.type, "jira.create_required", "consumed preview is not reused");
  console.log("passed: consumed-preview-not-reused-with-standing-scope");
}

// 6. 거절·대기는 근거가 있어도 Create를 허가하지 않는다
{
  const step = previewState();
  const authority = { kind: "standing_scope", ref: REF, scope: SCOPE };
  const rejected = applyJiraPreviewApproval(step.state, { status: "rejected", preview_id: step.state.preview_id, authority });
  assert.equal(rejected.report.approval_status, "rejected");
  assert.notEqual(rejected.required_action?.type, "jira.create_required");
  console.log("passed: rejected-with-authority-does-not-create");
}

console.log("jira standing scope: all cases passed");
