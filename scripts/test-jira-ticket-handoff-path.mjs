#!/usr/bin/env node
// RPL-225: 티켓 생성 → dev-main-flow 연결 경로의 fixture 실행 검증.
// Jira 원격 호출 없는 fixture 실행 경로 검증이며, 실제 Jira 생성과 dev-main-flow 런타임 자동 호출 증명은 아니다.
// 확인하는 것:
//  1) 실제 CLI 진입점(scripts/oh-my-ai.mjs jira-ticket --json)을 search → Preview → 승인 → create_required → 정규화된 Create 결과(fixture)까지 실행하고,
//     parent 키(Primary Jira)가 create_required 요청에 보존되며 결과가 verified인지 본다. Jira는 호출하지 않는다(fixture 결과 사용).
//  2) 같은 세션의 다음 요청 문장("RPL-<생성키> 구현 시작해")을 실제 prompt-routing 훅 프로세스에 넣어 Jira-first 개발 힌트가 뜨는지 본다.
//     dev-main-flow 자체를 호출하거나 실행하지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import { CONTRACT_FIELDS } from "./lib/jira-ticket-create-workflow.mjs";
import { OPT_IN_MARKER } from "./lib/jira-tracking-guard.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRIMARY = "RPL-200";
const CREATED = "RPL-612";
const contract = Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, field === "Summary" ? "Handoff path fixture ticket" : `Verified ${field}`]));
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
  project: "RPL", issue_type: "Task", assignee: "Park", priority: "High", product: "Dev Harness",
  repository: "ranikun-labs/oh-my-ai", area: "Jira Workflow", branch: "fix/RPL-225-jira-first-delegate-contract",
  pr: "#570", current_head: "e0263fa", parent: PRIMARY,
};
const capabilities = { "jira.search": { available: true, connection_verified: true }, "jira.create": { available: true, connection_verified: true } };
const runtimeEvidence = { jira_site_origin: "https://jira.example", jira_site_origin_source: "mcp_resource", adapter: "claude" };

function invoke(input) {
  // Runs the real CLI entry point. The adapter supplies normalized results; no Jira request is made here.
  const cli = spawnSync(process.execPath, ["scripts/oh-my-ai.mjs", "jira-ticket", "--json", JSON.stringify(input)], { cwd: root, encoding: "utf8" });
  assert.ifError(cli.error);
  assert.equal(cli.status, 0, cli.stderr);
  return JSON.parse(cli.stdout);
}

// 1) CLI path: start -> search(none) -> preview -> approval -> create_required (parent preserved) -> create_result (fixture)
let entry = invoke({ event: "start", runtime: "claude", contract, metadata, capabilities, runtime_evidence: runtimeEvidence });
assert.equal(entry.required_action.type, "jira.search_required");
entry = invoke({ event: "search_result", state: entry.state, result: { status: "none", tool_call_count: 1 } });
assert.equal(entry.required_action.type, "preview_required");
assert.match(entry.state.preview_id ?? "", /^[0-9a-f]{64}$/, "preview_id must be a SHA-256 hex");
entry = invoke({ event: "approval", state: entry.state, approval: { status: "approved", preview_id: entry.state.preview_id } });
assert.equal(entry.required_action.type, "jira.create_required");
assert.equal(entry.required_action.request.parent, PRIMARY, "parent key must be preserved in the Create request");
entry = invoke({
  event: "create_result", state: entry.state,
  result: { kind: "created", tool_call_count: 1, key: CREATED, url: `https://jira.example/browse/${CREATED}`, project: "RPL", summary: contract.Summary },
});
assert.equal(entry.report.verification_status, "verified", JSON.stringify(entry.report).slice(0, 300));
assert.equal(entry.report.actual_issue_key, CREATED, "report must carry the created key");
assert.equal(entry.report.actual_issue_url, `https://jira.example/browse/${CREATED}`, "report must carry the created URL");
console.log("passed: cli-create-path-keeps-parent-and-verifies-created-key");

// 2) Same-session next request, sent through the real prompt-routing hook process.
const optedDir = mkdtempSync(path.join(os.tmpdir(), "rpl225-handoff-"));
mkdirSync(path.join(optedDir, ".oh-my-ai"), { recursive: true });
writeFileSync(path.join(optedDir, OPT_IN_MARKER), "");
const next = `${CREATED} 구현 시작해`;
const hook = spawnSync(process.execPath, [path.join(root, "scripts/prompt-routing-hook.mjs"), "--format=text"], {
  cwd: optedDir, input: JSON.stringify({ prompt: next, cwd: optedDir }), encoding: "utf8", timeout: 10000,
});
assert.equal(hook.error, undefined, `hook unavailable: ${hook.error?.message}`);
assert.equal(hook.status, 0, hook.stderr);
assert.ok(hook.stdout.includes("Jira-first development preflight (advisory only)"), `hint missing for: ${next}`);
console.log("passed: hook-shows-jira-first-hint-for-created-key-follow-up");

console.log("handoff path fixture: PASS (Jira not called; dev-main-flow not invoked; fixture path only)");
