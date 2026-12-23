#!/usr/bin/env node
// RPL-225 §8.3-X 버그 자동 생성 오프라인 시험. 원격 Jira를 부르지 않는다.
// 확인하는 것: 유형별 발효 근거, 상시 범위, 시작일·담당자·보고자, 본문 3항목, Create 1회, 재조회 비교.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as workflow from "./lib/jira-ticket-create-workflow.mjs";
import { handleJiraTicketRuntimeInput } from "./lib/jira-ticket-runtime-entry.mjs";

const { CONTRACT_FIELDS, runJiraTicketCreateWorkflow } = workflow;
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-bug-preview-"));
const LEDGER = fs.mkdtempSync(path.join(os.tmpdir(), "rpl225-bug-request-"));
process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = LEDGER;

const fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/task-83-path-fixtures.json", import.meta.url), "utf8"));
const contract = Object.fromEntries(CONTRACT_FIELDS.map((f) => [f, f === "Summary" ? "§8.3-X 버그 경로 시험" : `Verified ${f}`]));
const SITE = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
const ok = { available: true, connection_verified: true };
const CAPS = { "jira.search": ok, "jira.create": ok, "jira.read": ok };
const REF = "DEC-195";
const ASSIGNEE = "000000:fixture-assignee-1", LOGIN = "000000:fixture-login-0001";
const START = "customfield_10015", PEOPLE = "customfield_10045";
const AUTHORITY = { kind: "standing_scope", authority_ref: REF, requester: "Owner", project: "RPL", issue_type: "Bug", action: "create",
  scope: "RPL Bug 신규 생성", revocation: "Jira 코멘트로 철회" };
const REPORT = { current_behavior: "저장하면 빈 화면이 나온다", expected_behavior: "저장한 내용이 보인다", reproduction: "제목을 비우고 저장한다" };
const FROM = "2026-12-23T15:36:51+09:00", RECORDED = "2026-12-23T06:58:42Z";

// 시험 시각을 고정한다. 자정과 발효 전후를 실제 날짜와 무관하게 확인한다.
const realNow = Date.now;
let clock = Date.parse("2026-12-24T03:00:00Z");
Date.now = () => clock;
const iso = () => new Date(clock).toISOString();
const at = (time, run) => { const before = clock; clock = Date.parse(time); try { return run(); } finally { clock = before; } };

function effective() {
  return { issue_type: "Bug", status: "effective", extension_types: ["Bug"], effective_from: FROM, activation_record_pr: 182,
    record_pr: { number: 182, base: "main", merged: true, merged_at: RECORDED, merge_commit_sha: "098b1550bd89a8f106777c9d3c07291209405cdc" },
    source_ref: { docs_main_sha: "098b1550bd89a8f106777c9d3c07291209405cdc", path: "docs/governance/jira-field-taxonomy.md" }, observed_at: iso() };
}
let seq = 0;
// 2026-12-23에 본 버그 생성 화면 모양: 시작일·담당자·보고자 필수, 기본값 키 없음, 예전 분류 필드 없음.
function build(mutate = () => {}) {
  const t = structuredClone(fixture.base_task_83), base = t.create_metadata.fields;
  const option = (id) => ({ required: true, schema: { type: "option" }, allowedValues: base[id].allowedValues });
  t.effective = effective();
  t.request_id = `rpl225-bug-${process.pid}-${++seq}`;
  Object.assign(t, { authority_kind: "standing_scope", authority_ref: REF, assignee_account_id: ASSIGNEE, assignee_basis: "user_specified",
    assignee_lookup: { source: "live_jira_user_lookup", account_ids: [ASSIGNEE] }, reporter_account_id: LOGIN });
  t.create_metadata = { source: "live_jira_create_metadata", observed_at: iso(), project: "RPL", issue_type: "Bug", issue_type_id: "10012", can_create: true,
    fields: {
      summary: { required: true, schema: { type: "string" } }, project: { required: true, schema: { type: "project" } },
      issuetype: { required: true, schema: { type: "issuetype" } }, reporter: { required: true, schema: { type: "user" } },
      [PEOPLE]: { required: true, schema: { type: "array", items: "user" } }, [START]: { required: true, schema: { type: "date" } },
      customfield_10108: option("customfield_10108"), customfield_10109: option("customfield_10109"),
      customfield_10110: { required: false, schema: { type: "array", items: "option" }, allowedValues: base.customfield_10110.allowedValues },
    } };
  const metadata = { ...structuredClone(fixture.base_metadata), issue_type: "Bug", task_83: t, bug_report: { ...REPORT } };
  mutate(t, metadata);
  return metadata;
}
const start = (metadata, { level = "report", authority = AUTHORITY, configuredLevel = "delegate", extra = {} } = {}) =>
  handleJiraTicketRuntimeInput({ event: "start", runtime: "claude", contract, metadata, capabilities: CAPS, runtime_evidence: SITE,
    approval_level: level, authority, ...extra }, { configuredLevel });
