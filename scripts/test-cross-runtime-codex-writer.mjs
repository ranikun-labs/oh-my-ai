#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCodexWriter } from "./lib/cross-runtime-codex-runner.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "writer-tests-"));
const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const node = fs.realpathSync.native(process.execPath);
const thread = "00000000-0000-0000-0000-000000000001";
const taskId = "RPL-TEST-1";
let count = 0;
let seq = 0;

async function test(name, fn) {
  try { await fn(); count++; } catch (error) { error.message = `${name}: ${error.message}`; throw error; }
}

// Linked worktree by default. Options simulate main checkout, subdirectory, or git failure.
function gitStub({ main = false, top, fail = false, heads = ["pre-sha", "post-sha"] } = {}) {
  let next = 0;
  const git = (cwd, args) => {
    if (fail) throw new Error("fatal: not a git repository");
    if (args.includes("--show-toplevel")) {
      const gitDir = main ? path.join(root, ".git") : path.join(root, ".git", "worktrees", "wt");
      return [gitDir, path.join(root, ".git"), top ?? fs.realpathSync.native(cwd)].join("\n");
    }
    if (args.join(" ") === "rev-parse HEAD") return heads[next++];
    throw new Error(`unexpected git args ${args.join(" ")}`);
  };
  return git;
}

function fixture({ scenario = "ok", extraEnv = {}, git = gitStub() } = {}) {
  const worktree = path.join(root, "wt");
  fs.mkdirSync(worktree, { recursive: true });
  const home = fs.mkdtempSync(path.join(root, "home-"));
  const stateRoot = fs.mkdtempSync(path.join(root, "state-"));
  const record = path.join(root, `record-${++seq}.json`);
  const env = { ...process.env, CODEX_HOME: home, ...extraEnv };
  const calls = [];
  const shim = (exe, args, options) => {
    calls.push({ exe, args, options });
    if (exe !== node) return spawn(exe, args, options);
    return spawn(process.execPath, [fake, ...args], { ...options,
      env: { ...options.env, FAKE_CODEX_SCENARIO: scenario, FAKE_CODEX_RECORD: record, ...extraEnv } });
  };
  const killTree = async ({ child }) => { try { child.kill("SIGKILL"); } catch {} return true; };
  const request = { writerLease: { taskId, attemptId: "attempt-1", worktreePath: worktree,
    ownerApprovalRef: "owner-approval-test" }, mode: "NEW", model: "test-model", effort: "low",
  promptText: "private prompt marker", timeoutMs: 5000, usageCeilingPercent: 80,
  configuredExecutablePath: node };
  const deps = { spawn: shim, env, codexHome: home, tmpDir: root, killTree, git, stateRoot };
  const lockFile = path.join(stateRoot, "writer-locks", `${taskId}.lock`);
  return { request, deps, worktree, stateRoot, lockFile, record, calls };
}

const run = f => runCodexWriter(f.request, f.deps);
const execArgs = f => JSON.parse(fs.readFileSync(f.record, "utf8")).argv;

