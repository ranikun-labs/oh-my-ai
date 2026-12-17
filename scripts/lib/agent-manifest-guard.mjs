/**
 * RPL-116 isolated, fail-closed agent-dispatch contract.
 * This module validates evidence; it does NOT create agents or query runtimes.
 * It cannot attest effective model settings without a trusted runtime verifier.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadExecutionPolicy, resolveModelSelection } from "./model-policy.mjs";

const ROLES = new Set(["coordinator", "writer", "reviewer", "research"]);
const REASONING = new Set(["low", "medium", "high", "max"]);
const PERMISSIONS = new Set(["read-only", "scoped-write"]);
const SHA = /^[0-9a-f]{40}$/i;
const present = value => typeof value === "string" && value.trim().length > 0;
const unknownModel = value => typeof value === "string" && value.trim().toUpperCase() === "UNKNOWN";
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const result = (status, code, reasons, extra = {}) => ({ status, code, reasons, ...extra });

export function validateAgentManifest(manifest) {
  const errors = [];
  if (!record(manifest)) return result("BLOCKED", "F4_PROMPT_INVALID", ["manifest must be an object"]);
  for (const path of ["agent_id", "task"]) {
    if (!present(manifest[path])) errors.push(path + " missing");
  }
  if (!ROLES.has(manifest.role)) errors.push("role invalid/missing");
  if (!PERMISSIONS.has(manifest.permissions)) errors.push("permissions invalid/missing");
  if (!record(manifest.requested)) errors.push("requested missing");
  else {
    if (!present(manifest.requested.model) || unknownModel(manifest.requested.model)) errors.push("requested.model missing");
    if (!REASONING.has(manifest.requested.reasoning)) errors.push("requested.reasoning missing/invalid");
    if (typeof manifest.requested.fast !== "boolean") errors.push("requested.fast missing/not boolean");
  }
  if (!record(manifest.runtime) || !present(manifest.runtime.id)) errors.push("runtime.id missing");
  if (!record(manifest.authorization) || !present(manifest.authorization.scope) || !present(manifest.authorization.evidence_ref)) {
    errors.push("authorization scope/evidence_ref missing");
  }
  if (manifest.role === "reviewer") {
    if (manifest.permissions !== "read-only") errors.push("reviewer must be read-only");
    if (!record(manifest.target) || !SHA.test(manifest.target.base_sha) || !SHA.test(manifest.target.head_sha)) {
      errors.push("reviewer requires fixed 40-hex base_sha/head_sha");
    }
    if (!present(manifest.reviewing_agent_id) || manifest.reviewing_agent_id === manifest.agent_id) {
      errors.push("reviewer requires distinct reviewing_agent_id");
    }
  }
  if (manifest.role === "writer") {
    if (manifest.permissions !== "scoped-write") errors.push("writer requires scoped-write permission");
    if (!record(manifest.target) || !present(manifest.target.repo) || !present(manifest.target.branch) || !present(manifest.target.primary_jira)) {
      errors.push("writer requires repo, branch and primary_jira");
    }
  }
  return errors.length ? result("BLOCKED", "F4_PROMPT_INVALID", errors) : result("VALID", "MANIFEST_VALID", []);
}

/**
 * Optional model-policy gate (docs/contracts/model-policy.md). Inactive unless the caller
 * passes options.modelPolicy, options.modelPolicyEnv, or options.requireModelPolicy === true.
 * - modelPolicy: an object the trusted caller already loaded (drafts still fail: POLICY_NOT_APPROVED).
 * - modelPolicyEnv: an env object; the guard reads ONLY the execution location via
 *   loadExecutionPolicy (default file; OH_MY_AI_MODEL_POLICY counts only if the active file
 *   sets allow_path_override: true).
 * options.runtimeModelCapabilities must come from a trusted runtime adapter; without
 * it the policy gate fails closed (RUNTIME_UNSUPPORTED).
 */
function checkModelPolicy(manifest, options) {
  const { modelPolicy, modelPolicyEnv, requireModelPolicy, runtimeModelCapabilities } = options;
  const hasPolicy = modelPolicy !== undefined && modelPolicy !== null;
  const hasEnv = modelPolicyEnv !== undefined && modelPolicyEnv !== null;
  if (!hasPolicy && !hasEnv && requireModelPolicy !== true) return null;
  let policy = hasPolicy ? modelPolicy : undefined;
  if (!hasPolicy && hasEnv) {
    const loaded = loadExecutionPolicy(modelPolicyEnv);
    if (loaded.status !== "VALID") {
      return result("BLOCKED", loaded.status, loaded.errors.length ? loaded.errors : ["execution policy " + loaded.status]);
    }
    policy = loaded.policy;
  }
  const requested = {
    provider: manifest.requested.provider ?? manifest.runtime.id,
    model: manifest.requested.model,
    effort: manifest.requested.reasoning,
    mode: manifest.requested.fast === true ? "fast" : "standard",
  };
  const verdict = resolveModelSelection({ policy, role: manifest.role, requested, runtimeCapabilities: runtimeModelCapabilities });
  if (verdict.status === "ALLOW") return null;
  return result("BLOCKED", verdict.code, verdict.reasons);
}

