#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createFakeJiraMcpAdapter } from "./lib/jira-ticket-fake-mcp-adapter.mjs";
import { CONTRACT_FIELDS, applyJiraPreviewApproval, applyJiraSearchResult, beginJiraTicketCreateWorkflow, runJiraTicketCreateWorkflow } from "./lib/jira-ticket-create-workflow.mjs";
import * as jiraWorkflow from "./lib/jira-ticket-create-workflow.mjs";

// 레거시 소비 원장을 테스트 전용 임시 디렉터리로 돌린다(사용자 state 디렉터리에 기록하지 않음).
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "jira-preview-ledger-"));

const fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/mcp-create-workflow-fixtures.json", import.meta.url), "utf8"));
const contract = Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, field === "Summary" ? "MCP-backed Jira Create Workflow" : `Verified ${field}`]));
// RPL-569: Legacy 경로는 실제 Jira Create Metadata 증거(live_jira_create_metadata)가 있어야 Search를 한다.
const liveTaskCreateMetadata = () => ({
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
});
const metadata = {
  create_metadata: liveTaskCreateMetadata(),
  project: "RPL",
  product: "Dev Harness",
  repository: "aixion1506/oh-my-ai",
  area: "Jira Workflow",
  assignee: "Park",
  priority: "High",
  branch: "feat/RPL-21-jira-ticket-mcp-create",
  current_head: "7f83663b6c3e129a2f52d179741d3d4385d1c292",
  issue_type: "Task",
  labels: ["jira-workflow"],
};
const readyCapabilities = {
  "jira.search": { available: true, connection_verified: true },
  "jira.create": { available: true, connection_verified: true },
};

// RPL-213: 재시작 fixture의 자식 프로세스 모드. 부모 테스트(아래 마지막 블록)가 같은 원장 디렉터리로 자식을 따로 띄운다.
// consume: Preview를 발행하고 승인 전 저장본을 남긴 뒤, 승인·Create까지 진행하고 종료한다.
// reapprove: 그 승인 전 저장본을 새 프로세스에서 다시 읽어 같은 Preview를 재승인한다.
const restartChildIndex = process.argv.indexOf("--restart-child");
if (restartChildIndex !== -1) {
  const [phase, ledgerStateFile] = process.argv.slice(restartChildIndex + 1);
  const runtimeEvidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
  if (phase === "consume") {
    const adapter = createFakeJiraMcpAdapter({
      runtime: "codex", capabilities: readyCapabilities, runtime_evidence: runtimeEvidence,
      search: { status: "none" },
      create: { kind: "created", key: "RPL-213", url: "https://jira.example/browse/RPL-213", project: "RPL", summary: contract.Summary },
    });
    let step = jiraWorkflow.beginJiraTicketCreateWorkflow({ runtime: adapter.runtime, contract, metadata, capabilities: readyCapabilities, runtime_evidence: runtimeEvidence });
    step = jiraWorkflow.applyJiraSearchResult(step.state, await adapter.search(step.required_action.request));
    fs.writeFileSync(ledgerStateFile, JSON.stringify(step.state));
    step = jiraWorkflow.applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id });
    const created = step.required_action?.type === "jira.create_required" ? await adapter.create(step.required_action.request) : null;
    console.log(JSON.stringify({ phase, required_action: step.required_action?.type ?? null, create_calls: created ? 1 : 0, mutation_status: created ? "requested" : "none" }));
    process.exit(0);
  }
  if (phase === "reapprove") {
    const saved = JSON.parse(fs.readFileSync(ledgerStateFile, "utf8"));
    const step = jiraWorkflow.applyJiraPreviewApproval(saved, { status: "approved", preview_id: saved.preview_id });
    console.log(JSON.stringify({
      phase, preview_status: saved.preview_status, required_action: step.required_action?.type ?? null,
      approval_status: step.report.approval_status, allowed_next_step: step.report.allowed_next_step ?? null,
    }));
    process.exit(0);
  }
  throw new Error(`unknown restart child phase: ${phase}`);
}

