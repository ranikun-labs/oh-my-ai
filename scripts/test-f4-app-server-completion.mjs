#!/usr/bin/env node
// F4 App Server completion adapter tests: turn/completed notification -> createF4AutoContinue().onCompletion().
// Uses the same doubles as scripts/test-f4-auto-continue.mjs (real continuation ledger in a temp dir, in-memory
// Checkpoint store with revision CAS, fake source/runner, Owner approval and worktree HEAD readers).
// No Codex binary, git repository or network is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createContinuationLedger, createF4AutoContinue } from "./lib/f4-auto-continue.mjs";
import { createF4ScopePreservingCheckpoint } from "./lib/f4-scope-preservation-checkpoint.mjs";
import { createAppServerCompletionAdapter } from "./lib/f4-app-server-completion.mjs";
import { ownerApprovalDigest } from "./lib/cross-runtime-codex-runner.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "f4-app-server-completion-tests-"));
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
// RPL-168: the engine needs a declared dependsOn on every task; the Checkpoint projection takes the scope without it.
const engineScope = { ...approvedScope, items: approvedScope.items.map(item => ({ ...item, dependsOn: [] })) };
const succeed = () => ({ status: "SUCCEEDED" });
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

// Same shape as test-f4-auto-continue.mjs build(), plus a Thread -> Attempt map that stands in for the record
// written at dispatch time (threads are recorded by the test, not guessed by the adapter).
function build({ statuses, plan = {} }) {
  const ledger = createContinuationLedger(fs.mkdtempSync(path.join(root, "state-")));
  const head = { value: HEAD0 };
  const approvals = Object.fromEntries(Object.keys(statuses).map(id => [id, approvalFor(id, HEAD0)]));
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
  const threads = new Map();
  let attempts = 0;
  const runner = async request => {
    calls.push(request);
    const outcome = (plan[request.taskId] ?? succeed)(request);
    if (outcome.status === "SUCCEEDED") source.statuses[request.taskId] = "DONE";
    return outcome;
  };
  const engine = createF4AutoContinue({
    ledger, checkpointStore: store, approvedScope: engineScope, observeSource: source.observe,
    buildRequest: ({ taskId, attemptId, sourceRevision, checkpoint }) => {
      const ownerApproval = approvals[taskId];
      return { taskId, attemptId, sourceRevision, checkpointRevision: checkpoint.checkpointRevision,
        writerLease: { taskId, attemptId, worktreePath: WT, ownerApproval,
          ownerApprovalRef: ownerApprovalDigest(ownerApproval) }, promptText: "stub" };
    },
    readOwnerApproval: async ({ taskId }) => approvals[taskId] ?? null,
    readWorktreeHead: async () => head.value,
    runner,
    newAttemptId: () => `attempt-${++attempts}`,
    writer: "codex-writer",
  });
  const adapter = createAppServerCompletionAdapter({
    autoContinue: engine,
    lookupAttempt: async ({ threadId }) => threads.get(threadId) ?? null,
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
  return { engine, adapter, ledger, store, source, calls, approvals, head, threads };
}

// Dispatch A directly (as the app-server path does) and record the Thread -> Attempt mapping that the
// dispatch step would write, including the turn started for this attempt. The CLI completion returned by
// dispatch() is deliberately not forwarded.
async function startA(h, threadId = "thr-A", turnId = "turn-A-1") {
  const a = await h.engine.dispatch("A", h.store.value);
  assert.equal(a.status, "DISPATCHED");
  h.threads.set(threadId, { taskId: "A", attemptId: a.attemptId, sourceRevision: a.sourceRevision, turnId });
  return a;
}

// turn/completed in the shape captured from codex-cli 0.172.0 (see CAPTURED below): no "jsonrpc" key,
// params = { threadId, turn: { id, rootTurnId, items, itemsView, status, error, ... } }, emittedAtMs.
// Pass status: null to omit the field (a default parameter would turn undefined into "completed").
const turnCompleted = ({ threadId = "thr-A", turnId = "turn-A-1", status = "completed" } = {}) => ({
  method: "turn/completed",
  params: { threadId, turn: { id: turnId, rootTurnId: turnId, items: [], itemsView: "summary",
    ...(status === null ? {} : { status }), error: null, startedAt: 1796169530, completedAt: 1796169532,
    durationMs: 2224 } },
  emittedAtMs: 1796169532781,
});


// Verbatim turn/completed notifications captured from `codex app-server` (codex-cli 0.172.0, 2026-12-01,
// cloud container, ChatGPT login). Only the agent message id was replaced; nothing else was edited.
const CAPTURED = Object.freeze({
  "completed": {
    "method": "turn/completed",
    "params": {
      "threadId": "01a2340b-fc5c-78b1-8c7c-597b1c4d9819",
      "turn": {
        "id": "01a2340b-fcba-7250-9c61-203b003aeefb",
        "rootTurnId": "01a2340b-fcba-7250-9c61-203b003aeefb",
        "items": [
          {
            "type": "agentMessage",
            "moderation": null,
            "id": "msg_captured",
            "text": "PONG",
            "phase": "final_answer",
            "memoryCitation": null,
            "delivery": null,
            "questions": null,
            "startedAtMs": 1796169532730,
            "completedAtMs": 1796169532774
          }
        ],
        "itemsView": "summary",
        "status": "completed",
        "error": null,
        "startedAt": 1796169530,
        "completedAt": 1796169532,
        "durationMs": 2224
      }
    },
    "emittedAtMs": 1796169532781
  },
  "failed": {
    "method": "turn/completed",
    "params": {
      "threadId": "01a2340b-e0e9-7a21-bdbc-8b305882a3d3",
      "turn": {
        "id": "01a2340b-e154-78d1-9996-426de07987e7",
        "rootTurnId": "01a2340b-e154-78d1-9996-426de07987e7",
        "items": [],
        "itemsView": "notLoaded",
        "status": "failed",
        "error": {
          "message": "The 'gpt-5.4-mini' model is not supported when using Codex with a ChatGPT account.",
          "codexErrorInfo": "modelNotFound",
          "additionalDetails": null,
          "misalignment": null
        },
        "startedAt": 1796169523,
        "completedAt": 1796169526,
        "durationMs": 2489
      }
    },
    "emittedAtMs": 1796169526037
  }
});

await test("1 A 완료: turn/completed가 A의 completion이 되어 B가 정확히 한 번 dispatch된다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(h);
  const res = await h.adapter.handleNotification(turnCompleted());
  assert.equal(res.status, "FORWARDED");
  assert.equal(res.eventId, "thr-A:turn-A-1");
  assert.equal(res.taskId, "A");
  assert.equal(res.result.steps[0].status, "CONTINUED");
  assert.equal(h.calls.length, 2, "runner calls: A (seed) + B");
  assert.equal(h.calls[1].taskId, "B");
  assert.equal(h.ledger.readAttempt("B").state, "COMPLETED");
  assert.ok(h.ledger.readEvent("app-server:thr-A:turn-A-1"), "event recorded under app-server:<threadId>:<turnId>");
  assert.equal(res.result.steps.at(-1).status, "STOPPED");
  assert.equal(res.result.steps.at(-1).code, "NO_VERIFIED_READY");
});

await test("2 중복 전달: 같은 turn/completed 두 번째는 DUPLICATE_EVENT이고 runner를 다시 부르지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(h);
  const first = await h.adapter.handleNotification(turnCompleted());
  assert.equal(first.result.steps[0].status, "CONTINUED");
  assert.equal(h.calls.length, 2);
  const second = await h.adapter.handleNotification(turnCompleted());
  assert.equal(second.status, "FORWARDED");
  assert.equal(second.result.steps[0].status, "IGNORED");
  assert.equal(second.result.steps[0].code, "DUPLICATE_EVENT");
  assert.equal(h.calls.length, 2, "duplicate notification adds no runner call");
  assert.equal(h.ledger.readAttempt("B").state, "COMPLETED", "B is not re-dispatched");
});