const send = (event, state, result, configuredLevel = "delegate") => handleJiraTicketRuntimeInput({ event, state, result }, { configuredLevel });
const NONE = { status: "none", tool_call_count: 1 };
const isCreate = (step) => step.required_action?.type === "jira.create_required";
const CREATED = { ...fixture.create_ok, summary: contract.Summary, tool_call_count: 1 };
const read = (date, change = () => {}) => {
  const result = { tool_call_count: 1, key: "RPL-901", issue_type_id: "10012",
    fields: { ...structuredClone(fixture.read_ok.fields), [PEOPLE]: [{ accountId: ASSIGNEE }], reporter: { accountId: LOGIN }, [START]: date } };
  change(result);
  return result;
};
function blocked(label, metadata, pattern, options) {
  const step = start(metadata, options);
  assert.equal(step.required_action, null, `${label}: Search 전에 막는다`);
  assert.equal(step.report.search_attempted, false, label);
  assert.equal(step.report.create_call_count, 0, label);
  assert.match(step.report.allowed_next_step, pattern, label);
}
const pass = (name) => console.log(`PASS: ${name}`);

// 1. 정상: 상시 범위로 승인 왕복 없이 Create 1회, 저장값까지 비교해야 완료다.
{
  const metadata = build(), original = structuredClone(metadata);
  let step = start(metadata);
  assert.equal(step.required_action?.type, "jira.search_required", step.report.allowed_next_step);
  assert.deepEqual(metadata, original, "입력 객체를 바꾸지 않는다");
  step = send("search_result", JSON.parse(JSON.stringify(step.state)), NONE);
  assert.ok(isCreate(step), step.report.allowed_next_step);
  const request = step.required_action.request;
  assert.equal(request.issue_type_id, "10012");
  assert.deepEqual(request.fields, { customfield_10108: { id: "10001" }, customfield_10109: { id: "10101" }, customfield_10110: [{ id: "20001" }],
    [PEOPLE]: [{ id: ASSIGNEE }], [START]: "2026-12-24" });
  assert.ok(!JSON.stringify(request).includes(LOGIN), "보고자는 보내지 않는다");
  for (const text of ["### 현재 동작", "### 기대 동작", "### 재현 조건", ...Object.values(REPORT), "Start Date: 2026-12-24 (등록 요청일)"])
    assert.ok(request.description.includes(text), text);
  assert.deepEqual(step.report.bug_fields.start_date, { value: "2026-12-24", basis: "등록 요청일" });
  assert.equal(step.report.authority_ref, REF);
  step = send("create_result", step.state, CREATED);
  assert.deepEqual(new Set(step.required_action.request.fields),
    new Set(["issuetype", "customfield_10108", "customfield_10109", "customfield_10110", PEOPLE, "reporter", START]));
  assert.equal(step.report.mutation_status, "possibly_applied", "재조회 전에는 완료가 아니다");
  step = send("read_result", step.state, read("2026-12-24"));
  assert.equal(step.report.verification_status, "verified");
  assert.equal(step.report.create_call_count, 1);
  pass("bug-standing-create-once-read-back");
}

