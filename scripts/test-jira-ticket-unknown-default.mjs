#!/usr/bin/env node
// RPL-569: 실제 Atlassian 필드 조회 응답에는 hasDefaultValue·defaultValue 키가 없다. 그 형태를 그대로 넣어
// §8.3 작업은 미리보기·생성·재조회까지 가고, 근거가 없는 필드는 검색 전에 막히는지 확인한다. 계정 id는 모두 가짜다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONTRACT_FIELDS } from "./lib/jira-ticket-create-workflow.mjs";
import { handleJiraTicketRuntimeInput } from "./lib/jira-ticket-runtime-entry.mjs";

process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl569-unknown-ledger-"));
process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpl569-unknown-task83-"));

const fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/task-83-path-fixtures.json", import.meta.url), "utf8"));
const contract = Object.fromEntries(CONTRACT_FIELDS.map((f) => [f, f === "Summary" ? "RPL-569 unknown default" : `Verified ${f}`]));
const ok = { available: true, connection_verified: true };
const capabilities = { "jira.search": ok, "jira.create": ok, "jira.read": ok };
const runtime_evidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
const ACCOUNT = "000000:fixture-account-0001";
const REPORTER = "000000:fixture-reporter-01";
const ASSIGNEE = "customfield_10045", CONCERN = "customfield_10110";
const PRODUCT = { id: "10001", value: "Dev Harness" }, COMPONENT = { id: "10101", value: "Jira Workflow" };
const SECURITY = { id: "20001", value: "보안" };

// 관측한 응답 형태: fieldId를 키로 옮기고 required·schema.type·allowedValues만 있다.
const liveFields = (extra = {}) => ({
  summary: { required: true, schema: { type: "string" } },
  project: { required: true, schema: { type: "project" } },
  issuetype: { required: true, schema: { type: "issuetype" } },
  reporter: { required: true, schema: { type: "user" } },
  [ASSIGNEE]: { required: true, schema: { type: "array", items: "user" } },
  customfield_10108: { required: true, schema: { type: "option" }, allowedValues: [PRODUCT] },
  customfield_10109: { required: true, schema: { type: "option" }, allowedValues: [COMPONENT] },
  [CONCERN]: { required: false, schema: { type: "array", items: "option" }, allowedValues: [SECURITY] },
  ...extra,
});
const live = (type, id, fields) => ({ source: "live_jira_create_metadata", observed_at: new Date().toISOString(),
  project: "RPL", issue_type: type, issue_type_id: id, can_create: true, fields });
let seq = 0;
function task({ fields = {}, account = ACCOUNT, reporter = REPORTER, concerns = [] } = {}) {
  const task_83 = { ...structuredClone(fixture.base_task_83), request_id: `rpl569-unknown-${process.pid}-${++seq}`,
    create_metadata: live("Task", "10010", liveFields(fields)), selection: { product: PRODUCT, component: COMPONENT, concerns } };
  if (account !== undefined && account !== null) task_83.assignee_account_id = account;
  if (reporter !== null) task_83.reporter_account_id = reporter;
  return { ...structuredClone(fixture.base_metadata), task_83 };
}
const wire = (value) => JSON.parse(JSON.stringify(value));
const step = (event, state, rest) => handleJiraTicketRuntimeInput({ event, state: wire(state), ...rest });
const start = (metadata) => handleJiraTicketRuntimeInput({ event: "start", runtime: "claude", contract, metadata, capabilities, runtime_evidence });
function preview(metadata) {
  const begun = start(metadata);
  assert.equal(begun.required_action?.type, "jira.search_required", begun.report.allowed_next_step);
  const shown = step("search_result", begun.state, { result: { tool_call_count: 1, status: "none" } });
  assert.equal(shown.required_action?.type, "preview_required", shown.report.allowed_next_step);
  return shown;
}
const approve = (shown, state = shown.state) => step("approval", state, { approval: { status: "approved", preview_id: shown.state.preview_id } });
const create = (approved) => step("create_result", approved.state, { result: { tool_call_count: 1, ...fixture.create_ok, summary: contract.Summary } });
const saved = (fields = {}) => ({ tool_call_count: 1, key: fixture.create_ok.key, issue_type_id: "10010", fields: {
  customfield_10108: PRODUCT, customfield_10109: COMPONENT, [CONCERN]: null,
  [ASSIGNEE]: [{ accountId: ACCOUNT }], reporter: { accountId: REPORTER }, ...fields } });