await test("3 다른 메서드: turn/completed가 아닌 알림과 응답은 IGNORED NOT_TURN_COMPLETED", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(h);
  const usage = await h.adapter.handleNotification({ jsonrpc: "2.0", method: "thread/tokenUsage/updated",
    params: { threadId: "thr-A", turnId: "turn-A-1", tokenUsage: {} } });
  assert.deepEqual([usage.status, usage.code], ["IGNORED", "NOT_TURN_COMPLETED"]);
  const response = await h.adapter.handleNotification({ jsonrpc: "2.0", id: 2, result: {} });
  assert.deepEqual([response.status, response.code], ["IGNORED", "NOT_TURN_COMPLETED"]);
  assert.equal(h.calls.length, 1, "ignored messages make no runner call");
  assert.equal(h.ledger.readEvent("app-server:thr-A:turn-A-1"), null, "ignored messages claim no event");
});

await test("4 알 수 없는 thread: lookup이 null이면 UNKNOWN_THREAD로 거부하고 추측하지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(h);
  const res = await h.adapter.handleNotification(turnCompleted({ threadId: "thr-unknown" }));
  assert.deepEqual([res.status, res.code], ["REJECTED", "UNKNOWN_THREAD"]);
  assert.equal(h.calls.length, 1, "no runner call for an unknown thread");
  assert.equal(h.ledger.readAttempt("A").state, "DISPATCHED", "A stays open");

  // A lookup that throws or returns a malformed record is treated the same way (fail closed).
  const broken = createAppServerCompletionAdapter({ autoContinue: h.engine,
    lookupAttempt: async () => { throw new Error("store down"); } });
  const thrown = await broken.handleNotification(turnCompleted());
  assert.deepEqual([thrown.status, thrown.code], ["REJECTED", "UNKNOWN_THREAD"]);
  const malformed = createAppServerCompletionAdapter({ autoContinue: h.engine,
    lookupAttempt: async () => ({ taskId: "A" }) });
  const bad = await malformed.handleNotification(turnCompleted());
  assert.deepEqual([bad.status, bad.code], ["REJECTED", "UNKNOWN_THREAD"]);
  assert.equal(h.calls.length, 1);
});

