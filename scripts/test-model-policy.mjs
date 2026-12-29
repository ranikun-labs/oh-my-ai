#!/usr/bin/env node
// FX-MP: model-policy fixtures. Synthetic "example" IDs in temp dirs only.
// Never reads the real $HOME or XDG config: every env is passed explicitly.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  applyPolicy, describeActivePolicy, diffPolicies, loadExecutionPolicy, readPolicyFile, resolveDefaultLocation,
  resolveDryPolicyPath, resolveExecutionPolicyPath, resolveModelSelection, rollbackPolicy, selectDefault,
  validateModelPolicy, resolveReviewGrade, reviewerDefaults,
} from "./lib/model-policy.mjs";
import { compareEffective, preflightDispatch } from "./lib/agent-manifest-guard.mjs";
import { buildPolicyCheckedCodexExecArgs } from "./lib/cross-runtime-codex-exec.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const CLI = path.join(here, "model-policy.mjs");
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const MODES = ["standard", "fast"];
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "model-policy-test-"));
const fakeHome = path.join(sandbox, "home");
fs.mkdirSync(fakeHome);

const tuple = (model, effort = "high", mode = "standard", provider = "example") => ({ provider, model, effort, mode });
const req = (model, effort = "high", mode = "standard", provider = "example") => ({ provider, model, effort, mode });
const RUNTIME = { example: { models: ["example-small", "example-large"], efforts: [...EFFORTS], modes: [...MODES] } };
const APPROVAL = { status: "ACTIVE", approved_by: "owner-fixture", approved_at: "2026-11-25T00:00:00Z" };

const SMALL_HIGH = tuple("example-small", "high", "standard");
const LARGE_FAST = tuple("example-large", "high", "fast");

// Base ACTIVE policy. roles[role] = {allowed, default}; default rules keyed by runtime + risk.
function basePolicy(overrides = {}) {
  return {
    schema_version: 1,
    policy_version: "v2",
    previous_version: null,
    ...APPROVAL,
    models: [
      { provider: "example", family: "example-family", version: "1", id: "example-small", enabled: true,
        efforts: { low: true, medium: true, high: true, xhigh: false, max: false },
        modes: { standard: true, fast: false } },
      { provider: "example", family: "example-family", version: "2", id: "example-large", enabled: true,
        efforts: { low: true, medium: true, high: true, xhigh: true, max: true },
        modes: { standard: true, fast: true } },
    ],
    roles: {
      writer: {
        allowed: [SMALL_HIGH, LARGE_FAST],
        default: [
          { runtime: "example-runtime", risk: "*", ...SMALL_HIGH },
          { runtime: "*", risk: "low", ...SMALL_HIGH },
          { runtime: "*", risk: "*", ...LARGE_FAST },
        ],
      },
    },
    cost_limits: { "example-task": { requires_approval: true } },
    substitutions: [],
    evaluation_ref: "eval-ref-a",
    ...overrides,
  };
}
// The trusted dispatcher supplies policy and capability separately from the execution request.
{
  const request = {
    mode: "NEW", model: SMALL_HIGH.model, effort: SMALL_HIGH.effort,
    sandbox: "read-only", cwd: "/fixture/worktree", outputLastMessagePath: "/fixture/output",
    role: "writer", provider: "untrusted-provider", fast: true,
  };
  const context = {
    policy: basePolicy(), role: "writer", provider: "example", mode: "standard",
    runtimeCapabilities: { example: { ...RUNTIME.example, by_model: {
      "example-small": { efforts: ["high"], modes: ["standard"] },
    } } }, platform: "linux",
  };
  for (const invocation of [
    request,
    { ...request, mode: "RESUME", resumeThreadId: "00000000-0000-0000-0000-000000000001" },
  ]) {
    const allowed = buildPolicyCheckedCodexExecArgs(invocation, context);
    assert.equal(allowed.status, "READY");
    assert.equal(allowed.argv[allowed.argv.indexOf("-m") + 1], SMALL_HIGH.model);
    assert.ok(allowed.argv.includes("model_reasoning_effort=high"));
  }
  const rejected = [
    [request, { ...context, policy: undefined }, "POLICY_MISSING"],
    [request, { ...context, runtimeCapabilities: undefined }, "RUNTIME_UNSUPPORTED"],
    [request, { ...context, role: "reviewer" }, "ROLE_NOT_ALLOWED"],
    [request, { ...context, mode: "fast" }, "MODE_DISABLED"],
    [{ ...request, effort: "xhigh" }, context, "EFFORT_DISABLED"],
  ];
  for (const [invocation, evidence, code] of rejected) {
    assert.deepEqual(buildPolicyCheckedCodexExecArgs(invocation, evidence), {
      status: "BLOCKED", code,
      attemptBoundary: { claim_status: "NOT_ACQUIRED", dispatch_status: "NOT_RUN" },
    });
  }
  for (const evidence of [
    RUNTIME.example,
    { ...RUNTIME.example, by_model: null },
    { ...RUNTIME.example, by_model: {} },
    { ...RUNTIME.example, by_model: { "example-small": false } },
    { ...RUNTIME.example, by_model: { "example-small": { efforts: ["high"] } } },
    { ...RUNTIME.example, by_model: { "example-small": { efforts: ["high", null], modes: ["standard"] } } },
  ]) {
    const result = buildPolicyCheckedCodexExecArgs(request, {
      ...context, runtimeCapabilities: { example: evidence },
    });
    assert.equal(result.code, "RUNTIME_UNSUPPORTED", "model evidence must not fall back to provider support");
    assert.equal(result.argv, undefined);
  }
  let effortReads = 0;
  const dynamicRequest = { ...request, get effort() { effortReads++; return "high"; } };
  const checked = buildPolicyCheckedCodexExecArgs(dynamicRequest, context);
  assert.equal(checked.status, "READY");
  assert.equal(effortReads, 1, "the policy and argv must use the same effort snapshot");
}
// Disabling a model also drops role defaults that select it: a default that points at an OFF
// option is POLICY_INVALID by design, so the owner must move the default in the same change.
const withModel = (policy, id, patch) => {
  const copy = structuredClone(policy);
  Object.assign(copy.models.find(m => m.id === id), patch);
  if (patch.enabled === false) {
    for (const entry of Object.values(copy.roles)) entry.default = entry.default.filter(rule => rule.model !== id);
  }
  return copy;
};
const resolve = (policy, role, requested, runtime = RUNTIME, extra = {}) =>
  resolveModelSelection({ policy, role, requested, runtimeCapabilities: runtime, ...extra });
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n"); };

// Isolated env: XDG config under the sandbox; HOME is the fake home. Never the real one.
function isolatedEnv(name, extra = {}) {
  const cfg = path.join(sandbox, name, "cfg");
  fs.mkdirSync(cfg, { recursive: true });
  return {
    env: { HOME: fakeHome, XDG_CONFIG_HOME: cfg, ...extra },
    defaultFile: path.join(cfg, "oh-my-ai", "model-policy.json"),
    dir: path.join(cfg, "oh-my-ai"),
  };
}

const writerManifest = () => ({
  agent_id: "writer-fx", role: "writer", task: "Implement the approved bounded change", permissions: "scoped-write",
  requested: { provider: "example", model: "example-small", reasoning: "high", fast: false },
  runtime: { id: "example-runtime" },
  authorization: { status: "approved", scope: "approved bounded change", evidence_ref: "owner-scope-1" },
  target: { repo: "example/example-repository", branch: "feature/approved-scope", primary_jira: "EXAMPLE-123" },
});
const writerCapability = () => ({
  runtime_id: "example-runtime", verification_ref: "runtime-observation-1",
  model_selection: { supported: true, evidence_ref: "model-available" },
  reasoning_selection: { supported: true, evidence_ref: "effort-available" },
  fast_override: { supported: true, evidence_ref: "fast-available" },
});

const cases = [];
const check = (name, fn) => cases.push({ name, fn });

check("FX-MP-001 model OFF denies every effort and mode", () => {
  const policy = withModel(basePolicy(), "example-small", { enabled: false });
  for (const effort of EFFORTS) for (const mode of MODES) {
    const r = resolve(policy, "writer", req("example-small", effort, mode));
    assert.equal(r.status, "DENY");
    assert.equal(r.code, "MODEL_DISABLED");
  }
});

check("FX-MP-002 effort ON/OFF per level; xhigh representable and default OFF", () => {
  const policy = basePolicy();
  assert.equal(resolve(policy, "writer", req("example-small", "xhigh", "standard")).code, "EFFORT_DISABLED");
  assert.equal(resolve(policy, "writer", req("example-small", "max", "standard")).code, "EFFORT_DISABLED");
  assert.equal(resolve(policy, "writer", req("example-small", "high", "standard")).status, "ALLOW");
  // A model that lists xhigh as ON can represent it; unlisted levels are OFF by default.
  const omitted = structuredClone(policy);
  delete omitted.models[0].efforts.xhigh;
  assert.equal(validateModelPolicy(omitted).valid, true);
  assert.equal(resolve(omitted, "writer", req("example-small", "xhigh", "standard")).code, "EFFORT_DISABLED");
  const xhighOn = structuredClone(policy);
  xhighOn.models[1].efforts.xhigh = true;
  xhighOn.roles.writer.allowed.push(tuple("example-large", "xhigh", "standard"));
  assert.equal(validateModelPolicy(xhighOn).valid, true);
  assert.equal(resolve(xhighOn, "writer", req("example-large", "xhigh", "standard")).status, "ALLOW");
});

check("FX-MP-003 standard and fast are independent switches", () => {
  const policy = basePolicy();
  assert.equal(resolve(policy, "writer", req("example-small", "high", "fast")).code, "MODE_DISABLED");
  assert.equal(resolve(policy, "writer", req("example-small", "high", "standard")).status, "ALLOW");
  // Fast ON with standard OFF: fast allowed, standard denied.
  const fastOnly = structuredClone(policy);
  fastOnly.models[0].modes = { standard: false, fast: true };
  fastOnly.roles.writer.allowed = [tuple("example-small", "high", "fast")];
  fastOnly.roles.writer.default = [];
  assert.equal(resolve(fastOnly, "writer", req("example-small", "high", "fast")).status, "ALLOW");
  assert.equal(resolve(fastOnly, "writer", req("example-small", "high", "standard")).code, "MODE_DISABLED");
});

check("FX-MP-004 role not allowed denies (unknown role, unlisted tuple)", () => {
  const policy = basePolicy();
  assert.equal(resolve(policy, "reviewer", req("example-small", "high", "standard")).code, "ROLE_NOT_ALLOWED");
  assert.equal(resolve(policy, "ghost", req("example-small", "high", "standard")).code, "ROLE_NOT_ALLOWED");
  assert.equal(resolve(policy, "writer", req("example-small", "low", "standard")).code, "ROLE_NOT_ALLOWED");
});

check("FX-MP-005 unknown model and unknown provider deny (unlisted = disabled)", () => {
  const policy = basePolicy();
  assert.equal(resolve(policy, "writer", req("example-unlisted", "high", "standard")).code, "UNKNOWN_MODEL");
  assert.equal(resolve(policy, "writer", req("example-small", "high", "standard", "other")).code, "UNKNOWN_MODEL");
});

check("FX-MP-006 substitution only when the exact pair is listed; no implicit fallback", () => {
  const requested = req("example-large", "high", "standard");
  const substitute = req("example-small", "high", "standard");
  const disabled = withModel(basePolicy(), "example-large", { enabled: false });
  assert.equal(resolve(disabled, "writer", requested).code, "MODEL_DISABLED");
  assert.equal(resolve(disabled, "writer", requested, RUNTIME, { substitute }).code, "SUBSTITUTION_NOT_APPROVED");
  const other = basePolicy({ substitutions: [{ from: requested, to: req("example-large", "medium", "standard") }] });
  assert.equal(resolve(withModel(other, "example-large", { enabled: false }), "writer", requested, RUNTIME, { substitute }).code, "SUBSTITUTION_NOT_APPROVED");
  const approved = withModel(basePolicy({ substitutions: [{ from: requested, to: substitute }] }), "example-large", { enabled: false });
  const allowed = resolve(approved, "writer", requested, RUNTIME, { substitute });
  assert.equal(allowed.status, "ALLOW");
  assert.deepEqual(allowed.resolved, substitute);
  assert.deepEqual(allowed.substituted_for, requested);
  const deadSub = withModel(approved, "example-small", { enabled: false });
  assert.equal(resolve(deadSub, "writer", requested, RUNTIME, { substitute }).code, "MODEL_DISABLED");
  assert.equal(resolve(approved, "writer", requested, {}, { substitute }).code, "RUNTIME_UNSUPPORTED");
});

check("FX-MP-007 invalid policy yields POLICY_INVALID (including new schema rules)", () => {
  const mutators = {
    "schema_version 2": p => { p.schema_version = 2; },
    "unknown effort key": p => { p.models[0].efforts.ultra = true; },
    "unknown mode key": p => { p.models[0].modes.turbo = true; },
    "duplicate model": p => { p.models.push(structuredClone(p.models[0])); },
    "allowed references unknown model": p => { p.roles.writer.allowed.push(tuple("example-ghost")); },
    "previous_version equals policy_version": p => { p.previous_version = "v2"; },
    "unsafe policy_version": p => { p.policy_version = "bad/version"; },
    "unknown top-level key": p => { p.secret_thing = true; },
    "missing roles": p => { delete p.roles; },
    "non-boolean enabled": p => { p.models[0].enabled = "yes"; },
    "legacy top-level default removed": p => { p.default = SMALL_HIGH; },
    "unknown status": p => { p.status = "PUBLISHED"; },
    "ACTIVE without approved_by": p => { delete p.approved_by; },
    "ACTIVE with bad approved_at": p => { p.approved_at = "not-a-time"; },
    "DRAFT carrying approval": p => { p.status = "DRAFT-review"; },
    "model missing family": p => { delete p.models[0].family; },
    "default not in allowed": p => { p.roles.writer.default.push({ runtime: "x", risk: "high", ...tuple("example-small", "low", "standard") }); },
    "default selects an OFF option": p => {
      p.roles.writer.allowed.push(tuple("example-small", "xhigh", "standard"));
      p.roles.writer.default.push({ runtime: "x", risk: "high", ...tuple("example-small", "xhigh", "standard") });
    },
    "duplicate default runtime/risk": p => { p.roles.writer.default.push({ runtime: "*", risk: "low", ...LARGE_FAST }); },
    "invalid default risk": p => { p.roles.writer.default[0].risk = "critical"; },
    "unknown role key": p => { p.roles.writer.fallback = []; },
  };
  for (const [name, mutate] of Object.entries(mutators)) {
    const policy = basePolicy();
    mutate(policy);
    assert.equal(validateModelPolicy(policy).valid, false, name);
    assert.equal(resolve(policy, "writer", req("example-small", "high", "standard")).code, "POLICY_INVALID", name);
  }
  const file = path.join(sandbox, "invalid-json.json");
  fs.writeFileSync(file, "{not json");
  assert.equal(readPolicyFile(file).status, "POLICY_INVALID");
});

check("FX-MP-008 missing policy yields POLICY_MISSING; require-policy blocks; default is unchanged", () => {
  assert.equal(resolve(undefined, "writer", req("example-small")).code, "POLICY_MISSING");
  assert.equal(readPolicyFile(path.join(sandbox, "does-not-exist.json")).status, "POLICY_MISSING");
  const manifest = writerManifest();
  assert.equal(preflightDispatch(manifest, writerCapability()).status, "READY");
  const required = preflightDispatch(manifest, writerCapability(), { requireModelPolicy: true });
  assert.equal(required.status, "BLOCKED");
  assert.equal(required.code, "POLICY_MISSING");
});

check("FX-MP-009 status: draft and active files; approval fields required for ACTIVE", () => {
  const draft = basePolicy({ status: "DRAFT", approved_by: undefined, approved_at: undefined });
  delete draft.approved_by;
  delete draft.approved_at;
  assert.equal(validateModelPolicy(draft).valid, true);
  assert.equal(resolve(draft, "writer", req("example-small", "high", "standard")).code, "POLICY_NOT_APPROVED");
  const active = basePolicy();
  assert.equal(resolve(active, "writer", req("example-small", "high", "standard")).status, "ALLOW");
});

check("FX-MP-010 evaluation_ref never changes a decision", () => {
  const variants = [basePolicy({ evaluation_ref: "ref-a" }), basePolicy({ evaluation_ref: "ref-b" }), basePolicy({ evaluation_ref: null })];
  const requests = [req("example-small", "high", "standard"), req("example-small", "xhigh", "standard"), req("example-small", "high", "fast"), req("example-large", "high", "fast")];
  for (const r of requests) {
    const outputs = variants.map(v => JSON.stringify(resolve(v, "writer", r)));
    assert.equal(new Set(outputs).size, 1, JSON.stringify(r));
  }
});

