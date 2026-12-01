#!/usr/bin/env node
// RPL-168 F4 auto-continue contract tests. Uses a real continuation ledger (temp dir), an in-memory
// Checkpoint store with revision CAS, and fake source/runner doubles. No Codex binary or network is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createContinuationLedger, createF4AutoContinue } from "./lib/f4-auto-continue.mjs";
import { createF4ScopePreservingCheckpoint } from "./lib/f4-scope-preservation-checkpoint.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "f4-auto-continue-tests-"));
const ISSUE_URI = "https://ranikunlabs.atlassian.net/rest/api/3/search";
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
const succeed = () => ({ status: "SUCCEEDED" });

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

const observationsOf = statuses => Object.keys(statuses).map(id => ({ id, status: statuses[id] }));

// statuses: initial source truth per task id. plan: per-task runner behavior (default SUCCEEDED).
// A SUCCEEDED runner run also marks its task DONE in the source, as a real completed Writer would.
function build({ statuses, plan = {} }) {
  const ledger = createContinuationLedger(fs.mkdtempSync(path.join(root, "state-")));
  const store = {
    value: null,
    saves: [],
    failReads: 0,
    async readCheckpoint() {
      if (store.failReads > 0) { store.failReads -= 1; return { ok: false }; }
      return { ok: true, value: store.value };
    },
    async compareAndSetCheckpoint({ expectedRevision, checkpoint }) {
      if ((store.value?.checkpointRevision ?? null) !== expectedRevision) return { ok: false };
      store.value = checkpoint;
      store.saves.push(checkpoint);
      return { ok: true };
    },
  };
  const source = {
    statuses,
    observed: 0,
    revision: 0,
    async observe() {
      source.observed += 1;
      source.revision += 1;
      const prior = store.value?.sourceCoverage.find(row => row.uri === ISSUE_URI)?.revision ?? null;
      return { sourceUri: ISSUE_URI, sourceRevision: `jira-snapshot/rev-${source.revision}`,
        expectedPriorRevision: prior, refreshScope: "FULL_SOURCE", coverage: "COMPLETE", partialReasons: [],
        observations: observationsOf(source.statuses) };
    },
  };
  const calls = [];
  let attempts = 0;
  const runner = async request => {
    calls.push(request);
    const outcome = (plan[request.taskId] ?? succeed)(request);
    if (outcome.status === "SUCCEEDED") source.statuses[request.taskId] = "DONE";
    return outcome;
  };
  const engine = createF4AutoContinue({
    ledger, checkpointStore: store, approvedScope, observeSource: source.observe,
    buildRequest: ({ taskId, attemptId, sourceRevision, checkpoint }) => ({
      taskId, attemptId, sourceRevision, checkpointRevision: checkpoint.checkpointRevision,
      writerLease: { taskId, attemptId, worktreePath: "/nonexistent/wt" }, promptText: "stub" }),
    runner,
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
  return { engine, ledger, store, source, calls };
}

// Dispatch A from the seeded checkpoint and return the CLI Runner completion event for A.
async function startA(h) {
  const a = await h.engine.dispatch("A", h.store.value);
  assert.equal(a.status, "DISPATCHED");
  return a.completion;
}

await test("1 B 자동 실행: A 완료 후 B가 정확히 한 번 dispatch된다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  const res = await h.engine.onCompletion(completionA);
  assert.equal(h.calls.length, 2, "runner calls: A (seed) + B");
  assert.equal(h.calls[1].taskId, "B");
  assert.equal(h.calls[1].attemptId, h.ledger.readAttempt("B").attemptId);
  assert.equal(h.ledger.readAttempt("B").state, "COMPLETED");
  // C is WAITING in the source, so the chain stops after B with no READY task.
  assert.equal(res.steps.at(-1).status, "STOPPED");
  assert.equal(res.steps.at(-1).code, "NO_VERIFIED_READY");
});

await test("2 결과 회수: B 성공 결과가 completion이 되고 checkpoint에 반영된 뒤 C, GOAL_DONE까지 이어진다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "READY" } });
  const res = await h.engine.onCompletion(await startA(h));
  assert.deepEqual(h.calls.map(call => call.taskId), ["A", "B", "C"], "runner calls: A, B, C once each");
  const bCompletion = res.steps[0].dispatched.completion;
  assert.equal(bCompletion.source, "cli-runner");
  assert.equal(bCompletion.eventId, `cli:${h.ledger.readAttempt("B").attemptId}`);
  const savedAfterB = h.store.saves.find(cp => cp.recentExecution?.primaryJira === "B");
  assert.ok(savedAfterB, "a checkpoint was saved with recentExecution.primaryJira = B");
  assert.equal(savedAfterB.inventory.find(row => row.id === "B").status, "DONE");
  assert.equal(res.steps.at(-1).status, "GOAL_DONE");
  assert.equal(h.store.value.goalDoneEligible, true);
  assert.ok(h.store.value.inventory.every(row => row.status === "DONE"));
});

