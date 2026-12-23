#!/usr/bin/env node
// RPL-168 F4 auto-continue contract tests. Uses a real continuation ledger (temp dir), an in-memory
// Checkpoint store with revision CAS, and fake source/runner doubles. No Codex binary or network is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createContinuationLedger, createF4AutoContinue } from "./lib/f4-auto-continue.mjs";
import { evaluateFailure, recordFailure } from "./lib/failure-ledger.mjs";
import { createF4ScopePreservingCheckpoint } from "./lib/f4-scope-preservation-checkpoint.mjs";
import { createF4SourceObserver } from "./lib/f4-source-observer.mjs";
import { createAppServerCompletionAdapter } from "./lib/f4-app-server-completion.mjs";
import { ownerApprovalDigest } from "./lib/cross-runtime-codex-runner.mjs";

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
// RPL-168: dependsOn is read only by the continuation module. The Checkpoint projection gets the scope without it.
const projectable = scope => ({ ...scope, items: scope.items.map(({ dependsOn, ...item }) => item) });
const scopeWithDeps = rows => ({ ...approvedScope, items: rows.map(([id, dependsOn]) => ({ id, primaryJira: id, owner: id,
  ...(dependsOn === undefined ? {} : { dependsOn }) })) });
// The engine never runs a task without a declared dependsOn, so the default fixture declares every task independent.
const independentScope = scopeWithDeps([["A", []], ["B", []], ["C", []]]);
const WT = "/nonexistent/wt";
const HEAD0 = "a".repeat(40);
const approvalFor = (taskId, revision) => ({ taskId, worktreePath: WT, revision, scope: ["scripts/"] });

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
function build({ statuses, plan = {}, failureGate, failureLedger, scope = independentScope }) {
  const ledger = createContinuationLedger(fs.mkdtempSync(path.join(root, "state-")));
  // Owner-recorded approvals, all at the current HEAD (the approval gate passes unless a test changes these).
  const head = { value: HEAD0 };
  const approvals = Object.fromEntries(Object.keys(statuses).map(id => [id, approvalFor(id, HEAD0)]));
  const store = {
    value: null,
    saves: [],
    saveCalls: 0,
    saveFaults: [], // per save call: "before" = throw before the write, "after" = write then throw,
    //                  "after-unreadable" = write, throw, and make the follow-up re-read fail too
    failReads: 0,
    async readCheckpoint() {
      if (store.failReads > 0) { store.failReads -= 1; return { ok: false }; }
      return { ok: true, value: store.value };
    },
    async compareAndSetCheckpoint({ expectedRevision, checkpoint }) {
      store.saveCalls += 1;
      const fault = store.saveFaults.shift() ?? null;
      if (fault === "before") throw new Error("save lost before the write");
      if ((store.value?.checkpointRevision ?? null) !== expectedRevision) return { ok: false };
      store.value = checkpoint;
      store.saves.push(checkpoint);
      if (fault === "after") throw new Error("response lost after the write");
      if (fault === "after-unreadable") { store.failReads = 1; throw new Error("response lost after the write"); }
      return { ok: true };
    },
  };
  const source = {
    statuses,
    observed: 0,
    revision: 0,
    // RPL-236: incremental mode reports only the rows that changed since the previous observation (a real delta).
    incremental: false,
    lastSeen: { ...statuses },
    async observe() {
      source.observed += 1;
      source.revision += 1;
      const prior = store.value?.sourceCoverage.find(row => row.uri === ISSUE_URI)?.revision ?? null;
      const refresh = { sourceUri: ISSUE_URI, sourceRevision: `jira-snapshot/rev-${source.revision}`,
        expectedPriorRevision: prior, coverage: "COMPLETE", partialReasons: [] };
      if (source.incremental) {
        const changed = observationsOf(source.statuses).filter(item => source.lastSeen[item.id] !== item.status);
        source.lastSeen = { ...source.statuses };
        return { ...refresh, refreshScope: "INCREMENTAL_DELTA", observations: changed };
      }
      return { ...refresh, refreshScope: "FULL_SOURCE", observations: observationsOf(source.statuses) };
    },
  };
  const calls = [];
  let attempts = 0;
  const makeRunner = (planFor, log) => async request => {
    log.push(request);
    const outcome = await (planFor[request.taskId] ?? succeed)(request);
    if (outcome.status === "SUCCEEDED") source.statuses[request.taskId] = "DONE";
    return outcome;
  };
  const makeEngine = runner => createF4AutoContinue({
    ledger, checkpointStore: store, approvedScope: scope,
    observeSource: () => (source.intercept ? source.intercept(source.observe) : source.observe()),
    buildRequest: ({ taskId, attemptId, sourceRevision, checkpoint }) => {
      const ownerApproval = approvals[taskId];
      return { taskId, attemptId, sourceRevision, checkpointRevision: checkpoint.checkpointRevision,
        writerLease: { taskId, attemptId, worktreePath: WT, ownerApproval,
          ownerApprovalRef: ownerApprovalDigest(ownerApproval) }, promptText: "stub" };
    },
    readOwnerApproval: async ({ taskId }) => approvals[taskId] ?? null,
    readWorktreeHead: async () => head.value,
    runner,
    ...(failureGate ? { failureGate } : {}),
    ...(failureLedger ? { failureLedger } : {}),
    newAttemptId: () => `attempt-${++attempts}`,
    writer: "codex-writer",
  });
  const engine = makeEngine(makeRunner(plan, calls));
  // A new process on the same ledger and store (crash/restart): its own runner, its own call log.
  const reboot = () => {
    const log = [];
    return { engine: makeEngine(makeRunner({}, log)), calls: log };
  };
  const seed = createF4ScopePreservingCheckpoint({
    approvedScope: projectable(scope), currentCheckpoint: null, expectedCheckpointRevision: null,
    refresh: { sourceUri: ISSUE_URI, sourceRevision: "jira-snapshot/rev-0", expectedPriorRevision: null,
      refreshScope: "FULL_SOURCE", coverage: "COMPLETE", partialReasons: [],
      observations: observationsOf(statuses) },
    recentExecution: null, nextReadyId: null, stopReason: null,
  });
  assert.equal(seed.ok, true);
  store.value = seed.checkpoint;
  return { engine, ledger, store, source, calls, reboot, approvals, head };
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
    attemptId: "attempt-1", state: "RECEIVED", event: completionA2 });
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
  // The new READY observation is stored first, through the trusted observer and the same checkpoint projection that
  // advance() uses. The explicit dispatch then reads the stored row, whose sourceRevision now differs from B's Attempt.
  const observed = await f.source.observe();
  const current = f.store.value;
  const projected = createF4ScopePreservingCheckpoint({ approvedScope, currentCheckpoint: current,
    expectedCheckpointRevision: current.checkpointRevision, refresh: observed,
    recentExecution: current.recentExecution, nextReadyId: null, stopReason: null });
  assert.equal(projected.ok, true, `projection refused: ${projected.reason ?? ""}`);
  const saved = await f.store.compareAndSetCheckpoint({ objectiveId: "RPL-112",
    expectedRevision: current.checkpointRevision, checkpoint: projected.checkpoint });
  assert.equal(saved.ok, true, "new observation saved");
  assert.equal(f.store.value.inventory.find(row => row.id === "B").sourceRevision, observed.sourceRevision,
    "stored B row carries the new observation revision");
  const redispatched = await f.engine.dispatch("B", f.store.value);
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

const KEY_CLI_A = "cli-runner:cli:attempt-1";

await test("8 save 응답 유실: write 후 throw면 재조회로 저장을 인정해 B를 한 번만 진행하고, 재조회도 실패하면 resume이 한 번만 이어 간다", async () => {
  // (a) lost response, the re-read confirms the write: no second save of A, B dispatched once.
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.store.saveFaults.push("after");
  const res = await h.engine.onCompletion(completionA);
  assert.equal(res.steps[0].status, "CONTINUED");
  assert.equal(h.calls.length, 2, "runner calls: A (seed) + B once");
  assert.equal(h.store.saves.filter(cp => cp.recentExecution?.primaryJira === "A").length, 1, "A saved exactly once");
  assert.equal(h.store.saves.length, 2, "saves: A and B only");
  assert.equal(h.ledger.readEvent(KEY_CLI_A).state, "CONTINUED");

  // (b) lost response and the re-read also fails: the event stays SAVING, no dispatch yet; resume continues once.
  const g = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionG = await startA(g);
  g.store.saveFaults.push("after-unreadable");
  const stopped = await g.engine.onCompletion(completionG);
  assert.equal(stopped.steps[0].code, "CHECKPOINT_CONFLICT");
  assert.equal(g.ledger.readEvent(KEY_CLI_A).state, "SAVING");
  assert.equal(g.calls.length, 1, "no dispatch before the save is confirmed");
  const resumed = await g.engine.resume(completionG);
  assert.equal(resumed.status, "CONTINUED");
  assert.equal(g.calls.length, 2, "B dispatched once after resume");
  assert.equal(g.store.saves.length, 2, "A saved once, B saved once");
  const again = await g.engine.resume(completionG);
  assert.equal(again.code, "ALREADY_PROCESSED");
  assert.equal(g.calls.length, 2, "second resume makes no runner call");
});

