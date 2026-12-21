#!/usr/bin/env node
// RPL-569: Legacy 기본 경로도 Search·Preview·Create 전에 실제 Jira Create Metadata 증거를 요구한다.
// 증거가 없거나 유형·필수 필드·옵션이 맞지 않으면 Search·Create 호출 0으로 멈춘다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_FIELDS, applyJiraCreateResult, applyJiraPreviewApproval, applyJiraSearchResult, beginJiraTicketCreateWorkflow,
  buildJiraTicketCreateRequest,
} from "./lib/jira-ticket-create-workflow.mjs";
import { handleJiraTicketBundleInput } from "./lib/jira-ticket-bundle.mjs";

// Preview 승인 소비 원장을 테스트 전용 임시 디렉터리로 돌린다(사용자 state 디렉터리에 쓰지 않는다).
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl569-ledger-"));

const SUMMARY = "RPL-569 metadata gate fixture";
const contract = Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, field === "Summary" ? SUMMARY : `Verified ${field}`]));
const capabilities = {
  "jira.search": { available: true, connection_verified: true },
  "jira.create": { available: true, connection_verified: true },
};
const runtime_evidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
const searchNone = { status: "none", tool_call_count: 1 };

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
    repository: "aixion1506/oh-my-ai", area: "Jira Workflow", branch: "fix/RPL-569-jira-create-metadata-gate",
    pr: "#1", current_head: "abc1234", labels: ["jira-workflow"], create_metadata: liveTaskMetadata(),
    ...overrides,
  };
}

const begin = (metadata) => beginJiraTicketCreateWorkflow({
  runtime: "codex", contract, metadata, capabilities, runtime_evidence,
});

function assertBlockedBeforeSearch(metadata, reasonPattern, label) {
  const step = begin(metadata);
  assert.equal(step.required_action, null, `${label}: no Search action`);
  assert.equal(step.report.search_attempted, false, `${label}: Search 0`);
  assert.equal(step.report.create_call_count, 0, `${label}: Create 0`);
  assert.equal(step.report.approval_status, "blocked", `${label}: blocked`);
  assert.match(step.report.allowed_next_step, reasonPattern, `${label}: reason`);
}

// AC1: 증거 없음 -> Search·Create 0, BLOCKED
{
  const { create_metadata, ...withoutEvidence } = baseMetadata();
  assertBlockedBeforeSearch(withoutEvidence, /실제 Jira Create Metadata 증거 없음/, "no-evidence");
  assertBlockedBeforeSearch(baseMetadata({ create_metadata: { ...liveTaskMetadata(), source: "manual_input" } }),
    /출처/, "manual-source");
  console.log("passed: legacy-no-create-metadata-blocks-before-search");
}

// AC2: 유형·필수·옵션 불일치 -> Preview 전에 차단
{
  assertBlockedBeforeSearch(baseMetadata({ create_metadata: liveTaskMetadata({ issue_type_id: "10012" }) }),
    /Issue Type 또는 Issue Type ID/, "type-id-mismatch");
  assertBlockedBeforeSearch(baseMetadata({ issue_type: "Bug", create_metadata: liveTaskMetadata() }),
    /Issue Type 또는 Issue Type ID/, "type-name-mismatch");
  const withRequiredUnknown = liveTaskMetadata();
  withRequiredUnknown.fields.customfield_10108 = { required: true, hasDefaultValue: false, defaultValue: null, schema: { type: "option" } };
  assertBlockedBeforeSearch(baseMetadata({ create_metadata: withRequiredUnknown }),
    /customfield_10108/, "required-field-not-covered");
  assertBlockedBeforeSearch(baseMetadata({ priority: "Urgent" }), /Priority 값이 실제 허용 옵션/, "priority-not-allowed");
  assertBlockedBeforeSearch(baseMetadata({ create_metadata: liveTaskMetadata({ observed_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }) }),
    /오래됨/, "stale-metadata");
  assertBlockedBeforeSearch(baseMetadata({ create_metadata: liveTaskMetadata({ can_create: false }) }),
    /Create 권한 증거 없음/, "no-create-permission");
  console.log("passed: type-required-option-mismatch-blocks-before-preview");
}

// AC3: 정상 증거 -> Preview에 type ID·필수·옵션이 보이고, preview_id 해시에 들어가며, Create payload는 승인 Snapshot
{
  let step = begin(baseMetadata());
  assert.equal(step.required_action.type, "jira.search_required");
  step = applyJiraSearchResult(step.state, searchNone);
  assert.equal(step.required_action.type, "preview_required");
  assert.equal(step.required_action.preview.create_metadata.issue_type_id, "10010");
  assert.deepEqual(step.required_action.preview.create_metadata.fields.priority.allowedValues.map((v) => v.id), ["2", "3", "4"]);
  const firstPreviewId = step.state.preview_id;

  // 실제 Create Metadata가 바뀌면 preview_id도 바뀐다(승인 시점 재조회 결과와 어긋나면 승인 무효).
  const changed = begin(baseMetadata({ create_metadata: liveTaskMetadata({ observed_at: new Date(Date.now() - 1000).toISOString() }) }));
  const changedPreview = applyJiraSearchResult(changed.state, searchNone);
  assert.notEqual(changedPreview.state.preview_id, firstPreviewId, "preview_id covers create metadata");

  step = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id });
  assert.equal(step.required_action.type, "jira.create_required");
  const request = step.required_action.request;
  assert.deepEqual(request, buildJiraTicketCreateRequest(step.state.approved_snapshot), "Create payload is the approved snapshot");
  assert.equal(request.summary, SUMMARY);
  assert.equal(request.priority, "High", "priority is carried from the approved snapshot");

  step = applyJiraCreateResult(step.state, {
    kind: "created", key: "RPL-569", url: "https://jira.example/browse/RPL-569", project: "RPL", summary: SUMMARY, tool_call_count: 1,
  });
  assert.equal(step.report.mutation_status, "applied");
  assert.equal(step.report.verification_status, "verified");
  console.log("passed: preview-shows-type-and-options-and-snapshot-create");
}

