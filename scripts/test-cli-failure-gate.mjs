#!/usr/bin/env node
// RPL-542 integration tests. The operational CLI entry (main from cross-runtime-codex-run.mjs) drives the real
// Writer runner. Only the Codex spawn is a stub (fake-codex.mjs), so no paid call is made. Every case asserts
// whether a spawn happened, because "blocked before the CLI call" is the property under test.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main } from "./cross-runtime-codex-run.mjs";
import { runCodexRequest, ownerApprovalDigest } from "./lib/cross-runtime-codex-runner.mjs";
import { evaluateFailure, recordApproachChange, recordFailure } from "./lib/failure-ledger.mjs";
import { resolveUserLocalStateLocation } from "./lib/user-local-state.mjs";
import { CAPABILITIES_FILE } from "./lib/model-policy.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-failure-gate-"));
const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const node = fs.realpathSync.native(process.execPath);
const SCOPE_KEY = "writer:writer_scope_violation";
let count = 0;
let seq = 0;

const tuple = effort => ({ provider: "openai", model: "test-model", effort, mode: "standard" });
function activePolicy() {
  return { schema_version: 1, policy_version: "test-v1", previous_version: null, status: "ACTIVE",
    approved_by: "test-owner", approved_at: "2026-12-04T00:00:00Z",
    models: [{ provider: "openai", family: "test-family", version: "1", id: "test-model", enabled: true,
      efforts: { low: true, medium: true, high: true, xhigh: false, max: false },
      modes: { standard: true, fast: false } }],
    roles: { reader: { allowed: [tuple("low")], default: [] }, writer: { allowed: [tuple("low")], default: [] } } };
}
const runtimeEvidence = () => ({ openai: { models: ["test-model"], efforts: ["low", "medium", "high"],
  modes: ["standard"], by_model: { "test-model": { efforts: ["low", "medium", "high"], modes: ["standard"] } } } });
// The operational CLI reads the installed files only: model-policy.json and runtime-capabilities.json under XDG_CONFIG_HOME.
// capState: "valid" installs the evidence, "absent" installs nothing, "invalid" installs a file that is not JSON.
function policyFixture(dir, capState = "valid") {
  const xdg = fs.mkdtempSync(path.join(dir, "xdg-"));
  fs.mkdirSync(path.join(xdg, "oh-my-ai"));
  fs.writeFileSync(path.join(xdg, "oh-my-ai", "model-policy.json"), JSON.stringify(activePolicy()));
  if (capState === "valid") fs.writeFileSync(path.join(xdg, "oh-my-ai", CAPABILITIES_FILE), JSON.stringify(runtimeEvidence()));
  if (capState === "invalid") fs.writeFileSync(path.join(xdg, "oh-my-ai", CAPABILITIES_FILE), "{not json");
  return xdg;
}

