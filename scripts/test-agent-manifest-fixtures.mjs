#!/usr/bin/env node
// FX-AGM: deterministic synthetic fixtures. NOT real runtime/subagent E2E.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateAgentManifest, preflightDispatch, verifyDispatchEvidence, compareEffective } from "./lib/agent-manifest-guard.mjs";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const reviewer = () => ({
  agent_id:"review-51", role:"reviewer", task:"Review fixed-head delta", permissions:"read-only",
  requested:{model:"example-review-model", reasoning:"high", fast:false}, runtime:{id:"synthetic-runtime"},
  authorization:{status:"approved", scope:"read-only Delta review", evidence_ref:"owner-scope-1"},
  target:{base_sha:BASE, head_sha:HEAD}, reviewing_agent_id:"writer-51",
});
const unsupportedRole = role => {
  const manifest = reviewer();
  manifest.agent_id = role + "-51";
  manifest.role = role;
  delete manifest.target;
  delete manifest.reviewing_agent_id;
  return manifest;
};
const writer = () => {
  const manifest = reviewer();
  manifest.agent_id = "writer-51";
  manifest.role = "writer";
  manifest.permissions = "scoped-write";
  delete manifest.reviewing_agent_id;
  manifest.target = {repo:"example/example-repository", branch:"feature/approved-scope", primary_jira:"EXAMPLE-123"};
  return manifest;
};
const capability = () => ({
  runtime_id:"synthetic-runtime", verification_ref:"runtime-observation-1",
  model_selection:{supported:true,evidence_ref:"model-available"},
  reasoning_selection:{supported:true,evidence_ref:"effort-available"},
  fast_override:{supported:true,evidence_ref:"fast-available"},
  independent_context:{supported:true,evidence_ref:"independence-available"},
});
const observation = () => ({
  dispatched:true,
  attestation:{ref:"runtime-dispatch-1",runtime_id:"synthetic-runtime",agent_id:"review-51",
    effective:{model:"example-review-model",reasoning:"high",fast:false},
    independent_context:true,independent_context_ref:"isolated-session-1",
    reviewed:{base_sha:BASE,head_sha:HEAD}},
  reviewed:{base_sha:BASE,head_sha:HEAD},
});
let count=0;
function run(id, mutate, evalFn, expected) {
  const m=reviewer(), c=capability(), o=observation();
  if (mutate) mutate(m,c,o);
  const actual=evalFn(m,c,o);
  assert.equal(actual.code,expected,id+": "+JSON.stringify(actual));
  console.log("PASS "+id+": "+actual.code);
  count++;
}
function runFrom(id, makeManifest, mutate, evalFn, expected) {
  const m=makeManifest(), c=capability(), o=observation();
  if (mutate) mutate(m,c,o);
  const actual=evalFn(m,c,o);
  assert.equal(actual.code,expected,id+": "+JSON.stringify(actual));
  console.log("PASS "+id+": "+actual.code);
  count++;
}
const syntax = m => validateAgentManifest(m);
const preflight = (m,c) => preflightDispatch(m,c);
const post = (m,c,o) => verifyDispatchEvidence(m,o,()=>true); // trusted adapter stub ONLY for synthetic tests
run("FX-AGM-001-valid-manifest",null,syntax,"MANIFEST_VALID");
run("FX-AGM-010-missing-model",m=>{delete m.requested.model},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-011-missing-fast",m=>{delete m.requested.fast},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-012-temporary-research-missing-fast",m=>{m.role="research";delete m.requested.fast},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-013-reviewer-must-be-readonly",m=>{m.permissions="scoped-write"},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-014-missing-fixed-head",m=>{delete m.target.head_sha},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-020-missing-approval",m=>{m.authorization.status="pending"},preflight,"APPROVAL_BLOCKED");
run("FX-AGM-021-fast-override-unavailable",(m,c)=>{c.fast_override.supported=false},preflight,"CAPABILITY_BLOCKED");
run("FX-AGM-022-runtime-unknown",(m,c)=>{delete c.verification_ref},preflight,"CAPABILITY_BLOCKED");
run("FX-AGM-023-context-isolation-unsupported",(m,c)=>{c.independent_context.supported=false},preflight,"CAPABILITY_BLOCKED");
run("FX-AGM-024-capability-positive-synthetic",null,preflight,"READY_TO_DISPATCH");
run("FX-AGM-030-not-dispatched",(m,c,o)=>{o.dispatched=false},post,"NOT_RUN");
run("FX-AGM-031-no-trusted-adapter",null,(m,c,o)=>verifyDispatchEvidence(m,o),"ROUTING_UNVERIFIED");
run("FX-AGM-032-unknown-effective-fast",(m,c,o)=>{o.attestation.effective.fast="UNKNOWN"},post,"ROUTING_UNVERIFIED");
run("FX-AGM-033-inherited-fast-on",(m,c,o)=>{o.attestation.effective.fast=true},post,"SETTING_MISMATCH");
run("FX-AGM-034-quiet-model-fallback",(m,c,o)=>{o.attestation.effective.model="default-model"},post,"SETTING_MISMATCH");
run("FX-AGM-035-unknown-context",(m,c,o)=>{o.attestation.independent_context=false},post,"REVIEW_UNVERIFIED");
run("FX-AGM-036-stale-review-target",(m,c,o)=>{o.attestation.reviewed.head_sha="c".repeat(40)},post,"REVIEW_UNVERIFIED");
run("FX-AGM-037-positive-attestation-synthetic",null,post,"SETTINGS_VERIFIED");
run("FX-AGM-038-fake-attestation-rejected",null,(m,c,o)=>verifyDispatchEvidence(m,o,()=>false),"ROUTING_UNVERIFIED");
run("FX-AGM-015-missing-reasoning",m=>{delete m.requested.reasoning},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-016-reviewer-agent-id-not-distinct",m=>{m.reviewing_agent_id=m.agent_id},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-025-reasoning-support-unavailable",(m,c)=>{c.reasoning_selection.supported=false},preflight,"CAPABILITY_BLOCKED");
run("FX-AGM-026-runtime-id-mismatch",(m,c)=>{c.runtime_id="other-runtime"},preflight,"CAPABILITY_BLOCKED");
run("FX-AGM-039-attestation-agent-id-mismatch",(m,c,o)=>{o.attestation.agent_id="different-agent"},post,"ROUTING_UNVERIFIED");
run("FX-AGM-040-reasoning-fallback",(m,c,o)=>{o.attestation.effective.reasoning="medium"},post,"SETTING_MISMATCH");
run("FX-AGM-041-caller-only-reviewed-target",(m,c,o)=>{delete o.attestation.reviewed},post,"REVIEW_UNVERIFIED");
run("FX-AGM-042-attested-target-mismatch",(m,c,o)=>{o.attestation.reviewed.head_sha="c".repeat(40);o.reviewed.head_sha=HEAD},post,"REVIEW_UNVERIFIED");
run("FX-AGM-043-normalized-unknown-requested-model",m=>{m.requested.model="  unknown  "},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-044-normalized-unknown-effective-model",(m,c,o)=>{o.attestation.effective.model=" UnKnown "},post,"ROUTING_UNVERIFIED");
runFrom("FX-AGM-050-coordinator-targetless-blocked",()=>unsupportedRole("coordinator"),null,preflight,"CAPABILITY_BLOCKED");
runFrom("FX-AGM-051-research-targetless-blocked",()=>unsupportedRole("research"),null,preflight,"CAPABILITY_BLOCKED");
runFrom("FX-AGM-052-coordinator-empty-target-blocked",()=>unsupportedRole("coordinator"),m=>{m.target={}},preflight,"CAPABILITY_BLOCKED");
runFrom("FX-AGM-053-research-empty-target-blocked",()=>unsupportedRole("research"),m=>{m.target={}},preflight,"CAPABILITY_BLOCKED");
runFrom("FX-AGM-054-coordinator-arbitrary-target-blocked",()=>unsupportedRole("coordinator"),m=>{m.target={repo:"example/example-repository",branch:"feature/example",primary_jira:"EXAMPLE-123"}},preflight,"CAPABILITY_BLOCKED");
runFrom("FX-AGM-055-research-arbitrary-target-blocked",()=>unsupportedRole("research"),m=>{m.target={repo:"example/example-repository",branch:"feature/example",primary_jira:"EXAMPLE-123"}},preflight,"CAPABILITY_BLOCKED");
runFrom("FX-AGM-056-coordinator-missing-approval",()=>unsupportedRole("coordinator"),m=>{delete m.authorization.status},preflight,"APPROVAL_BLOCKED");
runFrom("FX-AGM-057-writer-primary-jira-required",writer,m=>{delete m.target.primary_jira},syntax,"F4_PROMPT_INVALID");
runFrom("FX-AGM-058-writer-target-contract-valid",writer,null,preflight,"READY_TO_DISPATCH");
run("FX-AGM-059-reasoning-xhigh-not-aliased",m=>{m.requested.reasoning="xhigh"},syntax,"F4_PROMPT_INVALID");
run("FX-AGM-060-reasoning-ultra-not-aliased",m=>{m.requested.reasoning="ultra"},syntax,"F4_PROMPT_INVALID");
// RPL-482: research dispatch gate (synthetic policy; provider = runtime id, no real model names).
const RP = "synthetic-runtime";
const rtuple = (model, effort, mode = "standard") => ({ provider: RP, model, effort, mode });
const effortsOn = { low: true, medium: true, high: true, xhigh: false, max: false };
const modelRow = (id, family) => ({ provider: RP, family, version: "1", id, enabled: true, efforts: effortsOn, modes: { standard: true, fast: false } });
const researchPolicy = (extraRoles = {}, overrides = {}) => ({
  schema_version: 1, policy_version: "rpl-482-fixture", previous_version: null,
  status: "ACTIVE", approved_by: "owner-fixture", approved_at: "2026-12-17T00:00:00Z",
  models: [modelRow("example-opus", "fixture-opus"), modelRow("example-sonnet", "fixture-sonnet")],
  roles: { research: { allowed: [rtuple("example-opus", "low")], default: [] }, ...extraRoles },
  cost_limits: {}, substitutions: [], evaluation_ref: "eval-ref-rpl-482", ...overrides,
});
const researchRuntime = () => ({ [RP]: { models: ["example-opus", "example-sonnet"], efforts: ["low", "medium", "high"], modes: ["standard"] } });
// Research authority contract (RPL-482): scope "read-only", Owner Jira key ref, repo + read_paths target,
// agent_definition whose .claude/agents tools are read-only. Caller may override fields per case.
const researchManifest = (model, reasoning, role = "research") => ({
  agent_id: role + "-482", role, task: "Read-only fixture research", permissions: "read-only",
  requested: { model, reasoning, fast: false }, runtime: { id: RP },
  authorization: { status: "approved", scope: "read-only", evidence_ref: "RPL-482" },
  target: { repo: "example/example-repository", read_paths: ["docs/", "README.md"] },
  agent_definition: "research-collector",
});
// Synthetic agent-definition directory (temp, removed at exit): one read-only, one with a write tool.
const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fx-agm-482-"));
const agentDef = (name, tools) => fs.writeFileSync(path.join(AGENT_DIR, name + ".md"),
  "---\nname: " + name + "\ndescription: fixture\nmodel: haiku\neffort: low\ntools: " + tools + "\ndisallowedTools: Agent\n---\nbody\n");
agentDef("research-readonly", "Read, Grep, Glob, WebSearch, WebFetch");
agentDef("research-writer", "Read, Grep, Glob, Edit, Write");
// Raw frontmatter bodies for bypass shapes (continuation, duplicate key, unknown key).
const RAW_BODY = "\nbody\n";
const rawDef = (name, frontmatterLines) => fs.writeFileSync(path.join(AGENT_DIR, name + ".md"),
  "---\n" + frontmatterLines.join("\n") + "\n---" + RAW_BODY);
rawDef("research-continuation", ["name: research-continuation", "description: fixture", "model: haiku", "effort: low", "tools: Read,", "  Bash", "disallowedTools: Agent"]);
rawDef("research-duplicate", ["name: research-duplicate", "description: fixture", "model: haiku", "effort: low", "tools: Read, Grep, Glob, WebSearch, WebFetch", "tools: Bash", "disallowedTools: Agent"]);
rawDef("research-hooks", ["name: research-hooks", "description: fixture", "model: haiku", "effort: low", "tools: Read, Grep, Glob, WebSearch, WebFetch", "disallowedTools: Agent", "hooks: PreToolUse"]);
rawDef("research-mcp", ["name: research-mcp", "description: fixture", "model: haiku", "effort: low", "tools: Read, Grep, Glob, WebSearch, WebFetch", "disallowedTools: Agent", "mcpServers: x"]);
rawDef("research-permission", ["name: research-permission", "description: fixture", "model: haiku", "effort: low", "tools: Read, Grep, Glob, WebSearch, WebFetch", "disallowedTools: Agent", "permissionMode: bypassPermissions"]);
const withAgentDir = { agentDefinitionsDir: AGENT_DIR };
function policyCase(id, manifest, options, expectedStatus, expectedCode) {
  const actual = preflightDispatch(manifest, capability(), options);
  assert.equal(actual.status, expectedStatus, id + ": " + JSON.stringify(actual));
  assert.equal(actual.code, expectedCode, id + ": " + JSON.stringify(actual));
  console.log("PASS " + id + ": " + actual.status + "/" + actual.code);
  count++;
}
const withRuntime = (policy, extra = {}) => ({ modelPolicy: policy, runtimeModelCapabilities: researchRuntime(), ...extra });
const withResearch = (manifest, changes) => ({ ...manifest, ...changes });
// 070: the only research READY case. All conditions hold: read-only scope, RPL-<n> ref, repo + read_paths target,
// read-only definition (real .claude/agents/research-collector.md), model policy pass. Still requires capability evidence.
policyCase("FX-AGM-070-research-all-conditions-allowed", researchManifest("example-opus", "low"), withRuntime(researchPolicy()), "READY", "READY_TO_DISPATCH");
// 071-074: model-policy denials and coordinator stay blocked (code = model-policy verdict or CAPABILITY_BLOCKED).
policyCase("FX-AGM-071-research-no-policy-blocked", researchManifest("example-opus", "low"), { runtimeModelCapabilities: researchRuntime() }, "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-072-research-no-roles-research-blocked", researchManifest("example-opus", "low"), withRuntime(researchPolicy({}, { roles: { writer: { allowed: [rtuple("example-opus", "low")], default: [] } } })), "BLOCKED", "ROLE_NOT_ALLOWED");
policyCase("FX-AGM-073-research-sonnet-high-blocked", researchManifest("example-sonnet", "high"), withRuntime(researchPolicy({ research: { allowed: [rtuple("example-opus", "low")], default: [] } })), "BLOCKED", "ROLE_NOT_ALLOWED");
policyCase("FX-AGM-074-coordinator-still-blocked", researchManifest("example-opus", "low", "coordinator"), withRuntime(researchPolicy({ coordinator: { allowed: [rtuple("example-opus", "low")], default: [] } })), "BLOCKED", "CAPABILITY_BLOCKED");
// 076-078: write permission, target without read_paths, empty target.
policyCase("FX-AGM-076-research-scoped-write-blocked", { ...researchManifest("example-opus", "low"), permissions: "scoped-write" }, withRuntime(researchPolicy()), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-077-research-arbitrary-target-blocked", { ...researchManifest("example-opus", "low"), target: { repo: "example/example-repository", branch: "feature/example", primary_jira: "EXAMPLE-123" } }, withRuntime(researchPolicy()), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-078-research-empty-target-blocked", { ...researchManifest("example-opus", "low"), target: {} }, withRuntime(researchPolicy()), "BLOCKED", "CAPABILITY_BLOCKED");
// 079-087 (RPL-482 authority conditions, one miss each). Definitions come from a temp dir unless noted.
policyCase("FX-AGM-079-research-scope-not-read-only-blocked", withResearch(researchManifest("example-opus", "low"), { authorization: { status: "approved", scope: "approved bounded change", evidence_ref: "RPL-482" } }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-080-research-ref-not-jira-blocked", withResearch(researchManifest("example-opus", "low"), { authorization: { status: "approved", scope: "read-only", evidence_ref: "owner-scope-482" } }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-081-research-ref-malformed-key-blocked", withResearch(researchManifest("example-opus", "low"), { authorization: { status: "approved", scope: "read-only", evidence_ref: "rpl-482" } }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-082-research-write-tool-definition-blocked", withResearch(researchManifest("example-opus", "low"), { agent_definition: "research-writer" }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-083-research-definition-missing-blocked", withResearch(researchManifest("example-opus", "low"), { agent_definition: "research-missing" }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-084-research-path-traversal-blocked", withResearch(researchManifest("example-opus", "low"), { target: { repo: "example/example-repository", read_paths: ["docs/../../secret"] } }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-085-research-repo-format-blocked", withResearch(researchManifest("example-opus", "low"), { target: { repo: "example", read_paths: ["docs/"] } }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-086-research-definition-field-missing-blocked", (() => { const m = researchManifest("example-opus", "low"); delete m.agent_definition; return m; })(), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-087-research-injected-readonly-definition-allowed", withResearch(researchManifest("example-opus", "low"), { agent_definition: "research-readonly" }), withRuntime(researchPolicy(), withAgentDir), "READY", "READY_TO_DISPATCH");
// 088-092: strict frontmatter (R1 MAJOR-1). Each bypass shape is a separate FAIL->PASS case.
policyCase("FX-AGM-088-research-tools-continuation-line-blocked", withResearch(researchManifest("example-opus", "low"), { agent_definition: "research-continuation" }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-089-research-duplicate-tools-key-blocked", withResearch(researchManifest("example-opus", "low"), { agent_definition: "research-duplicate" }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-090-research-hooks-key-blocked", withResearch(researchManifest("example-opus", "low"), { agent_definition: "research-hooks" }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-091-research-mcpservers-key-blocked", withResearch(researchManifest("example-opus", "low"), { agent_definition: "research-mcp" }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-092-research-permissionmode-key-blocked", withResearch(researchManifest("example-opus", "low"), { agent_definition: "research-permission" }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
// 093-094: non-string target.repo and agent_definition are rejected, not String()-coerced (R1 MINOR-2).
policyCase("FX-AGM-093-research-repo-array-blocked", withResearch(researchManifest("example-opus", "low"), { target: { repo: ["example/example-repository"], read_paths: ["docs/"] } }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-094-research-definition-array-blocked", withResearch(researchManifest("example-opus", "low"), { agent_definition: ["research-readonly"] }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "CAPABILITY_BLOCKED");
policyCase("FX-AGM-095-research-ref-array-blocked", withResearch(researchManifest("example-opus", "low"), { authorization: { status: "approved", scope: "read-only", evidence_ref: ["RPL-482"] } }), withRuntime(researchPolicy(), withAgentDir), "BLOCKED", "F4_PROMPT_INVALID");
fs.rmSync(AGENT_DIR, { recursive: true, force: true });
{
  const requested = { model: "example-opus", effort: "low", mode: "standard" };
  const mismatch = compareEffective({ requested, effective: { model: "example-opus", effort: "high", mode: "standard" } });
  const unknown = compareEffective({ requested, effective: { model: "example-opus", effort: "UNKNOWN", mode: "standard" } });
  assert.equal(mismatch.status, "MISMATCH");
  assert.equal(unknown.status, "UNKNOWN");
  assert.equal(unknown.label, "UNVERIFIED_CONFIG");
  console.log("PASS FX-AGM-075-effective-mismatch-and-unknown: MISMATCH/UNKNOWN");
  count++;
}
console.log("FX-AGM: "+count+"/"+count+" synthetic fixtures passed");
