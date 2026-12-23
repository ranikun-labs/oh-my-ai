// RPL-168: after an approved task A completes, update the F4 Checkpoint and run the next approved READY task
// with the existing Runner. This is one continuation step, not a Coordinator: it owns no queue or schedule.
// It reuses the RPL-120 Checkpoint projection (createF4ScopePreservingCheckpoint + its revision-CAS store) and
// the #239 Writer lease (runCodexRequest). Completion evidence = an App Server `turn/completed` or a CLI Runner
// result. Every event is processed at most once; a callback from an earlier Attempt or another source revision
// is refused; a lost or unclear result is never retried automatically.
import { createHash, randomUUID } from "node:crypto";
import fsDefault from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createF4ScopePreservingCheckpoint } from "./f4-scope-preservation-checkpoint.mjs";
import { ownerApprovalDigest } from "./cross-runtime-codex-runner.mjs";

const SOURCES = new Set(["app-server", "cli-runner"]);
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const RETRYABLE = new Set(["FAILED", "BLOCKED"]);
const EVENT_FIELDS = ["source", "eventId", "taskId", "attemptId", "sourceRevision", "status", "prHead"];
const SAVE_STATES = new Set(["SAVING", "SAVED"]);
// An Attempt of another approved task in one of these states has not settled, so an explicit dispatch must wait.
const OPEN_ATTEMPT_STATES = new Set(["STARTING", "DISPATCHED", "UNKNOWN"]);
// Refusals from the Owner approval gate. An Attempt blocked with one of these is re-dispatched only when the
// Owner records a different approval revision, never because the source observation changed.
const OWNER_APPROVAL_CODES = new Set(["OWNER_APPROVAL_REQUIRED", "OWNER_APPROVAL_STALE", "OWNER_APPROVAL_MISMATCH",
  "OWNER_APPROVAL_INVALID"]);
// Refusals from the dependsOn check. A task refused before its Attempt exists is only skipped, not blocked.
const DEPENDENCY_CODES = new Set(["DEPENDENCY_UNKNOWN", "DEPENDS_ON_UNFINISHED"]);
// RPL-168: a block stops only its own task. The chain may move on to a task that is explicitly independent of it, but
// never re-runs the blocked task (RESULT_UNKNOWN included). Other stops (ledger, recovery, order) still stop the chain.
const BLOCK_CODES = new Set(["WRITER_CONFLICT", "RUNNER_BLOCKED", "RESULT_UNKNOWN", "RUNNER_FAILED", ...OWNER_APPROVAL_CODES,
  ...DEPENDENCY_CODES]);
const BLOCKING_STATES = new Set(["BLOCKED", "UNKNOWN", "FAILED", "STARTING"]);
const approvalFields = approval => ({ taskId: approval.taskId, worktreePath: approval.worktreePath,
  revision: approval.revision, scope: approval.scope });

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
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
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
 *   readOwnerApproval ({taskId}) => Owner-recorded approval {taskId, worktreePath, revision, scope} | null
 *                     the source of truth for B-and-later runs; buildRequest never creates it
 *   readWorktreeHead  ({worktreePath}) => HEAD SHA string
 *   runner            runCodexRequest (or a test double)
 *   newAttemptId      () => unique id
 *   writer            writer identity recorded in recentExecution
 */