// 2. 발효 근거: 없음·제안·정지·미래·기록 PR 미확인은 생성 0.
{
  const rows = {
    "없음": (t) => { delete t.effective; }, "제안": (t) => { t.effective.status = "proposed"; }, "정지": (t) => { t.effective.status = "suspended"; },
    "대문자 상태": (t) => { t.effective.status = "EFFECTIVE"; }, "발효일 null": (t) => { t.effective.effective_from = null; },
    "미래 발효일": (t) => { t.effective.effective_from = "2999-01-01T00:00:00Z"; }, "유형 목록에 없음": (t) => { t.effective.extension_types = ["Sub-task"]; },
    "기록 PR 없음": (t) => { delete t.effective.record_pr; }, "기록 PR 미병합": (t) => { t.effective.record_pr.merged = false; },
    "기록 PR 미래": (t) => { t.effective.record_pr.merged_at = "2999-01-01T00:00:00Z"; }, "기록 PR 시각 없음": (t) => { t.effective.record_pr.merged_at = null; },
    "다른 PR": (t) => { t.effective.record_pr.number = 181; }, "dev 병합": (t) => { t.effective.record_pr.base = "dev"; },
    "SHA 없음": (t) => { t.effective.source_ref.docs_main_sha = "098b155"; }, "다른 문서": (t) => { t.effective.source_ref.path = "docs/other.md"; },
    "오래된 조회": (t) => { t.effective.observed_at = "2026-12-24T01:00:00Z"; }, "조회 시각 없음": (t) => { delete t.effective.observed_at; },
  };
  for (const [label, mutate] of Object.entries(rows)) blocked(label, build(mutate), /차단|다시 조회/);
  // 문서 발효 시각(06:36:51Z)은 지났고 기록 PR 병합(06:58:42Z)은 아직인 구간.
  at("2026-12-23T06:45:00Z", () => blocked("두 시각 사이", build(), /기록 PR 병합 시각/));
  at("2026-12-23T06:59:00Z", () => assert.equal(start(build()).required_action?.type, "jira.search_required"));
  pass("bug-effective-evidence-required");
}

// 3. 유형 분리: Task 근거 ↔ Bug 근거를 서로 쓸 수 없고 하위 작업은 막힌다.
{
  blocked("Task 근거로 Bug", build((t) => { t.effective = structuredClone(fixture.base_task_83.effective); }), /일반 Task 한정/);
  const task = () => { const t = structuredClone(fixture.base_task_83); t.create_metadata.observed_at = iso(); t.request_id = `rpl225-task-${++seq}`; return t; };
  for (const evidence of [effective(), { ...effective(), status: "EFFECTIVE" }, { ...fixture.base_task_83.effective, issue_type: "Bug" }])
    blocked("Bug 근거로 Task", { ...structuredClone(fixture.base_metadata), task_83: { ...task(), effective: evidence } }, /다른 유형|미발효/);
  blocked("하위 작업 버그", build((t, m) => { m.sub_issue = true; m.parent = "RPL-1"; }), /하위 작업/);
  blocked("Sub-task 유형", build((t, m) => { m.issue_type = "Sub-task"; m.parent = "RPL-1"; }), /기존 계약/);
  blocked("유형 ID 불일치", build((t) => { t.create_metadata.issue_type_id = "10010"; }), /10012/);
  blocked("유형 이름 불일치", build((t) => { t.create_metadata.issue_type = "Task"; }), /10012/);
  pass("evidence-separated-by-type");
}

// 4. 상시 범위: 유형이 다른 근거, careful, 설정 careful, 쓰기 제한, 중복은 자동 승인하지 않는다.
{
  const route = (options, mutate, result = NONE) => send("search_result", start(build(mutate), options).state, result, options?.configuredLevel);
  for (const [label, options] of Object.entries({
    "Task 근거": { authority: { ...AUTHORITY, issue_type: "Task" } }, "유형 목록": { authority: { ...AUTHORITY, issue_type: ["Task", "Bug"] } },
    "근거 없음": { authority: null }, "careful": { level: "careful" }, "모르는 레벨": { level: "owner" },
    "설정 careful": { level: "delegate", configuredLevel: "careful" }, "읽기 전용": { extra: { read_only: true } },
  })) assert.equal(route(options).required_action?.type, "preview_required", `${label}: 건별 승인`);
  assert.equal(route({}, (t) => { t.authority_kind = "registered_request"; }).required_action?.type, "preview_required");
  for (const status of ["similar", "unclear", "failed"]) assert.ok(!isCreate(route({}, undefined, { status, tool_call_count: 1 })), status);
  const base = { issueType: "Task", issueTypeId: "10010", authority: AUTHORITY, approvalLevel: "report", effective: fixture.base_task_83.effective,
    duplicateVerdict: "none", metadataValid: true, requestIdAvailable: true, searchFlow: "fresh", task83AuthorityKind: "standing_scope", task83AuthorityRef: REF };
  assert.equal(workflow.standingScopeDecision(base).eligible, false, "Bug 근거로 Task를 승인하지 않는다");
  const bug = { ...base, issueType: "Bug", issueTypeId: "10012", effective: effective() };
  assert.equal(workflow.standingScopeDecision(bug).eligible, true);
  assert.equal(workflow.standingScopeDecision({ ...bug, subIssue: true }).eligible, false);
  assert.equal(workflow.standingScopeDecision({ ...bug, issueTypeId: "10010" }).eligible, false);
  // 건별 승인 경로도 같은 Create 요청을 만든다.
  const shown = route({ level: "careful" });
  assert.deepEqual(shown.required_action.preview.bug_report, REPORT);
  const approved = handleJiraTicketRuntimeInput({ event: "approval", state: shown.state, approval: { status: "approved", preview_id: shown.required_action.preview_id } });
  assert.equal(approved.required_action.request.fields[START], "2026-12-24");
  pass("standing-scope-by-type");
}

