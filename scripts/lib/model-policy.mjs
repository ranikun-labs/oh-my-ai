/**
 * Model policy: owner-approved permission file + deterministic resolver.
 * Schema and rules: docs/contracts/model-policy.md.
 *
 * Scope boundary: this module validates a policy, decides ALLOW/DENY for one requested
 * {provider, model, effort, mode} selection, picks a role default without any AI call,
 * and manages the active file (diff / apply / rollback). It does NOT load evaluation
 * data, query runtimes, dispatch agents, or substitute models implicitly.
 * Runtime capability (what a provider/runtime supports) is a separate input and is
 * checked after policy permission. Both must pass.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HIDDEN_REMOTE, isAmbiguousRemote, sanitizeUrl } from "./remote-redaction.mjs";

export const SCHEMA_VERSION = 1;
export const EFFORT_LEVELS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
export const MODES = Object.freeze(["standard", "fast"]);
export const RISK_LEVELS = Object.freeze(["low", "medium", "high"]);
export const WILDCARD = "*";
export const DECISION_CODES = Object.freeze([
  "POLICY_MISSING", "POLICY_INVALID", "POLICY_NOT_APPROVED", "UNKNOWN_MODEL", "MODEL_DISABLED",
  "EFFORT_DISABLED", "MODE_DISABLED", "ROLE_NOT_ALLOWED", "RUNTIME_UNSUPPORTED",
  "SUBSTITUTION_NOT_APPROVED", "NO_DEFAULT", "DEFAULT_SELECTED", "APPLIED", "ROLLED_BACK",
  "APPLY_REQUIRES_TTY", "APPLY_NOT_CONFIRMED", "ROLLBACK_REQUIRES_TTY", "ROLLBACK_NOT_CONFIRMED",
  "INSTALLED", "ALREADY_INSTALLED", "INSTALL_SOURCE_INVALID", "INSTALL_NOT_COMMITTED", "INSTALL_WORKTREE_MISMATCH", "INSTALL_SHA_MISSING", "INSTALL_SHA_MISMATCH", "SHA_APPROVED",
  "SOURCE_NOT_REGISTERED", "SOURCE_CONFLICT", "SOURCE_INVALID", "SOURCE_OK", "TRUSTED", "TRUST_REQUIRES_TTY", "TRUST_NOT_CONFIRMED",
  "RUNTIME_CAPABILITIES_INVALID",
]);

const TOP_KEYS = [
  "schema_version", "policy_version", "previous_version", "status", "approved_by", "approved_at",
  "allow_path_override", "models", "roles", "cost_limits", "substitutions", "evaluation_ref", "review_grades", "temporary_overrides",
];
const REQUIRED_TOP_KEYS = ["schema_version", "policy_version", "previous_version", "status", "models", "roles"];
const MODEL_KEYS = ["provider", "family", "version", "id", "enabled", "efforts", "modes"];
const ROLE_KEYS = ["allowed", "default"];
const DEFAULT_KEYS = ["runtime", "risk", "provider", "model", "effort", "mode"];
const TUPLE_KEYS = ["provider", "model", "effort", "mode"];
// RPL-395: 검수 등급별 허용 검수자(review_grades). 높은 등급부터 확인해야 가장 높은 등급을 찾는다.
export const REVIEW_GRADES = Object.freeze(["low", "standard", "high", "gate", "expert"]);
const REVIEW_GRADES_DESC = Object.freeze([...REVIEW_GRADES].reverse());
const REVIEW_TUPLE_KEYS = ["provider", "model", "effort"];
// RPL-436: reviewer provider names in the private policy. The receipt's claude/codex map to these (RPL-421).
const REVIEW_PROVIDERS = Object.freeze(["anthropic", "openai"]);
const VERSION = /^[A-Za-z0-9._-]+$/;
const hasOwn = (obj, key) => obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const present = value => typeof value === "string" && value.trim().length > 0;
const list = value => (Array.isArray(value) ? value : []);
const decision = (status, code, reasons, extra = {}) => ({ status, code, reasons, ...extra });

function tupleErrors(tuple, where, modelKeys) {
  const errors = [];
  if (!isRecord(tuple)) return [where + " must be an object"];
  for (const key of Object.keys(tuple)) if (!TUPLE_KEYS.includes(key)) errors.push(`${where}.${key} is not allowed`);
  if (!present(tuple.provider)) errors.push(where + ".provider missing");
  if (!present(tuple.model)) errors.push(where + ".model missing");
  else if (present(tuple.provider) && !modelKeys.has(JSON.stringify([tuple.provider, tuple.model]))) {
    errors.push(`${where} references unknown model ${tuple.provider}/${tuple.model}`);
  }
  if (!EFFORT_LEVELS.includes(tuple.effort)) errors.push(`${where}.effort must be one of ${EFFORT_LEVELS.join("/")}`);
  if (!MODES.includes(tuple.mode)) errors.push(`${where}.mode must be one of ${MODES.join("/")}`);
  return errors;
}

function statusErrors(policy) {
  const errors = [];
  const status = policy.status;
  if (typeof status !== "string" || (status !== "ACTIVE" && !status.startsWith("DRAFT"))) {
    return ["status must be ACTIVE or DRAFT*"];
  }
  if (status === "ACTIVE") {
    if (!present(policy.approved_by)) errors.push("ACTIVE policy requires approved_by");
    if (!present(policy.approved_at) || Number.isNaN(Date.parse(policy.approved_at))) {
      errors.push("ACTIVE policy requires approved_at (ISO-8601 timestamp)");
    }
  } else {
    for (const key of ["approved_by", "approved_at"]) {
      if (policy[key] !== undefined && policy[key] !== null) errors.push(`${status} policy must not carry ${key}`);
    }
  }
  return errors;
}

// review_grades: 등급 → 허용 검수자 {provider, model, effort} 목록. 모델은 같은 정책에 있고 enabled 여야 하며,
// 강도는 그 모델에서 켜져 있어야 한다. 값이 없으면(키 없음) 이 기능을 쓰지 않는 정책이다.
function reviewGradeErrors(grades, policy) {
  if (!isRecord(grades)) return ["review_grades must be an object"];
  const errors = [];
  const models = Array.isArray(policy.models) ? policy.models : [];
  for (const [grade, list] of Object.entries(grades)) {
    if (!REVIEW_GRADES.includes(grade)) { errors.push(`review_grades.${grade} is not a known grade`); continue; }
    if (!Array.isArray(list)) { errors.push(`review_grades.${grade} must be an array`); continue; }
    const seen = new Set();
    list.forEach((t, i) => {
      const where = `review_grades.${grade}[${i}]`;
      if (!isRecord(t)) { errors.push(where + " must be an object"); return; }
      for (const key of Object.keys(t)) if (!REVIEW_TUPLE_KEYS.includes(key)) errors.push(`${where}.${key} is not allowed`);
      if (!present(t.provider)) errors.push(where + ".provider missing");
      else if (!REVIEW_PROVIDERS.includes(t.provider)) errors.push(`${where}.provider must be anthropic or openai`);
      if (!present(t.model)) errors.push(where + ".model missing");
      if (!EFFORT_LEVELS.includes(t.effort)) errors.push(`${where}.effort must be one of ${EFFORT_LEVELS.join("/")}`);
      if (!present(t.provider) || !present(t.model) || !EFFORT_LEVELS.includes(t.effort)) return;
      const slot = JSON.stringify([t.provider, t.model, t.effort]);
      if (seen.has(slot)) errors.push(`${where} duplicates ${t.provider}/${t.model}@${t.effort} in ${grade}`);
      seen.add(slot);
      const model = models.find(m => isRecord(m) && m.provider === t.provider && m.id === t.model);
      if (!model) errors.push(`${where} references unknown model ${t.provider}/${t.model}`);
      else if (model.enabled !== true) errors.push(`${where} references a disabled model ${t.provider}/${t.model}`);
      else if (!(hasOwn(model.efforts, t.effort) && model.efforts[t.effort] === true)) errors.push(`${where} selects an effort that is OFF`);
    });
  }
  return errors;
}

/**
 * Structural validation of a parsed policy object. Returns { valid, errors }.
 * options.runtimeCapabilities (optional, from a trusted adapter): also rejects any model,
 * effort or mode that the policy enables but the runtime does not declare (POLICY_INVALID).
 * Resolve-time support is separate: see evaluate() (RUNTIME_UNSUPPORTED).
 */
