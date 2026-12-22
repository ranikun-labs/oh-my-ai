#!/usr/bin/env node
// RPL-569: 실제 Jira Create Metadata 형태를 그대로 쓴 픽스처로 Legacy Create 게이트를 검증한다.
// - required + hasDefaultValue===true 필드(reporter 등)는 Jira가 채우므로 통과하고, Preview·승인 해시에 드러난다.
// - required + 기본값 없음 필드(Product·Component·시작 날짜)는 차단한다(값 추측 금지).
// - hasDefaultValue 누락·boolean 아님은 차단한다.
// - Create 화면에 없는 priority는 필수로 요구하지 않고 Create payload에 넣지 않는다.
// Search·Create 호출 수는 fake adapter가 아니라 상태기계의 required_action으로 센다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_FIELDS, applyJiraPreviewApproval, applyJiraSearchResult, beginJiraTicketCreateWorkflow,
} from "./lib/jira-ticket-create-workflow.mjs";

process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl569-default-ledger-"));

const contract = Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, field === "Summary" ? "RPL-569 default fixture" : `Verified ${field}`]));
const capabilities = {
  "jira.search": { available: true, connection_verified: true },
  "jira.create": { available: true, connection_verified: true },
};
const runtime_evidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
const searchNone = { status: "none", tool_call_count: 1 };

const base = (schema) => ({ schema: { type: schema } });
// 실제 관측 형태(RPL 작업 10010): reporter·customfield_10045는 필수이고 기본값이 있다. Product·Component는 필수·기본값 없음.
// priority는 Create 화면에 없다(fields에 키가 없다).
function taskFields(extra = {}) {
  return {
    summary: { required: true, hasDefaultValue: false, defaultValue: null, ...base("string") },
    project: { required: true, hasDefaultValue: false, defaultValue: null, ...base("project") },
    issuetype: { required: true, hasDefaultValue: false, defaultValue: null, ...base("issuetype") },
    description: { required: false, hasDefaultValue: false, defaultValue: null, ...base("string") },
    assignee: { required: false, hasDefaultValue: false, defaultValue: null, ...base("user") },
    labels: { required: false, hasDefaultValue: false, defaultValue: null, ...base("array") },
    reporter: { required: true, hasDefaultValue: true, defaultValue: { accountId: "auto" }, ...base("user") },
    customfield_10045: { required: true, hasDefaultValue: true, defaultValue: [{ accountId: "auto" }], schema: { type: "array", items: "user" } },
    ...extra,
  };
}
function liveMetadata(fields, overrides = {}) {
  return {
    source: "live_jira_create_metadata", project: "RPL", issue_type: "Task", issue_type_id: "10010",
    observed_at: new Date().toISOString(), can_create: true, fields, ...overrides,
  };
}
function baseMetadata(liveOverrides = {}, overrides = {}) {
  return {
    project: "RPL", issue_type: "Task", assignee: "Park", priority: "High", product: "Dev Harness",
    repository: "aixion1506/oh-my-ai", area: "Jira Workflow", branch: "fix/RPL-569-jira-default-required",
    pr: "#1", current_head: "abc1234", labels: ["jira-workflow"],
    create_metadata: liveMetadata(taskFields(), liveOverrides),
    ...overrides,
  };
}
const begin = (metadata) => beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata, capabilities, runtime_evidence });

function assertBlocked(metadata, pattern, label) {
  const step = begin(metadata);
  assert.equal(step.required_action, null, `${label}: Search 전 차단`);
  assert.equal(step.report.search_attempted, false, `${label}: Search 0`);
  assert.match(step.report.allowed_next_step, pattern, `${label}: 차단 사유에 필드명`);
  return step;
}

