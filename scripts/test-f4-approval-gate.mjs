#!/usr/bin/env node
// F4 Owner approval gate tests (before the runner is called for B and later tasks). Uses a real continuation
// ledger (temp dir), the in-memory Checkpoint store with revision CAS, and fake source/runner/approval/HEAD doubles.
// No Codex binary, git repository or network is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createContinuationLedger, createF4AutoContinue } from "./lib/f4-auto-continue.mjs";
import { createF4ScopePreservingCheckpoint } from "./lib/f4-scope-preservation-checkpoint.mjs";
import { ownerApprovalDigest } from "./lib/cross-runtime-codex-runner.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "f4-approval-gate-tests-"));
const ISSUE_URI = "https://ranikunlabs.atlassian.net/rest/api/3/search";
const WT = "/nonexistent/wt";
const HEAD0 = "a".repeat(40); // HEAD when the Owner approved B (before A ran)
const HEAD1 = "b".repeat(40); // HEAD after A's Writer commit
const HEAD2 = "c".repeat(40);
const approvedScope = {
  objectiveId: "RPL-112",
  scopeRevision: "RPL-112/comment/10729",
  source: { uri: "https://ranikunlabs.atlassian.net/browse/RPL-112", revision: "RPL-112/comment/10729", coverage: "COMPLETE" },
  requiredSources: [{ uri: ISSUE_URI }],
  items: [
    { id: "A", primaryJira: "A", owner: "A" },
    { id: "B", primaryJira: "B", owner: "B" },
    { id: "C", primaryJira: "C", owner: "C" },
  ],
};
// RPL-168: the engine needs a declared dependsOn on every task; the Checkpoint projection takes the scope without it.
const engineScope = { ...approvedScope, items: approvedScope.items.map(item => ({ ...item, dependsOn: [] })) };
const approvalFor = (taskId, revision) => ({ taskId, worktreePath: WT, revision, scope: ["scripts/"] });
const succeed = () => ({ status: "SUCCEEDED" });
const observationsOf = statuses => Object.keys(statuses).map(id => ({ id, status: statuses[id] }));

let count = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    count += 1;
    process.stdout.write(`PASS ${name}\n`);
  } catch (error) {
    failed += 1;
    process.stderr.write(`FAIL ${name}\n${error.stack ?? error}\n`);
  }
}