export function validateModelPolicy(policy, options = {}) {
  const errors = [];
  if (!isRecord(policy)) return { valid: false, errors: ["policy must be an object"] };
  for (const key of Object.keys(policy)) if (!TOP_KEYS.includes(key)) errors.push(`${key} is not an allowed top-level key`);
  for (const key of REQUIRED_TOP_KEYS) if (!hasOwn(policy, key)) errors.push(`${key} missing`);
  if (policy.schema_version !== SCHEMA_VERSION) errors.push(`schema_version must be ${SCHEMA_VERSION}`);
  if (!present(policy.policy_version) || !VERSION.test(policy.policy_version)) errors.push("policy_version missing or not [A-Za-z0-9._-]+");
  if (policy.previous_version !== null) {
    if (!present(policy.previous_version) || !VERSION.test(policy.previous_version)) errors.push("previous_version must be null or [A-Za-z0-9._-]+");
    else if (policy.previous_version === policy.policy_version) errors.push("previous_version equals policy_version");
  }
  if (hasOwn(policy, "status")) errors.push(...statusErrors(policy));
  if (hasOwn(policy, "allow_path_override") && typeof policy.allow_path_override !== "boolean") {
    errors.push("allow_path_override must be boolean");
  }

  const modelKeys = new Set();
  if (!Array.isArray(policy.models)) errors.push("models must be an array");
  else {
    policy.models.forEach((model, i) => {
      const where = `models[${i}]`;
      if (!isRecord(model)) { errors.push(where + " must be an object"); return; }
      for (const key of Object.keys(model)) if (!MODEL_KEYS.includes(key)) errors.push(`${where}.${key} is not allowed`);
      if (!present(model.provider)) errors.push(where + ".provider missing");
      if (!present(model.family)) errors.push(where + ".family missing");
      if (!present(model.version)) errors.push(where + ".version missing");
      if (!present(model.id)) errors.push(where + ".id missing");
      if (typeof model.enabled !== "boolean") errors.push(where + ".enabled must be boolean");
      if (present(model.provider) && present(model.id)) {
        const key = JSON.stringify([model.provider, model.id]);
        if (modelKeys.has(key)) errors.push(`${where} duplicates ${model.provider}/${model.id}`);
        modelKeys.add(key);
      }
      if (hasOwn(model, "efforts")) {
        if (!isRecord(model.efforts)) errors.push(where + ".efforts must be an object");
        else for (const [level, on] of Object.entries(model.efforts)) {
          if (!EFFORT_LEVELS.includes(level)) errors.push(`${where}.efforts.${level} is not a known effort level`);
          else if (typeof on !== "boolean") errors.push(`${where}.efforts.${level} must be boolean`);
        }
      }
      if (hasOwn(model, "modes")) {
        if (!isRecord(model.modes)) errors.push(where + ".modes must be an object");
        else for (const [mode, on] of Object.entries(model.modes)) {
          if (!MODES.includes(mode)) errors.push(`${where}.modes.${mode} is not a known mode`);
          else if (typeof on !== "boolean") errors.push(`${where}.modes.${mode} must be boolean`);
        }
      }
    });
  }

  if (!isRecord(policy.roles)) errors.push("roles must be an object");
  else for (const [role, entry] of Object.entries(policy.roles)) {
    const where = `roles.${role}`;
    if (!isRecord(entry)) { errors.push(`${where} must be an object {allowed, default?}`); continue; }
    for (const key of Object.keys(entry)) if (!ROLE_KEYS.includes(key)) errors.push(`${where}.${key} is not allowed`);
    if (!Array.isArray(entry.allowed)) { errors.push(`${where}.allowed must be an array`); continue; }
    entry.allowed.forEach((tuple, i) => errors.push(...tupleErrors(tuple, `${where}.allowed[${i}]`, modelKeys)));
    if (entry.default === undefined) continue;
    if (!Array.isArray(entry.default)) { errors.push(`${where}.default must be an array`); continue; }
    const seen = new Set();
    entry.default.forEach((rule, i) => {
      const at = `${where}.default[${i}]`;
      if (!isRecord(rule)) { errors.push(at + " must be an object"); return; }
      for (const key of Object.keys(rule)) if (!DEFAULT_KEYS.includes(key)) errors.push(`${at}.${key} is not allowed`);
      if (!present(rule.runtime)) errors.push(at + ".runtime missing");
      if (![...RISK_LEVELS, WILDCARD].includes(rule.risk)) errors.push(`${at}.risk must be low/medium/high/*`);
      const slot = `${rule.runtime}|${rule.risk}`;
      if (seen.has(slot)) errors.push(`${at} duplicates runtime/risk ${slot}`);
      seen.add(slot);
      const tuple = { provider: rule.provider, model: rule.model, effort: rule.effort, mode: rule.mode };
      const tErrors = tupleErrors(tuple, at, modelKeys);
      errors.push(...tErrors);
      if (tErrors.length === 0) {
        if (!entry.allowed.some(item => sameTuple(item, tuple))) errors.push(`${at} is not listed in ${where}.allowed`);
        const model = Array.isArray(policy.models) ? policy.models.find(m => isRecord(m) && m.provider === tuple.provider && m.id === tuple.model) : undefined;
        if (model && !selectionOn(model, tuple)) errors.push(`${at} selects an option that is OFF`);
      }
    });
  }

  if (hasOwn(policy, "cost_limits") && policy.cost_limits !== undefined) {
    if (!isRecord(policy.cost_limits)) errors.push("cost_limits must be an object");
    else for (const [task, limit] of Object.entries(policy.cost_limits)) {
      if (!isRecord(limit)) errors.push(`cost_limits.${task} must be an object`);
      else if (hasOwn(limit, "requires_approval") && typeof limit.requires_approval !== "boolean") {
        errors.push(`cost_limits.${task}.requires_approval must be boolean`);
      }
    }
  }
  if (hasOwn(policy, "substitutions") && policy.substitutions !== undefined) {
    if (!Array.isArray(policy.substitutions)) errors.push("substitutions must be an array");
    else policy.substitutions.forEach((pair, i) => {
      const where = `substitutions[${i}]`;
      if (!isRecord(pair)) { errors.push(where + " must be an object"); return; }
      errors.push(...tupleErrors(pair.from, `${where}.from`, modelKeys));
      errors.push(...tupleErrors(pair.to, `${where}.to`, modelKeys));
      if (sameTuple(pair.from, pair.to)) errors.push(where + " from and to are identical");
    });
  }
  if (hasOwn(policy, "evaluation_ref") && policy.evaluation_ref !== null && typeof policy.evaluation_ref !== "string") {
    errors.push("evaluation_ref must be a string or null");
  }
  if (hasOwn(policy, "review_grades") && policy.review_grades !== undefined) {
    errors.push(...reviewGradeErrors(policy.review_grades, policy));
  }
  if (hasOwn(policy, "temporary_overrides") && policy.temporary_overrides !== undefined) {
    errors.push(...temporaryOverrideErrors(policy.temporary_overrides, policy, modelKeys));
  }
  if (options.runtimeCapabilities !== undefined && Array.isArray(policy.models)) {
    errors.push(...runtimeSupportErrors(policy.models, options.runtimeCapabilities));
  }
  return { valid: errors.length === 0, errors };
}

/**
 * A declared per-model map is authoritative. Callers requiring model-specific
 * evidence cannot use provider defaults even when the map is absent.
 */
function supportFor(runtime, modelId, requireModelEvidence = false) {
  if (!requireModelEvidence && !hasOwn(runtime, "by_model")) {
    return { efforts: list(runtime.efforts), modes: list(runtime.modes) };
  }
  const scoped = isRecord(runtime.by_model) && hasOwn(runtime.by_model, modelId)
    ? runtime.by_model[modelId] : undefined;
  if (!isRecord(scoped) ||
      !Array.isArray(scoped.efforts) || !scoped.efforts.every(effort => EFFORT_LEVELS.includes(effort)) ||
      !Array.isArray(scoped.modes) || !scoped.modes.every(mode => MODES.includes(mode))) {
    return { efforts: [], modes: [] };
  }
  return { efforts: scoped.efforts, modes: scoped.modes };
}

function runtimeSupportErrors(models, runtimeCapabilities) {
  const errors = [];
  if (!isRecord(runtimeCapabilities)) return ["runtimeCapabilities must be an object"];
  models.forEach((model, i) => {
    if (!isRecord(model)) return;
    const on = obj => (isRecord(obj) ? Object.keys(obj).filter(k => obj[k] === true) : []);
    const efforts = on(model.efforts);
    const modes = on(model.modes);
    if (model.enabled !== true && efforts.length === 0 && modes.length === 0) return;
    const runtime = hasOwn(runtimeCapabilities, model.provider) && isRecord(runtimeCapabilities[model.provider])
      ? runtimeCapabilities[model.provider] : null;
    const where = `models[${i}] ${model.provider}/${model.id}`;
    if (!runtime) { errors.push(`${where} enabled but runtime declares no capability for provider ${model.provider}`); return; }
    if (!list(runtime.models).includes(model.id)) errors.push(`${where} not declared by runtime capability`);
    const support = supportFor(runtime, model.id);
    for (const level of efforts) if (!support.efforts.includes(level)) errors.push(`${where}.efforts.${level} enabled but not declared by runtime`);
    for (const mode of modes) if (!support.modes.includes(mode)) errors.push(`${where}.modes.${mode} enabled but not declared by runtime`);
  });
  return errors;
}

function sameTuple(a, b) {
  return isRecord(a) && isRecord(b) && TUPLE_KEYS.every(k => a[k] === b[k]);
}

function selectionOn(model, tuple) {
  return model.enabled === true && hasOwn(model.efforts, tuple.effort) && model.efforts[tuple.effort] === true
    && hasOwn(model.modes, tuple.mode) && model.modes[tuple.mode] === true;
}

function findModel(policy, provider, id) {
  return policy.models.find(m => m.provider === provider && m.id === id);
}

function evaluate(policy, role, requested, runtimeCapabilities, requireModelEvidence) {
  if (!isRecord(requested)) return decision("DENY", "UNKNOWN_MODEL", ["requested selection missing"]);
  const model = findModel(policy, requested.provider, requested.model);
  if (!model) return decision("DENY", "UNKNOWN_MODEL", [`${requested.provider}/${requested.model} is not listed in the policy (unlisted models are disabled)`]);
  if (model.enabled !== true) return decision("DENY", "MODEL_DISABLED", [`${requested.provider}/${requested.model} is disabled`]);
  if (!hasOwn(model.efforts, requested.effort) || model.efforts[requested.effort] !== true) {
    return decision("DENY", "EFFORT_DISABLED", [`effort ${requested.effort} is off for this model`]);
  }
  if (!hasOwn(model.modes, requested.mode) || model.modes[requested.mode] !== true) {
    return decision("DENY", "MODE_DISABLED", [`mode ${requested.mode} is off for this model`]);
  }
  // Missing inputs are named separately so the cause is visible: role (역할 정보 없음) and runtime (실행 환경 정보 없음).
  if (typeof role !== "string" || role.length === 0) {
    return decision("DENY", "ROLE_NOT_ALLOWED", ["역할 정보 없음: role not supplied (fail-closed)"]);
  }
  const entry = hasOwn(policy.roles, role) ? policy.roles[role] : undefined;
  if (!isRecord(entry) || !list(entry.allowed).some(item => sameTuple(item, requested))) {
    return decision("DENY", "ROLE_NOT_ALLOWED", [`role ${role} is not allowed this selection`]);
  }
  if (!isRecord(runtimeCapabilities)) {
    return decision("DENY", "RUNTIME_UNSUPPORTED", ["실행 환경 정보 없음: runtimeCapabilities not supplied (fail-closed)"]);
  }
  const runtime = hasOwn(runtimeCapabilities, requested.provider) ? runtimeCapabilities[requested.provider] : undefined;
  if (!isRecord(runtime)) {
    return decision("DENY", "RUNTIME_UNSUPPORTED", [`no runtime capability supplied for provider ${requested.provider} (fail-closed)`]);
  }
  const support = supportFor(runtime, requested.model, requireModelEvidence);
  const supported = list(runtime.models).includes(requested.model)
    && support.efforts.includes(requested.effort)
    && support.modes.includes(requested.mode);
  if (!supported) return decision("DENY", "RUNTIME_UNSUPPORTED", ["runtime does not support the requested model/effort/mode (no conversion)"]);
  return decision("ALLOW", "ALLOW", [], {
    role,
    policy_version: policy.policy_version,
    resolved: { provider: requested.provider, model: requested.model, effort: requested.effort, mode: requested.mode },
  });
}