await test("3 재개: attempt COMPLETED 후 event RECEIVED 상태에서 crash하면 resume이 B를 정확히 한 번 dispatch한다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.store.failReads = 1; // crash window: the checkpoint read fails after the Attempt was marked COMPLETED
  const crashed = await h.engine.onCompletion(completionA);
  assert.equal(crashed.steps[0].code, "CHECKPOINT_UNAVAILABLE");
  assert.equal(h.calls.length, 1, "no dispatch while the checkpoint is unavailable");
  assert.equal(h.ledger.readAttempt("A").state, "COMPLETED");
  assert.equal(h.ledger.readEvent("cli-runner:cli:attempt-1").state, "RECEIVED");

  const first = await h.engine.resume(completionA);
  assert.equal(first.status, "CONTINUED");
  assert.equal(h.calls.length, 2, "runner calls: A (seed) + B after resume");
  assert.equal(h.calls[1].taskId, "B");
  assert.equal(first.steps.length, 2, "resume chains B's synchronous completion like onCompletion");
  assert.equal(first.steps[1].status, "STOPPED");
  assert.equal(first.steps[1].code, "NO_VERIFIED_READY");
  assert.equal(h.ledger.readAttempt("B").state, "COMPLETED");

  const second = await h.engine.resume(completionA);
  assert.equal(second.status, "IGNORED");
  assert.equal(second.code, "ALREADY_PROCESSED");
  assert.equal(h.calls.length, 2, "second resume makes no runner call");

  // Crash window before the Attempt was marked COMPLETED: the Runner outcome is unknown, so resume stops.
  const h2 = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA2 = await startA(h2);
  h2.ledger.claimEvent("cli-runner:cli:attempt-1", { key: "cli-runner:cli:attempt-1", taskId: "A",
    attemptId: "attempt-1", state: "RECEIVED" });
  const unclear = await h2.engine.resume(completionA2);
  assert.equal(unclear.status, "STOPPED");
  assert.equal(unclear.code, "RECOVERY_REQUIRED");
  assert.equal(h2.calls.length, 1, "no runner call on recovery-required resume");
  assert.equal(h2.ledger.readAttempt("A").state, "DISPATCHED");
});

await test("4 중복 이벤트: 같은 app-server 이벤트 두 번째 전달은 DUPLICATE_EVENT이고 runner를 다시 부르지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  const event = { source: "app-server", eventId: "turn-1", taskId: "A", attemptId: "attempt-1",
    sourceRevision: h.ledger.readAttempt("A").sourceRevision, status: "SUCCEEDED" };
  const first = await h.engine.onCompletion(event);
  assert.equal(first.steps[0].status, "CONTINUED");
  assert.equal(h.calls.length, 2, "first delivery dispatches B once");
  const second = await h.engine.onCompletion(event);
  assert.equal(second.steps[0].status, "IGNORED");
  assert.equal(second.steps[0].code, "DUPLICATE_EVENT");
  assert.equal(h.calls.length, 2, "duplicate delivery adds no runner call");

  // Second source reporting the same Attempt after it is COMPLETED: rejected, no new runner call.
  const otherSource = await h.engine.onCompletion(completionA);
  assert.equal(otherSource.steps[0].status, "REJECTED");
  assert.equal(otherSource.steps[0].code, "STALE_CALLBACK");
  assert.equal(h.calls.length, 2, "cli-runner event after app-server completion adds no runner call");
  assert.equal(h.ledger.readAttempt("A").state, "COMPLETED");
});

