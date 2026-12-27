#!/usr/bin/env node
// RPL-532: Epic은 E.1 Target 경로로만 만든다. 오프라인 테스트이며 Jira를 호출하지 않는다.
// 확인하는 것: 필수 Target 필드(10108·10109·10015)가 Preview와 Create 요청에 들어가는지, 값이 없으면 검색·Create 전에 막히는지,
// Legacy 분류 필드(10042~10044)가 전송되지 않는지, 요청 ID가 Description 머리말에 들어가는지, Area가 최소 입력이 아닌지.
import assert from "node:assert/strict";
import {
  CONTRACT_FIELDS, applyJiraIntentResult, applyJiraPreviewApproval, applyJiraSearchResult,
  beginJiraTicketCreateWorkflow, runJiraTicketCreateWorkflow, searchRequest,
} from "./lib/jira-ticket-create-workflow.mjs";

const contract = Object.fromEntries(CONTRACT_FIELDS.map((f) => [f, f === "Summary" ? "Epic target 생성 테스트" : `Verified ${f}`]));
const SITE = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
const CAPABILITY_IDS = ["jira.search", "jira.create", "jira.read", "jira.intent.persist", "jira.origin.persist"];
const CAPS = Object.fromEntries(CAPABILITY_IDS.map((id) => [id, { available: true, connection_verified: true }]));
const SEARCH_NONE = { status: "none", tool_call_count: 1 };
const REQUEST_ID = "epic-target-rpl532-0001";
const LEGACY_IDS = ["customfield_10042", "customfield_10043", "customfield_10044"];

// 실측 Epic Create 메타데이터(RPL-532 Owner 확인) 형태. Legacy 필드는 "필수 아님·기본값 없음"으로 둔 가상 응답이다.
// 실제 운영 Jira에서는 Legacy 필드가 Epic 메타데이터에 없다. 그 경우는 아래 blocked 테스트가 따로 막는다.
function epicConfig() {
  const now = Date.now();
  return {
    mode: "single_supervised", request_id: REQUEST_ID, ledger_ref: "fixtures/epic-target-ledger.json",
    readiness: { reader: true, board: true, automation: true, rollback: true, ledger: true },
    cutover: {
      status: "approved", approval_ref: "fixture-only-owner-approval", activation_ref: "fixture-only-g3-activation",
      effective_from: new Date(now - 3600_000).toISOString(), effective_to: new Date(now + 3600_000).toISOString(),
      request_time: new Date(now).toISOString(), rollback_ref: "fixture-only-rollback",
    },
    create_metadata: {
      source: "live_jira_create_metadata", project: "RPL", issue_type: "Epic", issue_type_id: "10007",
      observed_at: new Date(now - 300_000).toISOString(),
      fields: {
        customfield_10042: { required: false, hasDefaultValue: false },
        customfield_10043: { required: false, hasDefaultValue: false },
        customfield_10044: { required: false, hasDefaultValue: false },
        customfield_10015: { required: true, hasDefaultValue: false, schema: { type: "date" } },
        duedate: { required: false, hasDefaultValue: false, schema: { type: "date" } },
        customfield_10045: { required: true, hasDefaultValue: true, defaultValue: [{ accountId: "fixture-owner-account" }],
          schema: { type: "array", items: "user" } },
        customfield_10108: { required: true, hasDefaultValue: false,
          schema: { type: "option", custom: "com.atlassian.jira.plugin.system.customfieldtypes:select" },
          allowedValues: [{ id: "10027", value: "dev-harness" }] },
        customfield_10109: { required: true, hasDefaultValue: false,
          schema: { type: "option", custom: "com.atlassian.jira.plugin.system.customfieldtypes:select" },
          allowedValues: [{ id: "10028", value: "ai" }] },
        customfield_10110: { required: false, hasDefaultValue: false,
          schema: { type: "array", items: "option", custom: "com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes" },
          allowedValues: [{ id: "10038", value: "contract" }, { id: "10039", value: "regression" }] },
      },
    },
    selection: {
      product: { id: "10027", value: "dev-harness" },
      component: { id: "10028", value: "ai" },
      concerns: [{ id: "10038", value: "contract" }, { id: "10039", value: "regression" }],
    },
    supplemental_fields: { customfield_10015: "2030-01-01" },
  };
}

