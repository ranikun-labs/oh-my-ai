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
  CONTRACT_FIELDS, applyJiraPreviewApproval, applyJiraSearchResult, beginJiraTicketCreateWorkflow, runJiraTicketCreateWorkflow,
} from "./lib/jira-ticket-create-workflow.mjs";
import { handleJiraTicketBundleInput } from "./lib/jira-ticket-bundle.mjs";

process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl569-default-ledger-"));
process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl569-task83-ledger-"));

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

// 항목별로 실패를 모아 한 번에 보여준다.
const failures = [];
function check(name, run) {
  const fail = (error) => { failures.push(name); console.error(`FAIL: ${name} — ${String(error.message).split("\n")[0]}`); };
  try {
    const result = run();
    if (typeof result?.then === "function") return result.then(() => console.log(`PASS: ${name}`), fail);
    console.log(`PASS: ${name}`);
  } catch (error) { fail(error); }
}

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

// 같은 state(같은 attempt_id)에서 메타데이터만 바뀌면 옛 승인은 거부된다. 바꾸지 않은 대조군은 위에서 통과했다.
const changedStep = applyJiraSearchResult(begin(baseMetadata()).state, searchNone);
const oldPreviewId = changedStep.state.preview_id;
changedStep.state.metadata.create_metadata.fields.reporter = { required: false, hasDefaultValue: false, ...base("user") };
const staleApproval = applyJiraPreviewApproval(changedStep.state, { status: "approved", preview_id: oldPreviewId });
assert.equal(staleApproval.required_action, null, "메타데이터가 바뀌면 옛 승인으로 Create하지 않는다");
assert.equal(staleApproval.report.approval_status, "stale_or_missing");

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

// 5) hasDefaultValue=true인데 defaultValue 키가 있고 비어 있으면 차단한다. 키가 없으면 통과한다(실제 reporter 형태).
const EMPTY_DEFAULTS = [null, "", []];
for (const empty of EMPTY_DEFAULTS)
  check(`Legacy 빈 기본값 ${JSON.stringify(empty)} 차단`, () => assertBlocked(baseMetadata({ fields: taskFields({ reporter: { required: true, hasDefaultValue: true, defaultValue: empty, ...base("user") } }) }), /reporter/, "빈 기본값"));
check("Legacy defaultValue 키 없음 통과", () => assert.equal(
  begin(baseMetadata({ fields: taskFields({ reporter: { required: true, hasDefaultValue: true, ...base("user") } }) })).required_action?.type, "jira.search_required"));

// 6) §8.3: 실제 관측한 RPL 작업 형태(priority·assignee·labels가 화면에 없음).
const task83Fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/task-83-path-fixtures.json", import.meta.url), "utf8"));
let seq = 0;
function observedTask83(fieldOverrides = {}, overrides = {}) {
  const task_83 = structuredClone(task83Fixture.base_task_83);
  task_83.request_id = `rpl569-observed-${process.pid}-${++seq}`;
  task_83.create_metadata.observed_at = new Date().toISOString();
  task_83.create_metadata.fields = { ...structuredClone(task83Fixture.observed_task_fields), ...fieldOverrides };
  const metadata = { ...structuredClone(task83Fixture.base_metadata), task_83, ...overrides };
  if (metadata.priority === undefined) delete metadata.priority;
  return metadata;
}
const caps83 = { ...capabilities, "jira.read": { available: true, connection_verified: true } };
const begin83 = (metadata) => beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata, capabilities: caps83, runtime_evidence });
const OFF_SCREEN = ["assignee", "labels", "priority"];
const strayMetadata = liveMetadata(taskFields({ priority: { required: true, hasDefaultValue: false, allowedValues: [{ id: "3", name: "High" }] } }));
const assertPriorityless = (step) => {
  assert.equal(step.required_action?.type, "jira.search_required", JSON.stringify(step.report.missing_metadata ?? step.report.allowed_next_step));
  const shown = applyJiraSearchResult(step.state, searchNone);
  assert.equal(shown.required_action?.type, "preview_required");
  assert.equal(shown.required_action.preview.priority, null, "Preview Priority는 null");
  assert.deepEqual(shown.required_action.preview.jira_filled_fields, ["customfield_10045", "reporter"]);
  assert.deepEqual(shown.required_action.preview.fields_not_on_create_screen, OFF_SCREEN, "보내지 않는 필드를 승인자가 본다");
  const done = applyJiraPreviewApproval(shown.state, { status: "approved", preview_id: shown.state.preview_id });
  assert.equal(done.required_action?.type, "jira.create_required");
  for (const field of OFF_SCREEN) assert.equal(Object.hasOwn(done.required_action.request, field), false, `요청에 ${field} 없음`);
};
check("§8.3 priority 미입력 통과", () => assertPriorityless(begin83(observedTask83({}, { priority: undefined }))));
check("§8.3 priority를 줘도 요청에 없음", () => assertPriorityless(begin83(observedTask83())));
check("§8.3 상위 create_metadata(priority 있음) 영향 없음", () =>
  assertPriorityless(begin83(observedTask83({}, { priority: undefined, create_metadata: strayMetadata }))));