/**
 * Decide ALLOW/DENY for one selection. No implicit fallback: a substitute is used only
 * when the caller passes `substitute` AND the exact (requested -> substitute) pair is
 * listed in policy.substitutions. Draft policies are denied (POLICY_NOT_APPROVED).
 */
export function resolveModelSelection({ policy, role, requested, runtimeCapabilities, substitute, requireModelEvidence = false } = {}) {
  if (policy === undefined || policy === null) return decision("DENY", "POLICY_MISSING", ["no model policy supplied"]);
  const checked = validateModelPolicy(policy);
  if (!checked.valid) return decision("DENY", "POLICY_INVALID", checked.errors);
  if (policy.status !== "ACTIVE") return decision("DENY", "POLICY_NOT_APPROVED", [`policy status ${policy.status} is not ACTIVE; drafts cannot execute`]);
  const direct = evaluate(policy, role, requested, runtimeCapabilities, requireModelEvidence);
  if (direct.status === "ALLOW" || substitute === undefined) return direct;
  // `substitutions` is optional: a policy without the key approves no pair (DENY, never a TypeError).
  const approved = list(policy.substitutions).some(pair => sameTuple(pair.from, requested) && sameTuple(pair.to, substitute));
  if (!approved) {
    return decision("DENY", "SUBSTITUTION_NOT_APPROVED", ["requested->substitute pair is not listed in substitutions"]);
  }
  const alt = evaluate(policy, role, substitute, runtimeCapabilities, requireModelEvidence);
  return { ...alt, substituted_for: requested };
}

// ---------- temporary overrides (RPL-142) ----------

// RPL-142: time-boxed role defaults. Every key is required.
const OVERRIDE_KEYS = ["id", "role", "runtime", "risk", ...TUPLE_KEYS, "starts_at", "ends_at", "reason", "approval_ref"];
export const REVIEWER_ROLE = "reviewer";
// Reviewer provider per runtime, used only to pick a review_grades tuple (selectReviewer).
const REVIEW_PROVIDER_BY_RUNTIME = Object.freeze({ claude: "anthropic", codex: "openai" });
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Epoch ms of an ISO-8601 instant that names its offset (Z or +hh:mm). NaN for anything else, including 02-30. */
export function parseInstant(value) {
  const m = typeof value === "string" ? ISO_INSTANT.exec(value) : null;
  if (!m) return NaN;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return NaN;
  return Date.parse(value);
}

const risksOf = risk => (risk === WILDCARD ? RISK_LEVELS : [risk]);
const ruleCovers = (rule, runtime, risk) => isRecord(rule) && (rule.runtime === WILDCARD || rule.runtime === runtime)
  && (rule.risk === WILDCARD || rule.risk === risk);

// RPL-142 temporary_overrides. An override may only pick among tuples the role already allows, never for the reviewer
// role, and only where a permanent default exists to return to at expiry.
function temporaryOverrideErrors(overrides, policy, modelKeys) {
  if (!Array.isArray(overrides)) return ["temporary_overrides must be an array"];
  const errors = [];
  const ids = new Set();
  const placed = [];
  overrides.forEach((o, i) => {
    const where = `temporary_overrides[${i}]`;
    if (!isRecord(o)) { errors.push(where + " must be an object"); return; }
    for (const key of Object.keys(o)) if (!OVERRIDE_KEYS.includes(key)) errors.push(`${where}.${key} is not allowed`);
    for (const key of ["role", "reason", "approval_ref"]) if (!present(o[key])) errors.push(`${where}.${key} missing`);
    if (!present(o.id) || !VERSION.test(o.id)) errors.push(where + ".id missing or not [A-Za-z0-9._-]+");
    else if (ids.has(o.id)) errors.push(`${where} duplicates id ${o.id}`);
    else ids.add(o.id);

    const runtimeOk = present(o.runtime) && o.runtime !== WILDCARD;
    if (!runtimeOk) errors.push(where + ".runtime must be a concrete runtime");
    const riskOk = [...RISK_LEVELS, WILDCARD].includes(o.risk);
    if (!riskOk) errors.push(where + ".risk must be low/medium/high/*");
    const start = parseInstant(o.starts_at);
    const end = parseInstant(o.ends_at);
    if (Number.isNaN(start)) errors.push(where + ".starts_at must be ISO-8601 with Z or an explicit offset");
    if (Number.isNaN(end)) errors.push(where + ".ends_at must be ISO-8601 with Z or an explicit offset");
    if (start >= end) errors.push(where + ".starts_at must be before ends_at");

    const tuple = { provider: o.provider, model: o.model, effort: o.effort, mode: o.mode };
    const tErrors = tupleErrors(tuple, where, modelKeys);
    errors.push(...tErrors);
    const entry = isRecord(policy.roles) && hasOwn(policy.roles, o.role) && isRecord(policy.roles[o.role]) ? policy.roles[o.role] : null;
    if (o.role === REVIEWER_ROLE) errors.push(`${where}.role reviewer cannot be overridden (review strength is never time-boxed)`);
    else if (present(o.role) && entry === null) errors.push(`${where}.role ${o.role} is not defined in roles`);
    if (entry !== null && tErrors.length === 0) {
      if (!list(entry.allowed).some(item => sameTuple(item, tuple))) errors.push(`${where} is not listed in roles.${o.role}.allowed`);
      const model = list(policy.models).find(m => isRecord(m) && m.provider === tuple.provider && m.id === tuple.model);
      if (model && !selectionOn(model, tuple)) errors.push(where + " selects an option that is OFF");
    }
    if (entry !== null && runtimeOk && riskOk) {
      const bare = risksOf(o.risk).filter(risk => !list(entry.default).some(rule => ruleCovers(rule, o.runtime, risk)));
      if (bare.length > 0) errors.push(`${where} has no permanent default to return to for risk ${bare.join("/")}`);
    }
    if (!present(o.role) || !runtimeOk || !riskOk || !(start < end)) return;
    for (const p of placed) {
      const sameSlot = p.role === o.role && p.runtime === o.runtime && risksOf(p.risk).some(risk => risksOf(o.risk).includes(risk));
      if (sameSlot && start < p.end && p.start < end) errors.push(`${where} overlaps ${p.where} (same role, runtime, risk and time)`);
    }
    placed.push({ where, role: o.role, runtime: o.runtime, risk: o.risk, start, end });
  });
  return errors;
}

/** scheduled / active / expired at `now` (ms). The window is [starts_at, ends_at): the end instant is expired. */
export function overrideState(override, now) {
  if (Number.isNaN(now)) return "unknown";
  if (now < parseInstant(override.starts_at)) return "scheduled";
  return now < parseInstant(override.ends_at) ? "active" : "expired";
}

// ms or Date -> ms. Anything else is NaN, which never activates an override.
const toMs = now => (now instanceof Date ? now.getTime() : (typeof now === "number" ? now : NaN));

// Missing, invalid or non-ACTIVE policy -> DENY decision, else null.
function executablePolicyError(policy) {
  if (policy === undefined || policy === null) return decision("DENY", "POLICY_MISSING", ["no model policy supplied"]);
  const checked = validateModelPolicy(policy);
  if (!checked.valid) return decision("DENY", "POLICY_INVALID", checked.errors);
  if (policy.status !== "ACTIVE") return decision("DENY", "POLICY_NOT_APPROVED", [`policy status ${policy.status} is not ACTIVE`]);
  return null;
}

/**
 * Deterministic role default. No AI call. Rules: roles[role].default entries keyed by
 * runtime and risk ("*" = wildcard). Most specific wins: an exact runtime outranks an
 * exact risk; no match returns NO_DEFAULT (block, never a fallback). The returned
 * selection still has to pass resolveModelSelection (runtime support is checked there).
 * RPL-142: a temporary_overrides entry active at `now` (ms or Date) wins over the permanent rules and is
 * reported in applied_override and reasons. Expiry is this comparison only: nothing is written or scheduled.
 */
export function selectDefault({ policy, role, runtime, risk, now = Date.now() } = {}) {
  const blocked = executablePolicyError(policy);
  if (blocked) return blocked;
  if (!present(runtime) || runtime === WILDCARD || !RISK_LEVELS.includes(risk)) {
    return decision("DENY", "NO_DEFAULT", ["selection key needs a concrete runtime and risk low|medium|high"]);
  }
  const at = toMs(now);
  const override = list(policy.temporary_overrides).find(o => o.role === role && ruleCovers(o, runtime, risk)
    && overrideState(o, at) === "active");
  if (override) {
    return decision("SELECTED", "DEFAULT_SELECTED", [`temporary override ${override.id} applies until ${override.ends_at}`], {
      role,
      runtime,
      risk,
      policy_version: policy.policy_version,
      rule: { runtime: override.runtime, risk: override.risk },
      selection: { provider: override.provider, model: override.model, effort: override.effort, mode: override.mode },
      applied_override: { id: override.id, starts_at: override.starts_at, ends_at: override.ends_at },
    });
  }
  const rules = hasOwn(policy.roles, role) && isRecord(policy.roles[role]) ? list(policy.roles[role].default) : [];
  const matches = rules.filter(rule => ruleCovers(rule, runtime, risk));
  if (!hasOwn(policy.roles, role)) return decision("DENY", "NO_DEFAULT", [`role ${role} is not defined in the policy`]);
  if (matches.length === 0) return decision("DENY", "NO_DEFAULT", [`no default for role ${role} runtime ${runtime} risk ${risk} (blocked, not substituted)`]);
  const rank = rule => (rule.runtime === runtime ? 2 : 0) * 10 + (rule.risk === risk ? 1 : 0);
  const best = [...matches].sort((a, b) => rank(b) - rank(a))[0];
  return decision("SELECTED", "DEFAULT_SELECTED", [], {
    role,
    runtime,
    risk,
    policy_version: policy.policy_version,
    rule: { runtime: best.runtime, risk: best.risk },
    selection: { provider: best.provider, model: best.model, effort: best.effort, mode: best.mode },
    applied_override: null,
  });
}

// ---------- review grades (RPL-395) ----------

/**
 * Highest review grade whose allowed list contains {provider, model, effort}, or null.
 * Expects a policy that passed validateModelPolicy (loadExecutionPolicy). No review_grades → null.
 */