check("FX-MP-010b missing role and missing runtime evidence are named separately, codes unchanged", () => {
  const policy = basePolicy();
  const noRole = resolveModelSelection({ policy, role: undefined, requested: SMALL_HIGH, runtimeCapabilities: RUNTIME });
  assert.equal(noRole.code, "ROLE_NOT_ALLOWED");
  assert.match(noRole.reasons.join(" "), /역할 정보 없음/);
  assert.doesNotMatch(noRole.reasons.join(" "), /실행 환경 정보 없음/);
  const noEnv = resolveModelSelection({ policy, role: "writer", requested: SMALL_HIGH });
  assert.equal(noEnv.code, "RUNTIME_UNSUPPORTED");
  assert.match(noEnv.reasons.join(" "), /실행 환경 정보 없음/);
  assert.doesNotMatch(noEnv.reasons.join(" "), /역할 정보 없음/);
});
check("FX-MP-011 runtime capability is checked separately, fails closed, and supports per-model narrowing", () => {
  const policy = basePolicy();
  const noRuntime = resolveModelSelection({ policy, role: "writer", requested: req("example-small", "high", "standard") });
  assert.equal(noRuntime.code, "RUNTIME_UNSUPPORTED");
  const noFast = { example: { models: ["example-large"], efforts: [...EFFORTS], modes: ["standard"] } };
  assert.equal(resolve(policy, "writer", req("example-large", "high", "fast"), noFast).code, "RUNTIME_UNSUPPORTED");
  const disabled = withModel(policy, "example-small", { enabled: false });
  assert.equal(resolveModelSelection({ policy: disabled, role: "writer", requested: req("example-small", "high", "standard") }).code, "MODEL_DISABLED");
  // Per-model narrowing: runtime supports only low/standard for the small model.
  const narrowed = { example: { ...RUNTIME.example, by_model: { "example-small": { efforts: ["low"], modes: ["standard"] } } } };
  assert.equal(resolve(policy, "writer", req("example-small", "high", "standard"), narrowed).code, "RUNTIME_UNSUPPORTED");
  assert.equal(resolve(policy, "writer", req("example-large", "high", "fast"), narrowed).code, "RUNTIME_UNSUPPORTED");
});

check("FX-MP-012 provider-compat with a real public model ID (temp policy only)", () => {
  const policy = basePolicy({
    models: [{ provider: "anthropic", family: "claude-haiku", version: "5.5", id: "claude-haiku-5-5", enabled: true,
      efforts: { high: true, xhigh: true }, modes: { standard: true } }],
    roles: { writer: { allowed: [tuple("claude-haiku-5-5", "high", "standard", "anthropic")], default: [] } },
  });
  const runtime = { anthropic: { models: ["claude-haiku-5-5"], efforts: ["high"], modes: ["standard"] } };
  assert.equal(resolve(policy, "writer", req("claude-haiku-5-5", "high", "standard", "anthropic"), runtime).status, "ALLOW");
  assert.equal(resolve(policy, "writer", req("claude-haiku-5-5", "xhigh", "standard", "anthropic"), runtime).code, "ROLE_NOT_ALLOWED");
  const widened = structuredClone(policy);
  widened.roles.writer.allowed.push(tuple("claude-haiku-5-5", "xhigh", "standard", "anthropic"));
  assert.equal(resolve(widened, "writer", req("claude-haiku-5-5", "xhigh", "standard", "anthropic"), runtime).code, "RUNTIME_UNSUPPORTED");
});

check("FX-MP-013 describeActivePolicy summarizes the execution location; advisory cost_limits listed", () => {
  const iso = isolatedEnv("describe");
  writeJson(iso.defaultFile, basePolicy({ previous_version: "v1" }));
  const summary = describeActivePolicy(iso.env);
  assert.equal(summary.status, "VALID");
  assert.equal(summary.policy_version, "v2");
  assert.equal(summary.previous_copy_available, false);
  assert.deepEqual(summary.roles, ["writer"]);
  assert.deepEqual(summary.enabled_models.map(m => m.id), ["example-small", "example-large"]);
  assert.deepEqual(summary.advisory, ["cost_limits"]);
  const absent = describeActivePolicy(isolatedEnv("describe-absent").env);
  assert.equal(absent.status, "POLICY_MISSING");
});

check("FX-MP-013b describeActivePolicy exposes approval state: ACTIVE fields, DRAFT policy_status, missing unchanged", () => {
  const active = isolatedEnv("describe-approval-active");
  writeJson(active.defaultFile, basePolicy({ previous_version: "v1" }));
  const activeSummary = describeActivePolicy(active.env);
  assert.equal(activeSummary.status, "VALID");
  assert.equal(activeSummary.policy_status, "ACTIVE");
  assert.equal(activeSummary.approved_by, "o***", "approver masked by default");
  assert.equal(activeSummary.approved_at, "2026-11-25T00:00:00Z");
  assert.equal(activeSummary.policy_version, "v2");
  const fullSummary = describeActivePolicy(active.env, { showApprover: true });
  assert.equal(fullSummary.approved_by, "owner-fixture");
  assert.equal(fullSummary.approved_at, "2026-11-25T00:00:00Z");
  const cliActive = spawnSync(process.execPath, [CLI, "status"], { encoding: "utf8", env: { PATH: process.env.PATH, ...active.env } });
  assert.equal(JSON.parse(cliActive.stdout).approved_by, "o***");
  assert.equal(JSON.parse(cliActive.stdout).approved_at, "2026-11-25T00:00:00Z");
  assert.ok(!cliActive.stdout.includes("owner-fixture"), "full approver must not leak without --show-approver");
  const cliFull = spawnSync(process.execPath, [CLI, "status", "--show-approver"], { encoding: "utf8", env: { PATH: process.env.PATH, ...active.env } });
  assert.equal(JSON.parse(cliFull.stdout).approved_by, "owner-fixture");
  assert.equal(cliFull.status, 0);

  const draft = isolatedEnv("describe-approval-draft");
  const draftPolicy = basePolicy({ status: "DRAFT", policy_version: "v3", previous_version: "v2" });
  delete draftPolicy.approved_by;
  delete draftPolicy.approved_at;
  writeJson(draft.defaultFile, draftPolicy);
  const draftSummary = describeActivePolicy(draft.env);
  assert.equal(draftSummary.status, "POLICY_NOT_APPROVED");
  assert.equal(draftSummary.policy_status, "DRAFT");
  assert.equal(draftSummary.approved_by, null);
  assert.equal(draftSummary.approved_at, null);
  assert.equal(draftSummary.policy_version, undefined);
  assert.deepEqual(draftSummary.advisory, ["cost_limits"]);

  const missing = describeActivePolicy(isolatedEnv("describe-approval-missing").env);
  assert.equal(missing.status, "POLICY_MISSING");
  assert.equal("policy_status" in missing, false);
  assert.equal("approved_by" in missing, false);
  assert.equal("approved_at" in missing, false);

  const cliEnv = isolatedEnv("describe-approval-cli");
  writeJson(cliEnv.defaultFile, draftPolicy);
  const cli = spawnSync(process.execPath, [CLI, "status"], { encoding: "utf8", env: { PATH: process.env.PATH, ...cliEnv.env } });
  const cliOut = JSON.parse(cli.stdout);
  assert.equal(cliOut.status, "POLICY_NOT_APPROVED");
  assert.equal(cliOut.policy_status, "DRAFT");
  assert.equal(cliOut.approved_by, null);
  assert.equal(cliOut.approved_at, null);
  assert.equal(cli.status, 1);
  // Draft summaries stay minimal: no policy body (models, roles, evaluation_ref) leaks into status output.
  for (const key of ["models", "roles", "evaluation_ref", "enabled_models", "policy_version"]) assert.equal(key in cliOut, false, key);
});

check("FX-MP-014 example template validates as a DRAFT placeholder and never executes", () => {
  const file = path.join(root, "profiles/example/model-policy.json.example");
  const read = readPolicyFile(file);
  assert.equal(read.status, "VALID", read.errors.join("; "));
  assert.equal(read.policy.status, "DRAFT");
  assert.equal(read.policy.models.some(m => m.enabled === true), false);
  assert.equal(resolveModelSelection({ policy: read.policy, role: "role-placeholder", requested: req("model-id-placeholder", "high", "standard", "provider-placeholder"), runtimeCapabilities: {} }).code, "POLICY_NOT_APPROVED");
});

check("FX-MP-015 guard gate: policy ALLOW/DENY, fail-closed runtime, draft object denied, env-loaded execution policy", () => {
  const manifest = writerManifest();
  const cap = writerCapability();
  const policy = basePolicy();
  assert.equal(preflightDispatch(manifest, cap, { modelPolicy: policy, runtimeModelCapabilities: RUNTIME }).status, "READY");
  const denied = preflightDispatch(manifest, cap, { modelPolicy: withModel(policy, "example-small", { enabled: false }), runtimeModelCapabilities: RUNTIME });
  assert.equal(denied.status, "BLOCKED");
  assert.equal(denied.code, "MODEL_DISABLED");
  const fastManifest = writerManifest();
  fastManifest.requested.fast = true;
  assert.equal(preflightDispatch(fastManifest, cap, { modelPolicy: policy, runtimeModelCapabilities: RUNTIME }).code, "MODE_DISABLED");
  assert.equal(preflightDispatch(manifest, cap, { modelPolicy: policy }).code, "RUNTIME_UNSUPPORTED");
  const draft = basePolicy({ status: "DRAFT" });
  delete draft.approved_by;
  delete draft.approved_at;
  assert.equal(preflightDispatch(manifest, cap, { modelPolicy: draft, runtimeModelCapabilities: RUNTIME }).code, "POLICY_NOT_APPROVED");
  // Env-loaded: the guard reads the execution location only.
  const iso = isolatedEnv("guard-env");
  writeJson(iso.defaultFile, policy);
  assert.equal(preflightDispatch(manifest, cap, { modelPolicyEnv: iso.env, runtimeModelCapabilities: RUNTIME }).status, "READY");
  const empty = isolatedEnv("guard-env-empty");
  assert.equal(preflightDispatch(manifest, cap, { modelPolicyEnv: empty.env, runtimeModelCapabilities: RUNTIME }).code, "POLICY_MISSING");
});