check("§8.3 화면에 priority가 있으면 상위 create_metadata(priority 없음)와 무관하게 요구", () => {
  const step = begin83(observedTask83({ priority: strayMetadata.fields.priority }, { priority: undefined, create_metadata: liveMetadata(taskFields()) }));
  assert.equal(step.required_action, null);
  assert.deepEqual(step.report.missing_metadata, ["Priority"]);
});
for (const empty of EMPTY_DEFAULTS) check(`§8.3 빈 기본값 ${JSON.stringify(empty)} 차단`, () => {
  const step = begin83(observedTask83({ reporter: { required: true, hasDefaultValue: true, defaultValue: empty, ...base("user") } }));
  assert.equal(step.required_action, null);
  assert.match(step.report.allowed_next_step, /reporter/);
});
await check("§8.3 종단: search→preview→승인→create→재조회", async () => {
  const calls = [];
  let request;
  const report = await runJiraTicketCreateWorkflow({
    contract, metadata: observedTask83({}, { priority: undefined }), approval: { status: "approved", current: true },
    adapter: {
      runtime: "codex", capabilities: caps83, runtime_evidence,
      async search() { calls.push("search"); return searchNone; },
      async create(input) { calls.push("create"); request = input; return { tool_call_count: 1, ...task83Fixture.create_ok, summary: contract.Summary }; },
      async read() { calls.push("read"); return { tool_call_count: 1, ...task83Fixture.read_ok }; },
    },
  });
  assert.deepEqual(calls, ["search", "create", "read"]);
  assert.equal(report.verification_status, "verified");
  assert.equal(report.task_83_status, "created_and_read_back");
  // 요청의 모든 필드가 실제 Create 화면에 있어야 한다.
  const sent = [...Object.keys(request).filter((key) => key !== "fields").map((key) => (["issue_type", "issue_type_id"].includes(key) ? "issuetype" : key)), ...Object.keys(request.fields)];
  assert.deepEqual(sent.filter((id) => !Object.hasOwn(task83Fixture.observed_task_fields, id)), [], "화면에 없는 필드를 보내지 않는다");
});

// 7) Legacy·묶음: 실제 관측한 작업 화면은 Product·Component가 필수라 이 경로로 만들 수 없다(§8.3·유형별 활성화 계약 우회 금지).
// 버그·리서치의 실제 Create 화면은 아직 조회하지 않았다. 작업과 같은 형태라고 가정한다.
const PRODUCT = "customfield_10108", COMPONENT = "customfield_10109";
const OPTIONS = { [PRODUCT]: { id: "10001", value: "Dev Harness" }, [COMPONENT]: { id: "10101", value: "Jira Workflow" } };
const TYPE_IDS = { Task: "10010", Bug: "10012", Research: "10013" };
const observedFields = () => structuredClone(task83Fixture.observed_task_fields);
const legacyObserved = (type, overrides = {}) => ({
  ...structuredClone(task83Fixture.base_metadata), issue_type: type,
  create_metadata: liveMetadata(observedFields(), { issue_type: type, issue_type_id: TYPE_IDS[type] }), ...overrides,
});
// 가상의 화면: Product·Component가 필수가 아닌 Legacy 화면. 실제 RPL 작업 화면이 아니며, 공통 동작(화면에 없는 필드·400)만 확인한다.
function legacyHypothetical(type) {
  const metadata = legacyObserved(type);
  delete metadata.create_metadata.fields[PRODUCT];
  delete metadata.create_metadata.fields[COMPONENT];
  return metadata;
}
const goodCreate = { tool_call_count: 1, ...task83Fixture.create_ok, summary: contract.Summary };
async function runLegacy(metadata, create = async () => goodCreate) {
  const calls = { search: 0, create: 0, requests: [] };
  const report = await runJiraTicketCreateWorkflow({ contract, metadata, approval: { status: "approved", current: true }, adapter: {
    runtime: "codex", capabilities, runtime_evidence,
    async search() { calls.search++; return searchNone; },
    async create(request) { calls.create++; calls.requests.push(request); return create(); },
  } });
  return { report, calls };
}
for (const [type, typeId] of Object.entries(TYPE_IDS)) {
  await check(`가상 Legacy 화면 ${type}: 유형 ID 전송, 화면에 없는 필드 제외·보고`, async () => {
    const { report, calls } = await runLegacy(legacyHypothetical(type));
    assert.equal(calls.create, 1, report.allowed_next_step);
    assert.equal(report.verification_status, "verified");
    const request = calls.requests[0];
    assert.equal(request.issue_type_id, typeId);
    assert.equal(Object.hasOwn(request, "fields"), false);
    for (const field of OFF_SCREEN) assert.equal(Object.hasOwn(request, field), false, `요청에 ${field} 없음`);
    assert.deepEqual(report.fields_not_sent, OFF_SCREEN, "빠진 입력을 최종 결과에 알린다");
  });
}
await check("§8.3 최종 결과에도 보내지 않은 입력 표시", async () => {
  const report = await runJiraTicketCreateWorkflow({ contract, metadata: observedTask83({}, { priority: undefined }), approval: { status: "approved", current: true },
    adapter: { runtime: "codex", capabilities: caps83, runtime_evidence, search: async () => searchNone, create: async () => goodCreate,
      read: async () => ({ tool_call_count: 1, ...task83Fixture.read_ok }) } });
  assert.equal(report.task_83_status, "created_and_read_back");
  assert.deepEqual(report.fields_not_sent, ["assignee", "labels"], "넣지 않은 priority는 제외");
});