await test("9 save 전 throw: 재개는 저장을 한 번 재시도하고 중복 진행하지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.store.saveFaults.push("before");
  const lost = await h.engine.onCompletion(completionA);
  assert.equal(lost.steps[0].code, "CHECKPOINT_CONFLICT");
  assert.equal(h.store.saves.length, 0, "nothing written");
  assert.equal(h.ledger.readEvent(KEY_CLI_A).state, "SAVING", "intent kept so resume can retry");
  assert.equal(h.calls.length, 1, "no dispatch while the save is unconfirmed");

  const resumed = await h.engine.resume(completionA);
  assert.equal(resumed.status, "CONTINUED");
  assert.equal(h.store.saveCalls, 3, "failed save, retried save for A, save for B");
  assert.equal(h.store.saves.length, 2, "A and B each saved once");
  assert.equal(h.calls.length, 2, "B dispatched once");
});

await test("10 crash: createAttempt 후 runner 전후에 멈춘 attempt는 RECOVERY_REQUIRED이며 runner를 다시 부르지 않는다", async () => {
  // (a) The process dies inside B's runner call. A restarted process resumes A's event.
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" },
    plan: { B: () => new Promise(() => {}) } });
  const completionA = await startA(h);
  h.engine.onCompletion(completionA); // never settles: this process "dies" here
  while (h.calls.length < 2) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.ledger.readAttempt("B").state, "STARTING");
  const restarted = h.reboot();
  const resumed = await restarted.engine.resume(completionA);
  assert.equal(resumed.status, "STOPPED");
  assert.equal(resumed.code, "RECOVERY_REQUIRED");
  assert.equal(restarted.calls.length, 0, "the restarted process never calls the runner for B");
  assert.equal(h.ledger.readAttempt("B").state, "STARTING", "B is left as found");
  assert.equal(restarted.engine.inspect("B").status, "RECOVERY_REQUIRED");

  // (b) The process died after B's STARTING record but before any runner call: dispatch refuses, no runner call.
  const g = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(g);
  const rowB = g.store.value.inventory.find(row => row.id === "B");
  assert.ok(g.ledger.createAttempt("B", { taskId: "B", attemptId: "attempt-crash", sourceRevision: rowB.sourceRevision,
    state: "STARTING" }));
  const again = await g.engine.dispatch("B", g.store.value);
  assert.equal(again.code, "RECOVERY_REQUIRED");
  assert.equal(g.calls.length, 1, "no runner call for B");
  assert.equal(g.engine.inspect("B").status, "RECOVERY_REQUIRED");
});

await test("11 EVENT_MISMATCH: 저장된 이벤트와 다른 필드로 resume하면 거부하고, 저장된 이벤트 그대로는 한 번 이어 간다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.store.failReads = 1; // leaves the event RECEIVED with the Attempt COMPLETED: a resumable state
  await h.engine.onCompletion(completionA);
  const before = JSON.stringify(h.ledger.readEvent(KEY_CLI_A));
  const altered = [
    { ...completionA, status: "FAILED" },
    { ...completionA, prHead: "a".repeat(40) },
    { ...completionA, sourceRevision: "jira-snapshot/rev-other" },
  ];
  for (const event of altered) {
    const rejected = await h.engine.resume(event);
    assert.equal(rejected.status, "REJECTED");
    assert.equal(rejected.code, "EVENT_MISMATCH");
  }
  assert.equal(h.calls.length, 1, "no runner call for any altered event");
  assert.equal(JSON.stringify(h.ledger.readEvent(KEY_CLI_A)), before, "event record untouched");
  assert.equal(h.ledger.readAttempt("A").state, "COMPLETED");

  const ok = await h.engine.resume(completionA);
  assert.equal(ok.status, "CONTINUED");
  assert.equal(h.calls.length, 2, "the stored event continues once");
});

await test("12 동시 이벤트: 같은 attempt의 app-server와 cli-runner 완료가 동시에 와도 하나만 진행하고 runner는 B에 한 번만 호출된다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const cli = await startA(h);
  const app = { source: "app-server", eventId: "turn-a-1", taskId: "A", attemptId: cli.attemptId,
    sourceRevision: cli.sourceRevision, status: "SUCCEEDED" };
  const [x, y] = await Promise.all([h.engine.onCompletion(app), h.engine.onCompletion(cli)]);
  const heads = [x.steps[0], y.steps[0]];
  assert.equal(heads.filter(step => step.status === "CONTINUED").length, 1, "exactly one source continues");
  const loser = heads.find(step => step.status !== "CONTINUED");
  assert.equal(loser.code, "STALE_CALLBACK");
  assert.equal(h.calls.filter(call => call.taskId === "B").length, 1, "runner called for B once");
  assert.equal(h.calls.length, 2, "runner calls: A (seed) + B");
  assert.equal(h.store.saves.filter(cp => cp.recentExecution?.primaryJira === "A").length, 1, "A saved once");
});

await test("R1 operator BLOCKED: save 응답 유실 후 resume해도 operator가 BLOCKED로 둔 B는 자동으로 다시 dispatch되지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.store.saveFaults.push("after-unreadable"); // write landed, response lost, re-read fails: A stays SAVING
  const stopped = await h.engine.onCompletion(completionA);
  assert.equal(stopped.steps[0].code, "CHECKPOINT_CONFLICT");
  assert.equal(h.ledger.readEvent(KEY_CLI_A).state, "SAVING");
  // The operator records B as BLOCKED against an older observation (rev-0) while A is still SAVING.
  assert.ok(h.ledger.createAttempt("B", { taskId: "B", attemptId: "attempt-ops-block",
    sourceRevision: "jira-snapshot/rev-0", state: "BLOCKED" }));

  const resumed = await h.engine.resume(completionA);
  assert.equal(h.calls.length, 1, "runner must not be called for B after an operator BLOCKED record");
  assert.equal(resumed.dispatched?.status, "STOPPED", "B dispatch is refused");
  assert.equal(resumed.dispatched?.code, "ALREADY_DISPATCHED");
  assert.equal(h.ledger.readAttempt("B").state, "BLOCKED", "operator decision left as found");
  assert.equal(h.ledger.readAttempt("B").attemptId, "attempt-ops-block");
});

await test("R1b current source BLOCKED: save 응답 유실 후 resume해도 현재 source에서 BLOCKED인 B는 dispatch되지 않고 NEXT_NOT_READY로 멈춘다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.store.saveFaults.push("after-unreadable"); // write landed (stored: A DONE, B READY), response lost, re-read fails
  const stopped = await h.engine.onCompletion(completionA);
  assert.equal(stopped.steps[0].code, "CHECKPOINT_CONFLICT");
  assert.equal(h.ledger.readEvent(KEY_CLI_A).state, "SAVING");
  assert.equal(h.ledger.readAttempt("B"), null, "the ledger has no record for B (no BLOCKED entry)");
  h.source.statuses.B = "BLOCKED"; // the current source now observes B as BLOCKED

  const resumed = await h.engine.resume(completionA);
  assert.equal(h.calls.length, 1, "runner must not be called for B: the current source no longer shows B READY");
  assert.equal(resumed.status, "STOPPED", `got ${resumed.status}/${resumed.code}`);
  assert.equal(resumed.code, "NEXT_NOT_READY");
  assert.equal(h.ledger.readAttempt("B"), null, "no Attempt is created for B");
  assert.equal(h.ledger.readEvent(KEY_CLI_A).state, "SAVED", "A's save is proven, so the event is SAVED");
});

await test("RPL-236 정상 증분 갱신: 변경된 A만 담긴 delta가 와도 체크포인트에 READY로 남은 B를 한 번 dispatch하고 NEXT_NOT_READY로 멈추지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.source.incremental = true; // the next observation lists only A (DONE); B is unchanged and stays READY in the Checkpoint
  const res = await h.engine.onCompletion(completionA);
  assert.equal(res.steps[0].dispatched?.status, "DISPATCHED", `got ${JSON.stringify(res.steps[0])}`);
  assert.deepEqual(h.calls.map(call => call.taskId), ["A", "B"], "runner calls: A (seed) + B once each");
  assert.equal(h.ledger.readAttempt("B").state, "COMPLETED");
  assert.notEqual(res.steps.at(-1).code, "NEXT_NOT_READY");
});

await test("RPL-236 증분 갱신이 B를 BLOCKED로 보여 주면 저장된 READY여도 B를 dispatch하지 않고 NEXT_NOT_READY로 멈춘다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.source.incremental = true;
  h.store.saveFaults.push("after-unreadable"); // stored: A DONE, B READY; the save response is lost
  const stopped = await h.engine.onCompletion(completionA);
  assert.equal(stopped.steps[0].code, "CHECKPOINT_CONFLICT");
  h.source.statuses.B = "BLOCKED"; // the resume's delta lists B, so B's stored READY is stale

  const resumed = await h.engine.resume(completionA);
  assert.equal(h.calls.length, 1, "runner must not be called for B");
  assert.equal(resumed.status, "STOPPED", `got ${resumed.status}/${resumed.code}`);
  assert.equal(resumed.code, "NEXT_NOT_READY");
  assert.equal(h.ledger.readAttempt("B"), null, "no Attempt is created for B");
});