await test("5 응답 유실: B 결과가 throw 또는 INDETERMINATE면 RESULT_UNKNOWN으로 멈추고 재시도하지 않는다", async () => {
  const variants = {
    "runner throws": () => { throw new Error("connection reset"); },
    "runner returns INDETERMINATE": () => ({ status: "INDETERMINATE" }),
  };
  for (const [label, outcome] of Object.entries(variants)) {
    const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, plan: { B: outcome } });
    const res = await h.engine.onCompletion(await startA(h));
    assert.equal(res.steps[0].dispatched.status, "STOPPED", label);
    assert.equal(res.steps[0].dispatched.code, "RESULT_UNKNOWN", label);
    assert.equal(h.calls.length, 2, `${label}: no automatic retry of B`);
    const bAttempt = h.ledger.readAttempt("B");
    assert.equal(bAttempt.state, "UNKNOWN", label);

    const late = await h.engine.resume({ source: "app-server", eventId: "turn-b-1", taskId: "B",
      attemptId: bAttempt.attemptId, sourceRevision: bAttempt.sourceRevision, status: "SUCCEEDED" });
    assert.equal(late.status, "STOPPED", label);
    assert.equal(late.code, "RECOVERY_REQUIRED", label);

    const again = await h.engine.dispatch("B", h.store.value);
    assert.equal(again.status, "STOPPED", label);
    assert.equal(again.code, "ALREADY_DISPATCHED", label);
    assert.equal(h.calls.length, 2, `${label}: dispatch after UNKNOWN makes no runner call`);
  }

  // A late app-server callback for an UNKNOWN Attempt must not continue the chain.
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, plan: { B: variants["runner throws"] } });
  await h.engine.onCompletion(await startA(h));
  const savesBefore = h.store.saves.length;
  const lateCallback = await h.engine.onCompletion({ source: "app-server", eventId: "turn-b-late", taskId: "B",
    attemptId: h.ledger.readAttempt("B").attemptId, sourceRevision: h.ledger.readAttempt("B").sourceRevision,
    status: "SUCCEEDED" });
  assert.equal(lateCallback.steps[0].status, "REJECTED");
  assert.equal(lateCallback.steps[0].code, "RECOVERY_REQUIRED");
  assert.equal(h.calls.length, 2, "late callback adds no runner call");
  assert.equal(h.store.saves.length, savesBefore, "late callback saves no checkpoint");
  assert.equal(h.ledger.readAttempt("B").state, "UNKNOWN", "late callback does not complete the Attempt");

  // Runner FAILED: settled as FAILED at once with RUNNER_FAILED; re-dispatch needs a new READY observation.
  let bRuns = 0;
  const f = build({ statuses: { A: "READY", B: "READY", C: "WAITING" },
    plan: { B: () => (bRuns++ === 0 ? { status: "FAILED" } : succeed()) } });
  const failed = await f.engine.onCompletion(await startA(f));
  assert.equal(failed.steps[0].dispatched.status, "STOPPED");
  assert.equal(failed.steps[0].dispatched.code, "RUNNER_FAILED");
  assert.equal(f.ledger.readAttempt("B").state, "FAILED");
  assert.equal(f.calls.length, 2, "FAILED runner result: no automatic retry");
  const sameObservation = await f.engine.dispatch("B", f.store.value);
  assert.equal(sameObservation.code, "ALREADY_DISPATCHED", "same sourceRevision: no re-dispatch");
  assert.equal(f.calls.length, 2);
  const newRow = structuredClone(f.store.value);
  newRow.inventory.find(row => row.id === "B").sourceRevision = "jira-snapshot/rev-new";
  const redispatched = await f.engine.dispatch("B", newRow);
  assert.equal(redispatched.status, "DISPATCHED", "new READY observation allows re-dispatch");
  assert.equal(f.calls.length, 3);
});

await test("6 Stale callback: 이전 attemptId나 다른 sourceRevision의 이벤트는 STALE_CALLBACK으로 거부되고 checkpoint를 바꾸지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  const before = JSON.stringify(h.store.value);
  const base = { source: "app-server", taskId: "A", status: "SUCCEEDED" };

  const oldAttempt = await h.engine.onCompletion({ ...base, eventId: "turn-old", attemptId: "attempt-0",
    sourceRevision: completionA.sourceRevision });
  assert.equal(oldAttempt.steps[0].status, "REJECTED");
  assert.equal(oldAttempt.steps[0].code, "STALE_CALLBACK");

  const otherRevision = await h.engine.onCompletion({ ...base, eventId: "turn-rev", attemptId: "attempt-1",
    sourceRevision: "jira-snapshot/rev-old" });
  assert.equal(otherRevision.steps[0].status, "REJECTED");
  assert.equal(otherRevision.steps[0].code, "STALE_CALLBACK");

  assert.equal(JSON.stringify(h.store.value), before, "checkpoint unchanged");
  assert.equal(h.calls.length, 1, "no runner call");
  assert.equal(h.source.observed, 0, "stale events never reach the source refresh");
  assert.equal(h.ledger.readAttempt("A").state, "DISPATCHED", "the current Attempt is still open");
});

await test("7 Writer 충돌: B가 Writer lock으로 막히면 WRITER_CONFLICT로 멈추고 재시도하지 않는다", async () => {
  const codes = ["WRITER_LEASE_HELD", "WRITER_WORKTREE_HELD"];
  for (const code of codes) {
    const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" },
      plan: { B: () => ({ status: "BLOCKED", code }) } });
    const res = await h.engine.onCompletion(await startA(h));
    assert.equal(res.steps[0].dispatched.status, "STOPPED", code);
    assert.equal(res.steps[0].dispatched.code, "WRITER_CONFLICT", code);
    assert.equal(res.steps[0].dispatched.runnerCode, code, code);
    assert.equal(h.calls.length, 2, `${code}: no automatic retry of B`);
    assert.equal(h.ledger.readAttempt("B").state, "BLOCKED", code);
    assert.equal(h.store.value.inventory.find(row => row.id === "B").status, "READY", `${code}: B not DONE`);
  }
});

process.stdout.write(`\n${count} passed, ${failed} failed\n`);
fs.rmSync(root, { recursive: true, force: true });
process.exitCode = failed === 0 ? 0 : 1;