async function test(name, fn) {
  try { await fn(); count++; } catch (error) { error.message = `${name}: ${error.message}`; throw error; }
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// A main checkout with one linked worktree (wt) and a bare remote, same shape as the Writer contract tests.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(root, "repo-"));
  const main = path.join(dir, "main");
  fs.mkdirSync(path.join(main, "src"), { recursive: true });
  fs.mkdirSync(path.join(main, "docs"), { recursive: true });
  fs.writeFileSync(path.join(main, "src", "a.txt"), "a\n");
  // The out-of-scope scenario appends to docs/readme.md, so the file must exist in the base commit.
  fs.writeFileSync(path.join(main, "docs", "readme.md"), "readme\n");
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.name", "gate-test");
  git(main, "config", "user.email", "gate-test@example.invalid");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  const wt = path.join(dir, "wt");
  git(main, "worktree", "add", "-q", "-b", `gate-${++seq}`, wt);
  const remote = path.join(dir, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(main, "remote", "add", "origin", remote);
  return { main, wt, remote, dir };
}

// One fixture per case. The spawn shim counts every Codex spawn in f.calls.
function fixture(scenario, task, capState = "valid") {
  const repo = makeRepo();
  const revision = git(repo.wt, "rev-parse", "HEAD");
  const ownerApproval = { taskId: task, worktreePath: repo.wt, revision, scope: ["src/"] };
  const home = fs.mkdtempSync(path.join(root, "home-"));
  fs.copyFileSync(new URL("../AGENTS.md", import.meta.url), path.join(home, "AGENTS.md"));
  const stateRoot = fs.mkdtempSync(path.join(root, "state-"));
  const ledgerRoot = fs.mkdtempSync(path.join(root, "ledger-"));
  const record = path.join(root, `record-${++seq}.json`);
  const state = { scenario };
  const calls = [];
  const env = { ...process.env, CODEX_HOME: home, XDG_CONFIG_HOME: policyFixture(root, capState) };
  const shim = (exe, args, options) => {
    // Only a Codex run (`exec`) counts as a CLI call. Git helpers and the App Server probe pass through uncounted.
    if (exe !== node) return spawn(exe, args, options);
    if (args.includes("exec")) calls.push({ exe, args });
    return spawn(process.execPath, [fake, ...args], { ...options,
      env: { ...options.env, FAKE_CODEX_SCENARIO: state.scenario, FAKE_CODEX_RECORD: record,
        FAKE_CODEX_PUSH_REMOTE: repo.remote } });
  };
  // No modelPolicyRole or runtimeCapabilities here: the CLI supplies them from --role and the installed file.
  const deps = { spawn: shim, env, codexHome: home, tmpDir: root,
    killTree: async ({ child }) => { try { child.kill("SIGKILL"); } catch {} return true; },
    stateRoot };
  const request = { writerLease: { taskId: task, attemptId: "attempt-1", worktreePath: repo.wt, ownerApproval,
    ownerApprovalRef: ownerApprovalDigest(ownerApproval) }, mode: "NEW", model: "test-model", effort: "low",
    timeoutMs: 5000, usageCeilingPercent: 80, configuredExecutablePath: node };
  return { request, deps, repo, calls, state, ledgerRoot };
}

// Re-sign the approval after a deliberate change, so only the intended field differs.
function withWorktree(request, worktreePath, attemptId) {
  const ownerApproval = { ...request.writerLease.ownerApproval, worktreePath };
  const next = JSON.parse(JSON.stringify(request));
  next.writerLease = { ...next.writerLease, worktreePath, ownerApproval, ownerApprovalRef: ownerApprovalDigest(ownerApproval),
    ...(attemptId ? { attemptId } : {}) };
  return next;
}
function withTask(request, task) {
  const ownerApproval = { ...request.writerLease.ownerApproval, taskId: task };
  const next = JSON.parse(JSON.stringify(request));
  next.writerLease = { ...next.writerLease, taskId: task, ownerApproval, ownerApprovalRef: ownerApprovalDigest(ownerApproval) };
  return next;
}

// Runs the real operational entry main() with the real runner. Ledger options are the only thing injected
// besides the spawn stub, so the CLI, not the test, decides the ledger location.
// `wrap` may replace the injected runner deps. The race case uses it to observe the ledger record call.
// argTail defaults to the operator's role flag. Pass [] or other tails to test the CLI's own argument handling.
async function cli(f, request = f.request, wrap = deps => deps, argTail = ["--role", "writer"]) {
  // A failed Writer leaves its out-of-scope edit in the worktree, and the existing dirty check then blocks
  // the next run. An operator would clean it first, so the helper does the same before each CLI call.
  const worktree = request.writerLease.worktreePath;
  try {
    git(worktree, "checkout", "-q", "--", ".");
    git(worktree, "clean", "-fdq");
  } catch {
    // Not a Git worktree (the anchor case). The CLI must block on that itself.
  }
  const dir = fs.mkdtempSync(path.join(root, "req-"));
  const requestPath = path.join(dir, "request.json");
  const promptPath = path.join(dir, "prompt.txt");
  fs.writeFileSync(requestPath, JSON.stringify(request));
  fs.writeFileSync(promptPath, "gate prompt");
  // cliDeps carries the role and installed capabilities that the CLI derived; they are the only source here.
  const run = (req, cliDeps) => runCodexRequest(req, wrap({ ...f.deps, ...(cliDeps || {}) }));
  return main(["--request", requestPath, "--prompt", promptPath, ...argTail], run, undefined,
    { stateRootOverride: f.ledgerRoot, env: f.deps.env });
}

const spawnCount = f => f.calls.length;

await test("RPL-542 first failure allows a retry, the second identical failure is STOP with CRITICAL_REPORT", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-1");
  const r1 = await cli(f);
  assert.equal(spawnCount(f), 1, "first run must spawn");
  assert.equal(r1.exitCode, 5, JSON.stringify(r1.result));
  assert.equal(r1.result.failureLedger.status, "ALLOW", JSON.stringify(r1.result));
  const r2 = await cli(f);
  assert.equal(spawnCount(f), 2, `retry after the first failure must be allowed and spawn: ${JSON.stringify(r2.result)}`);
  assert.equal(r2.result.failureLedger.status, "STOP", JSON.stringify(r2.result));
  assert.equal(r2.exitCode, 2, "CRITICAL_REPORT exit code");
  assert.equal(r2.result.criticalReport.invariantKey, SCOPE_KEY);
  assert.equal(r2.result.criticalReport.decision, "STOP");
});