await test("R2 second source: 같은 attempt의 cli 완료가 claim만 되고 멈춘 뒤 resume해도 A는 한 번만 저장되고 PR HEAD를 덮어쓰지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const cli = await startA(h);
  const app = { source: "app-server", eventId: "turn-a-1", taskId: "A", attemptId: cli.attemptId,
    sourceRevision: cli.sourceRevision, status: "SUCCEEDED", prHead: "a".repeat(40) };
  h.store.failReads = 1; // app-server completion completes the Attempt, then stops before the save
  const stopped = await h.engine.onCompletion(app);
  assert.equal(stopped.steps[0].code, "CHECKPOINT_UNAVAILABLE");
  assert.equal(h.ledger.readAttempt("A").state, "COMPLETED");
  // The cli-runner completion of the same Attempt was claimed (RECEIVED) and the process stopped before rejecting it.
  h.ledger.claimEvent(KEY_CLI_A, { key: KEY_CLI_A, taskId: "A", attemptId: cli.attemptId, state: "RECEIVED", event: cli });

  const second = await h.engine.resume(cli);
  assert.equal(second.status, "REJECTED", "a stale second source must not continue the chain");
  assert.equal(second.code, "STALE_CALLBACK");
  assert.equal(h.store.saves.length, 0, "the second source saves no checkpoint");
  assert.equal(h.calls.length, 1, "no runner call for B from the second source");

  const resumed = await h.engine.resume(app);
  assert.equal(resumed.status, "CONTINUED");
  const savesA = h.store.saves.filter(cp => cp.recentExecution?.primaryJira === "A");
  assert.equal(savesA.length, 1, "A saved exactly once");
  assert.equal(savesA[0].recentExecution.prHead, "a".repeat(40), "PR HEAD is the app-server event's, not null from cli");
  assert.equal(h.calls.length, 2, "B dispatched once");
});

await test("R3 pre-write save failure: 실제 source observer(in-memory expectedPriorRevision)에서도 resume이 INVENTORY_SOURCE_REVISION_CONFLICT에 갇히지 않는다", async () => {
  const statuses = { A: "READY", B: "READY", C: "WAITING" };
  const observer = createF4SourceObserver({
    approvedScope,
    readJiraIssue: async key => ({ fields: { updated: `t-${statuses[key]}`,
      status: { statusCategory: { key: statuses[key] === "DONE" ? "done" : "new" } } } }),
    readJiraComments: async key => ({ comments: statuses[key] === "WAITING" ? [] : [{ id: `c-${key}`,
      author: { accountId: "owner" }, body: "APPROVED" }] }),
    prForTask: async id => ({ number: id.charCodeAt(0) }),
    readGitHubPull: async number => {
      const merged = statuses[String.fromCharCode(number)] === "DONE";
      return { state: merged ? "closed" : "open", merged, head: { sha: "a".repeat(40) } };
    },
    readGitHubChecks: async () => ({ check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] }),
    ownerAccountId: "owner",
    approvalPattern: /APPROVED/,
  });
  const seed = createF4ScopePreservingCheckpoint({ approvedScope, currentCheckpoint: null, expectedCheckpointRevision: null,
    refresh: await observer(), recentExecution: null, nextReadyId: null, stopReason: null });
  assert.equal(seed.ok, true);
  const store = {
    value: seed.checkpoint, saves: [], saveFaults: [],
    async readCheckpoint() { return { ok: true, value: store.value }; },
    async compareAndSetCheckpoint({ expectedRevision, checkpoint }) {
      const fault = store.saveFaults.shift() ?? null;
      if (fault === "before") throw new Error("save lost before the write");
      if ((store.value?.checkpointRevision ?? null) !== expectedRevision) return { ok: false };
      store.value = checkpoint;
      store.saves.push(checkpoint);
      return { ok: true };
    },
  };
  const ledger = createContinuationLedger(fs.mkdtempSync(path.join(root, "state-r3-")));
  const calls = [];
  let attempts = 0;
  // Owner approvals at the current HEAD for every task (the approval gate passes; it is not what this test covers).
  const approvals = Object.fromEntries(Object.keys(statuses).map(id => [id, approvalFor(id, HEAD0)]));
  const engine = createF4AutoContinue({ ledger, checkpointStore: store, approvedScope: independentScope, observeSource: observer,
    buildRequest: ({ taskId, attemptId, sourceRevision, checkpoint }) => ({ taskId, attemptId, sourceRevision,
      checkpointRevision: checkpoint.checkpointRevision,
      writerLease: { taskId, attemptId, worktreePath: WT, ownerApproval: approvals[taskId],
        ownerApprovalRef: ownerApprovalDigest(approvals[taskId]) }, promptText: "stub" }),
    readOwnerApproval: async ({ taskId }) => approvals[taskId] ?? null,
    readWorktreeHead: async () => HEAD0,
    runner: async request => { calls.push(request.taskId); statuses[request.taskId] = "DONE"; return succeed(); },
    newAttemptId: () => `r3-attempt-${++attempts}`,
    writer: "codex-writer",
  });
  const started = await engine.dispatch("A", store.value);
  assert.equal(started.status, "DISPATCHED");
  const completion = started.completion;

  store.saveFaults.push("before"); // nothing written; the event stays SAVING
  const lost = await engine.onCompletion(completion);
  assert.equal(lost.steps[0].code, "CHECKPOINT_CONFLICT");
  assert.equal(store.saves.length, 0, "nothing written");

  const resumed = await engine.resume(completion);
  assert.equal(resumed.status, "CONTINUED", `resume must proceed, got ${resumed.code ?? resumed.status}`);
  assert.equal(store.saves.length, 2, "A and B each saved once");
  assert.deepEqual(calls, ["A", "B"], "B dispatched once after resume");
});

await test("R4 legacy attempt: completedBy 없이 기록된 이전 버전의 COMPLETED attempt에서 resume해도 event를 REJECTED_STALE로 바꾸지 않고 RECOVERY_REQUIRED로 멈춘다", async () => {
  for (const state of ["RECEIVED", "SAVING"]) {
    const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
    const completionA = await startA(h);
    // Old-format records: the Attempt is COMPLETED with no completedBy, the event is still open with its stored event.
    const dispatched = h.ledger.readAttempt("A");
    assert.ok(h.ledger.updateAttempt("A", dispatched, { taskId: "A", attemptId: dispatched.attemptId,
      sourceRevision: dispatched.sourceRevision, state: "COMPLETED" }));
    assert.equal(h.ledger.readAttempt("A").completedBy, undefined, "legacy record has no completedBy");
    assert.ok(h.ledger.claimEvent(KEY_CLI_A, { key: KEY_CLI_A, taskId: "A", attemptId: completionA.attemptId,
      state, event: completionA, ...(state === "SAVING" ? { expectedRevision: 1 } : {}) }));
    const before = JSON.stringify(h.ledger.readEvent(KEY_CLI_A));

    const resumed = await h.engine.resume(completionA);
    assert.equal(resumed.status, "STOPPED", `${state}: got ${resumed.status}/${resumed.code}`);
    assert.equal(resumed.code, "RECOVERY_REQUIRED", state);
    assert.equal(h.ledger.readEvent(KEY_CLI_A).state === "REJECTED_STALE", false, `${state}: never REJECTED_STALE`);
    assert.equal(JSON.stringify(h.ledger.readEvent(KEY_CLI_A)), before, `${state}: event record untouched`);
    assert.equal(h.calls.length, 1, `${state}: runner not called for B`);
    assert.equal(h.ledger.readAttempt("A").state, "COMPLETED", `${state}: attempt left as found`);
  }
});

// RPL-534: the repeated-failure ledger gate, backed by the real ledger file (temp git repo, temp state root).
const KEY = "writer:runner_failed";
function findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(full, name);
      if (hit) return hit;
    } else if (entry.name === name) return full;
  }
  return null;
}
function ledgerFixture() {
  const repo = fs.mkdtempSync(path.join(root, "ledger-repo-"));
  assert.equal(spawnSync("git", ["init", "-q", repo], { encoding: "utf8" }).status, 0);
  const opts = { stateRootOverride: fs.mkdtempSync(path.join(root, "ledger-state-")) };
  return {
    record: (scope, invariantKey) => recordFailure(repo, { scope, source: "writer", invariantKey,
      strategy: `시도 ${invariantKey}` }, opts),
    gate: ({ taskId, invariantKey }) => evaluateFailure(repo, { scope: taskId, invariantKey }, opts),
    // The deps.failureLedger shape the engine calls for an App Server FAILED completion (RPL-543).
    writeDep: { record: input => recordFailure(repo, input, opts) },
    file: () => findFile(opts.stateRootOverride, "failure-ledger.json"),
  };
}
// Same new-observation steps as the explicit re-dispatch test above: store B's new READY revision first.
async function observeNew(f) {
  const observed = await f.source.observe();
  const current = f.store.value;
  const projected = createF4ScopePreservingCheckpoint({ approvedScope, currentCheckpoint: current,
    expectedCheckpointRevision: current.checkpointRevision, refresh: observed,
    recentExecution: current.recentExecution, nextReadyId: null, stopReason: null });
  assert.equal(projected.ok, true, `projection refused: ${projected.reason ?? ""}`);
  const saved = await f.store.compareAndSetCheckpoint({ objectiveId: "RPL-112",
    expectedRevision: current.checkpointRevision, checkpoint: projected.checkpoint });
  assert.equal(saved.ok, true, "new observation saved");
}

