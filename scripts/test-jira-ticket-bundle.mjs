#!/usr/bin/env node
// RPL-286: 묶음 생성(bundle) 프로토콜. 실제 Jira는 호출하지 않는다(런타임 결과는 전부 가짜 입력).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CONTRACT_FIELDS } from "./lib/jira-ticket-create-workflow.mjs";

process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-ledger-"));
const origin = "https://jira.example";
const capabilities = { "jira.search": { available: true, connection_verified: true }, "jira.create": { available: true, connection_verified: true } };
const runtime_evidence = { jira_site_origin: origin, jira_site_origin_source: "mcp_resource", adapter: "codex" };
const mkContract = (s) => Object.fromEntries(CONTRACT_FIELDS.map((f) => [f, f === "Summary" ? s : `Verified ${f}`]));
// RPL-569: 묶음 자식도 Search 전에 실제 Create Metadata 증거가 있어야 한다.
const liveEvidence = () => ({ source: "live_jira_create_metadata", project: "RPL", issue_type: "Task", issue_type_id: "10010", observed_at: new Date().toISOString(), can_create: true, fields: { summary: { required: true }, project: { required: true }, issuetype: { required: true }, priority: { required: false, allowedValues: [{ id: "3", name: "High" }] } } });
const mkItem = (s, extra = {}) => ({ contract: mkContract(s), metadata: { project: "RPL", issue_type: "Task", assignee: "Park", priority: "High", product: "Dev Harness", repository: "ranikun-labs/oh-my-ai", area: "Jira Workflow", parent: "RPL-286", create_metadata: liveEvidence(), ...extra } });
const run = (input) => {
  const cli = spawnSync(process.execPath, ["scripts/oh-my-ai.mjs", "jira-ticket", "--json", JSON.stringify(input)], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  return JSON.parse(cli.stdout);
};
const none = (n) => ({ tool_call_count: 1, results: Array.from({ length: n }, (_, index) => ({ index, status: "none" })) });
const created = (i, s) => ({ kind: "created", tool_call_count: 1, key: `RPL-${100 + i}`, url: `${origin}/browse/RPL-${100 + i}`, project: "RPL", summary: s });
function toPreview(items, search) {
  let s = run({ event: "bundle_start", runtime: "codex", items, capabilities, runtime_evidence });
  assert.equal(s.required_action.type, "jira.bundle_search_required");
  assert.equal(s.required_action.request.items.length, items.length, "one search covers all children");
  s = run({ event: "bundle_search_result", state: s.state, result: search ?? none(items.length) });
  return s;
}
const items = [mkItem("Bundle A"), mkItem("Bundle B"), mkItem("Bundle C")];

// 1. happy path: N creates, sequential, keys listed
let s = toPreview(items);
assert.equal(s.required_action.type, "bundle_preview_required");
assert.match(s.required_action.preview_id, /^[0-9a-f]{64}$/);
assert.equal(s.required_action.preview.items.length, 3);
s = run({ event: "bundle_approval", state: s.state, approval: { status: "approved", preview_id: s.state.preview_id } });
for (let i = 0; i < 3; i++) {
  assert.equal(s.required_action.type, "jira.create_required");
  assert.equal(s.required_action.bundle_index, i);
  assert.equal(s.required_action.request.summary, items[i].contract.Summary);
  assert.equal(s.required_action.request.parent, "RPL-286");
  s = run({ event: "bundle_create_result", state: s.state, result: created(i, items[i].contract.Summary) });
}
assert.equal(s.required_action, null);
assert.deepEqual(s.report.created.map((c) => c.key), ["RPL-100", "RPL-101", "RPL-102"]);
assert.equal(s.report.create_call_count, 3);
assert.equal(s.report.verification_status, "verified");
assert.equal(s.report.automatic_retry, false);
// 완료 뒤 늦은 결과는 무시
const late = run({ event: "bundle_create_result", state: s.state, result: created(9, "Bundle A") });
assert.equal(late.report.created.length, 3);
assert.equal(late.report.create_call_count, 3);
console.log("passed: bundle-happy-path-n-creates");

// 2. stale approval: 승인 뒤 어떤 자식이든 바뀌면 거부, 다른 ID도 거부, Create 0
s = toPreview(items);
const approval = { status: "approved", preview_id: s.state.preview_id };
s.state.items[1].metadata.priority = "Low";
let r = run({ event: "bundle_approval", state: s.state, approval });
assert.equal(r.required_action, null);
assert.equal(r.report.approval_status, "stale_or_missing");
assert.equal(r.report.create_call_count, 0);
s = toPreview(items);
r = run({ event: "bundle_approval", state: s.state, approval: { status: "approved", preview_id: "0".repeat(64) } });
assert.equal(r.required_action, null);
assert.equal(r.report.approval_status, "stale_or_missing");
// 소비된 Preview 재적재 후 재승인 거부
s = toPreview(items);
const saved = JSON.parse(JSON.stringify(s.state));
run({ event: "bundle_approval", state: s.state, approval: { status: "approved", preview_id: s.state.preview_id } });
r = run({ event: "bundle_approval", state: saved, approval: { status: "approved", preview_id: saved.preview_id } });
assert.equal(r.required_action, null);
assert.equal(r.report.approval_status, "blocked");
console.log("passed: bundle-stale-or-replayed-approval-rejected");

// 3. duplicate child skipped (similar/unclear/exact) — others still created
const mixed = { tool_call_count: 1, results: [
  { index: 0, status: "none" },
  { index: 1, status: "similar", issue: { key: "RPL-50", parent: "RPL-286" } },
  { index: 2, status: "exact_duplicate", issue: { key: "RPL-51", parent: "RPL-286" } },
  { index: 3, status: "failed" },
] };
const four = [mkItem("D0"), mkItem("D1"), mkItem("D2"), mkItem("D3")];
s = toPreview(four, mixed);
assert.deepEqual(s.required_action.preview.items.map((x) => x.action), ["create", "needs_decision", "skip_reuse", "needs_decision"]);
s = run({ event: "bundle_approval", state: s.state, approval: { status: "approved", preview_id: s.state.preview_id } });
assert.equal(s.required_action.bundle_index, 0);
s = run({ event: "bundle_create_result", state: s.state, result: created(0, "D0") });
assert.equal(s.required_action, null, "only one child is creatable");
assert.equal(s.report.create_call_count, 1);
assert.deepEqual(s.report.skipped.map((x) => x.status), ["needs_human_decision", "skipped_exact_duplicate", "needs_human_decision"]);
// 전부 중복이면 Create 0
s = toPreview([mkItem("X")], { tool_call_count: 1, results: [{ index: 0, status: "similar" }] });
assert.equal(s.required_action, null);
assert.equal(s.report.create_call_count, 0);
// 검색 결과 개수 불일치(증거 불충분)는 Create 0
s = toPreview(four, none(2));
assert.equal(s.required_action, null);
console.log("passed: bundle-duplicate-child-skipped");

// 4. partial failure: no retry, created vs possibly_applied vs not_attempted separated
s = toPreview(items);
s = run({ event: "bundle_approval", state: s.state, approval: { status: "approved", preview_id: s.state.preview_id } });
s = run({ event: "bundle_create_result", state: s.state, result: created(0, "Bundle A") });
assert.equal(s.required_action.bundle_index, 1);
s = run({ event: "bundle_create_result", state: s.state, result: { kind: "timeout", tool_call_count: 1 } });
assert.equal(s.required_action, null, "no automatic retry and no further Create");
assert.deepEqual(s.report.created.map((c) => c.key), ["RPL-100"]);
assert.equal(s.report.possibly_applied.length, 1);
assert.equal(s.report.possibly_applied[0].index, 1);
assert.deepEqual(s.report.not_attempted.map((x) => x.index), [2]);
assert.equal(s.report.create_call_count, 2);
assert.equal(s.report.mutation_status, "possibly_applied");
assert.equal(s.report.automatic_retry, false);
assert.match(s.report.allowed_next_step, /중복 검색/);
const afterStop = run({ event: "bundle_create_result", state: s.state, result: created(1, "Bundle B") });
assert.equal(afterStop.report.created.length, 1, "late result cannot revive a stopped bundle");
// 호출 전 거부(400류)는 failed로 분리
s = toPreview(items);
s = run({ event: "bundle_approval", state: s.state, approval: { status: "approved", preview_id: s.state.preview_id } });
s = run({ event: "bundle_create_result", state: s.state, result: { kind: "rejected_before_call", tool_call_count: 0, mutation_status: "not_started" } });
assert.equal(s.report.failed.length, 1);
assert.equal(s.report.not_attempted.length, 2);
assert.equal(s.report.create_call_count, 0);
console.log("passed: bundle-partial-failure-no-retry");

// 5. 필수 필드 누락은 검색 전에 중단
const bad = mkItem("Missing", { product: "" });
s = run({ event: "bundle_start", runtime: "codex", items: [mkItem("OK"), bad], capabilities, runtime_evidence });
assert.equal(s.required_action, null);
assert.equal(s.report.search_attempted, false);
assert.equal(s.report.item_problems[0].index, 1);
// 묶음 안 중복 Summary·Parent, Target Create는 중단
s = run({ event: "bundle_start", runtime: "codex", items: [mkItem("Same"), mkItem("Same")], capabilities, runtime_evidence });
assert.equal(s.required_action, null);
console.log("passed: bundle-missing-required-stops-before-search");

// 6. 단건 경로 불변: 기존 start는 그대로 단건 search action
const single = run({ event: "start", runtime: "codex", contract: mkContract("Single"), metadata: { ...mkItem("Single").metadata, create_metadata: { source: "live_jira_create_metadata", project: "RPL", issue_type: "Task", issue_type_id: "10010", observed_at: new Date().toISOString(), can_create: true, fields: { summary: { required: true }, project: { required: true }, issuetype: { required: true }, priority: { required: false, allowedValues: [{ id: "3", name: "High" }] } } } }, capabilities, runtime_evidence });
assert.equal(single.required_action.type, "jira.search_required");
console.log("passed: single-path-unchanged");

// 7. Create 단계 예전 상태 재적재 → 같은 자식 Create 요청을 다시 내지 않는다(Create 0)
s = toPreview(items);
s = run({ event: "bundle_approval", state: s.state, approval: { status: "approved", preview_id: s.state.preview_id } });
const atChild0 = JSON.parse(JSON.stringify(s.state));
s = run({ event: "bundle_create_result", state: s.state, result: created(0, "Bundle A") });
assert.equal(s.required_action.bundle_index, 1);
const replay = run({ event: "bundle_create_result", state: atChild0, result: created(0, "Bundle A") });
assert.equal(replay.required_action, null, "replayed old state must not re-emit child 1 Create");
assert.equal(replay.report.items[1].status, "not_attempted");
assert.match(replay.report.allowed_next_step, /소비 원장/);
// 정상 진행은 그대로 child 1 결과를 받아 child 2를 낸다
s = run({ event: "bundle_create_result", state: s.state, result: created(1, "Bundle B") });
assert.equal(s.required_action.bundle_index, 2);
// 원장 오류는 fail-closed
s = toPreview(items);
s = run({ event: "bundle_approval", state: s.state, approval: { status: "approved", preview_id: s.state.preview_id } });
const ledgerOk = process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR;
const blocker = path.join(os.tmpdir(), `bundle-ledger-file-${process.pid}`);
fs.writeFileSync(blocker, "not a dir");
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = path.join(blocker, "sub"); // ENOTDIR → 원장 오류
r = run({ event: "bundle_create_result", state: s.state, result: created(0, "Bundle A") });
assert.equal(r.required_action, null);
assert.match(r.report.allowed_next_step, /fail-closed/);
process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR = ledgerOk;
fs.rmSync(blocker, { force: true });
console.log("passed: bundle-create-stage-replay-fail-closed");

// 8. §8.3 설정(metadata.task_83)이 든 자식은 묶음에서 Preview 이전에 거부한다. Legacy Create로 대체하지 않는다(Create 0, 검색 0)
const task83Child = mkItem("Bundle task83", { task_83: { effective: { status: "EFFECTIVE" } } });
const task83Start = run({ event: "bundle_start", runtime: "codex", items: [task83Child, mkItem("Bundle plain")], capabilities, runtime_evidence });
assert.equal(task83Start.required_action, null, "task_83 child must not reach search or Create");
assert.equal(task83Start.report.search_attempted, false);
assert.equal(task83Start.report.create_attempted, false);
assert.equal(task83Start.report.approval_status, "blocked");
assert.ok(task83Start.report.item_problems.some((p) => p.index === 0 && /§8\.3/.test(p.reason)), JSON.stringify(task83Start.report.item_problems));
console.log("passed: bundle-rejects-task83-child");

// RPL-568 (bundle 경로): 수동 입력 origin 또는 출처 누락은 같은 origin URL이어도 verified가 되지 않는다.
// Key·URL은 증거로 보존한다. mcp_resource만 확인 근거다.
const wrongOrigin = "https://wrong.atlassian.net";
function bundleOneWith(evidence) {
  const one = [mkItem("Bundle RPL-568")];
  let b = run({ event: "bundle_start", runtime: "codex", items: one, capabilities, runtime_evidence: evidence });
  b = run({ event: "bundle_search_result", state: b.state, result: none(1) });
  b = run({ event: "bundle_approval", state: b.state, approval: { status: "approved", preview_id: b.state.preview_id } });
  assert.equal(b.required_action.type, "jira.create_required");
  return run({ event: "bundle_create_result", state: b.state, result: { kind: "created", tool_call_count: 1, key: "RPL-100", url: `${wrongOrigin}/browse/RPL-100`, project: "RPL", summary: one[0].contract.Summary } });
}
for (const [name, evidence] of [
  ["manual-source", { jira_site_origin: wrongOrigin, jira_site_origin_source: "manual", adapter: "codex" }],
  ["missing-source", { jira_site_origin: wrongOrigin, adapter: "codex" }],
]) {
  const out = bundleOneWith(evidence);
  assert.notEqual(out.report.verification_status, "verified", name);
  assert.equal(out.report.verification_status, "not_verifiable", name);
  assert.equal(out.report.created.length, 0, name + " not counted as created");
  const kept = out.report.possibly_applied.find((p) => p.index === 0);
  assert.equal(kept?.partial_key, "RPL-100", name + " keeps key evidence");
  assert.equal(kept?.partial_url, `${wrongOrigin}/browse/RPL-100`, name + " keeps URL evidence");
}
const trustedOut = bundleOneWith({ jira_site_origin: wrongOrigin, jira_site_origin_source: "mcp_resource", adapter: "codex" });
assert.equal(trustedOut.report.verification_status, "verified", "mcp_resource keeps the verified bundle path");
console.log("passed: bundle-manual-or-missing-origin-source-not-verified-RPL-568");