check("FX-MP-016 CLI status, validate, check, usage exit codes (temp env only)", () => {
  const iso = isolatedEnv("cli");
  const runtimeFile = path.join(iso.dir, "runtime.json");
  writeJson(iso.defaultFile, basePolicy());
  writeJson(runtimeFile, RUNTIME);
  const run = (args, env = iso.env) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  const status = run(["status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).status, "VALID");
  const validate = run(["validate", "--runtime-capabilities", runtimeFile]);
  assert.equal(validate.status, 0, validate.stdout);
  const allow = run(["check", "--role", "writer", "--model", "example-small", "--effort", "high", "--mode", "standard", "--runtime-capabilities", runtimeFile]);
  assert.equal(allow.status, 0, allow.stdout);
  assert.equal(JSON.parse(allow.stdout).code, "ALLOW");
  const deny = run(["check", "--role", "writer", "--model", "example-small", "--effort", "high", "--mode", "fast", "--runtime-capabilities", runtimeFile]);
  assert.equal(deny.status, 1);
  assert.equal(JSON.parse(deny.stdout).code, "MODE_DISABLED");
  assert.equal(run(["check", "--role", "writer"]).status, 2);
  assert.equal(run(["bogus"]).status, 2);
});

check("FX-MP-017 draft: allowed for validate/diff, rejected for execution, env override cannot unlock", () => {
  const iso = isolatedEnv("draft-unlock");
  const draftFile = path.join(sandbox, "draft-unlock", "candidate-draft.json");
  const draft = basePolicy({ status: "DRAFT", policy_version: "v3" });
  delete draft.approved_by;
  delete draft.approved_at;
  writeJson(draftFile, draft);
  // validate and diff accept the draft.
  assert.equal(readPolicyFile(draftFile).status, "VALID");
  assert.equal(diffPolicies(null, draft).status, "DIFFED");
  // Pointing the env override at the draft does NOT make it executable (default location is used).
  const pointed = { ...iso.env, OH_MY_AI_MODEL_POLICY: draftFile };
  assert.equal(resolveExecutionPolicyPath(pointed).path, iso.defaultFile);
  assert.equal(resolveDryPolicyPath(pointed), path.resolve(draftFile));
  assert.equal(loadExecutionPolicy(pointed).status, "POLICY_MISSING");
  // Even with a valid ACTIVE default present, an override without allow_path_override is ignored.
  writeJson(iso.defaultFile, basePolicy());
  const ignored = loadExecutionPolicy({ ...iso.env, OH_MY_AI_MODEL_POLICY: draftFile });
  assert.equal(ignored.status, "VALID");
  // The sandbox XDG_CONFIG_HOME moves the default location away from $HOME/.config, so the label is xdg.
  assert.equal(ignored.via, "xdg");
  // A DRAFT default can never execute, whatever the env says.
  writeJson(iso.defaultFile, draft);
  assert.equal(loadExecutionPolicy(iso.env).status, "POLICY_NOT_APPROVED");
  assert.equal(guardStatus(iso.env), "POLICY_NOT_APPROVED");
});

function guardStatus(env) {
  return preflightDispatch(writerManifest(), writerCapability(), { modelPolicyEnv: env, runtimeModelCapabilities: RUNTIME }).code;
}

check("FX-MP-018 override is honored only when the ACTIVE default file sets allow_path_override", () => {
  const iso = isolatedEnv("override-allowed");
  const elsewhere = path.join(sandbox, "override-allowed", "elsewhere.json");
  writeJson(elsewhere, basePolicy({ policy_version: "v9", allow_path_override: false }));
  writeJson(iso.defaultFile, basePolicy({ policy_version: "v1", allow_path_override: true }));
  const via = loadExecutionPolicy({ ...iso.env, OH_MY_AI_MODEL_POLICY: elsewhere });
  assert.equal(via.status, "VALID");
  assert.equal(via.via, "override");
  assert.equal(via.policy.policy_version, "v9");
  // Dry validate/diff honor the override path directly.
  assert.equal(resolveDryPolicyPath({ ...iso.env, OH_MY_AI_MODEL_POLICY: elsewhere }), path.resolve(elsewhere));
});

check("FX-MP-019 unsupported option enabled -> POLICY_INVALID at validate; runtime gap at resolve -> RUNTIME_UNSUPPORTED (no conversion)", () => {
  const policy = basePolicy();
  policy.models[1].efforts.xhigh = true;
  policy.roles.writer.allowed.push(tuple("example-large", "xhigh", "standard"));
  const narrowRuntime = { example: { models: ["example-small", "example-large"], efforts: ["low", "medium", "high"], modes: [...MODES] } };
  const verdict = validateModelPolicy(policy, { runtimeCapabilities: narrowRuntime });
  assert.equal(verdict.valid, false);
  assert.ok(verdict.errors.some(e => e.includes("efforts.xhigh enabled but not declared")), verdict.errors.join("; "));
  assert.equal(validateModelPolicy(policy, { runtimeCapabilities: RUNTIME }).valid, true);
  // Undeclared mode and undeclared model are also rejected at validate time.
  const fastOff = structuredClone(basePolicy());
  assert.equal(validateModelPolicy(fastOff, { runtimeCapabilities: { example: { models: ["example-small", "example-large"], efforts: [...EFFORTS], modes: ["standard"] } } }).valid, false);
  // Resolve: the same selection is RUNTIME_UNSUPPORTED, and the code never converts it to another effort.
  const r = resolve(policy, "writer", req("example-large", "xhigh", "standard"), narrowRuntime);
  assert.equal(r.code, "RUNTIME_UNSUPPORTED");
  assert.equal(r.resolved, undefined);
});

check("FX-MP-020 default selection: most-specific wins, deterministic, NO_DEFAULT blocks", () => {
  const policy = basePolicy();
  const pick = (runtime, risk) => selectDefault({ policy, role: "writer", runtime, risk });
  // exact runtime + exact risk is not present: exact runtime beats exact risk (runtime weighs more).
  assert.equal(pick("example-runtime", "low").rule.runtime, "example-runtime");
  assert.deepEqual(pick("example-runtime", "low").selection, SMALL_HIGH);
  // exact runtime, wildcard risk beats the (*,*) catch-all for the same runtime.
  assert.deepEqual(pick("example-runtime", "high").selection, SMALL_HIGH);
  assert.deepEqual(pick("example-runtime", "high").rule, { runtime: "example-runtime", risk: "*" });
  // other runtime: exact risk rule beats the catch-all.
  assert.deepEqual(pick("other-runtime", "low").selection, SMALL_HIGH);
  assert.deepEqual(pick("other-runtime", "low").rule, { runtime: "*", risk: "low" });
  // other runtime, other risk: catch-all.
  assert.deepEqual(pick("other-runtime", "high").rule, { runtime: "*", risk: "*" });
  // Deterministic: repeated calls give the same answer and never call any AI.
  assert.deepEqual(pick("other-runtime", "high"), pick("other-runtime", "high"));
  // No rule for role -> NO_DEFAULT; the caller must not fall back.
  assert.equal(selectDefault({ policy, role: "reviewer", runtime: "example-runtime", risk: "low" }).code, "NO_DEFAULT");
  const noDefaults = basePolicy();
  noDefaults.roles.writer.default = [];
  assert.equal(selectDefault({ policy: noDefaults, role: "writer", runtime: "example-runtime", risk: "low" }).code, "NO_DEFAULT");
  // Wildcard or unknown risk as the selection key is not a concrete choice -> NO_DEFAULT.
  assert.equal(selectDefault({ policy, role: "writer", runtime: "*", risk: "low" }).code, "NO_DEFAULT");
  assert.equal(selectDefault({ policy, role: "writer", runtime: "example-runtime", risk: "critical" }).code, "NO_DEFAULT");
  // Draft policy cannot select a default.
  const draft = basePolicy({ status: "DRAFT" });
  delete draft.approved_by;
  delete draft.approved_at;
  assert.equal(selectDefault({ policy: draft, role: "writer", runtime: "example-runtime", risk: "low" }).code, "POLICY_NOT_APPROVED");
  // Selected default still has to pass the resolver (runtime support is checked there).
  const chosen = pick("example-runtime", "low").selection;
  assert.equal(resolve(policy, "writer", { provider: chosen.provider, model: chosen.model, effort: chosen.effort, mode: chosen.mode }).status, "ALLOW");
});

check("FX-MP-021 diff reports ON/OFF and role default changes vs active", () => {
  const active = basePolicy();
  const candidate = structuredClone(active);
  candidate.policy_version = "v3";
  candidate.previous_version = "v2";
  candidate.models[0].modes.fast = true;
  candidate.models[1].efforts.max = false;
  candidate.roles.writer.default[2] = { runtime: "*", risk: "*", ...SMALL_HIGH };
  const report = diffPolicies(active, candidate);
  assert.equal(report.summary.on, 1);
  assert.equal(report.summary.off, 1);
  assert.equal(report.summary.role_default_changes, 1);
  assert.equal(report.changes.find(c => c.path.includes("example-small") && c.path.endsWith("modes.fast")).change, "ON");
  assert.equal(report.changes.find(c => c.path.includes("example-large") && c.path.endsWith("efforts.max")).change, "OFF");
  assert.equal(report.changes.find(c => c.path.includes(".default[")).change, "CHANGED");
  // Diff against no active shows everything as new and never throws.
  assert.equal(diffPolicies(null, active).active_version, null);
  // Identical policies have no changes.
  assert.equal(diffPolicies(active, structuredClone(active)).changes.length, 0);
});

// Test-only seam: an in-process confirmation that stands in for an operator at a TTY.
// Production paths: the CLI passes isTTY = stdin is a TTY and a typed-version prompt. Env vars cannot set this.
const SCRIPTED_TTY = { isTTY: true, confirm: () => true };

check("FX-MP-022 apply: ACTIVE candidate, chained previous_version, archive first, 0600, drafts refused", () => {
  const iso = isolatedEnv("apply");
  const v1 = basePolicy({ policy_version: "v1", previous_version: null });
  writeJson(iso.defaultFile, v1);
  const v2 = basePolicy({ policy_version: "v2", previous_version: "v1" });
  const candidate = path.join(iso.dir, "candidate-v2.json");
  writeJson(candidate, v2);
  const outcome = applyPolicy(iso.env, candidate, SCRIPTED_TTY);
  assert.equal(outcome.code, "APPLIED", outcome.reasons.join("; "));
  assert.equal(JSON.parse(fs.readFileSync(iso.defaultFile, "utf8")).policy_version, "v2");
  assert.equal(JSON.parse(fs.readFileSync(path.join(iso.dir, "model-policy.v1.json"), "utf8")).policy_version, "v1");
  assert.equal(fs.statSync(iso.defaultFile).mode & 0o777, 0o600);
  // Draft candidate is refused and changes nothing.
  const draftCandidate = path.join(iso.dir, "candidate-draft.json");
  const draft = basePolicy({ policy_version: "v3", previous_version: "v2", status: "DRAFT" });
  delete draft.approved_by;
  delete draft.approved_at;
  writeJson(draftCandidate, draft);
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  assert.equal(applyPolicy(iso.env, draftCandidate, SCRIPTED_TTY).code, "POLICY_NOT_APPROVED");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  // Broken chain (previous_version does not match active) is refused.
  const broken = path.join(iso.dir, "candidate-broken.json");
  writeJson(broken, basePolicy({ policy_version: "v4", previous_version: "v1" }));
  assert.equal(applyPolicy(iso.env, broken, SCRIPTED_TTY).code, "POLICY_INVALID");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  // No active file: candidate with non-null previous_version is refused.
  const fresh = isolatedEnv("apply-fresh");
  assert.equal(applyPolicy(fresh.env, candidate, SCRIPTED_TTY).code, "POLICY_INVALID");
  assert.equal(applyPolicy(fresh.env, path.join(iso.dir, "candidate-v2.json"), SCRIPTED_TTY).code, "POLICY_INVALID");
});

check("FX-MP-023 rollback swaps to archived copy, 0600, refuses without copy and never auto-runs", () => {
  const iso = isolatedEnv("rollback-ok");
  writeJson(path.join(iso.dir, "model-policy.v1.json"), basePolicy({ policy_version: "v1", previous_version: null }));
  writeJson(iso.defaultFile, basePolicy({ policy_version: "v2", previous_version: "v1" }));
  const outcome = rollbackPolicy(iso.env, SCRIPTED_TTY);
  assert.equal(outcome.code, "ROLLED_BACK");
  assert.equal(JSON.parse(fs.readFileSync(iso.defaultFile, "utf8")).policy_version, "v1");
  assert.equal(JSON.parse(fs.readFileSync(path.join(iso.dir, "model-policy.v2.json"), "utf8")).policy_version, "v2");
  assert.equal(fs.statSync(iso.defaultFile).mode & 0o777, 0o600);
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  assert.equal(rollbackPolicy(iso.env, SCRIPTED_TTY).code, "POLICY_INVALID");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);

  const missing = isolatedEnv("rollback-nocopy");
  writeJson(missing.defaultFile, basePolicy({ policy_version: "v2", previous_version: "v1" }));
  const snapshot = fs.readFileSync(missing.defaultFile, "utf8");
  assert.equal(rollbackPolicy(missing.env, SCRIPTED_TTY).code, "POLICY_MISSING");
  assert.equal(fs.readFileSync(missing.defaultFile, "utf8"), snapshot);
});

check("FX-MP-030 rollback needs a TTY: non-TTY denied before any read or write; declined confirm writes nothing", () => {
  const iso = isolatedEnv("rollback-tty");
  writeJson(path.join(iso.dir, "model-policy.v1.json"), basePolicy({ policy_version: "v1", previous_version: null }));
  writeJson(iso.defaultFile, basePolicy({ policy_version: "v2", previous_version: "v1" }));
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  // CLI with piped (non-TTY) stdin: must not roll back even when the typed answer is correct.
  const cli = spawnSync(process.execPath, [CLI, "rollback"], { encoding: "utf8", input: "v1\n", env: { PATH: process.env.PATH, ...iso.env } });
  assert.equal(cli.status, 1);
  assert.equal(JSON.parse(cli.stdout).code, "ROLLBACK_REQUIRES_TTY");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  assert.equal(fs.existsSync(path.join(iso.dir, "model-policy.v2.json")), false, "no archive when denied");
  // Library: missing isTTY or confirm fails closed.
  assert.equal(rollbackPolicy(iso.env).code, "ROLLBACK_REQUIRES_TTY");
  assert.equal(rollbackPolicy(iso.env, { isTTY: true }).code, "ROLLBACK_REQUIRES_TTY");
  assert.equal(rollbackPolicy(iso.env, { confirm: () => true }).code, "ROLLBACK_REQUIRES_TTY");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  // Operator declines: nothing archived, nothing replaced. The summary names the target version.
  let seen = null;
  const declined = rollbackPolicy(iso.env, { isTTY: true, confirm: summary => { seen = summary; return false; } });
  assert.equal(declined.code, "ROLLBACK_NOT_CONFIRMED");
  assert.equal(seen.from_version, "v2");
  assert.equal(seen.to_version, "v1");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  assert.equal(fs.existsSync(path.join(iso.dir, "model-policy.v2.json")), false);
});

check("FX-MP-024 cost_limits are advisory: not enforced, missing limit is not unlimited approval", () => {
  const withLimit = basePolicy();
  const noLimit = basePolicy({ cost_limits: {} });
  const unlimited = basePolicy({ cost_limits: { "example-task": { requires_approval: false } } });
  for (const r of [req("example-large", "high", "fast"), req("example-small", "high", "standard")]) {
    const outputs = [withLimit, noLimit, unlimited].map(p => JSON.stringify(resolve(p, "writer", r)));
    assert.equal(new Set(outputs).size, 1, JSON.stringify(r));
  }
  // Approval for cost stays with the existing Owner Gate: the resolver never returns an approval.
  assert.equal(resolve(noLimit, "writer", req("example-small", "high", "standard")).status, "ALLOW");
});

check("FX-MP-025 compareEffective: MATCH / MISMATCH / UNKNOWN, mismatch beats unknown", () => {
  const requested = { model: "example-small", effort: "high", mode: "standard" };
  assert.equal(compareEffective({ requested, effective: { ...requested } }).status, "MATCH");
  const fast = compareEffective({ requested, effective: { model: "example-small", effort: "high", mode: "fast" } });
  assert.equal(fast.status, "MISMATCH");
  assert.equal(fast.fields.mode, "MISMATCH");
  assert.equal(fast.fields.model, "MATCH");
  const unknown = compareEffective({ requested, effective: { model: "example-small", effort: "UNKNOWN", mode: "standard" } });
  assert.equal(unknown.status, "UNKNOWN");
  assert.equal(unknown.label, "UNVERIFIED_CONFIG");
  assert.equal(compareEffective({ requested, effective: {} }).status, "UNKNOWN");
  assert.equal(compareEffective({ requested, effective: { model: "example-small", effort: "medium", mode: "fast" } }).status, "MISMATCH");
  assert.equal(compareEffective({ requested, effective: { model: "other", effort: "UNKNOWN", mode: "standard" } }).status, "MISMATCH");
});

const cliRun = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });

check("FX-MP-026 check provenance: agent-written override is dry_run and never reads as execution approval", () => {
  const iso = isolatedEnv("check-override");
  const runtimeFile = path.join(iso.dir, "runtime.json");
  writeJson(runtimeFile, RUNTIME);
  // Agent-written ACTIVE file at an override path, default location absent.
  const agentFile = path.join(sandbox, "check-override", "agent-written.json");
  writeJson(agentFile, basePolicy({ policy_version: "v9", previous_version: null }));
  const checkArgs = ["check", "--role", "writer", "--model", "example-small", "--effort", "high", "--mode", "standard", "--runtime-capabilities", runtimeFile];
  const overridden = cliRun(checkArgs, { ...iso.env, OH_MY_AI_MODEL_POLICY: agentFile });
  const out = JSON.parse(overridden.stdout);
  assert.equal(out.code, "ALLOW");
  assert.equal(out.via, "override");
  assert.equal(out.dry_run, true);
  assert.equal(out.policy_path, path.resolve(agentFile));
  // Execution still reads the default location only: no default file here, so status is MISSING.
  const status = cliRun(["status"], { ...iso.env, OH_MY_AI_MODEL_POLICY: agentFile });
  assert.equal(status.status, 1);
  assert.equal(JSON.parse(status.stdout).status, "POLICY_MISSING");
  assert.equal(guardStatus({ ...iso.env, OH_MY_AI_MODEL_POLICY: agentFile }), "POLICY_MISSING");
  // Without an override the same check reports the default location and no dry_run marker.
  writeJson(iso.defaultFile, basePolicy());
  const plain = JSON.parse(cliRun(checkArgs, iso.env).stdout);
  assert.equal(plain.code, "ALLOW");
  assert.equal(plain.via, "xdg");
  assert.equal(plain.policy_path, iso.defaultFile);
  assert.equal("dry_run" in plain, false);
});

check("FX-MP-027 apply needs a TTY: non-TTY denied before any read or write; declined confirm writes nothing", () => {
  const iso = isolatedEnv("apply-tty");
  writeJson(iso.defaultFile, basePolicy({ policy_version: "v1", previous_version: null }));
  const candidate = path.join(iso.dir, "candidate-v2.json");
  writeJson(candidate, basePolicy({ policy_version: "v2", previous_version: "v1", approved_by: "anyone" }));
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  // CLI with piped (non-TTY) stdin: closed/pipe stdin + arbitrary approved_by must not APPLY.
  const cli = spawnSync(process.execPath, [CLI, "apply", candidate], { encoding: "utf8", input: "v2\n", env: { PATH: process.env.PATH, ...iso.env } });
  assert.equal(cli.status, 1);
  assert.equal(JSON.parse(cli.stdout).code, "APPLY_REQUIRES_TTY");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  assert.equal(fs.existsSync(path.join(iso.dir, "model-policy.v1.json")), false, "no archive when denied");
  // Library: missing isTTY or confirm fails closed.
  assert.equal(applyPolicy(iso.env, candidate).code, "APPLY_REQUIRES_TTY");
  assert.equal(applyPolicy(iso.env, candidate, { isTTY: true }).code, "APPLY_REQUIRES_TTY");
  assert.equal(applyPolicy(iso.env, candidate, { confirm: () => true }).code, "APPLY_REQUIRES_TTY");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  // Operator declines at the prompt: nothing archived, nothing replaced. The summary shows the declared approver.
  let seen = null;
  const declined = applyPolicy(iso.env, candidate, { isTTY: true, confirm: summary => { seen = summary; return false; } });
  assert.equal(declined.code, "APPLY_NOT_CONFIRMED");
  assert.equal(seen.to_version, "v2");
  assert.equal(seen.from_version, "v1");
  assert.equal(seen.approved_by, "anyone");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  assert.equal(fs.existsSync(path.join(iso.dir, "model-policy.v1.json")), false);
});

check("FX-MP-028 XDG_CONFIG_HOME: relative ignored, absolute moves location and is labelled xdg, equal-to-default is default", () => {
  const home = path.join(sandbox, "xdg-home");
  const homeDefault = path.join(home, ".config", "oh-my-ai", "model-policy.json");
  writeJson(homeDefault, basePolicy());
  // Relative value: ignored (not resolved against cwd), falls back to $HOME/.config with via=default.
  const relative = { HOME: home, XDG_CONFIG_HOME: "relative/cfg" };
  assert.deepEqual(resolveDefaultLocation(relative), { path: homeDefault, via: "default" });
  const relLoaded = loadExecutionPolicy(relative);
  assert.equal(relLoaded.status, "VALID");
  assert.equal(relLoaded.via, "default");
  assert.equal(relLoaded.path, homeDefault);
  // Absolute, different from $HOME/.config: moves the location and is labelled xdg in status and loader.
  const xdgBase = path.join(sandbox, "xdg-home", "custom");
  const xdgFile = path.join(xdgBase, "oh-my-ai", "model-policy.json");
  writeJson(xdgFile, basePolicy({ policy_version: "v5" }));
  const absolute = { HOME: home, XDG_CONFIG_HOME: xdgBase };
  assert.deepEqual(resolveDefaultLocation(absolute), { path: xdgFile, via: "xdg" });
  const loaded = loadExecutionPolicy(absolute);
  assert.equal(loaded.via, "xdg");
  assert.equal(loaded.policy.policy_version, "v5");
  const cliStatus = JSON.parse(cliRun(["status"], absolute).stdout);
  assert.equal(cliStatus.via, "xdg");
  assert.equal(cliStatus.path, xdgFile);
  // Absolute but equal to $HOME/.config: same location, labelled default.
  const same = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
  assert.deepEqual(resolveDefaultLocation(same), { path: homeDefault, via: "default" });
  // Unset: default.
  assert.equal(resolveDefaultLocation({ HOME: home }).via, "default");
});

check("FX-MP-029 substitute without a substitutions key is DENY SUBSTITUTION_NOT_APPROVED, not a TypeError", () => {
  const policy = basePolicy();
  delete policy.substitutions;
  assert.equal(validateModelPolicy(policy).valid, true, "substitutions is optional");
  const verdict = resolveModelSelection({
    policy,
    role: "writer",
    requested: req("example-large", "xhigh", "standard"), // not allowed for writer -> goes to substitution path
    runtimeCapabilities: RUNTIME,
    substitute: req("example-small", "high", "standard"),
  });
  assert.equal(verdict.status, "DENY");
  assert.equal(verdict.code, "SUBSTITUTION_NOT_APPROVED");
});

// ---- RPL-395: review_grades (비공개 검수 등급 허용 목록). 가짜 ID(example-*)만 쓴다. ----
// RPL-436: review_grades provider 는 anthropic|openai 만 허용하므로, 이 섹션의 픽스처 모델도 anthropic 으로 둔다.
// The whole base policy (models, roles, defaults) is re-labelled, so every tuple stays consistent with the models.
const withGrades = (review_grades, extra = {}) => {
  const base = JSON.parse(JSON.stringify(basePolicy()).replaceAll('"provider":"example"', '"provider":"anthropic"'));
  return { ...base, review_grades, ...extra };
};
const errorsOf = (policy) => validateModelPolicy(policy).errors.join(" | ");
const reviewTuple = (model, effort, provider = "anthropic") => ({ provider, model, effort });

check("RPL-395 review_grades 없는 정책은 기존과 같이 유효하고 등급 판정은 null이다", () => {
  const p = basePolicy();
  assert.equal(validateModelPolicy(p).valid, true);
  assert.equal(resolveReviewGrade(p, reviewTuple("example-small", "high")), null);
  assert.deepEqual(reviewerDefaults(p, "gate"), []);
});

check("RPL-395 review_grades 정상 목록은 유효하다", () => {
  const p = withGrades({ gate: [reviewTuple("example-large", "high")], standard: [reviewTuple("example-small", "high")] });
  assert.equal(validateModelPolicy(p).valid, true, errorsOf(p));
});

check("RPL-395 review_grades 알 수 없는 등급 키는 거부한다", () => {
  const p = withGrades({ critical: [reviewTuple("example-large", "high")] });
  assert.equal(validateModelPolicy(p).valid, false);
  assert.match(errorsOf(p), /review_grades\.critical is not a known grade/);
});

check("RPL-395 review_grades 없는 모델 참조는 거부한다", () => {
  const p = withGrades({ gate: [reviewTuple("example-ghost", "high")] });
  assert.equal(validateModelPolicy(p).valid, false);
  assert.match(errorsOf(p), /unknown model anthropic\/example-ghost/);
});

check("RPL-395 review_grades 비활성 모델 참조는 거부한다", () => {
  const p = withGrades({ gate: [reviewTuple("example-large", "high")] });
  p.models[1] = { ...p.models[1], enabled: false };
  assert.equal(validateModelPolicy(p).valid, false);
  assert.match(errorsOf(p), /disabled model anthropic\/example-large/);
});