await test("F1 장부 STOP: 같은 원인으로 2회 실패한 B는 자동 이어가기 전에 멈추고 runner를 부르지 않는다", async () => {
  const lf = ledgerFixture();
  lf.record("B", KEY);
  lf.record("B", KEY);
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate });
  h.ledger.createAttempt("B", { taskId: "B", attemptId: "old-b", sourceRevision: "rev-old", state: "FAILED",
    invariantKey: KEY });
  const res = await h.engine.onCompletion(await startA(h));
  assert.equal(res.steps[0].status, "STOPPED", JSON.stringify(res.steps[0]));
  assert.equal(res.steps[0].code, "FAILURE_LEDGER_STOP");
  assert.equal(res.steps[0].blockingTaskId, "B");
  assert.equal(h.calls.length, 1, "runner not called for B (only the seed A run)");
  assert.equal(h.ledger.readAttempt("B").attemptId, "old-b", "B Attempt left as found");
});

await test("F2 장부 손상: 장부를 읽을 수 없으면 B를 이어 가지 않고 FAILURE_LEDGER_UNAVAILABLE로 멈추며 파일을 건드리지 않는다", async () => {
  const lf = ledgerFixture();
  lf.record("B", KEY);
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate });
  h.ledger.createAttempt("B", { taskId: "B", attemptId: "old-b", sourceRevision: "rev-old", state: "FAILED",
    invariantKey: KEY });
  assert.ok(lf.file(), "ledger file exists before corruption");
  const corrupt = "{ corrupted";
  fs.writeFileSync(lf.file(), corrupt);
  const res = await h.engine.onCompletion(await startA(h));
  assert.equal(res.steps[0].code, "FAILURE_LEDGER_UNAVAILABLE", JSON.stringify(res.steps[0]));
  assert.equal(h.calls.length, 1, "runner not called for B");
  assert.equal(fs.readFileSync(lf.file(), "utf8"), corrupt, "corrupt ledger left untouched");
});

await test("F3 키 없는 FAILED Attempt: 판정할 원인 키가 없으면 FAILURE_LEDGER_UNAVAILABLE로 멈춘다", async () => {
  const lf = ledgerFixture();
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate });
  h.ledger.createAttempt("B", { taskId: "B", attemptId: "old-b", sourceRevision: "rev-old", state: "FAILED" });
  const res = await h.engine.onCompletion(await startA(h));
  assert.equal(res.steps[0].code, "FAILURE_LEDGER_UNAVAILABLE", JSON.stringify(res.steps[0]));
  assert.equal(h.calls.length, 1);
});

await test("F4 장부 ALLOW: 한 번만 실패한 B는 정지되지 않고 기존 규칙(ALREADY_DISPATCHED)을 따른다", async () => {
  const lf = ledgerFixture();
  lf.record("B", KEY);
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate });
  h.ledger.createAttempt("B", { taskId: "B", attemptId: "old-b", sourceRevision: "rev-old", state: "FAILED",
    invariantKey: KEY });
  const res = await h.engine.onCompletion(await startA(h));
  assert.equal(res.steps[0].status, "CONTINUED", JSON.stringify(res.steps[0]));
  assert.equal(res.steps[0].dispatched.code, "ALREADY_DISPATCHED", "no ledger stop on the automatic chain");
});

await test("F5 명시 재dispatch: 같은 원인 2회째 실패 뒤 새 관측이 있어도 장부 STOP이면 Attempt를 바꾸지 않고 멈춘다", async () => {
  const lf = ledgerFixture();
  lf.record("B", KEY);
  const f = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
    plan: { B: () => ({ status: "FAILED", ledgerKey: KEY }) } });
  const failed = await f.engine.onCompletion(await startA(f));
  assert.equal(failed.steps[0].dispatched.code, "RUNNER_FAILED");
  assert.equal(f.ledger.readAttempt("B").invariantKey, KEY, "failed Attempt keeps the ledger key");
  const failedAttemptId = f.ledger.readAttempt("B").attemptId;
  lf.record("B", KEY);
  await observeNew(f);
  const stopped = await f.engine.dispatch("B", f.store.value);
  assert.equal(stopped.status, "STOPPED", JSON.stringify(stopped));
  assert.equal(stopped.code, "FAILURE_LEDGER_STOP");
  assert.equal(f.calls.length, 2, "no runner call after the stop (seed A + first B)");
  assert.equal(f.ledger.readAttempt("B").attemptId, failedAttemptId, "settled Attempt not replaced");
});

await test("F6 명시 재dispatch 허용: 장부가 1회 실패만 보여 주면 새 관측 뒤 B를 다시 실행한다", async () => {
  const lf = ledgerFixture();
  lf.record("B", KEY);
  const f = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
    plan: { B: () => ({ status: "FAILED", ledgerKey: KEY }) } });
  await f.engine.onCompletion(await startA(f));
  await observeNew(f);
  const again = await f.engine.dispatch("B", f.store.value);
  assert.notEqual(again.code, "FAILURE_LEDGER_STOP", JSON.stringify(again));
  assert.equal(f.calls.length, 3, "ALLOW: runner called again for B");
});

// RPL-543: App Server FAILED completion is recorded in the repeated-failure ledger before the Attempt is settled.
// A is finished by its CLI completion, which dispatches B. B's runner returns a non-terminal status, so B stays
// DISPATCHED and waits for its App Server completion event, as in production.
function appServerFailed(dispatched, eventId) {
  return { source: "app-server", eventId, taskId: "B", attemptId: dispatched.attemptId,
    sourceRevision: dispatched.sourceRevision, status: "FAILED", prHead: null };
}
async function startAThenB(h) {
  const res = await h.engine.onCompletion(await startA(h));
  assert.equal(res.steps[0].status, "CONTINUED", JSON.stringify(res.steps[0]));
  assert.equal(res.steps[0].dispatched.status, "DISPATCHED", JSON.stringify(res.steps[0]));
  return res.steps[0].dispatched;
}
const STARTED_B = { B: () => ({ status: "STARTED" }) };

await test("T1 App Server FAILED 완료: 장부에 1건이 기록되고 attempt에 invariantKey가 저장되며, 새 관측 뒤 dispatch는 게이트를 통과한다", async () => {
  const lf = ledgerFixture();
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
    failureLedger: lf.writeDep, plan: STARTED_B });
  const b1 = await startAThenB(h);
  const stopped = await h.engine.onCompletion(appServerFailed(b1, "as-b-1"));
  assert.equal(stopped.steps[0].status, "STOPPED", JSON.stringify(stopped.steps[0]));
  assert.equal(stopped.steps[0].code, "PREDECESSOR_NOT_SUCCEEDED", JSON.stringify(stopped.steps[0]));
  const attempt = h.ledger.readAttempt("B");
  assert.equal(attempt.state, "FAILED");
  assert.equal(attempt.invariantKey, "appserver:failed", "key normalized from the App Server event");
  const decision = lf.gate({ taskId: "B", invariantKey: "appserver:failed" });
  assert.equal(decision.evidence.length, 1, "exactly one failure recorded");
  assert.equal(decision.status, "ALLOW", "one failure is allowed");
  await observeNew(h);
  const again = await h.engine.dispatch("B", h.store.value);
  assert.equal(again.status, "DISPATCHED", JSON.stringify(again));
  assert.notEqual(again.code, "FAILURE_LEDGER_STOP");
  assert.equal(h.calls.length, 3, "gate passed: B runner called again (seed A, B, B again)");
});

await test("T2 같은 키 App Server FAILED 2회: 2회째 뒤 다음 dispatch는 FAILURE_LEDGER_STOP으로 막히고 runner를 부르지 않는다", async () => {
  const lf = ledgerFixture();
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
    failureLedger: lf.writeDep, plan: STARTED_B });
  const b1 = await startAThenB(h);
  await h.engine.onCompletion(appServerFailed(b1, "as-b-1"));
  await observeNew(h);
  const b2 = await h.engine.dispatch("B", h.store.value);
  assert.equal(b2.status, "DISPATCHED", JSON.stringify(b2));
  await h.engine.onCompletion(appServerFailed(b2, "as-b-2"));
  await observeNew(h);
  const stopped = await h.engine.dispatch("B", h.store.value);
  assert.equal(stopped.status, "STOPPED", JSON.stringify(stopped));
  assert.equal(stopped.code, "FAILURE_LEDGER_STOP", JSON.stringify(stopped));
  assert.equal(h.calls.length, 3, "no runner call after the stop (seed A, B, B again)");
  assert.equal(h.ledger.readAttempt("B").attemptId, b2.attemptId, "settled Attempt not replaced");
});