// Area는 넣지 않는다. Area가 최소 Create 입력이 아니라는 요구를 Epic 경로에서도 확인한다.
function baseMetadata(config) {
  return {
    project: "RPL", issue_type: "Epic", assignee: "Park", priority: "High", product: "Dev Harness",
    repository: "ranikun-labs/oh-my-ai", branch: "feat/RPL-532-epic-target-create", pr: null, current_head: "376f95c",
    target_create: config,
  };
}

function begin(config) {
  return beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata: baseMetadata(config), capabilities: CAPS, runtime_evidence: SITE });
}

// 검색·Create 호출 수를 세는 어댑터. 막힌 경로에서는 두 값이 모두 0이어야 한다.
// startDate는 Create 후 재조회가 돌려주는 시작일이다(기본은 승인된 값과 같다).
function countingAdapter({ startDate = "2030-01-01" } = {}) {
  const calls = { search: 0, create: 0, read: 0, persistIntent: 0, persistOrigin: 0, createRequests: [], readRequests: [] };
  return {
    calls,
    adapter: {
      runtime: "codex", capabilities: CAPS, runtime_evidence: SITE,
      async search() { calls.search += 1; return { tool_call_count: 1, ...SEARCH_NONE }; },
      async persistIntent(r) {
        calls.persistIntent += 1;
        return { status: "persisted", durable: true, tool_call_count: 1, create_request_id: r.create_request_id,
          ledger_ref: r.ledger_ref, created_new: true, approved_preview_id: r.approved_preview_id, activation_ref: r.activation_ref };
      },
      async create(r) {
        calls.create += 1;
        calls.createRequests.push(r);
        return { kind: "created", tool_call_count: 1, key: "RPL-900", url: "https://jira.example/browse/RPL-900",
          project: "RPL", summary: contract.Summary };
      },
      async read(request) {
        calls.read += 1;
        calls.readRequests.push(request);
        return { tool_call_count: 1, key: "RPL-900", issue_type_id: "10007",
          fields: { customfield_10108: { id: "10027" }, customfield_10109: { id: "10028" },
            customfield_10110: [{ id: "10038" }, { id: "10039" }], customfield_10015: startDate } };
      },
      async persistOrigin(r) {
        calls.persistOrigin += 1;
        return { tool_call_count: 1, status: "persisted", durable: true, issue_key: r.issue_key,
          create_request_id: r.create_request_id, ledger_ref: r.ledger_ref, phase: "create_ready",
          cutover_approval_ref: r.cutover_approval_ref, create_activation_ref: r.create_activation_ref,
          origin: "target_create", read_authority: "target", write_authority: "target" };
      },
    },
  };
}

function assertBlockedBeforeSearch(name, config, pattern) {
  const step = begin(config);
  assert.equal(step.required_action, null, `${name}: must stop before Search`);
  assert.equal(step.report.search_attempted, false, `${name}: Search must not run`);
  assert.equal(step.report.create_call_count, 0, `${name}: Create 0`);
  assert.equal(step.report.mutation_status, "0", `${name}: mutation 0`);
  assert.equal(step.report.create_attempted, false, `${name}: Create not attempted`);
  assert.match(step.report.allowed_next_step, pattern, `${name}: reason`);
  console.log(`PASS: ${name}`);
}