await test("RPL-542 a blocked strategy is refused before any CLI spawn", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-1");
  await cli(f);
  await cli(f);
  const before = spawnCount(f);
  const r3 = await cli(f);
  assert.equal(r3.exitCode, 3, JSON.stringify(r3.result));
  assert.equal(r3.result.status, "BLOCKED");
  assert.equal(r3.result.code, "FAILURE_LEDGER_STOP");
  assert.equal(spawnCount(f), before, "no spawn for a blocked strategy");
});

await test("RPL-542 approach-change allows a new run, a repeat under the new strategy is CHECKPOINT", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-5");
  await cli(f);
  await cli(f);
  recordApproachChange(f.repo.main, { scope: "RPL-GATE-5", invariantKey: SCOPE_KEY, by: "test-owner",
    reason: "test strategy change", newStrategy: "edit only inside src", ref: "test-ref" }, { stateRootOverride: f.ledgerRoot });
  const before = spawnCount(f);
  const r4 = await cli(f);
  assert.equal(spawnCount(f), before + 1, "approach-change must reopen the gate");
  assert.equal(r4.result.failureLedger.status, "ALLOW", JSON.stringify(r4.result));
  const r5 = await cli(f);
  assert.equal(r5.result.failureLedger.status, "CHECKPOINT", JSON.stringify(r5.result));
  assert.equal(r5.exitCode, 2);
  const r6 = await cli(f);
  assert.equal(r6.result.status, "BLOCKED");
  assert.equal(r6.result.code, "FAILURE_LEDGER_CHECKPOINT", JSON.stringify(r6.result));
});

await test("RPL-542 an independent READY task continues while another task is stopped", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-6");
  await cli(f);
  await cli(f);
  const other = withTask(f.request, "RPL-GATE-7");
  f.state.scenario = "ok";
  const before = spawnCount(f);
  const r = await cli(f, other);
  assert.equal(spawnCount(f), before + 1, "other task must spawn");
  assert.equal(r.result.status, "SUCCEEDED", JSON.stringify(r.result));
  assert.equal(r.exitCode, 0);
});