await test("T3 장부 기록 실패: record가 throw하거나 recorded가 아니면 FAILURE_LEDGER_WRITE_FAILED로 멈추고 재시도·연속 실행이 없다", async () => {
  const badLedgers = [
    { name: "throw", dep: { record: () => { throw new Error("ledger unavailable"); } } },
    { name: "unrecorded", dep: { record: () => ({ status: "ALLOW" }) } },
  ];
  for (const { name, dep } of badLedgers) {
    const lf = ledgerFixture();
    const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
      failureLedger: dep, plan: STARTED_B });
    const b1 = await startAThenB(h);
    const res = await h.engine.onCompletion(appServerFailed(b1, "as-b-1"));
    assert.equal(res.steps.length, 1, `${name}: no continuation step`);
    assert.equal(res.steps[0].status, "STOPPED", `${name}: ${JSON.stringify(res.steps[0])}`);
    assert.equal(res.steps[0].code, "FAILURE_LEDGER_WRITE_FAILED", `${name}: ${JSON.stringify(res.steps[0])}`);
    assert.equal(h.ledger.readAttempt("B").state, "UNKNOWN", `${name}: needsRecovery state`);
    const retry = await h.engine.dispatch("B", h.store.value);
    assert.notEqual(retry.status, "DISPATCHED", `${name}: no re-dispatch`);
    const resumed = await h.engine.resume(appServerFailed(b1, "as-b-1"));
    assert.equal(resumed.code, "RECOVERY_REQUIRED", `${name}: ${JSON.stringify(resumed)}`);
    assert.equal(h.calls.length, 2, `${name}: runner called only for seed A and B`);
  }
});

// RPL-543 키 분리: 장부 키에 App Server 원인 code를 넣어, 서로 다른 원인의 실패가 같은 키로 과차단되지 않게 한다.
await test("T4 서로 다른 code의 App Server FAILED 각 1회: 원인별 키로 나뉘어 장부 STOP되지 않는다", async () => {
  const lf = ledgerFixture();
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
    failureLedger: lf.writeDep, plan: STARTED_B });
  const b1 = await startAThenB(h);
  await h.engine.onCompletion({ ...appServerFailed(b1, "as-b-1"), code: "quota_exceeded" });
  assert.equal(h.ledger.readAttempt("B").invariantKey, "appserver:quota_exceeded", "key carries the App Server code");
  await observeNew(h);
  const b2 = await h.engine.dispatch("B", h.store.value);
  assert.equal(b2.status, "DISPATCHED", JSON.stringify(b2));
  await h.engine.onCompletion({ ...appServerFailed(b2, "as-b-2"), code: "sandbox_denied" });
  assert.equal(h.ledger.readAttempt("B").invariantKey, "appserver:sandbox_denied", "a different cause gets its own key");
  await observeNew(h);
  const b3 = await h.engine.dispatch("B", h.store.value);
  assert.notEqual(b3.code, "FAILURE_LEDGER_STOP", JSON.stringify(b3));
  assert.equal(b3.status, "DISPATCHED", JSON.stringify(b3));
});

await test("T5 같은 code App Server FAILED 2회: 원인이 같으면 2회째 뒤 다음 dispatch가 FAILURE_LEDGER_STOP으로 막힌다", async () => {
  const lf = ledgerFixture();
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
    failureLedger: lf.writeDep, plan: STARTED_B });
  const b1 = await startAThenB(h);
  await h.engine.onCompletion({ ...appServerFailed(b1, "as-b-1"), code: "quota_exceeded" });
  await observeNew(h);
  const b2 = await h.engine.dispatch("B", h.store.value);
  assert.equal(b2.status, "DISPATCHED", JSON.stringify(b2));
  await h.engine.onCompletion({ ...appServerFailed(b2, "as-b-2"), code: "quota_exceeded" });
  await observeNew(h);
  const stopped = await h.engine.dispatch("B", h.store.value);
  assert.equal(stopped.code, "FAILURE_LEDGER_STOP", JSON.stringify(stopped));
  assert.equal(h.calls.length, 3, "no runner call after the stop (seed A, B, B again)");
});

await test("T6 code 정규화: code가 없거나 비정상이면 appserver:failed로 fallback하고, 있으면 안전 문자만 남겨 64자로 자른다", async () => {
  const cases = [
    { code: undefined, key: "appserver:failed" },
    { code: 42, key: "appserver:failed" },
    { code: "", key: "appserver:failed" },
    { code: "   ", key: "appserver:failed" },
    { code: "Rate Limit/429.x", key: "appserver:rate_limit_429_x" },
    { code: "c".repeat(100), key: `appserver:${"c".repeat(64)}` },
  ];
  for (const { code, key } of cases) {
    const lf = ledgerFixture();
    const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
      failureLedger: lf.writeDep, plan: STARTED_B });
    const b1 = await startAThenB(h);
    const event = { ...appServerFailed(b1, "as-b-1") };
    if (code !== undefined) event.code = code;
    await h.engine.onCompletion(event);
    assert.equal(h.ledger.readAttempt("B").invariantKey, key, `code ${JSON.stringify(code)}`);
  }
});

// RPL-543: adapter -> engine -> failure ledger. Each run words the same unregistered codexErrorInfo differently;
// the adapter must collapse both into one key so the second FAILED stops the chain.
function appServerTurnFailed(threadId, turnId, codexErrorInfo) {
  return { method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed",
    error: { message: "m", codexErrorInfo } } } };
}
async function adapterFor(h, bound) {
  return createAppServerCompletionAdapter({
    autoContinue: h.engine,
    lookupAttempt: async () => ({ taskId: "B", attemptId: bound.attempt.attemptId,
      sourceRevision: bound.attempt.sourceRevision, turnId: bound.turnId }),
  });
}

await test("T9 어댑터 연결: 실행마다 다른 미등록 codexErrorInfo 문자열 2회는 같은 unclassified 키로 모여 2회째 뒤 정지한다", async () => {
  const lf = ledgerFixture();
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
    failureLedger: lf.writeDep, plan: STARTED_B });
  const b1 = await startAThenB(h);
  const bound = { attempt: b1, turnId: "turn-1" };
  const adapter = await adapterFor(h, bound);
  const first = await adapter.handleNotification(appServerTurnFailed("th-1", "turn-1", "weird-123"));
  assert.equal(first.status, "FORWARDED", JSON.stringify(first));
  assert.equal(h.ledger.readAttempt("B").invariantKey, "appserver:unclassified");
  await observeNew(h);
  const b2 = await h.engine.dispatch("B", h.store.value);
  assert.equal(b2.status, "DISPATCHED", JSON.stringify(b2));
  bound.attempt = b2;
  bound.turnId = "turn-2";
  const second = await adapter.handleNotification(appServerTurnFailed("th-1", "turn-2", "weird-456"));
  assert.equal(second.status, "FORWARDED", JSON.stringify(second));
  assert.equal(h.ledger.readAttempt("B").invariantKey, "appserver:unclassified");
  await observeNew(h);
  const stopped = await h.engine.dispatch("B", h.store.value);
  assert.equal(stopped.code, "FAILURE_LEDGER_STOP", JSON.stringify(stopped));
  assert.equal(h.calls.length, 3, "no runner call after the stop (seed A, B, B again)");
});

await test("T10 어댑터 연결: 등록 값 modelNotFound와 단일 key httpConnectionFailed는 각자의 키를 쓴다", async () => {
  const cases = [
    // The engine lowercases the code when it builds the key (appServerInvariantKeyOf), so the key is lowercase.
    [{ codexErrorInfo: "modelNotFound" }, "appserver:modelnotfound"],
    [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }, "appserver:httpconnectionfailed"],
  ];
  for (const [error, key] of cases) {
    const lf = ledgerFixture();
    const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
      failureLedger: lf.writeDep, plan: STARTED_B });
    const b1 = await startAThenB(h);
    const bound = { attempt: b1, turnId: "turn-1" };
    const adapter = await adapterFor(h, bound);
    const message = appServerTurnFailed("th-1", "turn-1", error.codexErrorInfo);
    const out = await adapter.handleNotification(message);
    assert.equal(out.status, "FORWARDED", JSON.stringify(out));
    assert.equal(h.ledger.readAttempt("B").invariantKey, key, JSON.stringify(error));
  }
});

// RPL-543 (a): the UNKNOWN write after a failed record must be checked. A concurrent settle between the read and the
// write makes updateAttempt return false; the engine then rejects STALE_CALLBACK instead of reporting a ledger failure.
await test("T7 UNKNOWN 전환 거부: 장부 기록 실패 뒤 동시 갱신으로 UNKNOWN 쓰기가 막히면 STALE_CALLBACK으로 거부하고 기존 상태를 덮어쓰지 않는다", async () => {
  const lf = ledgerFixture();
  let h;
  const failureLedger = { record: () => {
    const current = h.ledger.readAttempt("B");
    h.ledger.updateAttempt("B", current, { ...current, state: "COMPLETED" });
    return { recorded: false };
  } };
  h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
    failureLedger, plan: STARTED_B });
  const b1 = await startAThenB(h);
  const res = await h.engine.onCompletion(appServerFailed(b1, "as-b-1"));
  assert.equal(res.steps[0].status, "REJECTED", JSON.stringify(res.steps[0]));
  assert.equal(res.steps[0].code, "STALE_CALLBACK", JSON.stringify(res.steps[0]));
  assert.equal(h.ledger.readAttempt("B").state, "COMPLETED", "the concurrent settle is kept, not overwritten");
});

