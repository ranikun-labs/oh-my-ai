#!/usr/bin/env node
// Jira Create 재현 테스트(2026-12-02 리뷰, 2건).
// (1) 이미 Create 허가에 쓰인 Preview 가 검색 결과 재처리로 다시 발행·승인되면 Jira Issue가 중복 생성된다.
//     상태 전이 자체를 막아야 하며, 정식 진입점(runtime entry)으로도 같은 판정이어야 한다.
// (2) 중복 검색은 상위 이슈(parent)를 비교해야 한다. 같은 제목이라도 다른 상위 아래의 이슈는 재사용 대상이 아니다.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_FIELDS } from "./lib/jira-ticket-create-workflow.mjs";
import { handleJiraTicketRuntimeInput } from "./lib/jira-ticket-runtime-entry.mjs";

// 레거시 소비 원장을 테스트 전용 임시 디렉터리로 돌린다(사용자 state 디렉터리에 기록하지 않음).
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR ??= mkdtempSync(join(tmpdir(), "jira-preview-ledger-"));

const contract = Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, field === "Summary" ? "Duplicate guard ticket" : `Verified ${field}`]));
// RPL-569: Legacy 경로는 실제 Create Metadata 증거가 있어야 Search를 한다. 아래는 데이터(증거)만 추가했고 단언은 바꾸지 않았다.
const metadata = { create_metadata: { source: "live_jira_create_metadata", project: "RPL", issue_type: "Task", issue_type_id: "10010", observed_at: new Date().toISOString(), can_create: true, fields: { summary: { required: true }, project: { required: true }, issuetype: { required: true }, priority: { required: false, allowedValues: [{ id: "3", name: "High" }] } } }, project: "RPL", issue_type: "Task", assignee: "Park", priority: "High", product: "Dev Harness", repository: "aixion1506/oh-my-ai", area: "Jira Workflow", branch: "feat/RPL-21", pr: "#75", current_head: "4a6f967" };
const capabilities = { "jira.search": { available: true, connection_verified: true }, "jira.create": { available: true, connection_verified: true } };
const runtime_evidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource", adapter: "codex" };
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

// (3) 회귀(MAJOR): 최상위 요청(상위 없음)에서 검색 결과의 상위 이슈가 "미확인"(parent 필드 없음)이면 exact가 아니다.
// 기존 구현은 미확인을 null(확인된 최상위)로 취급해 같은 제목이면 바로 재사용(exact)으로 판정했다.
const topMetadata = { ...metadata };
step = handle({ event: "start", runtime: "codex", contract, metadata: topMetadata, capabilities, runtime_evidence });
assert.equal(step.required_action?.type, "jira.search_required", "fixture: top-level request searches first");
const unverifiedTopParent = handle({ event: "search_result", state: step.state, result: { status: "exact_duplicate", tool_call_count: 1, issue: { key: "RPL-79" } } });
assert.notEqual(unverifiedTopParent.report.duplicate_status, "exact", "unverified parent of a same-title issue must not count as a verified top-level match");
assert.equal(unverifiedTopParent.required_action, null, "unverified parent must not produce a Preview or Create request");
assert.equal(unverifiedTopParent.report.approval_status, "decision_required", "unverified parent is a human decision, not automatic reuse");

// 확인된 최상위(parent: null 명시)는 같은 제목이면 재사용 후보가 된다.
step = handle({ event: "start", runtime: "codex", contract, metadata: topMetadata, capabilities, runtime_evidence });
const verifiedTopParent = handle({ event: "search_result", state: step.state, result: { status: "exact_duplicate", tool_call_count: 1, issue: { key: "RPL-80", parent: null } } });
assert.equal(verifiedTopParent.report.duplicate_status, "exact", "a verified top-level parent (explicit null) with the same title is an exact duplicate");
console.log("passed: unverified-top-level-parent-is-not-exact");

console.log("jira-ticket duplicate guard regression passed");
