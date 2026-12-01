#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import { createFakeJiraMcpAdapter } from "./lib/jira-ticket-fake-mcp-adapter.mjs";
import { CONTRACT_FIELDS, runJiraTicketCreateWorkflow } from "./lib/jira-ticket-create-workflow.mjs";

const fixture = JSON.parse(fs.readFileSync(new URL("../fixtures/jira-ticket/mcp-create-workflow-fixtures.json", import.meta.url), "utf8"));
const contract = Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, field === "Summary" ? "MCP-backed Jira Create Workflow" : `Verified ${field}`]));
const metadata = {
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

for (const scenario of fixture.scenarios) {
  let searchCalls = 0;
  let createCalls = 0;
  let createRequest = null;
  const adapter = createFakeJiraMcpAdapter({
    runtime: scenario.runtime ?? "codex",
    capabilities: scenario.capabilities === "ready" ? readyCapabilities : scenario.capabilities,
    runtime_evidence: { jira_site_origin: "https://jira.example" },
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


// 부모 이슈(parent) 전달 회귀: 하위 작업을 만들 때 Create 요청에 parent 키가 실제로 실려야 한다.
// 회귀 배경: createRequest가 parent를 버려 상위 이슈 밑이 아닌 고아 이슈가 생길 수 있었다.
{
  const runWithParent = async (metadataOverrides) => {
    let createRequestSeen = null;
    let createCount = 0;
    const adapter = createFakeJiraMcpAdapter({
      runtime: "codex",
      capabilities: readyCapabilities,
      runtime_evidence: { jira_site_origin: "https://jira.example" },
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

console.log("jira-ticket MCP-backed Create Workflow fixtures passed");
