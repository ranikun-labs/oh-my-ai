#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  checkpointHandoffPreflight,
  checkpointStatus,
  gitCommandOutcome,
  SESSION_END_GIT_BUDGET_MS,
  gitTimeoutMs,
  notifyUnresolvedCheckpoint,
  recordCheckpointActivity,
  resolveCheckpoint,
  verifyCheckpointSource,
} from "./lib/context-checkpoint-state.mjs";

const productRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const publicEntry = path.join(productRoot, "scripts", "oh-my-ai.mjs");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-context-checkpoint."));
const cleanup = [];

try {
  const primary = makeRepository("primary");
  const isolated = makeRepository("isolated");
  const stateHome = path.join(sandbox, "state");
  const fixtureEnv = {
    ...process.env,
    HOME: path.join(sandbox, "home"),
    XDG_STATE_HOME: stateHome,
  };

  const evidenceRepo = makeRepository("checkpoint-source");
  const gitValue = (...args) => {
    const result = spawnSync("git", args, { cwd: evidenceRepo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const base = gitValue("rev-parse", "HEAD");
  runGit(evidenceRepo, ["branch", "evidence-base"]);
  runGit(evidenceRepo, ["commit", "--allow-empty", "-qm", "candidate"]);
  const evidence = { base, head: gitValue("rev-parse", "HEAD"), tree: gitValue("rev-parse", "HEAD^{tree}") };
  const baseRef = "refs/heads/evidence-base";
  // Reuse is judged against the source a checkpoint resolution recorded, so record it first.
  recordCheckpointActivity({
    cwd: evidenceRepo,
    runtime: "claude",
    sessionId: "evidence-session",
    eventId: "evidence-event",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  const evidenceRecord = resolveCheckpoint({
    cwd: evidenceRepo,
    resolution: "no_update",
    sourceEvidence: verifyCheckpointSource({ cwd: evidenceRepo, baseRef, evidence }),
    env: fixtureEnv,
  });
  assert.equal(evidenceRecord.availability, "available", JSON.stringify(evidenceRecord));
  assert.deepEqual(evidenceRecord.source_identity, evidence);
  // Without evidence the recorded source alone is checked. JSON null is not "no evidence".
  const recordedOnly = runEntry(evidenceRepo, fixtureEnv,
    ["context-checkpoint", "handoff-preflight", "--recorded-source", "--base-ref", baseRef, "--json"]);
  assert.equal(recordedOnly.status, 0, recordedOnly.stderr);
  assert.equal(JSON.parse(recordedOnly.stdout).source_evidence.status, "LOCAL_SOURCE_MATCH");
  const nullEvidence = runEntry(evidenceRepo, fixtureEnv,
    ["context-checkpoint", "handoff-preflight", "--evidence-stdin", "--base-ref", baseRef, "--json"], "null");
  assert.equal(nullEvidence.status, 1);
  assert.equal(JSON.parse(nullEvidence.stdout).source_evidence.reason_code, "invalid_source_identity");
  const observeEvidence = (payload, expected, reason, ref = baseRef) => {
    const result = runEntry(evidenceRepo, fixtureEnv,
      ["context-checkpoint", "handoff-preflight", "--evidence-stdin", "--base-ref", ref, "--json"],
      payload);
    assert.equal(result.status, expected === "LOCAL_SOURCE_MATCH" ? 0 : 1, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.source_evidence.status, expected);
    assert.equal(output.source_evidence.reason_code, reason);
    assert.equal(output.source_evidence.approval_validity, "NOT_VERIFIED");
    const eligible = expected === "LOCAL_SOURCE_MATCH";
    assert.equal(output.reuse_eligible, eligible);
    assert.equal(output.allow_handoff, eligible);
    assert.equal(output.hard_block, !eligible);
    assert.equal(output.checkpoint_state, "clean");
  };
  const observeDenied = (payload, reason, ref) => observeEvidence(payload, "NOT_REUSABLE", reason, ref);
  observeEvidence({ ...evidence, approval: "must not become authoritative" }, "LOCAL_SOURCE_MATCH");
  // Caller evidence must equal the recorded source; it can no longer stand in for the reference.
  observeDenied({ ...evidence, head: "0".repeat(40) }, "evidence_mismatch");
  observeDenied({ ...evidence, tree: "0".repeat(40) }, "evidence_mismatch");
  observeDenied({ ...evidence, base: "0".repeat(40) }, "evidence_mismatch");
  observeDenied({ ...evidence, base: "HEAD" }, "invalid_source_identity");
  observeDenied("", "invalid_source_identity");
  observeDenied("x".repeat(65537), "invalid_source_identity");
  observeDenied(evidence, "base_not_verified", "refs/heads/nonexistent");
  runGit(evidenceRepo, ["branch", "-f", "evidence-base", "HEAD"]);
  observeDenied(evidence, "base_changed");
  runGit(evidenceRepo, ["branch", "-f", "evidence-base", base]);

  const tracked = path.join(evidenceRepo, "README.md");
  const original = fs.readFileSync(tracked);
  fs.appendFileSync(tracked, "changed");
  observeDenied(evidence, "worktree_dirty");
  runGit(evidenceRepo, ["add", "README.md"]);
  observeDenied(evidence, "worktree_dirty");
  fs.writeFileSync(tracked, original);
  runGit(evidenceRepo, ["add", "README.md"]);
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    runGit(evidenceRepo, ["update-index", `--${flag}`, "README.md"]);
    fs.appendFileSync(tracked, "hidden change");
    observeDenied(evidence, "worktree_visibility_unverified");
    runGit(evidenceRepo, ["update-index", `--no-${flag}`, "README.md"]);
    fs.writeFileSync(tracked, original);
  }
  fs.writeFileSync(path.join(evidenceRepo, "untracked.txt"), "fixture");
  observeDenied(evidence, "worktree_dirty");
  // Denied evidence must also be refused by the reuse path (resolve), before any state write.
  const deniedResolve = runEntry(evidenceRepo, fixtureEnv,
    ["context-checkpoint", "resolve", "checkpointed", "--promotion-source", "context-checkpoint-fixture",
      "--evidence-stdin", "--base-ref", baseRef, "--json"],
    { ...evidence, head: "0".repeat(40) });
  assert.equal(deniedResolve.status, 1, deniedResolve.stderr);
  const deniedResolveOutput = JSON.parse(deniedResolve.stdout);
  assert.equal(deniedResolveOutput.reuse_eligible, false);
  assert.equal(deniedResolveOutput.allow_handoff, false);
  assert.equal(deniedResolveOutput.reason_code, "source_evidence_not_reusable");
  assert.equal(deniedResolveOutput.changed, false);
  fs.rmSync(path.join(evidenceRepo, "untracked.txt"));
  pass("RPL-154 source evidence via handoff-preflight and resolve (16 cases)");

  // Default path (no evidence) must never claim reuse.
  const docRepo = makeRepository("documented-preflight");
  runGit(docRepo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  runGit(docRepo, ["commit", "--allow-empty", "-qm", "candidate"]);
  const withoutEvidence = runEntry(docRepo, fixtureEnv, ["context-checkpoint", "handoff-preflight", "--json"]);
  assert.equal(withoutEvidence.status, 0, withoutEvidence.stderr);
  const withoutEvidenceOutput = JSON.parse(withoutEvidence.stdout);
  assert.equal(withoutEvidenceOutput.reuse_eligible, false);
  assert.equal(withoutEvidenceOutput.source_evidence.status, "NOT_PROVIDED");
  assert.equal(withoutEvidenceOutput.allow_handoff, true);

  recordCheckpointActivity({
    cwd: docRepo,
    runtime: "claude",
    sessionId: "documented-session",
    eventId: "documented-event",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  const docRecord = resolveCheckpoint({
    cwd: docRepo,
    resolution: "no_update",
    sourceEvidence: verifyCheckpointSource({ cwd: docRepo, baseRef: "refs/remotes/origin/master", evidence: currentEvidence(docRepo) }),
    env: fixtureEnv,
  });
  assert.equal(docRecord.availability, "available", JSON.stringify(docRecord));
  // Recorded with only origin/master present; the documented example then uses oh-my-ai's integration branch (dev).
  runGit(docRepo, ["update-ref", "refs/remotes/origin/dev", "refs/remotes/origin/master"]);
  // The invocation documented in handoff-prompt must apply the source check, clean and dirty.
  const handoffSkill = fs.readFileSync(path.join(productRoot, "skills", "handoff-prompt", "SKILL.md"), "utf8");
  const documentedBlock = [...handoffSkill.matchAll(/```bash\n([\s\S]*?)```/gu)]
    .map((match) => match[1])
    .find((block) => block.includes("handoff-preflight --recorded-source"));
  assert.ok(documentedBlock, "handoff-prompt must document the evidence-bound preflight");
  const documentedCommand = documentedBlock.replaceAll(
    "oh-my-ai context-checkpoint",
    `${JSON.stringify(process.execPath)} ${JSON.stringify(publicEntry)} context-checkpoint`,
  );
  const runDocumented = () => spawnSync("bash", ["-c", documentedCommand], {
    cwd: docRepo,
    env: fixtureEnv,
    encoding: "utf8",
  });
  const documentedClean = runDocumented();
  assert.equal(documentedClean.status, 0, documentedClean.stderr);
  assert.match(documentedClean.stdout, /source_evidence: LOCAL_SOURCE_MATCH/u);
  assert.match(documentedClean.stdout, /reuse_eligible: true/u);
  fs.writeFileSync(path.join(docRepo, "untracked.txt"), "fixture");
  const documentedDirty = runDocumented();
  assert.equal(documentedDirty.status, 1, documentedDirty.stdout);
  assert.match(documentedDirty.stdout, /source_evidence: NOT_REUSABLE \(worktree_dirty\)/u);
  assert.match(documentedDirty.stdout, /reuse_eligible: false/u);
  assert.doesNotMatch(documentedDirty.stdout, /NOT_PROVIDED/u);
  pass("RPL-154 handoff-prompt documented preflight applies the source check; default path never reuses");

  // Scale: Git output for 60k paths exceeds Node's 1 MiB spawnSync default; the verdict must still be computed.
  const scaleRepo = path.join(sandbox, "scale-60k");
  fs.mkdirSync(scaleRepo, { recursive: true });
  runGit(scaleRepo, ["init", "-q"]);
  runGit(scaleRepo, ["config", "user.email", "fixture@example.invalid"]);
  runGit(scaleRepo, ["config", "user.name", "Fixture"]);
  // RPL-520: commit of 60k loose objects starts a detached `git gc --auto` that races the final rmSync (ENOTEMPTY on objects/).
  // Disable auto gc only in this throwaway repository, before the bulk add.
  runGit(scaleRepo, ["config", "--local", "gc.auto", "0"]);
  runGit(scaleRepo, ["config", "--local", "maintenance.auto", "false"]);
  const scaleFiles = 60000;
  for (let index = 0; index < scaleFiles; index += 1) {
    const directory = path.join(scaleRepo, `pkg-${String(index % 100).padStart(3, "0")}`, "generated-fixture-tree");
    if (index < 100) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `module-file-${index}.txt`), `${index}\n`);
  }
  runGit(scaleRepo, ["add", "-A"]);
  runGit(scaleRepo, ["commit", "-qm", "scale fixture"]);
  const scaleHead = spawnSync("git", ["rev-parse", "HEAD", "HEAD^{tree}"], { cwd: scaleRepo, encoding: "utf8" }).stdout.trim().split("\n");
  runGit(scaleRepo, ["branch", "scale-base"]);
  const scaleEvidence = { base: scaleHead[0], head: scaleHead[0], tree: scaleHead[1] };
  const scaleOutcome = gitCommandOutcome(scaleRepo, ["ls-files", "-v", "-z"], { timeout: 1 });
  assert.equal(scaleOutcome.reason, "git_timeout");
  // The env var sets the shared git budget per checkpoint operation (default 3000 ms).
  const savedTimeoutEnv = process.env.OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS;
  try {
    assert.equal(gitTimeoutMs({}), 3000);
    assert.equal(gitTimeoutMs({ OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS: "20000" }), 20000);
    for (const invalid of ["", "0", "-5", "1.5", "abc", "60001"]) {
      assert.equal(gitTimeoutMs({ OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS: invalid }), 3000, invalid);
    }
    assert.ok(SESSION_END_GIT_BUDGET_MS <= 500, "SessionEnd budget must fit a 1 s hook limit with node startup");
    process.env.OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS = "1";
    assert.equal(gitCommandOutcome(scaleRepo, ["ls-files", "-v", "-z"]).reason, "git_timeout");
    process.env.OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS = "not-a-number";
    assert.equal(gitCommandOutcome(scaleRepo, ["ls-files", "-v", "-z"]).ok, true);
  } finally {
    if (savedTimeoutEnv === undefined) delete process.env.OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS;
    else process.env.OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS = savedTimeoutEnv;
  }
  // Shared budget: a 1 ms total cannot cover the 60k-file ls-files plus the other git calls, so it must fail closed.
  const budgetDenied = verifyCheckpointSource({ cwd: scaleRepo, baseRef: "refs/heads/scale-base", evidence: scaleEvidence, gitBudgetMs: 1 });
  assert.equal(budgetDenied.reuse_eligible, false);
  assert.equal(budgetDenied.status, "NOT_REUSABLE");
  // Hook path: SessionEnd (1 s hook limit) finishes with an empty result on a normal repository.
  const budgetSessionEnd = runEntry(primary, fixtureEnv, ["hook", "claude", "SessionEnd"],
    { session_id: "budget-session", cwd: primary, hook_event_name: "SessionEnd" });
  assert.equal(budgetSessionEnd.status, 0, budgetSessionEnd.stderr);
  const scaleLimit = gitCommandOutcome(scaleRepo, ["ls-files", "-v", "-z"], { maxBuffer: 1024 });
  assert.equal(scaleLimit.reason, "git_output_limit");
  const scaleStart = Date.now();
  const scaleClean = verifyCheckpointSource({ cwd: scaleRepo, baseRef: "refs/heads/scale-base", evidence: scaleEvidence });
  const scaleElapsedMs = Date.now() - scaleStart;
  assert.equal(scaleClean.status, "LOCAL_SOURCE_MATCH");
  assert.equal(scaleClean.reuse_eligible, true);
  fs.writeFileSync(path.join(scaleRepo, "pkg-000", "generated-fixture-tree", "module-file-0.txt"), "changed\n");
  const scaleDirty = verifyCheckpointSource({ cwd: scaleRepo, baseRef: "refs/heads/scale-base", evidence: scaleEvidence });
  assert.deepEqual([scaleDirty.status, scaleDirty.reason_code], ["NOT_REUSABLE", "worktree_dirty"]);
  pass(`RPL-154 60k-file scale evidence (clean and dirty verdicts, ${scaleElapsedMs} ms clean)`);

  // Submodule content hidden by the submodule's own index is invisible to the superproject's
  // git status and ls-files check, so the verdict must inspect inside each initialized submodule.
  const submoduleSource = makeRepository("submodule-source");
  const submoduleRepo = makeRepository("superproject-with-submodule");
  runGit(submoduleRepo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", submoduleSource, "vendor"]);
  runGit(submoduleRepo, ["commit", "-qm", "add vendor submodule"]);
  runGit(submoduleRepo, ["branch", "submodule-base"]);
  const submoduleHead = spawnSync("git", ["rev-parse", "HEAD", "HEAD^{tree}"], { cwd: submoduleRepo, encoding: "utf8" })
    .stdout.trim().split("\n");
  const submoduleEvidence = {
    base: spawnSync("git", ["rev-parse", "refs/heads/submodule-base"], { cwd: submoduleRepo, encoding: "utf8" }).stdout.trim(),
    head: submoduleHead[0],
    tree: submoduleHead[1],
  };
  const submoduleClean = verifyCheckpointSource({ cwd: submoduleRepo, baseRef: "refs/heads/submodule-base", evidence: submoduleEvidence });
  assert.equal(submoduleClean.status, "LOCAL_SOURCE_MATCH", JSON.stringify(submoduleClean));
  const vendorDirectory = path.join(submoduleRepo, "vendor");
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    runGit(vendorDirectory, ["update-index", `--${flag}`, "README.md"]);
    fs.appendFileSync(path.join(vendorDirectory, "README.md"), "hidden submodule change\n");
    // Precondition: the superproject itself reports nothing, so only a submodule-aware check can see the change.
    assert.equal(spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"],
      { cwd: submoduleRepo, encoding: "utf8" }).stdout, "", `${flag}: superproject status must be blind to this change`);
    const hiddenSubmoduleChange = verifyCheckpointSource({ cwd: submoduleRepo, baseRef: "refs/heads/submodule-base", evidence: submoduleEvidence });
    assert.deepEqual([hiddenSubmoduleChange.status, hiddenSubmoduleChange.reason_code],
      ["NOT_REUSABLE", "worktree_visibility_unverified"], `${flag} submodule change must not be reusable`);
    runGit(vendorDirectory, ["update-index", `--no-${flag}`, "README.md"]);
    runGit(vendorDirectory, ["checkout", "--", "README.md"]);
  }
  const submoduleRestored = verifyCheckpointSource({ cwd: submoduleRepo, baseRef: "refs/heads/submodule-base", evidence: submoduleEvidence });
  assert.equal(submoduleRestored.status, "LOCAL_SOURCE_MATCH");
  pass("RPL-154 hidden submodule content (assume-unchanged/skip-worktree inside submodule) is not reusable");

  // Codex review (PR #234 MAJOR): git submodule status marks an inactive submodule with "-" and
  // a path containing parentheses carries a "(describe)" lookalike suffix. The verdict must not
  // skip the inactive submodule silently, and the path must be read without parsing that suffix.
  const edgeSource = makeRepository("submodule-edge-source");
  const edgeRepo = makeRepository("superproject-with-edge-submodules");
  runGit(edgeRepo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", edgeSource, "vendor (beta)"]);
  runGit(edgeRepo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", edgeSource, "deinit-me"]);
  runGit(edgeRepo, ["commit", "-qm", "add edge submodules"]);
  runGit(edgeRepo, ["branch", "edge-base"]);
  const edgeHead = spawnSync("git", ["rev-parse", "HEAD", "HEAD^{tree}"], { cwd: edgeRepo, encoding: "utf8" })
    .stdout.trim().split("\n");
  const edgeEvidence = {
    base: spawnSync("git", ["rev-parse", "refs/heads/edge-base"], { cwd: edgeRepo, encoding: "utf8" }).stdout.trim(),
    head: edgeHead[0],
    tree: edgeHead[1],
  };
  const edgeClean = verifyCheckpointSource({ cwd: edgeRepo, baseRef: "refs/heads/edge-base", evidence: edgeEvidence });
  assert.equal(edgeClean.status, "LOCAL_SOURCE_MATCH", `parenthesized submodule path must verify clean: ${JSON.stringify(edgeClean)}`);
  const parenDirectory = path.join(edgeRepo, "vendor (beta)");
  runGit(parenDirectory, ["update-index", "--assume-unchanged", "README.md"]);
  fs.appendFileSync(path.join(parenDirectory, "README.md"), "hidden change in parenthesized path\n");
  const parenHidden = verifyCheckpointSource({ cwd: edgeRepo, baseRef: "refs/heads/edge-base", evidence: edgeEvidence });
  assert.deepEqual([parenHidden.status, parenHidden.reason_code],
    ["NOT_REUSABLE", "worktree_visibility_unverified"], "hidden change under a parenthesized submodule path must block reuse");
  runGit(parenDirectory, ["update-index", "--no-assume-unchanged", "README.md"]);
  runGit(parenDirectory, ["checkout", "--", "README.md"]);
  pass("RPL-154 submodule path with parentheses is read verbatim and its hidden change is still blocked");

  runGit(edgeRepo, ["submodule", "deinit", "-q", "-f", "deinit-me"]);
  const inactive = verifyCheckpointSource({ cwd: edgeRepo, baseRef: "refs/heads/edge-base", evidence: edgeEvidence });
  assert.deepEqual([inactive.status, inactive.reason_code],
    ["NOT_REUSABLE", "submodule_inactive_unverified"], "deinitialized submodule must be reported unverified, not clean");
  assert.equal(inactive.reuse_eligible, false);
  runGit(edgeRepo, ["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "deinit-me"]);
  const reinitialized = verifyCheckpointSource({ cwd: edgeRepo, baseRef: "refs/heads/edge-base", evidence: edgeEvidence });
  assert.equal(reinitialized.status, "LOCAL_SOURCE_MATCH", JSON.stringify(reinitialized));
  pass("RPL-154 inactive (deinitialized) submodule is reported unverified and clears after init");

  // A hung git call must not outlive the hook's own time limit (PostToolUse/SessionStart: 5 s).
  // With the largest allowed override, the hook must still answer explicitly within its budget.
  const hangingGitBin = path.join(sandbox, "hanging-git-bin");
  fs.mkdirSync(hangingGitBin, { recursive: true });
  fs.writeFileSync(path.join(hangingGitBin, "git"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const hookStart = Date.now();
  const hung = spawnSync(process.execPath, [publicEntry, "hook", "claude", "PostToolUse"], {
    cwd: primary,
    env: {
      ...fixtureEnv,
      PATH: `${hangingGitBin}${path.delimiter}${process.env.PATH}`,
      OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS: "60000",
    },
    input: JSON.stringify({
      session_id: "hung-git-session",
      cwd: primary,
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_use_id: "hung-git-tool",
    }),
    encoding: "utf8",
    timeout: 9000,
  });
  const hungElapsedMs = Date.now() - hookStart;
  assert.equal(hung.error, undefined, `hook must not be killed by its time limit (${hung.error?.code})`);
  assert.equal(hung.status, 0, hung.stderr);
  assert.match(hung.stdout, /availability: unavailable \(budget_exhausted\)/u, hung.stdout);
  assert.ok(hungElapsedMs < 5000, `hook must finish inside 5 s (took ${hungElapsedMs} ms)`);
  pass(`RPL-154 hung git inside the 5 s hook answers explicitly (budget_exhausted, ${hungElapsedMs} ms)`);

  // Reuse must be judged against the source the checkpoint recorded. Rebuilding base/head/tree
  // from the current Git state always matches itself, so the documented preflight would never refuse.
  const recordedRepo = makeRepository("recorded-source-reuse");
  runGit(recordedRepo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  runGit(recordedRepo, ["commit", "--allow-empty", "-qm", "checkpointed work"]);
  const recordedActivity = recordCheckpointActivity({
    cwd: recordedRepo,
    runtime: "claude",
    sessionId: "recorded-source-session",
    eventId: "recorded-source-event",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  assert.equal(recordedActivity.checkpoint_state, "review_needed");
  const recordedResolution = resolveCheckpoint({
    cwd: recordedRepo,
    resolution: "checkpointed",
    promotionSourceRef: "context-checkpoint-recorded-source",
    sourceEvidence: verifyCheckpointSource({
      cwd: recordedRepo,
      baseRef: "refs/remotes/origin/master",
      evidence: currentEvidence(recordedRepo),
    }),
    env: fixtureEnv,
  });
  assert.equal(recordedResolution.availability, "available", JSON.stringify(recordedResolution));
  const runDocumentedIn = (cwd) => spawnSync("bash", ["-c", documentedCommand], {
    cwd,
    env: fixtureEnv,
    encoding: "utf8",
  });
  // A repository with only origin/master follows the guidance by replacing BASE_REF.
  const masterOnly = spawnSync("bash", ["-c", documentedCommand.replace("refs/remotes/origin/dev", "refs/remotes/origin/master")],
    { cwd: recordedRepo, env: fixtureEnv, encoding: "utf8" });
  assert.equal(masterOnly.status, 0, masterOnly.stdout + masterOnly.stderr);
  assert.match(masterOnly.stdout, /source_evidence: LOCAL_SOURCE_MATCH/u);
  runGit(recordedRepo, ["update-ref", "refs/remotes/origin/dev", "refs/remotes/origin/master"]);
  const recordedClean = runDocumentedIn(recordedRepo);
  assert.equal(recordedClean.status, 0, recordedClean.stdout + recordedClean.stderr);
  assert.match(recordedClean.stdout, /source_evidence: LOCAL_SOURCE_MATCH/u);
  runGit(recordedRepo, ["commit", "--allow-empty", "-qm", "work after checkpoint"]);
  const movedHead = runDocumentedIn(recordedRepo);
  assert.equal(movedHead.status, 1, movedHead.stdout);
  assert.match(movedHead.stdout, /source_evidence: NOT_REUSABLE \(head_or_tree_changed\)/u);
  runGit(recordedRepo, ["reset", "-q", "--hard", "HEAD~1"]);
  runGit(recordedRepo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  runGit(recordedRepo, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  const movedBase = runDocumentedIn(recordedRepo);
  assert.equal(movedBase.status, 1, movedBase.stdout);
  assert.match(movedBase.stdout, /source_evidence: NOT_REUSABLE \(base_changed\)/u);
  // No recorded source: reuse is not claimed, but the advisory handoff is not hard-blocked.
  const unrecordedRepo = makeRepository("unrecorded-source");
  const unrecorded = runEntry(unrecordedRepo, fixtureEnv,
    ["context-checkpoint", "handoff-preflight", "--recorded-source", "--base-ref", "refs/heads/main", "--json"]);
  const unrecordedOutput = JSON.parse(unrecorded.stdout);
  assert.equal(unrecordedOutput.source_evidence.reason_code, "checkpoint_source_not_recorded");
  assert.equal(unrecordedOutput.reuse_eligible, false);
  assert.equal(unrecordedOutput.allow_handoff, true);
  assert.equal(unrecordedOutput.hard_block, false);
  // Advisory handoff with nothing to reuse is an allowed handoff: exit 0, not a false failure.
  assert.equal(unrecorded.status, 0, unrecorded.stdout);
  const unrecordedText = runEntry(unrecordedRepo, fixtureEnv,
    ["context-checkpoint", "handoff-preflight", "--recorded-source", "--base-ref", "refs/heads/main"]);
  assert.equal(unrecordedText.status, 0, unrecordedText.stdout);
  assert.match(unrecordedText.stdout, /handoff: allowed/u);
  pass("RPL-154 unrecorded source: handoff-preflight allows the advisory handoff with exit 0");
  pass("RPL-154 documented preflight compares against the recorded checkpoint source (head and base moves refused)");

  // The default recording procedure must record source evidence. Without it, a later
  // handoff-preflight --recorded-source has nothing to compare against and never reuses.
  const projectContextSkill = fs.readFileSync(path.join(productRoot, "skills", "project-context", "SKILL.md"), "utf8");
  const recordingBlock = [...projectContextSkill.matchAll(/```bash\n([\s\S]*?)```/gu)]
    .map((match) => match[1])
    .find((block) => block.includes("resolve checkpointed"));
  assert.ok(recordingBlock, "project-context must document the checkpointed resolution");
  assert.match(recordingBlock, /resolve checkpointed[\s\S]*--evidence-stdin[\s\S]*--base-ref/u,
    "default recording procedure must record source evidence");
  const recordingRepo = makeRepository("project-context-recording");
  runGit(recordingRepo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  runGit(recordingRepo, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  runGit(recordingRepo, ["commit", "--allow-empty", "-qm", "checkpointed work"]);
  const recordingActivity = recordCheckpointActivity({
    cwd: recordingRepo,
    runtime: "claude",
    sessionId: "project-context-recording-session",
    eventId: "project-context-recording-event",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  assert.equal(recordingActivity.checkpoint_state, "review_needed");
  const documentedRecording = recordingBlock
    .replaceAll("oh-my-ai context-checkpoint", `${JSON.stringify(process.execPath)} ${JSON.stringify(publicEntry)} context-checkpoint`)
    .replaceAll("<YYYYMMDD>-<short-slug>", "20261202-fixture");
  const recorded = spawnSync("bash", ["-c", documentedRecording], { cwd: recordingRepo, env: fixtureEnv, encoding: "utf8" });
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  const laterReuse = runEntry(recordingRepo, fixtureEnv,
    ["context-checkpoint", "handoff-preflight", "--recorded-source", "--base-ref", "refs/remotes/origin/master", "--json"]);
  assert.equal(laterReuse.status, 0, laterReuse.stdout);
  assert.equal(JSON.parse(laterReuse.stdout).source_evidence.status, "LOCAL_SOURCE_MATCH");
  pass("RPL-154 project-context default recording procedure records source evidence for later reuse checks");

  const noActivity = checkpointStatus({ cwd: primary, env: fixtureEnv });
  assert.equal(noActivity.availability, "available");
  assert.equal(noActivity.checkpoint_state, "clean");
  pass("FX-CCG-002 activity 없음은 clean");

  const unavailableStorageRepo = makeRepository("missing-state-unavailable-storage");
  const unavailableXdg = path.join(sandbox, "unavailable-xdg");
  fs.writeFileSync(unavailableXdg, "not a directory\n", "utf8");
  fs.writeFileSync(path.join(unavailableStorageRepo, ".oh-my-ai"), "not a directory\n", "utf8");
  const unavailableStorage = checkpointStatus({
    cwd: unavailableStorageRepo,
    env: {
      ...fixtureEnv,
      HOME: "",
      XDG_STATE_HOME: unavailableXdg,
    },
  });
  assert.equal(unavailableStorage.availability, "unavailable");
  assert.notEqual(unavailableStorage.checkpoint_state, "clean");
  assert.equal(unavailableStorage.manual_checkpoint_required, true);
  const unavailableStorageEnv = {
    ...fixtureEnv,
    HOME: "",
    XDG_STATE_HOME: unavailableXdg,
  };
  const unavailablePreflight = checkpointHandoffPreflight({
    cwd: unavailableStorageRepo,
    env: unavailableStorageEnv,
  });
  assert.equal(unavailablePreflight.availability, "unavailable");
  assert.notEqual(unavailablePreflight.checkpoint_state, "clean");
  assert.equal(unavailablePreflight.manual_checkpoint_required, true);
  for (const args of [
    ["context-checkpoint", "status", "--json"],
    ["context-checkpoint", "handoff-preflight", "--json"],
    ["context-checkpoint", "resolve", "no-update", "--json"],
  ]) {
    const command = runEntry(unavailableStorageRepo, unavailableStorageEnv, args);
    assert.equal(command.status, 1);
    const output = JSON.parse(command.stdout);
    assert.equal(output.availability, "unavailable");
    assert.notEqual(output.checkpoint_state, "clean");
    assert.equal(output.manual_checkpoint_required, true);
  }
  const unavailableSessionStart = runEntry(
    unavailableStorageRepo,
    unavailableStorageEnv,
    ["hook", "claude", "SessionStart"],
    {
      session_id: "unavailable-storage-session",
      cwd: unavailableStorageRepo,
      hook_event_name: "SessionStart",
      source: "startup",
    },
  );
  assert.equal(unavailableSessionStart.status, 0);
  const unavailableSessionStartOutput = JSON.parse(unavailableSessionStart.stdout);
  assert.match(unavailableSessionStartOutput.systemMessage, /availability: unavailable/);
  assert.match(
    unavailableSessionStartOutput.hookSpecificOutput.additionalContext,
    /Manual Context Checkpoint/,
  );
  pass("FX-CCG-002 missing State의 모든 저장소가 불가하면 clean으로 판정하지 않음");

  const fallbackRepo = makeRepository("missing-state-repo-fallback");
  const fallbackXdg = path.join(sandbox, "fallback-xdg-unavailable");
  fs.writeFileSync(fallbackXdg, "not a directory\n", "utf8");
  const fallbackEnv = {
    ...fixtureEnv,
    HOME: "",
    XDG_STATE_HOME: fallbackXdg,
  };
  const fallbackStatus = checkpointStatus({ cwd: fallbackRepo, env: fallbackEnv });
  assert.equal(fallbackStatus.availability, "available");
  assert.equal(fallbackStatus.checkpoint_state, "clean");
  assert.equal(
    allFiles(fallbackRepo).some(file => file.includes("capability-probe")),
    false,
  );
  const fallbackActivity = recordCheckpointActivity({
    cwd: fallbackRepo,
    runtime: "claude",
    sessionId: "fallback-session",
    eventId: "fallback-event",
    signalKind: "file_mutation",
    env: fallbackEnv,
  });
  assert.equal(fallbackActivity.availability, "available");
  assert.equal(fallbackActivity.checkpoint_state, "review_needed");
  assert.ok(
    allFiles(path.join(fallbackRepo, ".oh-my-ai", "state"))
      .some(file => file.endsWith("context-checkpoint-state.json")),
  );
  pass("FX-CCG-007 XDG가 불가하면 writable Repo fallback을 선택");

  for (const [faultName, fixtureName] of [
    ["probeWrite", "write"],
    ["probeRename", "rename"],
  ]) {
    const probeFailureRepo = makeRepository(`missing-state-probe-${fixtureName}-failure`);
    const probeFailure = checkpointStatus({
      cwd: probeFailureRepo,
      env: {
        ...fixtureEnv,
        XDG_STATE_HOME: path.join(sandbox, `probe-${fixtureName}-failure-state`),
      },
      faults: { [faultName]: true },
    });
    assert.equal(probeFailure.availability, "unavailable");
    assert.notEqual(probeFailure.checkpoint_state, "clean");
  }
  assert.equal(
    allFiles(sandbox).some(file => file.includes("capability-probe")),
    false,
  );
  pass("FX-CCG-007 capability probe write/rename 실패는 unavailable이며 Evidence를 정리");

  const firstActivity = recordCheckpointActivity({
    cwd: primary,
    runtime: "claude",
    sessionId: "session-one",
    eventId: "tool-use-one",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  assert.equal(firstActivity.availability, "available");
  assert.equal(firstActivity.checkpoint_state, "review_needed");
  assert.deepEqual(firstActivity.activity_signal_kinds, ["file_mutation"]);
  pass("FX-CCG-001 Work-start 비의존 Activity는 review_needed");

  const firstEpoch = firstActivity.epoch_id;
  const duplicateActivity = recordCheckpointActivity({
    cwd: primary,
    runtime: "claude",
    sessionId: "session-one",
    eventId: "tool-use-one",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  assert.equal(duplicateActivity.epoch_id, firstEpoch);
  assert.equal(duplicateActivity.activity_revision, 1);

  const checkpointed = resolveCheckpoint({
    cwd: primary,
    resolution: "checkpointed",
    promotionSourceRef: "context-checkpoint-20260728-a",
    env: fixtureEnv,
  });
  assert.equal(checkpointed.availability, "available");
  assert.equal(checkpointed.checkpoint_state, "clean");
  assert.equal(checkpointed.resolution, "checkpointed");
  assert.notEqual(checkpointed.epoch_id, firstEpoch);
  const repeatedCheckpoint = resolveCheckpoint({
    cwd: primary,
    resolution: "checkpointed",
    promotionSourceRef: "context-checkpoint-20260728-a",
    env: fixtureEnv,
  });
  assert.equal(repeatedCheckpoint.changed, false);
  assert.equal(repeatedCheckpoint.resolution, "checkpointed");
  pass("FX-CCG-003 Human-confirmed checkpoint는 멱등 해결");

  const beforeNoUpdate = recordCheckpointActivity({
    cwd: primary,
    runtime: "claude",
    sessionId: "session-two",
    eventId: "tool-use-two",
    signalKind: "validation_run",
    env: fixtureEnv,
  });
  const noUpdate = resolveCheckpoint({
    cwd: primary,
    resolution: "no_update",
    env: fixtureEnv,
  });
  assert.equal(noUpdate.checkpoint_state, "clean");
  assert.equal(noUpdate.resolution, "no_update");
  const repeatedNoUpdate = resolveCheckpoint({
    cwd: primary,
    resolution: "no_update",
    env: fixtureEnv,
  });
  assert.equal(repeatedNoUpdate.changed, false);
  pass("FX-CCG-004 Human-confirmed no_update는 멱등 해결");

  const afterResolution = recordCheckpointActivity({
    cwd: primary,
    runtime: "claude",
    sessionId: "session-three",
    eventId: "tool-use-three",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  assert.equal(afterResolution.checkpoint_state, "review_needed");
  assert.equal(afterResolution.activity_revision, 1);
  assert.notEqual(afterResolution.epoch_id, beforeNoUpdate.epoch_id);
  assert.equal(afterResolution.epoch_id, noUpdate.epoch_id);
  const oneTime = notifyUnresolvedCheckpoint({
    cwd: primary,
    runtime: "claude",
    sessionId: "session-four",
    boundaryKind: "SessionStart",
    env: fixtureEnv,
  });
  assert.equal(oneTime.notify, true);
  const suppressed = notifyUnresolvedCheckpoint({
    cwd: primary,
    runtime: "claude",
    sessionId: "session-four",
    boundaryKind: "SessionStart",
    env: fixtureEnv,
  });
  assert.equal(suppressed.notify, false);
  pass("FX-CCG-005 새 Activity는 새 Epoch로 재진입하고 중복은 억제");

  assert.equal(checkpointStatus({ cwd: isolated, env: fixtureEnv }).checkpoint_state, "clean");
  pass("FX-CCG-010 다른 Repository 상태 격리");

  const linkedWorktree = makeLinkedWorktree(primary);
  assert.equal(checkpointStatus({ cwd: linkedWorktree, env: fixtureEnv }).checkpoint_state, "clean");
  pass("FX-CCG-011 같은 Repository의 다른 Worktree 상태 격리");

  const primaryRepositoryHash = checkpointStatus({ cwd: primary, env: fixtureEnv }).repository_hash;
  const stateFile = findStateFileForHash(stateHome, primaryRepositoryHash);
  fs.writeFileSync(stateFile, "{ corrupt json\n", "utf8");
  const corrupt = checkpointStatus({ cwd: primary, env: fixtureEnv });
  assert.equal(corrupt.availability, "unavailable");
  assert.notEqual(corrupt.checkpoint_state, "clean");
  assert.equal(corrupt.manual_checkpoint_required, true);
  pass("FX-CCG-012 손상 State는 unavailable fail-open");

  const privacyRepo = makeRepository("privacy-secret-repository");
  runGit(privacyRepo, ["remote", "add", "origin", "https://token.example/credential.git"]);
  const privacyActivity = recordCheckpointActivity({
    cwd: privacyRepo,
    runtime: "claude",
    sessionId: "secret-session-value",
    eventId: "raw-tool-output-secret",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  assert.equal(privacyActivity.availability, "available");
  const privacyState = fs.readFileSync(findStateFileForHash(stateHome, privacyActivity.repository_hash), "utf8");
  for (const forbidden of [
    privacyRepo,
    "https://token.example/credential.git",
    "secret-session-value",
    "raw-tool-output-secret",
  ]) {
    assert.equal(privacyState.includes(forbidden), false, `state leaked ${forbidden}`);
  }
  const rejectedPromotion = resolveCheckpoint({
    cwd: privacyRepo,
    resolution: "checkpointed",
    promotionSourceRef: "/absolute/private/context.md",
    env: fixtureEnv,
  });
  assert.equal(rejectedPromotion.availability, "unavailable");
  assert.notEqual(rejectedPromotion.resolution, "checkpointed");
  pass("FX-CCG-015 Raw Content와 민감 reference 미저장");

  const lifecycle = makeRepository("claude-lifecycle");
  const lifecycleEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "lifecycle-state"),
  };
  const activityPayload = {
    session_id: "claude-session-one",
    transcript_path: "/private/transcript/must-not-be-stored.jsonl",
    cwd: lifecycle,
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_input: {
      file_path: path.join(lifecycle, "src", "secret-file.txt"),
      content: "prompt and file content must not be stored",
    },
    tool_response: {
      filePath: path.join(lifecycle, "src", "secret-file.txt"),
      success: true,
    },
    tool_use_id: "tool-use-lifecycle",
  };
  assert.equal(runEntry(lifecycle, lifecycleEnv, ["hook", "claude", "PostToolUse"], activityPayload).status, 0);
  assert.equal(checkpointStatus({ cwd: lifecycle, env: lifecycleEnv }).checkpoint_state, "review_needed");
  const sessionEnd = runEntry(lifecycle, lifecycleEnv, ["hook", "claude", "SessionEnd"], {
    session_id: "claude-session-one",
    transcript_path: "/private/transcript/must-not-be-stored.jsonl",
    cwd: lifecycle,
    hook_event_name: "SessionEnd",
    reason: "other",
  });
  assert.equal(sessionEnd.status, 0);
  const sessionStart = runEntry(lifecycle, lifecycleEnv, ["hook", "claude", "SessionStart"], {
    session_id: "claude-session-two",
    transcript_path: "/private/transcript/must-not-be-stored.jsonl",
    cwd: lifecycle,
    hook_event_name: "SessionStart",
    source: "startup",
  });
  assert.equal(sessionStart.status, 0);
  const diagnostic = JSON.parse(sessionStart.stdout);
  assert.match(diagnostic.systemMessage, /Project Context 검토가 완료되지 않았습니다/);
  assert.match(diagnostic.systemMessage, /Context Checkpoint 진행/);
  assert.match(diagnostic.systemMessage, /no_update/);
  assert.match(diagnostic.systemMessage, /나중에 검토/);
  const repeatedSessionStart = runEntry(lifecycle, lifecycleEnv, ["hook", "claude", "SessionStart"], {
    session_id: "claude-session-two",
    cwd: lifecycle,
    hook_event_name: "SessionStart",
    source: "startup",
  });
  const repeatedDiagnostic = repeatedSessionStart.stdout.trim()
    ? JSON.parse(repeatedSessionStart.stdout).systemMessage || ""
    : "";
  assert.doesNotMatch(repeatedDiagnostic, /Project Context 검토가 완료되지 않았습니다/);
  pass("FX-CCG-006 Claude lifecycle은 다음 Session에 one-time diagnostic");

  const adapterNoActivity = makeRepository("adapter-no-activity");
  const adapterNoActivityEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "adapter-no-activity-state"),
  };
  runEntry(adapterNoActivity, adapterNoActivityEnv, ["hook", "claude", "PostToolUse"], {
    session_id: "read-only-session",
    cwd: adapterNoActivity,
    hook_event_name: "PostToolUse",
    tool_name: "Read",
    tool_input: { file_path: path.join(adapterNoActivity, "README.md") },
    tool_response: { success: true, content: "must not be stored" },
    tool_use_id: "read-only-event",
  });
  runEntry(adapterNoActivity, adapterNoActivityEnv, ["hook", "claude", "PostToolUse"], {
    session_id: "read-only-session",
    cwd: adapterNoActivity,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "git status --short" },
    tool_response: { stdout: "", stderr: "" },
    tool_use_id: "generic-bash-event",
  });
  assert.equal(
    checkpointStatus({ cwd: adapterNoActivity, env: adapterNoActivityEnv }).checkpoint_state,
    "clean",
  );
  runEntry(adapterNoActivity, adapterNoActivityEnv, ["hook", "claude", "PostToolUse"], {
    session_id: "read-only-session",
    cwd: adapterNoActivity,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "make test-context-checkpoint-fixtures" },
    tool_response: { stdout: "private test output", stderr: "" },
    tool_use_id: "validation-event",
  });
  const validationActivity = checkpointStatus({ cwd: adapterNoActivity, env: adapterNoActivityEnv });
  assert.equal(validationActivity.checkpoint_state, "review_needed");
  assert.deepEqual(validationActivity.activity_signal_kinds, ["validation_run"]);

  const writeFailureRepo = makeRepository("write-failure");
  const writeFailure = recordCheckpointActivity({
    cwd: writeFailureRepo,
    runtime: "claude",
    sessionId: "session-write-failure",
    eventId: "event-write-failure",
    signalKind: "file_mutation",
    env: fixtureEnv,
    faults: { write: true },
  });
  assert.equal(writeFailure.availability, "unavailable");
  assert.notEqual(writeFailure.checkpoint_state, "clean");
  const renameFailureRepo = makeRepository("rename-failure");
  const renameFailure = recordCheckpointActivity({
    cwd: renameFailureRepo,
    runtime: "claude",
    sessionId: "session-rename-failure",
    eventId: "event-rename-failure",
    signalKind: "file_mutation",
    env: fixtureEnv,
    faults: { rename: true },
  });
  assert.equal(renameFailure.availability, "unavailable");
  assert.notEqual(renameFailure.checkpoint_state, "clean");
  const readFailure = checkpointStatus({
    cwd: renameFailureRepo,
    env: fixtureEnv,
    faults: { read: true },
  });
  assert.equal(readFailure.availability, "unavailable");
  assert.notEqual(readFailure.checkpoint_state, "clean");
  const schemaMismatchRepo = makeRepository("schema-mismatch");
  const schemaMismatchActivity = recordCheckpointActivity({
    cwd: schemaMismatchRepo,
    runtime: "claude",
    sessionId: "schema-session",
    eventId: "schema-event",
    signalKind: "file_mutation",
    env: fixtureEnv,
  });
  const schemaStateFile = findStateFileForHash(stateHome, schemaMismatchActivity.repository_hash);
  const schemaState = JSON.parse(fs.readFileSync(schemaStateFile, "utf8"));
  schemaState.schema_version = 999;
  fs.writeFileSync(schemaStateFile, `${JSON.stringify(schemaState)}\n`, "utf8");
  const schemaMismatch = checkpointStatus({ cwd: schemaMismatchRepo, env: fixtureEnv });
  assert.equal(schemaMismatch.availability, "unavailable");
  assert.equal(schemaMismatch.reason_code, "state_schema_mismatch");
  const missingSession = runEntry(lifecycle, lifecycleEnv, ["hook", "claude", "PostToolUse"], {
    cwd: lifecycle,
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_input: { file_path: path.join(lifecycle, "missing-session.txt"), content: "private" },
    tool_response: { success: true },
    tool_use_id: "missing-session-event",
  });
  assert.equal(missingSession.status, 0);
  assert.match(missingSession.stdout, /unavailable|Manual Context Checkpoint/);
  const malformedHook = runEntry(
    lifecycle,
    lifecycleEnv,
    ["hook", "claude", "PostToolUse"],
    "{ malformed",
  );
  assert.equal(malformedHook.status, 0);
  assert.match(malformedHook.stdout, /unavailable|Manual Context Checkpoint/);

  const serialRepo = makeRepository("serial-events");
  const serialEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "serial-state"),
  };
  const serialPayloads = Array.from({ length: 8 }, (_, index) => ({
    session_id: "serial-session",
    cwd: serialRepo,
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_input: { file_path: path.join(serialRepo, `${index}.txt`), content: "private" },
    tool_response: { success: true },
    tool_use_id: `serial-${index}`,
  }));
  const serialResults = [];
  for (const payload of serialPayloads) {
    serialResults.push(await runEntryAsync(
      serialRepo,
      serialEnv,
      ["hook", "claude", "PostToolUse"],
      payload,
    ));
  }
  const serialOutcomes = serialResults.map((result, index) => classifyChildOutcome(
    result,
    childLabel(index, serialPayloads[index]),
  ));
  assert.ok(serialOutcomes.every(outcome => outcome.kind === "available"));
  const serialStatus = checkpointStatus({ cwd: serialRepo, env: serialEnv });
  const serialStored = readStoredActivityForRepository(
    serialEnv.XDG_STATE_HOME,
    serialStatus.repository_hash,
  );
  assert.equal(serialStatus.activity_revision, 8);
  assert.equal(serialStored.activity_revision, 8);
  assert.equal(serialStored.seen_event_hashes.length, 8);
  assert.equal(new Set(serialStored.seen_event_hashes).size, 8);
  pass("FX-CCG-007 serial unique activities persist to revision 8");

  const lockExhaustionRepo = makeRepository("lock-exhaustion");
  const lockExhaustionEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "lock-exhaustion-state"),
  };
  const lockSeed = recordCheckpointActivity({
    cwd: lockExhaustionRepo,
    runtime: "claude",
    sessionId: "lock-session",
    eventId: "lock-seed",
    signalKind: "file_mutation",
    env: lockExhaustionEnv,
  });
  assert.equal(lockSeed.availability, "available");
  const lockStateFile = findStateFileForHash(
    lockExhaustionEnv.XDG_STATE_HOME,
    lockSeed.repository_hash,
  );
  const lockPath = `${lockStateFile}.lock`;
  const lockBefore = readStoredActivityState(lockStateFile);
  let lockCreated = false;
  try {
    fs.mkdirSync(lockPath, { mode: 0o700 });
    lockCreated = true;

    const directLockFailure = recordCheckpointActivity({
      cwd: lockExhaustionRepo,
      runtime: "claude",
      sessionId: "lock-session",
      eventId: "lock-direct-failure",
      signalKind: "file_mutation",
      env: lockExhaustionEnv,
    });
    assert.equal(directLockFailure.availability, "unavailable");
    assert.equal(directLockFailure.reason_code, "state_lock_failed");
    assert.equal(directLockFailure.changed, false);
    assert.equal(directLockFailure.manual_checkpoint_required, true);

    const publicLockPayload = {
      session_id: "lock-session",
      cwd: lockExhaustionRepo,
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_input: {
        file_path: path.join(lockExhaustionRepo, "public-lock-failure.txt"),
        content: "private",
      },
      tool_response: { success: true },
      tool_use_id: "lock-public-failure",
    };
    const publicLockResult = await runEntryAsync(
      lockExhaustionRepo,
      lockExhaustionEnv,
      ["hook", "claude", "PostToolUse"],
      publicLockPayload,
    );
    const publicLockOutcome = classifyChildOutcome(
      publicLockResult,
      childLabel(0, publicLockPayload),
    );
    assert.equal(publicLockOutcome.kind, "unavailable");
    const lockAfter = readStoredActivityState(lockStateFile);
    assert.equal(lockAfter.activity_revision, lockBefore.activity_revision);
    assert.deepEqual(lockAfter.seen_event_hashes, lockBefore.seen_event_hashes);
    assert.equal(
      checkpointStatus({ cwd: lockExhaustionRepo, env: lockExhaustionEnv }).activity_revision,
      1,
    );
  } finally {
    if (lockCreated) fs.rmSync(lockPath, { recursive: true, force: true });
  }
  pass("FX-CCG-007 lock exhaustion remains fail-open and observable");

  // 실제 시간 대신 잠금 대기가 요청한 만큼만 흐르는 가상 시계로 검증해 CI 부하에 흔들리지 않게 한다.
  const lateReleaseEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "lock-late-release-state"),
  };
  const lockActivity = (cwd, sessionId, eventId, extra = {}) => recordCheckpointActivity({
    cwd,
    runtime: "claude",
    sessionId,
    eventId,
    signalKind: "file_mutation",
    env: lateReleaseEnv,
    ...extra,
  });
  for (const holdMs of [200, 500]) {
    const repo = makeRepository(`lock-late-release-${holdMs}`);
    const seed = lockActivity(repo, "late-seed", "late-seed-event");
    assert.equal(seed.availability, "available");
    const heldLock = `${findStateFileForHash(lateReleaseEnv.XDG_STATE_HOME, seed.repository_hash)}.lock`;
    fs.mkdirSync(heldLock, { mode: 0o700 });
    let holder = null;
    const { result: waiter } = withVirtualLockClock((elapsedMs) => {
      if (holder || elapsedMs < holdMs) return;
      // 보유자가 늦게 자기 쓰기를 끝내고 잠금을 푼다.
      fs.rmdirSync(heldLock);
      holder = lockActivity(repo, "late-holder", "late-holder-event");
    }, () => lockActivity(repo, "late-waiter", "late-waiter-event"));
    assert.equal(waiter.availability, "available", `${holdMs} ms: ${waiter.reason_code}`);
    assert.equal(holder?.availability, "available");
    const status = checkpointStatus({ cwd: repo, env: lateReleaseEnv });
    assert.equal(status.unresolved_count, 3, "seed, holder, waiter must all be recorded");
    assert.equal(fs.existsSync(heldLock), false);
  }
  pass("RPL-520 잠금이 200~500ms 늦게 풀려도 두 쓰기가 모두 기록됨");

  // 풀리지 않는 잠금은 상한(1초), 남은 예산, 최소 대기(100ms) 순서로 정해진 시간 안에 포기한다.
  for (const [gitBudgetMs, expectedWaitMs] of [[3000, 1000], [60000, 1000], [700, 700]]) {
    const repo = makeRepository(`lock-bounded-${gitBudgetMs}`);
    const seed = lockActivity(repo, "bounded-seed", "bounded-seed-event");
    const heldLock = `${findStateFileForHash(lateReleaseEnv.XDG_STATE_HOME, seed.repository_hash)}.lock`;
    fs.mkdirSync(heldLock, { mode: 0o700 });
    const { result, elapsedMs } = withVirtualLockClock(
      () => {},
      () => lockActivity(repo, "bounded-waiter", "bounded-waiter-event", { gitBudgetMs }),
    );
    assert.equal(result.reason_code, "state_lock_failed");
    assert.equal(result.manual_checkpoint_required, true);
    assert.equal(elapsedMs, expectedWaitMs, `budget ${gitBudgetMs} ms`);
    assert.equal(fs.existsSync(heldLock), true, "a lock held by someone else must not be removed");
    fs.rmdirSync(heldLock);
    assert.equal(checkpointStatus({ cwd: repo, env: lateReleaseEnv }).unresolved_count, 1);
  }
  pass("RPL-520 풀리지 않는 잠금은 상한과 남은 예산 안에서 포기하고 남의 잠금을 지우지 않음");

  const concurrentRepo = makeRepository("concurrent-events");
  const concurrentEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "concurrent-state"),
  };
  const concurrentPayloads = Array.from({ length: 8 }, (_, index) => ({
    session_id: "concurrent-session",
    cwd: concurrentRepo,
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_input: { file_path: path.join(concurrentRepo, `${index}.txt`), content: "private" },
    tool_response: { success: true },
    tool_use_id: `concurrent-${index}`,
  }));
  const concurrentRuns = concurrentPayloads.map(payload => runEntryAsync(
    concurrentRepo,
    concurrentEnv,
    ["hook", "claude", "PostToolUse"],
    payload,
  ));
  const concurrentResults = await Promise.all(concurrentRuns);
  const concurrentOutcomes = concurrentResults.map((result, index) => classifyChildOutcome(
    result,
    childLabel(index, concurrentPayloads[index]),
  ));
  const concurrentAvailableCount = concurrentOutcomes.filter(
    outcome => outcome.kind === "available",
  ).length;
  const concurrentUnavailableCount = concurrentOutcomes.filter(
    outcome => outcome.kind === "unavailable",
  ).length;
  assert.equal(concurrentAvailableCount + concurrentUnavailableCount, 8);
  assert.equal(
    concurrentOutcomes.filter(outcome => outcome.reason_code === "state_lock_failed").length,
    concurrentUnavailableCount,
  );
  const concurrentStatus = checkpointStatus({ cwd: concurrentRepo, env: concurrentEnv });
  const concurrentStored = readStoredActivityForRepository(
    concurrentEnv.XDG_STATE_HOME,
    concurrentStatus.repository_hash,
  );
  assert.equal(concurrentStatus.activity_revision, concurrentAvailableCount);
  assert.equal(concurrentStored.activity_revision, concurrentAvailableCount);
  assert.equal(concurrentStored.seen_event_hashes.length, concurrentAvailableCount);
  assert.equal(
    new Set(concurrentStored.seen_event_hashes).size,
    concurrentAvailableCount,
  );
  pass("FX-CCG-007 concurrent persistence outcome is reconciled with available writes");

  const existingStateRepo = makeRepository("existing-state-write-failure");
  const existingStateEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "existing-state-write-failure-state"),
  };
  const existingStateActivity = recordCheckpointActivity({
    cwd: existingStateRepo,
    runtime: "claude",
    sessionId: "existing-state-session",
    eventId: "existing-state-event-one",
    signalKind: "file_mutation",
    env: existingStateEnv,
  });
  assert.equal(existingStateActivity.availability, "available");
  const existingStateFile = findStateFileForHash(
    existingStateEnv.XDG_STATE_HOME,
    existingStateActivity.repository_hash,
  );
  const existingStateWriteFailure = recordCheckpointActivity({
    cwd: existingStateRepo,
    runtime: "claude",
    sessionId: "existing-state-session",
    eventId: "existing-state-event-two",
    signalKind: "validation_run",
    env: existingStateEnv,
    faults: { write: true },
  });
  assert.equal(existingStateWriteFailure.availability, "unavailable");
  assert.notEqual(existingStateWriteFailure.checkpoint_state, "clean");
  assert.equal(
    JSON.parse(fs.readFileSync(existingStateFile, "utf8"))
      .unresolved_epochs[0].activity_revision,
    1,
  );
  assert.equal(
    fs.existsSync(path.join(existingStateRepo, ".oh-my-ai", "state", "context-checkpoint-state.json")),
    false,
  );
  pass("FX-CCG-007 기존 State write 실패는 Repo fallback으로 split-brain을 만들지 않음");

  const sessionScopeRepo = makeRepository("session-scope");
  const sessionScopeEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "session-scope-state"),
  };
  const sessionA = recordCheckpointActivity({
    cwd: sessionScopeRepo,
    runtime: "claude",
    sessionId: "scope-session-a",
    eventId: "scope-event-a",
    signalKind: "file_mutation",
    env: sessionScopeEnv,
  });
  const sessionB = recordCheckpointActivity({
    cwd: sessionScopeRepo,
    runtime: "claude",
    sessionId: "scope-session-b",
    eventId: "scope-event-b",
    signalKind: "validation_run",
    env: sessionScopeEnv,
  });
  assert.notEqual(sessionA.epoch_id, sessionB.epoch_id);
  assert.notEqual(sessionA.session_hash, sessionB.session_hash);
  assert.equal(sessionB.unresolved_count, 2);
  assert.deepEqual(
    sessionB.unresolved_epochs.map(epoch => epoch.activity_revision),
    [1, 1],
  );
  assert.deepEqual(
    sessionB.unresolved_epochs.map(epoch => epoch.activity_signal_kinds),
    [["file_mutation"], ["validation_run"]],
  );
  const multiSessionStatus = checkpointStatus({
    cwd: sessionScopeRepo,
    env: sessionScopeEnv,
  });
  assert.equal(multiSessionStatus.epoch_id, null);
  assert.equal(multiSessionStatus.session_hash, null);

  const sessionCNotification = notifyUnresolvedCheckpoint({
    cwd: sessionScopeRepo,
    runtime: "claude",
    sessionId: "scope-session-c",
    boundaryKind: "SessionStart",
    env: sessionScopeEnv,
  });
  assert.equal(sessionCNotification.notify, true);
  assert.equal(sessionCNotification.prior_unresolved_count, 2);
  const sessionCSuppressed = notifyUnresolvedCheckpoint({
    cwd: sessionScopeRepo,
    runtime: "claude",
    sessionId: "scope-session-c",
    boundaryKind: "SessionStart",
    env: sessionScopeEnv,
  });
  assert.equal(sessionCSuppressed.notify, false);
  const sessionANotification = notifyUnresolvedCheckpoint({
    cwd: sessionScopeRepo,
    runtime: "claude",
    sessionId: "scope-session-a",
    boundaryKind: "SessionStart",
    env: sessionScopeEnv,
  });
  assert.equal(sessionANotification.notify, true);
  assert.equal(sessionANotification.prior_unresolved_count, 1);

  const ambiguousResolution = resolveCheckpoint({
    cwd: sessionScopeRepo,
    resolution: "no_update",
    env: sessionScopeEnv,
  });
  assert.equal(ambiguousResolution.availability, "unavailable");
  assert.equal(ambiguousResolution.reason_code, "multiple_unresolved_checkpoints");
  assert.equal(checkpointStatus({ cwd: sessionScopeRepo, env: sessionScopeEnv }).unresolved_count, 2);

  const resolvedACli = runEntry(
    sessionScopeRepo,
    sessionScopeEnv,
    [
      "context-checkpoint",
      "resolve",
      "no-update",
      "--epoch",
      sessionA.epoch_id,
      "--json",
    ],
  );
  assert.equal(resolvedACli.status, 0);
  const resolvedA = JSON.parse(resolvedACli.stdout);
  assert.equal(resolvedA.availability, "available");
  assert.equal(resolvedA.resolution, "no_update");
  assert.equal(resolvedA.unresolved_count, 1);
  assert.equal(resolvedA.unresolved_epochs[0].epoch_id, sessionB.epoch_id);
  pass("FX-CCG-006 Session source Epoch와 one-time 진단 및 resolve 격리");

  const concurrentSessionRepo = makeRepository("concurrent-session-scope");
  const concurrentSessionEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "concurrent-session-scope-state"),
  };
  const concurrentSessions = await Promise.all([
    runEntryAsync(
      concurrentSessionRepo,
      concurrentSessionEnv,
      ["hook", "claude", "PostToolUse"],
      {
        session_id: "concurrent-scope-a",
        cwd: concurrentSessionRepo,
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_input: { file_path: path.join(concurrentSessionRepo, "a.txt"), content: "private" },
        tool_response: { success: true },
        tool_use_id: "concurrent-scope-event-a",
      },
    ),
    runEntryAsync(
      concurrentSessionRepo,
      concurrentSessionEnv,
      ["hook", "claude", "PostToolUse"],
      {
        session_id: "concurrent-scope-b",
        cwd: concurrentSessionRepo,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "make test-context-checkpoint-fixtures" },
        tool_response: { stdout: "private", stderr: "" },
        tool_use_id: "concurrent-scope-event-b",
      },
    ),
  ]);
  const concurrentSessionOutcomes = concurrentSessions.map((result, index) => classifyChildOutcome(
    result,
    `session-scope-child-${index}`,
  ));
  assert.ok(concurrentSessionOutcomes.every(outcome => outcome.kind === "available"));
  const concurrentSessionStatus = checkpointStatus({
    cwd: concurrentSessionRepo,
    env: concurrentSessionEnv,
  });
  assert.equal(concurrentSessionStatus.unresolved_count, 2);
  assert.deepEqual(
    concurrentSessionStatus.unresolved_epochs.map(epoch => epoch.activity_revision),
    [1, 1],
  );
  pass("FX-CCG-007 독립 Process의 동시 Session Activity를 source Epoch별 직렬화");

  const migrationRepo = makeRepository("schema-v1-migration");
  const migrationEnv = {
    ...fixtureEnv,
    XDG_STATE_HOME: path.join(sandbox, "schema-v1-migration-state"),
  };
  const migrationActivity = recordCheckpointActivity({
    cwd: migrationRepo,
    runtime: "claude",
    sessionId: "migration-session",
    eventId: "migration-event-one",
    signalKind: "file_mutation",
    env: migrationEnv,
  });
  const migrationStateFile = findStateFileForHash(
    migrationEnv.XDG_STATE_HOME,
    migrationActivity.repository_hash,
  );
  const migrationV2 = JSON.parse(fs.readFileSync(migrationStateFile, "utf8"));
  const migrationEpoch = migrationV2.unresolved_epochs[0];
  fs.writeFileSync(migrationStateFile, `${JSON.stringify({
    schema_version: 1,
    repository_hash: migrationV2.repository_hash,
    worktree_hash: migrationV2.worktree_hash,
    runtime: migrationEpoch.runtime,
    session_hash: migrationEpoch.session_hash,
    epoch_id: migrationEpoch.epoch_id,
    activity_signal_kinds: migrationEpoch.activity_signal_kinds,
    activity_revision: migrationEpoch.activity_revision,
    seen_event_hashes: migrationEpoch.seen_event_hashes,
    first_activity_at: migrationEpoch.first_activity_at,
    last_activity_at: migrationEpoch.last_activity_at,
    checkpoint_state: "review_needed",
    last_notified_boundary: null,
    last_notified_revision: null,
    last_notified_at: null,
    resolution: null,
    resolved_at: null,
    promotion_source_ref: null,
    availability: "available",
    created_at: migrationV2.created_at,
  }, null, 2)}\n`, "utf8");
  const migratedStatus = checkpointStatus({ cwd: migrationRepo, env: migrationEnv });
  assert.equal(migratedStatus.schema_version, 2);
  assert.equal(migratedStatus.unresolved_count, 1);
  assert.equal(migratedStatus.unresolved_epochs[0].epoch_id, migrationEpoch.epoch_id);
  assert.equal(JSON.parse(fs.readFileSync(migrationStateFile, "utf8")).schema_version, 1);
  const migratedActivity = recordCheckpointActivity({
    cwd: migrationRepo,
    runtime: "claude",
    sessionId: "migration-session",
    eventId: "migration-event-two",
    signalKind: "validation_run",
    env: migrationEnv,
  });
  assert.equal(migratedActivity.activity_revision, 2);
  assert.equal(JSON.parse(fs.readFileSync(migrationStateFile, "utf8")).schema_version, 2);
  pass("FX-CCG-007 schema v1은 조회 시 보존하고 다음 mutation에서 v2로 전환");

  const unsupported = recordCheckpointActivity({
    cwd: lifecycle,
    runtime: "unsupported-runtime",
    sessionId: "unsupported-session",
    eventId: "unsupported-event",
    signalKind: "file_mutation",
    env: lifecycleEnv,
  });
  assert.equal(unsupported.availability, "unavailable");
  assert.equal(unsupported.manual_checkpoint_required, true);
  pass("FX-CCG-013 미지원 Runtime은 Manual fallback");

  const handoff = checkpointHandoffPreflight({ cwd: lifecycle, env: lifecycleEnv });
  assert.equal(handoff.allow_handoff, true);
  assert.equal(handoff.hard_block, false);
  assert.equal(handoff.context_checkpoint, "review_needed / unresolved");
  const handoffCli = runEntry(
    lifecycle,
    lifecycleEnv,
    ["context-checkpoint", "handoff-preflight", "--json"],
  );
  assert.equal(handoffCli.status, 0);
  assert.deepEqual(JSON.parse(handoffCli.stdout), handoff);
  pass("FX-CCG-014 Manual Handoff는 허용하며 unresolved truth 보존");

  const statusCli = runEntry(lifecycle, lifecycleEnv, ["context-checkpoint", "status", "--json"]);
  assert.equal(statusCli.status, 0);
  assert.equal(JSON.parse(statusCli.stdout).checkpoint_state, "review_needed");
  const resolveCli = runEntry(lifecycle, lifecycleEnv, [
    "context-checkpoint",
    "resolve",
    "checkpointed",
    "--promotion-source",
    "context-checkpoint-fixture",
    "--json",
  ]);
  assert.equal(resolveCli.status, 0);
  assert.equal(JSON.parse(resolveCli.stdout).resolution, "checkpointed");

  const storedLifecycleState = allFiles(lifecycleEnv.XDG_STATE_HOME)
    .filter(file => file.endsWith(".json"))
    .map(file => fs.readFileSync(file, "utf8"))
    .join("\n");
  for (const forbidden of [
    "/private/transcript/must-not-be-stored.jsonl",
    "prompt and file content must not be stored",
    path.join(lifecycle, "src", "secret-file.txt"),
  ]) {
    assert.equal(storedLifecycleState.includes(forbidden), false, `lifecycle state leaked ${forbidden}`);
  }

  const managedSettings = JSON.parse(
    fs.readFileSync(path.join(productRoot, "claude", "settings.json"), "utf8"),
  );
  // RPL-389: AskUserQuestion matcher는 결정 로그 대기 큐 기록용 의도된 PostToolUse 항목이므로 activity 집계에서 분리해 검증한다.
  const activityHooks = managedSettings.hooks.PostToolUse
    .filter(group => group.matcher !== "Skill" && group.matcher !== "AskUserQuestion")
    .flatMap(group => group.hooks);
  assert.equal(activityHooks.length, 1);
  assert.match(activityHooks[0].command, /hook claude PostToolUse/);
  const decisionQueueGroups = managedSettings.hooks.PostToolUse.filter(group => group.matcher === "AskUserQuestion");
  assert.equal(decisionQueueGroups.length, 1);
  assert.equal(decisionQueueGroups[0].hooks.length, 1);
  assert.match(decisionQueueGroups[0].hooks[0].command, /hook claude PostToolUse/);
  assert.equal(managedSettings.hooks.SessionEnd.length, 1);
  assert.match(managedSettings.hooks.SessionEnd[0].hooks[0].command, /hook claude SessionEnd/);
} finally {
  for (const directory of cleanup.reverse()) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup for isolated fixture directories only.
    }
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
}

// RPL-120: 상위 폴더(Git 저장소 아님)에서 SessionStart가 오면 깊이 1 하위 저장소의 저장된 상태를 읽기 전용으로 안내한다.
{
  const parentSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-parent-dir."));
  try {
  const parentXdg = path.join(parentSandbox, "xdg");
  const parentEnv = { ...process.env, XDG_STATE_HOME: parentXdg };
  const makeDir = (directory) => {
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  };
  const makeChildRepo = (parent, name) => {
    const directory = makeDir(path.join(parent, name));
    runGit(directory, ["init", "-q"]);
    runGit(directory, ["config", "user.email", "fixture@example.invalid"]);
    runGit(directory, ["config", "user.name", "Fixture"]);
    fs.writeFileSync(path.join(directory, "README.md"), `${name}\n`, "utf8");
    runGit(directory, ["add", "README.md"]);
    runGit(directory, ["commit", "-qm", "fixture"]);
    return directory;
  };
  const markUnresolved = (repo, sessionId) => {
    const result = runEntry(repo, parentEnv, ["hook", "claude", "PostToolUse"], {
      session_id: sessionId,
      cwd: repo,
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_use_id: `${path.basename(repo)}-${sessionId}`,
      tool_input: {},
    });
    assert.equal(result.status, 0, result.stderr);
  };
  const sessionStartFrom = (cwd) => {
    const result = runEntry(cwd, parentEnv, ["hook", "claude", "SessionStart"], {
      session_id: "parent-dir-new-session",
      cwd,
      hook_event_name: "SessionStart",
      source: "startup",
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).systemMessage;
  };
  const snapshotFiles = (root) => {
    const map = new Map();
    // Other SessionStart hooks write their own logs under the same XDG root; only checkpoint state matters here.
    for (const file of allFiles(root).filter(candidate => candidate.includes("context-checkpoint"))) {
      map.set(file, fs.readFileSync(file, "utf8"));
    }
    return map;
  };

  // 0개: 저장된 상태가 없으면 기존 unavailable 안내를 그대로 유지한다.
  const emptyParent = makeDir(path.join(parentSandbox, "zero"));
  makeChildRepo(emptyParent, "plain");
  assert.match(sessionStartFrom(emptyParent), /availability: unavailable \(worktree_identity_unavailable\)/);
  pass("RPL-120 0개: 저장된 상태가 없으면 unavailable 안내 유지");

  // 1개: 그 저장소 이름과 상태를 기존 안내 문구로 보여 주고, 상태 파일은 건드리지 않는다.
  const oneParent = makeDir(path.join(parentSandbox, "one"));
  const alpha = makeChildRepo(oneParent, "alpha");
  makeChildRepo(oneParent, "beta");
  markUnresolved(alpha, "prior-session");
  const beforeOne = snapshotFiles(parentXdg);
  const oneMessage = sessionStartFrom(oneParent);
  assert.doesNotMatch(oneMessage, /availability: unavailable/);
  assert.match(oneMessage, /하위 저장소: alpha/);
  assert.match(oneMessage, /미해결 Context Checkpoint: 1개/);
  assert.deepEqual(snapshotFiles(parentXdg), beforeOne, "read-only lookup must not write state");
  pass("RPL-120 1개: 하위 저장소 1개의 상태를 기존 안내로 보여 주고 읽기 전용으로 둠");

  // 여럿: 고르지 않고 목록만 보여 준다.
  const manyParent = makeDir(path.join(parentSandbox, "many"));
  markUnresolved(makeChildRepo(manyParent, "gamma"), "prior-session");
  markUnresolved(makeChildRepo(manyParent, "delta"), "prior-session");
  makeChildRepo(manyParent, "epsilon");
  const manyMessage = sessionStartFrom(manyParent);
  assert.match(manyMessage, /gamma/);
  assert.match(manyMessage, /delta/);
  assert.doesNotMatch(manyMessage, /하위 저장소: /);
  pass("RPL-120 여럿: 하위 저장소 목록만 보여 주고 하나를 고르지 않음");

  // 상한 초과: 앞 50개 폴더 밖의 저장소는 보지 않으므로 unavailable 유지.
  const capParent = makeDir(path.join(parentSandbox, "cap"));
  for (let index = 0; index < 50; index += 1) {
    // The cap counts folders with a .git marker (RPL-120 review), so the decoys carry one.
    makeDir(path.join(capParent, `a${String(index).padStart(2, "0")}`, ".git"));
  }
  markUnresolved(makeChildRepo(capParent, "zz"), "prior-session");
  assert.match(sessionStartFrom(capParent), /availability: unavailable \(worktree_identity_unavailable\)/);
  pass("RPL-120 상한 초과: 하위 폴더 50개를 넘으면 보지 않고 unavailable 유지");

  // 심볼릭 링크는 따라가지 않는다.
  const linkParent = makeDir(path.join(parentSandbox, "link"));
  fs.symlinkSync(alpha, path.join(linkParent, "linked-alpha"));
  assert.match(sessionStartFrom(linkParent), /availability: unavailable \(worktree_identity_unavailable\)/);
  pass("RPL-120 심볼릭 링크: 따라가지 않음");

  // Git 저장소 안에서 시작하면 기존 동작 그대로 (하위 저장소 문구 없음).
  const insideMessage = sessionStartFrom(alpha);
  assert.match(insideMessage, /미해결 Context Checkpoint: 1개/);
  assert.doesNotMatch(insideMessage, /하위 저장소/);
  pass("RPL-120 Git 저장소 안: 기존 동작 유지");
  } finally {
    fs.rmSync(parentSandbox, { recursive: true, force: true });
  }
}

// RPL-120 follow-up (review MAJOR-1, MINOR-1..3): count unverified child repositories, other-runtime notices, name sanitizing, ancestor .git guard.
{
  const followSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-parent-followup."));
  try {
    const followXdg = path.join(followSandbox, "xdg");
    const followEnv = { ...process.env, XDG_STATE_HOME: followXdg };
    const makeDir = (directory) => {
      fs.mkdirSync(directory, { recursive: true });
      return directory;
    };
    const initRepo = (parent, name) => {
      const directory = makeDir(path.join(parent, name));
      runGit(directory, ["init", "-q"]);
      return directory;
    };
    const makeChildRepo = (parent, name) => {
      const directory = initRepo(parent, name);
      runGit(directory, ["config", "user.email", "fixture@example.invalid"]);
      runGit(directory, ["config", "user.name", "Fixture"]);
      fs.writeFileSync(path.join(directory, "README.md"), `${name}\n`, "utf8");
      runGit(directory, ["add", "README.md"]);
      runGit(directory, ["commit", "-qm", "fixture"]);
      return directory;
    };
    const markUnresolved = (repo, runtime) => {
      const hookName = runtime === "codex" ? "codex" : "claude";
      const result = runEntry(repo, followEnv, ["hook", hookName, "PostToolUse"], {
        session_id: `${runtime}-follow-session`,
        cwd: repo,
        hook_event_name: "PostToolUse",
        tool_name: runtime === "codex" ? "apply_patch" : "Edit",
        tool_use_id: `${path.basename(repo)}-${runtime}-follow`,
        tool_input: {},
      });
      assert.equal(result.status, 0, result.stderr);
    };
    const markClean = (repo) => {
      markUnresolved(repo, "claude");
      const result = runEntry(repo, followEnv, ["context-checkpoint", "resolve", "no-update", "--json"]);
      assert.equal(result.status, 0, result.stderr || result.stdout);
    };
    const sessionStartFrom = (cwd, runtime = "claude") => {
      const result = runEntry(cwd, followEnv, ["hook", runtime, "SessionStart"], {
        session_id: `${runtime}-follow-new-session`,
        cwd,
        hook_event_name: "SessionStart",
        source: "startup",
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout).systemMessage || "";
    };

    // MAJOR-1 A: 상한 50개는 .git이 있는 폴더 기준. 앞에 정리된 저장소 1개, 51번째 .git 폴더에 미해결 저장소.
    const overflowParent = makeDir(path.join(followSandbox, "overflow"));
    markClean(makeChildRepo(overflowParent, "a-clean"));
    for (let index = 0; index < 49; index += 1) {
      initRepo(overflowParent, `b${String(index).padStart(2, "0")}`);
    }
    markUnresolved(makeChildRepo(overflowParent, "z-unresolved"), "claude");
    const overflowMessage = sessionStartFrom(overflowParent);
    assert.match(overflowMessage, /하위 저장소: a-clean/);
    assert.match(overflowMessage, /확인하지 못한 하위 저장소 1개/);
    pass("RPL-120 follow-up A: 상한 밖 미해결 저장소를 침묵하지 않고 확인하지 못한 개수로 표시");

    // MAJOR-1 B: 정리된 저장소 1개와 .git이 깨진 저장소 1개.
    const brokenParent = makeDir(path.join(followSandbox, "broken"));
    markClean(makeChildRepo(brokenParent, "alpha"));
    makeDir(path.join(brokenParent, "broken-git", ".git"));
    const brokenMessage = sessionStartFrom(brokenParent);
    assert.match(brokenMessage, /하위 저장소: alpha/);
    assert.match(brokenMessage, /확인하지 못한 하위 저장소 1개/);
    pass("RPL-120 follow-up B: 깨진 .git 저장소를 확인 실패로 세고 침묵하지 않음");

    // MAJOR-1 0개 + 실패: 저장된 상태를 못 찾으면 기존 unavailable 안내 유지.
    const onlyBrokenParent = makeDir(path.join(followSandbox, "only-broken"));
    makeDir(path.join(onlyBrokenParent, "broken-git", ".git"));
    assert.match(sessionStartFrom(onlyBrokenParent), /availability: unavailable \(worktree_identity_unavailable\)/);
    pass("RPL-120 follow-up: 상태를 하나도 못 찾고 실패가 있으면 unavailable 유지");

    // MINOR-1: 이 런타임 기록은 없고 다른 런타임 미해결만 있으면 한 줄로 알린다.
    const otherParent = makeDir(path.join(followSandbox, "other-runtime"));
    markUnresolved(makeChildRepo(otherParent, "codex-only"), "codex");
    const otherMessage = sessionStartFrom(otherParent, "claude");
    assert.match(otherMessage, /다른 런타임의 미해결 Context Checkpoint: 1개/);
    pass("RPL-120 follow-up MINOR-1: 다른 런타임의 미해결 개수를 한 줄로 알림");

    // MINOR-2: 폴더 이름의 제어 문자는 치환하고 80자로 제한한다.
    const nameParent = makeDir(path.join(followSandbox, "names"));
    markUnresolved(makeChildRepo(nameParent, "bad\u0001name"), "claude");
    markUnresolved(makeChildRepo(nameParent, `${"y".repeat(100)}`), "claude");
    const nameMessage = sessionStartFrom(nameParent);
    assert.doesNotMatch(nameMessage, /\u0001/);
    assert.match(nameMessage, /bad name/);
    assert.doesNotMatch(nameMessage, new RegExp("y".repeat(81)));
    pass("RPL-120 follow-up MINOR-2: 제어 문자 치환과 이름 80자 제한");

    // MINOR-3: 시작 폴더 자체에 .git이 있으면(git 실패) 하위 폴더 조회로 넘어가지 않는다.
    const brokenTop = makeDir(path.join(followSandbox, "broken-top"));
    makeDir(path.join(brokenTop, ".git"));
    markClean(makeChildRepo(brokenTop, "alpha"));
    const brokenTopMessage = sessionStartFrom(brokenTop);
    assert.match(brokenTopMessage, /availability: unavailable \(worktree_identity_unavailable\)/);
    assert.doesNotMatch(brokenTopMessage, /하위 저장소/);
    pass("RPL-120 follow-up MINOR-3: 시작 폴더나 위에 .git이 있으면 하위 조회 없이 기존 안내");

    // Codex 상위 폴더 사례: 자기 런타임 기록을 읽고, 다른 런타임 기록은 한 줄로 알림.
    const codexParent = makeDir(path.join(followSandbox, "codex-parent"));
    markUnresolved(makeChildRepo(codexParent, "codex-alpha"), "codex");
    const codexMessage = sessionStartFrom(codexParent, "codex");
    assert.match(codexMessage, /하위 저장소: codex-alpha/);
    assert.match(codexMessage, /미해결 Context Checkpoint: 1개/);
    pass("RPL-120 follow-up Codex: 상위 폴더에서 자기 런타임 상태를 안내");
  } finally {
    fs.rmSync(followSandbox, { recursive: true, force: true });
  }
}

// 동기 실행 구간에서만 Date.now와 Atomics.wait를 가상 시계로 바꾼다. 실제로 잠들지 않는다.
function withVirtualLockClock(onWait, run) {
  const realNow = Date.now;
  const realWait = Atomics.wait;
  const startedAt = realNow();
  let elapsedMs = 0;
  Date.now = () => startedAt + elapsedMs;
  Atomics.wait = (_array, _index, _value, timeout) => {
    elapsedMs += timeout;
    onWait(elapsedMs);
    return "timed-out";
  };
  try {
    const result = run();
    return { result, elapsedMs };
  } finally {
    Date.now = realNow;
    Atomics.wait = realWait;
  }
}

function makeRepository(name) {
  const directory = path.join(sandbox, name);
  fs.mkdirSync(directory, { recursive: true });
  runGit(directory, ["init", "-q"]);
  runGit(directory, ["config", "user.email", "fixture@example.invalid"]);
  runGit(directory, ["config", "user.name", "Fixture"]);
  fs.writeFileSync(path.join(directory, "README.md"), `${name}\n`, "utf8");
  runGit(directory, ["add", "README.md"]);
  runGit(directory, ["commit", "-qm", "fixture"]);
  return directory;
}

function makeLinkedWorktree(repository) {
  const directory = path.join(sandbox, "linked-worktree");
  runGit(repository, ["worktree", "add", "-q", "-b", "fixture-linked", directory]);
  cleanup.push(directory);
  return directory;
}

function currentEvidence(cwd, baseRef = "refs/remotes/origin/master") {
  const value = (...args) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
  return { base: value("rev-parse", baseRef), head: value("rev-parse", "HEAD"), tree: value("rev-parse", "HEAD^{tree}") };
}
function runGit(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function runEntry(cwd, env, args, payload) {
  return spawnSync(process.execPath, [publicEntry, ...args], {
    cwd,
    env,
    input: payload === undefined
      ? ""
      : typeof payload === "string"
        ? payload
        : JSON.stringify(payload),
    encoding: "utf8",
  });
}

function runEntryAsync(cwd, env, args, payload) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [publicEntry, ...args], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        pid: null,
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        spawnError: error,
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let spawnError = null;
    let exitCode = null;
    let exitSignal = null;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve({
        pid: child.pid ?? null,
        code: exitCode,
        signal: exitSignal,
        stdout,
        stderr,
        spawnError,
      });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => { spawnError = error; });
    child.on("close", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      settle();
    });
    try {
      child.stdin.end(JSON.stringify(payload));
    } catch (error) {
      spawnError = error;
      try { child.kill(); } catch { /* close event carries the final evidence */ }
    }
  });
}

function classifyChildOutcome(result, label) {
  const evidence = childEvidence(result);
  assert.ok(result && typeof result === "object", `${label}: missing child result; ${evidence}`);
  assert.equal(
    typeof result.pid === "number" && result.pid > 0,
    true,
    `${label}: missing PID; ${evidence}`,
  );
  assert.equal(result.code, 0, `${label}: non-zero exit; ${evidence}`);
  assert.equal(result.signal, null, `${label}: unexpected signal; ${evidence}`);
  assert.equal(result.spawnError, null, `${label}: spawn error; ${evidence}`);
  assert.equal(result.stderr, "", `${label}: unexpected stderr; ${evidence}`);
  assert.equal(typeof result.stdout, "string", `${label}: invalid stdout; ${evidence}`);

  if (result.stdout === "") {
    return { kind: "available", availability: "available", reason_code: null };
  }

  let diagnostic;
  try {
    diagnostic = JSON.parse(result.stdout);
  } catch {
    assert.fail(`${label}: invalid stdout diagnostic; ${evidence}`);
  }
  assert.ok(
    diagnostic && typeof diagnostic === "object" && !Array.isArray(diagnostic),
    `${label}: stdout diagnostic is not an object; ${evidence}`,
  );
  assert.deepEqual(
    Object.keys(diagnostic).sort(),
    ["systemMessage"],
    `${label}: unknown stdout diagnostic fields; ${evidence}`,
  );
  assert.equal(
    typeof diagnostic.systemMessage === "string",
    true,
    `${label}: diagnostic message missing; ${evidence}`,
  );
  assert.equal(
    diagnostic.systemMessage.includes("availability: unavailable (state_lock_failed)"),
    true,
    `${label}: unknown unavailable reason; ${evidence}`,
  );
  assert.equal(
    diagnostic.systemMessage.includes("Manual Context Checkpoint"),
    true,
    `${label}: manual checkpoint guidance missing; ${evidence}`,
  );
  return {
    kind: "unavailable",
    availability: "unavailable",
    reason_code: "state_lock_failed",
    diagnostic,
  };
}

function childLabel(index, payload) {
  return `child index=${index} tool_use_id=${String(payload?.tool_use_id || "unknown")}`;
}

function childEvidence(result) {
  const spawnError = result?.spawnError;
  return JSON.stringify({
    pid: typeof result?.pid === "number" ? result.pid : null,
    exit_code: result?.code ?? null,
    signal: result?.signal ?? null,
    stdout_bytes: typeof result?.stdout === "string" ? Buffer.byteLength(result.stdout) : null,
    stderr_bytes: typeof result?.stderr === "string" ? Buffer.byteLength(result.stderr) : null,
    spawn_error: spawnError
      ? { name: spawnError.name || "Error", code: spawnError.code || null }
      : null,
  });
}

function readStoredActivityForRepository(root, repositoryHash) {
  const files = allFiles(root)
    .filter(file => file.includes(repositoryHash) && file.endsWith(".json"));
  assert.equal(files.length <= 1, true, "unexpected multiple state files for repository");
  return files.length === 0
    ? { activity_revision: 0, seen_event_hashes: [] }
    : readStoredActivityState(files[0]);
}

function readStoredActivityState(stateFile) {
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(Array.isArray(state.unresolved_epochs), true, "stored state epochs missing");
  assert.equal(state.unresolved_epochs.length, 1, "expected one stored activity epoch");
  const epoch = state.unresolved_epochs[0];
  return {
    activity_revision: epoch.activity_revision,
    seen_event_hashes: [...epoch.seen_event_hashes],
  };
}


function findStateFileForHash(root, repositoryHash) {
  const file = allFiles(root).find(candidate => candidate.includes(repositoryHash) && candidate.endsWith(".json"));
  assert.ok(file, `missing state for ${repositoryHash}`);
  return file;
}

function allFiles(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name));
}

function pass(label) {
  process.stdout.write(`passed: ${label}\n`);
}