function blocked(metadata, pattern) {
  const begun = start(metadata);
  assert.equal(begun.required_action, null, "검색 전에 막아야 한다");
  assert.equal(begun.report.search_attempted, false);
  assert.equal(begun.report.create_call_count, 0);
  assert.match(begun.report.allowed_next_step, pattern);
}

const failures = [];
function check(name, run) {
  try { run(); console.log(`PASS: ${name}`); }
  catch (error) { failures.push(name); console.error(`FAIL: ${name} — ${String(error.message).split("\n")[0]}`); }
}

check("실제 응답 형태: 미리보기에 모름을 드러내고 생성·재조회까지 간다", () => {
  const shown = preview(task());
  const card = shown.required_action.preview;
  assert.deepEqual(Object.fromEntries(card.default_unknown_fields.map((f) => [f.field, f.handling])), {
    [ASSIGNEE]: "sent_explicitly", customfield_10108: "sent_explicitly", customfield_10109: "sent_explicitly",
    [CONCERN]: "not_sent_read_back_must_be_empty", issuetype: "sent_explicitly", project: "sent_explicitly",
    reporter: "jira_fills_login_account_read_back_must_match", summary: "sent_explicitly",
  });
  assert.equal(Object.hasOwn(card, "jira_filled_fields"), false, "모름을 '기본값 있음'으로 적지 않는다");
  assert.equal(Object.hasOwn(card.task_83.create_metadata.fields.reporter, "hasDefaultValue"), false, "없는 값을 만들지 않는다");
  assert.equal(card.task_83.assignee_account_id, ACCOUNT);
  assert.ok(shown.report.preview_evidence.some((line) => line.includes("reporter=jira_fills_login_account_read_back_must_match")));
  assert.equal(card.default_unknown_fields.find((f) => f.field === "reporter").note, "보고자: 로그인 계정으로 Jira가 채움, 생성 뒤 같은 계정인지 확인");
  assert.equal(card.task_83.reporter_account_id, REPORTER);
  const approved = approve(shown);
  assert.equal(approved.required_action?.type, "jira.create_required", approved.report.allowed_next_step);
  const request = approved.required_action.request;
  assert.deepEqual(request.fields, { customfield_10108: { id: "10001" }, customfield_10109: { id: "10101" }, [ASSIGNEE]: [{ id: ACCOUNT }] });
  assert.equal(Object.hasOwn(request, "reporter"), false);
  const created = create(approved);
  assert.equal(created.required_action.request.view, "full", "기본 보기는 유형·보고자를 뺀다");
  assert.deepEqual(created.required_action.request.fields.slice(-2), [ASSIGNEE, "reporter"], "재조회에 담당자·보고자 포함");
  const done = step("read_result", created.state, { result: saved() });
  assert.equal(done.report.verification_status, "verified", done.report.allowed_next_step);
});

check("고른 Concern은 보내고 재조회한다", () => {
  const approved = approve(preview(task({ concerns: [SECURITY] })));
  assert.deepEqual(approved.required_action.request.fields[CONCERN], [{ id: "20001" }]);
  const done = step("read_result", create(approved).state, { result: saved({ [CONCERN]: [SECURITY] }) });
  assert.equal(done.report.verification_status, "verified");
});