await test("RPL-542 SHA, Resume (new CLI invocation), attempt and linked worktree changes do not reset the count", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-8");
  await cli(f);
  await cli(f);
  const before = spawnCount(f);
  const r1 = await cli(f, withWorktree(f.request, f.request.writerLease.worktreePath, "attempt-2"));
  assert.equal(r1.result.code, "FAILURE_LEDGER_STOP", JSON.stringify(r1.result));
  assert.equal(spawnCount(f), before, "changed attempt must not reset");
  const linked = path.join(f.repo.dir, "wt2");
  git(f.repo.main, "worktree", "add", "-q", "-b", `gate-wt2-${++seq}`, linked);
  const r2 = await cli(f, withWorktree(f.request, linked, "attempt-3"));
  assert.equal(r2.result.code, "FAILURE_LEDGER_STOP", JSON.stringify(r2.result));
  assert.equal(spawnCount(f), before, "a different linked worktree must not reset");
  const anchored = resolveUserLocalStateLocation(f.repo.main, "diagnostics/failure-ledger.json",
    { stateRootOverride: f.ledgerRoot });
  assert.ok(fs.existsSync(anchored.filePath), "failures from the first worktree live in the anchor ledger");
});

await test("RPL-542 a corrupt ledger is BLOCKED, not PASS, and is not overwritten", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-9");
  await cli(f);
  const location = resolveUserLocalStateLocation(f.repo.main, "diagnostics/failure-ledger.json",
    { stateRootOverride: f.ledgerRoot });
  fs.writeFileSync(location.filePath, "{not json");
  const before = spawnCount(f);
  const r = await cli(f);
  assert.equal(r.exitCode, 3, JSON.stringify(r.result));
  assert.equal(r.result.status, "BLOCKED");
  assert.equal(r.result.code, "FAILURE_LEDGER_UNAVAILABLE");
  assert.equal(spawnCount(f), before, "no spawn on an unreadable ledger");
  assert.equal(fs.readFileSync(location.filePath, "utf8"), "{not json", "the corrupt file must be left as is");
});

await test("RPL-542 a worktree without a usable repository anchor is BLOCKED before spawn", async () => {
  const f = fixture("ok", "RPL-GATE-10");
  const outside = fs.mkdtempSync(path.join(root, "not-git-"));
  const r = await cli(f, withWorktree(f.request, outside));
  assert.equal(r.exitCode, 3, JSON.stringify(r.result));
  assert.equal(r.result.status, "BLOCKED");
  assert.equal(r.result.code, "FAILURE_LEDGER_UNAVAILABLE");
  assert.equal(spawnCount(f), 0, "no spawn without an anchor");
});

// RPL-542 M-01 race: the first failure is already recorded (occurrence 1). The next run fails, and a second run
// starts inside the window where that failure is being recorded. The second run must not spawn once the ledger
// holds STOP, so the spawn count may grow by one only (the first run's own spawn).
await test("RPL-542 race: a run started while a failure is being recorded never spawns after STOP", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-11");
  await cli(f);
  const before = spawnCount(f);
  let racer = null;
  const wrap = deps => ({ ...deps, failureLedger: { record: input => {
    if (racer === null) {
      f.state.scenario = "ok";
      racer = cli(f);
    }
    return deps.failureLedger.record(input);
  } } });
  const first = await cli(f, f.request, wrap);
  assert.equal(first.result.failureLedger.status, "STOP", JSON.stringify(first.result));
  const second = await racer;
  assert.equal(spawnCount(f), before + 1, `only the first run may spawn: ${JSON.stringify(second.result)}`);
  assert.equal(second.result.status, "BLOCKED", JSON.stringify(second.result));
});