// AC3: 승인 뒤 유형 ID가 바뀌면 거부하고, §8.3 요청에도 승인된 유형 ID를 싣는다.
check("승인 뒤 유형 ID 변경 거부", () => {
  const shown = applyJiraSearchResult(begin(legacyHypothetical("Bug")).state, searchNone);
  assert.equal(shown.required_action.preview.create_metadata.issue_type_id, "10012");
  shown.state.metadata.create_metadata.issue_type_id = "10010";
  const step = applyJiraPreviewApproval(shown.state, { status: "approved", preview_id: shown.state.preview_id });
  assert.equal(step.required_action, null);
  assert.equal(step.report.approval_status, "stale_or_missing");
});
check("§8.3 요청에 승인된 유형 ID 포함", () => {
  const shown = applyJiraSearchResult(begin83(observedTask83()).state, searchNone);
  const step = applyJiraPreviewApproval(shown.state, { status: "approved", preview_id: shown.state.preview_id });
  assert.equal(step.required_action.request.issue_type_id, "10010");
});
check("§8.3 표시용 Product와 실제 옵션이 다르면 차단", () => {
  const step = begin83(observedTask83({}, { product: "Carelog" }));
  assert.equal(step.required_action, null);
  assert.match(step.report.allowed_next_step, /Product/);
});

// Legacy·묶음에 Product·Component를 넣어 §8.3·유형별 활성화 계약을 우회할 수 없다. Search 0.
const bundleStart = (metadata) => handleJiraTicketBundleInput({ event: "bundle_start", runtime: "codex", capabilities, runtime_evidence, items: [{ contract, metadata }] });
for (const type of Object.keys(TYPE_IDS)) for (const withInput of [true, false]) {
  const name = `${type} Product·Component ${withInput ? "입력" : "미입력"}`;
  const pattern = type === "Task" ? /§8\.3/ : /유형별 활성화 필요\(Owner 결정\)/;
  const metadata = () => legacyObserved(type, withInput ? { create_fields: structuredClone(OPTIONS) } : {});
  check(`Legacy 차단: ${name}`, () => assertBlocked(metadata(), pattern, name));
  check(`묶음 차단: ${name}`, () => {
    const step = bundleStart(metadata());
    assert.equal(step.required_action, null);
    assert.equal(step.report.search_attempted, false);
    assert.match(step.report.item_problems[0].reason, pattern);
  });
}
check("Product가 필수가 아닌 화면에서도 create_fields 입력은 차단", () =>
  assertBlocked({ ...legacyHypothetical("Bug"), create_fields: OPTIONS }, /create_fields/, "create_fields"));
check("§8.3에 create_fields를 섞으면 차단", () => {
  const step = begin83(observedTask83({}, { create_fields: OPTIONS }));
  assert.equal(step.required_action, null);
  assert.match(step.report.allowed_next_step, /create_fields/);
});