try {
  await test("missing or empty lease blocks before any spawn", async () => {
    const f = fixture();
    delete f.request.writerLease;
    assert.equal((await run(f)).code, "WRITER_LEASE_REQUIRED");
    for (const patch of [{ ownerApprovalRef: "" }, { ownerApprovalRef: "  " }, { attemptId: "" },
      { taskId: "../escape" }]) {
      const g = fixture(); Object.assign(g.request.writerLease, patch);
      const result = await run(g);
      assert.equal(result.code, "WRITER_LEASE_REQUIRED", JSON.stringify(patch));
      assert.equal(g.calls.length, 0);
    }
  });
  await test("relative worktree path is invalid", async () => {
    const f = fixture(); f.request.writerLease.worktreePath = "relative/wt";
    assert.equal((await run(f)).code, "WRITER_WORKTREE_INVALID");
    assert.equal(f.calls.length, 0);
  });
  await test("main checkout is rejected", async () => {
    const f = fixture({ git: gitStub({ main: true }) });
    const result = await run(f);
    assert.equal(result.code, "WRITER_WORKTREE_INVALID");
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.lockFile), false);
  });
  await test("subdirectory of a worktree is rejected", async () => {
    const f = fixture({ git: gitStub({ top: root }) });
    assert.equal((await run(f)).code, "WRITER_WORKTREE_INVALID");
    assert.equal(f.calls.length, 0);
  });
  await test("non-git directory is rejected", async () => {
    const f = fixture({ git: gitStub({ fail: true }) });
    assert.equal((await run(f)).code, "WRITER_WORKTREE_INVALID");
    assert.equal(f.calls.length, 0);
  });
  await test("held lease blocks and is not released by the second caller", async () => {
    const f = fixture();
    fs.mkdirSync(path.dirname(f.lockFile), { recursive: true });
    fs.writeFileSync(f.lockFile, JSON.stringify({ taskId, attemptId: "other-attempt" }));
    const result = await run(f);
    assert.equal(result.code, "WRITER_LEASE_HELD");
    assert.equal(f.calls.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(f.lockFile, "utf8")).attemptId, "other-attempt");
  });
  await test("success records pre and post HEAD and releases the lease", async () => {
    const f = fixture();
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    assert.deepEqual(result.writer, { taskId, attemptId: "attempt-1", worktreePath: f.worktree,
      preHead: "pre-sha", postHead: "post-sha" });
    const argv = execArgs(f);
    assert.ok(argv.some((arg, i) => arg === "-s" && argv[i + 1] === "workspace-write"));
    assert.ok(argv.some((arg, i) => arg === "-C" && argv[i + 1] === f.worktree));
    assert.equal(fs.existsSync(f.lockFile), false);
    assert.doesNotMatch(JSON.stringify(result), /private prompt marker/);
  });
  await test("lease is released after a failed run", async () => {
    const f = fixture({ scenario: "hang" }); f.request.timeoutMs = 300;
    const result = await run(f);
    assert.equal(result.code, "TIMEOUT");
    assert.equal(fs.existsSync(f.lockFile), false);
    assert.equal(result.writer.attemptId, "attempt-1");
  });
  await test("resume passes thread id and keeps workspace-write", async () => {
    const f = fixture();
    assert.equal((await run(f)).status, "SUCCEEDED");
    f.request.mode = "RESUME"; f.request.resumeThreadId = thread;
    f.request.writerLease.attemptId = "attempt-2";
    const result = await run(f);
    assert.equal(result.status, "SUCCEEDED", JSON.stringify(result));
    const argv = execArgs(f);
    assert.equal(argv[1], "resume");
    assert.equal(argv[2], thread);
    assert.ok(argv.includes("sandbox_mode=workspace-write"));
    assert.equal(result.threadId, thread);
    assert.equal(result.writer.attemptId, "attempt-2");
  });
  await test("read-only path is unchanged by writer mode", async () => {
    const { runCodexReadOnly } = await import("./lib/cross-runtime-codex-runner.mjs");
    const f = fixture();
    const readOnly = { ...f.request, writerLease: undefined, worktreeRoots: [f.worktree], cwd: f.worktree };
    readOnly.sandbox = "workspace-write";
    assert.equal((await runCodexReadOnly(readOnly, f.deps)).code, "WRITER_LEASE_REQUIRED");
    assert.equal(f.calls.length, 0);
    readOnly.sandbox = undefined;
    const ok = await runCodexReadOnly(readOnly, f.deps);
    assert.equal(ok.status, "SUCCEEDED", JSON.stringify(ok));
    assert.ok(execArgs(f).some((arg, i, all) => arg === "-s" && all[i + 1] === "read-only"));
    assert.equal(ok.writer, undefined);
  });
  console.log(`cross-runtime writer tests passed: ${count}`);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
