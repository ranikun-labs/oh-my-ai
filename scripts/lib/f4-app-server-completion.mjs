// RPL-168 follow-up: turns a Codex App Server `turn/completed` JSON-RPC notification into the
// {source:"app-server"} completion event consumed by createF4AutoContinue().onCompletion().
// This adapter holds no state. Idempotency is the F4 ledger's job (key = source:eventId), and the
// Thread -> Attempt mapping is injected (lookupAttempt) from the record written at dispatch time.
// Not a Coordinator: it forwards one notification to one onCompletion() call.
const METHOD = "turn/completed";
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Field paths for the turn/completed notification, confirmed on codex-cli 0.172.0 two ways:
// - schema: `codex app-server generate-json-schema` -> v2/TurnCompletedNotification.json
//   TurnCompletedNotification = { threadId: string, turn: Turn } (both required)
//   TurnStatus = "completed" | "interrupted" | "failed" | "inProgress"
// - live capture (2026-12-01, Claude Code cloud container, ChatGPT login, `codex app-server` over stdio):
//   { method: "turn/completed", params: { threadId, turn: { id, rootTurnId, items, itemsView, status,
//     error, startedAt, completedAt, durationMs } }, emittedAtMs }
//   Captured statuses: "completed" (PONG turn) and "failed" (unsupported model, error.codexErrorInfo
//   "modelNotFound"). The notification carries no "jsonrpc" key, so it is not required here.
//   "interrupted" was not captured; its handling rests on the schema only.
//   FAILED cause code (RPL-543): params.turn.error.codexErrorInfo, read by failureCodeOf() below.
export const TURN_COMPLETED_FIELDS = Object.freeze({
  threadId: Object.freeze(["params", "threadId"]),
  turnId: Object.freeze(["params", "turn", "id"]),
  status: Object.freeze(["params", "turn", "status"]),
});
const ERROR_INFO_PATH = Object.freeze(["params", "turn", "error", "codexErrorInfo"]);

// TurnStatus (codex-cli 0.172.0) -> F4 completion status. turn/start's own response returns
// status "inProgress" (captured), which is why a non-terminal value must never count as completion. "inProgress" is not terminal, so it is not
// a completion: it maps to null like a missing or unknown value and is never forwarded.
const TERMINAL_STATUS = Object.freeze({ completed: "SUCCEEDED", failed: "FAILED", interrupted: "FAILED" });

// Reads a dot path without throwing. Missing or non-object segments return undefined.
function readPath(root, path) {
  let current = root;
  for (const key of path) {
    if (!isPlainObject(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

// completed -> SUCCEEDED; failed/interrupted -> FAILED; inProgress, unknown or missing -> null (not forwarded).
function statusOf(raw) {
  return nonEmpty(raw) && Object.hasOwn(TERMINAL_STATUS, raw) ? TERMINAL_STATUS[raw] : null;
}

// RPL-543: codexErrorInfo values from `codex app-server generate-json-schema` on codex-cli 0.175.0 (CodexErrorInfo).
// The schema's last anyOf also accepts any string or object, so an unlisted value can arrive. Unlisted values are
// not trusted as a stable key (each run may word them differently), so they collapse into UNCLASSIFIED_CODE.
const KNOWN_ERROR_INFO_STRINGS = Object.freeze(new Set([
  "contextWindowExceeded", "sessionBudgetExceeded", "usageLimitExceeded", "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded", "organizationSpendLimitExceeded", "rateLimitExceeded", "flexUnavailable",
  "serverOverloaded", "modelNotFound", "policyCapacityUnavailable", "cyberPolicy", "bioPolicy",
  "misalignmentPolicyViolation", "tooManyDenials", "internalServerError", "unauthorized", "badRequest",
  "threadRollbackFailed", "sandboxError", "other", "inferenceHookDenied",
]));
const KNOWN_ERROR_INFO_KEYS = Object.freeze(new Set([
  "httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected",
  "responseTooManyFailedAttempts", "activeTurnNotSteerable",
]));
const UNCLASSIFIED_CODE = "unclassified";

// RPL-543: cause code for a FAILED turn, passed on so the engine can count repeats per cause.
// - codexErrorInfo non-empty string -> that string if allowlisted, else "unclassified"
// - codexErrorInfo a plain object with exactly one own key -> that key if allowlisted, else "unclassified"
// - codexErrorInfo a multi-key object, a non-string/non-object value or a blank string -> no code
// - otherwise, if the raw turn status is "interrupted" -> "interrupted"
// - otherwise null: no code is attached and the engine falls back to appserver:failed
function failureCodeOf(message, rawStatus) {
  const info = readPath(message, ERROR_INFO_PATH);
  if (nonEmpty(info)) return KNOWN_ERROR_INFO_STRINGS.has(info) ? info : UNCLASSIFIED_CODE;
  if (isPlainObject(info)) {
    const keys = Object.keys(info);
    if (keys.length === 1) return KNOWN_ERROR_INFO_KEYS.has(keys[0]) ? keys[0] : UNCLASSIFIED_CODE;
  }
  return rawStatus === "interrupted" ? "interrupted" : null;
}

const validAttempt = attempt => isPlainObject(attempt) && nonEmpty(attempt.taskId) && nonEmpty(attempt.attemptId) &&
  (attempt.sourceRevision === null || nonEmpty(attempt.sourceRevision));
// turnId is the turn started for this attempt, recorded at dispatch. Without it the attempt cannot be bound to a turn.
const hasTurnId = attempt => nonEmpty(attempt.turnId);

/**
 * deps:
 *   autoContinue   createF4AutoContinue(...) — only onCompletion(event) is used
 *   lookupAttempt  async ({threadId}) => {taskId, attemptId, sourceRevision, turnId} | null
 *                  the Thread -> Attempt record written at dispatch. Unknown thread -> null (never guessed).
 *                  turnId is the turn started for that attempt; a turn/completed for any other turn is refused.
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

    const rawStatus = readPath(message, TURN_COMPLETED_FIELDS.status);
    const status = statusOf(rawStatus);
    // No terminal status (missing, inProgress, unknown value): the outcome is unknown, so nothing is forwarded.
    if (status === null) return { status: "REJECTED", code: "STATUS_UNKNOWN", threadId };

    let attempt;
    try { attempt = await lookupAttempt({ threadId }); } catch { attempt = null; }
    if (!validAttempt(attempt)) return { status: "REJECTED", code: "UNKNOWN_THREAD", threadId };
    // Never forward a completion whose turn is not the one recorded for this attempt.
    if (!hasTurnId(attempt)) return { status: "REJECTED", code: "UNKNOWN_TURN", threadId, turnId };
    if (attempt.turnId !== turnId) return { status: "REJECTED", code: "TURN_MISMATCH", threadId, turnId };

    // RPL-543: only a FAILED completion carries its cause; SUCCEEDED never has a code.
    const failureCode = status === "FAILED" ? failureCodeOf(message, rawStatus) : null;
    const event = {
      source: "app-server",
      eventId: `${threadId}:${turnId}`,
      taskId: attempt.taskId,
      attemptId: attempt.attemptId,
      sourceRevision: attempt.sourceRevision,
      status,
      prHead: null, // not in turn/completed as far as the repo shows; the engine treats null as "no prHead"
      ...(failureCode !== null ? { code: failureCode } : {}),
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