await test("5 실패한 turn: status failed면 FAILED로 기록되고 B는 dispatch되지 않는다", async () => {
  for (const status of ["failed", "interrupted"]) {
    const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
    await startA(h);
    const res = await h.adapter.handleNotification(turnCompleted({ status }));
    assert.equal(res.result.steps[0].status, "STOPPED", status);
    assert.equal(res.result.steps[0].code, "PREDECESSOR_NOT_SUCCEEDED", status);
    assert.equal(h.calls.length, 1, `${status}: no B dispatch`);
    assert.equal(h.ledger.readAttempt("A").state, "FAILED", status);
  }
});

await test("6 status 없음·비종료: turn.status가 없거나 inProgress면 onCompletion을 부르지 않고 STATUS_UNKNOWN으로 거부한다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(h);
  const missing = await h.adapter.handleNotification(turnCompleted({ status: null }));
  assert.deepEqual([missing.status, missing.code], ["REJECTED", "STATUS_UNKNOWN"]);
  assert.equal(h.calls.length, 1, "no B dispatch without a known status");
  assert.equal(h.ledger.readEvent("app-server:thr-A:turn-A-1"), null, "no event claimed");
  assert.equal(h.ledger.readAttempt("A").state, "DISPATCHED", "A is not settled by an unknown status");
  // "inProgress" is a TurnStatus value but not terminal; an unknown value is treated the same way.
  for (const status of ["inProgress", "cancelled"]) {
    const res = await h.adapter.handleNotification(turnCompleted({ status }));
    assert.deepEqual([res.status, res.code], ["REJECTED", "STATUS_UNKNOWN"], status);
  }
  assert.equal(h.calls.length, 1, "non-terminal status makes no runner call");
  assert.equal(h.ledger.readAttempt("A").state, "DISPATCHED");
});

await test("7 이전 attempt: 기록된 attemptId와 다른 turn/completed는 STALE_CALLBACK이다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const a = await startA(h);
  h.threads.set("thr-old", { taskId: "A", attemptId: "attempt-0", sourceRevision: a.sourceRevision, turnId: "turn-old-1" });
  const old = await h.adapter.handleNotification(turnCompleted({ threadId: "thr-old", turnId: "turn-old-1" }));
  assert.equal(old.status, "FORWARDED");
  assert.equal(old.result.steps[0].status, "REJECTED");
  assert.equal(old.result.steps[0].code, "STALE_CALLBACK");
  assert.equal(h.calls.length, 1, "no runner call from an old attempt");
  assert.equal(h.ledger.readAttempt("A").state, "DISPATCHED", "the current A attempt is still open");

  // After A completed, a late turn/completed on the same thread for another turn is refused at the adapter.
  await h.adapter.handleNotification(turnCompleted());
  const late = await h.adapter.handleNotification(turnCompleted({ turnId: "turn-A-late" }));
  assert.deepEqual([late.status, late.code], ["REJECTED", "TURN_MISMATCH"]);
  assert.equal(h.calls.length, 2, "late callback adds no runner call");
});