check("RPL-395 review_grades 꺼진 강도 참조는 거부한다", () => {
  // example-small 은 xhigh 가 꺼져 있다(basePolicy).
  const p = withGrades({ gate: [reviewTuple("example-small", "xhigh")] });
  assert.equal(validateModelPolicy(p).valid, false);
  assert.match(errorsOf(p), /selects an effort that is OFF/);
});

check("RPL-395 review_grades 같은 등급 안의 중복 항목은 거부한다", () => {
  const p = withGrades({ gate: [reviewTuple("example-large", "high"), reviewTuple("example-large", "high")] });
  assert.match(errorsOf(p), /duplicates anthropic\/example-large@high in gate/);
});

check("RPL-395 review_grades 가 객체가 아니면 거부한다", () => {
  assert.match(errorsOf(withGrades([])), /review_grades must be an object/);
});

check("FX-MP-070 RPL-436: review_grades provider must be anthropic or openai; other values are a validation error", () => {
  const bad = withGrades({ gate: [reviewTuple("example-large", "high", "example")] });
  assert.equal(validateModelPolicy(bad).valid, false);
  assert.match(errorsOf(bad), /review_grades\.gate\[0\]\.provider must be anthropic or openai/);
  const good = withGrades({ gate: [reviewTuple("example-large", "high", "anthropic")] });
  assert.equal(validateModelPolicy(good).valid, true, errorsOf(good));
});

check("RPL-395 resolveReviewGrade 는 허용 목록의 가장 높은 등급을 돌려준다(다른 Provider 대체 포함)", () => {
  const p = withGrades({
    standard: [reviewTuple("example-large", "high")],
    gate: [reviewTuple("example-large", "high", "openai")],
  });
  // 같은 모델·강도가 두 등급에 있으면 높은 쪽. provider 가 다르면 별개 조합이다.
  const p2 = withGrades({ standard: [reviewTuple("example-large", "high")], gate: [reviewTuple("example-large", "high")] });
  assert.equal(resolveReviewGrade(p2, reviewTuple("example-large", "high")), "gate");
  assert.equal(resolveReviewGrade(p, reviewTuple("example-large", "high", "openai")), "gate");
  assert.equal(resolveReviewGrade(p, reviewTuple("example-large", "high")), "standard");
});

check("RPL-395 resolveReviewGrade 는 목록에 없는 강도·모델에 null을 돌려준다", () => {
  const p = withGrades({ gate: [reviewTuple("example-large", "high")] });
  assert.equal(resolveReviewGrade(p, reviewTuple("example-large", "max")), null);
  assert.equal(resolveReviewGrade(p, reviewTuple("example-ghost", "high")), null);
  assert.equal(resolveReviewGrade(p, null), null);
});

check("RPL-395 reviewerDefaults 는 등급 튜플 복사본을 돌려주고 알 수 없는 등급은 던진다", () => {
  const p = withGrades({ gate: [reviewTuple("example-large", "high")] });
  const list = reviewerDefaults(p, "gate");
  assert.deepEqual(list, [reviewTuple("example-large", "high")]);
  list.push(reviewTuple("example-small", "high"));
  assert.equal(reviewerDefaults(p, "gate").length, 1, "반환값을 바꿔도 정책 원본은 바뀌지 않아야 한다");
  assert.deepEqual(reviewerDefaults(p, "expert"), []);
  assert.throws(() => reviewerDefaults(p, "critical"), TypeError);
});

// FX-MP-031 (RPL-395 리뷰 Fix 1): 등급 허용 목록이 약해지면 diff 에 REMOVED·ADDED 로 드러나야 한다.
check("FX-MP-031 review_grades 약화(gate: strong@high -> weak@low)가 diff 에 REMOVED 와 ADDED 로 나온다", () => {
  const active = withGrades({ gate: [reviewTuple("example-large", "high")] });
  const candidate = withGrades({ gate: [reviewTuple("example-small", "low")] });
  const report = diffPolicies(active, candidate);
  const byPath = new Map(report.changes.map(c => [c.path, c.change]));
  assert.equal(byPath.get("review_grades.gate[anthropic/example-large@high]"), "REMOVED");
  assert.equal(byPath.get("review_grades.gate[anthropic/example-small@low]"), "ADDED");
  assert.ok(report.summary.removed >= 1 && report.summary.added >= 1, JSON.stringify(report.summary));
});

// ---------- RPL-414: non-interactive approved install from a registered trusted source ----------
// Fixture git repos only, under the sandbox. Git runs without global/system config and without inherited GIT_DIR.
const FIXTURE_GIT_ENV = {
  PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
function git(cwd, args) {
  const out = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: FIXTURE_GIT_ENV });
  if (out.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${out.stderr}`);
  return out.stdout.trim();
}
const REL = "policy/model-policy.v5.3.json";
const jsonText = value => JSON.stringify(value, null, 2) + "\n";
const draftOf = policy => { const d = { ...policy, status: "DRAFT" }; delete d.approved_by; delete d.approved_at; return d; };

// The trusted source used by every install fixture: the origin URL the fixture repo reports.
import * as libModelPolicy from "./lib/model-policy.mjs";
const trustSource = (env, opts) => libModelPolicy.trustSource(env, opts);
const FX_SLUG = "example.invalid/owner/policy";
const FX_URL = `https://${FX_SLUG}.git`;
const TRUSTED_ENV = "OH_MY_AI_POLICY_TRUSTED_SOURCE";
const ENV_SOURCE = `${FX_SLUG}@dev`;

// origin (bare) + clone "ai-instructions" on branch dev, with `text` committed and pushed to origin/dev.
// The clone's origin URL is FX_URL; git rewrites it (insteadOf) to the local bare repo for fetch and push.
function policyRepoFixture(name, text, rel = REL) {
  const base = path.join(sandbox, name);
  const origin = path.join(base, "origin.git");
  const repo = path.join(base, "ai-instructions");
  fs.mkdirSync(base, { recursive: true });
  git(base, ["init", "-q", "--bare", origin]);
  git(base, ["init", "-q", repo]);
  git(repo, ["checkout", "-q", "-b", "dev"]);
  git(repo, ["remote", "add", "origin", origin]);
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
  git(repo, ["add", rel]);
  git(repo, ["commit", "-q", "-m", "fixture: policy"]);
  git(repo, ["push", "-q", "origin", "dev"]);
  git(repo, ["remote", "set-url", "origin", FX_URL]);
  git(repo, ["config", `url.${origin}.insteadOf`, FX_URL]);
  git(repo, ["fetch", "-q", "origin"]);
  return { base, origin, repo, text, file: path.join(repo, rel) };
}
// Commit a new version of REL on the remote branch (origin/dev) through a second clone.
function pushRemoteVersion(fx, text, rel = REL) {
  const other = path.join(fx.base, `other-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  git(fx.base, ["clone", "-q", "--branch", "dev", fx.origin, other]);
  fs.mkdirSync(path.dirname(path.join(other, rel)), { recursive: true });
  fs.writeFileSync(path.join(other, rel), text);
  git(other, ["add", rel]);
  git(other, ["commit", "-q", "-m", "fixture: next policy"]);
  git(other, ["push", "-q", "origin", "dev"]);
  git(fx.repo, ["fetch", "-q", "origin"]);
}

// Isolated env for install tests. The env-based trusted source is set by default; pass source: null to omit it.
function installIso(name, { source = ENV_SOURCE } = {}) {
  const iso = isolatedEnv(name);
  if (source !== null) iso.env[TRUSTED_ENV] = source;
  return iso;
}

// RPL-475: install fixtures approve the current trusted tip unless a test says otherwise.
// approvedSha: undefined -> current tip of origin/<trusted branch> (when it exists), null -> no approval in the env.
const APPROVED_ENV = "OH_MY_AI_POLICY_APPROVED_SHA";
function approvalEnv(repo, env, approvedSha) {
  if (approvedSha === null) return {};
  if (approvedSha !== undefined) return { [APPROVED_ENV]: approvedSha };
  const branch = String(env[TRUSTED_ENV] ?? "").split("@")[1] || "dev";
  const tip = spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`], { encoding: "utf8", env: FIXTURE_GIT_ENV });
  return tip.status === 0 ? { [APPROVED_ENV]: tip.stdout.trim() } : {};
}

function installCli(fx, env, { file = REL, repo = fx.repo, extra = [], approvedSha } = {}) {
  const args = [CLI, "install-approved", "--policy-repo", repo, "--file", file, ...extra];
  const out = spawnSync(process.execPath, args, { encoding: "utf8", env: { PATH: process.env.PATH, ...env, ...approvalEnv(repo, env, approvedSha) } });
  let json = null;
  try { json = JSON.parse(out.stdout); } catch { json = null; }
  return { status: out.status, json, stdout: out.stdout, stderr: out.stderr };
}

check("FX-MP-032 install-approved ALLOW: env trusted source matches origin, committed ACTIVE on origin/dev, source recorded, credentials stripped, 0600", () => {
  const text = jsonText(basePolicy({ policy_version: "v1", previous_version: null }));
  const fx = policyRepoFixture("install-ok", text);
  git(fx.repo, ["remote", "set-url", "origin", "https://tokenuser:fixture-secret@example.invalid/owner/policy.git"]);
  const iso = installIso("install-ok");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALLED", JSON.stringify(r.json));
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), text, "installed bytes must equal the approved ref blob");
  assert.equal(fs.statSync(iso.defaultFile).mode & 0o777, 0o600);
  assert.equal(r.json.source.remote, "origin");
  assert.equal(r.json.source.remote_url, FX_SLUG, "remote_url is the normalized host/owner/repo, never a credentialed URL");
  assert.equal(r.json.source.ref, "refs/remotes/origin/dev");
  assert.equal(r.json.source.commit, git(fx.repo, ["rev-parse", "origin/dev"]));
  assert.equal(r.json.source.file, REL);
  assert.equal(r.json.source.kind, "env");
  assert.equal(r.json.approved_by, "owner-fixture");
  assert.ok(!r.stdout.includes("fixture-secret") && !r.stdout.includes("tokenuser"), "credentials must not reach output");
});

check("FX-MP-033 install-approved is idempotent: identical ACTIVE already installed is ALREADY_INSTALLED ALLOW, no archive", () => {
  const fx = policyRepoFixture("install-idem", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const iso = installIso("install-idem");
  assert.equal(installCli(fx, iso.env).json.code, "INSTALLED");
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  const again = installCli(fx, iso.env);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(again.json.code, "ALREADY_INSTALLED");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  assert.equal(fs.existsSync(path.join(iso.dir, "model-policy.v1.json")), false, "no archive on a no-op");
});

check("FX-MP-034 install-approved DENY: DRAFT committed to origin/dev is POLICY_NOT_APPROVED, nothing written", () => {
  const fx = policyRepoFixture("install-draft", jsonText(draftOf(basePolicy({ policy_version: "v1", previous_version: null }))));
  const iso = installIso("install-draft");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "POLICY_NOT_APPROVED");
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-035 install-approved DENY: ACTIVE without approved_by or with bad approved_at is POLICY_INVALID, nothing written", () => {
  const noApprover = { ...basePolicy({ policy_version: "v1", previous_version: null }) };
  delete noApprover.approved_by;
  const badAt = basePolicy({ policy_version: "v1", previous_version: null, approved_at: "not-a-date" });
  for (const [name, policy] of [["install-no-approver", noApprover], ["install-bad-at", badAt]]) {
    const fx = policyRepoFixture(name, jsonText(policy));
    const iso = installIso(name);
    const r = installCli(fx, iso.env);
    assert.equal(r.status, 1, name + ": " + r.stdout + r.stderr);
    assert.equal(r.json.code, "POLICY_INVALID", name);
    assert.equal(fs.existsSync(iso.defaultFile), false, name);
  }
});

check("FX-MP-036 install-approved DENY: file present only in the working tree (untracked) is INSTALL_NOT_COMMITTED", () => {
  const fx = policyRepoFixture("install-untracked", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const untracked = "policy/model-policy.untracked.json";
  fs.writeFileSync(path.join(fx.repo, untracked), jsonText(basePolicy({ policy_version: "v9", previous_version: null })));
  const iso = installIso("install-untracked");
  const r = installCli(fx, iso.env, { file: untracked });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_NOT_COMMITTED");
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-037 install-approved DENY: committed only on a local branch (ahead of origin) is INSTALL_NOT_COMMITTED", () => {
  const fx = policyRepoFixture("install-local", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const localOnly = "policy/model-policy.local-only.json";
  fs.mkdirSync(path.dirname(path.join(fx.repo, localOnly)), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, localOnly), jsonText(basePolicy({ policy_version: "v5", previous_version: null })));
  git(fx.repo, ["add", localOnly]);
  git(fx.repo, ["commit", "-q", "-m", "fixture: local only"]);
  const iso = installIso("install-local");
  const r = installCli(fx, iso.env, { file: localOnly });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_NOT_COMMITTED");
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-038 install-approved DENY: working-tree edit of the approved file is INSTALL_WORKTREE_MISMATCH", () => {
  const fx = policyRepoFixture("install-edited", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  fs.appendFileSync(path.join(fx.repo, REL), "\n");
  const iso = installIso("install-edited");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_WORKTREE_MISMATCH");
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-039 install-approved previous_version rule: chained ALLOW archives the active; wrong chain POLICY_INVALID, unchanged", () => {
  const iso = installIso("install-chain");
  writeJson(iso.defaultFile, basePolicy({ policy_version: "v1", previous_version: null }));
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  const wrong = policyRepoFixture("install-chain-wrong", jsonText(basePolicy({ policy_version: "v3", previous_version: "v2" })));
  const denied = installCli(wrong, iso.env);
  assert.equal(denied.status, 1, denied.stdout + denied.stderr);
  assert.equal(denied.json.code, "POLICY_INVALID");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
  assert.equal(fs.existsSync(path.join(iso.dir, "model-policy.v1.json")), false);
  const chained = policyRepoFixture("install-chain-ok", jsonText(basePolicy({ policy_version: "v2", previous_version: "v1" })));
  const ok = installCli(chained, iso.env);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.code, "INSTALLED");
  assert.equal(JSON.parse(fs.readFileSync(iso.defaultFile, "utf8")).policy_version, "v2");
  assert.equal(JSON.parse(fs.readFileSync(path.join(iso.dir, "model-policy.v1.json"), "utf8")).policy_version, "v1");
});

check("FX-MP-040 install-approved DENY: bad relative path, absolute path, and a non-git directory are INSTALL_SOURCE_INVALID", () => {
  const fx = policyRepoFixture("install-source", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const iso = installIso("install-source");
  const plain = path.join(sandbox, "install-source", "plain");
  fs.mkdirSync(plain, { recursive: true });
  for (const [label, r] of [
    ["path traversal", installCli(fx, iso.env, { file: "../policy/model-policy.v5.3.json" })],
    ["absolute path", installCli(fx, iso.env, { file: path.join(fx.repo, REL) })],
    ["not a git repo", installCli(fx, iso.env, { repo: plain })],
  ]) {
    assert.equal(r.status, 1, label + ": " + r.stdout + r.stderr);
    assert.equal(r.json.code, "INSTALL_SOURCE_INVALID", label);
  }
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-041 install-approved DENY: same policy_version with different content is POLICY_INVALID, active kept", () => {
  const iso = installIso("install-same-version");
  const local = basePolicy({ policy_version: "v2", previous_version: "v1", evaluation_ref: "local-a" });
  writeJson(iso.defaultFile, local);
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  const fx = policyRepoFixture("install-same-version", jsonText(basePolicy({ policy_version: "v2", previous_version: "v1", evaluation_ref: "remote-b" })));
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "POLICY_INVALID");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
});

check("FX-MP-042 install-approved does not weaken apply: apply with piped stdin still APPLY_REQUIRES_TTY", () => {
  const iso = isolatedEnv("install-apply-tty");
  writeJson(iso.defaultFile, basePolicy({ policy_version: "v1", previous_version: null }));
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  const candidate = path.join(iso.dir, "candidate-v2.json");
  writeJson(candidate, basePolicy({ policy_version: "v2", previous_version: "v1" }));
  const cli = spawnSync(process.execPath, [CLI, "apply", candidate], { encoding: "utf8", input: "v2\n", env: { PATH: process.env.PATH, ...iso.env } });
  assert.equal(cli.status, 1);
  assert.equal(JSON.parse(cli.stdout).code, "APPLY_REQUIRES_TTY");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
});

check("FX-MP-043 cloud-setup-model-policy.sh: skip (exit 0) when repo missing, no trusted source, or fetch fails; installs when all pass", () => {
  const cloudScript = path.join(root, "scripts", "cloud-setup-model-policy.sh");
  const runCloud = (env) => spawnSync("bash", [cloudScript], { encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), ...FIXTURE_GIT_ENV, ...env } });
  const iso = installIso("cloud-missing");
  const missing = runCloud({ HOME: iso.env.HOME, XDG_CONFIG_HOME: iso.env.XDG_CONFIG_HOME, [TRUSTED_ENV]: ENV_SOURCE, AI_INSTRUCTIONS_DIR: path.join(sandbox, "cloud-missing", "nope") });
  assert.equal(missing.status, 0, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /skip/);
  assert.equal(fs.existsSync(iso.defaultFile), false);

  const fx = policyRepoFixture("cloud-ok", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const noSource = runCloud({ HOME: iso.env.HOME, XDG_CONFIG_HOME: iso.env.XDG_CONFIG_HOME, AI_INSTRUCTIONS_DIR: fx.repo });
  assert.equal(noSource.status, 0, noSource.stdout + noSource.stderr);
  assert.match(noSource.stdout, /skip/);
  assert.equal(fs.existsSync(iso.defaultFile), false, "no trusted source means nothing is installed");

  const ok = runCloud({ HOME: iso.env.HOME, XDG_CONFIG_HOME: iso.env.XDG_CONFIG_HOME, [TRUSTED_ENV]: ENV_SOURCE, [APPROVED_ENV]: git(fx.repo, ["rev-parse", "origin/dev"]), AI_INSTRUCTIONS_DIR: fx.repo });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /INSTALLED/);
  assert.equal(JSON.parse(fs.readFileSync(iso.defaultFile, "utf8")).policy_version, "v1");

  const broken = policyRepoFixture("cloud-fetch-fail", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  // Fetch must fail: the rewrite for the trusted URL points at a path that does not exist.
  git(broken.repo, ["config", "--unset", `url.${broken.origin}.insteadOf`]);
  git(broken.repo, ["config", `url.${path.join(sandbox, "cloud-fetch-fail", "no-such-remote.git")}.insteadOf`, FX_URL]);
  const iso2 = installIso("cloud-fetch-fail");
  const failed = runCloud({ HOME: iso2.env.HOME, XDG_CONFIG_HOME: iso2.env.XDG_CONFIG_HOME, [TRUSTED_ENV]: ENV_SOURCE, AI_INSTRUCTIONS_DIR: broken.repo });
  assert.equal(failed.status, 0, "session start must never fail on fetch errors");
  assert.match(failed.stdout, /skip/);
  assert.equal(fs.existsSync(iso2.defaultFile), false);
});