// hasDefaultValue 키가 없는 응답은 기본값 유무를 추측하지 않고 Search 전에 막는다.
const withoutDefaultInfo = (fields) => Object.fromEntries(Object.entries(fields).map(([id, { hasDefaultValue, ...field }]) => [id, field]));
check("hasDefaultValue 없는 응답: §8.3 Search 전 차단", () => {
  const step = begin83(observedTask83(withoutDefaultInfo(observedFields())));
  assert.equal(step.required_action, null);
  assert.equal(step.report.search_attempted, false);
});
check("hasDefaultValue 없는 응답: Legacy Search 전 차단", () => {
  const metadata = legacyHypothetical("Bug");
  metadata.create_metadata.fields = withoutDefaultInfo(metadata.create_metadata.fields);
  assertBlocked(metadata, /hasDefaultValue/, "hasDefaultValue 없음");
});

// AC4: Create가 호출된 뒤 돌아온 400은 원인을 분류하고 1회에서 멈춘다. 변경 0으로 단정하지 않는다.
for (const [message, category] of [["Product is required.", "required_field_missing"],
  ["Field 'x' cannot be set. It is not on the appropriate screen, or unknown.", "field_not_on_screen"],
  ["Option id 'x' is not valid", "invalid_field_value"]]) {
  await check(`Create 400 분류: ${category}, 재시도 없음`, async () => {
    const { report, calls } = await runLegacy(legacyHypothetical("Task"), async () => {
      throw Object.assign(new Error("Bad Request"), { http_status: 400, field_errors: { [PRODUCT]: message } });
    });
    assert.equal(calls.create, 1);
    assert.deepEqual(report.create_failure, { http_status: 400, categories: [category], fields: { [PRODUCT]: category } });
    assert.equal(report.automatic_retry, false);
    assert.equal(report.create_call_count, 1);
    assert.equal(report.mutation_status, "possibly_applied");
    assert.equal(report.verification_status, "not_verifiable");
    assert.equal(JSON.stringify(report).includes(message), false, "응답 원문은 보고에 싣지 않는다");
  });
}
await check("Create 400 필드 정보 없음은 unclassified", async () => {
  const { report, calls } = await runLegacy(legacyHypothetical("Task"), async () => ({ kind: "http_error", http_status: 400, tool_call_count: 1 }));
  assert.equal(calls.create, 1);
  assert.deepEqual(report.create_failure, { http_status: 400, categories: ["unclassified"], fields: {} });
});

// 묶음: Legacy와 같은 검사를 쓴다. Epic은 묶음에서도 막는다.
const bundleCreate = () => {
  let step = bundleStart(legacyHypothetical("Bug"));
  assert.equal(step.required_action?.type, "jira.bundle_search_required", JSON.stringify(step.report.item_problems));
  step = handleJiraTicketBundleInput({ event: "bundle_search_result", state: step.state, result: { tool_call_count: 1, results: [{ index: 0, status: "none" }] } });
  return handleJiraTicketBundleInput({ event: "bundle_approval", state: step.state, approval: { status: "approved", preview_id: step.state.preview_id } });
};
check("가상 화면 묶음: 유형 ID 전송, 보내지 않은 필드 보고", () => {
  let step = bundleCreate();
  assert.equal(step.required_action.request.issue_type_id, "10012");
  step = handleJiraTicketBundleInput({ event: "bundle_create_result", state: step.state, result: goodCreate });
  assert.equal(step.report.items[0].status, "created");
  assert.deepEqual(step.report.items[0].fields_not_sent, OFF_SCREEN);
});
check("묶음 Create 400 분류", () => {
  const step = handleJiraTicketBundleInput({ event: "bundle_create_result", state: bundleCreate().state,
    result: { kind: "http_error", http_status: 400, tool_call_count: 1, field_errors: { [PRODUCT]: "Product is required." } } });
  assert.equal(step.required_action, null);
  assert.deepEqual(step.report.items[0].create_failure.categories, ["required_field_missing"]);
});
check("묶음 Epic 차단", () => {
  const metadata = { ...legacyHypothetical("Task"), issue_type: "Epic" };
  Object.assign(metadata.create_metadata, { issue_type: "Epic", issue_type_id: "10007" });
  const step = bundleStart(metadata);
  assert.equal(step.required_action, null);
  assert.match(JSON.stringify(step.report.item_problems), /Epic/);
});

if (failures.length) { console.error(`FAILED ${failures.length}: ${failures.join(" / ")}`); process.exit(1); }
console.log("OK: test-jira-ticket-create-jira-default");