// 0) M-01: Epic에 target_create가 없으면 Search·Create 전에 막는다. Legacy나 다른 경로로 대신 진행하지 않는다.
// R2: 대소문자·앞뒤 공백 변형도 같은 Epic으로 막는다(정확한 이름 "Epic"·"에픽"도 포함).
for (const issueType of ["Epic", "에픽", "epic", "EPIC", " Epic ", " 에픽 "]) {
  const { target_create: omitted, ...noTargetMetadata } = baseMetadata(epicConfig());
  assert.equal(omitted !== undefined, true, "fixture carries target_create before removal");
  const adapter = countingAdapter();
  const noTarget = await runJiraTicketCreateWorkflow({ adapter: adapter.adapter, contract,
    metadata: { ...noTargetMetadata, issue_type: issueType }, approval: { current: true } });
  assert.equal(noTarget.search_attempted, false, `${JSON.stringify(issueType)} without Target: Search must not run`);
  assert.equal(noTarget.create_call_count, 0, `${JSON.stringify(issueType)} without Target: Create 0`);
  assert.equal(noTarget.mutation_status, "0", `${JSON.stringify(issueType)} without Target: mutation 0`);
  assert.deepEqual([adapter.calls.search, adapter.calls.create], [0, 0],
    `${JSON.stringify(issueType)} without Target makes no Jira calls`);
  assert.match(noTarget.allowed_next_step, /Legacy Create 우회 금지/, `${JSON.stringify(issueType)} names the Legacy bypass rule`);
}
console.log("PASS: epic-variants-without-target-blocked-before-search");

// 1) Preview: 필수 Target 필드와 요청 ID가 승인 대상 Snapshot에 포함된다.
let step = begin(epicConfig());
assert.equal(step.required_action?.type, "jira.search_required", "Epic without Area starts Search");
step = applyJiraSearchResult(step.state, SEARCH_NONE);
assert.equal(step.required_action?.type, "preview_required");
const previewTarget = step.state.preview.target_create;
for (const id of ["customfield_10108", "customfield_10109", "customfield_10015"]) {
  assert.equal(previewTarget.create_metadata.fields[id].required, true, `Preview carries required ${id}`);
}
assert.equal(previewTarget.selection.product.id, "10027", "Preview carries Product selection");
assert.equal(previewTarget.selection.component.id, "10028", "Preview carries Component selection");
assert.equal(previewTarget.supplemental_fields.customfield_10015, "2030-01-01", "Preview carries start date");
console.log("PASS: epic-preview-carries-required-target-fields-without-area");

// 2) 승인 뒤 Create 요청: Target 필드만 보내고 Legacy 필드는 보내지 않는다. 요청 ID는 Description 머리말에 있다.
step = applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id });
assert.equal(step.required_action?.type, "jira.intent_persist_required");
const storedAt = step.state.approved_snapshot.target_create;
step = applyJiraIntentResult(step.state, { status: "persisted", durable: true, tool_call_count: 1,
  create_request_id: storedAt.request_id, ledger_ref: storedAt.ledger_ref, created_new: true,
  approved_preview_id: step.state.preview_id, activation_ref: storedAt.cutover.activation_ref });
assert.equal(step.required_action?.type, "jira.create_required");
const createRequest = step.required_action.request;
assert.equal(createRequest.issue_type, "Epic", "Create request uses the Epic type");
assert.deepEqual(Object.keys(createRequest.fields).sort(),
  ["customfield_10015", "customfield_10108", "customfield_10109", "customfield_10110"], "Create request sends only Target fields");
for (const id of LEGACY_IDS) assert.equal(JSON.stringify(createRequest).includes(id), false, `Legacy ${id} is not sent`);
assert.ok(createRequest.description.includes(`Request ID: ${REQUEST_ID}`), "request ID is in the Description header");
assert.ok(createRequest.description.indexOf(`Request ID: ${REQUEST_ID}`) < createRequest.description.indexOf("## Summary"),
  "request ID appears before the 14-field contract");
assert.ok(createRequest.description.includes("Area: Not Verifiable"), "absent Area is recorded as Not Verifiable");
console.log("PASS: epic-create-request-has-target-fields-no-legacy-and-request-id-in-header");

// 3) 전체 실행: 검색 1회, Intent, Create 1회, 재조회, Origin까지 끝나면 검증 완료.
const full = countingAdapter();
const report = await runJiraTicketCreateWorkflow({ adapter: full.adapter, contract, metadata: baseMetadata(epicConfig()), approval: { current: true } });
assert.equal(report.verification_status, "verified", "Epic Target Create verified after read-back and Origin");
assert.equal(report.mutation_status, "applied");
assert.equal(report.actual_issue_key, "RPL-900");
assert.equal(report.create_call_count, 1, "exactly one Create call");
assert.deepEqual([full.calls.search, full.calls.create, full.calls.read, full.calls.persistOrigin], [1, 1, 1, 1]);
assert.equal(full.calls.readRequests[0].fields.includes("customfield_10015"), true, "Read-back requests the Epic start date");
console.log("PASS: epic-target-full-run-creates-once-and-reads-back");

