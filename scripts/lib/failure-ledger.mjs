// 반복 실패 장부 (RPL-534). 계약: docs/contracts/f4-execution-capability.md "반복 실패 장부".
//
// 같은 작업(scope)에서 같은 근본 원인(invariant_key)이 다시 실패하면 정지 판정을 내리기 위해
// 실패 이력을 기록한다. 판정은 decideTwoFailureStop을 그대로 호출한다(새 판정기 없음).
// 저장은 user-local 상태 루트의 worktree별 파일이며, 쓰기는 withPhysicalStateLock 아래에서만 한다.
// 이벤트는 수정·삭제하지 않는다(append-only 논리). 물리 파일은 락 아래에서 원자적으로 다시 쓴다.
import {
  decideTwoFailureStop,
} from "./f4-execution-capability.mjs";
import {
  publishUserLocalStateAtomically,
  readUserLocalState,
  resolveUserLocalStateLocation,
  withPhysicalStateLock,
} from "./user-local-state.mjs";

export const LEDGER_FILE = "diagnostics/failure-ledger.json";
export const LEDGER_VERSION = 1;
export const MAX_EVENTS_PER_SCOPE = 200;

const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const INVARIANT_KEY_PATTERN = /^[a-z0-9:_-]{1,128}$/;
const CLASS_PATTERN = /^[a-z][a-z_]{0,31}$/;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const SOURCES = new Set(["writer", "review", "ci"]);
// 비밀처럼 보이는 문자열은 저장하지 않는다. 자유 텍스트는 길이 상한과 한 줄 규칙도 적용한다.
const SENSITIVE_PATTERN = /(password|passwd|secret|api[_-]?key|authorization)\s*[:=]|bearer\s+[A-Za-z0-9._-]{8,}|-----BEGIN|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}/i;

export class FailureLedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FailureLedgerError";
    this.code = code;
  }
}

function fail(code, message) {
  return new FailureLedgerError(code, message);
}

function optionalOneLine(name, value, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw fail("field_invalid", `${name} must be a string`);
  const text = value.trim();
  if (text === "") return null;
  if (text.length > maxLength || /[\r\n\0]/.test(text)) {
    throw fail("field_invalid", `${name} must be one line of at most ${maxLength} characters`);
  }
  if (SENSITIVE_PATTERN.test(text)) {
    throw fail("sensitive_text_rejected", `${name} looks like a secret and is not stored`);
  }
  return text;
}

function requiredOneLine(name, value, maxLength) {
  const text = optionalOneLine(name, value, maxLength);
  if (text === null) throw fail("field_required", `${name} is required`);
  return text;
}

function validateScope(scope) {
  if (typeof scope !== "string" || !SCOPE_PATTERN.test(scope)) {
    throw fail("scope_invalid", "scope must be a task id or Jira key (letters, digits, . _ : / -)");
  }
  return scope;
}

// 누락은 null(UNKNOWN 처리 대상), 형식 위반은 예외다. 누락을 STOP으로 바꾸지 않는다.
function readInvariantKey(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !INVARIANT_KEY_PATTERN.test(value)) {
    throw fail("invariant_key_invalid", "invariant_key must use lowercase letters, digits, ':', '-', '_' (max 128)");
  }
  return value;
}

function requireInvariantKey(value) {
  const key = readInvariantKey(value);
  if (key === null) throw fail("invariant_key_missing", "invariant_key is required for an approach change");
  return key;
}

function readSource(value) {
  if (!SOURCES.has(value)) throw fail("source_invalid", "source must be one of writer, review, ci");
  return value;
}

function readHeadSha(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw fail("head_sha_invalid", "head_sha must be a 7-64 character lowercase hex SHA");
  }
  return value;
}

function readClass(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !CLASS_PATTERN.test(value)) {
    throw fail("class_invalid", "class must be lowercase letters and underscores (max 32)");
  }
  return value;
}

function loadState(location) {
  const text = readUserLocalState(location);
  if (text === null) return { version: LEDGER_VERSION, events: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 손상된 장부를 빈 장부로 덮어쓰면 정지 이력이 사라진다. 실패 닫힘(fail closed)으로 멈춘다.
    throw fail("ledger_corrupt", "the failure ledger is not valid JSON; it was not modified");
  }
  if (!parsed || parsed.version !== LEDGER_VERSION || !Array.isArray(parsed.events)) {
    throw fail("ledger_corrupt", "the failure ledger has an unexpected shape; it was not modified");
  }
  return parsed;
}

function locate(cwd, options) {
  return resolveUserLocalStateLocation(cwd, LEDGER_FILE, {
    env: options.env,
    stateRootOverride: options.stateRootOverride,
  });
}

// scope의 마지막 clear 이후, 같은 key의 마지막 approach-change 이후 실패만 센다.
function countWindow(events, scope, key) {
  const scoped = events.filter(event => event.scope === scope);
  let clearIndex = -1;
  scoped.forEach((event, index) => {
    if (event.kind === "clear") clearIndex = index;
  });
  const afterClear = scoped.slice(clearIndex + 1);
  const changes = afterClear.filter(event => event.kind === "approach_change" && event.invariant_key === key);
  const lastChange = changes.length > 0 ? changes[changes.length - 1] : null;
  const startIndex = lastChange ? afterClear.indexOf(lastChange) + 1 : 0;
  const failures = afterClear
    .slice(startIndex)
    .filter(event => event.kind === "failure" && event.invariant_key === key);
  return { failures, lastChange };
}

