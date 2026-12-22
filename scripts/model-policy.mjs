#!/usr/bin/env node
// Standalone model-policy CLI. Intended to be wired into `ohmyai` later (PR #219).
// Usage:
//   model-policy.mjs status
//   model-policy.mjs validate [FILE] [--runtime-capabilities FILE]
//   model-policy.mjs check --role R --model M --effort E --mode X [--provider P] [--runtime-capabilities FILE]
//   model-policy.mjs default --role R --runtime RT (--risk low|medium|high | --grade G) [--at ISO]   (what to request now, RPL-142)
//   model-policy.mjs diff CANDIDATE
//   model-policy.mjs apply CANDIDATE
//   model-policy.mjs rollback
//   model-policy.mjs trust-source --repo-url URL --branch B          (TTY-confirmed; registers the trusted policy source, RPL-414)
//   model-policy.mjs trusted-source --policy-repo DIR [--field NAME] (prints the trusted branch when origin matches, RPL-414)
//   model-policy.mjs approved-commit --policy-repo DIR               (prints the approved SHA when the fetched trusted tip is exactly it, RPL-475)
//   model-policy.mjs install-approved --policy-repo DIR --file REL_PATH [--capabilities-file REL] (non-interactive; source = trusted source at the Owner-approved SHA only, RPL-414/RPL-475; capabilities RPL-395)
// check without --runtime-capabilities reads the installed runtime-capabilities.json (RPL-395); absent -> RUNTIME_UNSUPPORTED.
// Path rules (docs/contracts/model-policy.md):
//   validate / diff / check  -> OH_MY_AI_MODEL_POLICY if set, else the default location (dry, never execution)
//   status / default / apply / rollback -> execution location (default; override only if the active file sets allow_path_override)
// Exit: 0 ok/ALLOW/valid, 1 DENY/invalid/refused, 2 usage error.
import fs from "node:fs";
import path from "node:path";
import {
  applyPolicy, describeActivePolicy, diffPolicies, readPolicyFile, resolveDryPolicy, resolveDryPolicyPath,
  installApprovedPolicy, resolveModelSelection, rollbackPolicy, checkTrustedSource, checkApprovedCommit, trustSource, readInstalledCapabilities,
  describeApproval, loadExecutionPolicy, parseInstant, resolveDefaultSelection, RISK_LEVELS, REVIEW_GRADES, REVIEWER_ROLE,
} from "./lib/model-policy.mjs";

const USAGE = "usage: model-policy.mjs status [--show-approver] | validate [FILE] [--runtime-capabilities F] | check --role R --model M --effort E --mode X [--provider P] [--runtime-capabilities F] | default --role R --runtime RT (--risk low|medium|high | --grade low|standard|high|gate|expert) [--at ISO] | diff CANDIDATE | apply CANDIDATE | rollback | install-approved --policy-repo DIR --file REL_PATH [--capabilities-file REL] | trust-source --repo-url URL --branch B | trusted-source --policy-repo DIR [--field NAME] | approved-commit --policy-repo DIR";

const BOOLEAN_FLAGS = new Set(["show-approver"]);