// m-01: Read-back 시작일이 승인된 값과 다르면 Create 후 격리하고 자동 재시도하지 않는다.
const mismatchRead = countingAdapter({ startDate: "2030-02-02" });
const mismatched = await runJiraTicketCreateWorkflow({ adapter: mismatchRead.adapter, contract, metadata: baseMetadata(epicConfig()), approval: { current: true } });
assert.equal(mismatched.verification_status, "not_verifiable", "start date mismatch is not verified");
assert.equal(mismatched.mutation_status, "possibly_applied", "start date mismatch keeps possibly_applied");
assert.equal(mismatched.create_call_count, 1, "exactly one Create call before quarantine");
assert.equal(mismatchRead.calls.persistOrigin, 0, "no Origin registration after start date mismatch");
assert.equal(mismatched.automatic_retry, false, "no automatic retry");
console.log("PASS: epic-start-date-readback-mismatch-quarantined");

// 4) 값이 없거나 맞지 않으면 검색·Create 전에 막히고 Create는 0건이다.
const missingDate = epicConfig();
delete missingDate.supplemental_fields.customfield_10015;
assertBlockedBeforeSearch("epic-missing-start-date-blocks-before-search", missingDate, /필수 보조 Create 필드 값 누락/);

// m-01: Jira 기본값이 있어도 Epic 시작일을 계약에 명시하지 않으면 막는다.
const defaultedDate = epicConfig();
defaultedDate.create_metadata.fields.customfield_10015 = { required: true, hasDefaultValue: true,
  defaultValue: "2030-01-01", schema: { type: "date" } };
delete defaultedDate.supplemental_fields.customfield_10015;
assertBlockedBeforeSearch("epic-start-date-default-not-relied-on", defaultedDate, /기본값에 의존하지 않음/);

const invalidDate = epicConfig();
invalidDate.supplemental_fields.customfield_10015 = "2030-02-30";
assertBlockedBeforeSearch("epic-invalid-start-date-blocks", invalidDate, /보조 Create 필드 값·타입 불일치/);

const unknownProduct = epicConfig();
unknownProduct.selection.product = { id: "99999", value: "unknown" };
assertBlockedBeforeSearch("epic-unknown-product-option-blocks", unknownProduct, /옵션 ID\/값이 Jira Metadata와 불일치/);

const productNotRequired = epicConfig();
productNotRequired.create_metadata.fields.customfield_10108.required = false;
assertBlockedBeforeSearch("epic-product-not-required-blocks", productNotRequired, /Target 필수\/선택 계약 미검증/);

const legacyRequired = epicConfig();
legacyRequired.create_metadata.fields.customfield_10042.required = true;
assertBlockedBeforeSearch("epic-legacy-required-blocks", legacyRequired, /Legacy 필수\/기본값 해제 미검증/);

// 실측 Epic 메타데이터는 Legacy 필드가 없다. 현재 게이트는 Task에만 이 생략을 허용하므로 Epic은 막힌다.
// 생략을 허용하려면 Owner 승인된 유형별 계약이 필요하다(trusted gate 테스트와 같은 기준). 여기서 우회하지 않는다.
const legacyOmitted = epicConfig();
for (const id of LEGACY_IDS) delete legacyOmitted.create_metadata.fields[id];
assertBlockedBeforeSearch("epic-legacy-omitted-stays-blocked-until-type-contract", legacyOmitted, /Legacy 필수\/기본값 해제 미검증/);

const typeMismatch = epicConfig();
typeMismatch.create_metadata.issue_type_id = "10010";
assertBlockedBeforeSearch("epic-issue-type-id-mismatch-blocks", typeMismatch, /Jira Issue Type·실제 Create Metadata 불일치/);

const legacyInSupplemental = epicConfig();
legacyInSupplemental.supplemental_fields.customfield_10042 = "legacy-value";
assertBlockedBeforeSearch("epic-legacy-value-in-supplemental-blocks", legacyInSupplemental, /승인 외 보조 Create 필드/);