function decide(events, scope, key) {
  const { failures, lastChange } = countWindow(events, scope, key);
  const evidence = failures.map(event => ({
    seq: event.seq,
    ts: event.ts,
    source: event.source,
    strategy: event.strategy,
    head_sha: event.head_sha ?? null,
  }));
  const approachChange = lastChange
    ? {
        seq: lastChange.seq,
        ts: lastChange.ts,
        by: lastChange.by,
        reason: lastChange.reason,
        new_strategy: lastChange.new_strategy,
        ref: lastChange.ref,
      }
    : null;
  if (failures.length === 0) {
    return {
      status: "ALLOW",
      code: "NO_FAILURE_RECORDED",
      scope,
      invariant_key: key,
      occurrences: 0,
      evidence,
      approach_change: approachChange,
    };
  }
  // 마지막 실패를 "지금 실패"로 보고, 그 이전 실패를 이력으로 넘긴다.
  const latest = failures[failures.length - 1];
  const decided = decideTwoFailureStop({
    failure: { invariant_key: key },
    previous_failures: failures.slice(0, -1).map(event => ({ invariant_key: event.invariant_key })),
  });
  let status = decided.status;
  let code = decided.code;
  if (status === "STOP" && lastChange) {
    // 새 전략에서도 같은 원인이 다시 나면 재시도 대신 독립 설계 재검토로 올린다.
    status = "CHECKPOINT";
    code = "STRATEGY_REPEATED_CHECKPOINT";
  }
  return {
    status,
    code,
    scope,
    invariant_key: key,
    occurrences: decided.occurrences,
    latest_seq: latest.seq,
    evidence,
    approach_change: approachChange,
  };
}

function unknownResult(scope, key) {
  return {
    status: "UNKNOWN",
    code: "INVARIANT_KEY_MISSING",
    scope,
    invariant_key: null,
    occurrences: null,
    evidence: [],
    approach_change: null,
    recorded: false,
  };
}

function appendEvent(location, scope, event) {
  return withPhysicalStateLock(location, () => {
    const state = loadState(location);
    const scopedCount = state.events.filter(item => item.scope === scope).length;
    if (scopedCount >= MAX_EVENTS_PER_SCOPE) {
      throw fail("scope_entry_limit", `the scope already has ${MAX_EVENTS_PER_SCOPE} ledger events`);
    }
    const stored = { seq: state.events.length + 1, ...event };
    state.events.push(stored);
    publishUserLocalStateAtomically(location, `${JSON.stringify(state, null, 2)}\n`);
    return { stored, state };
  });
}

/**
 * 실패 1건을 기록하고 판정을 돌려준다. invariant_key가 없으면 저장하지 않고 UNKNOWN을 돌려준다.
 */
export function recordFailure(cwd, input = {}, options = {}) {
  const scope = validateScope(input.scope);
  // 키 누락은 다른 필드 검증보다 먼저 UNKNOWN으로 끝낸다. 저장하지 않는다.
  const key = readInvariantKey(input.invariantKey);
  if (key === null) return unknownResult(scope, key);
  const source = readSource(input.source);
  const strategy = requiredOneLine("strategy", input.strategy, 300);
  const headSha = readHeadSha(input.headSha);
  const cls = readClass(input.class);

  const location = locate(cwd, options);
  const at = new Date().toISOString();
  const { state } = appendEvent(location, scope, {
    kind: "failure",
    ts: at,
    scope,
    invariant_key: key,
    source,
    class: cls,
    strategy,
    head_sha: headSha,
  });
  const result = decide(state.events, scope, key);
  return { ...result, recorded: true };
}

/** 저장된 장부에서 scope와 key의 최신 실패를 판정한다. 기록은 하지 않는다. */
export function evaluateFailure(cwd, input = {}, options = {}) {
  const scope = validateScope(input.scope);
  const key = readInvariantKey(input.invariantKey);
  if (key === null) return unknownResult(scope, key);
  const location = locate(cwd, options);
  return withPhysicalStateLock(location, () => decide(loadState(location).events, scope, key));
}

/** 전략을 바꿨음을 감사 기록으로 남긴다. 이후 같은 key의 카운트는 새 전략 기준으로 다시 센다. */
export function recordApproachChange(cwd, input = {}, options = {}) {
  const scope = validateScope(input.scope);
  const key = requireInvariantKey(input.invariantKey);
  const by = requiredOneLine("by", input.by, 64);
  const reason = requiredOneLine("reason", input.reason, 300);
  const newStrategy = requiredOneLine("new_strategy", input.newStrategy, 300);
  const ref = requiredOneLine("ref", input.ref, 300);
  const location = locate(cwd, options);
  const { stored } = appendEvent(location, scope, {
    kind: "approach_change",
    ts: new Date().toISOString(),
    scope,
    invariant_key: key,
    by,
    reason,
    new_strategy: newStrategy,
    ref,
  });
  return { status: "RECORDED", kind: "approach_change", seq: stored.seq, scope, invariant_key: key };
}

/** scope의 장부를 비운 것으로 표시한다. 기존 이벤트는 지우지 않고 감사 기록을 추가한다. */
export function recordClear(cwd, input = {}, options = {}) {
  const scope = validateScope(input.scope);
  const by = requiredOneLine("by", input.by, 64);
  const reason = requiredOneLine("reason", input.reason, 300);
  const location = locate(cwd, options);
  const { stored } = appendEvent(location, scope, {
    kind: "clear",
    ts: new Date().toISOString(),
    scope,
    by,
    reason,
  });
  return { status: "CLEARED", kind: "clear", seq: stored.seq, scope };
}