await test("8 잘못된 입력: null, 빈 threadId, 비정상 객체도 throw 없이 EVENT_INVALID다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(h);
  for (const bad of [null, "turn/completed", 42, { method: "turn/completed" },
    { method: "turn/completed", params: { threadId: "", turn: { id: "t", status: "completed" } } },
    { method: "turn/completed", params: { threadId: "thr-A", turn: { status: "completed" } } }]) {
    const res = await h.adapter.handleNotification(bad);
    assert.deepEqual([res.status, res.code], ["REJECTED", "EVENT_INVALID"], JSON.stringify(bad));
  }
  assert.equal(h.calls.length, 1, "malformed input makes no runner call");
});

await test("9 실제 캡처: completed 원문은 B를 dispatch하고 failed 원문은 A를 FAILED로 남긴다", async () => {
  const ok = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(ok, CAPTURED.completed.params.threadId, CAPTURED.completed.params.turn.id);
  const done = await ok.adapter.handleNotification(structuredClone(CAPTURED.completed));
  assert.equal(done.status, "FORWARDED");
  assert.equal(done.eventId, `${CAPTURED.completed.params.threadId}:${CAPTURED.completed.params.turn.id}`);
  assert.equal(done.result.steps[0].status, "CONTINUED");
  assert.equal(ok.calls.length, 2, "captured completed turn dispatches B once");
  assert.equal(ok.calls[1].taskId, "B");

  const bad = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(bad, CAPTURED.failed.params.threadId, CAPTURED.failed.params.turn.id);
  const failedRes = await bad.adapter.handleNotification(structuredClone(CAPTURED.failed));
  assert.equal(failedRes.result.steps[0].code, "PREDECESSOR_NOT_SUCCEEDED");
  assert.equal(bad.calls.length, 1, "captured failed turn dispatches nothing");
  assert.equal(bad.ledger.readAttempt("A").state, "FAILED");
});

await test("10 turn 불일치: 같은 thread라도 attempt에 기록된 turnId와 다른 turn/completed는 TURN_MISMATCH로 거부하고 runner를 부르지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  await startA(h);
  const other = await h.adapter.handleNotification(turnCompleted({ turnId: "turn-A-2" }));
  assert.deepEqual([other.status, other.code], ["REJECTED", "TURN_MISMATCH"]);
  assert.equal(other.turnId, "turn-A-2");
  assert.equal(h.calls.length, 1, "different turn id on the same thread: runner not called");
  assert.equal(h.ledger.readEvent("app-server:thr-A:turn-A-2"), null, "no event claimed for the other turn");
  assert.equal(h.ledger.readAttempt("A").state, "DISPATCHED", "A stays open");

  // The recorded turn still completes A normally.
  const right = await h.adapter.handleNotification(turnCompleted());
  assert.equal(right.result.steps[0].status, "CONTINUED");
  assert.equal(h.calls.length, 2);
});

await test("11 turnId 없음: lookup 결과에 turnId가 없으면 UNKNOWN_TURN으로 거부하고 runner를 부르지 않는다", async () => {
  const h = build({ statuses: { A: "READY", B: "READY", C: "WAITING" } });
  const a = await h.engine.dispatch("A", h.store.value);
  assert.equal(a.status, "DISPATCHED");
  // Thread recorded at dispatch without a turn id (for example, the turn id was not captured).
  h.threads.set("thr-A", { taskId: "A", attemptId: a.attemptId, sourceRevision: a.sourceRevision });
  const res = await h.adapter.handleNotification(turnCompleted());
  assert.deepEqual([res.status, res.code], ["REJECTED", "UNKNOWN_TURN"]);
  assert.equal(h.calls.length, 1, "no runner call without a recorded turn id");
  assert.equal(h.ledger.readEvent("app-server:thr-A:turn-A-1"), null, "no event claimed");
  assert.equal(h.ledger.readAttempt("A").state, "DISPATCHED", "A stays open");

  // An empty turn id in the record is treated the same way.
  h.threads.set("thr-A", { taskId: "A", attemptId: a.attemptId, sourceRevision: a.sourceRevision, turnId: "" });
  const empty = await h.adapter.handleNotification(turnCompleted());
  assert.deepEqual([empty.status, empty.code], ["REJECTED", "UNKNOWN_TURN"]);
  assert.equal(h.calls.length, 1);
});

// RPL-543: the FAILED event carries the cause code; the engine keys its repeat ledger on it.
// A stub engine records what the adapter forwards, so only the adapter's event shape is checked here.
function codeEventsOf(messages, turnId = "turn-A-1") {
  const seen = [];
  const adapter = createAppServerCompletionAdapter({
    autoContinue: { onCompletion: async event => { seen.push(event); return { steps: [] }; } },
    lookupAttempt: async () => ({ taskId: "A", attemptId: "attempt-1", sourceRevision: null, turnId }),
  });
  return { adapter, seen, run: async () => { for (const m of messages) await adapter.handleNotification(m); return seen; } };
}
const failedWith = (error, status = "failed") => {
  const message = turnCompleted({ status });
  message.params.turn.error = error;
  return message;
};