check("FX-MP-044 RPL-414 F1: another remote branch (origin/agent-feature) is never installed; the trusted branch alone is the ref", () => {
  const fx = policyRepoFixture("install-other-branch", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const featureFile = "policy/model-policy.feature.json";
  git(fx.repo, ["checkout", "-q", "-b", "agent-feature"]);
  fs.writeFileSync(path.join(fx.repo, featureFile), jsonText(basePolicy({ policy_version: "v7", previous_version: null })));
  git(fx.repo, ["add", featureFile]);
  git(fx.repo, ["commit", "-q", "-m", "fixture: feature"]);
  git(fx.repo, ["push", "-q", "origin", "agent-feature"]);
  git(fx.repo, ["checkout", "-q", "dev"]);
  git(fx.repo, ["fetch", "-q", "origin"]);
  const iso = installIso("install-other-branch");
  const r = installCli(fx, iso.env, { file: featureFile });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_NOT_COMMITTED", "origin/agent-feature must not be a source; ref is origin/dev");
  assert.equal(fs.existsSync(iso.defaultFile), false);

  // The trusted branch is what the trusted source names: with agent-feature registered, that branch is the source.
  const isoFeature = installIso("install-other-branch-trusted", { source: `${FX_SLUG}@agent-feature` });
  git(fx.repo, ["checkout", "-q", "agent-feature"]); // the working copy must hold the approved bytes
  const ok = installCli(fx, isoFeature.env, { file: featureFile });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.source.ref, "refs/remotes/origin/agent-feature");
});

check("FX-MP-045 RPL-414 F1: --approved-ref (any value, including '@{upstream}') is removed: usage error, nothing written", () => {
  const fx = policyRepoFixture("install-flag-removed", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const iso = installIso("install-flag-removed");
  for (const value of ["origin/agent-feature", "@{upstream}", "origin/dev"]) {
    const r = installCli(fx, iso.env, { extra: ["--approved-ref", value] });
    assert.equal(r.status, 2, value + ": " + r.stdout + r.stderr);
    assert.equal(fs.existsSync(iso.defaultFile), false, value);
  }
});

check("FX-MP-046 RPL-414 F1: origin URL that differs from the trusted remote is INSTALL_SOURCE_INVALID, nothing written", () => {
  const fx = policyRepoFixture("install-other-url", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  git(fx.repo, ["remote", "set-url", "origin", "https://example.invalid/attacker/policy.git"]);
  const iso = installIso("install-other-url");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_SOURCE_INVALID");
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-047 RPL-414 F1: no trusted source (no env, no file) is SOURCE_NOT_REGISTERED, nothing written", () => {
  const fx = policyRepoFixture("install-no-source", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const iso = installIso("install-no-source", { source: null });
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "SOURCE_NOT_REGISTERED");
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-048 RPL-414: env source and file source that differ are SOURCE_CONFLICT; equal values are not a conflict", () => {
  const fx = policyRepoFixture("install-conflict", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const iso = installIso("install-conflict", { source: ENV_SOURCE });
  writeJson(path.join(iso.dir, "policy-source.json"), { schema_version: 1, remote_url: "example.invalid/other/policy", branch: "dev" });
  const conflict = installCli(fx, iso.env);
  assert.equal(conflict.status, 1, conflict.stdout + conflict.stderr);
  assert.equal(conflict.json.code, "SOURCE_CONFLICT");
  assert.equal(fs.existsSync(iso.defaultFile), false);

  writeJson(path.join(iso.dir, "policy-source.json"), { schema_version: 1, remote_url: FX_SLUG, branch: "dev" });
  const same = installCli(fx, iso.env);
  assert.equal(same.status, 0, same.stdout + same.stderr);
  assert.equal(same.json.code, "INSTALLED");
});

check("FX-MP-049 RPL-414 F1: trust-source without a TTY is TRUST_REQUIRES_TTY, nothing written", () => {
  const iso = isolatedEnv("trust-no-tty");
  const cli = spawnSync(process.execPath, [CLI, "trust-source", "--repo-url", `https://${FX_SLUG}.git`, "--branch", "dev"],
    { encoding: "utf8", input: `${FX_SLUG}@dev\n`, env: { PATH: process.env.PATH, ...iso.env } });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.equal(JSON.parse(cli.stdout).code, "TRUST_REQUIRES_TTY");
  assert.equal(fs.existsSync(path.join(iso.dir, "policy-source.json")), false);
});

check("FX-MP-050 RPL-414 F1: trustSource writes the file only after typed confirmation; a declined confirm writes nothing", () => {
  const iso = isolatedEnv("trust-confirm");
  const declined = trustSource(iso.env, { remoteUrl: `https://${FX_SLUG}.git`, branch: "dev", isTTY: true, confirm: () => false });
  assert.equal(declined.code, "TRUST_NOT_CONFIRMED");
  assert.equal(fs.existsSync(path.join(iso.dir, "policy-source.json")), false);

  const seen = [];
  const done = trustSource(iso.env, { remoteUrl: `https://tokenuser:fixture-secret@${FX_SLUG}.git?x=1`, branch: "dev", isTTY: true, confirm: s => { seen.push(s); return true; } });
  assert.equal(done.status, "ALLOW", JSON.stringify(done));
  assert.equal(done.code, "TRUSTED");
  assert.deepEqual(seen[0].remote_url, FX_SLUG, "confirmation shows the normalized source, never credentials");
  const stored = JSON.parse(fs.readFileSync(path.join(iso.dir, "policy-source.json"), "utf8"));
  assert.deepEqual({ remote_url: stored.remote_url, branch: stored.branch }, { remote_url: FX_SLUG, branch: "dev" });
  assert.equal(fs.statSync(path.join(iso.dir, "policy-source.json")).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(iso.dir, "policy-source.json"), "utf8").includes("fixture-secret"), "credentials must not be stored");
});

check("FX-MP-050a RPL-608: ambiguous or unparseable credentials never reach the slug, the confirmation, or policy-source.json", () => {
  const { normalizeRemoteSlug, stripUrlCredentials } = libModelPolicy;
  const ambiguous = [
    `https://user:SYNTH_a@SYNTH_b@${FX_SLUG}`,
    `https://user:SYNTH_a/SYNTH_b@${FX_SLUG}`,
    `https://user:12/SYNTH_a/SYNTH_b?SYNTH_c@${FX_SLUG}`,
    `https://SYNTH_a/SYNTH_b/SYNTH_c#x@${FX_SLUG}`,
    `https://${FX_SLUG}?t=SYNTH_a@SYNTH_b`,
  ];
  for (const url of ambiguous) {
    assert.doesNotMatch(stripUrlCredentials(url), /synth_/i);
    assert.equal(normalizeRemoteSlug(url), null);
    const iso = isolatedEnv(`trust-ambiguous-${ambiguous.indexOf(url)}`);
    const seen = [];
    const r = trustSource(iso.env, { remoteUrl: url, branch: "dev", isTTY: true, confirm: s => { seen.push(s); return true; } });
    assert.equal(r.code, "SOURCE_INVALID");
    assert.doesNotMatch(JSON.stringify([r, seen]), /synth_/i);
    assert.equal(fs.existsSync(path.join(iso.dir, "policy-source.json")), false);
  }
  assert.doesNotMatch(stripUrlCredentials("https://SYNTH_a@example.invalid:99999/o/r"), /synth_/i, "a URL that does not parse");
  for (const url of [`https://${FX_SLUG}.git`, `https://user:SYNTH_a@${FX_SLUG}`, `ssh://git@${FX_SLUG}.git`, `git@${FX_SLUG.replace("/", ":")}.git`]) {
    assert.equal(normalizeRemoteSlug(url), FX_SLUG);
  }
});

check("FX-MP-050b RPL-608: a URL with an empty host is refused, not read as the host in its path", () => {
  const fx = policyRepoFixture("empty-host", jsonText(basePolicy()));
  const iso = installIso("empty-host");
  for (const url of [`https://a@/${FX_SLUG}`, `https://a:SYNTH_a@/${FX_SLUG}`, `ssh://git@/${FX_SLUG}`]) {
    git(fx.repo, ["config", "remote.origin.url", url]);
    assert.equal(libModelPolicy.normalizeRemoteSlug(url), null, url);
    assert.equal(libModelPolicy.checkTrustedSource(iso.env, { policyRepo: fx.repo }).code, "INSTALL_SOURCE_INVALID", url);
  }
  git(fx.repo, ["config", "remote.origin.url", `https://a:SYNTH_a@${FX_SLUG}`]);
  assert.equal(libModelPolicy.checkTrustedSource(iso.env, { policyRepo: fx.repo }).code, "SOURCE_OK");
});

check("FX-MP-050c RPL-608: a stored source that may hold password pieces is never printed; the message says how to register again", () => {
  const fx = policyRepoFixture("stored-pieces", jsonText(basePolicy()));
  git(fx.repo, ["config", "remote.origin.url", FX_URL]);
  const iso = installIso("stored-pieces", { source: null });
  fs.mkdirSync(iso.dir, { recursive: true });
  // The second host has a dot, so a "looks like a hostname" rule would not catch it.
  for (const stored of ["user/synth_a/synth_b", "first.last/synth_a/synth_b"]) {
    fs.writeFileSync(path.join(iso.dir, "policy-source.json"), jsonText({ schema_version: 1, remote_url: stored, branch: "dev" }));
    const mismatch = libModelPolicy.checkTrustedSource(iso.env, { policyRepo: fx.repo });
    assert.equal(mismatch.code, "INSTALL_SOURCE_INVALID");
    const conflict = libModelPolicy.resolveTrustedSource({ ...iso.env, [TRUSTED_ENV]: ENV_SOURCE }).error;
    assert.equal(conflict.code, "SOURCE_CONFLICT");
    for (const r of [mismatch, conflict]) {
      assert.doesNotMatch(JSON.stringify(r), /synth_/i);
      assert.match(JSON.stringify(r), /trust-source/);
      assert.ok(JSON.stringify(r).includes(FX_SLUG), "the safe side of the comparison stays visible");
    }
  }
  // Registering again replaces the stored value.
  assert.equal(trustSource(iso.env, { remoteUrl: FX_URL, branch: "dev", isTTY: true, confirm: () => true }).code, "TRUSTED");
  assert.equal(libModelPolicy.checkTrustedSource(iso.env, { policyRepo: fx.repo }).code, "SOURCE_OK");
});

check("FX-MP-051 RPL-414 F1: file source (registered by trust-source) installs; env value that conflicts with the file is refused in trust-source", () => {
  const fx = policyRepoFixture("install-file-source", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const iso = installIso("install-file-source", { source: null });
  assert.equal(trustSource(iso.env, { remoteUrl: FX_URL, branch: "dev", isTTY: true, confirm: () => true }).code, "TRUSTED");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALLED");
  assert.equal(r.json.source.kind, "file");

  const conflicted = installIso("trust-env-conflict", { source: `${FX_SLUG}@main` });
  const denied = trustSource(conflicted.env, { remoteUrl: FX_URL, branch: "dev", isTTY: true, confirm: () => true });
  assert.equal(denied.code, "SOURCE_CONFLICT");
  assert.equal(fs.existsSync(path.join(conflicted.dir, "policy-source.json")), false);
});

check("FX-MP-052 RPL-414 F1: malformed env source or malformed file is SOURCE_INVALID; no trust is inferred", () => {
  const fx = policyRepoFixture("install-bad-source", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const bad = installIso("install-bad-env", { source: "not-a-source" });
  const r1 = installCli(fx, bad.env);
  assert.equal(r1.status, 1, r1.stdout + r1.stderr);
  assert.equal(r1.json.code, "SOURCE_INVALID");
  const badBranch = installIso("install-bad-branch", { source: `${FX_SLUG}@../../etc` });
  assert.equal(installCli(fx, badBranch.env).json.code, "SOURCE_INVALID");

  const badFile = installIso("install-bad-file", { source: null });
  fs.mkdirSync(badFile.dir, { recursive: true });
  fs.writeFileSync(path.join(badFile.dir, "policy-source.json"), "{not json");
  const r2 = installCli(fx, badFile.env);
  assert.equal(r2.json.code, "SOURCE_INVALID");
  assert.equal(fs.existsSync(badFile.defaultFile), false);
});

check("FX-MP-053 RPL-414 trusted-source query: prints the branch only when origin matches; mismatch and missing source deny before any fetch", () => {
  const fx = policyRepoFixture("trusted-query", jsonText(basePolicy({ policy_version: "v1", previous_version: null })));
  const iso = installIso("trusted-query");
  const ok = spawnSync(process.execPath, [CLI, "trusted-source", "--policy-repo", fx.repo, "--field", "branch"],
    { encoding: "utf8", env: { PATH: process.env.PATH, ...iso.env } });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.stdout.trim(), "dev");

  git(fx.repo, ["remote", "set-url", "origin", "https://example.invalid/attacker/policy.git"]);
  const mismatch = spawnSync(process.execPath, [CLI, "trusted-source", "--policy-repo", fx.repo, "--field", "branch"],
    { encoding: "utf8", env: { PATH: process.env.PATH, ...iso.env } });
  assert.equal(mismatch.status, 1);
  assert.equal(JSON.parse(mismatch.stdout).code, "INSTALL_SOURCE_INVALID");

  const none = installIso("trusted-query-none", { source: null });
  const missing = spawnSync(process.execPath, [CLI, "trusted-source", "--policy-repo", fx.repo, "--field", "branch"],
    { encoding: "utf8", env: { PATH: process.env.PATH, ...none.env } });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).code, "SOURCE_NOT_REGISTERED");
});

// ---------- RPL-395: installed runtime capabilities (check/status read it; install-approved installs it) ----------
// Fixture only: "anthropic" and claude-* ids are fixture labels for the reviewer role, not real runtime proof.
const CAPS_REL = "policy/runtime-capabilities.json";
const CAPS_NAME = "runtime-capabilities.json";
const RV_OPUS = "claude-opus-5-5";
const RV_HAIKU = "claude-haiku-5-5";
const RV_PROVIDER = "anthropic";
const RV_FLAGS = { low: true, medium: true, high: true, xhigh: false, max: false };
const rvTuple = effort => ({ provider: RV_PROVIDER, model: RV_OPUS, effort, mode: "standard" });
const runCli = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
const RV_CHECK = ["check", "--role", "reviewer", "--model", RV_OPUS, "--effort", "medium", "--mode", "standard"];

function reviewerPolicy(version = "v1", previous = null) {
  return {
    schema_version: 1,
    policy_version: version,
    previous_version: previous,
    ...APPROVAL,
    models: [
      { provider: RV_PROVIDER, family: "claude-5", version: "5-5", id: RV_OPUS, enabled: true, efforts: { ...RV_FLAGS }, modes: { standard: true, fast: false } },
      { provider: RV_PROVIDER, family: "claude-5", version: "5-5", id: RV_HAIKU, enabled: true, efforts: { ...RV_FLAGS }, modes: { standard: true, fast: false } },
    ],
    roles: { reviewer: { allowed: [rvTuple("medium"), rvTuple("high")], default: [] } },
  };
}
// Opus is declared for low and medium only; the policy allows high, so high is denied by the runtime, not the policy.
const capsOk = () => ({
  [RV_PROVIDER]: {
    models: [RV_OPUS, RV_HAIKU],
    efforts: [...EFFORTS],
    modes: [...MODES],
    by_model: {
      [RV_OPUS]: { efforts: ["low", "medium"], modes: ["standard"] },
      [RV_HAIKU]: { efforts: ["low", "medium", "high"], modes: ["standard"] },
    },
  },
});

// Fixture repo whose trusted branch carries both the policy and a capabilities file, committed in one place.
function policyRepoWithCaps(name, policyText, capsText, capsRel = CAPS_REL) {
  const fx = policyRepoFixture(name, policyText);
  fs.mkdirSync(path.dirname(path.join(fx.repo, capsRel)), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, capsRel), capsText);
  git(fx.repo, ["add", capsRel]);
  git(fx.repo, ["commit", "-q", "-m", "fixture: runtime capabilities"]);
  git(fx.repo, ["push", "-q", fx.origin, "dev"]);
  git(fx.repo, ["fetch", "-q", "origin"]);
  return fx;
}

