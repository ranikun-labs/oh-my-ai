#!/usr/bin/env node
// Jira Create 재현 테스트(2026-12-02 리뷰, 2건).
// (1) 이미 Create 허가에 쓰인 Preview 가 검색 결과 재처리로 다시 발행·승인되면 Jira Issue가 중복 생성된다.
//     상태 전이 자체를 막아야 하며, 정식 진입점(runtime entry)으로도 같은 판정이어야 한다.
// (2) 중복 검색은 상위 이슈(parent)를 비교해야 한다. 같은 제목이라도 다른 상위 아래의 이슈는 재사용 대상이 아니다.

import assert from "node:assert/strict";
import { CONTRACT_FIELDS } from "./lib/jira-ticket-create-workflow.mjs";
import { handleJiraTicketRuntimeInput } from "./lib/jira-ticket-runtime-entry.mjs";

const contract = Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, field === "Summary" ? "Duplicate guard ticket" : `Verified ${field}`]));
const metadata = { project: "RPL", issue_type: "Task", assignee: "Park", priority: "High", product: "Dev Harness", repository: "aixion1506/oh-my-ai", area: "Jira Workflow", branch: "feat/RPL-21", pr: "#75", current_head: "4a6f967" };
const capabilities = { "jira.search": { available: true, connection_verified: true }, "jira.create": { available: true, connection_verified: true } };
const runtime_evidence = { jira_site_origin: "https://jira.example", adapter: "codex" };
const searchNone = { status: "none", tool_call_count: 1 };
const handle = (input) => handleJiraTicketRuntimeInput(input);

// (1) 승인·Create까지 간 상태를 만든 뒤, 같은 상태로 검색 결과를 다시 넣거나 승인을 다시 보낸다.
let step = handle({ event: "start", runtime: "codex", contract, metadata, capabilities, runtime_evidence });
step = handle({ event: "search_result", state: step.state, result: searchNone });
assert.equal(step.required_action?.type, "preview_required", "fixture: preview is published");
step = handle({ event: "approval", state: step.state, approval: { status: "approved", preview_id: step.state.preview_id } });
assert.equal(step.required_action?.type, "jira.create_required", "fixture: first approval allows exactly one Create");
const consumed = step.state;
assert.equal(consumed.preview_status, "consumed", "fixture: approval marks the Preview consumed");

const reSearched = handle({ event: "search_result", state: consumed, result: searchNone });
assert.notEqual(reSearched.required_action?.type, "preview_required", "consumed Preview must not be republished by a search result");
const reApproved = handle({ event: "approval", state: reSearched.state, approval: { status: "approved", preview_id: consumed.preview_id } });
assert.notEqual(reApproved.required_action?.type, "jira.create_required", "consumed Preview must not be re-approved via runtime entry");
console.log("passed: consumed-preview-cannot-be-republished-or-reapproved");

// (2) 상위 이슈(parent)를 검색 요청·지문·결과 판정에 모두 반영한다.
const subMetadata = { ...metadata, parent: "RPL-10" };
step = handle({ event: "start", runtime: "codex", contract, metadata: subMetadata, capabilities, runtime_evidence });
assert.equal(step.required_action?.type, "jira.search_required");
assert.equal(step.required_action.request.parent, "RPL-10", "duplicate search request must carry the parent");
assert.match(step.required_action.request.contract_fingerprint_candidate, /RPL-10/, "duplicate fingerprint must include the parent");

const sameTitleOtherParent = handle({ event: "search_result", state: step.state, result: { status: "exact_duplicate", tool_call_count: 1, issue: { key: "RPL-77", parent: "RPL-99" } } });
assert.notEqual(sameTitleOtherParent.report.duplicate_status, "exact", "same title under another parent must not be reused as exact duplicate");
assert.equal(sameTitleOtherParent.required_action, null, "same title under another parent must not produce a Preview or Create request");
assert.equal(sameTitleOtherParent.report.approval_status, "decision_required", "parent mismatch is a human decision, not automatic reuse");

const exactSameParent = handle({ event: "search_result", state: step.state, result: { status: "exact_duplicate", tool_call_count: 1, issue: { key: "RPL-77", parent: "RPL-10" } } });
assert.equal(exactSameParent.report.duplicate_status, "exact", "same title under the same parent is an exact duplicate");

const exactWithoutParent = handle({ event: "search_result", state: step.state, result: { status: "exact_duplicate", tool_call_count: 1, issue: { key: "RPL-78" } } });
assert.notEqual(exactWithoutParent.report.duplicate_status, "exact", "missing parent evidence must not count as the same parent");
console.log("passed: duplicate-detection-compares-parent");

console.log("jira-ticket duplicate guard regression passed");