export function resolveReviewGrade(policy, tuple) {
  const grades = isRecord(policy) && isRecord(policy.review_grades) ? policy.review_grades : null;
  if (grades === null || !isRecord(tuple)) return null;
  for (const grade of REVIEW_GRADES_DESC) {
    const list = Array.isArray(grades[grade]) ? grades[grade] : [];
    if (list.some(t => t.provider === tuple.provider && t.model === tuple.model && t.effort === tuple.effort)) return grade;
  }
  return null;
}

/** Allowed reviewer tuples for one grade. No review_grades → []. Unknown grade name throws. */
export function reviewerDefaults(policy, grade) {
  if (!REVIEW_GRADES.includes(grade)) throw new TypeError(`unknown review grade: ${grade}`);
  const grades = isRecord(policy) && isRecord(policy.review_grades) ? policy.review_grades : {};
  const list = Array.isArray(grades[grade]) ? grades[grade] : [];
  return list.map(t => ({ provider: t.provider, model: t.model, effort: t.effort }));
}

// First review_grades tuple of the runtime's own provider. A review tuple carries no mode, so it is standard.
function selectReviewer(policy, runtime, grade) {
  const provider = hasOwn(REVIEW_PROVIDER_BY_RUNTIME, runtime) ? REVIEW_PROVIDER_BY_RUNTIME[runtime] : null;
  const first = provider === null ? undefined : reviewerDefaults(policy, grade).find(t => t.provider === provider);
  if (!first) return decision("DENY", "NO_DEFAULT", [`no review_grades entry for grade ${grade} runtime ${runtime} (blocked, not substituted)`]);
  return decision("SELECTED", "DEFAULT_SELECTED", [], { selection: { ...first, mode: "standard" }, applied_override: null });
}

/**
 * What to request for one delegation or review (RPL-142, CLI `default`): pick the default, then pass it through
 * resolveModelSelection with the runtime capabilities. Exactly one of risk / grade; grade is for the reviewer role.
 * A DENY never switches models: approved_substitutes only lists exact substitutions pairs that would be ALLOWed.
 * `effective` is always UNKNOWN because nothing has run yet.
 */
export function resolveDefaultSelection({ policy, runtimeCapabilities, role, runtime, risk, grade, now = Date.now() } = {}) {
  if (grade !== undefined && (role !== REVIEWER_ROLE || risk !== undefined || !REVIEW_GRADES.includes(grade))) {
    throw new TypeError("grade needs the reviewer role, a known grade and no risk");
  }
  const checkedAt = toMs(now);
  const base = {
    policy_version: isRecord(policy) ? policy.policy_version ?? null : null,
    role,
    runtime,
    ...(grade === undefined ? { risk } : { grade }),
    requested: null,
    effective: { model: "UNKNOWN", effort: "UNKNOWN", mode: "UNKNOWN" },
    applied_override: null,
    evaluated_at: Number.isNaN(checkedAt) ? null : new Date(checkedAt).toISOString(),
  };
  const finish = (status, code, reasons, extra = {}) => ({ status, code, reasons, ...base, ...extra });
  const picked = executablePolicyError(policy)
    ?? (grade === undefined ? selectDefault({ policy, role, runtime, risk, now }) : selectReviewer(policy, runtime, grade));
  if (picked.status !== "SELECTED") return finish("DENY", picked.code, picked.reasons, { approved_substitutes: [] });

  const { selection } = picked;
  const model = findModel(policy, selection.provider, selection.model);
  const chosen = {
    requested: { provider: selection.provider, model: selection.model, family: model.family, version: model.version, effort: selection.effort, mode: selection.mode },
    applied_override: picked.applied_override,
  };
  const allows = requested => resolveModelSelection({ policy, role, requested, runtimeCapabilities });
  const verdict = allows(selection);
  if (verdict.status === "ALLOW") return finish("ALLOW", "ALLOW", picked.reasons, chosen);
  const substitutes = list(policy.substitutions)
    .filter(pair => sameTuple(pair.from, selection) && allows(pair.to).status === "ALLOW")
    .map(pair => ({ ...pair.to }));
  return finish("DENY", verdict.code, [...picked.reasons, ...verdict.reasons], { ...chosen, approved_substitutes: substitutes });
}

// ---------- paths ----------

/**
 * Default active location: ${XDG_CONFIG_HOME}/oh-my-ai/model-policy.json when XDG_CONFIG_HOME is an
 * ABSOLUTE path, else ~/.config/oh-my-ai/model-policy.json. A relative XDG_CONFIG_HOME is ignored
 * (it would resolve against the caller's cwd). `via` is "xdg" when the XDG base moved the location
 * away from $HOME/.config, otherwise "default". Trust assumption: whoever controls the environment
 * controls this location, so env write access is policy authority (see docs/contracts/model-policy.md).
 */
export function resolveDefaultLocation(env = process.env) {
  const home = env.HOME || os.homedir();
  const defaultBase = path.join(home, ".config");
  const xdg = present(env.XDG_CONFIG_HOME) && path.isAbsolute(env.XDG_CONFIG_HOME) ? path.normalize(env.XDG_CONFIG_HOME) : null;
  const configHome = xdg ?? defaultBase;
  const via = xdg !== null && configHome !== path.normalize(defaultBase) ? "xdg" : "default";
  return { path: path.join(configHome, "oh-my-ai", "model-policy.json"), via };
}

/** Default active location path only (see resolveDefaultLocation). */
export function resolveDefaultPolicyPath(env = process.env) {
  return resolveDefaultLocation(env).path;
}

function resolveOverridePolicyPath(env) {
  return present(env.OH_MY_AI_MODEL_POLICY) ? path.resolve(env.OH_MY_AI_MODEL_POLICY) : null;
}

/**
 * validate / diff / check (dry): OH_MY_AI_MODEL_POLICY if set (via "override"), else the default
 * location (via "default" | "xdg"). Never execution: the result says where it came from, and
 * an override result is never execution approval.
 */
export function resolveDryPolicy(env = process.env) {
  const override = resolveOverridePolicyPath(env);
  if (override !== null) return { path: override, via: "override" };
  return resolveDefaultLocation(env);
}

/** Path-only form of resolveDryPolicy. */
export function resolveDryPolicyPath(env = process.env) {
  return resolveDryPolicy(env).path;
}

/**
 * Execution, apply and rollback. The default location is always used, unless the default
 * file is itself a valid ACTIVE policy that sets allow_path_override: true. A draft at the
 * override path can therefore never unlock execution.
 */
export function resolveExecutionPolicyPath(env = process.env) {
  const base0 = resolveDefaultLocation(env);
  const override = resolveOverridePolicyPath(env);
  if (override === null) return { path: base0.path, via: base0.via };
  const base = readPolicyFile(base0.path);
  if (base.status === "VALID" && base.policy.status === "ACTIVE" && base.policy.allow_path_override === true) {
    return { path: override, via: "override" };
  }
  return { path: base0.path, via: base0.via, override_ignored: override };
}

/** Archived copy of a previous version, stored next to the active file. */
export function previousCopyPath(activePath, previousVersion) {
  const dir = path.dirname(activePath);
  return path.join(dir, `model-policy.${previousVersion}.json`);
}

/** Read and validate a policy file. Never throws. Drafts are VALID here (validate/diff). */
export function readPolicyFile(filePath, options = {}) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { status: "POLICY_MISSING", path: filePath, policy: null, errors: [] };
    return { status: "POLICY_INVALID", path: filePath, policy: null, errors: ["unreadable: " + error.code] };
  }
  let policy;
  try {
    policy = JSON.parse(text);
  } catch {
    return { status: "POLICY_INVALID", path: filePath, policy: null, errors: ["not valid JSON"] };
  }
  const checked = validateModelPolicy(policy, options);
  if (!checked.valid) return { status: "POLICY_INVALID", path: filePath, policy: null, errors: checked.errors };
  return { status: "VALID", path: filePath, policy, errors: [] };
}

/**
 * The policy execution would use. Returns POLICY_NOT_APPROVED for any non-ACTIVE file.
 * This is the only loader the guard uses when given an env (not an object).
 */
export function loadExecutionPolicy(env = process.env) {
  const target = resolveExecutionPolicyPath(env);
  const read = readPolicyFile(target.path);
  const base = { path: target.path, via: target.via, policy: null };
  if (read.status !== "VALID") return { ...base, status: read.status, errors: read.errors };
  if (read.policy.status !== "ACTIVE") {
    return { ...base, status: "POLICY_NOT_APPROVED", errors: [`status ${read.policy.status} is not ACTIVE`] };
  }
  return { ...base, status: "VALID", policy: read.policy, errors: [] };
}

/**
 * Owner-facing summary of the execution policy (what the guard would load).
 * `status` is the validation/execution result (unchanged). The approval state of the file is
 * exposed separately: policy_status (ACTIVE / DRAFT*), approved_by, approved_at (null when absent).
 * Present whenever the file is readable and valid, including drafts; absent for missing/invalid files.
 * `approved_by` is masked (first character + "***") unless `showApprover` is true.
 */
export function maskApprover(value) {
  if (value === null || value === undefined) return null;
  return `${String(value).slice(0, 1)}***`;
}

export function describeActivePolicy(env = process.env, { showApprover = false, now = Date.now() } = {}) {
  const loaded = loadExecutionPolicy(env);
  const summary = { path: loaded.path, via: loaded.via, status: loaded.status, errors: loaded.errors, advisory: ["cost_limits"] };
  const file = loaded.policy ?? (loaded.status === "POLICY_NOT_APPROVED" ? readPolicyFile(loaded.path).policy : null);
  if (!file) return summary;
  const approval = {
    policy_status: file.status,
    approved_by: showApprover ? (file.approved_by ?? null) : maskApprover(file.approved_by),
    approved_at: file.approved_at ?? null,
  };
  if (!loaded.policy) return { ...summary, ...approval };
  const policy = loaded.policy;
  const archive = policy.previous_version === null ? null : previousCopyPath(loaded.path, policy.previous_version);
  return {
    ...summary,
    ...approval,
    policy_version: policy.policy_version,
    previous_version: policy.previous_version,
    previous_copy_available: archive !== null && fs.existsSync(archive),
    ...describeApproval(env, loaded.path),
    evaluation_ref: policy.evaluation_ref ?? null,
    enabled_models: policy.models.filter(m => m.enabled === true).map(m => ({
      provider: m.provider,
      family: m.family,
      version: m.version,
      id: m.id,
      efforts: Object.keys(m.efforts ?? {}).filter(k => m.efforts[k] === true),
      modes: Object.keys(m.modes ?? {}).filter(k => m.modes[k] === true),
    })),
    roles: Object.keys(policy.roles),
    // reason and approval_ref stay in the private file; status output can end up in logs.
    temporary_overrides: list(policy.temporary_overrides).map(o => ({
      id: o.id, state: overrideState(o, toMs(now)), role: o.role, runtime: o.runtime, risk: o.risk,
      provider: o.provider, model: o.model, effort: o.effort, mode: o.mode, starts_at: o.starts_at, ends_at: o.ends_at,
    })),
  };
}