/**
 * Compare requested vs effective {model, effort, mode}. Per field: MATCH when both known and equal,
 * MISMATCH when both known and different, UNKNOWN when either side is missing/"UNKNOWN".
 * Overall: any MISMATCH -> MISMATCH; else any UNKNOWN -> UNKNOWN; else MATCH.
 * UNKNOWN is reported as UNVERIFIED_CONFIG (label) and is never presented as a match or PASS.
 * Naming follows the PR #220 contract vocabulary; no code is imported from it.
 */
export function compareEffective({ requested, effective } = {}) {
  const known = value => typeof value === "string" && value.trim().length > 0 && value.trim().toUpperCase() !== "UNKNOWN";
  const fields = {};
  for (const key of ["model", "effort", "mode"]) {
    const want = requested?.[key];
    const got = effective?.[key];
    fields[key] = known(want) && known(got) ? (want === got ? "MATCH" : "MISMATCH") : "UNKNOWN";
  }
  const values = Object.values(fields);
  const status = values.includes("MISMATCH") ? "MISMATCH" : values.includes("UNKNOWN") ? "UNKNOWN" : "MATCH";
  const label = status === "UNKNOWN" ? "UNVERIFIED_CONFIG" : status;
  return { status, label, fields };
}

// RPL-482 research Role Target/Authority contract (docs/contracts/agent-manifest-guard.md).
// Research dispatch is allowed only when every condition below holds; any miss stays CAPABILITY_BLOCKED.
const RESEARCH_TOOLS = new Set(["Read", "Grep", "Glob", "WebSearch", "WebFetch"]);
const RESEARCH_DEFINITION = /^research-[a-z][a-z0-9-]*$/;
const OWNER_JIRA_KEY = /^RPL-[1-9][0-9]*$/;
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.claude/agents");

// Frontmatter keys an agent definition may use. Any other key (hooks, mcpServers, permissionMode, ...) fails closed.
const DEFINITION_KEYS = new Set(["name", "description", "model", "effort", "tools", "disallowedTools", "color"]);

// Strict parse of .claude/agents/<name>.md frontmatter. Returns the single-line `tools` list, or null
// when the file is unreadable, malformed, has a continuation line, a duplicate or unknown key, or no tools key.
function readAgentDefinitionTools(name, agentDir) {
  let source;
  try { source = fs.readFileSync(path.join(agentDir, name + ".md"), "utf8"); }
  catch { return null; }
  const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatter) return null;
  const seen = new Set();
  let tools = null;
  for (const entry of frontmatter[1].split(/\r?\n/)) {
    if (entry.trim() === "") continue;
    if (/^\s/.test(entry)) return null; // indented continuation (multi-line value or nested block)
    const parsed = entry.match(/^([A-Za-z][A-Za-z0-9_-]*):(.*)$/);
    if (!parsed) return null;
    const key = parsed[1];
    if (!DEFINITION_KEYS.has(key) || seen.has(key)) return null;
    seen.add(key);
    if (key === "tools") tools = parsed[2].trim();
  }
  if (tools === null) return null;
  return tools.split(",").map(tool => tool.trim());
}

// Returns the list of unmet research conditions (empty = allowed by the authority contract).
function researchAuthorityReasons(manifest, options) {
  const reasons = [];
  if (manifest.permissions !== "read-only") reasons.push("research requires read-only permission");
  if (manifest.authorization.scope !== "read-only") reasons.push("research authorization.scope must be read-only");
  if (!present(manifest.authorization.evidence_ref) || !OWNER_JIRA_KEY.test(manifest.authorization.evidence_ref)) {
    reasons.push("research authorization.evidence_ref must be an Owner-approved Jira key (RPL-<number>)");
  }
  const target = manifest.target;
  const paths = record(target) ? target.read_paths : undefined;
  if (!record(target) || !present(target.repo) || !REPO_SLUG.test(target.repo)) reasons.push("research target.repo must be owner/name");
  if (!Array.isArray(paths) || paths.length === 0
      || !paths.every(p => present(p) && !path.isAbsolute(p) && !p.includes("\\") && !p.split("/").includes(".."))) {
    reasons.push("research target.read_paths must be a non-empty list of relative paths without traversal");
  }
  if (!present(manifest.agent_definition) || !RESEARCH_DEFINITION.test(manifest.agent_definition)) {
    reasons.push("research agent_definition must name a research-* agent");
  } else {
    const tools = readAgentDefinitionTools(manifest.agent_definition, options.agentDefinitionsDir ?? DEFAULT_AGENT_DIR);
    if (!tools || tools.length === 0 || !tools.every(tool => RESEARCH_TOOLS.has(tool))) {
      reasons.push("research agent definition tools must be a subset of Read, Grep, Glob, WebSearch, WebFetch");
    }
  }
  // Model-policy pass is mandatory for research (fail-closed): no policy source means no model permission.
  const hasPolicySource = (options.modelPolicy !== undefined && options.modelPolicy !== null)
    || (options.modelPolicyEnv !== undefined && options.modelPolicyEnv !== null)
    || options.requireModelPolicy === true;
  if (!hasPolicySource) reasons.push("research requires a model policy gate");
  return reasons;
}

