#!/usr/bin/env node
// RPL-225: standing_scope 승인 근거는 정본(Foundation Taxonomy §8.3 확장 개정) 발효 전이고 task_83 경로에 연결되지 않아
// 모든 Create 경로에서 거부한다(fail-closed). 근거 없는 기존 건별 승인 동작은 그대로 유지한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_FIELDS, applyJiraPreviewApproval, applyJiraSearchResult, beginJiraTicketCreateWorkflow,
} from "./lib/jira-ticket-create-workflow.mjs";
import { applyJiraBundleApproval } from "./lib/jira-ticket-bundle.mjs";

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
const SCOPE = "RPL 프로젝트의 Task 신규 생성 (Owner 지시 2026-12-22)";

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

// 1. 근거 없음: 기존 건별 승인 동작 유지
{
  const step = previewState();
  const approved = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id });
  assert.equal(approved.required_action.type, "jira.create_required", "no authority keeps the existing approval path");
  console.log("passed: no-authority-keeps-existing-approval");
}

// 2. 근거가 정상 형식이어도 미연결 상태이므로 거부하고 preview를 소비하지 않는다
{
  const step = previewState();
  const authority = { kind: "standing_scope", ref: REF, scope: SCOPE };
  const result = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id, authority });
  assert.notEqual(result.required_action?.type, "jira.create_required", "standing_scope is not connected yet: no Create");
  assert.equal(result.report.approval_status, "blocked");
  assert.equal(result.state.preview_status, "published", "preview not consumed");
  console.log("passed: standing-scope-rejected-until-task83-route-exists");
}

// 3. 형식 불량 근거도 모두 거부한다
{
  const cases = [
    ["empty ref", { kind: "standing_scope", ref: "", scope: SCOPE }],
    ["missing scope", { kind: "standing_scope", ref: REF }],
    ["unknown kind", { kind: "owner_direct", ref: REF, scope: SCOPE }],
    ["array authority", [REF, SCOPE]],
    ["null authority", null],
  ];
  for (const [label, authority] of cases) {
    const step = previewState();
    const result = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id, authority });
    assert.notEqual(result.required_action?.type, "jira.create_required", `${label}: no Create`);
    assert.equal(result.report.approval_status, "blocked", `${label}: blocked`);
    assert.equal(result.state.preview_status, "published", `${label}: preview not consumed`);
  }
  console.log("passed: malformed-authority-blocks-without-consuming");
}

// 4. stale preview: 근거가 있어도 현재 preview_id와 다르면 거부한다
{
  const current = previewState();
  const stale = previewState(baseMetadata({ create_metadata: liveTaskMetadata({ observed_at: new Date(Date.now() - 1000).toISOString() }) }));
  const authority = { kind: "standing_scope", ref: REF, scope: SCOPE };
  const result = applyJiraPreviewApproval(current.state, { status: "approved", preview_id: stale.state.preview_id, authority });
  assert.notEqual(result.required_action?.type, "jira.create_required", "stale preview with authority: no Create");
  console.log("passed: stale-preview-with-authority-blocks");
}

// 5. 묶음 승인도 authority를 거부하고 preview를 소비하지 않는다
{
  const state = { report: {}, preview_status: "published", preview: { children: [] }, preview_id: "f".repeat(64) };
  const result = applyJiraBundleApproval(state, { status: "approved", preview_id: state.preview_id, authority: { kind: "standing_scope", ref: REF, scope: SCOPE } });
  assert.equal(result.report.approval_status, "blocked", "bundle rejects authority");
  assert.equal(result.state.preview_status, "published", "bundle preview not consumed");
  console.log("passed: bundle-rejects-authority");
}

console.log("jira standing scope: all cases passed");