check("FX-MP-054 RPL-395: installed capabilities + ACTIVE policy: check with no flag ALLOWs reviewer claude-opus-5-5 medium; status reports the source", () => {
  const iso = isolatedEnv("rpl395-allow");
  writeJson(iso.defaultFile, reviewerPolicy());
  writeJson(path.join(iso.dir, CAPS_NAME), capsOk());
  const r = runCli(RV_CHECK, iso.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).code, "ALLOW");
  const st = runCli(["status"], iso.env);
  assert.equal(st.status, 0, st.stderr);
  assert.equal(JSON.parse(st.stdout).runtime_capabilities.state, "valid");
});

check("FX-MP-055 RPL-395: installed capabilities deny reviewer claude-opus-5-5 high (policy allows it, runtime does not declare it)", () => {
  const iso = isolatedEnv("rpl395-high");
  writeJson(iso.defaultFile, reviewerPolicy());
  writeJson(path.join(iso.dir, CAPS_NAME), capsOk());
  const r = runCli(["check", "--role", "reviewer", "--model", RV_OPUS, "--effort", "high", "--mode", "standard"], iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).code, "RUNTIME_UNSUPPORTED");
});

check("FX-MP-056 RPL-395: unknown model with installed capabilities is DENY UNKNOWN_MODEL", () => {
  const iso = isolatedEnv("rpl395-unknown");
  writeJson(iso.defaultFile, reviewerPolicy());
  writeJson(path.join(iso.dir, CAPS_NAME), capsOk());
  const r = runCli(["check", "--role", "reviewer", "--model", "claude-unknown-9", "--effort", "medium", "--mode", "standard"], iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).code, "UNKNOWN_MODEL");
});

check("FX-MP-057 RPL-395: no installed capabilities file keeps the fail-closed RUNTIME_UNSUPPORTED", () => {
  const iso = isolatedEnv("rpl395-absent");
  writeJson(iso.defaultFile, reviewerPolicy());
  const r = runCli(RV_CHECK, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).code, "RUNTIME_UNSUPPORTED");
  assert.equal(JSON.parse(runCli(["status"], iso.env).stdout).runtime_capabilities.state, "absent");
});

check("FX-MP-058 RPL-395: invalid installed capabilities (not JSON, bad effort, by_model outside models, unknown key, missing modes) are DENY RUNTIME_CAPABILITIES_INVALID", () => {
  const base = capsOk()[RV_PROVIDER];
  const cases = [
    ["not JSON", "{ not json"],
    ["unknown effort", { [RV_PROVIDER]: { ...base, efforts: ["ultra"] } }],
    ["by_model outside models", { [RV_PROVIDER]: { ...base, by_model: { "claude-ghost": { efforts: ["low"], modes: ["standard"] } } } }],
    ["unknown provider key", { [RV_PROVIDER]: { ...base, extra: true } }],
    ["missing modes", { [RV_PROVIDER]: { models: base.models, efforts: base.efforts } }],
  ];
  for (const [label, body] of cases) {
    const iso = isolatedEnv(`rpl395-invalid-${label.replace(/\W+/g, "-")}`);
    writeJson(iso.defaultFile, reviewerPolicy());
    const text = typeof body === "string" ? body : jsonText(body);
    fs.mkdirSync(iso.dir, { recursive: true });
    fs.writeFileSync(path.join(iso.dir, CAPS_NAME), text);
    const r = runCli(RV_CHECK, iso.env);
    assert.equal(r.status, 1, `${label}: ${r.stdout}${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).code, "RUNTIME_CAPABILITIES_INVALID", label);
  }
});

check("FX-MP-059 RPL-395: an explicit --runtime-capabilities file overrides the installed file", () => {
  const iso = isolatedEnv("rpl395-override");
  writeJson(iso.defaultFile, reviewerPolicy());
  fs.mkdirSync(iso.dir, { recursive: true });
  fs.writeFileSync(path.join(iso.dir, CAPS_NAME), "{ not json");
  const explicit = path.join(path.dirname(iso.dir), "explicit-caps.json");
  writeJson(explicit, capsOk());
  const r = runCli([...RV_CHECK, "--runtime-capabilities", explicit], iso.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).code, "ALLOW");
});

check("FX-MP-060 RPL-395: install-approved installs the policy and the capabilities from the same trusted commit; check then ALLOWs with no flag", () => {
  const policyText = jsonText(reviewerPolicy());
  const capsText = jsonText(capsOk());
  const fx = policyRepoWithCaps("rpl395-install-both", policyText, capsText);
  const iso = installIso("rpl395-install-both");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALLED");
  assert.equal(r.json.capabilities, "installed");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), policyText);
  const capsInstalled = path.join(iso.dir, CAPS_NAME);
  assert.equal(fs.readFileSync(capsInstalled, "utf8"), capsText, "installed capabilities bytes must equal the approved blob");
  assert.equal(fs.statSync(capsInstalled).mode & 0o777, 0o600);
  assert.equal(JSON.parse(runCli(RV_CHECK, iso.env).stdout).code, "ALLOW");
});

check("FX-MP-061 RPL-395: --capabilities-file overrides the default path; a path outside the repo or equal to --file is INSTALL_SOURCE_INVALID", () => {
  const alt = "policy/alt/caps.json";
  const fx = policyRepoWithCaps("rpl395-alt-path", jsonText(reviewerPolicy()), jsonText(capsOk()), alt);
  const iso = installIso("rpl395-alt-path");
  const r = installCli(fx, iso.env, { extra: ["--capabilities-file", alt] });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.capabilities, "installed");
  const traversal = installCli(fx, installIso("rpl395-alt-traversal").env, { extra: ["--capabilities-file", "../x.json"] });
  assert.equal(traversal.json.code, "INSTALL_SOURCE_INVALID");
  const same = installCli(fx, installIso("rpl395-alt-same").env, { extra: ["--capabilities-file", REL] });
  assert.equal(same.json.code, "INSTALL_SOURCE_INVALID");
});

check("FX-MP-062 RPL-395: capabilities present only in the working copy (not committed) deny the whole install; nothing is written", () => {
  const fx = policyRepoFixture("rpl395-untracked", jsonText(reviewerPolicy()));
  fs.mkdirSync(path.dirname(path.join(fx.repo, CAPS_REL)), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, CAPS_REL), jsonText(capsOk()));
  const iso = installIso("rpl395-untracked");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_NOT_COMMITTED");
  assert.equal(fs.existsSync(iso.defaultFile), false, "policy must not be installed when capabilities are refused");
  assert.equal(fs.existsSync(path.join(iso.dir, CAPS_NAME)), false);
});

check("FX-MP-063 RPL-395: capabilities absent everywhere install the policy alone (capabilities: absent) and remove a stale installed copy", () => {
  const fx = policyRepoFixture("rpl395-caps-absent", jsonText(reviewerPolicy()));
  const iso = installIso("rpl395-caps-absent");
  writeJson(path.join(iso.dir, CAPS_NAME), capsOk());
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALLED");
  assert.equal(r.json.capabilities, "absent");
  assert.equal(fs.existsSync(path.join(iso.dir, CAPS_NAME)), false, "a stale capabilities copy must not stay next to a new policy");
});

check("FX-MP-064 RPL-395: committed but schema-invalid capabilities deny the install with RUNTIME_CAPABILITIES_INVALID; nothing written", () => {
  const badCaps = { [RV_PROVIDER]: { ...capsOk()[RV_PROVIDER], efforts: ["ultra"] } };
  const fx = policyRepoWithCaps("rpl395-caps-bad", jsonText(reviewerPolicy()), jsonText(badCaps));
  const iso = installIso("rpl395-caps-bad");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "RUNTIME_CAPABILITIES_INVALID");
  assert.equal(fs.existsSync(iso.defaultFile), false);
  assert.equal(fs.existsSync(path.join(iso.dir, CAPS_NAME)), false);
});

check("FX-MP-065 RPL-395: a working-copy edit of the approved capabilities is INSTALL_WORKTREE_MISMATCH; nothing written", () => {
  const fx = policyRepoWithCaps("rpl395-caps-edited", jsonText(reviewerPolicy()), jsonText(capsOk()));
  fs.writeFileSync(path.join(fx.repo, CAPS_REL), jsonText({ [RV_PROVIDER]: { ...capsOk()[RV_PROVIDER], efforts: ["low"] } }));
  const iso = installIso("rpl395-caps-edited");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_WORKTREE_MISMATCH");
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-066 RPL-395: re-running install with identical policy and capabilities is ALREADY_INSTALLED (idempotent)", () => {
  const fx = policyRepoWithCaps("rpl395-idem", jsonText(reviewerPolicy()), jsonText(capsOk()));
  const iso = installIso("rpl395-idem");
  assert.equal(installCli(fx, iso.env).json.code, "INSTALLED");
  const again = installCli(fx, iso.env);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(again.json.code, "ALREADY_INSTALLED");
  assert.equal(again.json.capabilities, "already_installed");
});

check("FX-MP-067 RPL-395: same policy with changed capabilities replaces only the capabilities file (no policy archive, policy bytes unchanged)", () => {
  const policyText = jsonText(reviewerPolicy());
  const fx = policyRepoWithCaps("rpl395-caps-only-change", policyText, jsonText(capsOk()));
  const iso = installIso("rpl395-caps-only-change");
  assert.equal(installCli(fx, iso.env).status, 0);
  // RPL-436: the strict rule needs an entry for every listed model, so the haiku entry stays (narrowed to low only).
  const narrowed = { [RV_PROVIDER]: { ...capsOk()[RV_PROVIDER], by_model: {
    [RV_OPUS]: { efforts: ["low"], modes: ["standard"] },
    [RV_HAIKU]: { efforts: ["low"], modes: ["standard"] },
  } } };
  fs.writeFileSync(path.join(fx.repo, CAPS_REL), jsonText(narrowed));
  git(fx.repo, ["commit", "-q", "-am", "fixture: narrow capabilities"]);
  git(fx.repo, ["push", "-q", fx.origin, "dev"]);
  git(fx.repo, ["fetch", "-q", "origin"]);
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.capabilities, "installed");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), policyText);
  assert.equal(fs.readFileSync(path.join(iso.dir, CAPS_NAME), "utf8"), jsonText(narrowed));
  assert.equal(fs.existsSync(path.join(iso.dir, "model-policy.v1.json")), false, "no archive when the policy did not change");
  assert.equal(JSON.parse(runCli(RV_CHECK, iso.env).stdout).code, "RUNTIME_UNSUPPORTED", "narrowed capabilities take effect");
});

check("FX-MP-068 RPL-436: installed capabilities must declare by_model for every listed model; explicit flag keeps the provider-level rule", () => {
  const base = capsOk()[RV_PROVIDER];
  const legacy = { [RV_PROVIDER]: { models: base.models, efforts: base.efforts, modes: base.modes } };
  const missingOne = { [RV_PROVIDER]: { ...base, by_model: { [RV_OPUS]: base.by_model[RV_OPUS] } } };
  for (const [label, caps] of [["no by_model", legacy], ["listed model without entry", missingOne]]) {
    const iso = isolatedEnv(`rpl436-strict-${label.replace(/\W+/g, "-")}`);
    writeJson(iso.defaultFile, reviewerPolicy());
    writeJson(path.join(iso.dir, CAPS_NAME), caps);
    const r = runCli(RV_CHECK, iso.env);
    assert.equal(r.status, 1, `${label}: ${r.stdout}${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).code, "RUNTIME_CAPABILITIES_INVALID", label);
  }
  // Explicit --runtime-capabilities keeps the legacy provider-level rule (tooling input, not installed approval).
  const iso = isolatedEnv("rpl436-explicit-legacy");
  writeJson(iso.defaultFile, reviewerPolicy());
  const explicit = path.join(path.dirname(iso.dir), "rpl436-legacy-caps.json");
  writeJson(explicit, legacy);
  const e = runCli([...RV_CHECK, "--runtime-capabilities", explicit], iso.env);
  assert.equal(e.status, 0, e.stdout + e.stderr);
  assert.equal(JSON.parse(e.stdout).code, "ALLOW");
  // install-approved: a committed legacy file is refused before anything is written.
  const fx = policyRepoWithCaps("rpl436-committed-legacy", jsonText(reviewerPolicy()), jsonText(legacy));
  const iso2 = installIso("rpl436-committed-legacy");
  const r2 = installCli(fx, iso2.env);
  assert.equal(r2.status, 1, r2.stdout + r2.stderr);
  assert.equal(r2.json.code, "RUNTIME_CAPABILITIES_INVALID");
  assert.equal(fs.existsSync(iso2.defaultFile), false);
  assert.equal(fs.existsSync(path.join(iso2.dir, CAPS_NAME)), false);
});

check("FX-MP-069 RPL-436: an explicit --capabilities-file that is not committed is DENY INSTALL_NOT_COMMITTED (not absent); nothing written", () => {
  const fx = policyRepoFixture("rpl436-explicit-missing", jsonText(reviewerPolicy()));
  const iso = installIso("rpl436-explicit-missing");
  const r = installCli(fx, iso.env, { extra: ["--capabilities-file", "policy/alt/missing.json"] });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_NOT_COMMITTED");
  assert.equal(fs.existsSync(iso.defaultFile), false);
  assert.equal(fs.existsSync(path.join(iso.dir, CAPS_NAME)), false);
});

// ---------- RPL-142: temporary overrides, `default` command, first install of a later version ----------
const OV_START = Date.parse("2026-01-05T00:00:00Z");
const OV_END = Date.parse("2026-01-12T00:00:00Z");
const override = (patch = {}) => ({
  id: "ov-1", role: "writer", runtime: "example-runtime", risk: "*", ...LARGE_FAST,
  starts_at: "2026-01-05T00:00:00Z", ends_at: "2026-01-12T00:00:00Z", reason: "fixture window", approval_ref: "EXAMPLE-1", ...patch,
});
const withOverrides = (...entries) => basePolicy({ temporary_overrides: entries });
const pick = (policy, now, extra = {}) => selectDefault({ policy, role: "writer", runtime: "example-runtime", risk: "medium", now, ...extra });

check("FX-MP-071 RPL-142: every malformed temporary override makes the whole policy POLICY_INVALID; a valid one passes", () => {
  assert.deepEqual(validateModelPolicy(withOverrides(override())).errors, []);
  assert.deepEqual(validateModelPolicy(withOverrides()).errors, []);
  const rejected = [
    ["must be an array", basePolicy({ temporary_overrides: {} })],
    ["must be an object", withOverrides("x")],
    ["duplicates id", withOverrides(override(), override({ starts_at: "2026-02-01T00:00:00Z", ends_at: "2026-02-02T00:00:00Z" }))],
    ["id missing or not", withOverrides(override({ id: "bad id" }))],
    ["extra is not allowed", withOverrides(override({ extra: 1 }))],
    ["role ghost is not defined", withOverrides(override({ role: "ghost" }))],
    ["runtime must be a concrete runtime", withOverrides(override({ runtime: "*" }))],
    ["risk must be", withOverrides(override({ risk: "gate" }))],
    ["starts_at must be ISO-8601", withOverrides(override({ starts_at: "2026-01-05T00:00:00" }))],
    ["starts_at must be ISO-8601", withOverrides(override({ starts_at: "2026-01-05" }))],
    ["ends_at must be ISO-8601", withOverrides(override({ ends_at: "2026-02-30T00:00:00Z" }))],
    ["ends_at must be ISO-8601", withOverrides(override({ ends_at: "2026-01-12T25:00:00Z" }))],
    ["ends_at must be ISO-8601", withOverrides(override({ ends_at: OV_END }))],
    ["must be before ends_at", withOverrides(override({ ends_at: "2026-01-05T09:00:00+09:00" }))],
    ["references unknown model", withOverrides(override({ model: "example-unlisted" }))],
    ["not listed in roles.writer.allowed", withOverrides(override({ mode: "standard" }))],
    ["overlaps temporary_overrides[0]", withOverrides(override(), override({ id: "ov-2", risk: "low", starts_at: "2026-01-11T00:00:00Z", ends_at: "2026-01-20T00:00:00Z" }))],
  ];
  for (const key of Object.keys(override())) {
    const entry = override();
    delete entry[key];
    rejected.push([`temporary_overrides[0].${key}`, withOverrides(entry)]);
  }
  const off = withOverrides(override());
  off.models[1].modes.fast = false;
  off.roles.writer.default = off.roles.writer.default.filter(rule => rule.model !== "example-large");
  rejected.push(["selects an option that is OFF", off]);
  const bare = withOverrides(override());
  bare.roles.writer.default = [{ runtime: "example-runtime", risk: "low", ...SMALL_HIGH }];
  rejected.push(["no permanent default to return to for risk medium/high", bare]);
  for (const [message, policy] of rejected) {
    const errors = validateModelPolicy(policy).errors;
    assert.ok(errors.some(e => e.includes(message)), `${message}: ${JSON.stringify(errors)}`);
    assert.equal(pick(policy, OV_START).code, "POLICY_INVALID", message);
  }
  // Back-to-back windows, disjoint risks and another runtime are not overlaps.
  assert.deepEqual(validateModelPolicy(withOverrides(
    override({ risk: "low" }), override({ id: "ov-2", risk: "high" }), override({ id: "ov-3", runtime: "other-runtime" }),
    override({ id: "ov-4", starts_at: "2026-01-12T00:00:00Z", ends_at: "2026-01-13T00:00:00Z" }),
  )).errors, []);
});