// RPL-543 (b): only an App Server FAILED completion is written to the repeated-failure ledger. A cli-runner FAILED
// or an App Server non-SUCCEEDED status (for example BLOCKED) still settles FAILED, but without a ledger record.
await test("T8 장부 기록 범위: app-server FAILED만 장부에 쓰고, cli-runner FAILED와 app-server BLOCKED는 장부 없이 FAILED로 정착한다", async () => {
  const cases = [
    { name: "cli-runner FAILED", make: b => ({ ...appServerFailed(b, "cli:x"), source: "cli-runner" }) },
    { name: "app-server BLOCKED", make: b => ({ ...appServerFailed(b, "as-b-1"), status: "BLOCKED" }) },
  ];
  for (const { name, make } of cases) {
    const lf = ledgerFixture();
    let records = 0;
    const failureLedger = { record: input => { records += 1; return lf.writeDep.record(input); } };
    const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" }, failureGate: lf.gate,
      failureLedger, plan: STARTED_B });
    const b1 = await startAThenB(h);
    const res = await h.engine.onCompletion(make(b1));
    assert.equal(records, 0, `${name}: no ledger write`);
    assert.equal(res.steps[0].code, "PREDECESSOR_NOT_SUCCEEDED", `${name}: ${JSON.stringify(res.steps[0])}`);
    const attempt = h.ledger.readAttempt("B");
    assert.equal(attempt.state, "FAILED", name);
    assert.equal(attempt.invariantKey, undefined, `${name}: no invariant key`);
  }
});

// RPL-168 regression: a blocked READY task no longer stops the chain when another READY task explicitly
// declares it does not depend on the blocked one. The blocked task is never re-run.
const SCOPE_INDEP = scopeWithDeps([["A", []], ["B", []], ["C", ["B"]], ["D", []], ["E", undefined]]);
const READY_ALL = { A: "READY", B: "READY", C: "READY", D: "READY", E: "READY" };
const blockedB = code => ({ B: () => ({ status: "BLOCKED", code }) });

await test("RPL-168 막힌 B + 독립 D: B는 재시도 없이 막히고 D가 dispatch되며, B 의존 C와 의존 미확인 E는 실행되지 않는다", async () => {
  const h = build({ scope: SCOPE_INDEP, statuses: { ...READY_ALL }, plan: blockedB("WRITER_LEASE_HELD") });
  const res = await h.engine.onCompletion(await startA(h));
  const first = res.steps[0];
  assert.equal(first.status, "CONTINUED", JSON.stringify(first));
  assert.equal(first.dispatched.status, "DISPATCHED", JSON.stringify(first));
  assert.equal(first.dispatched.taskId, "D");
  assert.deepEqual(first.blocked.map(item => [item.taskId, item.code]), [["B", "WRITER_CONFLICT"]]);
  assert.equal(h.ledger.readAttempt("B").state, "BLOCKED");
  assert.equal(h.calls.filter(request => request.taskId === "B").length, 1, "B is never re-run");
  assert.equal(h.calls.some(request => request.taskId === "C" || request.taskId === "E"), false,
    "C depends on B; E has no declared dependency");
  assert.equal(h.ledger.readAttempt("C"), null);
  assert.equal(h.ledger.readAttempt("E"), null);
  const last = res.steps.at(-1);
  assert.equal(last.stopCode, "NO_INDEPENDENT_READY", JSON.stringify(last));
  assert.deepEqual(last.blocked.map(item => item.taskId), ["B"]);
  // Replaying D's completion (a duplicate callback or a resume) must not re-run the blocked B automatically.
  await h.engine.resume(first.dispatched.completion);
  assert.equal(h.calls.filter(request => request.taskId === "B").length, 1, "automatic chain never re-runs B");
  assert.equal(h.ledger.readAttempt("B").state, "BLOCKED", "B stays BLOCKED after the replay");
});

await test("RPL-168 막힌 B + B 의존 C만 READY: 독립 후보가 없으면 C는 실행되지 않고 BLOCKED 목록과 함께 멈춘다", async () => {
  const scope = scopeWithDeps([["A", []], ["B", []], ["C", ["B"]], ["E", undefined]]);
  const h = build({ scope, statuses: { A: "READY", B: "READY", C: "READY", E: "READY" },
    plan: blockedB("WRITER_WORKTREE_HELD") });
  const res = await h.engine.onCompletion(await startA(h));
  const first = res.steps[0];
  assert.equal(first.dispatched.code, "WRITER_CONFLICT", JSON.stringify(first));
  assert.equal(first.stopCode, "NO_INDEPENDENT_READY");
  assert.deepEqual(first.blocked.map(item => item.taskId), ["B"]);
  const skipped = Object.fromEntries(first.skipped.map(item => [item.taskId, item.reason]));
  assert.equal(skipped.C, "DEPENDS_ON_UNFINISHED");
  assert.equal(skipped.E, "DEPENDENCY_UNKNOWN");
  assert.equal(h.calls.some(request => request.taskId === "C" || request.taskId === "E"), false);
  assert.equal(h.calls.filter(request => request.taskId === "B").length, 1);
});

await test("RPL-168 의존 정보 없음: 막힌 B 뒤의 READY E에 의존 정보가 없으면 E를 독립으로 보지 않고 멈춘다", async () => {
  const scope = scopeWithDeps([["A", []], ["B", []], ["E", undefined]]);
  const h = build({ scope, statuses: { A: "READY", B: "READY", E: "READY" },
    plan: { B: () => { throw new Error("connection reset"); } } });
  const res = await h.engine.onCompletion(await startA(h));
  const first = res.steps[0];
  assert.equal(first.dispatched.code, "RESULT_UNKNOWN", JSON.stringify(first));
  assert.equal(first.stopCode, "NO_INDEPENDENT_READY");
  assert.equal(h.calls.some(request => request.taskId === "E"), false, "E is not dispatched without dependency info");
  assert.equal(h.ledger.readAttempt("B").state, "UNKNOWN");
  assert.equal(h.calls.filter(request => request.taskId === "B").length, 1, "UNKNOWN B is never retried");
});

// RPL-168: dependsOn is enforced on every path that can start a task, from the STORED Checkpoint.
const storedStatus = (h, id, status) => {
  h.store.value = { ...h.store.value, inventory: h.store.value.inventory.map(row => (row.id === id ? { ...row, status } : row)) };
};
const ranIds = h => h.calls.map(call => call.taskId);

await test("RPL-168 의존성 1 자동 연쇄: 순서상 앞선 B가 C를 기다리면 C를 먼저 실행하고 C가 DONE이 된 뒤 B를 한 번 실행한다", async () => {
  const h = build({ scope: scopeWithDeps([["A", []], ["B", ["C"]], ["C", ["A"]]]), statuses: { A: "READY", B: "READY", C: "READY" } });
  const res = await h.engine.onCompletion(await startA(h));
  assert.deepEqual(ranIds(h), ["A", "C", "B"]);
  assert.deepEqual(res.steps[0].skipped, [{ taskId: "B", reason: "DEPENDS_ON_UNFINISHED", dependsOn: ["C"] }]);
  assert.equal(res.steps.at(-1).status, "GOAL_DONE");
});