await test("12 cause code: FAILED의 codexErrorInfo 문자열·단일 key 객체는 code로 전달되고, 여러 key·없음은 code가 없다", async () => {
  const cases = [
    [failedWith({ message: "m", codexErrorInfo: "modelNotFound" }), "modelNotFound"],
    [failedWith({ message: "m", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }), "httpConnectionFailed"],
    [failedWith({ message: "m", codexErrorInfo: { a: 1, b: 2 } }), undefined],
    [failedWith({ message: "m", codexErrorInfo: 42 }), undefined],
    [failedWith({ message: "m", codexErrorInfo: "   " }), undefined],
    [failedWith({ message: "m" }), undefined],
    [failedWith(null), undefined],
  ];
  for (const [message, expected] of cases) {
    const { run, seen } = codeEventsOf([message]);
    await run();
    assert.equal(seen.length, 1, JSON.stringify(message.params.turn.error));
    assert.equal(seen[0].status, "FAILED");
    assert.equal(seen[0].code, expected, JSON.stringify(message.params.turn.error));
    if (expected === undefined) assert.equal(Object.hasOwn(seen[0], "code"), false, "no code key at all");
  }
});

await test("13 cause code: interrupted는 codexErrorInfo가 없을 때만 code \"interrupted\"이고, completed는 code가 없다", async () => {
  const interrupted = codeEventsOf([turnCompleted({ status: "interrupted" })]);
  await interrupted.run();
  assert.equal(interrupted.seen[0].status, "FAILED");
  assert.equal(interrupted.seen[0].code, "interrupted");

  const interruptedWithInfo = codeEventsOf([failedWith({ codexErrorInfo: "usageLimitExceeded" }, "interrupted")]);
  await interruptedWithInfo.run();
  assert.equal(interruptedWithInfo.seen[0].code, "usageLimitExceeded", "the specific cause wins over interrupted");

  const completed = codeEventsOf([failedWith({ codexErrorInfo: "modelNotFound" }, "completed")]);
  await completed.run();
  assert.equal(completed.seen[0].status, "SUCCEEDED");
  assert.equal(Object.hasOwn(completed.seen[0], "code"), false, "SUCCEEDED never carries a code");
});

await test("14 cause code: 캡처된 failed 원문은 modelNotFound를 code로 전달한다", async () => {
  const { run, seen } = codeEventsOf([structuredClone(CAPTURED.failed)], CAPTURED.failed.params.turn.id);
  await run();
  assert.equal(seen[0].code, "modelNotFound");
  assert.equal(seen[0].status, "FAILED");
});

// RPL-543: the schema's last anyOf accepts any string or object, so an unregistered codexErrorInfo can really
// arrive. Each run may word it differently; only the allowlisted values keep their own code.
await test("15 cause code allowlist: 미등록 문자열·미등록 단일 key는 unclassified로 모이고, 등록 값은 그대로 둔다", async () => {
  const cases = [
    [failedWith({ message: "m", codexErrorInfo: "weird-123" }), "unclassified"],
    [failedWith({ message: "m", codexErrorInfo: "weird-456" }), "unclassified"],
    [failedWith({ message: "m", codexErrorInfo: " modelNotFound" }), "unclassified"],
    [failedWith({ message: "m", codexErrorInfo: { weirdKey: { x: 1 } } }), "unclassified"],
    [failedWith({ message: "m", codexErrorInfo: "modelNotFound" }), "modelNotFound"],
    [failedWith({ message: "m", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }), "httpConnectionFailed"],
    [failedWith({ message: "m", codexErrorInfo: { a: 1, b: 2 } }), undefined],
  ];
  for (const [message, expected] of cases) {
    const { run, seen } = codeEventsOf([message]);
    await run();
    assert.equal(seen[0].code, expected, JSON.stringify(message.params.turn.error));
    if (expected === undefined) assert.equal(Object.hasOwn(seen[0], "code"), false, "no code key at all");
  }
});

process.stdout.write(`\n${count} passed, ${failed} failed\n`);
fs.rmSync(root, { recursive: true, force: true });
process.exitCode = failed === 0 ? 0 : 1;