// approvals: Owner-recorded approval per task (null = none). approvalReads: per-task queue of values returned by the
// next reads (used to change the approval between buildRequest and the runner). forged: per-task approval the
// buildRequest puts in the lease instead of the recorded one. headQueue: HEAD values returned before head.value.
function build({ statuses, plan = {} }) {
  const ledger = createContinuationLedger(fs.mkdtempSync(path.join(root, "state-")));
  const store = {
    value: null,
    saves: [],
    async readCheckpoint() { return { ok: true, value: store.value }; },
    async compareAndSetCheckpoint({ expectedRevision, checkpoint }) {
      if ((store.value?.checkpointRevision ?? null) !== expectedRevision) return { ok: false };
      store.value = checkpoint;
      store.saves.push(checkpoint);
      return { ok: true };
    },
  };
  const source = {
    statuses: { ...statuses },
    async observe() {
      return { sourceUri: ISSUE_URI, sourceRevision: "jira-snapshot/rev-1", expectedPriorRevision:
        store.value?.sourceCoverage.find(row => row.uri === ISSUE_URI)?.revision ?? null,
      refreshScope: "FULL_SOURCE", coverage: "COMPLETE", partialReasons: [],
      observations: observationsOf(source.statuses) };
    },
  };
  const approvals = Object.fromEntries(Object.keys(statuses).map(id => [id, approvalFor(id, HEAD0)]));
  const approvalReads = {};
  const forged = {};
  const throwOn = new Set();
  const beforeStart = {}; // per task: hook run right before the Writer's last check (simulates a racing change)
  const head = { value: HEAD0, queue: [], throws: false, onRead: null };
  const calls = [];
  let attempts = 0;
  const runner = async request => {
    // Models the Writer's last check: a failed preStartCheck means the Writer never starts (no call is logged).
    if (beforeStart[request.taskId]) beforeStart[request.taskId]();
    if (request.preStartCheck && !(await request.preStartCheck())) {
      return { status: "BLOCKED", code: "OWNER_APPROVAL_CHANGED" };
    }
    calls.push(request);
    const outcome = (plan[request.taskId] ?? succeed)(request);
    if (outcome.status === "SUCCEEDED") source.statuses[request.taskId] = "DONE";
    return outcome;
  };
  const readOwnerApproval = async ({ taskId }) => {
    if (throwOn.has(taskId)) throw new Error("approval store unavailable");
    if (approvalReads[taskId]?.length) return approvalReads[taskId].shift();
    return approvals[taskId] ?? null;
  };
  const readWorktreeHead = async () => {
    if (head.throws) throw new Error("git unavailable");
    const value = head.queue.length > 0 ? head.queue.shift() : head.value;
    // Models the async HEAD lookup: the test hook runs while the read is in flight, then the read resolves.
    if (head.onRead) await head.onRead();
    await new Promise(resolve => setImmediate(resolve));
    return value;
  };
  const engine = createF4AutoContinue({
    ledger, checkpointStore: store, approvedScope: engineScope, observeSource: source.observe,
    buildRequest: ({ taskId, attemptId, sourceRevision, checkpoint }) => {
      const ownerApproval = forged[taskId] ?? approvals[taskId];
      return { taskId, attemptId, sourceRevision, checkpointRevision: checkpoint.checkpointRevision,
        writerLease: { taskId, attemptId, worktreePath: WT, ownerApproval,
          ownerApprovalRef: ownerApprovalDigest(ownerApproval) }, promptText: "stub" };
    },
    readOwnerApproval, readWorktreeHead, runner,
    newAttemptId: () => `attempt-${++attempts}`,
    writer: "codex-writer",
  });
  const seed = createF4ScopePreservingCheckpoint({
    approvedScope, currentCheckpoint: null, expectedCheckpointRevision: null,
    refresh: { sourceUri: ISSUE_URI, sourceRevision: "jira-snapshot/rev-0", expectedPriorRevision: null,
      refreshScope: "FULL_SOURCE", coverage: "COMPLETE", partialReasons: [],
      observations: observationsOf(statuses) },
    recentExecution: null, nextReadyId: null, stopReason: null,
  });
  assert.equal(seed.ok, true);
  store.value = seed.checkpoint;
  return { engine, ledger, store, calls, approvals, approvalReads, forged, throwOn, head, beforeStart };
}

// Dispatch A (approved at HEAD0) and return its CLI Runner completion event.
async function startA(h) {
  const a = await h.engine.dispatch("A", h.store.value);
  assert.equal(a.status, "DISPATCHED");
  return a.completion;
}

const statusesAB = { A: "READY", B: "READY", C: "WAITING" };

await test("1 승인 stale: 승인이 A 이전 revision(HEAD0)에 기록되어 있으면 B는 실행되지 않고 OWNER_APPROVAL_STALE로 멈춘다", async () => {
  const h = build({ statuses: statusesAB });
  const completionA = await startA(h);
  h.head.value = HEAD1; // A's Writer commit moves HEAD; B's approval still points at HEAD0
  const res = await h.engine.onCompletion(completionA);
  const stopped = res.steps[0].dispatched;
  assert.equal(stopped.status, "STOPPED");
  assert.equal(stopped.code, "OWNER_APPROVAL_STALE");
  assert.equal(stopped.taskId, "B");
  assert.equal(h.calls.length, 1, "runner calls unchanged: only A");
  const attemptB = h.ledger.readAttempt("B");
  assert.equal(attemptB.state, "BLOCKED");
  assert.equal(attemptB.code, "OWNER_APPROVAL_STALE");
  assert.equal(attemptB.approvalRevision, HEAD0);
});