// 승인 뒤 Create 직전 재확인: Preview는 그대로인데 시간이 지나 증거가 오래되면 Create를 허가하지 않는다.
{
  let step = begin(baseMetadata());
  step = applyJiraSearchResult(step.state, searchNone);
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60 * 60 * 1000;
  let approved;
  try {
    approved = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id });
  } finally {
    Date.now = realNow;
  }
  assert.equal(approved.required_action, null, "no Create after evidence expires before approval");
  assert.equal(approved.report.approval_status, "blocked");
  assert.match(approved.report.allowed_next_step, /Create 직전 재확인 실패/);
  console.log("passed: expired-metadata-blocks-create-at-approval");
}

// AC4: 400류 호출 전 거부는 분류 후 1회로 끝난다. 자동 재시도·두 번째 Create 없음.
{
  let step = begin(baseMetadata());
  step = applyJiraSearchResult(step.state, searchNone);
  step = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id });
  assert.equal(step.required_action.type, "jira.create_required");
  step = applyJiraCreateResult(step.state, { kind: "rejected_before_call", tool_call_count: 0, mutation_status: "not_started" });
  assert.equal(step.required_action, null, "no retry after a pre-call rejection");
  assert.equal(step.report.create_call_count, 0);
  assert.equal(step.report.automatic_retry, false);
  assert.equal(step.report.mutation_status, "0");
  console.log("passed: pre-call-400-rejection-stops-once");
}

// MINOR-1: 빈 fields({})는 증거가 아니다. Create 필드와 Priority 허용 옵션이 실제 모양이어야 통과한다.
{
  assertBlockedBeforeSearch(baseMetadata({ create_metadata: liveTaskMetadata({ fields: {} }) }),
    /증거 불충분/, "empty-fields-not-evidence");
  const noPriorityOptions = liveTaskMetadata();
  noPriorityOptions.fields.priority = { required: false, hasDefaultValue: true, defaultValue: { id: "3" }, schema: { type: "priority" } };
  assertBlockedBeforeSearch(baseMetadata({ create_metadata: noPriorityOptions }),
    /Priority 허용 옵션 증거 없음/, "priority-without-allowed-values");
  console.log("passed: empty-fields-and-missing-priority-options-blocked");
}

// MAJOR-1: 묶음(bundle) 경로도 같은 증거 규칙을 쓴다. 단건만 막으면 묶음으로 우회된다.
const bundleRun = (input) => handleJiraTicketBundleInput(input);
{
  const withoutEvidence = baseMetadata();
  delete withoutEvidence.create_metadata;
  const step = bundleRun({ event: "bundle_start", runtime: "codex", capabilities, runtime_evidence,
    items: [{ contract, metadata: withoutEvidence }] });
  assert.equal(step.required_action, null, "bundle without evidence: no Search action");
  assert.equal(step.report.search_attempted, false, "bundle without evidence: Search 0");
  assert.equal(step.report.create_call_count, 0, "bundle without evidence: Create 0");
  assert.match(JSON.stringify(step.report.item_problems), /실제 Jira Create Metadata 증거 없음/);
  console.log("passed: bundle-without-evidence-blocks-before-search");
}
{
  let step = bundleRun({ event: "bundle_start", runtime: "codex", capabilities, runtime_evidence,
    items: [{ contract, metadata: baseMetadata() }] });
  assert.equal(step.required_action.type, "jira.bundle_search_required");
  step = bundleRun({ event: "bundle_search_result", state: step.state,
    result: { tool_call_count: 1, results: [{ index: 0, status: "none" }] } });
  assert.equal(step.required_action.type, "bundle_preview_required");
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60 * 60 * 1000;
  let approved;
  try {
    approved = bundleRun({ event: "bundle_approval", state: step.state, approval: { status: "approved", preview_id: step.state.preview_id } });
  } finally {
    Date.now = realNow;
  }
  assert.equal(approved.required_action, null, "bundle: expired evidence at approval means no Create");
  assert.equal(approved.report.create_call_count, 0);
  assert.equal(approved.report.approval_status, "blocked");
  assert.match(approved.report.allowed_next_step, /Create 직전 재확인 실패/);
  console.log("passed: bundle-expired-evidence-blocks-create-at-approval");
}

console.log("RPL-569 create-metadata gate: all scenarios passed");