await test("RPL-168 의존성 2 자동 연쇄: 선행 업무가 끝나지 않으면 B를 실행하지 않고 Attempt도 만들지 않으며 resume도 같다", async () => {
  const h = build({ scope: scopeWithDeps([["A", []], ["B", ["C"]], ["C", []]]), statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  const res = await h.engine.onCompletion(completionA);
  assert.deepEqual(ranIds(h), ["A"]);
  assert.equal(h.ledger.readAttempt("B"), null);
  assert.equal(res.last.dispatched.code, "DEPENDS_ON_UNFINISHED", JSON.stringify(res.last));
  assert.equal(res.last.stopCode, "NO_INDEPENDENT_READY");
  const next = h.reboot();
  await next.engine.resume(completionA);
  assert.deepEqual(next.calls, []);
  assert.equal(h.ledger.readAttempt("B"), null);
});

const badDependsOn = [["없음", undefined, "DEPENDENCY_UNKNOWN"], ["null", null, "DEPENDENCY_UNKNOWN"],
  ["문자열", "A", "DEPENDENCY_UNKNOWN"], ["객체", {}, "DEPENDENCY_UNKNOWN"], ["빈 문자열", [""], "DEPENDENCY_UNKNOWN"],
  ["숫자", [1], "DEPENDENCY_UNKNOWN"], ["빈 칸이 있는 배열", new Array(1), "DEPENDENCY_UNKNOWN"],
  ["없는 업무", ["Z"], "DEPENDS_ON_UNFINISHED"], ["자기 자신", ["SELF"], "DEPENDS_ON_UNFINISHED"]];
for (const [label, value, code] of badDependsOn) {
  await test(`RPL-168 의존성 3 잘못된 의존 정보(${label}): 자동·명시 dispatch 모두 runner 0회, Attempt 없음`, async () => {
    const depsFor = id => (label === "자기 자신" ? [id] : value);
    const auto = build({ scope: scopeWithDeps([["A", []], ["B", depsFor("B")], ["C", ["B"]]]),
      statuses: { A: "READY", B: "READY", C: "READY" } });
    const res = await auto.engine.onCompletion(await startA(auto));
    assert.deepEqual(ranIds(auto), ["A"]);
    assert.equal(auto.ledger.readAttempt("B"), null);
    assert.equal(res.last.dispatched.code, code, JSON.stringify(res.last));

    const explicit = build({ scope: scopeWithDeps([["A", depsFor("A")], ["B", []], ["C", []]]),
      statuses: { A: "READY", B: "READY", C: "READY" } });
    const refused = await explicit.engine.dispatch("A", explicit.store.value);
    assert.equal(refused.status, "STOPPED");
    assert.equal(refused.code, code, JSON.stringify(refused));
    assert.deepEqual(explicit.calls, []);
    assert.equal(explicit.ledger.readAttempt("A"), null);
  });
}

await test("RPL-168 의존성 4 호출자 Checkpoint 불신: 호출자 사본에서 선행 업무를 DONE으로 바꿔도 저장본 기준으로 거부한다", async () => {
  const h = build({ scope: scopeWithDeps([["A", ["B"]], ["B", []], ["C", []]]), statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const forged = { ...h.store.value, inventory: h.store.value.inventory.map(row => (row.id === "B" ? { ...row, status: "DONE" } : row)) };
  const refused = await h.engine.dispatch("A", forged);
  assert.equal(refused.code, "DEPENDS_ON_UNFINISHED");
  const stale = await h.engine.dispatch("A", { ...forged, checkpointRevision: forged.checkpointRevision - 1 });
  assert.equal(stale.code, "CHECKPOINT_STALE");
  assert.deepEqual(h.calls, []);
  assert.equal(h.ledger.readAttempt("A"), null);
  storedStatus(h, "B", "DONE");
  assert.equal((await h.engine.dispatch("A", h.store.value)).status, "DISPATCHED", "저장본에서 DONE이면 실행한다");
});

await test("RPL-168 의존성 5 승인 확인 대기 중 선행 업무가 DONE에서 벗어나면 runner를 부르지 않는다", async () => {
  const h = build({ scope: scopeWithDeps([["A", []], ["B", ["A"]], ["C", []]]), statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  const approval = h.approvals.B;
  Object.defineProperty(h.approvals, "B", { get() { storedStatus(h, "A", "READY"); return approval; } });
  const res = await h.engine.onCompletion(completionA);
  assert.deepEqual(ranIds(h), ["A"]);
  assert.equal(h.ledger.readAttempt("B").state, "BLOCKED");
  assert.equal(h.ledger.readAttempt("B").code, "DEPENDS_ON_UNFINISHED");
  assert.deepEqual(res.steps[0].blocked.map(item => [item.taskId, item.code]), [["B", "DEPENDS_ON_UNFINISHED"]]);
});

await test("RPL-168 의존성 6 Writer 직전 재확인: runner 준비 중 선행 업무가 바뀌면 preStartCheck가 막고 의존성 코드로 남긴다", async () => {
  let started = 0;
  const h = build({ scope: scopeWithDeps([["A", []], ["B", ["A"]], ["C", []]]), statuses: { A: "READY", B: "READY", C: "WAITING" },
    plan: { B: async request => {
      storedStatus(h, "A", "READY");
      if (!(await request.preStartCheck())) return { status: "BLOCKED", code: "OWNER_APPROVAL_CHANGED" };
      started += 1;
      return succeed();
    } } });
  const res = await h.engine.onCompletion(await startA(h));
  assert.equal(started, 0, "Writer는 시작하지 않는다");
  assert.equal(h.ledger.readAttempt("B").code, "DEPENDS_ON_UNFINISHED");
  assert.equal(res.steps[0].dispatched.code, "DEPENDS_ON_UNFINISHED");
});

await test("RPL-168 의존성 7 재dispatch: 새 READY 관측이 있어도 선행 업무가 DONE이 아니면 기존 Attempt를 바꾸지 않는다", async () => {
  const h = build({ scope: scopeWithDeps([["A", []], ["B", ["A"]], ["C", []]]), statuses: { A: "READY", B: "READY", C: "WAITING" },
    plan: { B: () => ({ status: "FAILED" }) } });
  await h.engine.onCompletion(await startA(h));
  const before = h.ledger.readAttempt("B");
  assert.equal(before.state, "FAILED");
  h.store.value = { ...h.store.value, inventory: h.store.value.inventory.map(row => (row.id === "B" ? { ...row, sourceRevision: "rev-new" } : row)) };
  storedStatus(h, "A", "READY");
  const refused = await h.engine.dispatch("B", h.store.value);
  assert.equal(refused.code, "DEPENDS_ON_UNFINISHED", JSON.stringify(refused));
  assert.deepEqual(h.ledger.readAttempt("B"), before);
  assert.deepEqual(ranIds(h), ["A", "B"]);
  storedStatus(h, "A", "DONE");
  await h.engine.dispatch("B", h.store.value);
  assert.deepEqual(ranIds(h), ["A", "B", "B"], "선행 업무가 DONE이면 기존 재dispatch 규칙을 그대로 따른다");
});

await test("RPL-168 의존성 8 Checkpoint를 읽지 못하면 어느 확인 시점이든 runner를 부르지 않는다", async () => {
  // 명시 dispatch의 읽기 순서: 1 호출자 revision 대조, 2 Attempt 생성 전, 3 runner 직전.
  for (const failAt of [2, 3]) {
    const h = build({ statuses: { A: "READY", B: "READY", C: "READY" } });
    const read = h.store.readCheckpoint;
    let reads = 0;
    h.store.readCheckpoint = async () => ((reads += 1) === failAt ? { ok: false } : read());
    const refused = await h.engine.dispatch("A", h.store.value);
    assert.equal(refused.code, "CHECKPOINT_UNAVAILABLE", `failAt ${failAt}`);
    assert.deepEqual(h.calls, []);
    assert.equal(h.ledger.readAttempt("A")?.state ?? null, failAt === 2 ? null : "BLOCKED");
  }
});

await test("RPL-168 의존성 9 crash 뒤 resume: 의존 관계가 끝난 B는 정확히 한 번만 실행한다", async () => {
  const h = build({ scope: scopeWithDeps([["A", []], ["B", ["A"]], ["C", ["B"]]]), statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(h);
  h.store.failReads = 1;
  await h.engine.onCompletion(completionA);
  assert.deepEqual(ranIds(h), ["A"]);
  const next = h.reboot();
  await next.engine.resume(completionA);
  await next.engine.resume(completionA);
  assert.deepEqual(next.calls.map(call => call.taskId), ["B"]);
});

// RPL-240: operator re-observation. B runs once and settles FAILED/BLOCKED/UNKNOWN; A is already DONE.
async function settledB(outcome = { status: "FAILED" }, options = {}) {
  let runs = 0;
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" },
    plan: { B: () => (runs++ === 0 ? outcome : succeed()) }, ...options });
  await h.engine.onCompletion(await startA(h));
  assert.equal(h.calls.length, 2);
  return h;
}
async function refusedUnchanged(h, code, taskId = "B") {
  const before = JSON.stringify(h.store.value);
  const attempt = JSON.stringify(h.ledger.readAttempt(taskId));
  const calls = h.calls.length;
  const res = await h.engine.reobserve(taskId);
  assert.equal(res.status, "STOPPED");
  assert.equal(res.code, code);
  assert.equal(res.saved, false);
  assert.equal(JSON.stringify(h.store.value), before, `${code}: checkpoint unchanged`);
  assert.equal(JSON.stringify(h.ledger.readAttempt(taskId)), attempt, `${code}: Attempt unchanged`);
  assert.equal(h.calls.length, calls, `${code}: no runner call`);
  return res;
}

await test("RPL-240 재관측: FAILED·BLOCKED 업무의 새 READY 관측을 저장만 하고, 이후 명시 dispatch가 한 번 실행한다", async () => {
  for (const outcome of [{ status: "FAILED" }, { status: "BLOCKED", code: "WRITER_LEASE_HELD" }]) {
    const h = await settledB(outcome);
    assert.equal((await h.engine.dispatch("B", h.store.value)).code, "ALREADY_DISPATCHED");
    const before = h.store.value;
    const attempt = h.ledger.readAttempt("B");
    // Extra caller values are ignored: only the observer decides the revision and the status.
    const res = await h.engine.reobserve("B", { sourceRevision: "forged/rev", status: "DONE" });
    assert.equal(res.status, "REOBSERVED", JSON.stringify(res));
    assert.equal(res.sourceRevision, `jira-snapshot/rev-${h.source.revision}`);
    assert.equal(h.store.value.checkpointRevision, before.checkpointRevision + 1);
    assert.deepEqual(h.store.value.inventory.map(row => [row.id, row.status]), [["A", "DONE"], ["B", "READY"], ["C", "WAITING"]]);
    assert.deepEqual({ ...h.store.value.recentExecution }, { ...before.recentExecution }, "last execution kept");
    assert.equal(h.calls.length, 2, "re-observation never runs the task");
    assert.deepEqual(h.ledger.readAttempt("B"), attempt);
    assert.equal((await h.engine.dispatch("B", h.store.value)).status, "DISPATCHED");
    assert.equal(h.calls.length, 3);
  }
});

await test("RPL-240 거부: 결과 불명·완료·실행 중·미실행·범위 밖 업무는 관측도 저장도 하지 않는다", async () => {
  const h = await settledB({ status: "INDETERMINATE" });
  const observed = h.source.observed;
  await refusedUnchanged(h, "RECOVERY_REQUIRED");
  await refusedUnchanged(h, "ALREADY_COMPLETED", "A");
  await refusedUnchanged(h, "NO_SETTLED_ATTEMPT", "C");
  assert.equal((await h.engine.reobserve("../B")).code, "NOT_IN_APPROVED_SCOPE");
  assert.equal(h.source.observed, observed);

  // Running: refused at once, not queued behind the run.
  let finish;
  const r = build({ statuses: { A: "READY", B: "READY", C: "WAITING" },
    plan: { A: () => new Promise(resolve => { finish = resolve; }) } });
  const running = r.engine.dispatch("A", r.store.value);
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  await refusedUnchanged(r, "RECOVERY_REQUIRED", "A");
  finish({ status: "SUCCEEDED" });
  assert.equal((await running).status, "DISPATCHED");
  await refusedUnchanged(r, "ALREADY_DISPATCHED", "A");
});

await test("RPL-240 다른 업무 보존: 열린 Attempt나 저장이 끝나지 않은 완료가 있으면 멈추고, 그 완료는 이후 저장된다", async () => {
  const h = await settledB();
  h.ledger.createAttempt("C", { taskId: "C", attemptId: "c-1", sourceRevision: "x", state: "UNKNOWN" });
  assert.equal((await refusedUnchanged(h, "NOT_AFTER_COMPLETION")).blockingTaskId, "C");

  const g = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const completionA = await startA(g);
  g.ledger.createAttempt("B", { taskId: "B", attemptId: "b-1", sourceRevision: "jira-snapshot/rev-0", state: "FAILED" });
  g.store.saveFaults.push("before");
  assert.equal((await g.engine.onCompletion(completionA)).last.code, "CHECKPOINT_CONFLICT");
  assert.equal((await refusedUnchanged(g, "COMPLETION_SAVE_PENDING")).blockingTaskId, "A");
  await g.engine.resume(completionA);
  assert.equal(g.store.value.inventory.find(row => row.id === "A").status, "DONE");
  assert.equal((await g.engine.reobserve("B")).status, "REOBSERVED");
});

await test("RPL-240 관측: READY 아님은 저장 후 멈추고, 같은 revision·부분 관측·observer 오류는 저장하지 않는다", async () => {
  const h = await settledB();
  h.source.revision -= 1; // the next observation repeats the stored revision
  await refusedUnchanged(h, "NO_NEW_OBSERVATION");
  h.source.intercept = async observe => ({ ...await observe(), sourceRevision: null, coverage: "PARTIAL_DISCOVERY",
    partialReasons: ["NETWORK"] });
  await refusedUnchanged(h, "PARTIAL_DISCOVERY");
  h.source.intercept = async observe => ({ ...await observe(), observations: [{ id: "A", status: "DONE" }] });
  await refusedUnchanged(h, "TASK_NOT_OBSERVED");
  h.source.intercept = async () => { throw new Error("reader down"); };
  await refusedUnchanged(h, "SOURCE_UNAVAILABLE");
  // A restarted in-memory observer has no prior revision; the save is anchored on the stored one.
  h.source.intercept = async observe => ({ ...await observe(), expectedPriorRevision: null });
  assert.equal((await h.engine.reobserve("B")).status, "REOBSERVED");
  // The stored READY is now dispatchable. Once the source leaves READY, storing that closes it again.
  h.source.statuses.B = "WAITING";
  const res = await h.engine.reobserve("B");
  assert.deepEqual([res.status, res.code, res.saved], ["STOPPED", "OBSERVED_NOT_READY", true]);
  assert.equal((await h.engine.dispatch("B", h.store.value)).status, "STOPPED");
  assert.equal(h.calls.length, 2);
});

await test("RPL-240 미반영: 승인 범위 밖 source의 관측은 업무 행에 반영되지 않으므로 OBSERVATION_NOT_APPLIED로 멈추고 저장하지 않는다", async () => {
  const h = await settledB();
  h.source.intercept = async observe => ({ ...await observe(), sourceUri: "https://github.com/ranikun-labs/oh-my-ai/pull/1" });
  await refusedUnchanged(h, "OBSERVATION_NOT_APPLIED");
});

await test("RPL-240 관측 중 변경: 관측 도중 C가 시작되거나 B의 Attempt가 바뀌면 저장하지 않는다", async () => {
  const h = await settledB();
  const before = JSON.stringify(h.store.value);
  const saveCalls = h.store.saveCalls;
  h.source.intercept = async observe => {
    h.ledger.createAttempt("C", { taskId: "C", attemptId: "c-1", sourceRevision: "x", state: "DISPATCHED", runnerStatus: "SUCCEEDED" });
    return observe();
  };
  const started = await h.engine.reobserve("B");
  assert.deepEqual([started.code, started.blockingTaskId, started.saved], ["NOT_AFTER_COMPLETION", "C", false]);
  assert.equal(h.store.saveCalls, saveCalls);
  assert.equal(JSON.stringify(h.store.value), before);

  const g = await settledB();
  const beforeG = JSON.stringify(g.store.value);
  const saveCallsG = g.store.saveCalls;
  g.source.intercept = async observe => {
    const attempt = g.ledger.readAttempt("B");
    assert.ok(g.ledger.updateAttempt("B", attempt, { ...attempt, attemptId: "b-other" })); // still FAILED, another run
    return observe();
  };
  const changed = await g.engine.reobserve("B");
  assert.deepEqual([changed.code, changed.saved], ["ATTEMPT_STATE_CHANGED", false]);
  assert.equal(g.store.saveCalls, saveCallsG);
  assert.equal(JSON.stringify(g.store.value), beforeG);
});

await test("RPL-240 저장: CAS 충돌·저장 실패는 성공으로 보고하지 않고, 응답 유실은 재조회로만 확정한다", async () => {
  const h = await settledB();
  // Another process saves while this one observes: its Checkpoint must survive.
  let other;
  h.source.intercept = async observe => {
    const observed = await observe();
    other = { ...h.store.value, checkpointRevision: h.store.value.checkpointRevision + 1 };
    h.store.value = other;
    return observed;
  };
  const conflict = await h.engine.reobserve("B");
  assert.deepEqual([conflict.status, conflict.code, conflict.saved], ["STOPPED", "CHECKPOINT_CONFLICT", false]);
  assert.equal(h.store.value, other);
  h.source.intercept = null;
  h.store.saveFaults.push("before");
  await refusedUnchanged(h, "CHECKPOINT_CONFLICT");
  h.store.saveFaults.push("after-unreadable");
  const unclear = await h.engine.reobserve("B");
  assert.deepEqual([unclear.status, unclear.code, unclear.saved], ["STOPPED", "CHECKPOINT_SAVE_UNCONFIRMED", null]);
  h.store.saveFaults.push("after");
  assert.equal((await h.engine.reobserve("B")).status, "REOBSERVED");
  // Two calls at once are serialized; neither runs the task.
  const both = await Promise.all([h.engine.reobserve("B"), h.engine.reobserve("B")]);
  assert.deepEqual(both.map(item => item.status), ["REOBSERVED", "REOBSERVED"]);
  assert.equal(both[1].checkpointRevision, both[0].checkpointRevision + 1);
  assert.equal(h.calls.length, 2);
});

await test("RPL-240 상한·승인: 장부 정지는 관측 저장도 막고, 저장된 관측이 Owner 승인 gate를 대신하지 않는다", async () => {
  const stopped = await settledB({ status: "FAILED", ledgerKey: "writer:x" }, { failureGate: async () => ({ status: "STOP" }) });
  await refusedUnchanged(stopped, "FAILURE_LEDGER_STOP");
  const h = await settledB();
  h.approvals.B = null;
  assert.equal((await h.engine.reobserve("B")).status, "REOBSERVED");
  assert.equal((await h.engine.dispatch("B", h.store.value)).code, "OWNER_APPROVAL_REQUIRED");
  assert.equal(h.calls.length, 2, "no runner call without the Owner approval");
});

process.stdout.write(`\n${count} passed, ${failed} failed\n`);
fs.rmSync(root, { recursive: true, force: true });
process.exitCode = failed === 0 ? 0 : 1;