// ---------- change management ----------

const tupleKey = t => `${t.provider}/${t.model}@${t.effort}/${t.mode}`;

function flattenPolicy(policy) {
  const out = new Map();
  out.set("status", policy.status);
  out.set("policy_version", policy.policy_version);
  for (const m of policy.models) {
    const base = `models[${m.provider}/${m.id}]`;
    out.set(`${base}.family`, m.family);
    out.set(`${base}.version`, m.version);
    out.set(`${base}.enabled`, m.enabled === true);
    for (const level of EFFORT_LEVELS) out.set(`${base}.efforts.${level}`, m.efforts?.[level] === true);
    for (const mode of MODES) out.set(`${base}.modes.${mode}`, m.modes?.[mode] === true);
  }
  for (const [role, entry] of Object.entries(policy.roles)) {
    for (const tuple of entry.allowed) out.set(`roles.${role}.allowed[${tupleKey(tuple)}]`, "ALLOWED");
    for (const rule of list(entry.default)) out.set(`roles.${role}.default[${rule.runtime}|${rule.risk}]`, tupleKey(rule));
  }
  for (const pair of list(policy.substitutions)) out.set(`substitutions[${tupleKey(pair.from)} -> ${tupleKey(pair.to)}]`, "PAIR");
  // RPL-395: 검수 등급 허용 목록. 항목이 빠지면 REMOVED, 새로 생기면 ADDED 로 보인다(약화를 diff 에서 숨기지 않는다).
  for (const [grade, entries] of Object.entries(isRecord(policy.review_grades) ? policy.review_grades : {})) {
    for (const t of list(entries)) out.set(`review_grades.${grade}[${t.provider}/${t.model}@${t.effort}]`, "ALLOWED");
  }
  for (const o of list(policy.temporary_overrides)) {
    out.set(`temporary_overrides[${o.id}]`, `${o.role}|${o.runtime}|${o.risk} -> ${tupleKey(o)} from ${o.starts_at} until ${o.ends_at} (${o.reason}; ${o.approval_ref})`);
  }
  for (const [task, limit] of Object.entries(policy.cost_limits ?? {})) out.set(`cost_limits[${task}]`, JSON.stringify(limit));
  return out;
}

function changeKind(from, to) {
  if (typeof to === "boolean" || typeof from === "boolean") {
    if (to === true && from !== true) return "ON";
    if (from === true && to !== true) return "OFF";
  }
  if (from === undefined) return "ADDED";
  if (to === undefined) return "REMOVED";
  return "CHANGED";
}

/** Compare a validated candidate with the active policy (null = no active). Advisory report only. */
export function diffPolicies(active, candidate) {
  const before = active ? flattenPolicy(active) : new Map();
  const after = flattenPolicy(candidate);
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes = [];
  for (const key of keys) {
    const from = before.get(key);
    const to = after.get(key);
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    changes.push({ path: key, change: changeKind(from, to), from: from ?? null, to: to ?? null });
  }
  const count = kind => changes.filter(c => c.change === kind).length;
  return {
    status: "DIFFED",
    active_version: active ? active.policy_version : null,
    candidate_version: candidate.policy_version,
    changes,
    summary: {
      on: count("ON"), off: count("OFF"), added: count("ADDED"), removed: count("REMOVED"), changed: count("CHANGED"),
      role_default_changes: changes.filter(c => c.path.includes(".default[")).length,
    },
  };
}

function writeFileAtomic(target, text) {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* tmp may not exist */ }
    throw error;
  }
}

/**
 * apply: only an ACTIVE candidate with approval fields. Its previous_version must equal the
 * current active policy_version (or be null when none exists). The current active is copied
 * to model-policy.<version>.json first, then the candidate replaces the active file atomically (0600).
 * Target = execution location. Manual only (Owner gate); never called by the resolver.
 *
 * Human confirmation (mistake-guard, NOT a security boundary): options.isTTY must be true and
 * options.confirm(summary) must return true, else DENY. The CLI passes isTTY = stdin is a TTY and
 * a prompt that asks the operator to type the new policy_version. Whoever can write the candidate
 * and the active file can also call this with a scripted confirm; approved_by is only a declaration.
 * The gate runs before any file is read or written.
 */
export function applyPolicy(env = process.env, candidatePath, options = {}) {
  if (options.isTTY !== true || typeof options.confirm !== "function") {
    return decision("DENY", "APPLY_REQUIRES_TTY", ["apply needs an interactive terminal confirmation (stdin is not a TTY)"]);
  }
  const candidate = readPolicyFile(path.resolve(candidatePath));
  if (candidate.status !== "VALID") return decision("DENY", "POLICY_INVALID", ["candidate invalid or missing", ...candidate.errors]);
  if (candidate.policy.status !== "ACTIVE") return decision("DENY", "POLICY_NOT_APPROVED", [`candidate status ${candidate.policy.status} is not ACTIVE`]);
  const candidateText = fs.readFileSync(path.resolve(candidatePath), "utf8");
  return replaceActivePolicy(env, {
    candidateText,
    candidate: candidate.policy,
    confirm: options.confirm,
    successCode: "APPLIED",
    declineCode: "APPLY_NOT_CONFIRMED",
  });
}

/**
 * Shared write path for apply and install-approved (RPL-414). Runs after the caller has validated
 * the candidate (VALID, ACTIVE) and passed its own gate. Checks the previous_version chain against
 * the active file, asks confirm(summary) (decline -> declineCode, nothing written), archives the
 * active copy, then replaces the active file atomically (0600). Target = execution location.
 * allowMissingPrevious (install-approved only, RPL-142): with NO active file, a non-null previous_version is
 * accepted, because a fresh container never had the earlier version. Rollback then has no archived copy.
 */
function replaceActivePolicy(env, { candidateText, candidate, confirm, successCode, declineCode, companion = null, allowMissingPrevious = false }) {
  const target = resolveExecutionPolicyPath(env).path;
  const activePath = fs.existsSync(target) ? fs.realpathSync(target) : target;
  let active = null;
  let activeText = null;
  if (fs.existsSync(activePath)) {
    activeText = fs.readFileSync(activePath, "utf8");
    active = readPolicyFile(activePath);
    if (active.status !== "VALID") return decision("DENY", "POLICY_INVALID", ["active policy invalid; repair manually before apply", ...active.errors]);
    if (candidate.policy_version === active.policy.policy_version) return decision("DENY", "POLICY_INVALID", ["candidate policy_version equals active"]);
    if (candidate.previous_version !== active.policy.policy_version) {
      return decision("DENY", "POLICY_INVALID", ["candidate previous_version must equal the active policy_version"]);
    }
  } else if (candidate.previous_version !== null && !allowMissingPrevious) {
    return decision("DENY", "POLICY_INVALID", ["no active policy: candidate previous_version must be null"]);
  }
  let archivePath = null;
  if (active) {
    archivePath = previousCopyPath(activePath, active.policy.policy_version);
    if (fs.existsSync(archivePath) && fs.readFileSync(archivePath, "utf8") !== activeText) {
      return decision("DENY", "POLICY_INVALID", ["archive for the active version exists with different content; resolve manually"]);
    }
  }
  const summary = {
    from_version: active ? active.policy.policy_version : null,
    to_version: candidate.policy_version,
    path: activePath,
    approved_by: candidate.approved_by,
  };
  if (confirm(summary) !== true) {
    return decision("DENY", declineCode, ["operator did not confirm; nothing was written"], summary);
  }
  if (active && !fs.existsSync(archivePath)) writeFileAtomic(archivePath, activeText);
  fs.mkdirSync(path.dirname(activePath), { recursive: true, mode: 0o700 });
  // RPL-395: the companion (installed capabilities) is written before the policy and restored if the policy write fails,
  // so a failure never leaves a new capabilities file next to the old policy.
  const backup = companion ? readBytesOrNull(companion.path) : null;
  if (companion) applyCompanion(companion.path, companion.bytes);
  try {
    writeFileAtomic(activePath, candidateText);
  } catch (error) {
    if (companion) applyCompanion(companion.path, backup);
    throw error;
  }
  return decision("ALLOW", successCode, [], {
    from_version: active ? active.policy.policy_version : null,
    to_version: candidate.policy_version,
    archived: archivePath,
    path: activePath,
  });
}

// ---------- non-interactive approved install (RPL-414) ----------

/** Strip userinfo (user:password@), query and fragment so no credential reaches a record or output. */
export function stripUrlCredentials(url) {
  if (isAmbiguousRemote(url)) return HIDDEN_REMOTE;
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    // scp-like form (user@host:path), a local path, or a URL that does not parse (e.g. a bad port):
    // drop anything before "@" and any query/fragment.
    return sanitizeUrl(url).replace(/^[^@/]*@/, "");
  }
}

const INSTALL_GIT_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_REDIRECT_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"];

// Runs git in dir with no inherited repository redirection. Never throws; returns {ok, buf}.
function gitIn(dir, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of GIT_REDIRECT_VARS) delete env[name];
  try {
    const buf = execFileSync("git", ["-C", dir, ...args], {
      env, stdio: ["ignore", "pipe", "ignore"], maxBuffer: INSTALL_GIT_MAX_BUFFER,
    });
    return { ok: true, buf };
  } catch {
    return { ok: false, buf: Buffer.alloc(0) };
  }
}
const gitText = (dir, args) => {
  const r = gitIn(dir, args);
  return { ok: r.ok, text: r.buf.toString("utf8").trim() };
};

// ---------- trusted policy source (RPL-414 F1/F3) ----------
// The install may only read from a source the Owner registered. A source is {remote_url, branch}:
// remote_url is the normalized "host/owner/repo" (lowercase, no credentials, no .git) and branch names the
// single remote branch that carries the approved file. Registration: a TTY-confirmed `trust-source` command
// writes policy-source.json next to the active file, or the environment sets OH_MY_AI_POLICY_TRUSTED_SOURCE.

