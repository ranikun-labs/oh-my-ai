// Pure checks only: READY is not a guarantee. The caller owns realpath, junction,
// symlink and 8.3 resolution, and TOCTOU between check and spawn. This module
// neither enforces sandboxing nor decides writer authority. attemptBoundary
// NOT_ACQUIRED/NOT_RUN means this module acquired and executed nothing.
import path from "node:path";
import { EFFORT_LEVELS } from "./model-policy.mjs";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sessionIdOf(payload) {
  return payload?.session_id ?? payload?.id;
}

// Fields that must stay identical across every session_meta of one rollout.
// A conflict means the evidence is damaged; the first observed value is kept and never replaced.
const SESSION_IDENTITY_FIELDS = {
  sessionId: payload => sessionIdOf(payload),
  modelProvider: payload => payload?.model_provider,
};

function readSessionIdentity(payload) {
  return Object.fromEntries(Object.entries(SESSION_IDENTITY_FIELDS).map(([key, read]) => [key, read(payload)]));
}

export function summarizeExecEvents(jsonlText) {
  const events = {};
  const terminals = [];
  let threadId = null;
  let usage;
  let malformed = false;
  let sawError = false;
  const order = [];
  for (const line of jsonlText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      malformed = true;
      continue;
    }
    if (!event || typeof event !== "object" || Array.isArray(event) || typeof event.type !== "string") {
      malformed = true;
      continue;
    }
    events[event.type] = (events[event.type] || 0) + 1;
    if (["thread.started", "turn.started", "turn.completed", "turn.failed"].includes(event.type)) {
      order.push(event.type);
    }
    if (event.type === "turn.failed" && (!isObject(event.error) || typeof event.error.message !== "string")) {
      malformed = true;
    }
    if (event.type === "error" && typeof event.message !== "string") malformed = true;
    // item.completed without a typed item is a broken record; it must not count as evidence of success.
    if (event.type === "item.completed" && (!isObject(event.item) || typeof event.item.type !== "string")) {
      malformed = true;
    }
    if (event.type === "error") sawError = true;
    if (event.type === "thread.started") {
      if (typeof event.thread_id !== "string") malformed = true;
      else threadId = event.thread_id;
    }
    if (event.type === "turn.completed" || event.type === "turn.failed") {
      terminals.push(event.type);
      if (event.type === "turn.completed") usage = event.usage;
    }
  }
  const terminal = order.length === 3 && order[0] === "thread.started" &&
    order[1] === "turn.started" && terminals.length === 1 &&
    !(sawError && terminals[0] === "turn.completed")
    ? terminals[0].slice(5) : "none";
  // On resume, turn.completed.usage is thread-cumulative; never sum attempts.
  return { threadId, terminal, events, usage, usageBasis: "THREAD_CUMULATIVE", malformed };
}

const required = ["input_tokens", "cached_input_tokens", "output_tokens"];
const optional = ["cache_write_input_tokens", "reasoning_output_tokens"];

export function isValidUsage(value) {
  return value != null && typeof value === "object" && !Array.isArray(value) &&
    required.every(field => Number.isSafeInteger(value[field]) && value[field] >= 0) &&
    optional.every(field => !(field in value) || (Number.isSafeInteger(value[field]) && value[field] >= 0)) &&
    value.cached_input_tokens <= value.input_tokens &&
    [...required, ...optional].some(field => value[field] > 0);
}

// Thread-cumulative values must never be summed; tokens cannot determine subscription usage deduction.
export function usageDelta(previous, current) {
  if (!isValidUsage(previous) || !isValidUsage(current)) return "UNKNOWN";
  const delta = {};
  for (const field of [...required, ...optional]) {
    if (previous[field] === undefined || current[field] === undefined) continue;
    if (current[field] < previous[field]) return "UNKNOWN";
    delta[field] = current[field] - previous[field];
  }
  delta.nonCachedInput = delta.input_tokens - delta.cached_input_tokens;
  if (delta.nonCachedInput < 0) return "UNKNOWN";
  return delta;
}