check("FX-MP-072 RPL-142: window is [start, end); after the end the permanent default returns with no write", () => {
  const policy = withOverrides(override());
  const permanent = pick(basePolicy(), OV_START);
  assert.deepEqual(permanent.selection, SMALL_HIGH);
  assert.equal(permanent.applied_override, null);
  const snapshot = JSON.stringify(policy);
  for (const now of [OV_START - 1, OV_END, OV_END + 1, NaN, "2026-01-06T00:00:00Z", new Date("x")]) {
    assert.deepEqual(pick(policy, now), permanent, `no override at ${String(now)}`);
  }
  for (const now of [OV_START, OV_END - 1, new Date(OV_START)]) {
    const r = pick(policy, now);
    assert.equal(r.status, "SELECTED");
    assert.deepEqual(r.selection, LARGE_FAST);
    assert.deepEqual(r.applied_override, { id: "ov-1", starts_at: "2026-01-05T00:00:00Z", ends_at: "2026-01-12T00:00:00Z" });
    assert.match(r.reasons.join(" "), /ov-1.*2026-01-12T00:00:00Z/);
  }
  assert.equal(JSON.stringify(policy), snapshot);
  // Another runtime, and a risk outside the override, keep their permanent default inside the window.
  assert.equal(pick(policy, OV_START, { runtime: "other" }).applied_override, null);
  assert.equal(pick(withOverrides(override({ risk: "high" })), OV_START).applied_override, null);
});

check("FX-MP-073 RPL-142: +09:00 and Z spellings of the same instants give the same boundaries", () => {
  const kst = withOverrides(override({ starts_at: "2026-01-05T09:00:00+09:00", ends_at: "2026-01-12T09:00:00+09:00" }));
  for (const [now, model] of [[OV_START - 1, "example-small"], [OV_START, "example-large"], [OV_END - 1, "example-large"], [OV_END, "example-small"]]) {
    assert.equal(pick(kst, now).selection.model, model);
    assert.equal(pick(withOverrides(override()), now).selection.model, model);
  }
});

// Policy with a writer override next to a reviewer role and review_grades, for the execution location.
const defaultCaps = () => ({
  example: { models: ["example-small", "example-large"], efforts: [...EFFORTS], modes: [...MODES], by_model: {
    "example-small": { efforts: ["high"], modes: ["standard"] }, "example-large": { efforts: ["high"], modes: ["standard", "fast"] },
  } },
  ...capsOk(),
});
function overridePolicyWithReviewer(patch = {}) {
  const p = withOverrides(override());
  const rv = reviewerPolicy();
  p.models.push(...rv.models);
  p.roles.reviewer = { allowed: rv.roles.reviewer.allowed, default: [{ runtime: "claude", risk: "*", ...rvTuple("medium") }] };
  p.review_grades = {
    standard: [{ provider: RV_PROVIDER, model: RV_OPUS, effort: "medium" }],
    high: [{ provider: RV_PROVIDER, model: RV_OPUS, effort: "high" }],
  };
  return { ...p, ...patch };
}
function defaultIso(name, policy, caps = defaultCaps()) {
  const iso = isolatedEnv(name);
  writeJson(iso.defaultFile, policy);
  writeJson(path.join(iso.dir, CAPS_NAME), caps);
  return iso;
}
const runDefault = (iso, args) => {
  const r = runCli(["default", ...args], iso.env);
  return { status: r.status, json: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
};
const WRITER_ARGS = ["--role", "writer", "--runtime", "example-runtime", "--risk", "medium"];

check("FX-MP-074 RPL-142: a reviewer override is rejected; reviewer defaults and review_grades are the same before, during and after", () => {
  const bad = overridePolicyWithReviewer({ temporary_overrides: [override({ role: "reviewer", runtime: "claude", ...rvTuple("high") })] });
  assert.ok(validateModelPolicy(bad).errors.some(e => e.includes("reviewer cannot be overridden")));
  const policy = overridePolicyWithReviewer();
  assert.deepEqual(validateModelPolicy(policy).errors, []);
  const at = now => {
    const byRisk = selectDefault({ policy, role: "reviewer", runtime: "claude", risk: "high", now });
    assert.equal(byRisk.status, "SELECTED");
    const byGrade = libModelPolicy.resolveDefaultSelection({ policy, runtimeCapabilities: capsOk(), role: "reviewer", runtime: "claude", grade: "standard", now });
    assert.equal(byGrade.status, "ALLOW");
    return JSON.stringify([byRisk, byGrade.requested, reviewerDefaults(policy, "standard"), reviewerDefaults(policy, "high")]);
  };
  assert.equal(at(OV_START), at(OV_START - 1));
  assert.equal(at(OV_END), at(OV_START - 1));
});

check("FX-MP-075 RPL-142: CLI default reads the execution location and prints requested, UNKNOWN effective and the override", () => {
  const iso = defaultIso("default-allow", overridePolicyWithReviewer());
  const during = runDefault(iso, [...WRITER_ARGS, "--at", "2026-01-06T09:00:00+09:00"]);
  assert.equal(during.status, 0, JSON.stringify(during));
  assert.deepEqual(during.json.requested, { provider: "example", model: "example-large", family: "example-family", version: "2", effort: "high", mode: "fast" });
  assert.deepEqual(during.json.effective, { model: "UNKNOWN", effort: "UNKNOWN", mode: "UNKNOWN" });
  assert.equal(during.json.applied_override.id, "ov-1");
  assert.equal(during.json.evaluated_at, "2026-01-06T00:00:00.000Z");
  assert.equal(during.json.dry_run, true);
  assert.equal(during.json.risk, "medium");
  const after = runDefault(iso, [...WRITER_ARGS, "--at", "2026-01-12T00:00:00Z"]);
  assert.equal(after.json.requested.model, "example-small");
  assert.equal(after.json.applied_override, null);
  const live = runDefault(iso, WRITER_ARGS);
  assert.equal(live.status, 0);
  assert.equal("dry_run" in live.json, false);
  // The dry override path is ignored, as for status.
  const elsewhere = path.join(sandbox, "default-allow", "other.json");
  writeJson(elsewhere, basePolicy({ policy_version: "v9" }));
  const r = runCli(["default", ...WRITER_ARGS], { ...iso.env, OH_MY_AI_MODEL_POLICY: elsewhere });
  assert.equal(JSON.parse(r.stdout).policy_version, "v2");
});

check("FX-MP-076 RPL-142: CLI default --grade picks the runtime provider's tuple; missing one is NO_DEFAULT; misuse is exit 2", () => {
  const iso = defaultIso("default-grade", overridePolicyWithReviewer());
  const ok = runDefault(iso, ["--role", "reviewer", "--runtime", "claude", "--grade", "standard"]);
  assert.equal(ok.status, 0, JSON.stringify(ok));
  assert.equal(ok.json.requested.model, RV_OPUS);
  assert.equal(ok.json.requested.mode, "standard");
  assert.equal(ok.json.grade, "standard");
  for (const [runtime, grade] of [["codex", "standard"], ["claude", "gate"], ["other", "standard"]]) {
    const none = runDefault(iso, ["--role", "reviewer", "--runtime", runtime, "--grade", grade]);
    assert.equal(none.status, 1);
    assert.equal(none.json.code, "NO_DEFAULT");
    assert.equal(none.json.requested, null);
  }
  for (const args of [
    ["--role", "writer", "--runtime", "claude", "--grade", "high"],
    ["--role", "reviewer", "--runtime", "claude", "--grade", "ultra"],
    ["--role", "reviewer", "--runtime", "claude", "--grade", "high", "--risk", "high"],
    ["--role", "writer", "--runtime", "claude"],
    ["--role", "writer", "--risk", "low"],
    [...WRITER_ARGS, "--at", "2026-01-06T00:00:00"],
    [...WRITER_ARGS, "--model", "example-small"],
    [...WRITER_ARGS, "extra"],
  ]) assert.equal(runDefault(iso, args).status, 2, args.join(" "));
});

check("FX-MP-077 RPL-142: CLI default denies an unsupported model or effort without conversion; substitutes are listed, not applied", () => {
  const effort = runDefault(defaultIso("default-effort", overridePolicyWithReviewer()), ["--role", "reviewer", "--runtime", "claude", "--grade", "high"]);
  assert.equal(effort.status, 1);
  assert.equal(effort.json.code, "RUNTIME_UNSUPPORTED");
  assert.equal(effort.json.requested.effort, "high", "the denied effort is reported as is");
  assert.deepEqual(effort.json.approved_substitutes, []);

  const caps = defaultCaps();
  caps.example = { ...caps.example, models: ["example-large"], by_model: { "example-large": caps.example.by_model["example-large"] } };
  const policy = basePolicy({ substitutions: [
    { from: SMALL_HIGH, to: LARGE_FAST },
    { from: SMALL_HIGH, to: tuple("example-large", "medium") }, // listed but not allowed for the role: not a candidate
    { from: LARGE_FAST, to: SMALL_HIGH },
  ] });
  const model = runDefault(defaultIso("default-model", policy, caps), WRITER_ARGS);
  assert.equal(model.status, 1);
  assert.equal(model.json.status, "DENY");
  assert.equal(model.json.code, "RUNTIME_UNSUPPORTED");
  assert.equal(model.json.requested.model, "example-small");
  assert.deepEqual(model.json.approved_substitutes, [LARGE_FAST]);

  const missing = runDefault(isolatedEnv("default-missing"), WRITER_ARGS);
  assert.equal(missing.status, 1);
  assert.equal(missing.json.code, "POLICY_MISSING");
  assert.equal(runDefault(defaultIso("default-draft", draftOf(basePolicy())), WRITER_ARGS).json.code, "POLICY_NOT_APPROVED");
  assert.equal(runDefault(defaultIso("default-badcaps", basePolicy(), { example: {} }), WRITER_ARGS).json.code, "RUNTIME_CAPABILITIES_INVALID");
});

check("FX-MP-078 RPL-142: diff shows overrides ADDED/REMOVED/CHANGED; status lists their state without reason or approval_ref", () => {
  const change = (from, to) => diffPolicies(from, to).changes.filter(c => c.path === "temporary_overrides[ov-1]").map(c => c.change);
  const on = withOverrides(override());
  assert.deepEqual(change(basePolicy(), on), ["ADDED"]);
  assert.deepEqual(change(on, basePolicy()), ["REMOVED"]);
  assert.deepEqual(change(on, withOverrides(override({ ends_at: "2026-01-13T00:00:00Z" }))), ["CHANGED"]);
  assert.deepEqual(change(on, withOverrides(override({ approval_ref: "EXAMPLE-2" }))), ["CHANGED"]);
  assert.deepEqual(change(on, structuredClone(on)), []);
  const iso = defaultIso("status-overrides", on);
  const state = now => describeActivePolicy(iso.env, { now }).temporary_overrides.map(o => `${o.id}:${o.state}`);
  assert.deepEqual(state(OV_START - 1), ["ov-1:scheduled"]);
  assert.deepEqual(state(OV_START), ["ov-1:active"]);
  assert.deepEqual(state(OV_END), ["ov-1:expired"]);
  const text = runCli(["status"], iso.env).stdout;
  assert.match(text, /"temporary_overrides"/);
  assert.ok(!text.includes("fixture window") && !text.includes("EXAMPLE-1"));
});

check("FX-MP-079 RPL-142: a first install accepts a non-null previous_version, rollback then has no archive; apply still denies", () => {
  const policy = basePolicy({ policy_version: "v2", previous_version: "v1" });
  const fx = policyRepoFixture("install-first-later", jsonText(policy));
  const iso = installIso("install-first-later");
  const r = installCli(fx, iso.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALLED");
  assert.equal(describeActivePolicy(iso.env).previous_copy_available, false);
  assert.equal(rollbackPolicy(iso.env, { isTTY: true, confirm: () => true }).code, "POLICY_MISSING");
  const strict = isolatedEnv("apply-first-later");
  const denied = applyPolicy(strict.env, fx.file, { isTTY: true, confirm: () => true });
  assert.equal(denied.code, "POLICY_INVALID");
  assert.equal(fs.existsSync(strict.defaultFile), false);
});

check("FX-MP-080 RPL-142: ohmyai models default reaches the same command", () => {
  const iso = defaultIso("default-facade", basePolicy());
  const r = spawnSync(process.execPath, [path.join(here, "oh-my-ai.mjs"), "models", "default", ...WRITER_ARGS],
    { encoding: "utf8", env: { PATH: process.env.PATH, ...iso.env } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).requested.model, "example-small");
});

// ---------- RPL-502: cloud setup reads the approved commit, not the user's checkout ----------
const CLOUD_FILES = ["scripts/cloud-setup-model-policy.sh", "scripts/model-policy.mjs", "scripts/lib/model-policy.mjs", "scripts/lib/remote-redaction.mjs"];
const runCloudSetup = (iso, extra = {}, script = path.join(root, CLOUD_FILES[0])) =>
  spawnSync("bash", [script], { encoding: "utf8", env: { TMPDIR: os.tmpdir(), ...FIXTURE_GIT_ENV, ...iso.env, ...extra } });
const approve = fx => ({ [APPROVED_ENV]: git(fx.repo, ["rev-parse", "refs/remotes/origin/dev"]) });
const checkoutState = repo => [["rev-parse", "HEAD"], ["symbolic-ref", "HEAD"], ["status", "--porcelain"], ["diff", "--cached", "--name-only"],
  ["worktree", "list", "--porcelain"], ["for-each-ref", "refs/heads"]].map(args => git(repo, args));
// Moves the clone to a branch without the policy file, plus a staged and an untracked user file.
function onWorkBranch(fx) {
  git(fx.repo, ["checkout", "-q", "-b", "work"]);
  git(fx.repo, ["rm", "-q", "-r", "policy"]);
  git(fx.repo, ["commit", "-q", "--allow-empty", "-m", "fixture: work branch without the policy"]);
  fs.writeFileSync(path.join(fx.repo, "staged.txt"), "user\n");
  git(fx.repo, ["add", "staged.txt"]);
  fs.writeFileSync(path.join(fx.repo, "untracked.txt"), "user\n");
}
const NEW_REL = "policy/model-policy.json";

check("FX-MP-081 RPL-502: cloud setup installs the approved file while the checkout is on a branch without it; checkout and worktree list unchanged", () => {
  const fx = policyRepoFixture("cloud-worktree", jsonText(basePolicy({ policy_version: "v1" })));
  onWorkBranch(fx);
  const before = checkoutState(fx.repo);
  const iso = installIso("cloud-worktree");
  const tmp = path.join(sandbox, "cloud-worktree-tmp");
  fs.mkdirSync(tmp);
  const r = runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, TMPDIR: tmp, ...approve(fx) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /"INSTALLED"/);
  assert.ok(!r.stdout.includes(APPROVAL.approved_by), "the approver never reaches the log");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), fx.text);
  assert.deepEqual(checkoutState(fx.repo), before);
  assert.deepEqual(fs.readdirSync(tmp), [], "the temporary worktree is removed");
  // Removed after a refused install too, and nothing replaces the active policy.
  pushRemoteVersion(fx, jsonText(draftOf(basePolicy({ policy_version: "v2", previous_version: "v1" }))));
  const denied = runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, TMPDIR: tmp, ...approve(fx) });
  assert.equal(denied.status, 0);
  assert.match(denied.stdout, /POLICY_NOT_APPROVED/);
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), fx.text);
  assert.deepEqual(checkoutState(fx.repo), before);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

check("FX-MP-082 RPL-502: policy file order is the explicit file, policy/model-policy.json on the trusted ref, then the v5.3 file", () => {
  const fx = policyRepoFixture("cloud-file-order", jsonText(basePolicy({ policy_version: "old" })));
  const version = iso => JSON.parse(fs.readFileSync(iso.defaultFile, "utf8")).policy_version;
  // Only in the working copy: not on the trusted ref, so the v5.3 file is still used.
  fs.writeFileSync(path.join(fx.repo, NEW_REL), jsonText(basePolicy({ policy_version: "local-only" })));
  const fallback = installIso("cloud-file-fallback");
  assert.equal(runCloudSetup(fallback, { AI_INSTRUCTIONS_DIR: fx.repo, ...approve(fx) }).status, 0);
  assert.equal(version(fallback), "old");
  pushRemoteVersion(fx, jsonText(basePolicy({ policy_version: "new", previous_version: "old" })), NEW_REL);
  const preferred = installIso("cloud-file-preferred");
  assert.equal(runCloudSetup(preferred, { AI_INSTRUCTIONS_DIR: fx.repo, ...approve(fx) }).status, 0);
  assert.equal(version(preferred), "new");
  const explicit = installIso("cloud-file-explicit");
  assert.equal(runCloudSetup(explicit, { AI_INSTRUCTIONS_DIR: fx.repo, AI_INSTRUCTIONS_POLICY_FILE: REL, ...approve(fx) }).status, 0);
  assert.equal(version(explicit), "old");
});