export const TRUSTED_SOURCE_ENV = "OH_MY_AI_POLICY_TRUSTED_SOURCE";
export const TRUSTED_SOURCE_FILE = "policy-source.json";
// A file registered before RPL-608 may hold pieces of a password that look like a normal slug, so its value is never printed.
const REREGISTER_HINT = `the value in ${TRUSTED_SOURCE_FILE} is not shown; if it is wrong, register again with trust-source`;
const jsonText = value => JSON.stringify(value, null, 2) + "\n";
const SLUG_RE = /^[a-z0-9.-]+(?:\/[a-z0-9._-]+){2,}$/;
const BRANCH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

function validBranch(branch) {
  return typeof branch === "string" && branch.length <= 200 && BRANCH_RE.test(branch) && !branch.includes("..")
    && !branch.endsWith(".lock") && branch.split("/").every(seg => !seg.startsWith("-") && !seg.startsWith("."));
}

/**
 * "host/owner/repo" from a git remote URL. Credentials, query, fragment,
 * scheme, port, a trailing "/" and ".git" are dropped. Null for anything that is not a hosted URL
 * (local paths, file://, too few path segments) and for ambiguous credentials, where a slug could hold
 * secret pieces or name the wrong repository. Lowercased: hosted owner/repo names are case-insensitive.
 */
export function normalizeRemoteSlug(url) {
  if (!present(url) || isAmbiguousRemote(url)) return null;
  const raw = url.trim();
  let host;
  let repoPath;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    // Parse the original, not the stripped text: stripping "https://a@/github.com/o/r" (empty host) would leave
    // a URL that parses as github.com, a host the original never named.
    let parsed;
    try { parsed = new URL(raw); } catch { return null; }
    if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
    host = parsed.hostname;
    repoPath = parsed.pathname;
  } else {
    const m = /^([^:/]+):(.+)$/.exec(stripUrlCredentials(raw)); // scp-like form: host:owner/repo
    if (!m) return null;
    host = m[1];
    repoPath = m[2];
  }
  const segments = repoPath.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (segments.some(s => s === "" || s === "." || s === "..")) return null;
  const slug = `${host}/${segments.join("/")}`.toLowerCase();
  return SLUG_RE.test(slug) ? slug : null;
}

function parseTrustedSourceValue(value) {
  const text = value.trim();
  const at = text.indexOf("@");
  if (at < 0) return null;
  const remoteUrl = text.slice(0, at).toLowerCase();
  const branch = text.slice(at + 1);
  if (!SLUG_RE.test(remoteUrl) || !validBranch(branch)) return null;
  return { remote_url: remoteUrl, branch };
}

/** The file lives in the same directory as the default active policy (never the override path). */
export function trustedSourceFilePath(env = process.env) {
  return path.join(path.dirname(resolveDefaultLocation(env).path), TRUSTED_SOURCE_FILE);
}

function readTrustedSourceFile(file) {
  if (!fs.existsSync(file)) return { state: "absent" };
  let obj = null;
  try { obj = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { state: "invalid" }; }
  if (!isRecord(obj) || obj.schema_version !== 1 || typeof obj.remote_url !== "string"
    || !SLUG_RE.test(obj.remote_url) || !validBranch(obj.branch)) {
    return { state: "invalid" };
  }
  return { state: "ok", source: { remote_url: obj.remote_url, branch: obj.branch }, approved_sha: obj.approved_sha };
}

/**
 * Which trusted source applies. Env and file both present and different -> SOURCE_CONFLICT (never
 * "the first one wins"). Only one present -> that one. None -> SOURCE_NOT_REGISTERED.
 * Returns { source, kind } or { error: decision }.
 */
export function resolveTrustedSource(env = process.env) {
  const deny = (code, reason) => ({ error: decision("DENY", code, [reason]) });
  const envRaw = env[TRUSTED_SOURCE_ENV];
  const fromEnv = present(envRaw) ? parseTrustedSourceValue(envRaw) : null;
  if (present(envRaw) && fromEnv === null) return deny("SOURCE_INVALID", `${TRUSTED_SOURCE_ENV} must be host/owner/repo@branch`);
  const file = readTrustedSourceFile(trustedSourceFilePath(env));
  if (file.state === "invalid") return deny("SOURCE_INVALID", `${TRUSTED_SOURCE_FILE} is unreadable or invalid`);
  const fromFile = file.state === "ok" ? file.source : null;
  if (fromEnv && fromFile) {
    if (fromEnv.remote_url !== fromFile.remote_url || fromEnv.branch !== fromFile.branch) {
      return deny("SOURCE_CONFLICT", `env source ${fromEnv.remote_url}@${fromEnv.branch} differs from the file source; ${REREGISTER_HINT}`);
    }
    return { source: fromEnv, kind: "env" };
  }
  if (fromEnv) return { source: fromEnv, kind: "env" };
  if (fromFile) return { source: fromFile, kind: "file" };
  return deny("SOURCE_NOT_REGISTERED", "no trusted policy source; register one with trust-source or set the environment source");
}

function isGitRepoRoot(repoDir) {
  const top = gitText(repoDir, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return false;
  try { return fs.realpathSync(top.text) === fs.realpathSync(repoDir); } catch { return false; }
}

/**
 * Trusted source for one policy repo: the source must resolve, the repo must be a git root, and its
 * `origin` URL must normalize to the trusted remote_url. Runs before any fetch, so the setup script
 * never fetches from a remote that is not the registered one. Result: ALLOW SOURCE_OK with
 * {remote_url, branch, kind}, or a DENY decision.
 */
export function checkTrustedSource(env = process.env, { policyRepo } = {}) {
  const deny = (code, reason) => decision("DENY", code, [reason]);
  if (!present(policyRepo)) return deny("INSTALL_SOURCE_INVALID", "policy repo is required");
  const resolved = resolveTrustedSource(env);
  if (resolved.error) return resolved.error;
  const repoDir = path.resolve(policyRepo);
  if (!isGitRepoRoot(repoDir)) return deny("INSTALL_SOURCE_INVALID", "policy repo must be the root of a git repository");
  const origin = gitText(repoDir, ["config", "--get", "remote.origin.url"]);
  const originSlug = origin.ok ? normalizeRemoteSlug(origin.text) : null;
  if (originSlug !== resolved.source.remote_url) {
    const expected = resolved.kind === "env" ? resolved.source.remote_url : `(${REREGISTER_HINT})`;
    return deny("INSTALL_SOURCE_INVALID", `origin ${originSlug ?? "(not a usable hosted URL)"} does not match the trusted source ${expected}`);
  }
  return decision("ALLOW", "SOURCE_OK", [], {
    remote_url: resolved.source.remote_url, branch: resolved.source.branch, kind: resolved.kind,
  });
}

// ---------- approved commit SHA (RPL-475) ----------
// Only the exact commit the Owner approved is installed. The SHA comes from Owner configuration: the environment, or
// approved_sha in policy-source.json. It is never derived from the repo, a branch, a tag or the policy file, and nothing
// in this repository writes it. Limit: whoever controls the environment or the config directory controls the value.
export const APPROVED_SHA_ENV = "OH_MY_AI_POLICY_APPROVED_SHA";
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** { sha, via: "env" | "file" | "both" } or { error: DENY decision }. Never throws. */
export function resolveApprovedSha(env = process.env) {
  const deny = (code, reason) => ({ error: decision("DENY", code, [reason]) });
  const file = readTrustedSourceFile(trustedSourceFilePath(env));
  if (file.state === "invalid") return deny("SOURCE_INVALID", `${TRUSTED_SOURCE_FILE} is unreadable or invalid`);
  const found = [];
  if (present(env[APPROVED_SHA_ENV])) found.push({ via: "env", name: APPROVED_SHA_ENV, value: env[APPROVED_SHA_ENV] });
  if (file.approved_sha !== undefined) found.push({ via: "file", name: `${TRUSTED_SOURCE_FILE} approved_sha`, value: file.approved_sha });
  if (found.length === 0) {
    return deny("INSTALL_SHA_MISSING", `no approved commit SHA: the Owner sets ${APPROVED_SHA_ENV} or approved_sha in ${TRUSTED_SOURCE_FILE}`);
  }
  for (const entry of found) {
    entry.sha = typeof entry.value === "string" ? entry.value.trim().toLowerCase() : "";
    if (!FULL_SHA_RE.test(entry.sha)) return deny("INSTALL_SHA_MISSING", `${entry.name} must be a full 40- or 64-character hex commit SHA`);
  }
  if (found.length === 2 && found[0].sha !== found[1].sha) {
    return deny("INSTALL_SHA_MISMATCH", `${found[0].name} and ${found[1].name} name different commits`);
  }
  return { sha: found[0].sha, via: found.length === 2 ? "both" : found[0].via };
}

/**
 * The fetched trusted tip must be exactly the approved commit (no ancestor allowance). ALLOW SHA_APPROVED carries
 * {approved_sha, approved_sha_via, ref} plus the trusted source fields; anything else is a DENY decision. Read-only.
 */
export function checkApprovedCommit(env = process.env, { policyRepo } = {}) {
  const trusted = checkTrustedSource(env, { policyRepo });
  if (trusted.status !== "ALLOW") return trusted;
  const approved = resolveApprovedSha(env);
  if (approved.error) return approved.error;
  // The full ref name avoids any ambiguity with a local branch called origin/<branch>.
  const ref = `refs/remotes/origin/${trusted.branch}`;
  const tip = gitText(path.resolve(policyRepo), ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!tip.ok || !FULL_SHA_RE.test(tip.text)) {
    return decision("DENY", "INSTALL_SOURCE_INVALID", [`trusted branch ${trusted.branch} is not fetched as ${ref}`]);
  }
  if (tip.text !== approved.sha) {
    return decision("DENY", "INSTALL_SHA_MISMATCH", [`trusted branch ${trusted.branch} is at ${tip.text}, not at the approved commit ${approved.sha}; nothing written`]);
  }
  return decision("ALLOW", "SHA_APPROVED", [], {
    remote_url: trusted.remote_url, branch: trusted.branch, kind: trusted.kind, ref, approved_sha: approved.sha, approved_sha_via: approved.via,
  });
}

// Which approved commit and file the installed policy came from, for display only (never read by a decision). The hash
// ties the record to the policy bytes, so a later apply, rollback or manual edit makes it UNKNOWN instead of wrong.
export const INSTALL_RECORD_FILE = "policy-install.json";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function recordInstall(activePath, bytes, { commit, file }) {
  const target = path.join(path.dirname(activePath), INSTALL_RECORD_FILE);
  const text = jsonText({ schema_version: 1, commit, file, policy_sha256: sha256(bytes) });
  try {
    if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== text) writeFileAtomic(target, text);
  } catch { /* the install itself succeeded; status then shows UNKNOWN or the earlier commit of the same bytes */ }
}