export function extractEffectiveSettings(rolloutJsonlText) {
  let context = {};
  let meta = {};
  let completedTurnId;
  let turnContextCount = 0;
  const turnIds = [];
  const completedTurnIds = [];
  const completedContexts = new Map();
  let sessionIdentity = null;
  let malformed = false;
  for (const line of rolloutJsonlText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (!event || typeof event !== "object" || Array.isArray(event) || typeof event.type !== "string") {
        malformed = true;
        continue;
      }
      if (["session_meta", "turn_context", "event_msg"].includes(event.type) && !isObject(event.payload)) {
        malformed = true;
        continue;
      }
      if (event.type === "event_msg" && typeof event.payload.type !== "string") {
        malformed = true;
        continue;
      }
      if (event.type === "session_meta" &&
          (typeof (event.payload.session_id ?? event.payload.id) !== "string" ||
           !(event.payload.session_id ?? event.payload.id))) malformed = true;
      if (event.type === "turn_context") {
        const nextContext = event.payload;
        if (completedContexts.has(nextContext.turn_id)) {
          const before = completedContexts.get(nextContext.turn_id);
          if (!before || before.model !== nextContext.model ||
              (before.effort ?? before.reasoning_effort) !== (nextContext.effort ?? nextContext.reasoning_effort) ||
              normalizeSandbox(before.sandbox_policy ?? before.sandbox) !==
                normalizeSandbox(nextContext.sandbox_policy ?? nextContext.sandbox) ||
              before.cwd !== nextContext.cwd) malformed = true;
          continue;
        }
        context = nextContext;
        if (typeof context.turn_id !== "string" || !context.turn_id) malformed = true;
        if (typeof context.turn_id !== "string" || !context.turn_id || !turnIds.includes(context.turn_id)) {
          turnIds.push(context.turn_id);
          turnContextCount++;
        }
      }
      if (event.type === "event_msg" && event.payload?.type === "task_complete") {
        completedTurnId = event.payload.turn_id ?? event.payload.turn_attribution?.turn_id;
        if (typeof completedTurnId !== "string" || !completedTurnId) malformed = true;
        completedTurnIds.push(completedTurnId);
        if (!completedContexts.has(completedTurnId)) {
          completedContexts.set(completedTurnId, context.turn_id === completedTurnId ? context : undefined);
        }
      }
      if (event.type === "session_meta") {
        // Any identity field that changes between session_meta events leaves the binding unknown.
        const next = readSessionIdentity(event.payload);
        if (sessionIdentity && Object.keys(SESSION_IDENTITY_FIELDS).some(key => sessionIdentity[key] !== next[key])) {
          malformed = true;
        }
        if (!sessionIdentity) {
          sessionIdentity = next;
          meta = event.payload ?? {};
        }
      }
    } catch {
      malformed = true;
    }
  }
  return {
    ...(malformed ? { malformed: true } : {}),
    sessionId: meta.session_id ?? meta.id,
    turnId: context.turn_id,
    completedTurnId,
    turnContextCount,
    turnIds,
    completedTurnIds,
    model: context.model ?? "UNKNOWN",
    effort: context.effort ?? context.reasoning_effort ?? "UNKNOWN",
    sandbox: context.sandbox_policy ?? context.sandbox ?? "UNKNOWN",
    cwd: context.cwd ?? "UNKNOWN",
    modelProvider: meta.model_provider ?? "UNKNOWN",
  };
}

export function normalizeSandbox(value) {
  if (typeof value === "string") return value;
  if (value && typeof value.type === "string") return value.type;
  return "UNKNOWN";
}