check("FX-MP-083 RPL-502: repo lookup is AI_INSTRUCTIONS_DIR only when set, else sibling, project dir, /home/user; a mismatched origin is refused", () => {
  const project = policyRepoFixture("cloud-lookup-project", jsonText(basePolicy({ policy_version: "project" })));
  // A copy of the scripts elsewhere, so that the sibling path is under the test's control.
  const home = path.join(sandbox, "cloud-lookup-install");
  const copyRoot = path.join(home, "oh-my-ai");
  for (const rel of CLOUD_FILES) {
    fs.mkdirSync(path.dirname(path.join(copyRoot, rel)), { recursive: true });
    fs.copyFileSync(path.join(root, rel), path.join(copyRoot, rel));
  }
  const script = path.join(copyRoot, CLOUD_FILES[0]);
  const version = iso => JSON.parse(fs.readFileSync(iso.defaultFile, "utf8")).policy_version;

  const viaProject = installIso("cloud-lookup-project-env");
  const r = runCloudSetup(viaProject, { CLAUDE_PROJECT_DIR: project.base, ...approve(project) }, script);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(version(viaProject), "project");

  const sibling = policyRepoFixture("cloud-lookup-install", jsonText(basePolicy({ policy_version: "sibling" })));
  const viaSibling = installIso("cloud-lookup-sibling-env");
  runCloudSetup(viaSibling, { CLAUDE_PROJECT_DIR: project.base, ...approve(sibling) }, script);
  assert.equal(version(viaSibling), "sibling");

  const only = installIso("cloud-lookup-only");
  const missing = runCloudSetup(only, { AI_INSTRUCTIONS_DIR: path.join(sandbox, "nope"), CLAUDE_PROJECT_DIR: project.base, ...approve(project) }, script);
  assert.equal(missing.status, 0);
  assert.match(missing.stdout, /skip/);
  assert.equal(fs.existsSync(only.defaultFile), false, "a set AI_INSTRUCTIONS_DIR never falls through to another repo");

  // The found repo must still be the trusted one: no install and no fall through to the next candidate.
  git(sibling.repo, ["remote", "set-url", "origin", "https://example.invalid/attacker/policy.git"]);
  const refused = installIso("cloud-lookup-mismatch");
  const m = runCloudSetup(refused, { CLAUDE_PROJECT_DIR: project.base, ...approve(project) }, script);
  assert.equal(m.status, 0);
  assert.match(m.stdout, /INSTALL_SOURCE_INVALID/);
  assert.equal(fs.existsSync(refused.defaultFile), false);
  // The last candidate is an absolute path outside the sandbox, so only its place in the order is checked.
  const text = fs.readFileSync(script, "utf8");
  assert.match(text, /ROOT"\)\/ai-instructions" .*CLAUDE_PROJECT_DIR.* "\/home\/user\/ai-instructions"/);
});

// 실패 진단은 한 줄로 만든다(runner는 오류의 첫 줄만 출력한다). 승인자 값은 가리고 임시 경로는 이름만 남긴다.
const maskFixture = s => String(s ?? "").split(APPROVAL.approved_by).join("***").split(sandbox).join("<sandbox>");
const oneLine = (s, max = 300) => maskFixture(s).replace(/\s+/g, " ").trim().slice(-max);
const CHECKOUT_LABELS = ["HEAD", "symbolic-ref", "status", "diff --cached", "worktree list", "refs/heads"];

check("FX-MP-084 RPL-502: concurrent cloud setups on one repo end with the approved policy and leave no worktree behind", () => {
  const fx = policyRepoFixture("cloud-concurrent", jsonText(basePolicy({ policy_version: "v1" })));
  onWorkBranch(fx);
  const before = checkoutState(fx.repo);
  const iso = installIso("cloud-concurrent");
  const script = path.join(root, CLOUD_FILES[0]);
  const approvedEnv = approve(fx);
  const r = spawnSync("bash", ["-c", "for i in 1 2 3 4; do bash \"$0\" & done; wait", script],
    { encoding: "utf8", env: { TMPDIR: os.tmpdir(), ...FIXTURE_GIT_ENV, ...iso.env, ...approvedEnv, AI_INSTRUCTIONS_DIR: fx.repo } });
  const installed = fs.existsSync(iso.defaultFile) ? fs.readFileSync(iso.defaultFile, "utf8") : null;
  const problems = [];
  // 읽기 실패(git 오류 등)도 판정에 넣는다. 잡아서 문제로 남기므로 통과로 이어지지 않는다.
  let after = null;
  try {
    after = checkoutState(fx.repo);
  } catch (error) {
    problems.push(`checkout read failed: ${oneLine(error.message, 200)}`);
  }
  if (r.status !== 0) problems.push(`exit expected=0 actual=${r.status} signal=${r.signal}`);
  if (installed !== fx.text) problems.push(`installed file differs: expected_bytes=${fx.text.length} actual_bytes=${installed === null ? "missing" : installed.length}`);
  if (after) {
    CHECKOUT_LABELS.forEach((label, i) => {
      if (before[i] !== after[i]) problems.push(`${label} changed: expected=${oneLine(before[i], 120)} actual=${oneLine(after[i], 120)}`);
    });
  }
  if (problems.length) {
    const approved = approvedEnv[APPROVED_ENV].slice(0, 12);
    let worktreeText;
    try {
      const worktrees = git(fx.repo, ["worktree", "list", "--porcelain"]).split("\n").filter(l => l.startsWith("worktree "));
      worktreeText = `${worktrees.length} [${worktrees.map(l => oneLine(l, 120)).join(" | ")}]`;
    } catch (error) {
      worktreeText = `unreadable: ${oneLine(error.message, 160)}`;
    }
    // 4개 실행의 거부 사유(skip·install-approved·code·reasons 줄)를 골라 한 줄로 모은다. 끝부분만으로는 잘린다.
    // "reasons": [ 다음 줄들(사유 문자열)도 닫는 ] 전까지 함께 모은다.
    const outLines = r.stdout.split("\n");
    const reasonLines = [];
    outLines.forEach((l, i) => {
      if (/\[model-policy\] (skip|install-approved):|"code":/.test(l)) reasonLines.push(l);
      if (/"reasons"/.test(l)) {
        for (let j = i; j < outLines.length && j < i + 8; j += 1) {
          reasonLines.push(outLines[j]);
          if (j > i && /^\s*\]/.test(outLines[j])) break;
        }
      }
    });
    const reasons = oneLine(reasonLines.join(" | "), 2000);
    throw new Error(`FX-MP-084 ${problems.join("; ")}; approved_commit=${approved}; leftover_worktrees=${worktreeText}; reasons="${reasons}"; stdout_tail="${oneLine(r.stdout)}"; stderr_tail="${oneLine(r.stderr)}"`);
  }
});

// ---------- RPL-475: only the exact commit the Owner approved is installed ----------
const SOURCE_NAME = "policy-source.json";
const OTHER_SHA = "a".repeat(40);
const tipOf = fx => git(fx.repo, ["rev-parse", "refs/remotes/origin/dev"]);
const writeSource = (iso, extra = {}) => writeJson(path.join(iso.dir, SOURCE_NAME), { schema_version: 1, remote_url: FX_SLUG, branch: "dev", ...extra });
const dirBytes = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), "utf8")]));
const policyV = (version, previous = null) => jsonText(basePolicy({ policy_version: version, previous_version: previous }));

check("FX-MP-085 RPL-475: without an approved SHA the trusted tip is INSTALL_SHA_MISSING; nothing written (CLI and cloud script)", () => {
  const fx = policyRepoFixture("sha-missing", policyV("v1"));
  const iso = installIso("sha-missing");
  const r = installCli(fx, iso.env, { approvedSha: null });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.json.code, "INSTALL_SHA_MISSING");
  const cloud = runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo });
  assert.equal(cloud.status, 0, "session start never fails");
  assert.match(cloud.stdout, /INSTALL_SHA_MISSING/);
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-086 RPL-475: a short, long, non-hex, branch or tag value is INSTALL_SHA_MISSING in env and in policy-source.json", () => {
  const fx = policyRepoFixture("sha-format", policyV("v1"));
  const sha = tipOf(fx);
  git(fx.repo, ["tag", "approved"]);
  for (const bad of [sha.slice(0, 12), sha.slice(0, 39), `${sha}0`, `${sha.slice(0, 39)}g`, "dev", "origin/dev", "approved", "HEAD"]) {
    const iso = installIso("sha-format-env");
    assert.equal(installCli(fx, iso.env, { approvedSha: bad }).json.code, "INSTALL_SHA_MISSING", bad);
    const isoFile = installIso("sha-format-file");
    writeSource(isoFile, { approved_sha: bad });
    assert.equal(installCli(fx, isoFile.env, { approvedSha: null }).json.code, "INSTALL_SHA_MISSING", `file ${bad}`);
    assert.equal(fs.existsSync(iso.defaultFile) || fs.existsSync(isoFile.defaultFile), false);
  }
});

check("FX-MP-087 RPL-475: the matching SHA installs from env, file or both; env and file that disagree are INSTALL_SHA_MISMATCH", () => {
  const fx = policyRepoFixture("sha-match", policyV("v1"));
  const sha = tipOf(fx);
  for (const [via, envSha, fileSha] of [["env", sha.toUpperCase(), undefined], ["file", null, sha], ["both", sha, sha]]) {
    const iso = installIso(`sha-match-${via}`);
    if (fileSha) writeSource(iso, { approved_sha: fileSha });
    const r = installCli(fx, iso.env, { approvedSha: envSha });
    assert.equal(r.json.code, "INSTALLED", r.stdout + r.stderr);
    assert.equal(r.json.approved_sha, sha);
    assert.equal(r.json.approved_sha_via, via);
  }
  const iso = installIso("sha-disagree");
  writeSource(iso, { approved_sha: OTHER_SHA });
  assert.equal(installCli(fx, iso.env, { approvedSha: sha }).json.code, "INSTALL_SHA_MISMATCH");
  assert.equal(fs.existsSync(iso.defaultFile), false);
});

check("FX-MP-088 RPL-475: a newer tip, an ancestor approval or another branch's commit is INSTALL_SHA_MISMATCH; the installed files stay byte-identical, no archive", () => {
  const fx = policyRepoWithCaps("sha-moved", jsonText(reviewerPolicy("v1")), jsonText(capsOk()));
  const approved = tipOf(fx);
  const iso = installIso("sha-moved");
  assert.equal(installCli(fx, iso.env, { approvedSha: approved }).json.code, "INSTALLED");
  const before = dirBytes(iso.dir);
  // An unrelated commit moves the tip as well: the rule is the exact commit, not "the policy did not change".
  pushRemoteVersion(fx, "# unrelated\n", "docs/unrelated.md");
  const unrelated = installCli(fx, iso.env, { approvedSha: approved });
  assert.equal(unrelated.status, 1);
  assert.equal(unrelated.json.code, "INSTALL_SHA_MISMATCH");
  pushRemoteVersion(fx, jsonText(reviewerPolicy("v2", "v1")));
  assert.equal(installCli(fx, iso.env, { approvedSha: approved }).json.code, "INSTALL_SHA_MISMATCH");
  assert.equal(installCli(fx, iso.env, { approvedSha: OTHER_SHA }).json.code, "INSTALL_SHA_MISMATCH");
  const cloud = runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, [APPROVED_ENV]: approved });
  assert.equal(cloud.status, 0);
  assert.match(cloud.stdout, /INSTALL_SHA_MISMATCH/);
  assert.equal(runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo }).status, 0);
  assert.deepEqual(dirBytes(iso.dir), before);
  // The Owner approves the new tip: the same script installs it.
  assert.match(runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, ...approve(fx) }).stdout, /"INSTALLED"/);
  assert.equal(readPolicyFile(iso.defaultFile).policy.policy_version, "v2");
});

check("FX-MP-089 RPL-475: the cloud script creates no worktree before the approved SHA equals the tip", () => {
  const fx = policyRepoFixture("sha-no-worktree", policyV("v1"));
  // git wrapper that records every worktree call, then runs the real git.
  const bin = path.join(sandbox, "sha-no-worktree-bin");
  const calls = path.join(sandbox, "sha-no-worktree-calls");
  const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8", env: { PATH: process.env.PATH } }).stdout.trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/bash\ncase " $* " in *" worktree add "*) echo "$*" >> "${calls}";; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const PATH = `${bin}:${process.env.PATH}`;
  const iso = installIso("sha-no-worktree");
  for (const extra of [{}, { [APPROVED_ENV]: OTHER_SHA }]) runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, PATH, ...extra });
  assert.equal(fs.existsSync(calls), false, "no worktree for a refused approval");
  runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, PATH, ...approve(fx) });
  const added = fs.readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(added.length, 1);
  assert.ok(added[0].endsWith(` ${tipOf(fx)}`), "the worktree is created at the approved SHA, not at a moving ref");
});

check("FX-MP-090 RPL-475: trust-source never writes an approved SHA and drops an old one, so the next install is refused and the policy kept", () => {
  const fx = policyRepoFixture("sha-retrust", policyV("v1"));
  const iso = installIso("sha-retrust", { source: null });
  writeSource(iso, { approved_sha: tipOf(fx) });
  assert.equal(installCli(fx, iso.env, { approvedSha: null }).json.code, "INSTALLED");
  const before = fs.readFileSync(iso.defaultFile, "utf8");
  assert.equal(trustSource(iso.env, { remoteUrl: FX_URL, branch: "dev", isTTY: true, confirm: () => true }).code, "TRUSTED");
  assert.equal("approved_sha" in JSON.parse(fs.readFileSync(path.join(iso.dir, SOURCE_NAME), "utf8")), false);
  assert.equal(installCli(fx, iso.env, { approvedSha: null }).json.code, "INSTALL_SHA_MISSING");
  assert.equal(fs.readFileSync(iso.defaultFile, "utf8"), before);
});

check("FX-MP-091 RPL-475: no repository file that runs at setup or session start sets an approval input", () => {
  for (const rel of ["Makefile", "setup.sh", ".claude/settings.json", "claude/settings.json", "codex/hooks.json", CLOUD_FILES[0]]) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /OH_MY_AI_POLICY_(?:APPROVED_SHA|TRUSTED_SOURCE)["']?\s*[=:]\s*\S/, rel);
  }
});

check("FX-MP-092 RPL-475: status shows installed_commit of the installed policy; UNKNOWN when unrecorded or changed by another path", () => {
  const fx = policyRepoFixture("sha-status", policyV("v1"));
  const iso = installIso("sha-status");
  const first = tipOf(fx);
  installCli(fx, iso.env);
  const commit = () => describeActivePolicy(iso.env).installed_commit;
  assert.equal(commit(), first);
  assert.equal(JSON.parse(runCli(["status"], iso.env).stdout).installed_commit, first);
  // Same policy bytes at a newly approved commit: already installed, and the record follows the approval.
  pushRemoteVersion(fx, "# unrelated\n", "docs/unrelated.md");
  assert.equal(installCli(fx, iso.env).json.code, "ALREADY_INSTALLED");
  assert.equal(commit(), tipOf(fx));
  assert.notEqual(commit(), first);
  const candidate = path.join(sandbox, "sha-status", "v2.json");
  writeJson(candidate, basePolicy({ policy_version: "v2", previous_version: "v1" }));
  assert.equal(applyPolicy(iso.env, candidate, { isTTY: true, confirm: () => true }).code, "APPLIED");
  assert.equal(commit(), "UNKNOWN", "apply does not come from an approved commit");
  const bare = isolatedEnv("sha-status-bare");
  writeJson(bare.defaultFile, basePolicy());
  assert.equal(describeActivePolicy(bare.env).installed_commit, "UNKNOWN");
});

check("FX-MP-093 RPL-475: a skipped version stays refused, and status and default show the drift without changing the selection", () => {
  const caps = defaultCaps();
  const fx = policyRepoWithCaps("sha-skip", policyV("v1"), jsonText(caps));
  const iso = installIso("sha-skip");
  assert.equal(installCli(fx, iso.env).json.code, "INSTALLED");
  const read = env => [JSON.parse(runCli(["status"], env).stdout), JSON.parse(runCli(["default", ...WRITER_ARGS], env).stdout)];
  const installed = tipOf(fx);
  const same = read({ ...iso.env, [APPROVED_ENV]: installed });
  for (const out of same) {
    assert.equal(out.approval_drift, false);
    assert.equal(out.installed_file, REL);
    assert.equal("approval_warning" in out, false);
  }
  pushRemoteVersion(fx, policyV("v3", "v2"));
  const before = dirBytes(iso.dir);
  const refused = runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, ...approve(fx) });
  assert.match(refused.stdout, /POLICY_INVALID/);
  assert.deepEqual(dirBytes(iso.dir), before);
  const drifted = read({ ...iso.env, ...approve(fx) });
  for (const out of drifted) {
    assert.equal(out.approval_drift, true);
    assert.equal(out.installed_commit, installed);
    assert.equal(out.approved_sha, tipOf(fx));
    assert.match(out.approval_warning, /not from the approved commit/);
  }
  assert.equal(drifted[1].status, "ALLOW");
  assert.deepEqual(drifted[1].requested, same[1].requested);
  // Unknown on either side is not drift.
  for (const out of read(iso.env)) assert.deepEqual([out.approved_sha, out.approval_drift], ["UNKNOWN", null]);
  fs.rmSync(path.join(iso.dir, "policy-install.json"));
  for (const out of read({ ...iso.env, ...approve(fx) })) assert.deepEqual([out.installed_commit, out.installed_file, out.approval_drift], ["UNKNOWN", "UNKNOWN", null]);
  // Recovery: approve the intermediate release first, then the newest one.
  pushRemoteVersion(fx, policyV("v2", "v1"));
  assert.match(runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, ...approve(fx) }).stdout, /"INSTALLED"/);
  pushRemoteVersion(fx, policyV("v3", "v2"));
  assert.match(runCloudSetup(iso, { AI_INSTRUCTIONS_DIR: fx.repo, ...approve(fx) }).stdout, /"INSTALLED"/);
  assert.equal(read({ ...iso.env, ...approve(fx) })[0].approval_drift, false);
});

check("FX-MP-094 RPL-142: NO_DEFAULT names a role the policy does not define apart from a missing rule", () => {
  const iso = defaultIso("default-unknown-role", basePolicy());
  const ghost = runDefault(iso, ["--role", "ghost", "--runtime", "claude", "--risk", "low"]);
  assert.equal(ghost.status, 1);
  assert.equal(ghost.json.code, "NO_DEFAULT");
  assert.deepEqual(ghost.json.reasons, ["role ghost is not defined in the policy"]);
  const p = basePolicy();
  p.roles.writer.default = [];
  assert.match(pick(p, OV_START).reasons[0], /^no default for role writer/);
});

let passed = 0;
const failures = [];
for (const { name, fn } of cases) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}: ${error.message.split("\n")[0]}`);
  }
}
fs.rmSync(sandbox, { recursive: true, force: true });
console.log(`FX-MP: ${passed}/${cases.length} fixtures passed`);
if (failures.length) process.exitCode = 1;
