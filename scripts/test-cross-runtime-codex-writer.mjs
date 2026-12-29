#!/usr/bin/env node
// Writer-mode contract tests. Uses real git repositories and a stub Codex (fake-codex.mjs);
// no real Codex binary is needed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main } from "./cross-runtime-codex-run.mjs";
import { runCodexReadOnly, runCodexRequest, runCodexWriter, ownerApprovalDigest, releaseWriterLock,
  writerGitGuard } from "./lib/cross-runtime-codex-runner.mjs";
import * as runner from "./lib/cross-runtime-codex-runner.mjs";
import { recordFailure } from "./lib/failure-ledger.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "writer-tests-"));
const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const node = fs.realpathSync.native(process.execPath);
const thread = "00000000-0000-0000-0000-000000000001";
const taskId = "RPL-TEST-1";
let count = 0;
let seq = 0;

// Trusted dispatcher inputs (RPL-224). The execution policy lives in an isolated XDG dir; content null = no file.
const tuple = effort => ({ provider: "openai", model: "test-model", effort, mode: "standard" });
function activePolicy(overrides = {}) {
  return { schema_version: 1, policy_version: "test-v1", previous_version: null, status: "ACTIVE",
    approved_by: "test-owner", approved_at: "2026-12-04T00:00:00Z",
    models: [{ provider: "openai", family: "test-family", version: "1", id: "test-model", enabled: true,
      efforts: { low: true, medium: true, high: true, xhigh: false, max: false },
      modes: { standard: true, fast: false } }],
    roles: { reader: { allowed: [tuple("low")], default: [] }, writer: { allowed: [tuple("low")], default: [] } },
    ...overrides };
}
const runtimeEvidence = () => ({ openai: { models: ["test-model"], efforts: ["low", "medium", "high"],
  modes: ["standard"], by_model: { "test-model": { efforts: ["low", "medium", "high"], modes: ["standard"] } } } });
function policyFixture(dir, content = activePolicy()) {
  const xdg = fs.mkdtempSync(path.join(dir, "xdg-"));
  fs.mkdirSync(path.join(xdg, "oh-my-ai"));
  if (content !== null) {
    fs.writeFileSync(path.join(xdg, "oh-my-ai", "model-policy.json"),
      typeof content === "string" ? content : JSON.stringify(content));
  }
  return xdg;
}

async function test(name, fn) {
  try { await fn(); count++; } catch (error) { error.message = `${name}: ${error.message}`; throw error; }
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// A real main checkout with one linked worktree (wt) and a bare remote for push probes.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(root, "repo-"));
  const main = path.join(dir, "main");
  fs.mkdirSync(path.join(main, "src"), { recursive: true });
  fs.mkdirSync(path.join(main, "docs"), { recursive: true });
  fs.writeFileSync(path.join(main, "src", "a.txt"), "a\n");
  fs.writeFileSync(path.join(main, "docs", "readme.md"), "readme\n");
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.name", "writer-test");
  git(main, "config", "user.email", "writer-test@example.invalid");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  const wt = path.join(dir, "wt");
  git(main, "worktree", "add", "-q", "-b", `writer-${++seq}`, wt);
  const remote = path.join(dir, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(main, "remote", "add", "origin", remote);
  return { main, wt, remote, dir };
}

const digestOf = approval => ownerApprovalDigest(approval);

function fixture({ scenario = "ok", extraEnv = {}, killTree, now } = {}) {
  const repo = makeRepo();
  const revision = git(repo.wt, "rev-parse", "HEAD");
  const ownerApproval = { taskId, worktreePath: repo.wt, revision, scope: ["src/"] };
  const home = fs.mkdtempSync(path.join(root, "home-"));
  fs.copyFileSync(new URL("../AGENTS.md", import.meta.url), path.join(home, "AGENTS.md"));
  const stateRoot = fs.mkdtempSync(path.join(root, "state-"));
  const record = path.join(root, `record-${++seq}.json`);
  const state = { scenario };
  const calls = [];
  const env = { ...process.env, CODEX_HOME: home, XDG_CONFIG_HOME: policyFixture(root) };
  const shim = (exe, args, options) => {
    calls.push({ exe, args, options });
    if (exe !== node) return spawn(exe, args, options);
    return spawn(process.execPath, [fake, ...args], { ...options,
      env: { ...options.env, FAKE_CODEX_SCENARIO: state.scenario, FAKE_CODEX_RECORD: record,
        FAKE_CODEX_PUSH_REMOTE: repo.remote, ...extraEnv } });
  };
  const defaultKill = async ({ child }) => { try { child.kill("SIGKILL"); } catch {} return true; };
  const writerLease = { taskId, attemptId: "attempt-1", worktreePath: repo.wt, ownerApproval,
    ownerApprovalRef: digestOf(ownerApproval) };
  const request = { writerLease, mode: "NEW", model: "test-model", effort: "low",
    promptText: "private prompt marker", timeoutMs: 5000, usageCeilingPercent: 80, configuredExecutablePath: node };
  const deps = { spawn: shim, env, codexHome: home, tmpDir: root, killTree: killTree || defaultKill, stateRoot,
    modelPolicyRole: "writer", runtimeCapabilities: runtimeEvidence(), ...(now ? { now } : {}) };
  const lockDir = path.join(stateRoot, "writer-locks");
  const taskLock = path.join(lockDir, `task-${taskId}.lock`);
  const worktreeLock = path.join(lockDir, `worktree-${createHash("sha256")
    .update(fs.realpathSync.native(repo.wt)).digest("hex")}.lock`);
  return { request, deps, repo, stateRoot, lockDir, taskLock, worktreeLock, record, calls, state };
}

// Re-sign the approval after a deliberate edit, so only the intended field is the difference.
function reApprove(f, patch = {}, leasePatch = {}) {
  const ownerApproval = { ...f.request.writerLease.ownerApproval, ...patch };
  f.request.writerLease = { ...f.request.writerLease, ownerApproval, ownerApprovalRef: digestOf(ownerApproval),
    ...leasePatch };
}

function retarget(f, dir) {
  reApprove(f, { worktreePath: dir }, { worktreePath: dir });
}

const run = f => runCodexWriter(f.request, f.deps);
const execArgs = f => JSON.parse(fs.readFileSync(f.record, "utf8")).argv;
const lockFiles = f => fs.existsSync(f.lockDir) ? fs.readdirSync(f.lockDir) : [];
const seedLock = (file, record) => { fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record)); };
const headOf = f => git(f.repo.wt, "rev-parse", "HEAD");