function normalizePath(value, platform) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  let normalized = paths.normalize(platform === "win32" ? value.replaceAll("\\", "/") : value);
  if (platform === "win32") normalized = normalized.replaceAll("\\", "/");
  if (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function evaluateExecOutcome({ requested, exitCode, timedOut, events, effective, baseline,
  platform = process.platform }) {
  const indeterminate = code => ({ status: "INDETERMINATE", code, retryAllowed: false });
  if (timedOut) return indeterminate("TIMEOUT");
  if (events?.malformed || effective?.malformed) return indeterminate("MALFORMED_OUTPUT");
  if (!events || !["completed", "failed"].includes(events.terminal)) return indeterminate("NO_TERMINAL_EVENT");
  if (typeof events.threadId !== "string" || !events.threadId ||
      typeof effective?.sessionId !== "string" || !effective.sessionId) return indeterminate("THREAD_BINDING_UNKNOWN");
  if (events.threadId !== effective.sessionId) return indeterminate("THREAD_BINDING_MISMATCH");
  if (requested.mode === "RESUME" && !Array.isArray(baseline?.turnIds)) {
    return indeterminate("BASELINE_MISSING");
  }
  const baselineTurnIds = Array.isArray(baseline?.turnIds) ? baseline.turnIds : [];
  if (baselineTurnIds.includes(effective.turnId)) return indeterminate("STALE_TURN");
  if (requested.mode === "RESUME" &&
      (!Array.isArray(effective.turnIds) ||
       baselineTurnIds.some(id => typeof id !== "string" || !id) ||
       effective.turnIds.some(id => typeof id !== "string" || !id) ||
       new Set(baselineTurnIds).size !== baselineTurnIds.length ||
       new Set(effective.turnIds).size !== effective.turnIds.length ||
       baselineTurnIds.some(id => !effective.turnIds.includes(id)) ||
       effective.turnIds.length !== baselineTurnIds.length + 1 ||
       !effective.turnIds.includes(effective.turnId))) {
    return indeterminate("TURN_COUNT_UNEXPECTED");
  }
  if (typeof effective.turnId !== "string" || !effective.turnId ||
      typeof effective.completedTurnId !== "string" || !effective.completedTurnId) {
    return indeterminate("TURN_BINDING_UNKNOWN");
  }
  if (effective.turnId !== effective.completedTurnId) return indeterminate("TURN_BINDING_MISMATCH");
  const sandbox = normalizeSandbox(effective?.sandbox);
  const settings = [effective?.model, effective?.effort, sandbox, effective?.cwd, effective?.modelProvider];
  if (settings.some(value => typeof value !== "string" || !value || value === "UNKNOWN")) {
    return indeterminate("EFFECTIVE_SETTINGS_UNKNOWN");
  }
  if (effective.model !== requested.model) return indeterminate("MODEL_MISMATCH");
  if (effective.effort !== requested.effort) return indeterminate("EFFORT_MISMATCH");
  if (sandbox !== requested.sandbox) return indeterminate("SANDBOX_MISMATCH");
  if (typeof requested.cwd !== "string" || normalizePath(effective.cwd,
    platform) !== normalizePath(requested.cwd, platform)) {
    return indeterminate("CWD_MISMATCH");
  }
  if (effective.modelProvider !== (requested.modelProvider ?? "openai")) {
    return indeterminate("MODEL_PROVIDER_MISMATCH");
  }
  if (events.terminal === "completed" && exitCode == null) return indeterminate("EXIT_UNKNOWN");
  if (events.terminal === "failed" || exitCode !== 0) return { status: "FAILED", retryAllowed: false };
  if (events.usage == null) return indeterminate("USAGE_EVIDENCE_MISSING");
  if (!isValidUsage(events.usage)) return indeterminate("USAGE_EVIDENCE_INVALID");
  return { status: "SUCCEEDED" };
}

// RPL-401: runner result -> review-receipt 관측 강도 입력. 실행 설정 증거일 뿐이며 사고량·검수 품질을 증명하지 않는다.
// ok가 아니면 호출자는 --reviewer-effort-effective 를 생략한다(effort UNKNOWN 유지). finalMessage·usage는 쓰지 않는다.
// RPL-401 바인딩: 결과가 검수 대상(repo·pr·headSha·reviewerId)과 같은 검수의 것인지 확인한다.
// 서명 없는 로컬 JSON이라 실수로 다른 PR·HEAD 결과를 재사용하는 것만 막는다. 의도적 위조는 막지 못한다.
export function receiptEffortFromRunnerResult(result, { expectedModel, expectedEffort, expectedRepo, expectedPr,
  expectedSha, expectedReviewerId } = {}) {
  const fail = code => ({ ok: false, code });
  if (!isObject(result)) return fail("RESULT_INVALID");
  if (typeof expectedModel !== "string" || !expectedModel || typeof expectedEffort !== "string" ||
      !EFFORT_LEVELS.includes(expectedEffort)) return fail("EXPECTED_INVALID");
  if (typeof expectedRepo !== "string" || !expectedRepo || !Number.isInteger(expectedPr) || expectedPr < 1 ||
      typeof expectedSha !== "string" || !expectedSha || typeof expectedReviewerId !== "string" || !expectedReviewerId) {
    return fail("EXPECTED_INVALID");
  }
  if (result.status !== "SUCCEEDED") return fail("NOT_SUCCEEDED");
  const effective = result.effective;
  if (!isObject(effective)) return fail("EFFECTIVE_MISSING");
  if (effective.model !== expectedModel) return fail("MODEL_MISMATCH");
  if (effective.effort !== expectedEffort) return fail("EFFORT_MISMATCH");
  const isText = value => typeof value === "string" && value.length > 0;
  if (!isText(result.threadId)) return fail("THREAD_ID_MISSING");
  if (!isText(result.turnId)) return fail("TURN_ID_MISSING");
  if (result.processTreeExitConfirmed !== true) return fail("PROCESS_TREE_UNCONFIRMED");
  // 바인딩은 마지막에 본다. 실행 자체가 실패한 결과의 코드는 그대로 보이게 하기 위해서다.
  // BINDING_MISSING(바인딩 자체가 없음)만 UNKNOWN 으로 남긴다. 형식이 틀린 바인딩(BINDING_MALFORMED)과
  // 값이 다른 바인딩(BINDING_MISMATCH)은 호출자가 사용법 오류로 거부해야 한다(영수증을 저장하지 않는다).
  const binding = result.reviewBinding;
  if (binding === undefined) return fail("BINDING_MISSING");
  if (!isObject(binding)) return fail("BINDING_MALFORMED");
  const wellFormed = typeof binding.repo === "string" && binding.repo !== "" &&
    Number.isInteger(binding.pr) && binding.pr >= 1 &&
    typeof binding.headSha === "string" && binding.headSha !== "" &&
    typeof binding.reviewerId === "string" && binding.reviewerId !== "";
  if (!wellFormed) return fail("BINDING_MALFORMED");
  if (binding.repo !== expectedRepo || binding.pr !== expectedPr || binding.headSha !== expectedSha ||
      binding.reviewerId !== expectedReviewerId) return fail("BINDING_MISMATCH");
  return {
    ok: true,
    provider: "codex",
    model: effective.model,
    effortRequested: expectedEffort,
    effortEffective: effective.effort,
    threadId: result.threadId,
    turnId: result.turnId,
    repo: binding.repo,
    pr: binding.pr,
    sha: binding.headSha,
    reviewerId: binding.reviewerId,
  };
}