// 5) Create가 막히면 어댑터 호출도 0건이다(runner 경로에서 확인).
const blocked = countingAdapter();
const blockedReport = await runJiraTicketCreateWorkflow({ adapter: blocked.adapter, contract,
  metadata: baseMetadata(missingDate), approval: { current: true } });
assert.equal(blockedReport.create_call_count, 0);
assert.deepEqual([blocked.calls.search, blocked.calls.create, blocked.calls.persistIntent], [0, 0, 0],
  "blocked Epic makes no Search, Intent, or Create call");
console.log("PASS: epic-blocked-runner-makes-zero-jira-calls");

// 5-b) m-02: Area가 없음·공백·Not Verifiable이면 Description과 검색 지문이 같은 미확인 표기를 쓴다.
for (const area of [undefined, "", "   ", "Not Verifiable", "not verifiable"]) {
  const areaMeta = { project: "RPL", issue_type: "Task", assignee: "Park", priority: "High", product: "Dev Harness",
    repository: "ranikun-labs/oh-my-ai", branch: "feat/RPL-532-epic-target-create", area };
  const fingerprint = searchRequest(contract, areaMeta).contract_fingerprint_candidate;
  assert.ok(fingerprint.includes("|Not Verifiable|"), `fingerprint uses Not Verifiable for area ${JSON.stringify(area)}`);
}
const realArea = searchRequest(contract, { project: "RPL", issue_type: "Task", product: "Dev Harness", repository: "r", area: "Jira Workflow" })
  .contract_fingerprint_candidate;
assert.ok(realArea.includes("|Jira Workflow|"), "a supplied Area is kept in the fingerprint");
const blankAreaStep = await runJiraTicketCreateWorkflow({ adapter: countingAdapter().adapter, contract,
  metadata: { project: "RPL", issue_type: "Epic", assignee: "Park", priority: "High", product: "Dev Harness",
    repository: "r", area: "   ", target_create: epicConfig() }, approval: undefined });
assert.equal(blankAreaStep.search_attempted, true, "blank Area does not stop the Epic Target path");
console.log("PASS: area-unverifiable-normalized-in-fingerprint-and-blank-area-not-blocking");

// 6) 일반 Task 회귀: Area가 없어도 검색으로 진행한다(Area는 최소 입력이 아니다).
const task = beginJiraTicketCreateWorkflow({ runtime: "codex", contract, capabilities: CAPS, runtime_evidence: SITE,
  metadata: { project: "RPL", issue_type: "Task", assignee: "Park", priority: "High", product: "Dev Harness",
    repository: "ranikun-labs/oh-my-ai", create_metadata: { source: "live_jira_create_metadata", project: "RPL", issue_type: "Task", issue_type_id: "10010", observed_at: new Date().toISOString(), can_create: true, fields: { summary: { required: true }, project: { required: true }, issuetype: { required: true }, priority: { required: false, allowedValues: [{ id: "3", name: "High" }] } } } } });
assert.equal(task.required_action?.type, "jira.search_required", "ordinary Task without Area still searches");
// RPL-569: Target은 상위 create_metadata(priority 없음)의 영향을 받지 않는다. Priority는 기존대로 필수이고 요청에 실린다.
{
  const stray = { fields: { summary: { required: true } } };
  const start = (overrides) => beginJiraTicketCreateWorkflow({ runtime: "codex", contract, capabilities: CAPS, runtime_evidence: SITE,
    metadata: { ...baseMetadata(epicConfig()), create_metadata: stray, ...overrides } });
  assert.deepEqual(start({ priority: undefined }).report.missing_metadata, ["Priority"]);
  const searched = applyJiraSearchResult(start({}).state, SEARCH_NONE);
  assert.equal(searched.required_action.preview.priority, "High");
  assert.equal(Object.hasOwn(searched.required_action.preview, "priority_on_create_screen"), false);
  const approved = applyJiraPreviewApproval(searched.state, { status: "approved", preview_id: searched.state.preview_id });
  assert.equal(approved.required_action.request.create_request.priority, "High");
  console.log("PASS: target-ignores-unrelated-top-level-create-metadata");
}

console.log("PASS: ordinary-task-without-area-still-searches");