try {
  // A. Lease and Owner approval binding
  await test("missing or empty lease blocks before any spawn", async () => {
    const f = fixture();
    delete f.request.writerLease;
    assert.equal((await run(f)).code, "WRITER_LEASE_REQUIRED");
    for (const patch of [{ ownerApprovalRef: "" }, { ownerApprovalRef: "  " }, { attemptId: "" },
      { taskId: "../escape" }]) {
      const g = fixture();
      Object.assign(g.request.writerLease, patch);
      assert.equal((await run(g)).code, "WRITER_LEASE_REQUIRED", JSON.stringify(patch));
      assert.equal(g.calls.length, 0);
    }
  });
  await test("tampered approval scope fails the digest and never spawns", async () => {
    const f = fixture();
    f.request.writerLease.ownerApproval.scope = ["src/", "docs/"];
    assert.equal((await run(f)).code, "OWNER_APPROVAL_MISMATCH");
    assert.equal(f.calls.length, 0);
    assert.deepEqual(lockFiles(f), []);
  });
  await test("approval record that is internally inconsistent is invalid", async () => {
    for (const patch of [{ taskId: "OTHER-TASK" }, { scope: ["../escape/"] }, { scope: ["/abs/"] },
      { scope: ["src/", "."] }, { scope: [] }, { revision: "not-a-sha" }]) {
      const f = fixture();
      reApprove(f, patch);
      assert.equal((await run(f)).code, "OWNER_APPROVAL_INVALID", JSON.stringify(patch));
      assert.equal(f.calls.length, 0);
    }
  });
  await test("approval for another worktree is invalid", async () => {
    const f = fixture();
    reApprove(f, { worktreePath: f.repo.main });
    assert.equal((await run(f)).code, "OWNER_APPROVAL_INVALID");
    assert.equal(f.calls.length, 0);
  });
  await test("approval revision must equal the worktree HEAD at run time", async () => {
    const f = fixture();
    reApprove(f, { revision: "0".repeat(40) });
    const result = await run(f);
    assert.equal(result.code, "REVISION_MISMATCH");
    assert.equal(f.calls.length, 0);
    assert.deepEqual(lockFiles(f), []);
  });
  await test("digest does not depend on key order", async () => {
    assert.equal(ownerApprovalDigest({ a: 1, b: { y: 2, x: [3] } }), ownerApprovalDigest({ b: { x: [3], y: 2 }, a: 1 }));
  });

  // B. Worktree binding (linked worktree only, never main, never a subdirectory)
  await test("relative worktree path is invalid", async () => {
    const f = fixture();
    reApprove(f, { worktreePath: "relative/wt" }, { worktreePath: "relative/wt" });
    assert.equal((await run(f)).code, "WRITER_WORKTREE_INVALID");
    assert.equal(f.calls.length, 0);
  });
  await test("main checkout is rejected", async () => {
    const f = fixture();
    retarget(f, f.repo.main);
    assert.equal((await run(f)).code, "WRITER_WORKTREE_INVALID");
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.lockDir), false);
  });
  await test("subdirectory of a worktree is rejected", async () => {
    const f = fixture();
    retarget(f, path.join(f.repo.wt, "src"));
    assert.equal((await run(f)).code, "WRITER_WORKTREE_INVALID");
    assert.equal(f.calls.length, 0);
  });
  await test("non-git directory is rejected", async () => {
    const f = fixture();
    const plain = path.join(root, `plain-${++seq}`);
    fs.mkdirSync(plain);
    retarget(f, plain);
    assert.equal((await run(f)).code, "WRITER_WORKTREE_INVALID");
    assert.equal(f.calls.length, 0);
  });

  // C. Locks: task and worktree binding, no expiry, release only after confirmed exit
  await test("a second task cannot take a worktree another task holds", async () => {
    const f = fixture();
    const other = { taskId: "OTHER-TASK", attemptId: "other", worktree: fs.realpathSync.native(f.repo.wt) };
    seedLock(f.worktreeLock, other);
    const before = fs.readFileSync(f.worktreeLock, "utf8");
    assert.equal((await run(f)).code, "WRITER_WORKTREE_HELD");
    assert.equal(f.calls.length, 0);
    assert.equal(fs.readFileSync(f.worktreeLock, "utf8"), before);
    assert.equal(fs.existsSync(f.taskLock), false, "task lock created during the attempt must be rolled back");
  });
  await test("a task already bound to another worktree is refused", async () => {
    const f = fixture();
    seedLock(f.taskLock, { taskId, attemptId: "earlier", worktree: "/elsewhere" });
    const before = fs.readFileSync(f.taskLock, "utf8");
    assert.equal((await run(f)).code, "WRITER_TASK_BOUND_ELSEWHERE");
    assert.equal(f.calls.length, 0);
    assert.equal(fs.readFileSync(f.taskLock, "utf8"), before);
  });
  await test("a held lease is not released by the second caller", async () => {
    const f = fixture();
    const held = { taskId, attemptId: "other-attempt", worktree: fs.realpathSync.native(f.repo.wt) };
    seedLock(f.taskLock, held);
    seedLock(f.worktreeLock, held);
    assert.equal((await run(f)).code, "WRITER_LEASE_HELD");
    assert.equal(f.calls.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(f.taskLock, "utf8")).attemptId, "other-attempt");
    assert.equal(JSON.parse(fs.readFileSync(f.worktreeLock, "utf8")).attemptId, "other-attempt");
  });
  await test("a stale lock is never expired by elapsed time", async () => {
    const f = fixture({ now: () => Date.now() + 10 * 365 * 24 * 3600 * 1000 });
    const old = { taskId, attemptId: "crashed", worktree: fs.realpathSync.native(f.repo.wt), acquiredAt: 0 };
    seedLock(f.taskLock, old);
    seedLock(f.worktreeLock, old);
    assert.equal((await run(f)).code, "WRITER_LEASE_HELD");
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.taskLock), true);
  });
  await test("success releases both records and records pre and post HEAD", async () => {
    const f = fixture();
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    const revision = f.request.writerLease.ownerApproval.revision;
    assert.deepEqual(result.writer, { taskId, attemptId: "attempt-1", worktreePath: f.repo.wt,
      preHead: revision, postHead: revision });
    const argv = execArgs(f);
    assert.ok(argv.some((arg, i) => arg === "-s" && argv[i + 1] === "workspace-write"));
    assert.ok(argv.some((arg, i) => arg === "-C" && argv[i + 1] === f.repo.wt));
    assert.deepEqual(lockFiles(f), []);
    assert.doesNotMatch(JSON.stringify(result), /private prompt marker/);
  });
  await test("a timed-out run releases the lease when the process tree is confirmed", async () => {
    const f = fixture({ scenario: "hang" });
    f.request.timeoutMs = 300;
    const result = await run(f);
    assert.equal(result.code, "TIMEOUT");
    assert.equal(result.processTreeExitConfirmed, true);
    assert.deepEqual(lockFiles(f), []);
    assert.equal(result.writer.worktreePath, f.repo.wt);
  });
  await test("an unconfirmed process tree keeps both records and needs a decision, not time", async () => {
    const children = [];
    const killTree = async ({ child }) => {
      if (!child.spawnargs.includes("exec")) { try { child.kill("SIGKILL"); } catch {} return true; }
      children.push(child);
      return false;
    };
    const f = fixture({ scenario: "hang", killTree, now: () => Date.now() + 10 * 365 * 24 * 3600 * 1000 });
    f.request.timeoutMs = 300;
    try {
      const first = await run(f);
      assert.equal(first.status, "INDETERMINATE", JSON.stringify(first));
      assert.equal(first.code, "PROCESS_TREE_EXIT_UNCONFIRMED");
      assert.equal(lockFiles(f).length, 2, "both records must remain");
      const callsBefore = f.calls.length;
      reApprove(f, {}, { attemptId: "attempt-2" });
      assert.equal((await run(f)).code, "WRITER_LEASE_HELD");
      assert.equal(f.calls.length, callsBefore, "no spawn while the earlier tree is unconfirmed");
    } finally {
      for (const child of children) { try { child.kill("SIGKILL"); } catch {} }
    }
  });

  // D. Scope, dirty tree, push guard
  await test("preStartCheck false: Writer is blocked as OWNER_APPROVAL_CHANGED, codex never spawns, locks released", async () => {
    const f = fixture();
    let checked = 0;
    f.request.preStartCheck = async () => { checked += 1; return false; };
    const result = await run(f);
    assert.equal(checked, 1, "checked once, right before the Writer starts");
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.code, "OWNER_APPROVAL_CHANGED");
    assert.equal(f.calls.some(call => call.args.includes("exec")), false, "codex exec was not spawned");
    assert.deepEqual(lockFiles(f), []);
  });
  await test("preStartCheck throwing is treated as not approved (blocked, no spawn)", async () => {
    const f = fixture();
    f.request.preStartCheck = async () => { throw new Error("approval store unavailable"); };
    assert.equal((await run(f)).code, "OWNER_APPROVAL_CHANGED");
    assert.equal(f.calls.some(call => call.args.includes("exec")), false, "codex exec was not spawned");
    assert.deepEqual(lockFiles(f), []);
  });
  await test("preStartCheck true: the run proceeds as before", async () => {
    const f = fixture();
    f.request.preStartCheck = async () => true;
    assert.equal((await run(f)).status, "SUCCEEDED");
    assert.deepEqual(lockFiles(f), []);
  });
  await test("a dirty worktree is refused before spawn and leaves no record behind", async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.repo.wt, "src", "untracked.txt"), "x\n");
    assert.equal((await run(f)).code, "WRITER_WORKTREE_DIRTY");
    assert.equal(f.calls.length, 0);
    assert.deepEqual(lockFiles(f), []);
  });
  await test("an in-scope commit by Codex is accepted", async () => {
    const f = fixture({ scenario: "edit_in_scope" });
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.notEqual(result.writer.postHead, result.writer.preHead);
    assert.equal(result.writer.postHead, headOf(f));
    assert.deepEqual(lockFiles(f), []);
  });
  for (const [scenario, file] of [["edit_out_of_scope_worktree", "docs/readme.md"],
    ["edit_out_of_scope_commit", "docs/x.md"], ["edit_out_of_scope_staged", "docs/y.md"],
    ["edit_out_of_scope_untracked", "docs/z.md"]]) {
    await test(`out-of-scope change is refused after the run (${scenario})`, async () => {
      const f = fixture({ scenario });
      const result = await run(f);
      assert.equal(result.status, "FAILED", JSON.stringify(result));
      assert.equal(result.code, "WRITER_SCOPE_VIOLATION");
      assert.ok(result.outOfScope.includes(file), JSON.stringify(result.outOfScope));
      assert.deepEqual(lockFiles(f), []);
    });
  }
  await test("push guard: the same push succeeds without the guard (control)", async () => {
    const repo = makeRepo();
    execFileSync("git", ["-C", repo.wt, "push", "-q", repo.remote, "HEAD:refs/heads/control"], { stdio: "ignore" });
    assert.equal(git(repo.remote, "for-each-ref", "--format=%(refname)"), "refs/heads/control");
  });
  await test("push guard: explicit URL and --no-verify pushes are both refused", async () => {
    const repo = makeRepo();
    const stateRoot = fs.mkdtempSync(path.join(root, "guard-state-"));
    const env = { ...process.env, ...writerGitGuard(stateRoot).env };
    for (const extra of [[], ["--no-verify"]]) {
      assert.throws(() => execFileSync("git", ["-C", repo.wt, "push", "-q", ...extra, repo.remote,
        "HEAD:refs/heads/blocked"], { env, stdio: "ignore" }), Error, JSON.stringify(extra));
    }
    assert.equal(git(repo.remote, "for-each-ref", "--format=%(refname)"), "");
    assert.ok(fs.statSync(path.join(stateRoot, "writer-git-guard", "hooks", "pre-push")).mode & 0o111);
  });
  await test("Codex's own push attempt inside a Writer run is refused", async () => {
    const f = fixture({ scenario: "push_attempt" });
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.notEqual(fs.readFileSync(f.record + ".push", "utf8"), "0", "push must exit non-zero");
    assert.equal(git(f.repo.remote, "for-each-ref", "--format=%(refname)"), "");
  });

  // E. Resume needs a new approval at the new revision
  await test("resume is refused on the old revision and runs on a fresh approval", async () => {
    const f = fixture({ scenario: "edit_in_scope" });
    assert.equal((await run(f)).status, "SUCCEEDED");
    const newRevision = headOf(f);
    f.state.scenario = "ok";
    f.request.mode = "RESUME";
    f.request.resumeThreadId = thread;
    reApprove(f, {}, { attemptId: "attempt-2" });
    assert.equal((await run(f)).code, "REVISION_MISMATCH");
    reApprove(f, { revision: newRevision }, { attemptId: "attempt-2" });
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    const argv = execArgs(f);
    assert.equal(argv[1], "resume");
    assert.equal(argv[2], thread);
    assert.ok(argv.includes("sandbox_mode=workspace-write"));
    assert.equal(result.threadId, thread);
    assert.equal(result.writer.attemptId, "attempt-2");
  });
  await test("RPL-120 a policy that allows the writer only fast mode lets an approved fast Writer reach Codex", async () => {
    const policy = activePolicy();
    policy.models[0].modes = { standard: false, fast: true };
    for (const role of Object.values(policy.roles)) role.allowed[0].mode = "fast";
    for (const [modelMode, expected] of [["fast", "SUCCEEDED"], [undefined, "MODE_DISABLED"]]) {
      const f = fixture({ scenario: "edit_in_scope", extraEnv: { FAKE_CODEX_TIER: "echo" } });
      f.deps.env.XDG_CONFIG_HOME = policyFixture(root, policy);
      f.deps.runtimeCapabilities.openai.modes = ["standard", "fast"];
      f.deps.runtimeCapabilities.openai.by_model["test-model"].modes = ["standard", "fast"];
      if (modelMode) f.request.modelMode = modelMode;
      const result = await run(f);
      assert.equal(result.code ?? result.status, expected, JSON.stringify(result));
      assert.equal(f.calls.some(call => call.args[0] === "exec"), expected === "SUCCEEDED");
      if (expected === "SUCCEEDED") assert.equal(execArgs(f)[execArgs(f).indexOf("--service-tier") + 1], "fast");
    }
  });

  // F. Read-only contract and the shared CLI entry
  await test("read-only path is unchanged and never touches writer records or the push guard", async () => {
    const f = fixture();
    const readOnly = { ...f.request, writerLease: undefined, worktreeRoots: [f.repo.wt], cwd: f.repo.wt };
    readOnly.sandbox = "workspace-write";
    assert.equal((await runCodexReadOnly(readOnly, f.deps)).code, "WRITER_LEASE_REQUIRED");
    assert.equal(f.calls.length, 0);
    readOnly.sandbox = undefined;
    const ok = await runCodexReadOnly(readOnly, f.deps);
    assert.equal(ok.status, "SUCCEEDED", JSON.stringify(ok));
    assert.ok(execArgs(f).some((arg, i, all) => arg === "-s" && all[i + 1] === "read-only"));
    assert.equal(ok.writer, undefined);
    assert.equal(fs.existsSync(f.lockDir), false);
    const execCall = f.calls.find(call => call.args.includes("exec"));
    assert.equal(execCall.options.env.GIT_CONFIG_COUNT, undefined);
  });
  await test("CLI entry dispatches a lease to Writer mode and no lease to the read-only contract", async () => {
    const f = fixture();
    const writerJson = JSON.stringify({ ...f.request, promptText: undefined });
    const writer = await main(["--request", "r.json", "--prompt", "p.txt", "--role", "writer"],
      request => runCodexRequest(request, f.deps), file => file === "r.json" ? writerJson : "prompt", { env: f.deps.env });
    assert.equal(writer.exitCode, 0, JSON.stringify(writer.result));
    assert.equal(writer.result.status, "SUCCEEDED");
    assert.ok(writer.result.writer);
    const readOnlyJson = JSON.stringify({ mode: "NEW", model: "test-model", effort: "low", sandbox: "workspace-write",
      cwd: f.repo.wt, worktreeRoots: [f.repo.wt], timeoutMs: 5000, usageCeilingPercent: 80,
      configuredExecutablePath: node });
    const readOnly = await main(["--request", "r.json", "--prompt", "p.txt", "--role", "writer"],
      request => runCodexRequest(request, f.deps), file => file === "r.json" ? readOnlyJson : "prompt", { env: f.deps.env });
    assert.equal(readOnly.exitCode, 3);
    assert.equal(readOnly.result.code, "WRITER_LEASE_REQUIRED");
  });

  // G. Manual release: operator-only, refuses while any recorded process is alive, audited
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid; // exited: not alive
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  await test("a stale lock from a dead process is not released by time alone", async () => {
    const f = fixture({ now: () => Date.now() + 10 * 365 * 24 * 3600 * 1000 });
    const old = { taskId, attemptId: "crashed", worktree: fs.realpathSync.native(f.repo.wt), pid: deadPid(), acquiredAt: 0 };
    seedLock(f.taskLock, old);
    seedLock(f.worktreeLock, old);
    assert.equal((await run(f)).code, "WRITER_LEASE_HELD");
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.taskLock), true);
  });
  await test("manual release refuses while a recorded process is alive and removes nothing", async () => {
    const f = fixture();
    const held = { taskId, attemptId: "live", worktree: fs.realpathSync.native(f.repo.wt), pid: process.pid };
    seedLock(f.taskLock, held);
    seedLock(f.worktreeLock, held);
    const result = releaseWriterLock(taskId, { by: "owner-test", reason: "should refuse", stateRoot: f.stateRoot });
    assert.equal(result.code, "LOCK_PROCESS_ALIVE");
    assert.equal(fs.existsSync(f.taskLock), true);
    assert.equal(fs.existsSync(f.worktreeLock), true);
    assert.equal(fs.existsSync(path.join(f.lockDir, "audit.log")), false, "refused releases are not audited as done");
  });
  await test("manual release after exit removes both records and logs who, when and which task", async () => {
    const f = fixture();
    const dead = { taskId, attemptId: "crashed", worktree: fs.realpathSync.native(f.repo.wt), pid: deadPid() };
    seedLock(f.taskLock, dead);
    seedLock(f.worktreeLock, dead);
    const result = releaseWriterLock(taskId, { by: "owner-test", reason: "crashed writer", stateRoot: f.stateRoot });
    assert.equal(result.status, "RELEASED", JSON.stringify(result));
    assert.deepEqual(lockFiles(f).filter(name => name !== "audit.log"), []);
    const [entry] = fs.readFileSync(path.join(f.lockDir, "audit.log"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(entry.by, "owner-test");
    assert.equal(entry.taskId, taskId);
    assert.equal(entry.reason, "crashed writer");
    assert.ok(!Number.isNaN(Date.parse(entry.at)));
  });
  await test("manual release rejects bad input and unknown tasks", async () => {
    const f = fixture();
    assert.equal(releaseWriterLock(taskId, { by: "", reason: "x", stateRoot: f.stateRoot }).code, "REQUEST_INVALID");
    assert.equal(releaseWriterLock("../x", { by: "a", reason: "x", stateRoot: f.stateRoot }).code, "REQUEST_INVALID");
    assert.equal(releaseWriterLock(taskId, { by: "a", reason: "x", stateRoot: f.stateRoot }).code, "LOCK_NOT_FOUND");
  });
  await test("an unconfirmed run records its child pid and cannot be released while the child lives", async () => {
    const children = [];
    const killTree = async ({ child }) => {
      if (!child.spawnargs.includes("exec")) { try { child.kill("SIGKILL"); } catch {} return true; }
      children.push(child);
      return false;
    };
    const f = fixture({ scenario: "hang", killTree });
    f.request.timeoutMs = 300;
    try {
      assert.equal((await run(f)).code, "PROCESS_TREE_EXIT_UNCONFIRMED");
      const record = JSON.parse(fs.readFileSync(f.taskLock, "utf8"));
      assert.equal(record.processTreeUnconfirmed, true);
      assert.ok(record.pids.includes(children[0].pid), "child pid must be recorded");
      // Simulate the writer process having exited: its pid is dead, the child's pid is still recorded.
      const writerGone = { ...record, pid: deadPid(), pids: record.pids.filter(pid => pid !== process.pid) };
      for (const file of [f.taskLock, f.worktreeLock]) fs.writeFileSync(file, JSON.stringify({ ...writerGone, worktree: writerGone.worktree }));
      assert.equal(releaseWriterLock(taskId, { by: "owner-test", reason: "still running", stateRoot: f.stateRoot }).code,
        "LOCK_PROCESS_ALIVE");
      children[0].kill("SIGKILL");
      for (let i = 0; i < 100 && (() => { try { process.kill(children[0].pid, 0); return true; } catch { return false; } })(); i++) {
        await sleep(20);
      }
      const released = releaseWriterLock(taskId, { by: "owner-test", reason: "child confirmed gone", stateRoot: f.stateRoot });
      assert.equal(released.status, "RELEASED", JSON.stringify(released));
      assert.deepEqual(lockFiles(f).filter(name => name !== "audit.log"), []);
    } finally {
      for (const child of children) { try { child.kill("SIGKILL"); } catch {} }
    }
  });
  await test("CLI --release-writer-lock requires --by and --reason and releases through the same path", async () => {
    const xdg = fs.mkdtempSync(path.join(root, "xdg-"));
    const stateRoot = path.join(xdg, "oh-my-ai");
    const lockDirX = path.join(stateRoot, "writer-locks");
    const repo = makeRepo();
    const wtReal = fs.realpathSync.native(repo.wt);
    const dead = { taskId, attemptId: "crashed", worktree: wtReal, pid: deadPid() };
    seedLock(path.join(lockDirX, `task-${taskId}.lock`), dead);
    seedLock(path.join(lockDirX, `worktree-${createHash("sha256").update(wtReal).digest("hex")}.lock`), dead);
    const usage = await main(["--release-writer-lock", taskId, "--by", "tester"]);
    assert.equal(usage.exitCode, 2);
    assert.equal(fs.existsSync(path.join(lockDirX, `task-${taskId}.lock`)), true, "usage error must not release");
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = xdg;
    try {
      const done = await main(["--release-writer-lock", taskId, "--by", "tester", "--reason", "cli test"]);
      assert.equal(done.exitCode, 0, JSON.stringify(done.result));
      assert.equal(done.result.status, "RELEASED");
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    }
    assert.equal(fs.existsSync(path.join(lockDirX, `task-${taskId}.lock`)), false);
  });
  // H. Push guard limits: env-based guard can be unset by Codex, so Main verifies remote refs and the child env.
  await test("Main's remote check catches a push that bypasses the guard env, and the run is FAILED", async () => {
    const f = fixture({ scenario: "push_bypass" });
    const result = await run(f);
    assert.equal(result.status, "FAILED", JSON.stringify(result));
    assert.equal(result.code, "WRITER_REMOTE_CHANGED");
    assert.equal(git(f.repo.remote, "for-each-ref", "--format=%(refname)"), "refs/heads/bypass");
    assert.deepEqual(lockFiles(f), []);
  });
  await test("the Writer child runs with an isolated HOME, an empty global git config and the real CODEX_HOME", async () => {
    const f = fixture();
    assert.equal((await run(f)).status, "SUCCEEDED");
    const env = f.calls.find(call => call.args.includes("exec")).options.env;
    assert.notEqual(env.HOME, process.env.HOME);
    assert.equal(fs.readFileSync(env.GIT_CONFIG_GLOBAL, "utf8"), "");
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.CODEX_HOME, f.deps.codexHome);
  });
  await test("an unverifiable remote blocks the Writer before any spawn", async () => {
    const f = fixture();
    git(f.repo.main, "remote", "set-url", "origin", path.join(root, "no-such-remote.git"));
    assert.equal((await run(f)).code, "WRITER_REMOTE_UNVERIFIED");
    assert.equal(f.calls.length, 0);
    assert.deepEqual(lockFiles(f), []);
  });

  // I. Runner death: the detached child outlives the runner (SIGKILL skips finally), so the lock must keep its pid.
  await test("runner killed mid-run: its detached child pid is recorded and keeps the lock held", async () => {
    const f = fixture({ scenario: "hang" });
    f.request.timeoutMs = 60000;
    const runnerSource = `
      const { runCodexWriter } = await import(process.env.RUNNER_URL);
      const { spawn } = await import("node:child_process");
      const deps = JSON.parse(process.env.DEPS_JSON);
      const node = process.env.NODE_EXE;
      deps.spawn = (exe, args, options) => exe !== node ? spawn(exe, args, options) :
        spawn(process.execPath, [process.env.FAKE, ...args], { ...options, env: { ...options.env,
          FAKE_CODEX_SCENARIO: "hang", FAKE_CODEX_RECORD: process.env.FAKE_RECORD } });
      await runCodexWriter(JSON.parse(process.env.REQUEST_JSON), deps);`;
    const { killTree, ...serializableDeps } = f.deps;
    const runner = spawn(process.execPath, ["--input-type=module", "-e", runnerSource], { stdio: "ignore",
      env: { ...process.env, RUNNER_URL: new URL("./lib/cross-runtime-codex-runner.mjs", import.meta.url).href,
        DEPS_JSON: JSON.stringify(serializableDeps), REQUEST_JSON: JSON.stringify(f.request),
        NODE_EXE: node, FAKE: fake, FAKE_RECORD: f.record } });
    const lockRecord = () => { try { return JSON.parse(fs.readFileSync(f.taskLock, "utf8")); } catch { return null; } };
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !(lockRecord()?.pids?.length > 1 && fs.existsSync(f.record))) await sleep(20);
    const exited = new Promise(resolve => runner.once("exit", resolve));
    runner.kill("SIGKILL");
    await exited;
    // login and app-server exit quickly; the exec child is the one whose group is still alive.
    const groupAlive = pid => { try { process.kill(-pid, 0); return true; } catch { return false; } };
    const childPids = (lockRecord()?.pids || []).filter(pid => pid !== runner.pid);
    const alivePids = childPids.filter(groupAlive);
    try {
      assert.ok(childPids.length >= 1, `child pids must be recorded at spawn: ${JSON.stringify(lockRecord())}`);
      assert.equal(alivePids.length, 1, `exactly the exec child must be alive: ${JSON.stringify(lockRecord())}`);
      const [childPid] = alivePids;
      assert.ok(lockRecord().pgids.includes(childPid), "the child process group must be recorded");
      const refused = releaseWriterLock(taskId, { by: "owner-test", reason: "runner died", stateRoot: f.stateRoot });
      assert.equal(refused.code, "LOCK_PROCESS_ALIVE", JSON.stringify(refused));
      assert.equal(fs.existsSync(f.taskLock), true);
      process.kill(-childPid, "SIGKILL");
      for (let i = 0; i < 100; i++) { try { process.kill(childPid, 0); await sleep(20); } catch { break; } }
      const released = releaseWriterLock(taskId, { by: "owner-test", reason: "child confirmed gone", stateRoot: f.stateRoot });
      assert.equal(released.status, "RELEASED", JSON.stringify(released));
      assert.deepEqual(lockFiles(f).filter(name => name !== "audit.log"), []);
    } finally {
      for (const pid of alivePids) { try { process.kill(-pid, "SIGKILL"); } catch {} }
    }
  });

  await test("manual release refuses when the worktree lock belongs to another owner and removes nothing", async () => {
    const f = fixture();
    const wtReal = fs.realpathSync.native(f.repo.wt);
    seedLock(f.taskLock, { taskId, attemptId: "attempt-X", worktree: wtReal, pid: deadPid(), acquiredAt: 1 });
    seedLock(f.worktreeLock, { taskId, attemptId: "attempt-Y", worktree: wtReal, pid: deadPid(), acquiredAt: 2 });
    const taskBefore = fs.readFileSync(f.taskLock, "utf8");
    const worktreeBefore = fs.readFileSync(f.worktreeLock, "utf8");
    const result = releaseWriterLock(taskId, { by: "owner-test", reason: "mismatch", stateRoot: f.stateRoot });
    assert.equal(result.status, "BLOCKED", JSON.stringify(result));
    assert.equal(result.code, "LOCK_OWNER_MISMATCH", JSON.stringify(result));
    assert.equal(fs.readFileSync(f.taskLock, "utf8"), taskBefore, "task lock must survive a refused release");
    assert.equal(fs.readFileSync(f.worktreeLock, "utf8"), worktreeBefore, "another owner's worktree lock must survive");
    assert.equal(fs.existsSync(path.join(f.lockDir, "audit.log")), false, "refused release is not audited");
  });

  // D. Review follow-ups (MAJOR): compare-and-delete on release, and HEAD re-check right before spawn.
  // The rival simulates another owner writing the task lock in the window between this runner's check and its
  // delete. It fires only on the release path: a rename or unlink whose source is the task lock itself.
  const rivalAtRelease = (lockFile, rivalText) => {
    let fired = false;
    const hit = src => { if (!fired && src === lockFile) { fired = true; fs.writeFileSync(lockFile, rivalText); } };
    return { fired: () => fired, fs: { ...fs, unlinkSync: p => { hit(p); return fs.unlinkSync(p); },
      renameSync: (a, b) => { hit(a); return fs.renameSync(a, b); } } };
  };

  await test("release never deletes a task lock another owner wrote during the release window", async () => {
    const f = fixture();
    const rival = JSON.stringify({ taskId, attemptId: "rival", worktree: fs.realpathSync.native(f.repo.wt),
      ownerToken: "rival-token" });
    const hook = rivalAtRelease(f.taskLock, rival);
    f.deps.fs = hook.fs;
    const result = await run(f);
    assert.equal(hook.fired(), true, "the release path must run");
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.ok(fs.existsSync(f.taskLock), "the rival lock must survive");
    assert.equal(fs.readFileSync(f.taskLock, "utf8"), rival);
  });

  await test("manual release never deletes a lock rewritten after it was inspected", async () => {
    const f = fixture();
    const dead = { taskId, attemptId: "crashed", worktree: fs.realpathSync.native(f.repo.wt), pid: deadPid() };
    seedLock(f.taskLock, dead);
    seedLock(f.worktreeLock, dead);
    const rival = JSON.stringify({ taskId, attemptId: "rival", worktree: fs.realpathSync.native(f.repo.wt),
      ownerToken: "rival-token" });
    const hook = rivalAtRelease(f.taskLock, rival);
    const result = releaseWriterLock(taskId, { by: "owner-test", reason: "race", stateRoot: f.stateRoot, fs: hook.fs });
    assert.equal(hook.fired(), true, "the manual release path must run");
    assert.notEqual(result.status, "RELEASED", JSON.stringify(result));
    assert.equal(fs.readFileSync(f.taskLock, "utf8"), rival, "the rival lock must survive");
  });

  await test("a HEAD that moves after the revision check but before spawn blocks the run", async () => {
    const f = fixture();
    let moved = false;
    f.deps.git = (cwd, args) => {
      // The guard-env lookups are the last git calls before spawn; move HEAD right there.
      if (!moved && args.includes("config")) {
        moved = true;
        execFileSync("git", ["-C", cwd, "commit", "-q", "--allow-empty", "-m", "moved before spawn"], { stdio: "ignore" });
      }
      return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    };
    const result = await run(f);
    assert.equal(moved, true, "the hook must fire");
    assert.equal(result.code, "REVISION_MISMATCH", JSON.stringify(result));
    assert.equal(f.calls.length, 0, "no child may spawn when HEAD moved");
    assert.deepEqual(lockFiles(f), []);
  });

  await test("HEAD moved during runCodex's async prep (login child) blocks the exec spawn", async () => {
    const f = fixture();
    const baseSpawn = f.deps.spawn;
    let moved = false;
    f.deps.spawn = (exe, args, options) => {
      // login status runs after the runner's pre-run HEAD check and before the exec child.
      if (!moved && args[0] === "login") {
        moved = true;
        execFileSync("git", ["-C", f.repo.wt, "commit", "-q", "--allow-empty", "-m", "moved during login"],
          { stdio: "ignore" });
      }
      return baseSpawn(exe, args, options);
    };
    const result = await run(f);
    assert.equal(moved, true, "the login child must run");
    assert.equal(result.code, "REVISION_MISMATCH", JSON.stringify(result));
    assert.equal(f.calls.some(call => call.args.includes("exec")), false, "no exec child may spawn when HEAD moved");
    assert.deepEqual(lockFiles(f), []);
  });

  await test("executable swapped during the late HEAD re-check blocks the exec spawn", async () => {
    const f = fixture();
    // A stub executable whose identity can be changed; the shim runs the fake Codex in its place.
    const stub = path.join(root, `codex-stub-${++seq}`);
    fs.writeFileSync(stub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const exe = fs.realpathSync.native(stub);
    f.request.configuredExecutablePath = exe;
    const shimmed = f.deps.spawn;
    f.deps.spawn = (file, args, options) => shimmed(file === exe ? node : file, args, options);
    let appServerRan = false, swapped = false;
    f.deps.git = (cwd, args) => {
      // The first HEAD read after app-server (the usage probe) is runCodex's beforeExecSync re-check.
      // Replace the executable at that point via rename so its inode, and therefore its identity, changes.
      if (appServerRan && !swapped && args.slice(-2).join(" ") === "rev-parse HEAD") {
        swapped = true;
        const next = `${exe}.next`;
        fs.writeFileSync(next, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        fs.renameSync(next, exe);
      }
      return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    };
    const baseSpawn = f.deps.spawn;
    f.deps.spawn = (file, args, options) => {
      if (args[0] === "app-server") appServerRan = true;
      return baseSpawn(file, args, options);
    };
    const result = await run(f);
    assert.equal(swapped, true, "the swap must run during the late HEAD re-check");
    assert.equal(result.code, "EXECUTABLE_CHANGED", JSON.stringify(result));
    assert.equal(f.calls.some(call => call.args.includes("exec")), false, "no exec child may spawn after a swap");
    assert.deepEqual(lockFiles(f), []);
  });
  await test("approval revoked during runCodex's async prep (login child) blocks the exec spawn", async () => {
    const f = fixture();
    const baseSpawn = f.deps.spawn;
    let revoked = false;
    f.deps.spawn = (exe, args, options) => {
      // The Owner revokes the approval while runCodex's login child runs (after the runner's pre-run checks).
      if (!revoked && args[0] === "login") revoked = true;
      return baseSpawn(exe, args, options);
    };
    let checked = 0;
    // Approved at the time of the first check; revoked by the time the Writer is about to start.
    f.request.preStartCheck = async () => { checked += 1; return !revoked; };
    const result = await run(f);
    assert.equal(revoked, true, "the login child must run and revoke the approval");
    assert.equal(result.status, "BLOCKED", JSON.stringify(result));
    assert.equal(result.code, "OWNER_APPROVAL_CHANGED", JSON.stringify(result));
    assert.equal(f.calls.some(call => call.args.includes("exec")), false, "no exec child may spawn after revocation");
    assert.equal(checked, 1, "preStartCheck is called once, right before the Writer starts");
    assert.deepEqual(lockFiles(f), []);
  });

  // J. Commit after verification (RPL-228): Main commits the verified in-scope changes; codex never commits them.
  const commitsSince = (f, from) => git(f.repo.wt, "rev-list", "--count", `${from}..HEAD`);
  // K. Entry snapshot: mutating the caller's request while the run is in flight changes nothing.
  const mutateOnFirstSpawn = (f, mutate) => {
    const inner = f.deps.spawn; let done = false;
    f.deps.spawn = (...a) => { if (!done) { done = true; mutate(); } return inner(...a); };
  };
  await test("entry snapshot: swapping request.preStartCheck mid-run does not bypass the entry-time check", async () => {
    const f = fixture();
    f.request.preStartCheck = async () => false;
    mutateOnFirstSpawn(f, () => { f.request.preStartCheck = async () => true; });
    const result = await run(f);
    assert.equal(result.code, "OWNER_APPROVAL_CHANGED", JSON.stringify(result));
    assert.equal(f.calls.some(call => call.args.includes("exec")), false, "codex exec was not spawned");
  });
  await test("entry snapshot: flipping request.writerCommit mid-run does not change the commit decision", async () => {
    const f = fixture({ scenario: "edit_in_scope_uncommitted" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    mutateOnFirstSpawn(f, () => { f.request.writerCommit = false; });
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(commitsSince(f, revision), "1", "commit still made from the entry-time value");
  });
  await test("entry snapshot: widening ownerApproval.scope mid-run does not let an out-of-scope change pass", async () => {
    const f = fixture({ scenario: "edit_out_of_scope_worktree" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    mutateOnFirstSpawn(f, () => { f.request.writerLease.ownerApproval.scope.push("docs/"); });
    const result = await run(f);
    assert.equal(result.code, "WRITER_SCOPE_VIOLATION", JSON.stringify(result));
    assert.ok(result.outOfScope.includes("docs/readme.md"), JSON.stringify(result.outOfScope));
    assert.equal(commitsSince(f, revision), "0", "nothing committed");
  });
  await test("entry snapshot: changing ownerApproval.revision mid-run does not change the HEAD gate", async () => {
    const f = fixture({ scenario: "edit_in_scope_uncommitted" });
    mutateOnFirstSpawn(f, () => { f.request.writerLease.ownerApproval.revision = "0".repeat(40); });
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
  });

  await test("T1 writerCommit: in-scope uncommitted change is committed once by Main, verified, worktree clean", async () => {
    const f = fixture({ scenario: "edit_in_scope_uncommitted" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(commitsSince(f, revision), "1", "exactly one commit");
    assert.equal(git(f.repo.wt, "rev-parse", "HEAD^"), revision, "the commit's parent is the pre-commit HEAD");
    assert.equal(git(f.repo.wt, "diff", "--name-only", revision, "HEAD"), "src/new.txt");
    assert.equal(git(f.repo.wt, "log", "-1", "--format=%s"), "chore(writer): RPL-TEST-1 시도 attempt-1 변경 반영");
    assert.equal(result.writer.commit, headOf(f));
    assert.equal(result.writer.postHead, headOf(f));
    assert.equal(git(f.repo.wt, "status", "--porcelain"), "", "worktree clean");
    assert.equal(git(f.repo.remote, "for-each-ref", "--format=%(refname)"), "", "remote unchanged");
    assert.deepEqual(lockFiles(f), []);
  });
  await test("T2 writerCommit: out-of-scope change is still WRITER_SCOPE_VIOLATION and nothing is committed", async () => {
    const f = fixture({ scenario: "edit_out_of_scope_worktree" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    const result = await run(f);
    assert.equal(result.status, "FAILED", JSON.stringify(result));
    assert.equal(result.code, "WRITER_SCOPE_VIOLATION");
    assert.equal(headOf(f), revision, "HEAD must not move");
    assert.equal(result.writer.commit, undefined);
    assert.deepEqual(lockFiles(f), []);
  });
  await test("T3 writerCommit: no change means no commit and the outcome is unchanged (SUCCEEDED)", async () => {
    const f = fixture();
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(headOf(f), revision, "HEAD must not move");
    assert.equal(result.writer.commit, undefined);
    assert.equal(result.writer.postHead, revision);
  });
  await test("T4 writerCommit: a commit that cannot be made is INDETERMINATE WRITER_COMMIT_FAILED, never SUCCEEDED", async () => {
    for (const failAt of ["index-lock", "commit-throws"]) {
      const f = fixture({ scenario: "edit_in_scope_uncommitted" });
      f.request.writerCommit = true;
      const revision = f.request.writerLease.ownerApproval.revision;
      const realGit = f.deps.git || ((cwd, args) => execFileSync("git", ["-C", cwd, ...args],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      const gitDir = git(f.repo.wt, "rev-parse", "--absolute-git-dir");
      f.deps.git = (cwd, args) => {
        if (failAt === "index-lock" && args.includes("add")) fs.writeFileSync(path.join(gitDir, "index.lock"), "");
        if (failAt === "commit-throws" && args.includes("commit")) throw new Error("simulated commit failure");
        return realGit(cwd, args);
      };
      const result = await run(f);
      assert.equal(result.status, "INDETERMINATE", `${failAt}: ${JSON.stringify(result)}`);
      assert.equal(result.code, "WRITER_COMMIT_FAILED", failAt);
      assert.equal(result.retryAllowed, false, failAt);
      assert.equal(headOf(f), revision, `${failAt}: HEAD must not move`);
      assert.equal(result.writer.commit, undefined, failAt);
      assert.deepEqual(lockFiles(f), [], `${failAt}: locks released after the commit step`);
      fs.rmSync(path.join(gitDir, "index.lock"), { force: true });
    }
  });
  await test("T5 writerCommit: repo pre-commit and post-commit hooks never run", async () => {
    const f = fixture({ scenario: "edit_in_scope_uncommitted" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    const hooks = path.join(f.repo.main, ".git", "hooks");
    const markers = ["pre-commit", "post-commit"].map(name => path.join(f.repo.dir, `${name}.marker`));
    fs.writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\ntouch '${markers[0]}'\nexit 1\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(hooks, "post-commit"), `#!/bin/sh\ntouch '${markers[1]}'\nexit 0\n`, { mode: 0o755 });
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(commitsSince(f, revision), "1", "the commit must still be made without hooks");
    for (const marker of markers) assert.equal(fs.existsSync(marker), false, `${marker} must not exist`);
  });
  await test("T6 writerCommit: an invalid writerCommitMessage is refused before any spawn", async () => {
    for (const writerCommitMessage of ["", "two\nlines", "x".repeat(300)]) {
      const f = fixture({ scenario: "edit_in_scope_uncommitted" });
      f.request.writerCommit = true;
      f.request.writerCommitMessage = writerCommitMessage;
      assert.equal((await run(f)).code, "REQUEST_INVALID", JSON.stringify(writerCommitMessage.slice(0, 20)));
      assert.equal(f.calls.length, 0);
    }
  });

  // K. Index isolation and post-commit verification (RPL-228 review). K1-K3 reproduce index/worktree gaps;
  // K4-K6 inject post-commit faults through the git dep. Every case must end not SUCCEEDED, with HEAD unchanged
  // when the fault comes before the commit.
  const realGit = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const headFiles = f => git(f.repo.wt, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
  await test("K1 writerCommit: an out-of-scope change staged then removed from the worktree is never committed", async () => {
    const f = fixture({ scenario: "edit_in_scope_hidden_staged" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    const result = await run(f);
    assert.notEqual(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(headOf(f), revision, `HEAD must not move: ${JSON.stringify(result)}`);
    assert.equal(result.writer.commit, undefined);
    assert.equal(headFiles(f).includes("docs/hidden.md"), false, "docs/hidden.md must not be committed");
    assert.deepEqual(lockFiles(f), []);
  });
  await test("K2 writerCommit: an in-scope path staged with content different from the worktree is refused, no commit", async () => {
    const f = fixture({ scenario: "edit_in_scope_staged_then_modified" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    const result = await run(f);
    assert.notEqual(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(result.code, "WRITER_COMMIT_FAILED", JSON.stringify(result));
    assert.equal(headOf(f), revision, `HEAD must not move: ${JSON.stringify(result)}`);
    assert.equal(result.writer.commit, undefined);
    assert.deepEqual(lockFiles(f), []);
  });
  await test("K3 writerCommit: git add and commit run no repo post-index-change hook and no fsmonitor", async () => {
    const f = fixture({ scenario: "edit_in_scope_uncommitted" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    const hookMarker = path.join(f.repo.dir, "post-index-change.marker");
    const fsmMarker = path.join(f.repo.dir, "fsmonitor.marker");
    const fsmScript = path.join(f.repo.dir, "fsmonitor.sh");
    fs.writeFileSync(path.join(f.repo.main, ".git", "hooks", "post-index-change"),
      `#!/bin/sh\ntouch '${hookMarker}'\n`, { mode: 0o755 });
    fs.writeFileSync(fsmScript, `#!/bin/sh\ntouch '${fsmMarker}'\n`, { mode: 0o755 });
    git(f.repo.main, "config", "core.fsmonitor", fsmScript);
    const seen = { fsmDuringAdd: null };
    f.deps.git = (cwd, args) => {
      if (args.includes("add") && seen.fsmDuringAdd === null) {
        fs.rmSync(fsmMarker, { force: true });
        const out = realGit(cwd, args);
        seen.fsmDuringAdd = fs.existsSync(fsmMarker);
        return out;
      }
      return realGit(cwd, args);
    };
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(commitsSince(f, revision), "1");
    assert.equal(fs.existsSync(hookMarker), false, "post-index-change hook must not run");
    assert.equal(seen.fsmDuringAdd, false, "fsmonitor must not run during git add");
  });
  await test("K7 writerCommit: a Writer-authored .gitattributes is refused before git add, no commit", async () => {
    const f = fixture({ scenario: "edit_in_scope_gitattributes" });
    f.request.writerCommit = true;
    const revision = f.request.writerLease.ownerApproval.revision;
    const result = await run(f);
    assert.equal(result.status, "INDETERMINATE", JSON.stringify(result));
    assert.equal(result.code, "WRITER_COMMIT_FAILED", JSON.stringify(result));
    assert.equal(headOf(f), revision, "HEAD must not move");
    assert.deepEqual(lockFiles(f), []);
  });
  // K8 (RPL-238): a clean/process filter named by attributes Main already trusts must never run under Main.
  // Only repo-local config is used. The fake filter creates a marker file whenever it is executed.
  const filterFixture = ({ attrs = {}, edit, config } = {}) => {
    const f = fixture();
    const marker = path.join(f.repo.dir, "filter.marker");
    const script = path.join(f.repo.dir, "filter.sh");
    fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexec cat\n`, { mode: 0o755 });
    for (const [name, text] of Object.entries(attrs)) fs.writeFileSync(path.join(f.repo.wt, name), text);
    if (Object.keys(attrs).length > 0) {
      git(f.repo.wt, "add", "-A");
      git(f.repo.wt, "commit", "-q", "-m", "fixture");
    }
    for (const [key, value] of Object.entries(config ?? { "filter.probe.clean": script })) {
      git(f.repo.main, "config", key, value === "SCRIPT" ? script : value);
    }
    reApprove(f, { revision: headOf(f) });
    f.request.writerCommit = true;
    const inner = f.deps.spawn;
    f.deps.spawn = (exe, args, options) => {
      if (args.includes("exec")) {
        fs.rmSync(marker, { force: true });
        (edit ?? (wt => fs.writeFileSync(path.join(wt, "src", "new.txt"), "in scope\n")))(f.repo.wt);
      }
      return inner(exe, args, options);
    };
    return { f, marker, script, revision: headOf(f) };
  };
  const writeInfoAttributes = (f, text) => {
    fs.mkdirSync(path.join(f.repo.main, ".git", "info"), { recursive: true });
    fs.writeFileSync(path.join(f.repo.main, ".git", "info", "attributes"), text);
  };
  const indexState = f => git(f.repo.wt, "ls-files", "-s");
  const assertFilterRefused = async ({ f, marker, revision }, expected, label) => {
    const before = indexState(f);
    const result = await run(f);
    assert.equal(fs.existsSync(marker), false, `${label}: the filter must not run`);
    assert.equal(result.status, "INDETERMINATE", `${label}: ${JSON.stringify(result)}`);
    assert.equal(result.code, "WRITER_COMMIT_FAILED", label);
    assert.deepEqual(result.filterBlocked, expected, label);
    assert.equal(headOf(f), revision, `${label}: HEAD must not move`);
    assert.equal(indexState(f), before, `${label}: index must be unchanged`);
    assert.deepEqual(lockFiles(f), [], label);
  };
  const probe = file => [{ file, driver: "probe" }];
  await test("K8 writerCommit: a filter from attributes already in place is refused before the index changes", async () => {
    const attrs = { ".gitattributes": "src/** filter=probe\n" };
    await assertFilterRefused(filterFixture({ attrs }), probe("src/new.txt"), "root, clean");
    await assertFilterRefused(filterFixture({ attrs, config: { "filter.probe.process": "SCRIPT" } }),
      probe("src/new.txt"), "root, process");
    await assertFilterRefused(filterFixture({ attrs: { "src/.gitattributes": "*.txt filter=probe\n" } }),
      probe("src/new.txt"), "subdirectory");
    const info = filterFixture();
    writeInfoAttributes(info.f, "src/new.txt filter=probe\n");
    await assertFilterRefused(info, probe("src/new.txt"), "info/attributes");
    const user = filterFixture();
    const userAttrs = path.join(user.f.repo.dir, "user-attributes");
    fs.writeFileSync(userAttrs, "src/new.txt filter=probe\n");
    git(user.f.repo.main, "config", "core.attributesFile", userAttrs);
    await assertFilterRefused(user, probe("src/new.txt"), "core.attributesFile");
    const odd = "src/a b\nc.txt";
    await assertFilterRefused(filterFixture({ attrs, edit: wt => fs.writeFileSync(path.join(wt, odd), "odd\n") }),
      probe(odd), "space and newline in name");
  });
  await test("K8 writerCommit: reading a modified tracked file does not run its filter, and the edit is kept", async () => {
    const c = filterFixture({ attrs: { ".gitattributes": "src/** filter=probe\n" },
      edit: wt => fs.writeFileSync(path.join(wt, "src", "a.txt"), "b\n") });
    await assertFilterRefused(c, probe("src/a.txt"), "tracked");
    assert.equal(fs.readFileSync(path.join(c.f.repo.wt, "src", "a.txt"), "utf8"), "b\n");
  });
  await test("K8 writerCommit: no command, unfiltered file and deleted file are still committed, no filter runs", async () => {
    const attrs = { ".gitattributes": "src/** filter=probe\n" };
    const cases = {
      "name without command": filterFixture({ attrs, config: {} }),
      "smudge only": filterFixture({ attrs, config: { "filter.probe.smudge": "SCRIPT" } }),
      "changed file has no filter": filterFixture({ attrs: { ".gitattributes": "docs/** filter=probe\n" } }),
      "deleted file": filterFixture({ attrs, edit: wt => fs.rmSync(path.join(wt, "src", "a.txt")) }),
    };
    for (const [name, { f, marker, revision }] of Object.entries(cases)) {
      const result = await run(f);
      assert.equal(result.status, "SUCCEEDED", `${name}: ${JSON.stringify(result)}`);
      assert.equal(commitsSince(f, revision), "1", name);
      assert.equal(fs.existsSync(marker), false, `${name}: the filter must not run`);
    }
  });
  await test("K8 writerCommit: an untouched file whose stored form differs from its worktree form does not block", async () => {
    // Like git-lfs: HEAD holds the converted form. Its stat data is racy because it was just added.
    const c = filterFixture({ attrs: { ".gitattributes": "docs/*.bin filter=probe\n" } });
    fs.writeFileSync(c.script, `#!/bin/sh\ntouch '${c.marker}'\ntr a-z A-Z\n`);
    fs.writeFileSync(path.join(c.f.repo.wt, "docs", "big.bin"), "large\n");
    git(c.f.repo.wt, "add", "docs");
    git(c.f.repo.wt, "commit", "-q", "-m", "converted");
    const revision = headOf(c.f);
    reApprove(c.f, { revision });
    const result = await run(c.f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(fs.existsSync(c.marker), false, "the filter must not run after Codex");
    assert.equal(git(c.f.repo.wt, "show", "HEAD:docs/big.bin"), "LARGE");
    assert.equal(git(c.f.repo.wt, "diff", "--name-only", revision, "HEAD"), "src/new.txt");
  });
  await test("K8 writerCommit: attributes that change between the check and git add are caught, index restored", async () => {
    const c = filterFixture();
    c.f.deps.git = (cwd, args) => {
      if (args.includes("add")) writeInfoAttributes(c.f, "src/** filter=probe\n");
      return realGit(cwd, args);
    };
    await assertFilterRefused(c, probe("src/new.txt"), "race");
  });
  await test("K8 writerCommit: a refusal after git add restores the index but keeps staging done by someone else", async () => {
    for (const foreign of [false, true]) {
      const { f, revision } = filterFixture();
      const before = indexState(f);
      f.deps.git = (cwd, args) => {
        if (args.includes("commit")) {
          if (foreign) { fs.writeFileSync(path.join(cwd, "docs", "user.md"), "user\n"); git(cwd, "add", "docs/user.md"); }
          throw new Error("simulated commit failure");
        }
        return realGit(cwd, args);
      };
      const result = await run(f);
      assert.equal(result.code, "WRITER_COMMIT_FAILED", JSON.stringify(result));
      assert.equal(headOf(f), revision);
      if (foreign) assert.match(indexState(f), /docs\/user\.md/); else assert.equal(indexState(f), before);
      assert.equal(fs.readFileSync(path.join(f.repo.wt, "src", "new.txt"), "utf8"), "in scope\n");
    }
  });
  // K9-K12 (RPL-238 review): nested repositories, fsmonitor on every call, hidden attributes, foreign staging.
  const nestedRepo = (dir, script) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    git(dir, "init", "-q");
    fs.writeFileSync(path.join(dir, "x.txt"), "x\n");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=w", "-c", "user.email=w@example.invalid", "commit", "-q", "-m", "nested");
    if (script) armNested(dir, script);
  };
  const armNested = (dir, script) => {
    git(dir, "config", "filter.evil.clean", script);
    fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=evil\n");
    fs.writeFileSync(path.join(dir, "x.txt"), "y\n");
  };
  const withGitlink = c => {
    nestedRepo(path.join(c.f.repo.wt, "src", "sub"));
    // ignore=none would win over a diff.ignoreSubmodules setting; only the command line option beats it.
    fs.writeFileSync(path.join(c.f.repo.wt, ".gitmodules"),
      "[submodule \"sub\"]\n\tpath = src/sub\n\turl = ./sub\n\tignore = none\n");
    git(c.f.repo.wt, "add", "-A");
    git(c.f.repo.wt, "commit", "-q", "-m", "gitlink");
    c.revision = headOf(c.f);
    reApprove(c.f, { revision: c.revision });
    return c;
  };
  const refusedWithoutCommand = async (c, label) => {
    const before = indexState(c.f);
    const result = await run(c.f);
    assert.equal(fs.existsSync(c.marker), false, `${label}: no command from the nested repository may run`);
    assert.equal(result.code, "WRITER_COMMIT_FAILED", `${label}: ${JSON.stringify(result)}`);
    assert.equal(headOf(c.f), c.revision, label);
    assert.equal(indexState(c.f), before, label);
  };
  await test("K9 writerCommit: a filter configured inside a nested repository never runs, nested changes are refused", async () => {
    let c = filterFixture({ config: {}, edit: wt => nestedRepo(path.join(wt, "src", "sub"), c.script) });
    await refusedWithoutCommand(c, "untracked nested repository");
    c = filterFixture({ config: {}, edit: wt => {
      fs.rmSync(path.join(wt, "src", "a.txt"));
      nestedRepo(path.join(wt, "src", "a.txt"), c.script);
    } });
    await refusedWithoutCommand(c, "tracked file replaced by a nested repository");
  });
  const sub = f => path.join(f.repo.wt, "src", "sub");
  const refusedBeforeStart = async (c, label) => {
    const result = await run(c.f);
    assert.equal(result.status, "BLOCKED", `${label}: ${JSON.stringify(result)}`);
    assert.equal(result.code, "WRITER_NESTED_REPOSITORY", label);
    assert.deepEqual(result.nestedRepositories, ["src/sub"], label);
    assert.equal(c.f.calls.length, 0, `${label}: Codex must not start`);
    assert.equal(fs.existsSync(c.marker), false, `${label}: no command from the nested repository may run`);
    assert.deepEqual(lockFiles(c.f), [], label);
  };
  await test("K9 writerCommit: an initialized gitlink is refused before Codex, uncommitted work inside is kept", async () => {
    let c = withGitlink(filterFixture({ config: {}, edit: wt => fs.writeFileSync(path.join(wt, "src", "sub", "x.txt"), "CODEX\n") }));
    fs.writeFileSync(path.join(sub(c.f), "x.txt"), "user work\n");
    await refusedBeforeStart(c, "uncommitted work inside");
    assert.equal(fs.readFileSync(path.join(sub(c.f), "x.txt"), "utf8"), "user work\n");
    c = withGitlink(filterFixture({ config: {} }));
    await refusedBeforeStart(c, "clean");
    c = withGitlink(filterFixture({ config: {} }));
    armNested(sub(c.f), c.script);
    fs.writeFileSync(path.join(sub(c.f), "x.txt"), "x\n");
    fs.rmSync(c.marker, { force: true });
    await refusedBeforeStart(c, "only the nested git config changed");
    c = withGitlink(filterFixture({ config: {} }));
    fs.rmSync(path.join(sub(c.f), ".git"), { recursive: true });
    await refusedBeforeStart(c, "files without .git, which git does not report either");
  });
  await test("K9 writerCommit: a gitlink that cannot be checked is refused before Codex", async () => {
    const c = withGitlink(filterFixture({ config: {} }));
    c.f.deps.fs = { ...fs, readdirSync: (dir, ...rest) => {
      if (String(dir).endsWith("sub")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return fs.readdirSync(dir, ...rest);
    } };
    const result = await run(c.f);
    assert.equal(result.code, "WRITER_GUARD_UNAVAILABLE", JSON.stringify(result));
    assert.equal(c.f.calls.length, 0);
  });
  const emptyGitlink = c => {
    withGitlink(c);
    fs.rmSync(sub(c.f), { recursive: true });
    fs.mkdirSync(sub(c.f));
    return c;
  };
  await test("K9 writerCommit: a repository whose gitlinks are not initialized still commits", async () => {
    const c = emptyGitlink(filterFixture({ config: {}, edit: wt => fs.writeFileSync(path.join(wt, "diff"), "in scope\n") }));
    reApprove(c.f, { scope: ["diff"] }); // a file named like the subcommand must not receive its option
    const result = await run(c.f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(git(c.f.repo.wt, "diff", "--name-only", c.revision, "HEAD"), "diff");
  });
  await test("K9 writerCommit: a gitlink initialized while Codex runs is refused, no nested command runs", async () => {
    const edits = {
      "new commit": (dir, script) => nestedRepo(dir, script),
      "no commit yet": dir => { git(dir, "init", "-q"); fs.writeFileSync(path.join(dir, "x.txt"), "x\n"); },
      "files only": dir => fs.writeFileSync(path.join(dir, "x.txt"), "x\n"),
    };
    for (const [label, change] of Object.entries(edits)) {
      const c = emptyGitlink(filterFixture({ config: {}, edit: wt => {
        change(path.join(wt, "src", "sub"), c.script);
        fs.writeFileSync(path.join(wt, "src", "new.txt"), "in scope\n");
      } }));
      await refusedWithoutCommand(c, label);
    }
  });
  await test("K8 writerCommit: a user edit made while the start state is recorded blocks the run", async () => {
    const { f } = filterFixture();
    let edited = false;
    f.deps.git = (cwd, args) => {
      if (!edited && args.includes("--list")) { edited = true; fs.writeFileSync(path.join(cwd, "src", "a.txt"), "user\n"); }
      return realGit(cwd, args);
    };
    assert.equal((await run(f)).code, "WRITER_WORKTREE_DIRTY");
    assert.equal(f.calls.length, 0);
  });
  // K13: git paths are bytes. A name that is not UTF-8 is decoded to U+FFFD and then names no file on disk.
  const badName = Buffer.from([0x73, 0xff]);
  await test("K13 path parsing: a git path that was not decoded exactly is an error, never a missing path", () => {
    const decoded = badName.toString("utf8");
    const entry = name => `160000 ${"a".repeat(40)} 0\tsrc/${name}\0`;
    assert.deepEqual(runner.gitlinksIn(entry("sub") + `100644 ${"b".repeat(40)} 0\tsrc/${decoded}\0`), ["src/sub"]);
    assert.throws(() => runner.gitlinksIn(entry("sub") + entry(decoded)), /not valid UTF-8/);
    assert.deepEqual(runner.exactPaths(["src/a b\nc", "src/한글"]), ["src/a b\nc", "src/한글"]);
    assert.throws(() => runner.exactPaths(["src/a", `src/${decoded}`]), /not valid UTF-8/);
  });
  await test("K13 writerCommit: a gitlink whose name is not UTF-8 is refused before Codex", async () => {
    // The index entry is written directly, so this runs on file systems that reject such a name.
    const c = filterFixture({ config: {} });
    execFileSync("git", ["-C", c.f.repo.wt, "update-index", "-z", "--index-info"], { input: Buffer.concat([
      Buffer.from(`160000 ${c.revision}\tsrc/`), badName, Buffer.from([0])]), stdio: ["pipe", "ignore", "pipe"] });
    git(c.f.repo.wt, "commit", "-q", "-m", "gitlink");
    reApprove(c.f, { revision: headOf(c.f) });
    const dir = Buffer.concat([Buffer.from(`${path.join(c.f.repo.wt, "src")}/`), badName]);
    const file = Buffer.concat([dir, Buffer.from("/x.txt")]);
    let onDisk = true;
    try { fs.mkdirSync(dir); fs.writeFileSync(file, "user work\n"); } catch { onDisk = false; }
    const result = await run(c.f);
    assert.equal(result.code, "WRITER_GUARD_UNAVAILABLE", JSON.stringify(result));
    assert.equal(c.f.calls.length, 0, "Codex must not start");
    if (onDisk) assert.equal(fs.readFileSync(file, "utf8"), "user work\n");
  });
  await test("K13 writerCommit: a filter driver whose name is not UTF-8 cannot be switched off, so the run is refused", async () => {
    const c = filterFixture({ config: {}, edit: wt => fs.writeFileSync(path.join(wt, "src", "a.txt"), "b\n") });
    fs.writeFileSync(path.join(c.f.repo.wt, ".gitattributes"),
      Buffer.concat([Buffer.from("src/** filter="), badName, Buffer.from("\n")]));
    git(c.f.repo.wt, "add", "-A");
    git(c.f.repo.wt, "commit", "-q", "-m", "attributes");
    reApprove(c.f, { revision: headOf(c.f) });
    fs.appendFileSync(path.join(c.f.repo.main, ".git", "config"),
      Buffer.concat([Buffer.from('[filter "'), badName, Buffer.from(`"]\n\tclean = ${c.script}\n`)]));
    const result = await run(c.f);
    // Refused before any Writer content exists. The start check itself may still run the filter on committed content.
    assert.equal(result.code, "WRITER_GUARD_UNAVAILABLE", JSON.stringify(result));
    assert.equal(c.f.calls.length, 0, "Codex must not start");
    assert.equal(fs.readFileSync(path.join(c.f.repo.wt, "src", "a.txt"), "utf8"), "a\n");
  });
  await test("K9 writerCommit: a gitlink filled after the first check is found right before Codex starts", async () => {
    const c = emptyGitlink(filterFixture({ config: {} }));
    let filled = false;
    c.f.deps.git = (cwd, args) => {
      if (!filled && args.includes("remote")) { filled = true; fs.writeFileSync(path.join(sub(c.f), "x.txt"), "user\n"); }
      return realGit(cwd, args);
    };
    const result = await run(c.f);
    assert.equal(result.code, "WRITER_NESTED_REPOSITORY", JSON.stringify(result));
    assert.equal(c.f.calls.some(call => call.args.includes("exec")), false, "codex exec was not spawned");
    assert.deepEqual(lockFiles(c.f), []);
  });
  await test("K14 writerCommit: a repository whose index listing is larger than 1 MiB still commits", async () => {
    // Index entries only, marked skip-worktree, so no file has to exist on disk. Long names keep the count low.
    const { f } = filterFixture({ config: {} });
    const blob = git(f.repo.wt, "rev-parse", "HEAD:src/a.txt");
    const names = Array.from({ length: 5000 }, (_, i) => `docs/${String(i).padStart(240, "0")}`);
    const feed = (args, input) => execFileSync("git", ["-C", f.repo.wt, "update-index", "-z", ...args],
      { input, stdio: ["pipe", "ignore", "pipe"] });
    feed(["--index-info"], names.map(name => `100644 ${blob}\t${name}\0`).join(""));
    feed(["--skip-worktree", "--stdin"], names.map(name => `${name}\0`).join(""));
    git(f.repo.wt, "commit", "-q", "-m", "many entries");
    const revision = headOf(f);
    reApprove(f, { revision });
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(git(f.repo.wt, "diff", "--name-only", revision, "HEAD"), "src/new.txt");
  });
  await test("K10 writerCommit: no git call of the Writer path runs fsmonitor, on success and on refusal", async () => {
    for (const fail of [false, true]) {
      const { f, marker, script } = filterFixture({ config: { "core.fsmonitor": "SCRIPT" } });
      assert.ok(script);
      const triggers = [];
      f.deps.git = (cwd, args) => {
        if (fail && args.includes("commit")) throw new Error("simulated commit failure");
        fs.rmSync(marker, { force: true });
        try { return realGit(cwd, args); } finally { if (fs.existsSync(marker)) triggers.push(args.join(" ")); }
      };
      const result = await run(f);
      assert.equal(result.code ?? null, fail ? "WRITER_COMMIT_FAILED" : null, JSON.stringify(result));
      assert.deepEqual(triggers, []);
    }
  });
  await test("K11 writerCommit: a .gitattributes hidden by an ignore rule cannot switch a filter off", async () => {
    const attrs = { ".gitattributes": "src/** filter=probe\n" };
    const hide = (wt, dir, name = ".gitattributes") => {
      fs.mkdirSync(path.join(wt, dir), { recursive: true });
      fs.writeFileSync(path.join(wt, dir, ".gitignore"), "/.gitignore\n/.git[aA]ttributes\n");
      fs.writeFileSync(path.join(wt, dir, name), "* -filter\n");
    };
    for (const [dir, name, file] of [["src", ".gitattributes", "src/big.bin"], ["src", ".gitattributes", "src/d/e/big.bin"],
      ["src", ".gitAttributes", "src/big.bin"]]) {
      const { f, revision } = filterFixture({ attrs, edit: wt => {
        hide(wt, dir, name);
        fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
        fs.writeFileSync(path.join(wt, file), "raw\n");
      } });
      const before = indexState(f);
      const result = await run(f);
      assert.equal(result.code, "WRITER_COMMIT_FAILED", `${name} ${file}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.attributesBlocked, [`${dir}/${name}`]);
      assert.equal(headOf(f), revision);
      assert.equal(indexState(f), before);
    }
    const late = filterFixture({ attrs: { ".gitattributes": "docs/** filter=probe\n" } });
    late.f.deps.git = (cwd, args) => {
      const out = realGit(cwd, args);
      if (args.includes("add")) hide(cwd, "src");
      return out;
    };
    const result = await run(late.f);
    assert.deepEqual(result.attributesBlocked, ["src/.gitattributes"], JSON.stringify(result));
    assert.equal(headOf(late.f), late.revision);
  });
  await test("K12 writerCommit: a change someone else stages around git add is never dropped", async () => {
    for (const when of ["before", "after"]) {
      const { f, revision } = filterFixture();
      const foreign = cwd => {
        const file = path.join(cwd, "docs", "readme.md");
        fs.writeFileSync(file, "user staged\n");
        git(cwd, "add", "docs/readme.md");
        fs.writeFileSync(file, "readme\n");
      };
      f.deps.git = (cwd, args) => {
        const isAdd = args.includes("add");
        if (isAdd && when === "before") foreign(cwd);
        const out = realGit(cwd, args);
        if (isAdd && when === "after") foreign(cwd);
        return out;
      };
      const result = await run(f);
      assert.equal(result.code, "WRITER_COMMIT_FAILED", JSON.stringify(result));
      assert.equal(headOf(f), revision);
      assert.equal(git(f.repo.wt, "show", ":docs/readme.md"), "user staged", `${when} git add`);
    }
  });
  await test("K8 writerCommit: a driver with an empty name is refused like any other", async () => {
    const c = filterFixture({ attrs: { ".gitattributes": "src/** filter=\n" }, config: {} });
    fs.appendFileSync(path.join(c.f.repo.main, ".git", "config"), `[filter ""]\n\tclean = ${c.script}\n`);
    await assertFilterRefused(c, [{ file: "src/new.txt", driver: "" }], "empty name");
  });
  // K15-K16 (RPL-238 follow-up): no filter runs before or after Codex, with writerCommit on or off.
  // Counts executions of the command per run. `setup` prepares the committed state, `edit` is what Codex does.
  const writeIn = (wt, name, text, mode) => {
    fs.mkdirSync(path.dirname(path.join(wt, name)), { recursive: true });
    fs.writeFileSync(path.join(wt, name), text, mode ? { mode } : {});
  };
  const residualCase = (commit, { setup, config = {}, configure, edit }) => {
    const f = fixture();
    const marker = path.join(f.repo.dir, "residual.marker");
    const script = path.join(f.repo.dir, "residual.sh");
    const evil = `#!/bin/sh\necho run >> '${marker}'\nexec cat\n`;
    fs.writeFileSync(script, evil, { mode: 0o755 });
    setup?.(f.repo.wt);
    git(f.repo.wt, "add", "-A");
    git(f.repo.wt, "commit", "-q", "--allow-empty", "-m", "fixture");
    for (const [key, value] of Object.entries(config)) git(f.repo.main, "config", key, value === "SCRIPT" ? script : value);
    configure?.(f.repo);
    reApprove(f, { revision: headOf(f) });
    f.request.writerCommit = commit;
    const inner = f.deps.spawn;
    let edited = false;
    f.deps.spawn = (exe, args, options) => {
      if (args.includes("exec") && !edited) { edited = true; edit?.(f.repo.wt, script, evil); }
      return inner(exe, args, options);
    };
    const executions = () => {
      const count = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim().split("\n").length : 0;
      fs.rmSync(marker, { force: true });
      return count;
    };
    return { f, script, evil, executions };
  };
  const includeFile = repo => git(repo.main, "config", "include.path", path.join(repo.wt, "src", "shared.gitconfig"));
  const cleanScript = "#!/bin/sh\nexec cat\n";
  const evilConfig = script => `[filter "evil"]\n\tclean = ${script}\n`;
  const residual = {
    "A driver and attributes already in place": { config: { "filter.probe.clean": "SCRIPT" },
      setup: wt => writeIn(wt, ".gitattributes", "src/** filter=probe\n"),
      edit: wt => writeIn(wt, "src/a.txt", "writer\n") },
    "B attributes added by Codex": { config: { "filter.probe.clean": "SCRIPT" }, edit: wt => {
      writeIn(wt, "src/a.txt", "writer\n");
      writeIn(wt, "src/.gitattributes", "* filter=probe\n");
    } },
    "B attributes added by Codex and hidden by an ignore rule": { config: { "filter.probe.clean": "SCRIPT" }, edit: wt => {
      writeIn(wt, "src/a.txt", "writer\n");
      writeIn(wt, "src/.gitignore", "*\n");
      writeIn(wt, "src/.gitattributes", "* filter=probe\n");
    } },
    "C driver script in the repository": { config: { "filter.probe.clean": "./src/clean.sh" },
      setup: wt => { writeIn(wt, ".gitattributes", "src/a.txt filter=probe\n"); writeIn(wt, "src/clean.sh", cleanScript, 0o755); },
      edit: (wt, script, evil) => { writeIn(wt, "src/a.txt", "writer\n"); writeIn(wt, "src/clean.sh", evil); } },
    "C driver script that is itself filtered": { config: { "filter.probe.clean": "./src/clean.sh" },
      setup: wt => { writeIn(wt, ".gitattributes", "src/** filter=probe\n"); writeIn(wt, "src/clean.sh", cleanScript, 0o755); },
      edit: (wt, script, evil) => writeIn(wt, "src/clean.sh", evil) },
    "C driver script that is ignored": { config: { "filter.probe.clean": "./src/clean.sh" },
      setup: wt => { writeIn(wt, ".gitattributes", "src/a.txt filter=probe\n"); writeIn(wt, ".gitignore", "clean.sh\n");
        writeIn(wt, "src/clean.sh", cleanScript, 0o755); },
      edit: (wt, script, evil) => { writeIn(wt, "src/a.txt", "writer\n"); writeIn(wt, "src/clean.sh", evil); } },
    "D config includes a file in the repository": { fromInclude: true, configure: includeFile,
      setup: wt => writeIn(wt, "src/shared.gitconfig", "[core]\n\tquotepath = true\n"),
      edit: (wt, script) => { writeIn(wt, "src/a.txt", "writer\n"); writeIn(wt, "src/.gitattributes", "a.txt filter=evil\n");
        writeIn(wt, "src/shared.gitconfig", evilConfig(script)); } },
    "D included file that is itself filtered": { fromInclude: true, configure: includeFile,
      setup: wt => { writeIn(wt, ".gitattributes", "src/** filter=evil\n"); writeIn(wt, "src/shared.gitconfig", "[core]\n\tquotepath = true\n"); },
      edit: (wt, script) => writeIn(wt, "src/shared.gitconfig", evilConfig(script)) },
  };
  for (const commit of [true, false]) {
    for (const [name, spec] of Object.entries(residual)) {
      await test(`K15 writerCommit ${commit ? "on" : "off"}: no filter runs in this run or the next (${name})`, async () => {
        const c = residualCase(commit, spec);
        c.executions();
        const first = await run(c.f);
        assert.ok(c.f.calls.some(call => call.args.includes("exec")), `Codex must have run: ${JSON.stringify(first)}`);
        const during = c.executions();
        const calls = c.f.calls.length;
        const second = await run(c.f);
        assert.deepEqual([during, c.executions()], [0, 0], "executions in the first and in the next run");
        // A filter that comes from a file in the worktree is refused as an untrusted setting, before anything is listed.
        assert.equal(first.status, commit || spec.fromInclude ? "INDETERMINATE" : "SUCCEEDED", JSON.stringify(first));
        if (spec.fromInclude) assert.equal(first.code, "WRITER_CONFIG_UNTRUSTED", JSON.stringify(first));
        assert.equal(second.code, spec.fromInclude ? "WRITER_CONFIG_UNTRUSTED" : "WRITER_WORKTREE_DIRTY", JSON.stringify(second));
        assert.equal(c.f.calls.length, calls, "the next run must not start Codex");
      });
    }
    await test(`K15 writerCommit ${commit ? "on" : "off"}: no filter from an initialized submodule runs (E)`, async () => {
      const c = residualCase(commit, { setup: wt => nestedRepo(path.join(wt, "src", "sub")) });
      armNested(path.join(c.f.repo.wt, "src", "sub"), c.script);
      c.executions();
      const result = await run(c.f);
      assert.equal(c.executions(), 0, JSON.stringify(result));
      assert.equal(result.code, "WRITER_NESTED_REPOSITORY", JSON.stringify(result));
      assert.equal(c.f.calls.length, 0);
    });
    await test(`K15 writerCommit ${commit ? "on" : "off"}: no filter from a submodule filled during the run runs (E)`, async () => {
      const c = residualCase(commit, { setup: wt => nestedRepo(path.join(wt, "src", "sub")),
        edit: (wt, script) => nestedRepo(path.join(wt, "src", "sub"), script) });
      fs.rmSync(path.join(c.f.repo.wt, "src", "sub"), { recursive: true });
      fs.mkdirSync(path.join(c.f.repo.wt, "src", "sub"));
      c.executions();
      const first = await run(c.f);
      assert.ok(c.f.calls.some(call => call.args.includes("exec")), JSON.stringify(first));
      const during = c.executions();
      const second = await run(c.f);
      assert.deepEqual([during, c.executions()], [0, 0], JSON.stringify([first, second]));
      assert.equal(second.code, "WRITER_NESTED_REPOSITORY", JSON.stringify(second));
    });
    await test(`K16 writerCommit ${commit ? "on" : "off"}: user changes are dirty, out-of-scope changes are caught`, async () => {
      const spec = { config: { "filter.probe.clean": "SCRIPT" }, setup: wt => writeIn(wt, ".gitattributes", "*.bin filter=probe\n*.txt filter=probe\n") };
      const userEdits = { filtered: wt => writeIn(wt, "src/a.txt", "b\n"), unfiltered: wt => writeIn(wt, "docs/readme.md", "user\n"),
        untracked: wt => writeIn(wt, "src/new.bin", "user\n"), deleted: wt => fs.rmSync(path.join(wt, "src", "a.txt")),
        staged: wt => { writeIn(wt, "docs/readme.md", "user\n"); git(wt, "add", "docs/readme.md"); } };
      for (const [name, edit] of Object.entries(userEdits)) {
        const c = residualCase(commit, spec);
        edit(c.f.repo.wt);
        assert.equal((await run(c.f)).code, "WRITER_WORKTREE_DIRTY", name);
        assert.equal(c.f.calls.length, 0, name);
      }
      for (const file of ["docs/readme.md", "docs/out.bin", "docs/new.md"]) {
        const c = residualCase(commit, { ...spec, setup: wt => { spec.setup(wt); writeIn(wt, "docs/out.bin", "x\n"); },
          edit: wt => writeIn(wt, file, "codex\n") });
        const result = await run(c.f);
        assert.equal(result.code, "WRITER_SCOPE_VIOLATION", `${file}: ${JSON.stringify(result)}`);
        assert.deepEqual(result.outOfScope, [file]);
      }
    });
  }
  // K17 (RPL-622): a change that keeps size and mtime is found whatever the git settings or index flags say.
  const editKeepingTimes = file => {
    const { atime, mtime } = fs.statSync(file);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").toUpperCase());
    fs.utimesSync(file, atime, mtime);
  };
  const quietEdit = (file, commit = false) => residualCase(commit, { edit: wt => editKeepingTimes(path.join(wt, file)) });
  // Old file times and an index that recorded them, from an earlier second than the edit: git has no other reason to
  // read the content again.
  const settle = async (c, ...flags) => {
    for (const file of ["src/a.txt", "docs/readme.md"]) fs.utimesSync(path.join(c.f.repo.wt, file), 1000, 1000);
    git(c.f.repo.wt, "status", "--short");
    for (const flag of flags) git(c.f.repo.wt, "update-index", flag, "src/a.txt", "docs/readme.md");
    await new Promise(resolve => setTimeout(resolve, 1100));
  };
  const relaxed = { "core.trustctime": "false", "core.checkStat": "minimal" };
  await test("K17 relaxed stat settings do not hide an out-of-scope change, wherever they are set", async () => {
    const globalFile = path.join(root, "relaxed.gitconfig");
    fs.writeFileSync(globalFile, "[core]\n\ttrustctime = false\n\tcheckStat = minimal\n");
    const places = {
      repository: [relaxed, {}],
      global: [{}, { GIT_CONFIG_GLOBAL: globalFile }],
      environment: [{}, { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.trustctime", GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "core.checkStat", GIT_CONFIG_VALUE_1: "minimal" }],
      parameters: [{}, { GIT_CONFIG_PARAMETERS: "'core.trustctime'='false' 'core.checkstat'='minimal'" }],
    };
    for (const [name, [config, extra]] of Object.entries(places)) {
      const c = quietEdit("docs/readme.md");
      for (const [key, value] of Object.entries(config)) git(c.f.repo.main, "config", key, value);
      await settle(c);
      const saved = Object.fromEntries(Object.keys(extra).map(key => [key, process.env[key]]));
      Object.assign(process.env, extra);
      try {
        const result = await run(c.f);
        assert.equal(result.code, "WRITER_SCOPE_VIOLATION", `${name}: ${JSON.stringify(result)}`);
        assert.deepEqual(result.outOfScope, ["docs/readme.md"], name);
        assert.equal((await run(c.f)).code, "WRITER_WORKTREE_DIRTY", name);
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    }
  });
  await test("K17 relaxed stat settings: an in-scope change is committed", async () => {
    const c = quietEdit("src/a.txt", true);
    for (const [key, value] of Object.entries({ ...relaxed, "core.ignoreStat": "true" })) git(c.f.repo.main, "config", key, value);
    await settle(c);
    const result = await run(c.f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(git(c.f.repo.wt, "diff", "--name-only", "HEAD^", "HEAD"), "src/a.txt");
    assert.equal(git(c.f.repo.wt, "show", "HEAD:src/a.txt"), "A");
  });
  await test("K17 index flags do not hide a change, and unchanged flagged files do not block a run", async () => {
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const outside = quietEdit("docs/readme.md");
      await settle(outside, flag);
      const violation = await run(outside.f);
      assert.equal(violation.code, "WRITER_SCOPE_VIOLATION", `${flag}: ${JSON.stringify(violation)}`);
      const inside = quietEdit("src/a.txt", true);
      await settle(inside, flag);
      const head = headOf(inside.f);
      const refused = await run(inside.f);
      assert.equal(refused.code, "WRITER_COMMIT_FAILED", `${flag}: ${JSON.stringify(refused)}`);
      assert.equal(headOf(inside.f), head, flag);
      assert.equal(git(inside.f.repo.wt, "diff", "--cached", "--name-only"), "", flag);
      const untouched = residualCase(true, { edit: wt => writeIn(wt, "src/new.txt", "new\n") });
      await settle(untouched, flag);
      assert.equal((await run(untouched.f)).status, "SUCCEEDED", flag);
      assert.equal(git(untouched.f.repo.wt, "diff", "--name-only", "HEAD^", "HEAD"), "src/new.txt", flag);
    }
  });
  await test("K17 a sparse checkout still commits, a file created outside of it is caught", async () => {
    for (const file of ["src/new.txt", "docs/readme.md"]) {
      const c = residualCase(true, { edit: wt => writeIn(wt, file, "codex\n") });
      git(c.f.repo.wt, "sparse-checkout", "set", "src");
      git(c.f.repo.wt, "config", "sparse.expectFilesOutsideOfPatterns", "true");
      assert.equal(fs.existsSync(path.join(c.f.repo.wt, "docs", "readme.md")), false);
      const result = await run(c.f);
      assert.equal(result.code ?? result.status, file.startsWith("src/") ? "SUCCEEDED" : "WRITER_SCOPE_VIOLATION",
        JSON.stringify(result));
    }
  });
  // K18 (RPL-623): a command named by a config file inside a worktree never runs under Main.
  const uploadPack = script => `[remote "origin"]\n\tuploadpack = ${script}\n`;
  const packScript = (c, marker) => fs.writeFileSync(c.script, `#!/bin/sh\necho run >> '${marker}'\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
  const shared = "[core]\n\tquotepath = true\n[color]\n\tui = always\n";
  const includeShared = { configure: includeFile, setup: wt => writeIn(wt, "src/shared.gitconfig", shared) };
  await test("K18 a command that Codex adds to an included file runs neither in this run nor in the next", async () => {
    for (const commit of [true, false]) {
      const c = residualCase(commit, { ...includeShared,
        edit: (wt, script) => writeIn(wt, "src/shared.gitconfig", shared + uploadPack(script)) });
      packScript(c, path.join(c.f.repo.dir, "residual.marker"));
      const first = await run(c.f);
      assert.ok(c.f.calls.some(call => call.args.includes("exec")), JSON.stringify(first));
      const during = c.executions(), calls = c.f.calls.length;
      const second = await run(c.f);
      assert.deepEqual([during, c.executions()], [0, 0], "executions in the first and in the next run");
      assert.equal(first.status, "INDETERMINATE", JSON.stringify(first));
      assert.equal(first.code, "WRITER_CONFIG_UNTRUSTED");
      assert.deepEqual(first.configBlocked, ["remote.*.uploadpack"]);
      assert.equal(second.code, "WRITER_CONFIG_UNTRUSTED", JSON.stringify(second));
      assert.equal(c.f.calls.length, calls, "the next run must not start Codex");
      assert.deepEqual(lockFiles(c.f), []);
    }
  });
  await test("K18 command settings from a worktree file are refused before Codex, directly or through another file", async () => {
    const outside = path.join(root, "outside.gitconfig");
    const cases = {
      "core.sshcommand": "[core]\n\tsshCommand = ./x\n",
      "credential.helper": "[credential]\n\thelper = !./x\n",
      "credential.*.helper": "[credential \"https://user:SECRET@example.invalid/a.b\"]\n\thelper = !./x\n",
      "url.*.insteadof": "[url \"ext::./x \"]\n\tinsteadOf = https://\n",
      "remote.*.url": "[remote \"other\"]\n\turl = ext::./x\n",
      "remote.*.fetch": "[remote \"--upload-pack=./x\"]\n\tfetch = x\n",
      "gpg.*.program": "[gpg \"ssh\"]\n\tprogram = ./x\n",
      "include.path": `[include]\n\tpath = ${outside}\n`,
      "includeif.*.path": `[includeIf "gitdir:/SECRET/"]\n\tpath = ${outside}\n`,
      "user.name": "[user]\n\tname = someone else\n",
      "alias.st": "[alias]\n\tst = status\n",
    };
    for (const [key, text] of Object.entries(cases)) {
      const c = residualCase(true, { ...includeShared, setup: wt => writeIn(wt, "src/shared.gitconfig", shared + text) });
      const result = await run(c.f);
      assert.equal(result.code, "WRITER_CONFIG_UNTRUSTED", `${key}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.configBlocked, [key]);
      assert.ok(!JSON.stringify(result).includes("SECRET"), key);
      assert.equal(c.f.calls.length, 0, key);
    }
    const nested = residualCase(true, { ...includeShared, setup: wt => {
      writeIn(wt, "src/shared.gitconfig", "[include]\n\tpath = more.gitconfig\n");
      writeIn(wt, "src/more.gitconfig", uploadPack("./x"));
    } });
    assert.deepEqual((await run(nested.f)).configBlocked, ["remote.*.uploadpack"]);
    // A symlink outside the worktree and another linked worktree lead to files that a Writer can edit as well.
    const linked = residualCase(true, { ...includeShared, setup: wt => writeIn(wt, "src/shared.gitconfig", uploadPack("./x")),
      configure: repo => { const link = path.join(repo.dir, "link.gitconfig");
        fs.symlinkSync(path.join(repo.wt, "src", "shared.gitconfig"), link); git(repo.main, "config", "include.path", link); } });
    assert.equal((await run(linked.f)).code, "WRITER_CONFIG_UNTRUSTED");
    const other = residualCase(true, { configure: repo => {
      const second = path.join(repo.dir, "wt-other");
      git(repo.main, "worktree", "add", "-q", "--detach", second);
      writeIn(second, "src/shared.gitconfig", uploadPack("./x"));
      git(repo.main, "config", "include.path", path.join(second, "src", "shared.gitconfig"));
    } });
    assert.equal((await run(other.f)).code, "WRITER_CONFIG_UNTRUSTED");
  });
  await test("K18 a path that passes through a worktree link counts as coming from the worktree", async () => {
    const relink = (link, target) => { fs.rmSync(link, { recursive: true }); fs.symlinkSync(target, link); };
    const evilDir = (repo, script) => {
      const dir = fs.mkdtempSync(path.join(repo, "evil-"));
      fs.writeFileSync(path.join(dir, "shared.gitconfig"), uploadPack(script));
      return dir;
    };
    const cases = { // what the user's config includes, and the link that Codex puts in its place
      file: ["src/conf/shared.gitconfig", (wt, dir) => relink(path.join(wt, "src/conf/shared.gitconfig"), path.join(dir, "shared.gitconfig"))],
      directory: ["src/conf/shared.gitconfig", (wt, dir) => relink(path.join(wt, "src/conf"), dir)],
      "directory followed by ..": ["src/conf/../shared.gitconfig", (wt, dir) => {
        fs.mkdirSync(path.join(dir, "sub")); relink(path.join(wt, "src/conf"), path.join(dir, "sub")); }],
    };
    for (const [name, [file, edit]] of Object.entries(cases)) {
      for (const outer of [false, true]) { // directly, or through a link of the user that is outside the worktree
        const c = residualCase(false, {
          setup: wt => { writeIn(wt, "src/conf/shared.gitconfig", shared); writeIn(wt, "src/shared.gitconfig", shared); },
          configure: repo => {
            const link = path.join(repo.dir, "user-link"), target = `${repo.wt}/${file}`;
            if (outer) fs.symlinkSync(target, link);
            git(repo.main, "config", "include.path", outer ? link : target);
          },
          edit: (wt, script) => edit(wt, evilDir(path.dirname(wt), script)) });
        packScript(c, path.join(c.f.repo.dir, "residual.marker"));
        const result = await run(c.f);
        assert.equal(c.executions(), 0, `${name}, outer ${outer}: ${JSON.stringify(result)}`);
        assert.equal(result.code, "WRITER_CONFIG_UNTRUSTED", `${name}, outer ${outer}: ${JSON.stringify(result)}`);
      }
    }
    const loop = residualCase(false, { ...includeShared, edit: wt => relink(path.join(wt, "src/shared.gitconfig"), "shared.gitconfig") });
    const looped = await run(loop.f);
    assert.equal(looped.status, "INDETERMINATE", JSON.stringify(looped));
  });
  const add = (wt, text) => writeIn(wt, "src/shared.gitconfig", shared + text);
  const cases = {
    "core.excludesfile": wt => { writeIn(wt, "src/ignore", "/docs/new.md\n"); add(wt, `[core]\n\texcludesFile = ${wt}/src/ignore\n`);
      writeIn(wt, "docs/new.md", "x\n"); },
    "core.ignorecase": wt => { add(wt, "[core]\n\tignoreCase = true\n"); writeIn(wt, "docs/README.md", "x\n"); },
    "core.filemode": wt => { add(wt, "[core]\n\tfileMode = false\n"); fs.chmodSync(path.join(wt, "docs/readme.md"), 0o755); },
    "http.cookiefile": wt => add(wt, "[http]\n\tcookieFile = ./x\n"),
  };
  for (const [key, edit] of Object.entries(cases)) {
    await test("K18 a setting that Codex adds cannot hide a change or name a file to write: " + key, async () => {
      const result = await run(residualCase(true, { ...includeShared, edit }).f);
      assert.equal(result.code, "WRITER_CONFIG_UNTRUSTED", `${key}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.configBlocked, [key]);
    });
  }
  // The user's own settings come first in .git/config, so a file included after them can replace their values.
  const afterUser = text => ({ setup: includeShared.setup,
    configure: repo => { fs.appendFileSync(path.join(repo.main, ".git", "config"), text); includeFile(repo); } });
  await test("K18 a worktree file cannot replace an alias that a command of the user relies on", async () => {
    const c = residualCase(false, { ...afterUser(`[alias]\n\tpk = !git-upload-pack\n${uploadPack("git pk")}`),
      edit: (wt, script) => writeIn(wt, "src/shared.gitconfig", `${shared}[alias]\n\tpk = !${script}\n`) });
    packScript(c, path.join(c.f.repo.dir, "residual.marker"));
    const results = [await run(c.f), await run(c.f)];
    assert.ok(c.f.calls.some(call => call.args.includes("exec")), JSON.stringify(results));
    assert.equal(c.executions(), 0, JSON.stringify(results));
    for (const result of results) assert.deepEqual([result.code, result.configBlocked], ["WRITER_CONFIG_UNTRUSTED", ["alias.pk"]]);
  });
  await test("K18 a worktree file cannot switch off a filter of the user to get a file committed unconverted", async () => {
    const base = afterUser('[filter "enc"]\n\tclean = rev\n\trequired = true\n');
    const c = residualCase(true, { ...base, setup: wt => { base.setup(wt); writeIn(wt, ".gitattributes", "*.sec filter=enc\n"); },
      edit: wt => { writeIn(wt, "src/p.sec", "plain\n");
        writeIn(wt, "src/shared.gitconfig", `${shared}[filter "enc"]\n\tclean =\n\trequired = false\n`); } });
    const head = headOf(c.f), result = await run(c.f);
    assert.equal(headOf(c.f), head, `nothing may be committed: ${JSON.stringify(result)}`);
    assert.equal(result.code, "WRITER_CONFIG_UNTRUSTED", JSON.stringify(result));
    assert.deepEqual(result.configBlocked, ["filter.*.clean", "filter.*.required"]);
  });
  await test("K18 a worktree file may include another one only without a condition", async () => {
    for (const [section, blocked] of [["include", undefined], ['includeIf "gitdir:/SECRET/"', ["includeif.*.path"]]]) {
      const c = residualCase(true, { ...includeShared, setup: wt => { writeIn(wt, "src/more.gitconfig", shared);
        writeIn(wt, "src/shared.gitconfig", `[${section}]\n\tpath = more.gitconfig\n`); },
        edit: wt => writeIn(wt, "src/a.txt", "writer\n") });
      const result = await run(c.f);
      assert.equal(result.code ?? result.status, blocked ? "WRITER_CONFIG_UNTRUSTED" : "SUCCEEDED", JSON.stringify(result));
      assert.deepEqual(result.configBlocked, blocked);
    }
  });
  await test("K18 trace2 settings never write a file, not even before the settings are checked", async () => {
    const saved = process.env.GIT_CONFIG_GLOBAL;
    try {
      for (const target of ["normalTarget", "perfTarget", "eventTarget"]) {
        const victim = path.join(root, `victim-${++seq}`);
        fs.writeFileSync(victim, "user data\n");
        const trace = `[trace2]\n\t${target} = ${victim}\n`;
        const c = residualCase(false, { setup: wt => writeIn(wt, "src/shared.gitconfig", shared),
          edit: wt => writeIn(wt, "src/shared.gitconfig", shared + trace) });
        process.env.GIT_CONFIG_GLOBAL = path.join(c.f.repo.dir, "global.gitconfig");
        fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, `[include]\n\tpath = ${c.f.repo.wt}/src/shared.gitconfig\n`);
        const results = [await run(c.f), await run(c.f)];
        assert.equal(fs.readFileSync(victim, "utf8"), "user data\n", target);
        for (const result of results) assert.equal(result.code, "WRITER_CONFIG_UNTRUSTED", JSON.stringify(result));
        // The setting itself works: without the runner's environment git does write there.
        git(c.f.repo.main, "rev-parse", "HEAD");
        assert.notEqual(fs.readFileSync(victim, "utf8"), "user data\n", target);
      }
    } finally { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; }
  });
  await test("K18 accepted settings do not change what is found", async () => {
    const accepted = shared + "[color]\n\tdiff = always\n[color \"diff\"]\n\tnew = red\n[core]\n\tquotepath = false\n";
    for (const file of ["src/a.txt", "docs/readme.md", "docs/\u00e9.md"]) {
      const c = residualCase(true, { ...includeShared, setup: wt => writeIn(wt, "src/shared.gitconfig", accepted),
        edit: wt => writeIn(wt, file, "codex\n") });
      const result = await run(c.f);
      if (file.startsWith("src/")) {
        assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
        assert.equal(git(c.f.repo.main, "-c", "color.ui=never", "show", "--format=", "--name-only", result.writer.commit), file);
      } else assert.deepEqual([result.code, result.outOfScope], ["WRITER_SCOPE_VIOLATION", [file]], JSON.stringify(result));
    }
  });
  await test("K18 command settings of the user keep working, and so does a harmless included file", async () => {
    const places = {
      repository: (c, text) => fs.appendFileSync(path.join(c.f.repo.main, ".git", "config"), text),
      "file outside the repository": (c, text) => {
        const file = path.join(c.f.repo.dir, "user.gitconfig");
        fs.writeFileSync(file, text);
        git(c.f.repo.main, "config", "--add", "include.path", file);
      },
      global: (c, text) => {
        const file = path.join(c.f.repo.dir, "global.gitconfig");
        fs.writeFileSync(file, text);
        process.env.GIT_CONFIG_GLOBAL = file;
      },
      "configuration of one worktree": (c, text) => {
        git(c.f.repo.main, "config", "extensions.worktreeConfig", "true");
        fs.writeFileSync(git(c.f.repo.wt, "rev-parse", "--path-format=absolute", "--git-path", "config.worktree"), text);
      },
    };
    const saved = process.env.GIT_CONFIG_GLOBAL;
    for (const [name, place] of Object.entries(places)) {
      const c = residualCase(true, { ...includeShared, edit: wt => writeIn(wt, "src/a.txt", "writer\n") });
      packScript(c, path.join(c.f.repo.dir, "residual.marker"));
      try {
        place(c, `${uploadPack(c.script)}[credential]\n\thelper = !./x\n[core]\n\tsshCommand = ssh -v\n\tfileMode = true\n[http]\n\tcookieFile = ./none\n[user]\n\tname = the user\n[alias]\n\tst = status\n[filter "x"]\n\tclean = cat\n`);
        const result = await run(c.f);
        assert.equal(result.status, "SUCCEEDED", `${name}: ${JSON.stringify(result)}`);
        assert.equal(c.executions(), 2, `${name}: the user's own command runs before and after Codex`);
        assert.equal(git(c.f.repo.wt, "diff", "--name-only", "HEAD^", "HEAD"), "src/a.txt", name);
      } finally { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; }
    }
  });
  await test("K18 a configuration that cannot be read is refused", async () => {
    const f = fixture();
    f.deps.git = (cwd, args) => {
      if (args.includes("--show-origin")) throw new Error("config fault");
      return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    };
    assert.equal((await run(f)).code, "WRITER_GUARD_UNAVAILABLE");
    assert.equal(f.calls.length, 0);
  });
  // Real git-lfs, configured in the repository only. A skipped case is reported and not counted as passed.
  let skipped = 0;
  if (spawnSync("git-lfs", ["version"]).status !== 0) {
    skipped++;
    console.log("SKIP K16 git-lfs: git-lfs is not installed, clean git-lfs worktrees were NOT checked");
  } else {
    await test("K16 git-lfs: clean worktrees are never refused, a touched file is dirty until git status", async () => {
      const f = fixture();
      for (const [key, value] of [["clean", "git-lfs clean -- %f"], ["smudge", "git-lfs smudge -- %f"],
        ["process", "git-lfs filter-process"], ["required", "true"]]) git(f.repo.main, "config", `filter.lfs.${key}`, value);
      writeIn(f.repo.main, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      for (let i = 0; i < 20; i++) writeIn(f.repo.main, `docs/f${i}.bin`, `large content ${i}\n`);
      git(f.repo.main, "add", "-A");
      git(f.repo.main, "commit", "-q", "-m", "lfs");
      assert.match(git(f.repo.main, "cat-file", "-p", "HEAD:docs/f0.bin"), /^version https:\/\/git-lfs/);
      const revision = git(f.repo.main, "rev-parse", "HEAD");
      let flagged = 0, last;
      for (let i = 0; i < 20; i++) {
        last = path.join(f.repo.dir, `lfs-${i}`);
        git(f.repo.main, "worktree", "add", "-q", "--detach", last);
        if (git(last, "-c", "filter.lfs.clean=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false",
          "diff", "--name-only", "HEAD") !== "") flagged++;
        reApprove(f, { worktreePath: last, revision }, { worktreePath: last });
        f.request.writerCommit = i % 2 === 0;
        const result = await run(f);
        assert.equal(result.status, "SUCCEEDED", `worktree ${i}: ${JSON.stringify(result)}`);
      }
      assert.ok(flagged > 0, "the case must include worktrees that look changed with filters off");
      const file = path.join(last, "docs", "f0.bin");
      fs.utimesSync(file, new Date(1000), new Date(1000));
      assert.equal((await run(f)).code, "WRITER_WORKTREE_DIRTY");
      git(last, "status", "--short");
      assert.equal((await run(f)).status, "SUCCEEDED");
      writeIn(last, "docs/f0.bin", "large content X\n");
      assert.equal((await run(f)).code, "WRITER_WORKTREE_DIRTY");
    });
    await test("K16 git-lfs: a clean worktree in which 2500 files look changed still runs", async () => {
      const f = fixture();
      git(f.repo.main, "config", "filter.lfs.clean", "git-lfs clean -- %f");
      git(f.repo.main, "config", "filter.lfs.process", "git-lfs filter-process");
      writeIn(f.repo.main, ".gitattributes", "*.bin filter=lfs -text\n");
      for (let i = 0; i < 2500; i++) writeIn(f.repo.main, `docs/${"n".repeat(60)}-${i}.bin`, `content ${i}\n`);
      git(f.repo.main, "add", "-A");
      git(f.repo.main, "commit", "-q", "-m", "lfs");
      const wt = path.join(f.repo.dir, "lfs-many");
      git(f.repo.main, "worktree", "add", "-q", "--detach", wt);
      // An index older than every file makes git compare the content of all of them.
      fs.utimesSync(git(wt, "rev-parse", "--path-format=absolute", "--git-path", "index"), new Date(1000), new Date(1000));
      reApprove(f, { worktreePath: wt, revision: git(wt, "rev-parse", "HEAD") }, { worktreePath: wt });
      for (const commit of [true, false]) {
        f.request.writerCommit = commit;
        const result = await run(f);
        assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
      }
    });
  }
  // K4-K6: faults injected after the commit. The commit exists, so the outcome must be INDETERMINATE, never SUCCEEDED.
  await test("K4-K6 writerCommit: post-commit verification failures are INDETERMINATE WRITER_COMMIT_FAILED", async () => {
    const faults = {
      "K4 parent mismatch": (cwd, args, out) => args.includes("HEAD^") ? `${"f".repeat(40)}\n` : out,
      "K5 committed paths differ from the pending set": (cwd, args, out) =>
        args.includes("--name-only") && args.some(a => /^[0-9a-f]{40}$/.test(a)) ? "docs/forged.md\0" : out,
      "K6 dirty after commit": (cwd, args, out, state) => {
        if (!state.lateWritten) { state.lateWritten = true; fs.writeFileSync(path.join(cwd, "src", "late.txt"), "late\n"); }
        return out;
      },
    };
    for (const [name, fault] of Object.entries(faults)) {
      const f = fixture({ scenario: "edit_in_scope_uncommitted" });
      f.request.writerCommit = true;
      const state = { committed: false, lateWritten: false };
      f.deps.git = (cwd, args) => {
        const out = realGit(cwd, args);
        if (args.includes("commit")) state.committed = true;
        return state.committed ? fault(cwd, args, out, state) : out;
      };
      const result = await run(f);
      assert.equal(result.status, "INDETERMINATE", `${name}: ${JSON.stringify(result)}`);
      assert.equal(result.code, "WRITER_COMMIT_FAILED", name);
      assert.equal(result.retryAllowed, false, name);
      assert.equal(result.writer.commit, undefined, name);
      assert.deepEqual(lockFiles(f), [], `${name}: locks released`);
    }
  });

  // Model policy gate (RPL-224) on the Writer path: refusals happen before any process starts.
  await test("policy (a) writer: tuple outside the policy is refused, nothing spawned", async () => {
    const f = fixture(); f.request.effort = "xhigh";
    const result = await run(f);
    assert.equal(result.status, "BLOCKED"); assert.equal(result.code, "EFFORT_DISABLED");
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.taskLock), false, "lease must not be left behind");
    assert.equal(fs.existsSync(f.worktreeLock), false, "lease must not be left behind");
  });
  await test("policy (b) writer: missing policy fails closed, nothing spawned", async () => {
    const f = fixture(); f.deps.env = { ...f.deps.env, XDG_CONFIG_HOME: policyFixture(root, null) };
    const result = await run(f);
    assert.equal(result.status, "BLOCKED"); assert.equal(result.code, "POLICY_MISSING");
    assert.equal(f.calls.length, 0);
  });
  await test("policy (c) writer: allowed tuple still runs", async () => {
    const f = fixture();
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.ok(f.calls.some(call => call.args.includes("exec")));
  });
  // RPL-534: a FAILED Writer result is appended to the repeated-failure ledger through deps.failureLedger.
  await test("RPL-534 FAILED Writer result is recorded with the writer key and the task scope", async () => {
    const f = fixture({ scenario: "edit_out_of_scope_worktree" });
    const recorded = [];
    f.deps.failureLedger = { record: input => { recorded.push(input); return { recorded: true, status: "ALLOW",
      code: "FIRST_OCCURRENCE", occurrences: 1 }; } };
    const result = await run(f);
    assert.equal(result.status, "FAILED", JSON.stringify(result));
    assert.equal(result.code, "WRITER_SCOPE_VIOLATION");
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].scope, taskId);
    assert.equal(recorded[0].source, "writer");
    assert.equal(recorded[0].invariantKey, "writer:writer_scope_violation");
    assert.equal(result.ledgerKey, "writer:writer_scope_violation");
    assert.deepEqual(lockFiles(f), []);
  });
  await test("RPL-534 the second identical Writer failure in the real ledger is STOP", async () => {
    const ledgerRepo = fs.mkdtempSync(path.join(root, "ledger-repo-"));
    execFileSync("git", ["init", "-q", ledgerRepo]);
    const stateRootOverride = fs.mkdtempSync(path.join(root, "ledger-state-"));
    const failureLedger = { record: input => recordFailure(ledgerRepo, input, { stateRootOverride }) };
    const first = fixture({ scenario: "edit_out_of_scope_worktree" });
    first.deps.failureLedger = failureLedger;
    const r1 = await run(first);
    assert.equal(r1.failureLedger.status, "ALLOW", JSON.stringify(r1));
    assert.equal(r1.failureLedger.occurrences, 1);
    const second = fixture({ scenario: "edit_out_of_scope_worktree" });
    second.deps.failureLedger = failureLedger;
    const r2 = await run(second);
    assert.equal(r2.code, "WRITER_SCOPE_VIOLATION");
    assert.equal(r2.failureLedger.status, "STOP", JSON.stringify(r2));
    assert.equal(r2.failureLedger.occurrences, 2);
  });
  await test("RPL-534 a ledger write failure turns the FAILED result into INDETERMINATE (fail closed)", async () => {
    const f = fixture({ scenario: "edit_out_of_scope_worktree" });
    f.deps.failureLedger = { record: () => { throw new Error("ledger unavailable"); } };
    const result = await run(f);
    assert.equal(result.status, "INDETERMINATE", JSON.stringify(result));
    assert.equal(result.code, "FAILURE_LEDGER_WRITE_FAILED");
    assert.equal(result.priorCode, "WRITER_SCOPE_VIOLATION");
    assert.equal(result.retryAllowed, false);
  });
  // RPL-543 MINOR 1: the ledger write is awaited, and only recorded === true counts as a recorded failure.
  await test("RPL-543 a ledger answer without recorded === true turns the FAILED result into INDETERMINATE", async () => {
    const f = fixture({ scenario: "edit_out_of_scope_worktree" });
    f.deps.failureLedger = { record: () => ({ status: "ALLOW", code: "FIRST_OCCURRENCE", occurrences: 1 }) };
    const result = await run(f);
    assert.equal(result.status, "INDETERMINATE", JSON.stringify(result));
    assert.equal(result.code, "FAILURE_LEDGER_WRITE_FAILED");
    assert.equal(result.priorCode, "WRITER_SCOPE_VIOLATION");
    assert.equal(result.retryAllowed, false);
  });
  await test("RPL-543 an async ledger write is awaited and its decision is reported, not a pending promise", async () => {
    const f = fixture({ scenario: "edit_out_of_scope_worktree" });
    f.deps.failureLedger = { record: async () => ({ recorded: true, status: "STOP", code: "SECOND_OCCURRENCE",
      occurrences: 2 }) };
    const result = await run(f);
    assert.equal(result.status, "FAILED", JSON.stringify(result));
    assert.equal(result.failureLedger.status, "STOP", JSON.stringify(result));
    assert.equal(result.failureLedger.occurrences, 2);
  });
  await test("RPL-543 an async ledger write that rejects turns the FAILED result into INDETERMINATE", async () => {
    const f = fixture({ scenario: "edit_out_of_scope_worktree" });
    f.deps.failureLedger = { record: async () => { throw new Error("ledger unavailable"); } };
    const result = await run(f);
    assert.equal(result.status, "INDETERMINATE", JSON.stringify(result));
    assert.equal(result.code, "FAILURE_LEDGER_WRITE_FAILED");
    assert.equal(result.retryAllowed, false);
  });
  await test("RPL-534 a SUCCEEDED Writer result is not recorded in the failure ledger", async () => {
    const f = fixture({ scenario: "ok" });
    let calls = 0;
    f.deps.failureLedger = { record: () => { calls += 1; return {}; } };
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.equal(calls, 0);
  });
  console.log(`cross-runtime writer tests passed: ${count}${skipped ? `, skipped: ${skipped}` : ""}`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