// 5. 시작일: 사용자 값이 우선이고, 없으면 처음 요청한 한국 날짜다. 자정을 넘겨 다시 시도해도 같다.
{
  const dated = (step) => step.state.metadata.task_83.start_date;
  assert.deepEqual(dated(start(build((t) => { t.start_date = { value: "2026-12-30", basis: "user_specified" }; }))), { value: "2026-12-30", basis: "user_specified" });
  const same = (t) => { t.request_id = "rpl225-bug-midnight"; };
  // 처음에는 담당자가 없어 막혔다. 그래도 요청한 날은 남는다.
  at("2026-12-24T14:59:00Z", () => blocked("첫 시도", build((t) => { same(t); delete t.assignee_account_id; }), /담당자/));
  at("2026-12-24T15:01:00Z", () => {
    const step = start(build(same));
    assert.deepEqual(dated(step), { value: "2026-12-24", basis: "request_date" }, "자정을 넘겨도 첫 요청일");
    assert.deepEqual(dated(start(build())), { value: "2026-12-25", basis: "request_date" }, "한국 날짜로 계산한다");
    blocked("기록과 다른 요청일", build((t) => { same(t); t.start_date = { value: "2026-12-25", basis: "request_date" }; }), /요청 기록의 등록 요청일과 다르다/);
  });
  blocked("근거 없는 값", build((t) => { t.start_date = { value: "2026-12-24" }; }), /시작일/);
  blocked("없는 날짜", build((t) => { t.start_date = { value: "2026-02-30", basis: "user_specified" }; }), /시작일/);
  blocked("시작일 필드 없음", build((t) => { delete t.create_metadata.fields[START]; }), /시작일 필드/);
  // 기록이 깨졌거나 원장을 쓸 수 없으면 날짜를 추측하지 않는다.
  const broken = build();
  start(broken);
  for (const name of fs.readdirSync(LEDGER).filter((n) => n.endsWith(".confirmed.json"))) {
    const file = path.join(LEDGER, name);
    if (JSON.parse(fs.readFileSync(file, "utf8")).request_id === broken.task_83.request_id) fs.writeFileSync(file, "{");
  }
  blocked("깨진 요청 기록", broken, /시작일/);
  const notDir = path.join(LEDGER, "file");
  fs.writeFileSync(notDir, "");
  process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = notDir;
  blocked("원장 사용 불가", build(), /시작일/);
  process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = LEDGER;
  assert.deepEqual(fs.readdirSync(LEDGER).filter((n) => n.endsWith(".tmp")), [], "임시 파일을 남기지 않는다");
  pass("start-date-value-and-basis");
}

// 6. 담당자·보고자·본문·모르는 필수 필드.
{
  const rows = [
    ["담당자 없음", (t) => { delete t.assignee_account_id; }, /담당자 미지정/], ["담당자 근거 없음", (t) => { delete t.assignee_basis; }, /담당자 근거/],
    ["로그인 계정 근거", (t) => { t.assignee_basis = "login_account"; }, /담당자 근거/], ["조회 없음", (t) => { delete t.assignee_lookup; }, /하나로 확정/],
    ["조회 2명", (t) => { t.assignee_lookup.account_ids.push(LOGIN); }, /하나로 확정/], ["다른 사람", (t) => { t.assignee_lookup.account_ids = [LOGIN]; }, /하나로 확정/],
    ["이름", (t) => { t.assignee_account_id = "Park"; t.assignee_lookup.account_ids = ["Park"]; }, /계정 id 형식/],
    ["담당자 기본값에 맡김", (t) => { delete t.assignee_account_id; t.create_metadata.fields[PEOPLE].hasDefaultValue = true; }, /담당자 미지정/],
    ["로그인 계정 없음", (t) => { delete t.reporter_account_id; }, /로그인 계정/], ["보고자 이름", (t) => { t.reporter_account_id = "Park"; }, /계정 id 형식/],
    ["기본값 모르는 기한", (t) => { t.create_metadata.fields.duedate = { required: true, schema: { type: "date" } }; }, /필수 필드\(duedate\)/],
    ["예전 분류 필수", (t) => { t.create_metadata.fields.customfield_10042 = { required: true, schema: { type: "option" } }; }, /Legacy/],
    ["Product 없음", (t) => { delete t.create_metadata.fields.customfield_10108; }, /Product/],
    ["이름만 받는 필수 담당자", (t) => { t.create_metadata.fields.assignee = { required: true, schema: { type: "user" } }; }, /필수 필드\(assignee\)/],
  ];
  for (const [label, mutate, pattern] of rows) blocked(label, build(mutate), pattern);
  for (const key of Object.keys(REPORT)) for (const value of [undefined, " ", "TBD", "확인 필요", "not verifiable"])
    blocked(`${key}=${value}`, build((t, m) => { m.bug_report[key] = value; }), /본문 필수 항목/);
  blocked("본문 없음", build((t, m) => { delete m.bug_report; }), /현재 동작, 기대 동작, 재현 조건/);
  pass("bug-inputs-never-guessed");
}