function readInstallRecord(policyPath) {
  try {
    const activePath = fs.realpathSync(policyPath);
    const record = JSON.parse(fs.readFileSync(path.join(path.dirname(activePath), INSTALL_RECORD_FILE), "utf8"));
    if (FULL_SHA_RE.test(record.commit) && record.policy_sha256 === sha256(fs.readFileSync(activePath))) {
      return { commit: record.commit, file: present(record.file) ? record.file : "UNKNOWN" };
    }
  } catch { /* absent or unreadable record */ }
  return { commit: "UNKNOWN", file: "UNKNOWN" };
}

/**
 * Installed policy against the Owner-approved commit, for `status` and `default` output. approval_drift is null unless
 * both commits are known. Display only: it never changes a selection and nothing is repaired here.
 */
export function describeApproval(env, policyPath) {
  const installed = readInstallRecord(policyPath);
  const approved = resolveApprovedSha(env).sha ?? "UNKNOWN";
  const drift = installed.commit === "UNKNOWN" || approved === "UNKNOWN" ? null : installed.commit !== approved;
  return {
    installed_commit: installed.commit,
    installed_file: installed.file,
    approved_sha: approved,
    approval_drift: drift,
    ...(drift === true ? { approval_warning: "the installed policy is not from the approved commit; the approved one was not installed (see the install log)" } : {}),
  };
}

// ---------- runtime capabilities source (RPL-395) ----------
// Installed next to the active policy; installed only by install-approved from the trusted source, on the same commit.
// It is an Owner declaration of what the runtime supports, not runtime proof (docs/contracts/model-policy.md).
export const CAPABILITIES_FILE = "runtime-capabilities.json";
export const CAPABILITIES_DEFAULT_REL = "policy/runtime-capabilities.json";
const CAPABILITY_PROVIDER_KEYS = ["models", "efforts", "modes", "by_model"];
const CAPABILITY_SCOPED_KEYS = ["efforts", "modes"];

const effortsOk = value => Array.isArray(value) && value.every(e => EFFORT_LEVELS.includes(e));
const modesOk = value => Array.isArray(value) && value.every(m => MODES.includes(m));

/**
 * Schema check for the provider-keyed runtime input. Returns { valid, errors }. Never throws.
 * requireByModel (RPL-436): the installed and committed file must declare by_model with an entry for every listed
 * model (fail-closed). The explicit --runtime-capabilities input keeps the provider-level rule (requireByModel false).
 */