// Changed SHA (a new HEAD on the same worktree) must not reset the count for the task.
await test("RPL-542 a new HEAD SHA does not reset the count", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-12");
  await cli(f);
  await cli(f);
  const wt = f.request.writerLease.worktreePath;
  git(wt, "commit", "-q", "--allow-empty", "-m", "rpl-542 test head change");
  const newHead = git(wt, "rev-parse", "HEAD");
  const ownerApproval = { ...f.request.writerLease.ownerApproval, revision: newHead };
  const next = JSON.parse(JSON.stringify(f.request));
  next.writerLease = { ...next.writerLease, ownerApproval, ownerApprovalRef: ownerApprovalDigest(ownerApproval) };
  const before = spawnCount(f);
  const r = await cli(f, next);
  assert.equal(r.result.code, "FAILURE_LEDGER_STOP", JSON.stringify(r.result));
  assert.equal(spawnCount(f), before, "a new SHA must not spawn");
});

// RPL-542 operational-path cases (CLI args and installed-file fixtures only; no runner deps injected).
await test("RPL-542 CLI: two FAILED runs spawn, the third is blocked by FAILURE_LEDGER_STOP and spawns nothing", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-20");
  await cli(f);
  await cli(f);
  assert.equal(spawnCount(f), 2, "the first two runs must spawn");
  const r3 = await cli(f);
  assert.equal(r3.exitCode, 3, JSON.stringify(r3.result));
  assert.equal(r3.result.code, "FAILURE_LEDGER_STOP", JSON.stringify(r3.result));
  assert.equal(spawnCount(f), 2, "the third run must not spawn");
});

await test("RPL-542 CLI: absent installed capabilities give RUNTIME_UNSUPPORTED before any spawn", async () => {
  const f = fixture("ok", "RPL-GATE-21", "absent");
  const r = await cli(f);
  assert.equal(r.exitCode, 3, JSON.stringify(r.result));
  assert.equal(r.result.code, "RUNTIME_UNSUPPORTED", JSON.stringify(r.result));
  assert.equal(spawnCount(f), 0, "no spawn without capabilities");
});

await test("RPL-542 CLI: invalid installed capabilities give RUNTIME_CAPABILITIES_INVALID before any spawn", async () => {
  const f = fixture("ok", "RPL-GATE-22", "invalid");
  const r = await cli(f);
  assert.equal(r.exitCode, 3, JSON.stringify(r.result));
  assert.equal(r.result.status, "BLOCKED");
  assert.equal(r.result.code, "RUNTIME_CAPABILITIES_INVALID", JSON.stringify(r.result));
  assert.equal(spawnCount(f), 0, "no spawn with invalid capabilities");
});

await test("RPL-542 CLI: a missing --role is a usage error (exit 2) and spawns nothing", async () => {
  const f = fixture("ok", "RPL-GATE-23");
  const r = await cli(f, f.request, undefined, []);
  assert.equal(r.exitCode, 2, JSON.stringify(r.result));
  assert.ok(r.error && r.error.includes("--role"), "usage must name the role flag");
  const empty = await cli(f, f.request, undefined, ["--role", ""]);
  assert.equal(empty.exitCode, 2, "an empty role is a usage error too");
  assert.equal(spawnCount(f), 0, "no spawn without a role");
});

await test("RPL-542 CLI: a role outside the policy is ROLE_NOT_ALLOWED before any spawn", async () => {
  const f = fixture("ok", "RPL-GATE-24");
  const r = await cli(f, f.request, undefined, ["--role", "ghost"]);
  assert.equal(r.exitCode, 3, JSON.stringify(r.result));
  assert.equal(r.result.code, "ROLE_NOT_ALLOWED", JSON.stringify(r.result));
  assert.equal(spawnCount(f), 0, "no spawn for a role outside the policy");
});

await test("RPL-542 CLI: --runtime-capabilities is refused as a usage error and spawns nothing", async () => {
  const f = fixture("ok", "RPL-GATE-25");
  const r = await cli(f, f.request, undefined, ["--role", "writer", "--runtime-capabilities", "/tmp/unused.json"]);
  assert.equal(r.exitCode, 2, JSON.stringify(r.result));
  assert.equal(spawnCount(f), 0, "no file argument may replace the installed capabilities");
});

