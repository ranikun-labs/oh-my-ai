// RPL-168: after an approved task A completes, update the F4 Checkpoint and run the next approved READY task
// with the existing Runner. This is one continuation step, not a Coordinator: it owns no queue or schedule.
// It reuses the RPL-120 Checkpoint projection (createF4ScopePreservingCheckpoint + its revision-CAS store) and
// the #239 Writer lease (runCodexRequest). Completion evidence = an App Server `turn/completed` or a CLI Runner
// result. Every event is processed at most once; a callback from an earlier Attempt or another source revision
// is refused; a lost or unclear result is never retried automatically.
import { createHash } from "node:crypto";
import fsDefault from "node:fs";
import path from "node:path";
import { createF4ScopePreservingCheckpoint } from "./f4-scope-preservation-checkpoint.mjs";

const SOURCES = new Set(["app-server", "cli-runner"]);
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ACTIVE = new Set(["DISPATCHED", "UNKNOWN"]);
const RETRYABLE = new Set(["FAILED", "BLOCKED"]);

const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const sha = value => createHash("sha256").update(value).digest("hex");

// Idempotency records under <stateRoot>/f4-continue. Event records are O_EXCL (first writer wins);
// attempt records change only through compare-and-replace (temp file + rename).
export function createContinuationLedger(stateRoot, { fs = fsDefault } = {}) {
  const dir = path.join(stateRoot, "f4-continue");
  const eventFile = key => path.join(dir, `event-${sha(key)}.json`);
  const attemptFile = taskId => path.join(dir, `attempt-${taskId}.json`);
  const read = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
  const create = (file, record) => {
    fs.mkdirSync(dir, { recursive: true });
    try { fs.writeFileSync(file, JSON.stringify(record), { flag: "wx" }); return true; }
    catch (error) { if (error?.code === "EEXIST") return false; throw error; }
  };
  const replace = (file, expected, next) => {
    const raw = (() => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } })();
    if (raw === null || JSON.stringify(JSON.parse(raw)) !== JSON.stringify(expected)) return false;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, file);
    return true;
  };
  return Object.freeze({
    claimEvent: (key, record) => create(eventFile(key), record),
    readEvent: key => read(eventFile(key)),
    updateEvent: (key, expected, next) => replace(eventFile(key), expected, next),
    readAttempt: taskId => read(attemptFile(taskId)),
    createAttempt: (taskId, record) => create(attemptFile(taskId), record),
    updateAttempt: (taskId, expected, next) => replace(attemptFile(taskId), expected, next),
  });
}

/**
 * deps:
 *   ledger            createContinuationLedger(...)
 *   checkpointStore   { readCheckpoint({objectiveId}), compareAndSetCheckpoint({objectiveId, expectedRevision, checkpoint}) }
 *   approvedScope     the Owner-approved scope (RPL-120 shape)
 *   observeSource     async ({taskId}) => refresh   trusted Jira/GitHub reader; the only way a row becomes DONE/READY
 *   buildRequest      ({taskId, attemptId, sourceRevision, checkpoint}) => runner request with writerLease
 *   runner            runCodexRequest (or a test double)
 *   newAttemptId      () => unique id
 *   writer            writer identity recorded in recentExecution
 */