export function createF4AutoContinue(deps) {
  const { ledger, checkpointStore, approvedScope, observeSource, buildRequest, runner, newAttemptId } = deps;
  const { readOwnerApproval, readWorktreeHead, failureGate } = deps;
  for (const [name, fn] of [["readOwnerApproval", readOwnerApproval], ["readWorktreeHead", readWorktreeHead]]) {
    if (typeof fn !== "function") throw new TypeError(`createF4AutoContinue: ${name} is required`);
  }
  if (failureGate !== undefined && typeof failureGate !== "function") {
    throw new TypeError("createF4AutoContinue: failureGate must be a function when provided");
  }

  // RPL-534: a FAILED Attempt may be dispatched again only if the repeated-failure ledger still allows it.
  // The ledger is read for the Attempt's own invariant key. Only ALLOW passes; STOP/CHECKPOINT stop it, and any
  // reader error or unknown answer (including ledger_corrupt) fails closed. Non-FAILED Attempts are not gated here.
  async function failureStop(taskId, prior) {
    if (!failureGate || prior?.state !== "FAILED") return null;
    let decision;
    try { decision = await failureGate({ taskId, invariantKey: prior.invariantKey ?? null }); }
    catch { return { status: "STOPPED", code: "FAILURE_LEDGER_UNAVAILABLE", taskId }; }
    if (decision?.status === "ALLOW") return null;
    if (decision?.status === "STOP" || decision?.status === "CHECKPOINT") {
      return { status: "STOPPED", code: "FAILURE_LEDGER_STOP", taskId, ledgerCode: decision.code ?? null };
    }
    return { status: "STOPPED", code: "FAILURE_LEDGER_UNAVAILABLE", taskId };
  }
  const objectiveId = approvedScope.objectiveId;
  const writer = deps.writer || "codex-writer";
  const maxSteps = approvedScope.items.length;
  // RPL-168: dependsOn is read only here, once, into a copy. A missing or malformed value is null, which means
  // "dependency unknown": such a task is never started. The Checkpoint projection receives the scope without it.
  const dependsById = new Map(approvedScope.items.map(item => {
    const deps = Array.isArray(item.dependsOn) ? [...item.dependsOn] : null;
    return [item.id, deps?.every(dep => nonEmpty(dep)) ? deps : null];
  }));
  const projectionScope = { ...approvedScope, items: approvedScope.items.map(({ dependsOn, ...item }) => item) };

  // RPL-168: the one dependency rule, used by every path that can start a task. Returns null when dependsOn is declared
  // and every listed task is an approved row that is DONE in `checkpoint`; otherwise a STOPPED result.
  function dependencyBlock(taskId, checkpoint) {
    const deps = dependsById.get(taskId) ?? null;
    if (deps === null) return { status: "STOPPED", code: "DEPENDENCY_UNKNOWN", taskId };
    const unmet = deps.filter(dep => !checkpoint?.inventory?.some(row => row.scopeMember && row.id === dep && row.status === "DONE"));
    return unmet.length > 0 ? { status: "STOPPED", code: "DEPENDS_ON_UNFINISHED", taskId, dependsOn: unmet } : null;
  }

  // The same rule on the Checkpoint as it is STORED now. An unreadable Checkpoint fails closed.
  async function storedDependencyBlock(taskId) {
    const stored = await readStored();
    if (!stored.ok || !stored.value) return { status: "STOPPED", code: "CHECKPOINT_UNAVAILABLE", taskId };
    return dependencyBlock(taskId, stored.value);
  }

  // Owner approval gate. The Owner-recorded approval is the only source of truth; the request must carry exactly
  // it, and its revision must still be the worktree HEAD. Any reader error fails closed as REQUIRED.
  async function checkOwnerApproval(taskId, request) {
    let approval;
    try { approval = await readOwnerApproval({ taskId }); } catch { return { code: "OWNER_APPROVAL_REQUIRED", revision: null }; }
    if (!approval || typeof approval !== "object") return { code: "OWNER_APPROVAL_REQUIRED", revision: null };
    const revision = typeof approval.revision === "string" ? approval.revision : null;
    const leased = request?.writerLease?.ownerApproval;
    const forged = approval.taskId !== taskId || !leased || typeof leased !== "object" ||
      !isDeepStrictEqual(approvalFields(leased), approvalFields(approval)) ||
      request.writerLease.ownerApprovalRef !== ownerApprovalDigest(approval);
    if (forged) return { code: "OWNER_APPROVAL_MISMATCH", revision };
    let head;
    try { head = await readWorktreeHead({ worktreePath: approval.worktreePath }); } catch {
      return { code: "OWNER_APPROVAL_REQUIRED", revision };
    }
    if (head !== approval.revision) return { code: "OWNER_APPROVAL_STALE", revision };
    // G3: the HEAD read is async. Re-read the approval after it, so a revocation or change during the await is seen
    // here (approval -> HEAD -> approval, all equal). The first read alone would miss it.
    let again;
    try { again = await readOwnerApproval({ taskId }); } catch { return { code: "OWNER_APPROVAL_REQUIRED", revision }; }
    if (!again || typeof again !== "object") return { code: "OWNER_APPROVAL_REQUIRED", revision };
    if (ownerApprovalDigest(again) !== ownerApprovalDigest(approval)) return { code: "OWNER_APPROVAL_MISMATCH", revision };
    return { code: null, revision };
  }

  // Checked after buildRequest and again immediately before the runner, since the approval or HEAD may change between.
  async function ownerApprovalGate(taskId, request) {
    const first = await checkOwnerApproval(taskId, request);
    return first.code ? first : checkOwnerApproval(taskId, request);
  }

  // An Attempt blocked by the approval gate is re-dispatchable only after the Owner records a different revision.
  async function approvalRevisionChanged(taskId, blockedRevision) {
    try {
      const approval = await readOwnerApproval({ taskId });
      return typeof approval?.revision === "string" && approval.revision !== blockedRevision;
    } catch { return false; }
  }

  // In-process serialization: one promise chain per taskId. Ledger transitions and runner dispatch for a task
  // never interleave inside this process. This is NOT a cross-process lock (see the contract's known limits).
  const chains = new Map();
  function locked(taskId, fn) {
    const run = (chains.get(taskId) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    chains.set(taskId, tail);
    tail.then(() => { if (chains.get(taskId) === tail) chains.delete(taskId); });
    return run;
  }

  // Compare-and-replace the event record from the cursor's last known content.
  function move(cursor, state, extra = {}) {
    const next = { ...cursor.record, state, ...extra };
    if (!ledger.updateEvent(cursor.key, cursor.record, next)) return false;
    cursor.record = next;
    return true;
  }

  async function readStored() {
    try {
      const stored = await checkpointStore.readCheckpoint({ objectiveId });
      return stored?.ok ? { ok: true, value: stored.value } : { ok: false };
    } catch { return { ok: false }; }
  }

  // True when the stored Checkpoint is the one this event's save would have written.
  function savedBy(value, record) {
    const { event } = record;
    const row = value?.inventory?.find(item => item.id === event.taskId);
    const expected = record.expectedRevision === null ? 1 : record.expectedRevision + 1;
    return value?.checkpointRevision === expected
      && row?.status === "DONE"
      && value.recentExecution?.primaryJira === primaryJiraOf(event.taskId)
      && value.recentExecution?.writer === writer
      && value.recentExecution?.prHead === headOf(event);
  }

  // `allowRedispatch` is false on the automatic chain: a settled Attempt (FAILED, BLOCKED) is then an Owner/operator
  // decision and is never overridden by a new observation. Only an explicit dispatch may retry it.
  // `guard` (explicit dispatch only) checks the order rule on a stored Checkpoint and returns a STOPPED result or null.
  // It runs before an Attempt is created and again right before a settled Attempt is replaced, because the approval wait
  // in between can let the stored order change (S2). The automatic chain passes no guard: its order is set by the stored
  // Checkpoint's next READY. The dependsOn rule (RPL-168) applies to both, on the same read.
  async function dispatch(taskId, checkpoint, link = null, { allowRedispatch = true, guard = null } = {}) {
    return locked(taskId, () => dispatchLocked(taskId, checkpoint, link, allowRedispatch, guard));
  }

  // `link(next)` records the next taskId/attemptId on the predecessor event. It must succeed before the runner runs,
  // so a resume can find the Attempt that was started.
  async function dispatchLocked(taskId, checkpoint, link, allowRedispatch, guard) {
    const row = checkpoint.inventory.find(item => item.id === taskId && item.scopeMember);
    if (!row || row.status !== "READY") return { status: "STOPPED", code: "NOT_APPROVED_READY", taskId };
    const attemptId = newAttemptId();
    // Order rule (explicit only) and dependsOn rule on one read of the STORED Checkpoint. Nothing awaits between this
    // read and the Attempt write that follows it.
    const startBlock = async ({ dependencies }) => {
      const stored = await readStored();
      if (!stored.ok) return { status: "STOPPED", code: "CHECKPOINT_UNAVAILABLE", taskId };
      return guard?.(stored.value) ?? (dependencies ? dependencyBlock(taskId, stored.value) : null);
    };
    // STARTING is written before the runner. A crash from here on leaves STARTING, which is never re-run.
    const record = { taskId, attemptId, sourceRevision: row.sourceRevision, state: "STARTING" };
    const settle = (state, extra = {}) => ledger.updateAttempt(taskId, record, { ...record, state, ...extra });
    // A task's own STARTING Attempt is never re-run and never reaches the runner, so it is reported as
    // RECOVERY_REQUIRED without the order check. Every other path re-checks the order before writing an Attempt.
    // dependsOn is checked here only for a first Attempt; an existing one keeps its own answer below and is checked
    // again before it is replaced.
    const existing = ledger.readAttempt(taskId);
    if (existing === null || (guard && existing.state !== "STARTING")) {
      const block = await startBlock({ dependencies: existing === null });
      if (block) return block;
    }
    if (!ledger.createAttempt(taskId, record)) {
      const prior = ledger.readAttempt(taskId);
      if (prior?.state === "STARTING") {
        return { status: "STOPPED", code: "RECOVERY_REQUIRED", taskId, attemptId: prior.attemptId };
      }
      // Settled Attempts are re-dispatched only by an explicit dispatch (allowRedispatch), never by the automatic chain:
      // - Blocked by the Owner approval gate: only after the Owner records a different approval revision.
      // - Other FAILED/BLOCKED: only after a new READY observation (a different sourceRevision).
      let redispatchable = false;
      if (allowRedispatch && prior) {
        redispatchable = OWNER_APPROVAL_CODES.has(prior.code) && prior.state === "BLOCKED"
          ? await approvalRevisionChanged(taskId, prior.approvalRevision ?? null)
          : RETRYABLE.has(prior.state) && prior.sourceRevision !== row.sourceRevision;
      }
      if (!prior || !redispatchable) {
        return { status: "STOPPED", code: "ALREADY_DISPATCHED", taskId, attemptId: prior?.attemptId ?? null };
      }
      // RPL-534: the same root cause that failed twice stops here, before any Attempt is replaced.
      const ledgerStop = await failureStop(taskId, prior);
      if (ledgerStop) return ledgerStop;
      // The approval read above is an await: the order may have changed while this call waited for the task lock
      // and the approval reader. Re-check it, and dependsOn, against the stored Checkpoint before replacing the Attempt.
      const block = await startBlock({ dependencies: true });
      if (block) return block;
      if (!ledger.updateAttempt(taskId, prior, record)) {
        return { status: "STOPPED", code: "ALREADY_DISPATCHED", taskId, attemptId: prior.attemptId ?? null };
      }
    }
    if (link && !link({ taskId, attemptId })) return { status: "STOPPED", code: "EVENT_LINK_FAILED", taskId, attemptId };
    let result, built = null, lateBlock = null;
    try {
      built = buildRequest({ taskId, attemptId, sourceRevision: row.sourceRevision, checkpoint });
      const gate = await ownerApprovalGate(taskId, built);
      if (gate.code) {
        // Refused before the runner: the Attempt is BLOCKED, not UNKNOWN, and records the approval revision it saw.
        settle("BLOCKED", { code: gate.code, approvalRevision: gate.revision });
        return { status: "STOPPED", code: gate.code, taskId, attemptId };
      }
      // RPL-168: the approval reads above are awaits, so a predecessor may have left DONE since the Attempt was created.
      lateBlock = await storedDependencyBlock(taskId);
      if (lateBlock) {
        settle("BLOCKED", { code: lateBlock.code });
        return { ...lateBlock, attemptId };
      }
      // The runner re-runs both checks right before the Writer child starts (after its locks). It reports any refusal as
      // OWNER_APPROVAL_CHANGED, so lateBlock keeps the real reason.
      const request = { ...built, preStartCheck: async () => {
        lateBlock = await storedDependencyBlock(taskId);
        return lateBlock === null && (await checkOwnerApproval(taskId, built)).code === null;
      } };
      result = await runner(request);
    } catch { result = null; }
    if (!result || result.status === "INDETERMINATE") {
      // Response lost or unclear: keep the attempt, require recovery, never retry here.
      settle("UNKNOWN");
      return { status: "STOPPED", code: "RESULT_UNKNOWN", taskId, attemptId };
    }
    if (result.status === "FAILED") {
      // RPL-534: keep the ledger key on the Attempt so a later re-dispatch can ask the ledger about this failure.
      settle("FAILED", typeof result.ledgerKey === "string" ? { invariantKey: result.ledgerKey } : {});
      return { status: "STOPPED", code: "RUNNER_FAILED", taskId, attemptId,
        ...(result.failureLedger ? { ledgerCode: result.failureLedger.code ?? null } : {}) };
    }
    if (result.status === "BLOCKED") {
      if (result.code === "OWNER_APPROVAL_CHANGED" && lateBlock) {
        settle("BLOCKED", { code: lateBlock.code });
        return { ...lateBlock, attemptId };
      }
      // The runner's last check failed before the Writer started: approval or HEAD changed after the engine's checks.
      const approvalCode = result.code === "OWNER_APPROVAL_CHANGED" ? "OWNER_APPROVAL_MISMATCH" : result.code;
      if (OWNER_APPROVAL_CODES.has(approvalCode)) {
        settle("BLOCKED", { code: approvalCode, approvalRevision: built.writerLease?.ownerApproval?.revision ?? null });
        return { status: "STOPPED", code: approvalCode, taskId, attemptId };
      }
      settle("BLOCKED");
      const writerConflict = /^WRITER_(LEASE_HELD|WORKTREE_HELD|TASK_BOUND_ELSEWHERE)$/.test(result.code);
      return { status: "STOPPED", code: writerConflict ? "WRITER_CONFLICT" : "RUNNER_BLOCKED",
        runnerCode: result.code, taskId, attemptId };
    }
    // DISPATCHED is written only together with the runner's status, so it never means "dispatched, no result".
    // The CLI Runner returns synchronously: its result is the completion event for this attempt.
    if (!settle("DISPATCHED", { runnerStatus: result.status })) {
      return { status: "STOPPED", code: "ATTEMPT_STATE_CHANGED", taskId, attemptId };
    }
    return { status: "DISPATCHED", taskId, attemptId, sourceRevision: row.sourceRevision,
      completion: { source: "cli-runner", eventId: `cli:${attemptId}`, taskId, attemptId,
        sourceRevision: row.sourceRevision, status: result.status, prHead: result.writer?.postHead ?? null } };
  }

  function primaryJiraOf(taskId) {
    const item = approvedScope.items.find(entry => entry.id === taskId);
    return nonEmpty(item?.primaryJira) ? item.primaryJira : taskId;
  }

  // Save and recovery steps. The save intent (SAVING, expectedRevision) is recorded before the write, so a
  // lost response or a thrown save can be reconciled from the stored Checkpoint on the next call.
  async function advance(cursor) {
    const { event } = cursor.record;
    const observed = await observeSource({ taskId: event.taskId });
    const stored = await readStored();
    if (!stored.ok) return { status: "STOPPED", code: "CHECKPOINT_UNAVAILABLE" };
    const current = stored.value;
    const currentRevision = current?.checkpointRevision ?? null;
    let checkpoint = null;
    let refresh = observed;
    if (SAVE_STATES.has(cursor.record.state)) {
      // The write may already have landed: continue from the stored Checkpoint without projecting again.
      if (savedBy(current, cursor.record)) checkpoint = current;
      else if (cursor.record.state === "SAVED" || currentRevision !== cursor.record.expectedRevision) {
        return { status: "STOPPED", code: "CHECKPOINT_CONFLICT", taskId: event.taskId };
      } else {
        // SAVING and the write did not land: save once more at the same revision, anchored on the stored revision.
        refresh = rebaseOnStored(observed, current);
      }
    }
    if (checkpoint === null) {
      const projected = createF4ScopePreservingCheckpoint({ approvedScope: projectionScope, currentCheckpoint: current,
        expectedCheckpointRevision: currentRevision, refresh,
        recentExecution: { primaryJira: primaryJiraOf(event.taskId), writer, prHead: headOf(event) },
        nextReadyId: null, stopReason: null });
      if (!projected.ok) return { status: "STOPPED", code: projected.reason ?? "CHECKPOINT_REJECTED" };
      const done = projected.checkpoint.inventory.find(item => item.id === event.taskId)?.status === "DONE";
      if (!done) return { status: "STOPPED", code: "COMPLETION_NOT_CONFIRMED_BY_SOURCE", taskId: event.taskId };
      if (cursor.record.state === "RECEIVED"
        && !move(cursor, "SAVING", { expectedRevision: currentRevision })) {
        return { status: "STOPPED", code: "EVENT_STATE_CHANGED", taskId: event.taskId };
      }
      let landed = false;
      try {
        landed = (await checkpointStore.compareAndSetCheckpoint({ objectiveId, expectedRevision: currentRevision,
          checkpoint: projected.checkpoint }))?.ok === true;
      } catch { landed = false; }
      if (landed) {
        checkpoint = projected.checkpoint;
      } else {
        // A conflict or a thrown save may still have written. Only a re-read that matches this event proves it.
        // If it did not, the event stays SAVING: resume re-checks the revision and retries the save once.
        const reread = await readStored();
        if (!reread.ok || !savedBy(reread.value, cursor.record)) {
          return { status: "STOPPED", code: "CHECKPOINT_CONFLICT", taskId: event.taskId };
        }
        checkpoint = reread.value;
      }
    }
    if (cursor.record.state !== "SAVED") move(cursor, "SAVED");
    // A partial source read must not start new work, even if one row looks READY.
    if (checkpoint.scopeCoverage !== "COMPLETE") {
      return { status: "STOPPED", code: "PARTIAL_DISCOVERY", checkpointRevision: checkpoint.checkpointRevision };
    }
    if (checkpoint.nextReadyId === null) {
      return { status: checkpoint.goalDoneEligible ? "GOAL_DONE" : "STOPPED",
        code: checkpoint.stopReason, checkpointRevision: checkpoint.checkpointRevision };
    }
    // A stored Checkpoint (savedBy path) was projected from an earlier observation. Dispatch only if the observation
    // made in this call does not contradict the next task's READY (RPL-236: see below); otherwise the stored READY is
    // stale and must not start work.
    if (observed.coverage !== "COMPLETE") {
      return { status: "STOPPED", code: "PARTIAL_DISCOVERY", checkpointRevision: checkpoint.checkpointRevision };
    }
    // RPL-236: an incremental delta lists only changed rows. A row it does not mention is unchanged since the revision
    // the Checkpoint was projected from, so its stored READY stands. A full refresh that omits the row means it is gone.
    const mentions = (observed.observations ?? []).filter(item => item.id === checkpoint.nextReadyId);
    const deltaChainsOnCheckpoint = observed.refreshScope === "INCREMENTAL_DELTA"
      && checkpoint.sourceCoverage.some(row => row.uri === observed.sourceUri && row.revision === observed.sourceRevision);
    const nextStillReady = mentions.length > 0
      ? mentions.every(item => item.status === "READY")
      : deltaChainsOnCheckpoint;
    if (!nextStillReady) {
      return { status: "STOPPED", code: "NEXT_NOT_READY", taskId: checkpoint.nextReadyId,
        checkpointRevision: checkpoint.checkpointRevision };
    }
    return { status: "NEXT", checkpoint, observed };
  }

  function blockOf(taskId, attempt) {
    return { taskId, code: attempt.code ?? attempt.state, attemptId: attempt.attemptId ?? null };
  }

  function skipOf({ taskId, code, dependsOn }) {
    return { taskId, reason: code, ...(dependsOn ? { dependsOn } : {}) };
  }

  // RPL-168: the next READY task that may run while the blocked or skipped tasks are unfinished, or null.
  // A READY task with no Attempt runs only if its dependsOn is declared and every listed task is DONE in the stored
  // Checkpoint. Anything else is skipped with a reason. A READY task whose Attempt is blocked is recorded in `blocked`
  // and never dispatched again. Any other open Attempt ends the scan (null), so the chain never runs ahead of it.
  function nextIndependentReady(checkpoint, observed, visited, blocked, skipped) {
    for (const row of checkpoint.inventory) {
      if (!row.scopeMember || row.status !== "READY" || visited.has(row.id)) continue;
      visited.add(row.id);
      const prior = ledger.readAttempt(row.id);
      if (prior !== null) {
        if (!BLOCKING_STATES.has(prior.state)) return null;
        blocked.push(blockOf(row.id, prior));
        continue;
      }
      if (!(observed.observations ?? []).some(item => item.id === row.id && item.status === "READY")) {
        skipped.push({ taskId: row.id, reason: "NOT_READY_IN_SOURCE" });
        continue;
      }
      const unmet = dependencyBlock(row.id, checkpoint);
      if (unmet) {
        skipped.push(skipOf(unmet));
        continue;
      }
      return row.id;
    }
    return null;
  }

  async function continueFrom(cursor) {
    const { event } = cursor.record;
    const advanced = await advance(cursor);
    if (advanced.status !== "NEXT") {
      if (advanced.status === "GOAL_DONE") move(cursor, "CONTINUED", { next: null });
      return { status: advanced.status, code: advanced.code ?? null, taskId: event.taskId };
    }
    const { checkpoint, observed } = advanced;
    const link = next => move(cursor, "CONTINUED", { next });
    const blocked = [];
    const skipped = [];
    const visited = new Set();
    let firstBlock = null;
    let result = null;
    let candidate = checkpoint.nextReadyId;
    for (let isFirst = true; candidate !== null; isFirst = false) {
      visited.add(candidate);
      const prior = ledger.readAttempt(candidate);
      // A BLOCKED or UNKNOWN Attempt is never dispatched again. A FAILED one is only re-checked on the first candidate,
      // where the repeated-failure ledger decides as before (RPL-534).
      if (prior !== null && (prior.state === "BLOCKED" || prior.state === "UNKNOWN"
        || (!isFirst && prior.state === "FAILED"))) {
        blocked.push(blockOf(candidate, prior));
        // Same answer dispatch would give for this Attempt, so an existing caller still sees ALREADY_DISPATCHED.
        firstBlock ??= { status: "STOPPED", code: "ALREADY_DISPATCHED", taskId: candidate, attemptId: prior.attemptId ?? null };
      } else {
        // RPL-534: the automatic chain asks the repeated-failure ledger before it dispatches a READY task.
        const ledgerStop = await failureStop(candidate, prior);
        if (ledgerStop) return { status: "STOPPED", code: ledgerStop.code, taskId: event.taskId, blockingTaskId: candidate,
          ledgerCode: ledgerStop.ledgerCode ?? null, checkpointRevision: checkpoint.checkpointRevision };
        const dispatched = await dispatch(candidate, checkpoint, link, { allowRedispatch: false });
        if (dispatched.status !== "STOPPED" || !BLOCK_CODES.has(dispatched.code)) {
          result = dispatched;
          break;
        }
        // Refused by dependsOn before an Attempt existed: nothing ran and nothing is blocked. The task stays open and
        // runs later in the chain once its predecessors are DONE.
        if (DEPENDENCY_CODES.has(dispatched.code) && !dispatched.attemptId) skipped.push(skipOf(dispatched));
        else blocked.push({ taskId: candidate, code: dispatched.code, attemptId: dispatched.attemptId ?? null });
        firstBlock ??= dispatched;
      }
      candidate = nextIndependentReady(checkpoint, observed, visited, blocked, skipped);
    }
    const extra = blocked.length + skipped.length > 0 ? { blocked, skipped } : {};
    if (result !== null) {
      return { status: "CONTINUED", taskId: event.taskId, checkpointRevision: checkpoint.checkpointRevision,
        dispatched: result, ...extra };
    }
    // No independent READY task is left: the chain stops here, with every blocked task listed. `dispatched` keeps the
    // first block so existing callers still see why the chain stopped.
    return { status: "CONTINUED", taskId: event.taskId, checkpointRevision: checkpoint.checkpointRevision,
      dispatched: firstBlock ?? { status: "STOPPED", code: "NO_INDEPENDENT_READY", taskId: event.taskId },
      stopCode: "NO_INDEPENDENT_READY", ...extra };
  }

  // Process one event under the task lock. Runs the ledger transitions for that event only.
  async function processLocked(event) {
    const key = eventKeyOf(event);
    const received = { key, taskId: event.taskId, attemptId: event.attemptId, state: "RECEIVED", event };
    if (!ledger.claimEvent(key, received)) return { status: "IGNORED", code: "DUPLICATE_EVENT", eventId: event.eventId };
    const cursor = { key, record: received };
    const attempt = ledger.readAttempt(event.taskId);
    if (!attempt || attempt.attemptId !== event.attemptId || attempt.sourceRevision !== event.sourceRevision) {
      move(cursor, "REJECTED_STALE");
      return { status: "REJECTED", code: "STALE_CALLBACK", taskId: event.taskId };
    }
    // A lost, starting or unproven result stays open for a human; a late callback must not continue the chain.
    if (needsRecovery(attempt)) {
      move(cursor, "REJECTED_RECOVERY");
      return { status: "REJECTED", code: "RECOVERY_REQUIRED", taskId: event.taskId };
    }
    // Only an open Attempt accepts a completion; COMPLETED, FAILED, BLOCKED mean a second source or a replay.
    if (attempt.state !== "DISPATCHED") {
      move(cursor, "REJECTED_STALE");
      return { status: "REJECTED", code: "STALE_CALLBACK", taskId: event.taskId };
    }
    const finalState = event.status === "SUCCEEDED" ? "COMPLETED" : "FAILED";
    // RPL-543: a FAILED App Server completion is written to the repeated-failure ledger first, under this task lock.
    // Only a confirmed record (recorded === true) lets the Attempt settle as FAILED with its key. Otherwise the
    // Attempt goes to UNKNOWN (a state needsRecovery reads), so nothing retries it automatically.
    // Only event.source "app-server" with status "FAILED" is recorded. A cli-runner FAILED or another non-SUCCEEDED
    // status still settles FAILED, but it is not counted in this ledger.
    let failedKey = null;
    const recordsInLedger = finalState === "FAILED" && event.source === "app-server" && event.status === "FAILED"
      && typeof deps.failureLedger?.record === "function";
    if (recordsInLedger) {
      const invariantKey = appServerInvariantKeyOf(event);
      let recorded = false;
      try {
        const decision = await deps.failureLedger.record({ scope: event.taskId, source: "writer", invariantKey,
          strategy: `App Server 실행 실패: ${invariantKey}`, headSha: headOf(event) });
        recorded = decision?.recorded === true;
      } catch { recorded = false; }
      if (!recorded) {
        // The UNKNOWN write is checked too: a concurrent change since the read above makes it refuse, and that
        // refusal is a stale callback, not a ledger failure (same handling as the settle write below).
        if (!ledger.updateAttempt(event.taskId, attempt, { ...attempt, state: "UNKNOWN", code: "FAILURE_LEDGER_WRITE_FAILED" })) {
          return { status: "REJECTED", code: "STALE_CALLBACK", taskId: event.taskId };
        }
        move(cursor, "STOPPED");
        return { status: "STOPPED", code: "FAILURE_LEDGER_WRITE_FAILED", taskId: event.taskId, attemptId: event.attemptId };
      }
      failedKey = invariantKey;
    }
    // completedBy names the one event allowed to finish this Attempt's Checkpoint save on resume (see resumeLocked).
    const completed = finalState === "COMPLETED" ? { ...attempt, state: finalState, completedBy: key }
      : { ...attempt, state: finalState, ...(failedKey ? { invariantKey: failedKey } : {}) };
    if (!ledger.updateAttempt(event.taskId, attempt, completed)) {
      return { status: "REJECTED", code: "STALE_CALLBACK", taskId: event.taskId };
    }
    if (finalState !== "COMPLETED") {
      move(cursor, "STOPPED");
      return { status: "STOPPED", code: "PREDECESSOR_NOT_SUCCEEDED", taskId: event.taskId };
    }
    return continueFrom(cursor);
  }

  async function processOne(event) {
    if (!validEvent(event)) return { status: "REJECTED", code: "EVENT_INVALID" };
    const normalized = normalizeEvent(event);
    return locked(normalized.taskId, () => processLocked(normalized));
  }

  // Continue from a synchronous CLI completion while each next READY task completes synchronously.
  async function chainFrom(first) {
    const steps = [first];
    let next = completionOf(first);
    for (let i = 0; next && i < maxSteps; i++) {
      const step = await processOne(next);
      steps.push(step);
      next = completionOf(step);
    }
    return steps;
  }

  // Process one completion event, then keep going while each next READY task completes synchronously.
  async function onCompletion(event) {
    const steps = await chainFrom(await processOne(event));
    return { steps, last: steps.at(-1) };
  }

  // Decides what a resume does for one event, under the task lock. `fresh` means "never seen: process it".
  async function resumeLocked(event) {
    const key = eventKeyOf(event);
    const recorded = ledger.readEvent(key);
    // The stored event is authoritative: a caller copy with any different field is refused.
    if (recorded !== null && !sameEvent(recorded.event, event)) {
      return { step: { status: "REJECTED", code: "EVENT_MISMATCH", taskId: event.taskId } };
    }
    const attempt = ledger.readAttempt(event.taskId);
    const sameAttempt = attempt?.attemptId === event.attemptId;
    if (sameAttempt && needsRecovery(attempt)) {
      return { step: { status: "STOPPED", code: "RECOVERY_REQUIRED", taskId: event.taskId } };
    }
    if (recorded === null) return { fresh: true };
    if (recorded.state === "CONTINUED" && recorded.next) {
      // The next Attempt was linked before its runner ran: a STARTING or unproven one is never re-run.
      const nextAttempt = ledger.readAttempt(recorded.next.taskId);
      if (!nextAttempt || (nextAttempt.attemptId === recorded.next.attemptId && needsRecovery(nextAttempt))) {
        return { step: { status: "STOPPED", code: "RECOVERY_REQUIRED", taskId: recorded.next.taskId,
          attemptId: recorded.next.attemptId } };
      }
    }
    if (recorded.state === "CONTINUED") {
      return { step: { status: "IGNORED", code: "ALREADY_PROCESSED", state: recorded.state } };
    }
    if (sameAttempt && recorded.state === "RECEIVED" && attempt.state === "DISPATCHED") {
      // Crash after the event was claimed but before the Attempt was marked COMPLETED: the outcome is unknown.
      return { step: { status: "STOPPED", code: "RECOVERY_REQUIRED", taskId: event.taskId } };
    }
    // Legacy Attempt written before completedBy existed (previous version): the completer is unknown. Neither reject
    // this event as stale (that would lose the save) nor continue it. Stop for a human to confirm; event left as found.
    if (sameAttempt && attempt.state === "COMPLETED" && !nonEmpty(attempt.completedBy)
      && (recorded.state === "RECEIVED" || SAVE_STATES.has(recorded.state))) {
      return { step: { status: "STOPPED", code: "RECOVERY_REQUIRED", taskId: event.taskId } };
    }
    // A second source for an already COMPLETED Attempt that was claimed but never rejected: it must not finish the
    // save with its own prHead. Only the event that completed the Attempt may continue it.
    if (sameAttempt && attempt.state === "COMPLETED" && attempt.completedBy !== key && recorded.state === "RECEIVED") {
      ledger.updateEvent(key, recorded, { ...recorded, state: "REJECTED_STALE" });
      return { step: { status: "REJECTED", code: "STALE_CALLBACK", taskId: event.taskId } };
    }
    // The predecessor Attempt is COMPLETED, so only the Checkpoint save and the dispatch remain.
    if (sameAttempt && attempt.state === "COMPLETED" && (recorded.state === "RECEIVED" || SAVE_STATES.has(recorded.state))) {
      return { continued: true, step: await continueFrom({ key, record: recorded }) };
    }
    return { step: { status: "IGNORED", code: "ALREADY_PROCESSED", state: recorded.state } };
  }

  // Resume after a crash or restart. Never re-runs a dispatched attempt; only finishes an interrupted step.
  async function resume(event) {
    if (!validEvent(event)) return { status: "REJECTED", code: "EVENT_INVALID" };
    const normalized = normalizeEvent(event);
    const decided = await locked(normalized.taskId, () => resumeLocked(normalized));
    if (decided.fresh) return onCompletion(normalized);
    if (!decided.continued) return decided.step;
    return { ...decided.step, steps: await chainFrom(decided.step) };
  }

  // Read-only view of a task's Attempt. RECOVERY_REQUIRED means a human must confirm what the runner did.
  function inspect(taskId) {
    const attempt = ledger.readAttempt(taskId);
    if (attempt === null) return { status: "NONE", taskId };
    return needsRecovery(attempt)
      ? { status: "RECOVERY_REQUIRED", taskId, attemptId: attempt.attemptId, state: attempt.state }
      : { status: "OK", taskId, attemptId: attempt.attemptId, state: attempt.state };
  }

  // Explicit dispatch (Owner/operator). A task may start only after the other approved tasks' Attempts have settled:
  // while one is STARTING, DISPATCHED or UNKNOWN, the explicit dispatch refuses with NOT_AFTER_COMPLETION and
  // the runner is not called. The automatic chain never goes through this wrapper (see continueFrom).
  // G2: only the checkpoint's next READY task may be dispatched explicitly, so a task never starts ahead of an
  // earlier READY task that has no Attempt yet.
  // G1: the check and the Attempt creation run under one scope-wide lock. A per-task lock alone lets two explicit
  // dispatches for different tasks both pass the check before either creates its Attempt.
  function explicitDispatch(taskId, checkpoint) {
    return locked(`scope:${objectiveId}`, () => explicitDispatchLocked(taskId, checkpoint));
  }

  // S1: the caller's checkpoint is used only for its revision. Every decision (next READY, row READY, order) reads the
  // STORED Checkpoint, so a caller copy with a changed nextReadyId cannot select the task. A revision mismatch is
  // fail-closed (CHECKPOINT_STALE) rather than silently re-anchored.
  async function explicitDispatchLocked(taskId, callerCheckpoint) {
    const stored = await readStored();
    if (!stored.ok) return { status: "STOPPED", code: "CHECKPOINT_UNAVAILABLE", taskId };
    if (callerCheckpoint?.checkpointRevision !== stored.value?.checkpointRevision) {
      return { status: "STOPPED", code: "CHECKPOINT_STALE", taskId, storedRevision: stored.value?.checkpointRevision ?? null };
    }
    // Every field comes from the STORED Checkpoint, including the row sourceRevision that decides a FAILED/BLOCKED
    // re-dispatch ("new READY observation"). The caller's row label is ignored, so a forged revision cannot re-run a
    // settled Attempt (V1). A stored row changes only through the observer-backed save path.
    // The guard is re-run by dispatch after any wait, right before an Attempt is created or replaced (S2).
    return dispatch(taskId, stored.value, null, { guard: current => explicitOrderBlock(taskId, current) });
  }

  // The explicit-dispatch ordering rule, decided from the STORED Checkpoint that dispatchLocked has just read. Returns a
  // STOPPED result to refuse, or null to proceed. A task's own STARTING Attempt never reaches this check: dispatchLocked
  // returns RECOVERY_REQUIRED for it first, and it never reaches the runner.
  function explicitOrderBlock(taskId, current) {
    const nextReadyId = current?.nextReadyId ?? null;
    if (nextReadyId !== taskId) {
      return { status: "STOPPED", code: "NOT_AFTER_COMPLETION", taskId, blockingTaskId: nextReadyId };
    }
    const row = current.inventory?.find(item => item.id === taskId && item.scopeMember);
    if (!row || row.status !== "READY") return { status: "STOPPED", code: "NOT_APPROVED_READY", taskId };
    const blocking = approvedScope.items.map(item => item.id)
      .find(id => id !== taskId && OPEN_ATTEMPT_STATES.has(ledger.readAttempt(id)?.state));
    if (blocking !== undefined) return { status: "STOPPED", code: "NOT_AFTER_COMPLETION", taskId, blockingTaskId: blocking };
    return null;
  }

  // RPL-240: operator entry point that stores a fresh trusted observation for one FAILED/BLOCKED task, so that a later
  // explicit dispatch can see a new READY observation. It never dispatches, never changes an Attempt, and grants no
  // approval: dispatch still applies the order rule, the Owner approval gate and the repeated-failure ledger.
  // The only input is taskId. The automatic chain never calls this.
  async function reobserve(taskId) {
    // Checked before the locks too: an explicit dispatch holds the scope lock while its runner runs, and a call made
    // during that run must be refused now, not applied to whatever the run ends with.
    const early = reobserveBlock(taskId);
    if (early) return early;
    return locked(`scope:${objectiveId}`, () => locked(taskId, () => reobserveLocked(taskId)));
  }

  function reobserveBlock(taskId) {
    const stop = (code, extra = {}) => ({ status: "STOPPED", code, taskId, saved: false, ...extra });
    if (!approvedScope.items.some(item => item.id === taskId)) return stop("NOT_IN_APPROVED_SCOPE");
    const attempt = ledger.readAttempt(taskId);
    if (attempt === null) return stop("NO_SETTLED_ATTEMPT");
    // STARTING, UNKNOWN and unproven results need a human to confirm what the runner did; an observation cannot.
    if (needsRecovery(attempt)) return stop("RECOVERY_REQUIRED", { attemptId: attempt.attemptId });
    if (attempt.state === "COMPLETED") return stop("ALREADY_COMPLETED", { attemptId: attempt.attemptId });
    if (!RETRYABLE.has(attempt.state)) return stop("ALREADY_DISPATCHED", { attemptId: attempt.attemptId });
    // Saving here moves the Checkpoint revision. Another task that is still open, or whose completion has not been
    // saved yet, would then lose its own revision-checked save, so it goes first.
    for (const { id } of approvedScope.items) {
      if (id === taskId) continue;
      const other = ledger.readAttempt(id);
      if (OPEN_ATTEMPT_STATES.has(other?.state)) return stop("NOT_AFTER_COMPLETION", { blockingTaskId: id });
      if (other?.state === "COMPLETED" && nonEmpty(other.completedBy)
        && ["RECEIVED", "SAVING"].includes(ledger.readEvent(other.completedBy)?.state)) {
        return stop("COMPLETION_SAVE_PENDING", { blockingTaskId: id });
      }
    }
    return null;
  }

  async function reobserveLocked(taskId) {
    const stop = (code, extra = {}) => ({ status: "STOPPED", code, taskId, saved: false, ...extra });
    const before = reobserveBlock(taskId);
    if (before) return before;
    const attempt = ledger.readAttempt(taskId);
    // A cause that already reached the repeated-failure limit gets no new observation either.
    const ledgerStop = await failureStop(taskId, attempt);
    if (ledgerStop) return { ...ledgerStop, saved: false };
    // The Checkpoint is read before the source, so its revision CAS also covers the time spent observing.
    const stored = await readStored();
    if (!stored.ok || !stored.value) return stop("CHECKPOINT_UNAVAILABLE");
    const current = stored.value;
    const row = current.inventory.find(item => item.id === taskId && item.scopeMember);
    if (!row) return stop("NOT_IN_APPROVED_SCOPE");
    if (row.status === "DONE") return stop("ALREADY_COMPLETED");
    let observed;
    try { observed = await observeSource({ taskId }); } catch { return stop("SOURCE_UNAVAILABLE"); }
    // Only a complete read may be stored: a partial one would erase the source revision every other row relies on.
    if (observed?.coverage !== "COMPLETE" || observed.refreshScope !== "FULL_SOURCE") return stop("PARTIAL_DISCOVERY");
    const seen = (observed.observations ?? []).filter(item => item.id === taskId);
    if (seen.length !== 1) return stop("TASK_NOT_OBSERVED");
    if (observed.sourceRevision === row.sourceRevision || observed.sourceRevision === attempt.sourceRevision) {
      return stop("NO_NEW_OBSERVATION", { observedStatus: seen[0].status });
    }
    // nextReadyId stays with the projection: naming a task here must not move it ahead of an earlier READY task.
    const projected = createF4ScopePreservingCheckpoint({ approvedScope: projectionScope, currentCheckpoint: current,
      expectedCheckpointRevision: current.checkpointRevision, refresh: rebaseOnStored(observed, current),
      recentExecution: null, nextReadyId: null, stopReason: null });
    if (!projected.ok) return stop(projected.reason ?? "CHECKPOINT_REJECTED");
    // The projection files an observation from a source outside the approved scope as unverified and leaves the row as it
    // was. Only a row that really carries this observation may be saved and reported.
    const applied = projected.checkpoint.inventory.find(item => item.id === taskId);
    if (applied?.sourceRevision !== observed.sourceRevision || applied.status !== seen[0].status) {
      return stop("OBSERVATION_NOT_APPLIED");
    }
    // The awaits above may have let another task start or complete.
    const changed = reobserveBlock(taskId);
    if (changed) return changed;
    if (!isDeepStrictEqual(ledger.readAttempt(taskId), attempt)) return stop("ATTEMPT_STATE_CHANGED");
    let landed = false;
    try {
      landed = (await checkpointStore.compareAndSetCheckpoint({ objectiveId, expectedRevision: current.checkpointRevision,
        checkpoint: projected.checkpoint }))?.ok === true;
    } catch { landed = false; }
    if (!landed) {
      // The response may have been lost after the write. Only a re-read with exactly this content proves the save.
      const reread = await readStored();
      if (!reread.ok) return stop("CHECKPOINT_SAVE_UNCONFIRMED", { saved: null });
      const plain = value => JSON.parse(JSON.stringify(value));
      if (!isDeepStrictEqual(plain(reread.value), plain(projected.checkpoint))) return stop("CHECKPOINT_CONFLICT");
    }
    const result = { taskId, saved: true, observedStatus: seen[0].status, sourceRevision: observed.sourceRevision,
      checkpointRevision: projected.checkpoint.checkpointRevision, nextReadyId: projected.checkpoint.nextReadyId };
    // A non-READY observation is stored as well, so an older stored READY cannot be dispatched after the source changed.
    return seen[0].status === "READY" ? { status: "REOBSERVED", code: null, ...result }
      : { status: "STOPPED", code: "OBSERVED_NOT_READY", ...result };
  }

  return Object.freeze({ dispatch: explicitDispatch, onCompletion, resume, inspect, reobserve });
}

// A SAVING retry projects onto the stored Checkpoint, whose revision advance() has just checked. An in-memory source
// observer (createF4SourceObserver) still expects the revision of the save that never landed, so the projection
// would refuse with INVENTORY_SOURCE_REVISION_CONFLICT forever. Re-anchor the expectation on the stored revision.
// Valid only for FULL_SOURCE: that refresh replaces the whole source and does not depend on the prior revision.
function rebaseOnStored(observed, stored) {
  if (observed.refreshScope !== "FULL_SOURCE") return observed;
  const row = stored?.sourceCoverage?.find(entry => entry.uri === observed.sourceUri);
  return { ...observed, expectedPriorRevision: row?.revision ?? null };
}

// The chain continues only from a synchronous CLI Runner completion that SUCCEEDED.
function completionOf(step) {
  return step.dispatched?.status === "DISPATCHED" && step.dispatched.completion.status === "SUCCEEDED"
    ? step.dispatched.completion : null;
}

// An Attempt whose runner outcome cannot be proven: STARTING (crash before or inside the runner), UNKNOWN (lost
// result), or DISPATCHED without the runner status.
function needsRecovery(attempt) {
  return attempt.state === "STARTING" || attempt.state === "UNKNOWN"
    || (attempt.state === "DISPATCHED" && typeof attempt.runnerStatus !== "string");
}

function eventKeyOf(event) {
  return `${event.source}:${event.eventId}`;
}

// RPL-543: an App Server failure code is carried through so the ledger key can name the cause. It is not in
// EVENT_FIELDS, so a resume copy without it still matches the stored event.
function normalizeEvent(event) {
  return { source: event.source, eventId: event.eventId, taskId: event.taskId, attemptId: event.attemptId,
    sourceRevision: event.sourceRevision ?? null, status: event.status, prHead: event.prHead ?? null,
    ...(typeof event.code === "string" ? { code: event.code } : {}) };
}

function sameEvent(stored, event) {
  return stored !== undefined && stored !== null && EVENT_FIELDS.every(field => stored[field] === event[field]);
}

// RPL-543: invariant key for an App Server FAILED completion, "appserver:<event.code or failed>". The code is
// normalized to [a-z0-9_-] ("." is excluded too, because the ledger's INVARIANT_KEY_PATTERN rejects it), capped at
// 64 chars. A missing, blank or non-string code falls back to "failed" so unrelated failures are not over-blocked.
function appServerInvariantKeyOf(event) {
  const raw = typeof event.code === "string" ? event.code.trim() : "";
  const code = raw === "" ? "failed" : raw.replace(/[^A-Za-z0-9_-]/g, "_").toLowerCase().slice(0, 64);
  return `appserver:${code}`;
}

function headOf(event) {
  return /^[0-9a-f]{40}$/i.test(event.prHead ?? "") ? event.prHead : null;
}

function validEvent(event) {
  return event !== null && typeof event === "object" && SOURCES.has(event.source) && nonEmpty(event.eventId) &&
    typeof event.taskId === "string" && TASK_ID.test(event.taskId) && nonEmpty(event.attemptId) &&
    (event.sourceRevision === null || nonEmpty(event.sourceRevision)) && nonEmpty(event.status);
}