// 7. 같은 요청 ID는 한 번만 만들고, 응답을 잃거나 저장값이 다르면 다시 만들지 않는다.
{
  const toCreate = (metadata) => send("search_result", start(metadata).state, NONE);
  const metadata = build(), first = toCreate(metadata);
  assert.ok(isCreate(first));
  assert.ok(!isCreate(toCreate(metadata)), "같은 요청 ID는 자동 승인되지 않는다");
  const lost = send("create_result", first.state, { kind: "timeout", tool_call_count: 1 });
  assert.equal(lost.report.mutation_status, "possibly_applied");
  assert.equal(lost.report.automatic_retry, false);
  assert.equal(lost.required_action, null);
  const again = handleJiraTicketRuntimeInput({ event: "start", runtime: "claude", contract, metadata, capabilities: CAPS, runtime_evidence: SITE });
  const shown = send("search_result", again.state, NONE);
  const denied = handleJiraTicketRuntimeInput({ event: "approval", state: shown.state, approval: { status: "approved", preview_id: shown.required_action.preview_id } });
  assert.equal(denied.required_action, null, "건별 승인으로도 같은 요청을 다시 만들지 않는다");
  assert.match(denied.report.allowed_next_step, /중복 차단/);

  const changes = {
    "유형": (r) => { r.issue_type_id = "10010"; }, "시작일": (r) => { r.fields[START] = "2026-12-25"; }, "시작일 누락": (r) => { delete r.fields[START]; },
    "담당자": (r) => { r.fields[PEOPLE] = [{ accountId: LOGIN }]; }, "보고자": (r) => { r.fields.reporter = { accountId: ASSIGNEE }; },
    "보고자 누락": (r) => { delete r.fields.reporter; }, "Product": (r) => { r.fields.customfield_10108 = { id: "9" }; },
    "Component": (r) => { r.fields.customfield_10109 = null; }, "다른 티켓": (r) => { r.key = "RPL-902"; },
  };
  for (const [label, change] of Object.entries(changes)) {
    const step = send("read_result", send("create_result", toCreate(build()).state, CREATED).state, read("2026-12-24", change));
    assert.equal(step.report.mutation_status, "possibly_applied", label);
    assert.notEqual(step.report.verification_status, "verified", label);
    assert.equal(step.required_action, null, label);
  }
  // 승인한 뒤 본문을 바꾸면 이전 승인은 무효다.
  const preview = send("search_result", start(build(), { level: "careful" }).state, NONE);
  preview.state.metadata.bug_report.reproduction = "다른 조건";
  const stale = handleJiraTicketRuntimeInput({ event: "approval", state: preview.state, approval: { status: "approved", preview_id: preview.required_action.preview_id } });
  assert.equal(stale.required_action, null);
  pass("bug-create-once-and-mismatch-held");
}

// 8. 실행기(adapter) 경로: 재조회가 실패해도 Create는 1회다.
{
  let creates = 0;
  const report = await runJiraTicketCreateWorkflow({ contract, metadata: build((t) => { t.authority_kind = "registered_request"; }), approval: { status: "approved", current: true },
    adapter: { runtime: "claude", capabilities: CAPS, runtime_evidence: SITE, search: async () => NONE,
      create: async () => { creates += 1; return CREATED; }, read: async () => { throw new Error("fixture read failure"); } } });
  assert.equal(creates, 1);
  assert.equal(report.mutation_status, "possibly_applied");
  pass("adapter-read-failure-held");
}
Date.now = realNow;