await test("RPL-534 사례 6 CLI: a release blocker blocks before any spawn, approach-change does not reopen it, and the text says so", async () => {
  const f = fixture("ok", "RPL-GATE-26");
  const ledgerOptions = { stateRootOverride: f.ledgerRoot };
  recordFailure(f.repo.main, { scope: "RPL-GATE-26", source: "writer", invariantKey: "writer:release",
    strategy: "출시 차단 기록", releaseBlocker: true }, ledgerOptions);
  recordApproachChange(f.repo.main, { scope: "RPL-GATE-26", invariantKey: "writer:release", by: "test-owner",
    reason: "test strategy change", newStrategy: "new approach", ref: "test-ref" }, ledgerOptions);
  const r = await cli(f);
  assert.equal(r.exitCode, 3, JSON.stringify(r.result));
  assert.equal(r.result.code, "FAILURE_LEDGER_STOP", JSON.stringify(r.result));
  assert.match(r.result.nextAction, /출시 차단/, "the release blocker text must replace the approach-change text");
  assert.doesNotMatch(r.result.nextAction, /approach-change/, "approach-change must not be offered as the way out");
  assert.equal(spawnCount(f), 0, "no spawn while a release blocker is recorded");
});

// RPL-534 요구 4: FAILED 실행의 크리티컬 보고는 자기 키만 보지 않고 범위의 출시 차단을 반영한다.
// 게이트는 실행 전 차단을 먼저 보므로, 차단은 실행 중(기록 직후)에 생기도록 기록 호출을 감싼다.
await test("RPL-534 요구 4 CLI: a FAILED run whose scope gets a release blocker reports the release blocker, not the resume text", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-40");
  const ledgerOptions = { stateRootOverride: f.ledgerRoot };
  const r1 = await cli(f);
  assert.equal(r1.exitCode, 5, JSON.stringify(r1.result));
  const r2 = await cli(f, f.request, deps => ({ ...deps, failureLedger: {
    record: input => {
      const decision = deps.failureLedger.record(input);
      recordFailure(f.repo.main, { scope: "RPL-GATE-40", source: "ci", invariantKey: "writer:other-release",
        strategy: "출시 차단 기록", releaseBlocker: true }, ledgerOptions);
      return decision;
    } } }));
  assert.equal(r2.result.status, "FAILED", JSON.stringify(r2.result));
  assert.equal(r2.exitCode, 2, JSON.stringify(r2.result));
  assert.equal(r2.result.criticalReport.releaseBlocker, true, JSON.stringify(r2.result.criticalReport));
  assert.match(r2.result.criticalReport.nextStep, /출시 차단/);
  assert.doesNotMatch(r2.result.criticalReport.nextStep, /approach-change/, "no resume text when the scope is released-blocked");
});

// RPL-534 사례 6: Writer 실행이 시간 한도(timeoutMs)에 걸려 강제 종료되면, 장부에 "시간 초과"로 남기고
// CHECKPOINT_REQUIRED 보고와 exit 2를 낸다. 가짜 codex(hang)만 쓰며 실제 Codex나 유료 API는 호출하지 않는다.
await test("RPL-534 사례 6 CLI: a Writer run killed by its time limit is recorded as a timeout and exits 2 with CHECKPOINT_REQUIRED", async () => {
  const f = fixture("hang", "RPL-GATE-50");
  f.request.timeoutMs = 300;
  const r = await cli(f);
  assert.equal(spawnCount(f), 1, "the run must spawn once");
  assert.equal(r.result.code, "TIMEOUT", JSON.stringify(r.result));
  assert.equal(r.exitCode, 2, JSON.stringify(r.result));
  assert.equal(r.result.criticalReport.decision, "CHECKPOINT_REQUIRED", JSON.stringify(r.result.criticalReport));
  assert.equal(r.result.criticalReport.invariantKey, "writer:timeout");
  assert.match(r.result.nextAction, /재시도하지/);
  const ledger = evaluateFailure(f.repo.main, { scope: "RPL-GATE-50", invariantKey: "writer:timeout" },
    { stateRootOverride: f.ledgerRoot });
  assert.equal(ledger.occurrences, 1, JSON.stringify(ledger));
  assert.match(ledger.evidence[0].strategy, /시간 초과/);
});