for (const [name, fields] of [
  ["고르지 않은 Concern이 들어감", { [CONCERN]: [SECURITY] }],
  ["다른 담당자", { [ASSIGNEE]: [{ accountId: "000000:fixture-account-0002" }] }],
  ["담당자가 더 있음", { [ASSIGNEE]: [{ accountId: ACCOUNT }, { accountId: "000000:fixture-account-0002" }] }],
  ["담당자 없음", { [ASSIGNEE]: null }],
  ["보고자 없음", { reporter: null }],
  ["다른 보고자", { reporter: { accountId: "000000:fixture-reporter-02" } }],
  ["Product 불일치", { customfield_10108: { id: "99999" } }],
]) check(`재조회 격리, 재시도 없음: ${name}`, () => {
  const done = step("read_result", create(approve(preview(task()))).state, { result: saved(fields) });
  assert.equal(done.required_action, null);
  assert.equal(done.report.task_83_status, "quarantined");
  assert.equal(done.report.mutation_status, "possibly_applied");
  assert.equal(done.report.automatic_retry, false);
});

for (const key of ["assignee_account_id", "reporter_account_id"]) check(`승인 뒤 ${key}가 바뀌면 Create하지 않는다`, () => {
  const shown = preview(task());
  const changed = wire(shown.state);
  changed.metadata.task_83[key] = "000000:fixture-account-0002";
  const result = approve(shown, changed);
  assert.equal(result.required_action, null);
  assert.equal(result.report.approval_status, "stale_or_missing");
});

check("reporter를 Jira가 400으로 거부하면 1회에서 멈춘다", () => {
  const result = step("create_result", approve(preview(task())).state, { result: { kind: "http_error", http_status: 400, tool_call_count: 1,
    field_errors: { reporter: "Reporter is required." } } });
  assert.equal(result.required_action, null);
  assert.equal(result.report.create_call_count, 1);
  assert.equal(result.report.automatic_retry, false);
  assert.deepEqual(result.report.create_failure.fields, { reporter: "required_field_missing" });
});

check("계정 id가 없으면 무엇을 넣을지 알리고 막는다", () => blocked(task({ account: null }), /customfield_10045.*task_83\.assignee_account_id/));
for (const bad of ["홍길동", "Park", "", 7, [ACCOUNT]])
  check(`계정 id 형식이 아니면 막는다: ${JSON.stringify(bad)}`, () => blocked(task({ account: bad }), /계정 id/));
check("보고자 계정 id가 없으면 무엇을 넣을지 알리고 막는다", () => blocked(task({ reporter: null }), /reporter.*task_83\.reporter_account_id/));
for (const bad of ["홍길동", "Park", "", 7, [REPORTER]])
  check(`보고자 계정 id 형식이 아니면 막는다: ${JSON.stringify(bad)}`, () => blocked(task({ reporter: bad }), /reporter_account_id/));