// A flag this command does not define is a usage error (exit 2), never silently ignored. RPL-414 F1:
// install-approved has no ref or remote choice, so --approved-ref is refused rather than accepted.
function onlyFlags(flags, allowed) {
  return Object.keys(flags).every(name => allowed.includes(name));
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      if (BOOLEAN_FLAGS.has(arg.slice(2))) { flags[arg.slice(2)] = true; continue; }
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return null;
      flags[arg.slice(2)] = value;
      i += 1;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

function loadRuntimeCapabilities(file) {
  if (file === undefined) return { value: undefined };
  try {
    return { value: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {
    return { error: "runtime-capabilities file unreadable or not JSON" };
  }
}

function runValidate(positional, flags, env) {
  const runtime = loadRuntimeCapabilities(flags["runtime-capabilities"]);
  if (runtime.error) { process.stderr.write(runtime.error + "\n"); return 2; }
  const target = positional[0] ? path.resolve(positional[0]) : resolveDryPolicyPath(env);
  const read = readPolicyFile(target, { runtimeCapabilities: runtime.value });
  const out = { path: target, status: read.status, policy_status: read.policy ? read.policy.status : null, errors: read.errors };
  print(out);
  return read.status === "VALID" ? 0 : 1;
}

// Interactive confirmation for trust-source: the operator types the normalized "<remote_url>@<branch>".
function trustConfirm(summary) {
  const expected = `${summary.remote_url}@${summary.branch}`;
  process.stderr.write(`trust policy source ${expected} (file ${summary.path})\nType ${expected} to confirm: `);
  const buf = Buffer.alloc(256);
  let n;
  try { n = fs.readSync(0, buf, 0, buf.length, null); } catch { return false; }
  return buf.toString("utf8", 0, n).trim() === expected;
}

// Interactive confirmation for apply and rollback. The operator must type the target policy_version.
// Reads one line from stdin (a TTY here: the library denies earlier when it is not).
function ttyConfirm(summary, action = "apply") {
  process.stderr.write(`${action} ${summary.from_version ?? "(none)"} -> ${summary.to_version} at ${summary.path}\n`
    + `declared approved_by: ${summary.approved_by}\nType ${summary.to_version} to confirm: `);
  const buf = Buffer.alloc(256);
  let n;
  try { n = fs.readSync(0, buf, 0, buf.length, null); } catch { return false; }
  return buf.toString("utf8", 0, n).trim() === summary.to_version;
}

function runCheck(flags, env) {
  for (const name of ["role", "model", "effort", "mode"]) {
    if (!flags[name]) { process.stderr.write(USAGE + "\n"); return 2; }
  }
  const dry = resolveDryPolicy(env);
  const read = readPolicyFile(dry.path);
  let provider = flags.provider;
  if (!provider && read.policy) {
    const matches = read.policy.models.filter(m => m.id === flags.model);
    provider = matches.length === 1 ? matches[0].provider : undefined;
  }
  const runtime = loadRuntimeCapabilities(flags["runtime-capabilities"]);
  if (runtime.error) { process.stderr.write(runtime.error + "\n"); return 2; }
  let runtimeValue = runtime.value;
  if (flags["runtime-capabilities"] === undefined) {
    // RPL-395: no explicit file -> the installed capabilities. Absent stays undefined (fail-closed RUNTIME_UNSUPPORTED).
    const installed = readInstalledCapabilities(env);
    if (installed.state === "invalid") {
      print({ status: "DENY", code: "RUNTIME_CAPABILITIES_INVALID", reasons: installed.errors, capabilities_path: installed.path });
      return 1;
    }
    runtimeValue = installed.value;
  }
  const verdict = resolveModelSelection({
    policy: read.policy ?? undefined,
    role: flags.role,
    requested: { provider, model: flags.model, effort: flags.effort, mode: flags.mode },
    runtimeCapabilities: runtimeValue,
  });
  if (verdict.status !== "ALLOW" && read.status !== "VALID") verdict.reasons = [...read.errors, ...verdict.reasons];
  // Provenance: a dry check is never execution approval. dry_run marks an override result explicitly.
  const out = { ...verdict, policy_path: dry.path, via: dry.via };
  if (dry.via === "override") out.dry_run = true;
  print(out);
  return verdict.status === "ALLOW" ? 0 : 1;
}

// RPL-142: the selection to pass on before a delegation or review. Reads the execution location (like status), never
// the dry path. --grade is reviewer-only; --at evaluates another instant and marks the output dry_run.
function runDefault(positional, flags, env) {
  const byGrade = flags.grade !== undefined;
  const now = flags.at === undefined ? Date.now() : parseInstant(flags.at);
  const usable = positional.length === 0 && onlyFlags(flags, ["role", "runtime", "risk", "grade", "at"])
    && flags.role && flags.runtime && byGrade !== (flags.risk !== undefined) && !Number.isNaN(now)
    && (byGrade ? flags.role === REVIEWER_ROLE && REVIEW_GRADES.includes(flags.grade) : RISK_LEVELS.includes(flags.risk));
  if (!usable) { process.stderr.write(USAGE + "\n"); return 2; }
  const loaded = loadExecutionPolicy(env);
  const installed = readInstalledCapabilities(env);
  const out = resolveDefaultSelection({
    policy: loaded.policy, runtimeCapabilities: installed.value,
    role: flags.role, runtime: flags.runtime, risk: flags.risk, grade: flags.grade, now,
  });
  if (loaded.status !== "VALID") {
    // policy is null here, so the library says POLICY_MISSING; report the loader's own reason instead.
    out.code = loaded.status;
    if (loaded.errors.length > 0) out.reasons = loaded.errors;
  } else if (installed.state === "invalid" && out.requested !== null) {
    // An invalid file gives no runtime value, so this is already a DENY; name the real cause.
    out.code = "RUNTIME_CAPABILITIES_INVALID";
    out.reasons = installed.errors;
  }
  // Display only: a policy that is not from the approved commit still answers, but says so.
  if (loaded.status === "VALID") Object.assign(out, describeApproval(env, loaded.path));
  if (flags.at !== undefined) out.dry_run = true;
  print(out);
  return out.status === "ALLOW" ? 0 : 1;
}

function runDiff(positional, env) {
  if (!positional[0]) { process.stderr.write(USAGE + "\n"); return 2; }
  const candidatePath = path.resolve(positional[0]);
  const candidate = readPolicyFile(candidatePath);
  if (candidate.status !== "VALID") {
    print({ path: candidatePath, status: candidate.status, errors: candidate.errors });
    return 1;
  }
  const activePath = resolveDryPolicyPath(env);
  const active = readPolicyFile(activePath);
  const activePolicy = active.status === "VALID" ? active.policy : null;
  print({ active_path: activePath, active_status: active.status, ...diffPolicies(activePolicy, candidate.policy) });
  return 0;
}

function main(argv, env = process.env) {
  const [command, ...rest] = argv;
  const parsed = parseArgs(rest);
  if (!command || parsed === null) { process.stderr.write(USAGE + "\n"); return 2; }
  const { positional, flags } = parsed;
  if (command === "status") {
    const summary = describeActivePolicy(env, { showApprover: flags["show-approver"] === true });
    const installed = readInstalledCapabilities(env);
    // The capabilities value is not printed; only its state and path (RPL-395).
    print({ ...summary, runtime_capabilities: { state: installed.state, path: installed.path, errors: installed.errors } });
    return summary.status === "VALID" ? 0 : 1;
  }
  if (command === "validate") return runValidate(positional, flags, env);
  if (command === "check") return runCheck(flags, env);
  if (command === "default") return runDefault(positional, flags, env);
  if (command === "diff") return runDiff(positional, env);
  if (command === "apply") {
    if (!positional[0]) { process.stderr.write(USAGE + "\n"); return 2; }
    const outcome = applyPolicy(env, positional[0], { isTTY: process.stdin.isTTY === true, confirm: ttyConfirm });
    print(outcome);
    return outcome.code === "APPLIED" ? 0 : 1;
  }
  if (command === "install-approved") {
    // Non-interactive by design: no TTY gate. The approval is the Owner-approved commit SHA on the trusted branch.
    if (!flags["policy-repo"] || !flags.file || !onlyFlags(flags, ["policy-repo", "file", "capabilities-file"])) {
      process.stderr.write(USAGE + "\n");
      return 2;
    }
    const outcome = installApprovedPolicy(env, {
      policyRepo: flags["policy-repo"],
      file: flags.file,
      capabilitiesFile: flags["capabilities-file"],
    });
    print(outcome);
    return outcome.status === "ALLOW" ? 0 : 1;
  }
  if (command === "trusted-source") {
    // --field prints one value on success (used by the cloud setup script); a DENY always prints JSON.
    if (!flags["policy-repo"] || !onlyFlags(flags, ["policy-repo", "field"])) { process.stderr.write(USAGE + "\n"); return 2; }
    const outcome = checkTrustedSource(env, { policyRepo: flags["policy-repo"] });
    if (outcome.status === "ALLOW" && flags.field !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(outcome, flags.field)) { process.stderr.write(USAGE + "\n"); return 2; }
      process.stdout.write(String(outcome[flags.field]) + "\n");
      return 0;
    }
    print(outcome);
    return outcome.status === "ALLOW" ? 0 : 1;
  }
  if (command === "approved-commit") {
    if (!flags["policy-repo"] || !onlyFlags(flags, ["policy-repo"])) { process.stderr.write(USAGE + "\n"); return 2; }
    const outcome = checkApprovedCommit(env, { policyRepo: flags["policy-repo"] });
    if (outcome.status !== "ALLOW") { print(outcome); return 1; }
    process.stdout.write(outcome.approved_sha + "\n");
    return 0;
  }
  if (command === "trust-source") {
    if (!flags["repo-url"] || !flags.branch || !onlyFlags(flags, ["repo-url", "branch"])) { process.stderr.write(USAGE + "\n"); return 2; }
    const outcome = trustSource(env, {
      remoteUrl: flags["repo-url"],
      branch: flags.branch,
      isTTY: process.stdin.isTTY === true,
      confirm: trustConfirm,
    });
    print(outcome);
    return outcome.code === "TRUSTED" ? 0 : 1;
  }
  if (command === "rollback") {
    const outcome = rollbackPolicy(env, {
      isTTY: process.stdin.isTTY === true,
      confirm: summary => ttyConfirm(summary, "rollback"),
    });
    print(outcome);
    return outcome.code === "ROLLED_BACK" ? 0 : 1;
  }
  process.stderr.write(USAGE + "\n");
  return 2;
}

process.exitCode = main(process.argv.slice(2));