// 예전 버전이 worktree별 파일에 남긴 1회와 이번 1회를 합쳐 판정한다. 따로 판정하면 둘 다 1회라 한 번 더 실행된다.
await test("RPL-534 CLI gate: one legacy worktree failure plus one new failure stops the next Writer run", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-GATE-60");
  const ledgerOptions = { stateRootOverride: f.ledgerRoot };
  recordFailure(f.request.writerLease.worktreePath, { scope: "RPL-GATE-60", source: "writer", invariantKey: SCOPE_KEY,
    strategy: "예전 실패" }, ledgerOptions);
  const legacy = resolveUserLocalStateLocation(f.request.writerLease.worktreePath, "diagnostics/failure-ledger.json",
    ledgerOptions).filePath;
  const bytes = fs.readFileSync(legacy, "utf8");
  const r1 = await cli(f);
  assert.equal(spawnCount(f), 1, "one earlier failure alone must not block");
  assert.equal(r1.exitCode, 2, JSON.stringify(r1.result));
  const r2 = await cli(f);
  assert.equal(r2.result.code, "FAILURE_LEDGER_STOP", JSON.stringify(r2.result));
  assert.equal(spawnCount(f), 1, "no spawn after the merged second failure");
  assert.equal(fs.readFileSync(legacy, "utf8"), bytes, "the legacy file must stay byte-identical");
});

// RPL-168: the CLI must not turn an error that came after the Writer run was called into "not run".
// Runs main() with a caller-supplied run function, so the test controls when the error is thrown.
async function cliWithRun(f, runFn) {
  const dir = fs.mkdtempSync(path.join(root, "req-"));
  const requestPath = path.join(dir, "request.json");
  const promptPath = path.join(dir, "prompt.txt");
  fs.writeFileSync(requestPath, JSON.stringify(f.request));
  fs.writeFileSync(promptPath, "gate prompt");
  return main(["--request", requestPath, "--prompt", promptPath, "--role", "writer"], runFn, undefined,
    { stateRootOverride: f.ledgerRoot, env: f.deps.env });
}
const realRun = f => async (req, cliDeps) => runCodexRequest(req, { ...f.deps, ...(cliDeps || {}) });

await test("RPL-168 (a) an error after the Writer child started is INDETERMINATE, not NOT_RUN, and not retryable", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-168-A");
  const r = await cliWithRun(f, async (req, cliDeps) => {
    await realRun(f)(req, cliDeps);
    throw new Error("lock record rewrite failed");
  });
  assert.equal(spawnCount(f), 1, "the Writer child was started");
  assert.equal(r.exitCode, 4, JSON.stringify(r.result));
  assert.equal(r.result.status, "INDETERMINATE", JSON.stringify(r.result));
  assert.equal(r.result.retryAllowed, false, JSON.stringify(r.result));
  assert.deepEqual(r.result.attemptBoundary, { claim_status: "UNKNOWN", dispatch_status: "UNKNOWN" }, JSON.stringify(r.result));
});

