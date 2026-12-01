// RPL-168 follow-up: turns a Codex App Server `turn/completed` JSON-RPC notification into the
// {source:"app-server"} completion event consumed by createF4AutoContinue().onCompletion().
// This adapter holds no state. Idempotency is the F4 ledger's job (key = source:eventId), and the
// Thread -> Attempt mapping is injected (lookupAttempt) from the record written at dispatch time.
// Not a Coordinator: it forwards one notification to one onCompletion() call.
const METHOD = "turn/completed";
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Field paths for the turn/completed notification. All of them are 미확인 — WSL 실행 시 실제 payload로 확인.
// Evidence in this repo (not a turn/completed payload):
// - threadId: read from notification params in scripts/lib/pending-handoff-codex-runtime-adapter.mjs:513-514
//   (thread/tokenUsage/updated params). Also sent as request params at :219 and :270 (thread/read, thread/resume).
// - turnId: only in test fixtures, as params.turnId on thread/tokenUsage/updated
//   (scripts/test-pending-handoff-codex-runtime-adapter-fixtures.mjs:1332, :1337). Not read by production code.
// - turn.id / turn.status: no evidence in the repo. The nested `turn` object is an assumption.
export const TURN_COMPLETED_FIELDS = Object.freeze({
  threadId: Object.freeze(["params", "threadId"]),   // 일부 확인 (thread/tokenUsage/updated params.threadId)
  turnId: Object.freeze(["params", "turn", "id"]),   // 미확인 (fixture는 params.turnId 형태)
  status: Object.freeze(["params", "turn", "status"]), // 미확인 (값 "completed" 가정. 실제 enum 확인 필요)
});

// Reads a dot path without throwing. Missing or non-object segments return undefined.
function readPath(root, path) {
  let current = root;
  for (const key of path) {
    if (!isPlainObject(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

// completed -> SUCCEEDED; any other present value (failed, interrupted, ...) -> FAILED; missing -> null.
function statusOf(raw) {
  if (!nonEmpty(raw)) return null;
  return raw === "completed" ? "SUCCEEDED" : "FAILED";
}

const validAttempt = attempt => isPlainObject(attempt) && nonEmpty(attempt.taskId) && nonEmpty(attempt.attemptId) &&
  (attempt.sourceRevision === null || nonEmpty(attempt.sourceRevision));

/**
 * deps:
 *   autoContinue   createF4AutoContinue(...) — only onCompletion(event) is used
 *   lookupAttempt  async ({threadId}) => {taskId, attemptId, sourceRevision} | null
 *                  the Thread -> Attempt record written at dispatch. Unknown thread -> null (never guessed).
 */
export function createAppServerCompletionAdapter({ autoContinue, lookupAttempt } = {}) {
  if (!autoContinue || typeof autoContinue.onCompletion !== "function") {
    throw new TypeError("createAppServerCompletionAdapter: autoContinue.onCompletion is required");
  }
  if (typeof lookupAttempt !== "function") {
    throw new TypeError("createAppServerCompletionAdapter: lookupAttempt is required");
  }

  async function handle(message) {
    if (!isPlainObject(message)) return { status: "REJECTED", code: "EVENT_INVALID" };
    // Responses and other notifications (no method, or another method) are not completion evidence.
    if (message.method !== METHOD) return { status: "IGNORED", code: "NOT_TURN_COMPLETED" };

    const threadId = readPath(message, TURN_COMPLETED_FIELDS.threadId);
    const turnId = readPath(message, TURN_COMPLETED_FIELDS.turnId);
    if (!nonEmpty(threadId) || !nonEmpty(turnId)) return { status: "REJECTED", code: "EVENT_INVALID" };

    const status = statusOf(readPath(message, TURN_COMPLETED_FIELDS.status));
    // No status: the outcome is unknown, so the completion is not forwarded at all.
    if (status === null) return { status: "REJECTED", code: "STATUS_UNKNOWN", threadId };

    let attempt;
    try { attempt = await lookupAttempt({ threadId }); } catch { attempt = null; }
    if (!validAttempt(attempt)) return { status: "REJECTED", code: "UNKNOWN_THREAD", threadId };

    const event = {
      source: "app-server",
      eventId: `${threadId}:${turnId}`,
      taskId: attempt.taskId,
      attemptId: attempt.attemptId,
      sourceRevision: attempt.sourceRevision,
      status,
      prHead: null, // not in turn/completed as far as the repo shows; the engine treats null as "no prHead"
    };
    const result = await autoContinue.onCompletion(event);
    return { status: "FORWARDED", eventId: event.eventId, taskId: event.taskId, attemptId: event.attemptId, result };
  }

  // Never throws: any unexpected error becomes a REJECTED result. Side effects already made by
  // onCompletion stay in the ledger, so a redelivery is answered with DUPLICATE_EVENT.
  async function handleNotification(message) {
    try {
      return await handle(message);
    } catch {
      return { status: "REJECTED", code: "HANDLER_ERROR" };
    }
  }

  return Object.freeze({ handleNotification });
}