await test("2 재dispatch: Owner가 HEAD1 승인을 새로 기록하면 같은 BLOCKED B가 정확히 한 번 실행된다", async () => {
  const h = build({ statuses: statusesAB });
  const completionA = await startA(h);
  h.head.value = HEAD1;
  await h.engine.onCompletion(completionA);
  assert.equal(h.calls.length, 1);

  const sameApproval = await h.engine.dispatch("B", h.store.value);
  assert.equal(sameApproval.code, "ALREADY_DISPATCHED", "the same recorded revision does not re-dispatch");
  assert.equal(h.calls.length, 1);

  h.approvals.B = approvalFor("B", HEAD1); // Owner records approval for the post-A HEAD
  const again = await h.engine.dispatch("B", h.store.value);
  assert.equal(again.status, "DISPATCHED");
  assert.equal(h.calls.length, 2, "runner calls: A + B once");
  assert.equal(h.calls[1].taskId, "B");
  await h.engine.onCompletion(again.completion);
  assert.equal(h.ledger.readAttempt("B").state, "COMPLETED");
});

await test("3 승인 변경: buildRequest 후 승인이 바뀌면(두 번째 읽기 상이) 실행하지 않는다", async () => {
  const variants = {
    "scope changed between reads": [approvalFor("B", HEAD0), { ...approvalFor("B", HEAD0), scope: ["other/"] }],
    "approval revoked between reads": [approvalFor("B", HEAD0), null],
  };
  for (const [label, reads] of Object.entries(variants)) {
    const h = build({ statuses: statusesAB });
    const completionA = await startA(h);
    h.approvalReads.B = [...reads];
    const res = await h.engine.onCompletion(completionA);
    const expected = reads[1] === null ? "OWNER_APPROVAL_REQUIRED" : "OWNER_APPROVAL_MISMATCH";
    assert.equal(res.steps[0].dispatched.code, expected, label);
    assert.equal(h.calls.length, 1, `${label}: runner not called for B`);
    assert.equal(h.ledger.readAttempt("B").state, "BLOCKED", label);
  }
});

await test("4 위조: buildRequest가 현재 HEAD로 승인을 위조하면 기록된 승인과 달라 OWNER_APPROVAL_MISMATCH로 멈춘다", async () => {
  const h = build({ statuses: statusesAB });
  const completionA = await startA(h);
  h.head.value = HEAD1;
  h.forged.B = approvalFor("B", HEAD1); // digest matches the forged object, but the recorded approval is HEAD0
  const res = await h.engine.onCompletion(completionA);
  assert.equal(res.steps[0].dispatched.code, "OWNER_APPROVAL_MISMATCH");
  assert.equal(h.calls.length, 1, "forged request is not run");
  assert.equal(h.ledger.readAttempt("B").state, "BLOCKED");
});

await test("5 승인 없음 또는 reader 실패: OWNER_APPROVAL_REQUIRED로 멈춘다 (fail closed)", async () => {
  const variants = {
    "approval missing": h => { h.approvals.B = null; },
    "approval reader throws": h => { h.throwOn.add("B"); },
    "worktree head reader throws": h => { h.head.throws = true; },
  };
  for (const [label, setup] of Object.entries(variants)) {
    const h = build({ statuses: statusesAB });
    const completionA = await startA(h);
    setup(h);
    const res = await h.engine.onCompletion(completionA);
    assert.equal(res.steps[0].dispatched.status, "STOPPED", label);
    assert.equal(res.steps[0].dispatched.code, "OWNER_APPROVAL_REQUIRED", label);
    assert.equal(h.calls.length, 1, `${label}: runner not called`);
  }
});

await test("6 HEAD 이동: 승인 후 HEAD가 움직이면 OWNER_APPROVAL_STALE이고, 실행 직전 재확인에서도 막힌다", async () => {
  // 6a: approval recorded at HEAD1, then HEAD moves on to HEAD2 before the run.
  const a = build({ statuses: statusesAB });
  const completionA = await startA(a);
  a.head.value = HEAD1;
  a.approvals.B = approvalFor("B", HEAD1);
  a.head.value = HEAD2;
  const resA = await a.engine.onCompletion(completionA);
  assert.equal(resA.steps[0].dispatched.code, "OWNER_APPROVAL_STALE");
  assert.equal(a.calls.length, 1, "6a: runner not called");

  // 6b: HEAD matches the approval on the first check, then moves before the re-check right before the runner.
  const b = build({ statuses: statusesAB });
  const completionB = await startA(b);
  b.head.queue = [HEAD0, HEAD1]; // first check: HEAD0 == approval; re-check: HEAD1
  const resB = await b.engine.onCompletion(completionB);
  assert.equal(resB.steps[0].dispatched.code, "OWNER_APPROVAL_STALE");
  assert.equal(b.calls.length, 1, "6b: runner not called after HEAD moved between checks");
  assert.equal(b.ledger.readAttempt("B").state, "BLOCKED");
});