/**
 * capability must be obtained at dispatch time from a trusted adapter.
 * A static capability-registry declaration is not a runtime setting proof.
 * options (optional): { modelPolicy, modelPolicyEnv, requireModelPolicy, runtimeModelCapabilities, agentDefinitionsDir }.
 * Model-policy loading reuses checkModelPolicy only (no separate loader). It applies to writer, reviewer and research.
 * coordinator is always blocked. research passes only with the RPL-482 authority conditions (read-only scope,
 * Owner Jira key, repo + read_paths target, read-only agent definition, model policy gate); any miss is CAPABILITY_BLOCKED.
 * A model-policy pass alone never grants dispatch.
 * With no options the writer/reviewer behavior is unchanged from RPL-116.
 */
export function preflightDispatch(manifest, capability, options = {}) {
  const checked = validateAgentManifest(manifest);
  if (checked.status !== "VALID") return checked;
  if (manifest.authorization.status !== "approved") {
    return result("BLOCKED", "APPROVAL_BLOCKED", ["explicit scope approval absent"]);
  }
  if (manifest.role === "coordinator") {
    return result("BLOCKED", "CAPABILITY_BLOCKED", ["coordinator dispatch target/authority contract not approved"]);
  }
  if (manifest.role === "research") {
    const reasons = researchAuthorityReasons(manifest, options);
    if (reasons.length) return result("BLOCKED", "CAPABILITY_BLOCKED", reasons);
  }
  if (!record(capability) || capability.runtime_id !== manifest.runtime.id || !present(capability.verification_ref)) {
    return result("BLOCKED", "CAPABILITY_BLOCKED", ["runtime-specific capability evidence missing or mismatched"]);
  }
  const required = ["model_selection", "reasoning_selection", "fast_override"];
  if (manifest.role === "reviewer") required.push("independent_context");
  const unsupported = required.filter(k => !record(capability[k]) || capability[k].supported !== true || !present(capability[k].evidence_ref));
  if (unsupported.length) return result("BLOCKED", "CAPABILITY_BLOCKED", unsupported.map(k => k + " not verified supported"));
  const policyGate = checkModelPolicy(manifest, options);
  if (policyGate) return policyGate;
  return result("READY", "READY_TO_DISPATCH", [], {required_capabilities:required});
}

/**
 * Verify reported effective settings against requested settings and evidence.
 * A successful proof callback is provided ONLY by a trusted runtime adapter.
 * Without the callback (or with synthetic/self-attested evidence), return
 * ROUTING_UNVERIFIED. Never translate this result into formal reviewer PASS.
 */
export function verifyDispatchEvidence(manifest, observation, verifyRuntimeAttestation) {
  const checked = validateAgentManifest(manifest);
  if (checked.status !== "VALID") return checked;
  if (!record(observation) || observation.dispatched !== true) {
    return result("BLOCKED", "NOT_RUN", ["no agent dispatch evidence"]);
  }
  if (!record(observation.attestation) || !present(observation.attestation.ref)
      || observation.attestation.runtime_id !== manifest.runtime.id
      || observation.attestation.agent_id !== manifest.agent_id) {
    return result("BLOCKED", "ROUTING_UNVERIFIED", ["runtime attestation missing/mismatched"]);
  }
  if (typeof verifyRuntimeAttestation !== "function") {
    return result("BLOCKED", "ROUTING_UNVERIFIED", ["trusted runtime attestation verifier not supplied"]);
  }
  let trusted = false;
  try { trusted = verifyRuntimeAttestation(observation.attestation) === true; }
  catch { trusted = false; }
  if (!trusted) return result("BLOCKED", "ROUTING_UNVERIFIED", ["runtime attestation did not verify"]);
  const effective = observation.attestation.effective;
  if (!record(effective) || !present(effective.model) || unknownModel(effective.model) || !REASONING.has(effective.reasoning) || typeof effective.fast !== "boolean") {
    return result("BLOCKED", "ROUTING_UNVERIFIED", ["effective settings incomplete or unknown"]);
  }
  if (effective.model !== manifest.requested.model || effective.reasoning !== manifest.requested.reasoning || effective.fast !== manifest.requested.fast) {
    return result("BLOCKED", "SETTING_MISMATCH", ["effective model/reasoning/fast differs from request; do not silently fallback"]);
  }
  if (manifest.role === "reviewer") {
    if (observation.attestation.independent_context !== true || !present(observation.attestation.independent_context_ref)) {
      return result("BLOCKED", "REVIEW_UNVERIFIED", ["independent review context not verified"]);
    }
    const reviewed = observation.attestation.reviewed;
    if (!record(reviewed) || reviewed.base_sha !== manifest.target.base_sha || reviewed.head_sha !== manifest.target.head_sha) {
      return result("BLOCKED", "REVIEW_UNVERIFIED", ["review target stale or different from fixed Base/HEAD"]);
    }
  }
  return result("EVIDENCE_MATCHED", "SETTINGS_VERIFIED", [], {review_acceptance:"NOT_EVALUATED"});
}