// The real runner throws here: the Writer lock record no longer matches what the runner wrote, so its final
// rewrite fails. The lock must stay held (no automatic release), and the CLI must not report NOT_RUN.
await test("RPL-168 (a2) real runner: a lock record changed at exec makes the runner throw; CLI reports UNKNOWN", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-168-A2");
  const lock = path.join(f.deps.stateRoot, "writer-locks", "task-RPL-168-A2.lock");
  const inner = f.deps.spawn;
  f.deps.spawn = (exe, args, options) => { const child = inner(exe, args, options); if (args.includes("exec")) fs.appendFileSync(lock, " "); return child; };
  const r = await cliWithRun(f, realRun(f));
  assert.equal(spawnCount(f), 1, "the Writer child was started");
  assert.equal(r.exitCode, 4, JSON.stringify(r.result));
  assert.equal(r.result.code, "RUN_OUTCOME_UNKNOWN", JSON.stringify(r.result));
  assert.equal(r.result.status, "INDETERMINATE", JSON.stringify(r.result));
  assert.equal(r.result.retryAllowed, false);
  assert.ok(fs.existsSync(lock), "the lock must stay held");
});

await test("RPL-168 (b) an error before the Writer run is called stays BLOCKED with NOT_RUN and spawns nothing", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-168-B");
  const r = await main(["--request", path.join(root, "missing-request.json"), "--prompt", path.join(root, "missing.txt"),
    "--role", "writer"], async () => { throw new Error("run must not be called"); }, undefined,
    { stateRootOverride: f.ledgerRoot, env: f.deps.env });
  assert.equal(r.exitCode, 3, JSON.stringify(r.result));
  assert.equal(r.result.status, "BLOCKED", JSON.stringify(r.result));
  assert.equal(r.result.code, "REQUEST_INVALID", JSON.stringify(r.result));
  assert.deepEqual(r.result.attemptBoundary, { claim_status: "NOT_ACQUIRED", dispatch_status: "NOT_RUN" });
  assert.equal(spawnCount(f), 0);
});

await test("RPL-168 (c) an error whose start cannot be told apart is UNKNOWN, not retryable", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-168-C");
  const r = await cliWithRun(f, async () => { throw new Error("unexpected before any child"); });
  assert.equal(r.exitCode, 4, JSON.stringify(r.result));
  assert.equal(r.result.status, "INDETERMINATE", JSON.stringify(r.result));
  assert.equal(r.result.retryAllowed, false);
  assert.deepEqual(r.result.attemptBoundary, { claim_status: "UNKNOWN", dispatch_status: "UNKNOWN" }, JSON.stringify(r.result));
  assert.equal(spawnCount(f), 0);
});

await test("RPL-168 (d) an error after the Writer run returned keeps that run's facts and is not reported as NOT_RUN", async () => {
  const f = fixture("edit_out_of_scope_worktree", "RPL-168-D");
  const r = await cliWithRun(f, async (req, cliDeps) => {
    const real = await realRun(f)(req, cliDeps);
    let first = true;
    // The first read of failureLedger fails, which is where the CLI post-processing reads it.
    return { ...real, get failureLedger() { if (first) { first = false; throw new Error("post-run view failed"); } return real.failureLedger; } };
  });
  assert.equal(spawnCount(f), 1, "the Writer child was started");
  assert.equal(r.exitCode, 4, JSON.stringify(r.result));
  assert.equal(r.result.status, "INDETERMINATE", JSON.stringify(r.result));
  assert.equal(r.result.priorStatus, "FAILED", JSON.stringify(r.result));
  assert.equal(r.result.retryAllowed, false);
  assert.ok(r.result.writer && r.result.writer.taskId === "RPL-168-D", JSON.stringify(r.result));
  assert.notEqual(r.result.code, "REQUEST_INVALID", JSON.stringify(r.result));
  assert.equal(r.result.code, "POST_RUN_ERROR", JSON.stringify(r.result));
  assert.match(r.result.nextAction, /후처리에 실패/, JSON.stringify(r.result));
  assert.match(r.result.nextAction, /자동 재시도 금지/, JSON.stringify(r.result));
  assert.ok(r.result.failureLedger && r.result.failureLedger.status === "ALLOW", JSON.stringify(r.result));
});

console.log(`cli failure gate tests passed: ${count}`);
fs.rmSync(root, { recursive: true, force: true });