await test("7 Writer 직전 승인 철회: 엔진 확인 후 preStartCheck가 false면 Writer를 띄우지 않고 OWNER_APPROVAL_MISMATCH로 BLOCKED", async () => {
  const h = build({ statuses: statusesAB });
  const completionA = await startA(h);
  h.beforeStart.B = () => { h.approvals.B = null; }; // revoked after the engine's two checks, before the Writer check
  const res = await h.engine.onCompletion(completionA);
  const stopped = res.steps[0].dispatched;
  assert.equal(stopped.status, "STOPPED");
  assert.equal(stopped.code, "OWNER_APPROVAL_MISMATCH");
  assert.equal(h.calls.length, 1, "B's Writer is not started: only A ran");
  const attemptB = h.ledger.readAttempt("B");
  assert.equal(attemptB.state, "BLOCKED");
  assert.equal(attemptB.code, "OWNER_APPROVAL_MISMATCH");
  assert.equal(attemptB.approvalRevision, HEAD0);
});

await test("8 소스 변경만으로는 OWNER_APPROVAL_STALE 차단이 풀리지 않는다 (승인 revision이 그대로면 ALREADY_DISPATCHED)", async () => {
  const h = build({ statuses: statusesAB });
  const completionA = await startA(h);
  h.head.value = HEAD1;
  await h.engine.onCompletion(completionA);
  assert.equal(h.ledger.readAttempt("B").code, "OWNER_APPROVAL_STALE");

  // A new source observation: B's sourceRevision changes, but the Owner approval (HEAD0) is unchanged.
  const observed = h.store.value;
  const newer = { ...observed, inventory: observed.inventory.map(row => row.id === "B"
    ? { ...row, sourceRevision: "jira-snapshot/rev-new" } : row) };
  const retry = await h.engine.dispatch("B", newer);
  assert.equal(retry.status, "STOPPED");
  assert.equal(retry.code, "ALREADY_DISPATCHED");
  assert.equal(h.calls.length, 1, "runner not called for B");
  const attemptB = h.ledger.readAttempt("B");
  assert.equal(attemptB.state, "BLOCKED");
  assert.equal(attemptB.code, "OWNER_APPROVAL_STALE");
});

await test("9 명시 dispatch: A가 아직 DISPATCHED(미완료)인 동안 승인된 B를 명시 dispatch해도 NOT_AFTER_COMPLETION으로 멈추고 runner를 부르지 않는다", async () => {
  const h = build({ statuses: statusesAB });
  const a = await h.engine.dispatch("A", h.store.value);
  assert.equal(a.status, "DISPATCHED", "the initial dispatch of A (no other open Attempt) still works");
  assert.equal(h.ledger.readAttempt("A").state, "DISPATCHED");
  // B has a valid Owner approval at the current HEAD, so only the ordering rule can stop it.
  const explicit = await h.engine.dispatch("B", h.store.value);
  assert.equal(explicit.status, "STOPPED");
  assert.equal(explicit.code, "NOT_AFTER_COMPLETION");
  assert.equal(h.calls.length, 1, "runner called for A only; B never reaches the runner");
  assert.equal(h.ledger.readAttempt("B"), null, "no Attempt is created for B");
});

// G1: two explicit dispatches for different tasks in the same scope must not both start (the predecessor check and
// the Attempt creation are one scope-wide step, not per-task).
await test("G1 동시 명시 dispatch: 같은 scope의 A, B를 Promise.all로 동시에 dispatch해도 runner는 한 번만 호출되고 다른 쪽은 NOT_AFTER_COMPLETION", async () => {
  const h = build({ statuses: statusesAB });
  const [ra, rb] = await Promise.all([h.engine.dispatch("A", h.store.value), h.engine.dispatch("B", h.store.value)]);
  const started = [ra, rb].filter(result => result.status === "DISPATCHED");
  assert.equal(started.length, 1, `exactly one dispatch starts, got ${JSON.stringify([ra, rb])}`);
  assert.equal(h.calls.length, 1, "runner called exactly once");
  assert.equal(h.calls[0].taskId, "A", "A is the next READY task");
  const other = ra.status === "DISPATCHED" ? rb : ra;
  assert.equal(other.status, "STOPPED");
  assert.equal(other.code, "NOT_AFTER_COMPLETION");
});