export function validateRuntimeCapabilities(caps, { requireByModel = false } = {}) {
  const errors = [];
  if (!isRecord(caps)) return { valid: false, errors: ["runtime capabilities must be a JSON object keyed by provider"] };
  for (const [provider, entry] of Object.entries(caps)) {
    const where = `runtime capabilities ${provider}`;
    if (!present(provider)) { errors.push("provider key must be a non-empty string"); continue; }
    if (!isRecord(entry)) { errors.push(`${where} must be an object`); continue; }
    for (const key of Object.keys(entry)) if (!CAPABILITY_PROVIDER_KEYS.includes(key)) errors.push(`${where}.${key} is not allowed`);
    const models = entry.models;
    if (!Array.isArray(models) || !models.every(m => present(m))) errors.push(`${where}.models must be an array of model ids`);
    if (!effortsOk(entry.efforts)) errors.push(`${where}.efforts must be a subset of ${EFFORT_LEVELS.join("/")}`);
    if (!modesOk(entry.modes)) errors.push(`${where}.modes must be a subset of ${MODES.join("/")}`);
    if (entry.by_model === undefined) {
      if (requireByModel && Array.isArray(models) && models.length > 0) errors.push(`${where}.by_model is required`);
      continue;
    }
    if (!isRecord(entry.by_model)) { errors.push(`${where}.by_model must be an object`); continue; }
    if (requireByModel && Array.isArray(models)) {
      for (const id of models) if (!hasOwn(entry.by_model, id)) errors.push(`${where}.by_model has no entry for ${id}`);
    }
    for (const [id, scoped] of Object.entries(entry.by_model)) {
      const at = `${where}.by_model.${id}`;
      if (!Array.isArray(models) || !models.includes(id)) errors.push(`${at} is not listed in ${where}.models`);
      if (!isRecord(scoped)) { errors.push(`${at} must be an object`); continue; }
      for (const key of Object.keys(scoped)) if (!CAPABILITY_SCOPED_KEYS.includes(key)) errors.push(`${at}.${key} is not allowed`);
      if (!effortsOk(scoped.efforts)) errors.push(`${at}.efforts must be a subset of ${EFFORT_LEVELS.join("/")}`);
      if (!modesOk(scoped.modes)) errors.push(`${at}.modes must be a subset of ${MODES.join("/")}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/** Installed capabilities path: the same directory as the active policy (execution location). */
export function installedCapabilitiesPath(env = process.env) {
  return path.join(path.dirname(resolveExecutionPolicyPath(env).path), CAPABILITIES_FILE);
}

/**
 * Installed capabilities for check and status. state: "absent" (value undefined; the resolver then fails closed
 * with RUNTIME_UNSUPPORTED), "valid" (value is the runtime input), or "invalid" (refused, with errors). Never throws.
 */
export function readInstalledCapabilities(env = process.env) {
  const file = installedCapabilitiesPath(env);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { state: "absent", path: file, value: undefined, errors: [] };
    return { state: "invalid", path: file, value: undefined, errors: ["unreadable: " + (error && error.code)] };
  }
  let value;
  try { value = JSON.parse(text); } catch { return { state: "invalid", path: file, value: undefined, errors: ["not JSON"] }; }
  const checked = validateRuntimeCapabilities(value, { requireByModel: true });
  if (!checked.valid) return { state: "invalid", path: file, value: undefined, errors: checked.errors };
  return { state: "valid", path: file, value, errors: [] };
}

function readBytesOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

// bytes === null removes the file (absent in the approved commit means no installed copy either).
function applyCompanion(file, bytes) {
  if (bytes === null) {
    try { fs.unlinkSync(file); } catch (error) { if (error && error.code !== "ENOENT") throw error; }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, bytes);
}

function cleanRelativePath(file) {
  return !(path.isAbsolute(file) || file.includes("\\") || file.split("/").some(s => s === "" || s === "." || s === ".."));
}

function isMissing(file) {
  try {
    fs.lstatSync(file);
    return false;
  } catch (error) {
    return Boolean(error && error.code === "ENOENT");
  }
}

// One approved file read from the resolved commit (never from a moving ref): { bytes } | { absent: true } | { deny }.
// Same rules for the policy and the capabilities file. allowAbsent is used only for the capabilities file: the file
// must then be missing from the commit AND from the working copy. A working-copy-only file is still INSTALL_NOT_COMMITTED.
function readApprovedFile(repoDir, commit, refName, file, { allowAbsent = false } = {}) {
  const deny = (code, reason) => ({ deny: decision("DENY", code, [reason]) });
  if (!cleanRelativePath(file)) return deny("INSTALL_SOURCE_INVALID", `${file} must be a clean relative path inside the policy repo`);
  const entries = gitIn(repoDir, ["ls-tree", "-z", commit, "--", file]).buf.toString("utf8").split("\0").filter(Boolean);
  const entry = entries
    .map(line => { const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]*)$/.exec(line); return m ? { mode: m[1], sha: m[3], path: m[4] } : null; })
    .find(e => e !== null && e.path === file);
  const abs = path.join(repoDir, file);
  if (!entry) {
    if (allowAbsent && isMissing(abs)) return { absent: true };
    return deny("INSTALL_NOT_COMMITTED", `${file} is not committed on ${refName}`);
  }
  if (entry.mode !== "100644" && entry.mode !== "100755") return deny("INSTALL_SOURCE_INVALID", `${file} is not a regular file on the approved ref`);
  const blob = gitIn(repoDir, ["cat-file", "blob", entry.sha]);
  if (!blob.ok) return deny("INSTALL_SOURCE_INVALID", `${file} blob could not be read`);
  let stat = null;
  try { stat = fs.lstatSync(abs); } catch { stat = null; }
  if (stat === null || !stat.isFile()) return deny("INSTALL_WORKTREE_MISMATCH", `${file} working copy is missing, a symlink, or not a regular file`);
  if (!gitIn(repoDir, ["ls-files", "--error-unmatch", "--", file]).ok) {
    return deny("INSTALL_WORKTREE_MISMATCH", `${file} working copy is not tracked by git (untracked or ignored)`);
  }
  const status = gitIn(repoDir, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all", "--", file]);
  if (!status.ok || status.buf.toString("utf8").trim() !== "") {
    return deny("INSTALL_WORKTREE_MISMATCH", `${file} working copy has local changes`);
  }
  if (!fs.readFileSync(abs).equals(blob.buf)) return deny("INSTALL_WORKTREE_MISMATCH", `${file} working copy bytes differ from the approved blob`);
  return { bytes: blob.buf };
}

/**
 * Install the approved policy file (and the runtime capabilities file, RPL-395) from the trusted branch, without a TTY.
 * The ref is fixed to refs/remotes/origin/<trusted branch>: no caller can choose another ref or remote. Both files are
 * read from the same resolved commit and validated before anything is written; any refusal writes nothing.
 * RPL-475: that commit must be exactly the SHA the Owner approved (checkApprovedCommit).
 *
 * Approval means: the file is committed on that remote-tracking ref, which the Owner-approved merge reached. Local
 * branches, uncommitted files, local edits, and untracked or ignored copies are refused. The installed bytes are the
 * blob bytes of that commit. A capabilities file absent from both the commit and the working copy is not an error:
 * the policy is installed alone, the result says capabilities: "absent", and any previously installed copy is removed.
 *
 * Trust limit (same as receipts and apply): whoever can write the local policy repo, its remote-tracking refs, the
 * environment or the trusted-source file can forge the approval. This is not a security boundary against a local
 * attacker with write access.
 */
export function installApprovedPolicy(env = process.env, { policyRepo, file, capabilitiesFile } = {}) {
  const deny = (code, reason, extra = {}) => decision("DENY", code, [reason], extra);
  // RPL-436: an explicit capabilitiesFile that is not committed is a refusal. Only the default path may be absent.
  const capsExplicit = capabilitiesFile !== undefined;
  const capsRel = capsExplicit ? capabilitiesFile : CAPABILITIES_DEFAULT_REL;
  if (!present(policyRepo) || !present(file) || !present(capsRel)) {
    return deny("INSTALL_SOURCE_INVALID", "policy repo and file are required");
  }
  const trusted = checkTrustedSource(env, { policyRepo });
  if (trusted.status !== "ALLOW") return trusted;
  const repoDir = path.resolve(policyRepo);
  if (!cleanRelativePath(file) || !cleanRelativePath(capsRel) || file === capsRel) {
    return deny("INSTALL_SOURCE_INVALID", "file and capabilities-file must be different clean relative paths inside the policy repo");
  }
  const approved = checkApprovedCommit(env, { policyRepo });
  if (approved.status !== "ALLOW") return approved;
  const refName = approved.ref;
  const commit = approved.approved_sha;

  const policyRead = readApprovedFile(repoDir, commit, refName, file);
  if (policyRead.deny) return policyRead.deny;
  const approvedBytes = policyRead.bytes;

  // Same validator and approval rule as apply. Drafts and unapproved files never install.
  const candidateText = approvedBytes.toString("utf8");
  let policy = null;
  try { policy = JSON.parse(candidateText); } catch { return deny("POLICY_INVALID", "approved file is not valid JSON"); }
  const checked = validateModelPolicy(policy);
  if (!checked.valid) return decision("DENY", "POLICY_INVALID", checked.errors);
  if (policy.status !== "ACTIVE") return deny("POLICY_NOT_APPROVED", `status ${policy.status} is not ACTIVE`);
  if (!present(policy.approved_by) || !present(policy.approved_at) || Number.isNaN(Date.parse(policy.approved_at))) {
    return deny("POLICY_NOT_APPROVED", "approved_by and a parseable approved_at are required");
  }

  // RPL-395: the capabilities file, same commit, same rules. Default path absent everywhere is a valid outcome
  // (policy alone). An explicit path is never absent: readApprovedFile denies it with INSTALL_NOT_COMMITTED (RPL-436).
  const capsRead = readApprovedFile(repoDir, commit, refName, capsRel, { allowAbsent: !capsExplicit });
  if (capsRead.deny) return capsRead.deny;
  const capsBytes = capsRead.absent ? null : capsRead.bytes;
  if (capsBytes !== null) {
    let caps = null;
    try { caps = JSON.parse(capsBytes.toString("utf8")); } catch { return deny("RUNTIME_CAPABILITIES_INVALID", "approved capabilities file is not valid JSON"); }
    // RPL-436: the committed file must meet the same strict rule as the installed file (by_model for every model).
    const capsChecked = validateRuntimeCapabilities(caps, { requireByModel: true });
    if (!capsChecked.valid) return decision("DENY", "RUNTIME_CAPABILITIES_INVALID", capsChecked.errors);
  }

  const source = {
    remote: "origin",
    remote_url: trusted.remote_url,
    ref: refName,
    commit,
    file,
    kind: trusted.kind,
  };

  const target = resolveExecutionPolicyPath(env).path;
  const activePath = fs.existsSync(target) ? fs.realpathSync(target) : target;
  const capsPath = path.join(path.dirname(target), CAPABILITIES_FILE);
  let capsCurrent = null;
  try {
    capsCurrent = readBytesOrNull(capsPath);
  } catch {
    return deny("INSTALL_SOURCE_INVALID", "installed capabilities file is unreadable; repair it manually");
  }
  const capsSame = capsBytes === null ? capsCurrent === null : (capsCurrent !== null && capsCurrent.equals(capsBytes));
  const capsState = capsBytes === null ? "absent" : (capsSame ? "already_installed" : "installed");
  const withCaps = fields => {
    recordInstall(activePath, approvedBytes, { commit, file });
    return decision("ALLOW", fields.code, [], {
      ...fields.body, source, approved_by: policy.approved_by, capabilities: capsState,
      approved_sha: commit, approved_sha_via: approved.approved_sha_via,
      ...(capsBytes === null && capsCurrent !== null ? { capabilities_removed: true } : {}),
    });
  };

  // Idempotent no-op: the identical policy and capabilities are already installed (every cloud session start).
  const policyInstalled = fs.existsSync(activePath) && fs.readFileSync(activePath).equals(approvedBytes);
  if (policyInstalled && capsSame) {
    return withCaps({ code: "ALREADY_INSTALLED", body: { to_version: policy.policy_version, path: activePath } });
  }
  // The policy is already the approved one but the capabilities changed: replace only the capabilities file.
  // No policy archive is made because the policy did not change.
  if (policyInstalled) {
    applyCompanion(capsPath, capsBytes);
    return withCaps({ code: "INSTALLED", body: { to_version: policy.policy_version, path: activePath } });
  }

  const outcome = replaceActivePolicy(env, {
    candidateText,
    candidate: policy,
    confirm: () => true,
    successCode: "INSTALLED",
    declineCode: "APPLY_NOT_CONFIRMED",
    companion: { path: capsPath, bytes: capsBytes },
    allowMissingPrevious: true,
  });
  if (outcome.status !== "ALLOW") return { ...outcome, source, approved_by: policy.approved_by };
  return withCaps({ code: outcome.code, body: outcome });
}

/**
 * Register the trusted source (policy-source.json). Same human gate as apply: options.isTTY must be true
 * and options.confirm(summary) must return true (the CLI makes the operator type "<remote_url>@<branch>").
 * Refused before any write when the environment source would conflict with the new value.
 * Mistake-guard, not a security boundary: whoever can write the config directory can register any source.
 */
export function trustSource(env = process.env, { remoteUrl, branch, isTTY, confirm } = {}) {
  if (isTTY !== true || typeof confirm !== "function") {
    return decision("DENY", "TRUST_REQUIRES_TTY", ["trust-source needs an interactive terminal confirmation (stdin is not a TTY)"]);
  }
  const remote = normalizeRemoteSlug(remoteUrl);
  if (remote === null || !validBranch(branch)) {
    return decision("DENY", "SOURCE_INVALID", ["remote URL must be a hosted repository URL and branch must be a valid branch name"]);
  }
  const envRaw = env[TRUSTED_SOURCE_ENV];
  const fromEnv = present(envRaw) ? parseTrustedSourceValue(envRaw) : null;
  if (fromEnv && (fromEnv.remote_url !== remote || fromEnv.branch !== branch)) {
    return decision("DENY", "SOURCE_CONFLICT", [`environment source ${fromEnv.remote_url}@${fromEnv.branch} differs from the requested source`]);
  }
  const file = trustedSourceFilePath(env);
  const summary = { remote_url: remote, branch, path: file };
  if (confirm(summary) !== true) {
    return decision("DENY", "TRUST_NOT_CONFIRMED", ["operator did not confirm; nothing was written"], summary);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, jsonText({ schema_version: 1, remote_url: remote, branch }));
  return decision("ALLOW", "TRUSTED", [], summary);
}

/**
 * Manual rollback: swap the active file with the archived copy named by the active
 * file's previous_version. Refuses (no change) when the copy is missing or invalid.
 * Never called automatically. The replaced active version is archived first.
 *
 * Same human gate as apply (mistake-guard, not a security boundary; see docs/contracts/model-policy.md):
 * options.isTTY must be true and options.confirm(summary) must return true, else DENY. Checked before
 * any file is read; the confirmation runs after validation and before any write.
 */
export function rollbackPolicy(env = process.env, options = {}) {
  if (options.isTTY !== true || typeof options.confirm !== "function") {
    return decision("DENY", "ROLLBACK_REQUIRES_TTY", ["rollback needs an interactive terminal confirmation (stdin is not a TTY)"]);
  }
  const requestedPath = resolveExecutionPolicyPath(env).path;
  if (!fs.existsSync(requestedPath)) return decision("DENY", "POLICY_MISSING", ["active policy missing; nothing to roll back"]);
  const activePath = fs.realpathSync(requestedPath);
  const activeText = fs.readFileSync(activePath, "utf8");
  const active = readPolicyFile(activePath);
  if (active.status !== "VALID") return decision("DENY", "POLICY_INVALID", ["active policy invalid; refusing rollback", ...active.errors]);
  if (active.policy.previous_version === null) return decision("DENY", "POLICY_INVALID", ["previous_version is null; no rollback target"]);

  const copyPath = previousCopyPath(activePath, active.policy.previous_version);
  if (!fs.existsSync(copyPath)) return decision("DENY", "POLICY_MISSING", ["previous_version copy not found; rollback not performed"]);
  const previous = readPolicyFile(copyPath);
  if (previous.status !== "VALID") return decision("DENY", "POLICY_INVALID", ["previous copy invalid", ...previous.errors]);
  if (previous.policy.status !== "ACTIVE") return decision("DENY", "POLICY_NOT_APPROVED", ["previous copy was not ACTIVE; rollback target must be an approved version"]);
  if (previous.policy.policy_version !== active.policy.previous_version) {
    return decision("DENY", "POLICY_INVALID", ["previous copy policy_version does not match previous_version"]);
  }

  const archivePath = previousCopyPath(activePath, active.policy.policy_version);
  if (fs.existsSync(archivePath) && fs.readFileSync(archivePath, "utf8") !== activeText) {
    return decision("DENY", "POLICY_INVALID", ["archive for the active version exists with different content; resolve manually"]);
  }
  const summary = {
    from_version: active.policy.policy_version,
    to_version: previous.policy.policy_version,
    path: activePath,
    approved_by: previous.policy.approved_by,
  };
  if (options.confirm(summary) !== true) {
    return decision("DENY", "ROLLBACK_NOT_CONFIRMED", ["operator did not confirm; nothing was written"], summary);
  }
  writeFileAtomic(archivePath, activeText);
  writeFileAtomic(activePath, fs.readFileSync(copyPath, "utf8"));
  return decision("ALLOW", "ROLLED_BACK", [], {
    from_version: active.policy.policy_version,
    to_version: previous.policy.policy_version,
    archived: archivePath,
  });
}