export function createF4AutoContinue(deps) {
  const { ledger, checkpointStore, approvedScope, observeSource, buildRequest, runner, newAttemptId } = deps;
  const objectiveId = approvedScope.objectiveId;
  const writer = deps.writer || "codex-writer";
  const maxSteps = approvedScope.items.length;

  async function dispatch(taskId, checkpoint) {
    const row = checkpoint.inventory.find(item => item.id === taskId && item.scopeMember);
    if (!row || row.status !== "READY") return { status: "STOPPED", code: "NOT_APPROVED_READY", taskId };
    const attemptId = newAttemptId();
    const record = { taskId, attemptId, sourceRevision: row.sourceRevision, state: "DISPATCHED" };
    if (!ledger.createAttempt(taskId, record)) {
      const prior = ledger.readAttempt(taskId);
      if (!prior || !RETRYABLE.has(prior.state) || !ledger.updateAttempt(taskId, prior, record)) {
        return { status: "STOPPED", code: "ALREADY_DISPATCHED", taskId, attemptId: prior?.attemptId ?? null };
      }
    }
    let result;
    try {
      result = await runner(buildRequest({ taskId, attemptId, sourceRevision: row.sourceRevision, checkpoint }));
    } catch { result = null; }
    const settle = state => ledger.updateAttempt(taskId, record, { ...record, state });
    if (!result || result.status === "INDETERMINATE") {
      // Response lost or unclear: keep the attempt, require recovery, never retry here.
      settle("UNKNOWN");
      return { status: "STOPPED", code: "RESULT_UNKNOWN", taskId, attemptId };
    }
    if (result.status === "BLOCKED") {
      settle("BLOCKED");
      const writerConflict = /^WRITER_(LEASE_HELD|WORKTREE_HELD|TASK_BOUND_ELSEWHERE)$/.test(result.code);
      return { status: "STOPPED", code: writerConflict ? "WRITER_CONFLICT" : "RUNNER_BLOCKED",
        runnerCode: result.code, taskId, attemptId };
    }
    // The CLI Runner returns synchronously: its result is the completion event for this attempt.
    return { status: "DISPATCHED", taskId, attemptId, sourceRevision: row.sourceRevision,
      completion: { source: "cli-runner", eventId: `cli:${attemptId}`, taskId, attemptId,
        sourceRevision: row.sourceRevision, status: result.status, prHead: result.writer?.postHead ?? null } };
  }

  async function advance(event) {
    const refresh = await observeSource({ taskId: event.taskId });
    const stored = await checkpointStore.readCheckpoint({ objectiveId });
    if (!stored?.ok) return { status: "STOPPED", code: "CHECKPOINT_UNAVAILABLE" };
    const current = stored.value;
    const projected = createF4ScopePreservingCheckpoint({ approvedScope, currentCheckpoint: current,
      expectedCheckpointRevision: current?.checkpointRevision ?? null, refresh,
      recentExecution: { primaryJira: event.taskId, writer,
        prHead: /^[0-9a-f]{40}$/i.test(event.prHead ?? "") ? event.prHead : null },
      nextReadyId: null, stopReason: null });
    if (!projected.ok) return { status: "STOPPED", code: projected.reason ?? "CHECKPOINT_REJECTED" };
    const done = projected.checkpoint.inventory.find(item => item.id === event.taskId)?.status === "DONE";
    if (!done) return { status: "STOPPED", code: "COMPLETION_NOT_CONFIRMED_BY_SOURCE", taskId: event.taskId };
    const saved = await checkpointStore.compareAndSetCheckpoint({ objectiveId,
      expectedRevision: current?.checkpointRevision ?? null, checkpoint: projected.checkpoint });
    if (!saved?.ok) return { status: "STOPPED", code: "CHECKPOINT_CONFLICT" };
    const checkpoint = projected.checkpoint;
    if (checkpoint.nextReadyId === null) {
      return { status: checkpoint.goalDoneEligible ? "GOAL_DONE" : "STOPPED",
        code: checkpoint.stopReason, checkpointRevision: checkpoint.checkpointRevision };
    }
    return { status: "NEXT", checkpoint };
  }

  // Process one completion event, then keep going while each next READY task completes synchronously.
  async function onCompletion(event) {
    const steps = [];
    let next = event;
    for (let i = 0; next && i <= maxSteps; i++) {
      const step = await processOne(next);
      steps.push(step);
      next = step.dispatched?.status === "DISPATCHED" && step.dispatched.completion.status === "SUCCEEDED"
        ? step.dispatched.completion : null;
    }
    return { steps, last: steps.at(-1) };
  }

  async function processOne(event) {
    if (!validEvent(event)) return { status: "REJECTED", code: "EVENT_INVALID" };
    const key = `${event.source}:${event.eventId}`;
    const received = { key, taskId: event.taskId, attemptId: event.attemptId, state: "RECEIVED" };
    if (!ledger.claimEvent(key, received)) return { status: "IGNORED", code: "DUPLICATE_EVENT", eventId: event.eventId };

    const attempt = ledger.readAttempt(event.taskId);
    if (!attempt || attempt.attemptId !== event.attemptId || attempt.sourceRevision !== event.sourceRevision ||
        !ACTIVE.has(attempt.state)) {
      ledger.updateEvent(key, received, { ...received, state: "REJECTED_STALE" });
      return { status: "REJECTED", code: "STALE_CALLBACK", taskId: event.taskId };
    }
    const finalState = event.status === "SUCCEEDED" ? "COMPLETED" : "FAILED";
    if (!ledger.updateAttempt(event.taskId, attempt, { ...attempt, state: finalState })) {
      return { status: "REJECTED", code: "STALE_CALLBACK", taskId: event.taskId };
    }
    if (finalState !== "COMPLETED") {
      ledger.updateEvent(key, received, { ...received, state: "STOPPED" });
      return { status: "STOPPED", code: "PREDECESSOR_NOT_SUCCEEDED", taskId: event.taskId };
    }
    return continueFrom(key, received, event);
  }

  async function continueFrom(key, received, event) {
    const advanced = await advance(event);
    if (advanced.status !== "NEXT") {
      if (advanced.status === "GOAL_DONE") ledger.updateEvent(key, received, { ...received, state: "CONTINUED" });
      return { status: advanced.status, code: advanced.code ?? null, taskId: event.taskId };
    }
    const dispatched = await dispatch(advanced.checkpoint.nextReadyId, advanced.checkpoint);
    ledger.updateEvent(key, received, { ...received, state: "CONTINUED", next: dispatched.taskId ?? null });
    return { status: "CONTINUED", taskId: event.taskId, checkpointRevision: advanced.checkpoint.checkpointRevision,
      dispatched };
  }

  // Resume after a crash or restart. Never re-runs a dispatched attempt; only finishes an interrupted step.
  async function resume(event) {
    const key = `${event.source}:${event.eventId}`;
    const recorded = ledger.readEvent(key);
    const attempt = ledger.readAttempt(event.taskId);
    if (attempt && attempt.attemptId === event.attemptId && attempt.state === "UNKNOWN") {
      return { status: "STOPPED", code: "RECOVERY_REQUIRED", taskId: event.taskId };
    }
    if (recorded === null) return onCompletion(event);
    if (recorded.state === "RECEIVED" && attempt?.attemptId === event.attemptId && attempt.state === "COMPLETED") {
      return continueFrom(key, recorded, event);
    }
    return { status: "IGNORED", code: "ALREADY_PROCESSED", state: recorded.state };
  }

  return Object.freeze({ dispatch, onCompletion, resume });
}

function validEvent(event) {
  return event !== null && typeof event === "object" && SOURCES.has(event.source) && nonEmpty(event.eventId) &&
    typeof event.taskId === "string" && TASK_ID.test(event.taskId) && nonEmpty(event.attemptId) &&
    (event.sourceRevision === null || nonEmpty(event.sourceRevision)) && nonEmpty(event.status);
}