check("기본값이 있다고 명시된 reporter는 계정 id 없이 기존대로 진행한다", () => {
  const shown = preview(task({ reporter: null, fields: { reporter: { required: true, hasDefaultValue: true, schema: { type: "user" } } } }));
  assert.deepEqual(shown.required_action.preview.jira_filled_fields, ["reporter"]);
  assert.equal(create(approve(shown)).required_action.request.fields.includes("reporter"), false);
});
// 직접 보내는 필드도 기본값 정보가 어긋나면 막고, 정상 응답은 그대로 통과한다.
for (const id of ["summary", "project", "issuetype"]) {
  const field = liveFields()[id];
  for (const bad of [{ hasDefaultValue: "true" }, { hasDefaultValue: null }, { hasDefaultValue: true, defaultValue: null },
    { hasDefaultValue: false, defaultValue: "x" }, { defaultValue: "x" }])
    check(`검색 전 차단: ${id} ${JSON.stringify(bad)}`, () => blocked(task({ fields: { [id]: { ...field, ...bad } } }), new RegExp(`${id}.*기본값 정보`)));
  for (const good of [{ hasDefaultValue: false }, { hasDefaultValue: false, defaultValue: null }, { hasDefaultValue: true }, { hasDefaultValue: true, defaultValue: "x" }])
    check(`정상 진행: ${id} ${JSON.stringify(good)}`, () => { preview(task({ fields: { [id]: { ...field, ...good } } })); });
}
check("계정 id를 직접 보내는 담당자 필드는 Jira 채움으로 적지 않는다", () => {
  const fields = { [ASSIGNEE]: { ...liveFields()[ASSIGNEE], hasDefaultValue: true } };
  const sent = preview(task({ fields }));
  assert.equal(Object.hasOwn(sent.required_action.preview, "jira_filled_fields"), false);
  assert.deepEqual(approve(sent).required_action.request.fields[ASSIGNEE], [{ id: ACCOUNT }]);
  assert.deepEqual(preview(task({ fields, account: null })).required_action.preview.jira_filled_fields, [ASSIGNEE], "id가 없으면 기존대로");
});
check("Concern 항목이 재조회에 없으면 성공으로 바꾸지 않는다", () => {
  const result = saved();
  delete result.fields[CONCERN];
  const done = step("read_result", create(approve(preview(task()))).state, { result });
  assert.equal(done.report.task_83_status, "quarantined");
});
check("담당자 필드 타입이 다르면 막는다", () => blocked(task({ fields: { [ASSIGNEE]: { required: true, schema: { type: "user" } } } }), /customfield_10045/));

for (const [name, fields, pattern] of [
  ["그 밖의 필수 필드", { customfield_10015: { required: true, schema: { type: "date" } } }, /customfield_10015/],
  ["그 밖의 필수 사용자 필드", { customfield_19999: { required: true, schema: { type: "user" } } }, /customfield_19999/],
  ["사용자 타입이 아닌 reporter", { reporter: { required: true, schema: { type: "string" } } }, /reporter/],
  ["기본값이 없다고 명시된 reporter", { reporter: { required: true, hasDefaultValue: false, schema: { type: "user" } } }, /reporter/],
  ["문자열 기본값 여부", { reporter: { required: true, hasDefaultValue: "true", schema: { type: "user" } } }, /reporter/],
  ["null 기본값 여부", { reporter: { required: true, hasDefaultValue: null, schema: { type: "user" } } }, /reporter/],
  ["기본값이 있는 Product", { customfield_10108: { required: true, hasDefaultValue: true, defaultValue: PRODUCT, schema: { type: "option" }, allowedValues: [PRODUCT] } }, /10108/],
  ["여부 없이 기본값만 있는 Component", { customfield_10109: { required: true, defaultValue: COMPONENT, schema: { type: "option" }, allowedValues: [COMPONENT] } }, /10109/],
  ["기본값이 있는 Concern", { [CONCERN]: { required: false, hasDefaultValue: true, defaultValue: [SECURITY], schema: { type: "array" } } }, /10110/],
  ...["customfield_10042", "customfield_10043", "customfield_10044"].map((id) =>
    [`기본값을 모르는 레거시 분류 ${id}`, { [id]: { required: false, schema: { type: "option" } } }, /Legacy/]),
]) check(`검색 전 차단: ${name}`, () => blocked(task({ fields }), pattern));

check("버그는 유형 활성화가 Owner 결정이라는 이유로 막는다", () => {
  const { task_83, ...metadata } = task();
  blocked({ ...metadata, issue_type: "Bug", create_metadata: live("Bug", "10012", liveFields({ customfield_10015: { required: true, schema: { type: "date" } } })) },
    /유형별 활성화 필요\(Owner 결정\)/);
});

if (failures.length) { console.error(`FAILED ${failures.length}: ${failures.join(" / ")}`); process.exit(1); }
console.log("OK: test-jira-ticket-unknown-default");