// 1) 기본값 있는 필수 필드(reporter·customfield_10045)는 통과하고 Preview·해시에 Jira 채움으로 드러난다.
let step = begin(baseMetadata());
assert.equal(step.required_action?.type, "jira.search_required", "기본값 있는 필수 필드는 차단하지 않는다");
step = applyJiraSearchResult(step.state, searchNone);
assert.ok(step.required_action?.type === "preview_required", "Preview까지 도달");
assert.deepEqual(step.required_action.preview.jira_filled_fields, ["customfield_10045", "reporter"], "Jira 채움 필드가 Preview에 보인다");
const previewWithFilled = step.state.preview_id;
const approved = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: previewWithFilled });
assert.equal(approved.required_action?.type, "jira.create_required", "승인 후 Create 1회 요청");
assert.deepEqual(approved.state.approved_snapshot.jira_filled_fields, ["customfield_10045", "reporter"], "승인 Snapshot에도 포함");
assert.equal(Object.hasOwn(approved.required_action.request, "reporter"), false, "Create payload에 reporter를 직접 싣지 않는다");

// 같은 내용에서 채움 필드 목록이 바뀌면 preview_id가 바뀐다(해시에 포함).
const noFilledStep = begin(baseMetadata({ fields: taskFields({ reporter: { required: false, hasDefaultValue: false, defaultValue: null, ...base("user") } }) }));
assert.ok(noFilledStep.required_action?.type === "jira.search_required", "기본값 필드 없는 변형도 진행");
const noFilledPreview = applyJiraSearchResult(noFilledStep.state, searchNone);
assert.notEqual(noFilledPreview.state.preview_id, previewWithFilled, "채움 필드 변경은 preview_id를 바꾼다");

// 2) 필수·기본값 없음 필드(Product 10108·Component 10109·시작 날짜 10015)는 여전히 차단하고 필드명을 알려준다.
assertBlocked(baseMetadata({ fields: taskFields({ customfield_10108: { required: true, hasDefaultValue: false, defaultValue: null, ...base("option") } }) }), /customfield_10108/, "Product 미지원");
assertBlocked(baseMetadata({ fields: taskFields({ customfield_10109: { required: true, hasDefaultValue: false, defaultValue: null, ...base("option") } }) }), /customfield_10109/, "Component 미지원");
assertBlocked(baseMetadata({ issue_type: "Feature", issue_type_id: "10009", fields: taskFields({ customfield_10015: { required: true, hasDefaultValue: false, defaultValue: null, ...base("date") } }) }, { issue_type: "Feature" }), /customfield_10015/, "기능 시작 날짜 미지원");

// 3) hasDefaultValue 누락·boolean 아님은 추측하지 않고 차단한다.
const missingDefault = taskFields({ reporter: { required: true, ...base("user") } });
assertBlocked(baseMetadata({ fields: missingDefault }), /reporter/, "hasDefaultValue 누락");
const stringDefault = taskFields({ reporter: { required: true, hasDefaultValue: "true", defaultValue: { accountId: "auto" }, ...base("user") } });
assertBlocked(baseMetadata({ fields: stringDefault }), /reporter/, "hasDefaultValue 문자열");

// 4) Create 화면에 priority가 없으면 Priority를 요구하지 않고 payload에 넣지 않는다. Preview에는 '없음'으로 드러난다.
const noPriorityFields = taskFields();
delete noPriorityFields.priority;
const priorityGone = begin(baseMetadata({ fields: noPriorityFields }, { priority: undefined }));
assert.equal(priorityGone.required_action?.type, "jira.search_required", "priority 없는 화면은 Priority를 요구하지 않는다");
const priorityGonePreview = applyJiraSearchResult(priorityGone.state, searchNone);
assert.equal(priorityGonePreview.required_action?.type, "preview_required", "priority 없는 화면도 Preview까지 도달");
assert.equal(priorityGonePreview.required_action.preview.priority, null, "Preview의 Priority는 없음(null)");
assert.equal(priorityGonePreview.required_action.preview.priority_on_create_screen, false, "Preview에 '이 화면에 없음' 표시");
const priorityGoneApproved = applyJiraPreviewApproval(priorityGonePreview.state, { status: "approved", preview_id: priorityGonePreview.state.preview_id });
assert.equal(Object.hasOwn(priorityGoneApproved.required_action.request, "priority"), false, "Create payload에 priority 없음");

console.log("OK: test-jira-ticket-create-jira-default");