// G2: explicit dispatch is only for the next READY task of the checkpoint; a non-next task never starts on a fresh ledger.
await test("G2 비-다음 task 명시 dispatch: nextReadyId가 A인 fresh ledger에서 dispatch(B)는 runner를 부르지 않고 NOT_AFTER_COMPLETION", async () => {
  const h = build({ statuses: statusesAB });
  assert.equal(h.store.value.nextReadyId, "A", "precondition: A is the next READY task");
  const b = await h.engine.dispatch("B", h.store.value);
  assert.equal(b.status, "STOPPED");
  assert.equal(b.code, "NOT_AFTER_COMPLETION");
  assert.equal(h.calls.length, 0, "runner not called for B");
  assert.equal(h.ledger.readAttempt("B"), null, "no Attempt is created for B");
  const a = await h.engine.dispatch("A", h.store.value);
  assert.equal(a.status, "DISPATCHED", "dispatch(A), the next READY task, still works");
  assert.equal(h.calls.length, 1);
});

// G3: approval → HEAD → approval within one check. A revocation that lands during the HEAD read of the last check
// (the one right before the Writer) must stop the run.
await test("G3 HEAD 조회 중 승인 철회: 실행 직전 check의 HEAD await 중 승인이 철회되면 B의 runner/Writer를 시작하지 않는다", async () => {
  const h = build({ statuses: statusesAB });
  const completionA = await startA(h);
  let reads = 0;
  h.head.onRead = () => { reads += 1; if (reads === 3) h.approvals.B = null; }; // 1,2: engine checks; 3: preStartCheck
  const res = await h.engine.onCompletion(completionA);
  assert.equal(reads, 3, "the revocation happens during the last check's HEAD read");
  const stopped = res.steps[0].dispatched;
  assert.equal(stopped.status, "STOPPED");
  assert.match(stopped.code, /^OWNER_APPROVAL_/);
  assert.equal(h.calls.length, 1, "B's Writer is not started: only A ran");
  assert.equal(h.ledger.readAttempt("B").state, "BLOCKED");
});

await test("G3b 승인 조회 순서 [유효, 철회]: 첫 확인은 통과하고 두 번째 확인에서 철회되면 B는 실행되지 않는다", async () => {
  const h = build({ statuses: statusesAB });
  const completionA = await startA(h);
  h.approvalReads.B = [approvalFor("B", HEAD0), null];
  h.head.queue = [HEAD0, HEAD0, HEAD0];
  const res = await h.engine.onCompletion(completionA);
  assert.match(res.steps[0].dispatched.code, /^OWNER_APPROVAL_/);
  assert.equal(h.calls.length, 1, "runner not called for B");
});

// S1: the explicit dispatch decides from the STORED Checkpoint. A caller copy whose nextReadyId was changed to B (same
// revision) must not start B while the stored nextReadyId is A.
await test("S1 저장된 Checkpoint 기준: caller가 nextReadyId를 B로 바꾼 사본(같은 revision)을 넘겨도 저장된 다음 업무는 A이므로 B는 실행되지 않는다", async () => {
  const h = build({ statuses: statusesAB });
  assert.equal(h.store.value.nextReadyId, "A", "precondition: stored next READY is A");
  const forged = { ...h.store.value, nextReadyId: "B" };
  const res = await h.engine.dispatch("B", forged);
  assert.equal(res.status, "STOPPED", `got ${JSON.stringify(res)}`);
  assert.equal(res.code, "NOT_AFTER_COMPLETION");
  assert.equal(h.calls.length, 0, "runner not called for B");
  assert.equal(h.ledger.readAttempt("B"), null, "no Attempt is created for B");
});