for (const scenario of fixture.scenarios) {
  let searchCalls = 0;
  let createCalls = 0;
  let createRequest = null;
  const adapter = createFakeJiraMcpAdapter({
    runtime: scenario.runtime ?? "codex",
    capabilities: scenario.capabilities === "ready" ? readyCapabilities : scenario.capabilities,
    runtime_evidence: { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" },
    search: () => {
      searchCalls += 1;
      if (scenario.search === "throw") throw new Error("fixture search failure");
      return scenario.search;
    },
    create: (request) => {
      createCalls += 1;
      createRequest = request;
      if (scenario.create === "throw") throw new Error("fixture create timeout");
      return scenario.create;
    },
  });
  const runContract = scenario.contract === "invalid" ? { ...contract, Goal: "Not Verifiable" } : contract;
  const runMetadata = { ...metadata, ...(scenario.metadata_overrides ?? {}) };
  const approval = scenario.approval === "explicit_current_preview" ? { status: "approved", current: true } : scenario.approval;
  const report = await runJiraTicketCreateWorkflow({ adapter, contract: runContract, metadata: runMetadata, approval });
  for (const field of fixture.required_report_fields) {
    const expected = field === "automatic_retry" ? (scenario.expected[field] ?? false) : scenario.expected[field];
    assert.deepEqual(report[field], expected, `${scenario.id}: ${field}`);
  }
  if (scenario.missing_metadata) {
    assert.deepEqual(report.missing_metadata, scenario.missing_metadata, `${scenario.id}: missing metadata`);
  }
  assert.equal(searchCalls, scenario.expected.search_attempted ? 1 : 0, `${scenario.id}: search call count`);
  assert.equal(createCalls, scenario.expected.create_call_count, `${scenario.id}: create call count`);
  if (scenario.evidence === "separated") {
    assert.ok(report.preview_evidence.length > 0 && report.write_evidence.length > 0, `${scenario.id}: evidence must be separated`);
    assert.ok(report.preview_evidence.every((value) => !value.includes("Create requested")), `${scenario.id}: preview must not claim a write`);
  }
  if (scenario.description_header) {
    for (const line of ["Product: Dev Harness", "Primary Repository: aixion1506/oh-my-ai", "Area: Jira Workflow", "Assignee: Park", "Priority: High", "Branch: feat/RPL-21-jira-ticket-mcp-create", "PR: Not created", "Current HEAD: 7f83663b6c3e129a2f52d179741d3d4385d1c292"]) {
      assert.ok(createRequest.description.startsWith(line) || createRequest.description.includes(`\n${line}`), `${scenario.id}: ${line}`);
    }
  }
  console.log(`passed: ${scenario.id}`);
}


// RPL-198: 맨 위 10초 카드. 순서는 카드 -> 기계 머리말 -> 읽기용 본문 -> 14개 계약 필드(접기)다.
// FAIL→PASS: 카드 기능 추가 전에는 description이 항상 "Product:"로 시작하고 카드·체크 목록·접기가 없었다.
{
  const card = { one_line: "처음 보는 사람도 티켓 목적을 바로 안다", when_done: "티켓 맨 위에서 무엇·왜·지금을 읽는다", now: "⚪ 대기 · 구현 전", owner_todo: "지금은 없음" };
  const run = async (metadataOverrides) => {
    let seen = null; let creates = 0; let searches = 0;
    const adapter = createFakeJiraMcpAdapter({
      runtime: "codex", capabilities: readyCapabilities, runtime_evidence: { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" },
      search: () => { searches += 1; return { status: "none" }; },
      create: (request) => { creates += 1; seen = request; return { kind: "created", key: "RPL-22", url: "https://jira.example/browse/RPL-22", project: "RPL", summary: "MCP-backed Jira Create Workflow" }; },
    });
    const report = await runJiraTicketCreateWorkflow({ adapter, contract: { ...contract, "Acceptance Criteria": "- 첫째 기준\n2. 둘째 기준" }, metadata: { ...metadata, ...metadataOverrides }, approval: { status: "approved", current: true } });
    return { seen, creates, searches, report };
  };
  const withCard = await run({ card });
  assert.equal(withCard.creates, 1, "카드가 있어도 Create는 정확히 1회");
  const d = withCard.seen.description;
  const at = (text) => { const i = d.indexOf(text); assert.ok(i >= 0, `description must contain: ${text}`); return i; };
  const order = ["> **💡 한 줄** · " + card.one_line, "> **✨ 끝나면** · ", "> **🚦 지금** · ", "> **🙋 Owner 할 일** · ", "Product: Dev Harness", "Current HEAD:", "### 왜 하나", "### 무엇을 하나", "### 끝났다고 보는 기준", "- [ ] 첫째 기준", "- [ ] 둘째 기준", "### 관련 티켓", "### 상세 배경", "<details>", "## Summary"].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "카드 -> 머리말 -> 본문 -> 접힌 계약 필드 순서");
  assert.ok(d.startsWith("> **💡 한 줄**"), "카드가 맨 위");
  for (const field of CONTRACT_FIELDS) assert.ok(d.includes(`## ${field}\n`), `14개 계약 필드 보존: ${field}`);
  // 카드는 승인 Preview에 묶인다: 카드 내용이 다르면 preview_id도 다르다(승인 뒤 변경 불가).
  // attempt_id가 해시에 섞이므로 시도와 무관한 payload 본문(attempt_id 제외)으로 비교한다.
  const previewFor = (c) => { const st = beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata: { ...metadata, ...(c ? { card: c } : {}) }, capabilities: readyCapabilities, runtime_evidence: { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" } }).state; const { attempt_id, ...rest } = jiraWorkflow.previewPayload(st, { status: "none" }); return JSON.stringify(rest); };
  assert.notEqual(previewFor(card), previewFor({ ...card, now: "🟢 진행 중" }), "카드 변경은 Preview 해시를 바꾼다");
  assert.notEqual(previewFor(card), previewFor(null), "카드 유무는 Preview 해시를 바꾼다");
  // 카드가 일부만 있으면 Search·Create 전에 멈춘다.
  const partial = await run({ card: { ...card, owner_todo: "  " } });
  assert.equal(partial.creates, 0); assert.equal(partial.searches, 0);
  // 카드 없는 기존 요청은 여전히 Product: 로 시작한다(회귀 없음).
  const plain = await run({});
  assert.equal(plain.creates, 1);
  assert.ok(plain.seen.description.startsWith("Product: Dev Harness"), "카드 없으면 기존 모양 유지");
  assert.ok(!plain.seen.description.includes("<details>"));
  console.log("passed: ticket card Description order and gates");
}

// RPL-198: 스킬은 카드 형식 규칙을 복사하지 않고 정본(communication-spec 4장)만 가리킨다. Before/After는 서로 다른 유형 4건 이상.
{
  const skill = fs.readFileSync(new URL("../skills/jira-ticket/SKILL.md", import.meta.url), "utf8");
  assert.ok(skill.includes("docs/harness/communication-spec.md"), "SKILL.md must link the card source");
  assert.ok(!skill.includes("### 왜 하나\n"), "SKILL.md must not copy the card template");
  assert.ok(skill.includes("Do not put\n  the Jira key in the title"), "title rule: no Jira key");
  const examples = fs.readFileSync(new URL("../skills/jira-ticket/templates/ticket-card-examples.md", import.meta.url), "utf8");
  const types = new Set([...examples.matchAll(/^- Type: (\w[\w ]*)/gm)].map((m) => m[1].trim()));
  assert.ok(types.size >= 4, `need 4+ distinct types, got ${[...types]}`);
  assert.equal([...examples.matchAll(/^- Before title:/gm)].length, [...examples.matchAll(/^- After title:/gm)].length);
  for (const [, title] of examples.matchAll(/^- After title: `([^`]+)`/gm)) assert.ok(!/RPL-\d+/.test(title), "no Jira key in title");
  assert.ok(!/atlassian\.net\/browse/.test(examples), "examples must not point at real issues");
  console.log("passed: skill links card source; before/after examples cover 4+ types");
}

// 부모 이슈(parent) 전달 회귀: 하위 작업을 만들 때 Create 요청에 parent 키가 실제로 실려야 한다.
// 회귀 배경: createRequest가 parent를 버려 상위 이슈 밑이 아닌 고아 이슈가 생길 수 있었다.
{
  const runWithParent = async (metadataOverrides) => {
    let createRequestSeen = null;
    let createCount = 0;
    const adapter = createFakeJiraMcpAdapter({
      runtime: "codex",
      capabilities: readyCapabilities,
      runtime_evidence: { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" },
      search: () => ({ status: "none" }),
      create: (request) => {
        createCount += 1;
        createRequestSeen = request;
        return { kind: "created", key: "RPL-22", url: "https://jira.example/browse/RPL-22", project: "RPL", summary: "MCP-backed Jira Create Workflow" };
      },
    });
    const report = await runJiraTicketCreateWorkflow({
      adapter,
      contract,
      metadata: { ...metadata, ...metadataOverrides },
      approval: { status: "approved", current: true },
    });
    return { report, createRequestSeen, createCount };
  };

  const withParent = await runWithParent({ parent: "RPL-1" });
  assert.equal(withParent.createCount, 1, "parent 지정 Create는 정확히 1회 호출돼야 한다");
  assert.equal(withParent.createRequestSeen.parent, "RPL-1", "Create 요청에 parent 키가 전달돼야 한다");

  const withoutParent = await runWithParent({});
  assert.equal(withoutParent.createCount, 1);
  assert.ok(!Object.hasOwn(withoutParent.createRequestSeen, "parent"), "parent가 없으면 Create 요청에 parent 키를 만들지 않는다");

  const badParent = await runWithParent({ parent: "not a key" });
  assert.equal(badParent.createCount, 0, "잘못된 parent 키는 Create 0회여야 한다(추측 전달 금지)");
  assert.equal(badParent.report.verification_status, "not_verifiable");

  console.log("passed: parent key is passed to Create only when valid");
}

// 하위 작업(sub-issue)은 상위 이슈 키가 필수다. 없으면 Search·Create 전에 멈춰 고아 이슈(새 최상위 이슈)를 막는다.
{
  const subMetadataVariants = [
    ["sub_issue 플래그", { sub_issue: true }],
    ["하위 작업 issue type", { issue_type: "하위 작업" }],
  ];
  for (const [name, overrides] of subMetadataVariants) {
    let searchCalls = 0;
    let createCalls = 0;
    const adapter = createFakeJiraMcpAdapter({
      runtime: "codex",
      capabilities: readyCapabilities,
      runtime_evidence: { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" },
      search: () => { searchCalls += 1; return { status: "none" }; },
      create: () => { createCalls += 1; return { kind: "created", key: "RPL-40", url: "https://jira.example/browse/RPL-40", project: "RPL", summary: "MCP-backed Jira Create Workflow" }; },
    });
    const report = await runJiraTicketCreateWorkflow({
      adapter, contract, metadata: { ...metadata, ...overrides }, approval: { status: "approved", current: true },
    });
    assert.equal(createCalls, 0, `${name}: 상위 이슈 없이 하위 작업을 Create하면 안 된다`);
    assert.equal(searchCalls, 0, `${name}: 상위 이슈 누락은 Search 전에 멈춰야 한다`);
    assert.equal(report.verification_status, "not_verifiable", `${name}: not_verifiable`);
    assert.match(report.allowed_next_step, /상위 이슈/u, `${name}: 다음 행동이 상위 이슈 확인이어야 한다`);
  }
  console.log("passed: sub-issue without parent stops before Search and Create");
}

// 레거시 Preview 승인은 한 번만 Create를 허가한다. 발행된 Preview를 두 번 소비하거나 발행 전 승인을 받으면 안 된다.
{
  const legacyAdapterCaps = readyCapabilities;
  const runtimeEvidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
  const previewState = () => {
    const begun = beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata, capabilities: legacyAdapterCaps, runtime_evidence: runtimeEvidence });
    return applyJiraSearchResult(begun.state, { status: "none", tool_call_count: 1 });
  };
  const first = previewState();
  const approval = { status: "approved", preview_id: first.state.preview_id };
  // 승인 전(발행된 상태)을 저장해 둔 사본. 나중에 이 사본을 다시 불러와 승인하는 재적재 시나리오에 쓴다.
  const savedBeforeApproval = JSON.parse(JSON.stringify(first.state));
  const consumed = applyJiraPreviewApproval(first.state, approval);
  assert.equal(consumed.required_action?.type, "jira.create_required", "첫 승인은 Create 1회를 허가한다");

  const reused = applyJiraPreviewApproval(consumed.state, approval);
  assert.equal(reused.required_action, null, "같은 Preview를 두 번 소비하면 Create를 허가하지 않는다");
  assert.equal(reused.report.approval_status, "blocked", "재사용 승인은 blocked로 기록돼야 한다");

  const roundTripped = JSON.parse(JSON.stringify(consumed.state));
  const reusedAfterJson = applyJiraPreviewApproval(roundTripped, approval);
  assert.equal(reusedAfterJson.required_action, null, "JSON 경계를 거쳐도 소비된 Preview는 재사용되지 않는다");

  const unpublished = beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata, capabilities: legacyAdapterCaps, runtime_evidence: runtimeEvidence });
  const earlyApproval = applyJiraPreviewApproval(unpublished.state, { status: "approved", preview_id: "forged" });
  assert.equal(earlyApproval.required_action, null, "발행되지 않은 Preview 승인은 Create를 허가하지 않는다");

  // 회귀(MAJOR, OPEN): 레거시 CLI가 승인 전 저장본을 다시 불러와 승인하면 Create가 두 번 허가되면 안 된다.
  // 소비 표지가 상태 JSON 안에만 있으면 저장본 재적재로 되돌아가므로, 소비 기록은 상태 밖(원장)에 남아야 한다.
  const replayedFromSaved = applyJiraPreviewApproval(savedBeforeApproval, approval);
  assert.equal(replayedFromSaved.required_action, null, "승인 전 저장본을 다시 불러와도 같은 Preview로 Create를 두 번 허가하면 안 된다");
  assert.equal(replayedFromSaved.report.approval_status, "blocked", "재적재 재승인은 blocked로 기록돼야 한다");

  console.log("passed: legacy preview is consumed once and never reused");
}

// 회귀(MAJOR): 승인 ID는 시도(attempt)에 묶여야 한다. 내용이 같은 Preview는 시도 A·B에서 같은 preview_id를 가지므로,
// 시도 A의 승인이 시도 B의 Create를 허가하면 안 된다. (재현: 같은 내용, 서로 다른 시도)
{
  const runtimeEvidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
  const publishedPreview = () => {
    const begun = beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata, capabilities: readyCapabilities, runtime_evidence: runtimeEvidence });
    return applyJiraSearchResult(begun.state, { status: "none", tool_call_count: 1 });
  };
  const attemptA = publishedPreview();
  const attemptB = publishedPreview();
  assert.notEqual(attemptA.state.attempt_id, attemptB.state.attempt_id, "두 시도는 서로 다른 attempt_id를 가져야 한다");

  const approvalFromA = { status: "approved", preview_id: attemptA.state.preview_id };
  const crossAttempt = applyJiraPreviewApproval(attemptB.state, approvalFromA);
  assert.equal(crossAttempt.required_action, null, "시도 A의 승인으로 시도 B의 Create를 허가하면 안 된다");
  assert.notEqual(crossAttempt.report.approval_status, "approved", "시도 B는 시도 A의 승인으로 approved가 되면 안 된다");

  // 같은 시도의 자기 승인은 여전히 Create 1회를 허가해야 한다(수정이 정상 경로를 막지 않는지 확인).
  const ownApproval = applyJiraPreviewApproval(attemptB.state, { status: "approved", preview_id: attemptB.state.preview_id });
  assert.equal(ownApproval.required_action?.type, "jira.create_required", "같은 시도의 승인은 Create 1회를 허가해야 한다");

  console.log("passed: approval from another attempt with identical preview content does not authorize Create");
}

// Reproduction: a Create rejected before any Jira tool call must report zero writes.
{
  let adapterCalls = 0;
  const adapter = createFakeJiraMcpAdapter({
    runtime: "codex", capabilities: readyCapabilities, runtime_evidence: { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" },
    search: () => ({ status: "none" }),
    create: () => {
      adapterCalls += 1;
      throw Object.assign(new Error("approval expired before Jira call"), { tool_call_count: 0, mutation_status: "not_started" });
    },
  });
  const report = await runJiraTicketCreateWorkflow({ adapter, contract, metadata, approval: { status: "approved", current: true } });
  assert.equal(adapterCalls, 1);
  assert.equal(report.mutation_status, "0", "rejected before call must not be reported as possibly_applied");
  assert.equal(report.create_call_count, 0, "rejected before call: create_call_count");
  assert.equal(report.actual_issue_key, null);
  assert.equal(report.automatic_retry, false);
  console.log("passed: create-rejected-before-jira-call-records-zero");
}

// Reproduction helpers: drive the pure stages to the point where Create is next.
const SITE_EVIDENCE = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource" };
function stateAwaitingCreate() {
  let step = jiraWorkflow.beginJiraTicketCreateWorkflow({ runtime: "codex", contract, metadata, capabilities: readyCapabilities, runtime_evidence: SITE_EVIDENCE });
  step = jiraWorkflow.applyJiraSearchResult(step.state, { status: "none", tool_call_count: 1 });
  step = jiraWorkflow.applyJiraPreviewApproval(step.state, { status: "approved", preview_id: step.state.preview_id });
  assert.equal(step.required_action.type, "jira.create_required");
  return step.state;
}
const REJECTED_BEFORE_CALL = { tool_call_count: 0, mutation_status: "not_started" };

// Reproduction 1: a Create rejection must not erase evidence of an earlier Jira call.
{
  const state = stateAwaitingCreate();
  state.report.create_call_count = 1;
  state.report.write_evidence.push("Create tool calls: 1");
  const report = jiraWorkflow.applyJiraCreateResult(state, { kind: "rejected_before_call", ...REJECTED_BEFORE_CALL }).report;
  assert.notEqual(report.mutation_status, "0", "prior call evidence must not be overwritten to zero writes");
  assert.equal(report.mutation_status, "possibly_applied");
  assert.equal(report.create_call_count, 1, "prior create_call_count must survive");
  console.log("passed: create-rejection-keeps-prior-call-evidence");
}

// Reproduction 2: a rejection kind without connector proof (tool_call_count 0 + not_started) is ambiguous.
{
  const state = stateAwaitingCreate();
  const report = jiraWorkflow.applyJiraCreateResult(state, { kind: "rejected_before_call" }).report;
  assert.notEqual(report.mutation_status, "0", "unproven rejection must not record zero writes");
  assert.equal(report.mutation_status, "possibly_applied");
  console.log("passed: unproven-create-rejection-stays-ambiguous");
}

// Reproduction 3: in Target mode, a rejection outside the await_create stage must quarantine, not report 0.
{
  const state = {
    target_mode: true, stage: "await_intent", metadata: metadata, runtime_evidence: SITE_EVIDENCE,
    approved_snapshot: { target_create: { request_id: "req-1234567", ledger_ref: "ledger:1" } },
    report: { create_attempted: false, create_call_count: 0, mutation_status: "0", write_evidence: [],
      actual_issue_key: null, actual_issue_url: null, automatic_retry: false, allowed_next_step: "" },
  };
  const report = jiraWorkflow.applyJiraCreateResult(state, { kind: "rejected_before_call", ...REJECTED_BEFORE_CALL }).report;
  assert.notEqual(report.mutation_status, "0", "out-of-stage rejection must not report zero writes");
  assert.equal(report.mutation_status, "possibly_applied");
  assert.equal(report.automatic_retry, false);
  console.log("passed: target-out-of-stage-rejection-quarantines");
}

// Reproduction 4 (MAJOR 1): a late-arriving rejection or timeout after an applied Create must not erase the verified Issue or downgrade applied.
{
  const state = stateAwaitingCreate();
  const created = { kind: "created", tool_call_count: 1, key: "RPL-101", url: "https://jira.example/browse/RPL-101",
    project: "RPL", summary: contract.Summary };
  const applied = jiraWorkflow.applyJiraCreateResult(state, created).report;
  assert.equal(applied.mutation_status, "applied", "precondition: verified Create is applied");
  for (const late of [{ kind: "rejected_before_call", ...REJECTED_BEFORE_CALL }, { kind: "timeout", tool_call_count: 1 }]) {
    const report = jiraWorkflow.applyJiraCreateResult(state, late).report;
    assert.equal(report.actual_issue_key, "RPL-101", `late ${late.kind} must not erase Issue Key`);
    assert.equal(report.actual_issue_url, "https://jira.example/browse/RPL-101", `late ${late.kind} must not erase Issue URL`);
    assert.equal(report.mutation_status, "applied", `late ${late.kind} must not downgrade applied`);
    assert.ok(report.write_evidence.some((line) => /conflict/i.test(line)), `late ${late.kind} must be recorded as a conflict`);
  }
  console.log("passed: late-create-conflict-keeps-verified-issue");
}

// RPL-213: 소비 기록은 프로세스가 끝나도 남아야 한다. 같은 원장 디렉터리를 쓰는 별도 프로세스 A(발행·승인·Create)와 B(저장본 재승인)를 띄운다.
// 대조군: 같은 저장본을 빈 원장 디렉터리로 읽으면 허가돼야 한다. 그래야 B의 차단이 원장 때문임을 확인한다.
{
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "rpl213-restart-"));
  const ledgerDir = path.join(work, "ledger");
  const freshLedgerDir = path.join(work, "fresh-ledger");
  const stateFile = path.join(work, "preview-before-approval.json");
  const runChild = (phase, dir) => {
    const out = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--restart-child", phase, stateFile], {
      env: { ...process.env, OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR: dir }, encoding: "utf8",
    });
    assert.equal(out.status, 0, `${phase} child failed: ${out.stderr}`);
    const lines = out.stdout.trim().split("\n");
    return JSON.parse(lines[lines.length - 1]);
  };
  const a = runChild("consume", ledgerDir);
  assert.equal(a.required_action, "jira.create_required", "A: 승인된 Preview는 Create 1회를 허가해야 한다");
  assert.equal(a.create_calls, 1, "A: Create는 정확히 1회");
  assert.equal(fs.readdirSync(ledgerDir).length, 1, "A: 소비 기록 파일이 원장에 정확히 1개 남아야 한다");
  const b = runChild("reapprove", ledgerDir);
  assert.equal(b.preview_status, "published", "B: 재로드한 저장본은 승인 전 상태다(인메모리 소비 표지 없음)");
  assert.equal(b.required_action, null, "B: 재시작 후 같은 Preview 재승인으로 jira.create_required가 나오면 안 된다");
  assert.equal(b.approval_status, "blocked", "B: 재승인은 blocked");
  assert.ok(b.allowed_next_step?.includes("소비 원장"), `B: 차단 사유가 소비 원장 기록이어야 한다: ${b.allowed_next_step}`);
  const control = runChild("reapprove", freshLedgerDir);
  assert.equal(control.required_action, "jira.create_required", "대조군: 빈 원장이면 같은 저장본이 허가돼야 차단 원인이 원장임이 확인된다");
  fs.rmSync(work, { recursive: true, force: true });
  console.log("passed: restarted-process-reapproval-of-consumed-preview-blocked");
}

console.log("jira-ticket MCP-backed Create Workflow fixtures passed");