// S2: B's own STARTING attempt makes the explicit dispatch wait for B's task lock. While it waits, B's attempt becomes
// retryable (BLOCKED by a stale approval, then the Owner records a new revision) and the stored next READY becomes A.
// The order rule must be re-checked after the wait, so B's runner is not called.
await test("S2 대기 후 순서 재검사: B의 STARTING 시도를 기다리는 동안 B가 재시도 가능(BLOCKED, 승인 revision 변경)이 되고 다음 업무가 A가 되면 B는 실행되지 않는다", async () => {
  const h = build({ statuses: statusesAB });
  const completionA = await startA(h);
  h.head.value = HEAD1; // B's approval (HEAD0) is stale against HEAD1, so the automatic chain's B attempt is BLOCKED
  let release;
  const released = new Promise(resolve => { release = resolve; });
  let signalEntered;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  let hangOnce = true;
  h.head.onRead = async () => { if (hangOnce) { hangOnce = false; signalEntered(); await released; } };

  const holder = h.engine.onCompletion(completionA); // automatic chain: A COMPLETED, B attempt STARTING, gate hangs
  await entered;
  assert.equal(h.ledger.readAttempt("B").state, "STARTING", "precondition: B's own attempt is STARTING");

  // While B waits: the Owner records the post-A revision, and the stored Checkpoint's next READY is A again.
  h.approvals.B = approvalFor("B", HEAD1);
  const current = h.store.value;
  const reopened = { ...current, checkpointRevision: current.checkpointRevision + 1, nextReadyId: "A",
    inventory: current.inventory.map(row => (row.id === "A" ? { ...row, status: "READY" } : row)) };
  h.store.value = reopened;

  const waiter = h.engine.dispatch("B", reopened); // own STARTING path: waits on B's task lock
  await new Promise(resolve => setImmediate(resolve));
  release();
  const [holderRes, waiterRes] = await Promise.all([holder, waiter]);
  assert.equal(holderRes.steps[0].dispatched.code, "OWNER_APPROVAL_STALE", "holder settles B as BLOCKED");
  assert.equal(h.ledger.readAttempt("B").state, "BLOCKED");
  assert.equal(waiterRes.status, "STOPPED", `got ${JSON.stringify(waiterRes)}`);
  assert.equal(waiterRes.code, "NOT_AFTER_COMPLETION");
  assert.equal(h.calls.length, 1, "runner not called for B after the wait: only A ran");
});

// V1: a caller copy that forges a new sourceRevision on A's row (same checkpointRevision) must not re-dispatch a FAILED A.
// The re-dispatch decision reads the stored Checkpoint's revision, which only the observer-backed save path changes.
await test("V1 위조 revision: FAILED된 A의 caller 사본에서 row sourceRevision만 r2로 바꿔도 저장된 revision(r1)이 그대로면 runner를 다시 부르지 않는다", async () => {
  const h = build({ statuses: statusesAB, plan: { A: () => ({ status: "FAILED" }) } });
  const first = await h.engine.dispatch("A", h.store.value);
  assert.equal(first.status, "STOPPED");
  assert.equal(first.code, "RUNNER_FAILED");
  assert.equal(h.ledger.readAttempt("A").state, "FAILED");
  assert.equal(h.calls.length, 1, "precondition: A's runner ran once and FAILED");
  const storedRow = h.store.value.inventory.find(row => row.id === "A");
  assert.equal(storedRow.status, "READY", "precondition: stored row for A is still READY");
  const r1 = storedRow.sourceRevision;
  assert.equal(h.ledger.readAttempt("A").sourceRevision, r1, "precondition: the Attempt recorded the stored revision");

  const forged = structuredClone(h.store.value); // same checkpointRevision, caller-chosen row label
  forged.inventory.find(row => row.id === "A").sourceRevision = "jira-snapshot/r2-forged";
  const res = await h.engine.dispatch("A", forged);
  assert.equal(res.status, "STOPPED", `got ${JSON.stringify(res)}`);
  assert.equal(res.code, "ALREADY_DISPATCHED");
  assert.equal(h.calls.length, 1, "runner not called again for A");
  assert.equal(h.ledger.readAttempt("A").state, "FAILED", "the settled attempt is not replaced");
  assert.equal(h.ledger.readAttempt("A").sourceRevision, r1);
});

process.stdout.write(`\n${count} passed, ${failed} failed\n`);
fs.rmSync(root, { recursive: true, force: true });
process.exitCode = failed === 0 ? 0 : 1;
