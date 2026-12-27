// 반복 실패 장부 (RPL-534). 계약: docs/contracts/f4-execution-capability.md "반복 실패 장부".
//
// 같은 작업(scope)에서 같은 근본 원인(invariant_key)이 다시 실패하면 정지 판정을 내리기 위해
// 실패 이력을 기록한다. 판정은 decideTwoFailureStop을 그대로 호출한다(새 판정기 없음).
// 저장은 user-local 상태 루트의 worktree별 파일이며, 쓰기는 withPhysicalStateLock 아래에서만 한다.
// 이벤트는 수정·삭제하지 않는다(append-only 논리). 물리 파일은 락 아래에서 원자적으로 다시 쓴다.
// 읽을 때마다 모든 이벤트를 검증한다. 하나라도 어긋나면 덮어쓰지 않고 손상으로 멈춘다(fail closed).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  decideRepeatFailure,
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

// Jira 키는 대문자 그대로 쓴다. 그 밖의 scope는 소문자로 정규화한다.
// 소문자 Jira 형태(예: rpl-534)와 task-12 같은 형태는 Jira 키로 보고 거부한다(계약 문서 참조).
const JIRA_SCOPE_PATTERN = /^[A-Z][A-Z0-9]+-[0-9]+$/;
const JIRA_SHAPED_ANY_CASE_PATTERN = /^[a-z][a-z0-9]+-[0-9]+$/i;
const TASK_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,127}$/;
const INVARIANT_KEY_PATTERN = /^[a-z0-9:_-]{1,128}$/;
// 검수 지적 번호(라운드마다 새로 붙는 이름). ':'로 나눈 조각 단위로 본다. F-번호는 뒤에 설명이 붙어도 번호로 본다.
// 이 저장소 검수가 쓰는 M·B·N·P 번호는 조각 전체가 번호일 때만 본다(n-1-query, p-256 같은 정상 키를 막지 않는다).
const FINDING_ID_KEY_PATTERN = /^finding:|(?:^|:)(?:finding[-_]?\d+|f[-_]\d+)(?:$|[:_-])|(?:^|:)[bmnp][-_]\d{1,2}(?:$|:)/;
// 하이픈 없이 붙여 쓴 번호(f07, m01, b2). 조각 전체가 번호일 때만 본다(f16-overflow, b64-decode는 원인 이름이다).
// 0으로 시작하면 어느 조각에 있어도 번호다. 그 밖에는 키 전체가 번호이거나 앞이 검수·심각도 이름뿐일 때만 번호로 본다
// (crypto:b64, latency:p99는 앞 조각이 원인을 설명하므로 허용한다). b·m·n·p는 두 자리까지라 p256도 허용한다.
const COMPACT_FINDING_ID_KEY_PATTERN = /(?:^|:)(?:f0\d{1,2}|[bmnp]0\d)(?:$|:)|^(?:(?:review|auto-review|blocker|major|minor|nit|note):)*(?:f\d{1,3}|[bmnp]\d{1,2})$/;
const CLASS_PATTERN = /^[a-z][a-z_]{0,31}$/;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const SOURCES = new Set(["writer", "review", "ci"]);
const KINDS = new Set(["failure", "approach_change", "clear"]);
// 저장 대상 필드 목록. 이 밖의 필드가 있으면 손상으로 본다.
const EVENT_FIELDS = {
  failure: ["seq", "ts", "scope", "kind", "invariant_key", "source", "class", "strategy", "head_sha"],
  approach_change: ["seq", "ts", "scope", "kind", "invariant_key", "by", "reason", "new_strategy", "ref"],
  clear: ["seq", "ts", "scope", "kind", "by", "reason"],
};
// RPL-534 사례 5: 출시 차단 표식은 표식이 있을 때만 저장한다(없으면 필드가 없다). 이전 기록과 호환하려고 선택 필드다.
// 읽기 측은 값이 정확히 true인 경우만 허용한다.
const OPTIONAL_EVENT_FIELDS = {
  failure: ["release_blocker"],
};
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

// scope 정규화 계약: 대문자 Jira 키는 그대로, 그 밖의 형식은 소문자로 바꾼 뒤 허용 문자만 받는다.
function normalizeScope(scope) {
  if (typeof scope !== "string") {
    throw fail("scope_invalid", "scope must be a string");
  }
  const text = scope.trim();
  if (JIRA_SCOPE_PATTERN.test(text)) return text;
  if (JIRA_SHAPED_ANY_CASE_PATTERN.test(text)) {
    throw fail("scope_invalid", "Jira 형태 scope는 대문자로 입력해야 합니다(예: RPL-534)");
  }
  const lowered = text.toLowerCase();
  if (!TASK_SCOPE_PATTERN.test(lowered)) {
    throw fail("scope_invalid", "scope must be a Jira key (e.g. RPL-534) or a task id (letters, digits, . _ : / -)");
  }
  return lowered;
}

// 누락은 null(UNKNOWN 처리 대상), 형식 위반은 예외다. 누락을 STOP으로 바꾸지 않는다.
function readInvariantKey(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !INVARIANT_KEY_PATTERN.test(value)) {
    throw fail("invariant_key_invalid", "invariant_key must use lowercase letters, digits, ':', '-', '_' (max 128)");
  }
  return value;
}

// RPL-534: 지적 번호를 원인 키로 쓰면 같은 원인이 매번 새 원인으로 세어져 반복 정지가 작동하지 않는다.
// 새 검수 기록에만 적용한다. 저장된 옛 기록의 읽기 검증(validateStoredEvents)은 이 함수를 부르지 않는다.
// 예외: 출시 차단 표식은 반복 횟수와 무관하게 즉시 멈추므로 거부하지 않고 저장하며, 경고 문구만 돌려준다.
function checkFindingIdKey(source, key, releaseBlocker) {
  if (source !== "review") return null;
  if (!FINDING_ID_KEY_PATTERN.test(key) && !COMPACT_FINDING_ID_KEY_PATTERN.test(key)) return null;
  const reason = `검수 지적 번호(${key})는 라운드마다 바뀌어 원인 키로 쓸 수 없습니다.`;
  const guide = "깨진 불변조건을 가리키는 안정적인 키를 쓰세요(예: review:major:scope-gate). 지적 번호는 strategy에 적습니다.";
  if (releaseBlocker === true) return `${reason} 출시 차단이라 그대로 기록했습니다. 다음 기록부터 ${guide}`;
  throw fail("invariant_key_unstable", `${reason} 이 실패는 아직 기록되지 않았습니다. 다시 기록할 때 ${guide}`);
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

function normalizeStrategy(text) {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function corrupt(detail) {
  return fail("ledger_corrupt", `the failure ledger is invalid (${detail}); it was not modified. Owner 수동 복구 절차 필요`);
}

// 이벤트 하나하나를 검증한다. 하나라도 어긋나면 판정에 쓰지 않고 멈춘다.
function validateStoredEvents(events) {
  events.forEach((event, index) => {
    const label = `event ${index + 1}`;
    if (event === null || typeof event !== "object" || Array.isArray(event)) {
      throw corrupt(`${label} is not an object`);
    }
    if (!KINDS.has(event.kind)) throw corrupt(`${label} has an unknown kind`);
    const allowed = EVENT_FIELDS[event.kind];
    const optional = OPTIONAL_EVENT_FIELDS[event.kind] ?? [];
    const keys = Object.keys(event);
    if (allowed.some(key => !keys.includes(key))
      || keys.some(key => !allowed.includes(key) && !optional.includes(key))) {
      throw corrupt(`${label} has unexpected fields`);
    }
    if ("release_blocker" in event && event.release_blocker !== true) {
      throw corrupt(`${label} has an invalid release_blocker`);
    }
    if (event.seq !== index + 1) throw corrupt(`${label} has a non-sequential seq`);
    if (typeof event.ts !== "string" || Number.isNaN(Date.parse(event.ts))) throw corrupt(`${label} has an invalid ts`);
    try {
      if (normalizeScope(event.scope) !== event.scope) throw new Error("not canonical");
    } catch {
      throw corrupt(`${label} has an invalid scope`);
    }
    // 읽기 검증은 쓰기 검증 함수를 그대로 재사용한다. 반환값이 저장값과 다르면(정규화·누락 포함) 손상이다.
    // 정규식에 조건을 덧붙이지 않는다. 비문자열(배열·숫자)은 각 쓰기 함수가 거부하고, 여기서 손상으로 바꾼다.
    if (event.kind === "failure") {
      checkStoredField(label, "invariant_key", event.invariant_key, requireInvariantKey);
      checkStoredField(label, "source", event.source, readSource);
      checkStoredField(label, "strategy", event.strategy, value => requiredOneLine("strategy", value, 300));
      checkStoredField(label, "class", event.class, readClass);
      checkStoredField(label, "head_sha", event.head_sha, readHeadSha);
    } else if (event.kind === "approach_change") {
      checkStoredField(label, "invariant_key", event.invariant_key, requireInvariantKey);
      checkStoredField(label, "by", event.by, value => requiredOneLine("by", value, 64));
      checkStoredField(label, "reason", event.reason, value => requiredOneLine("reason", value, 300));
      checkStoredField(label, "new_strategy", event.new_strategy, value => requiredOneLine("new_strategy", value, 300));
      checkStoredField(label, "ref", event.ref, value => requiredOneLine("ref", value, 300));
    } else {
      // 이전 형식의 clear 이벤트는 읽기만 호환한다. 새 clear 기록은 recordClear가 거부한다.
      checkStoredField(label, "by", event.by, value => requiredOneLine("by", value, 64));
      checkStoredField(label, "reason", event.reason, value => requiredOneLine("reason", value, 300));
    }
  });
}

// 저장된 값을 쓰기 검증 함수에 통과시킨다. 예외가 나거나 반환값이 저장값과 다르면 손상이다.
function checkStoredField(label, field, stored, validate) {
  let normalized;
  try {
    normalized = validate(stored);
  } catch {
    throw corrupt(`${label} has an invalid ${field}`);
  }
  if (normalized !== stored) throw corrupt(`${label} has an invalid ${field}`);
}

function loadState(location) {
  const text = readUserLocalState(location);
  if (text === null) return { version: LEDGER_VERSION, events: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 손상된 장부를 빈 장부로 덮어쓰면 정지 이력이 사라진다. 실패 닫힘(fail closed)으로 멈춘다.
    throw corrupt("not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== LEDGER_VERSION || !Array.isArray(parsed.events)) {
    throw corrupt("unexpected top-level shape");
  }
  if (Object.keys(parsed).some(key => key !== "version" && key !== "events")) {
    throw corrupt("unexpected top-level fields");
  }
  validateStoredEvents(parsed.events);
  return parsed;
}

function locate(cwd, options) {
  return resolveUserLocalStateLocation(cwd, LEDGER_FILE, {
    env: options.env,
    stateRootOverride: options.stateRootOverride,
  });
}

// scope의 마지막 clear 이후, 같은 key의 마지막 approach-change 이후 실패만 센다.
// clear 기록은 더 이상 만들지 않는다(recordClear는 거부). 이전 형식이 남아 있을 때만 읽는다.
function countWindow(events, scope, key) {
  const scoped = orderForDecision(events.filter(event => event.scope === scope), key);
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

// 같은 scope·key에서 지금까지 시도했거나 승인된 전략 전체(정규화). 전략 중복 판정에 쓴다.
function historicalStrategies(events, scope, key) {
  const seen = new Set();
  for (const event of events) {
    if (event.scope !== scope || event.invariant_key !== key) continue;
    if (event.kind === "failure") seen.add(normalizeStrategy(event.strategy));
    if (event.kind === "approach_change") seen.add(normalizeStrategy(event.new_strategy));
  }
  return seen;
}

function decideByWindow(events, scope, key) {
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

// guard는 같은 락 안에서 기록 직전에 실행된다. 판정과 기록 사이에 다른 프로세스가 끼어들지 못한다.
function appendEvent(location, scope, event, guard, options) {
  return withPhysicalStateLock(location, () => {
    const { state, events } = loadLedgers(location, options);
    if (guard) guard(events);
    const scopedCount = state.events.filter(item => item.scope === scope).length;
    if (scopedCount >= MAX_EVENTS_PER_SCOPE) {
      // 자동 삭제하지 않는다. 기존 기록은 그대로 보존하고 Owner 수동 복구로만 넘긴다.
      throw fail(
        "scope_entry_limit",
        `CRITICAL: scope 장부가 상한(${MAX_EVENTS_PER_SCOPE}건)에 도달해 새 기록을 막았습니다. 기존 기록은 보존됩니다(자동 삭제 없음). Owner 수동 복구 절차 필요(계약 문서 "반복 실패 장부").`,
      );
    }
    const stored = { seq: state.events.length + 1, ...event, ts: timestampAfterLegacy(events, event) };
    state.events.push(stored);
    publishUserLocalStateAtomically(location, `${JSON.stringify(state, null, 2)}\n`);
    return { stored, events: [...events, stored] };
  });
}

/**
 * 실패 1건을 기록하고 판정을 돌려준다. invariant_key가 없으면 저장하지 않고 UNKNOWN을 돌려준다.
 */
export function recordFailure(cwd, input = {}, options = {}) {
  const scope = normalizeScope(input.scope);
  // 키 누락은 다른 필드 검증보다 먼저 UNKNOWN으로 끝낸다. 저장하지 않는다.
  const key = readInvariantKey(input.invariantKey);
  if (key === null) return unknownResult(scope, key);
  const source = readSource(input.source);
  const warning = checkFindingIdKey(source, key, input.releaseBlocker);
  const strategy = requiredOneLine("strategy", input.strategy, 300);
  const headSha = readHeadSha(input.headSha);
  const cls = readClass(input.class);
  if (input.releaseBlocker !== undefined && typeof input.releaseBlocker !== "boolean") {
    throw fail("field_invalid", "releaseBlocker must be a boolean");
  }

  const location = locate(cwd, options);
  const at = new Date().toISOString();
  const { events } = appendEvent(location, scope, {
    kind: "failure",
    ts: at,
    scope,
    invariant_key: key,
    source,
    class: cls,
    strategy,
    head_sha: headSha,
    ...(input.releaseBlocker === true ? { release_blocker: true } : {}),
  }, null, options);
  const result = decide(events, scope, key);
  if (input.releaseBlocker === true) {
    // RPL-534 사례 5: 출시 차단 표식이 달린 기록은 판정과 무관하게 즉시 STOP(RELEASE_BLOCKER)으로 보고한다.
    return { ...result, status: "STOP", code: "RELEASE_BLOCKER", release_blocker: true, recorded: true,
      ...(warning ? { warning } : {}) };
  }
  return { ...result, recorded: true };
}

function evidenceOf(event) {
  return {
    seq: event.seq,
    ts: event.ts,
    source: event.source,
    strategy: event.strategy,
    head_sha: event.head_sha ?? null,
  };
}

/**
 * RPL-534 사례 5: scope에 출시 차단 표식(release_blocker)이 남았는지 본다. 읽기만 한다.
 * 키와 무관하게 scope 전체를 본다. 차단이 기록되면 자동 진행은 키와 상관없이 멈춘다.
 */
export function checkReleaseBlocker(cwd, input = {}, options = {}) {
  const scope = normalizeScope(input.scope);
  const location = locate(cwd, options);
  return withPhysicalStateLock(location, () => {
    const events = loadLedgers(location, options).events;
    return releaseBlockerOf(events, scope) ?? { status: "ALLOW", code: "NO_RELEASE_BLOCKER", scope,
      invariant_key: null, occurrences: 0, evidence: [], approach_change: null };
  });
}

// RPL-534 사례 6: scope에 release_blocker 실패가 있으면 STOP/RELEASE_BLOCKER 판정을, 없으면 null을 돌려준다.
// approach-change를 보지 않는다(표식은 approach-change로 풀리지 않는다). 읽기 전용 순수 함수.
function releaseBlockerOf(events, scope) {
  const blockers = events.filter(event => event.scope === scope && event.kind === "failure"
    && event.release_blocker === true);
  if (blockers.length === 0) return null;
  const key = blockers[blockers.length - 1].invariant_key;
  const failures = events.filter(event => event.scope === scope && event.kind === "failure"
    && event.invariant_key === key);
  return { status: "STOP", code: "RELEASE_BLOCKER", scope, invariant_key: key, occurrences: failures.length,
    evidence: failures.map(evidenceOf), approach_change: null, retry_allowed: false };
}

/**
 * RPL-542: 저장소 단위 장부 anchor. 같은 저장소의 모든 linked worktree는 main worktree 루트로 묶인다
 * (git-common-dir의 부모). 그래서 기록·게이트·Resume·worktree 변경이 같은 장부를 본다.
 * common dir가 `<main>/.git` 형태가 아니면(bare, 별도 git dir) 안전하게 정할 수 없으므로 실패 닫힘이다.
 * 주의: main worktree 디렉터리를 옮기면 anchor가 바뀌어 기존 기록을 못 본다(알려진 한계, 계약 문서 참조).
 */
export function resolveLedgerAnchor(worktreeCwd) {
  if (typeof worktreeCwd !== "string" || worktreeCwd === "" || !path.isAbsolute(worktreeCwd)) {
    throw fail("ledger_anchor_unavailable", "an absolute worktree path is required to resolve the failure ledger anchor");
  }
  const result = spawnSync("git", ["rev-parse", "--git-common-dir"],
    { cwd: worktreeCwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const output = String(result.stdout || "").trim();
  if (result.error || result.status !== 0 || output === "") {
    throw fail("ledger_anchor_unavailable", "the failure ledger anchor cannot be resolved: not a Git worktree");
  }
  const commonDir = fs.realpathSync(path.resolve(worktreeCwd, output));
  if (path.basename(commonDir) !== ".git") {
    throw fail("ledger_anchor_unavailable", "the Git common dir is not <main worktree>/.git; the failure ledger anchor is unsafe");
  }
  return fs.realpathSync(path.dirname(commonDir));
}

/**
 * RPL-542 게이트: cwd 장부에서 scope의 모든 invariant key 중 가장 강한 판정을 돌려준다. 읽기만 한다.
 * STOP 또는 CHECKPOINT가 하나도 없으면 ALLOW다. 읽기 오류(ledger_corrupt 포함)는 throw하므로 호출자가 막는다.
 */
export function evaluateScopeFailures(cwd, input = {}, options = {}) {
  const scope = normalizeScope(input.scope);
  const location = locate(cwd, options);
  return withPhysicalStateLock(location, () => {
    const events = loadLedgers(location, options).events;
    const keys = [...new Set(events
      .filter(event => event.scope === scope && event.kind === "failure")
      .map(event => event.invariant_key))];
    let worst = null;
    for (const key of keys) {
      const decision = decide(events, scope, key);
      if (decision.status === "CHECKPOINT" || (decision.status === "STOP" && worst === null)) {
        worst = decision;
      }
    }
    if (worst?.status === "CHECKPOINT") return worst;
    // RPL-534 사례 6: 출시 차단 표식은 key별 판정과 approach-change와 무관하게 scope 전체를 STOP으로 막는다.
    // 그래서 STOP 판정 중 가장 먼저 본다. CHECKPOINT는 위에서 이미 우선 반환한다.
    const releaseBlocker = releaseBlockerOf(events, scope);
    if (releaseBlocker) return releaseBlocker;
    return worst ?? { status: "ALLOW", code: "NO_ACTIVE_STOP", scope, invariant_key: null, occurrences: 0,
      evidence: [], approach_change: null };
  });
}

// RPL-534 (a): 같은 코드 tree로 재시도하는지 장부에서 판정한다. 기록하지 않는다.
// 최신 실패의 head_sha(실패가 난 tree)와 다음 시도의 candidateHeadSha를 f4-execution-capability의
// decideRepeatFailure에 넘긴다. 같은 tree(SAME_CODE_TREE)나 tree를 알 수 없는 경우(CODE_TREE_UNKNOWN)는 STOP,
// 그 밖에는 기존 반복 횟수 판정(decide)을 그대로 따른다.
const NO_CLAIM_NO_DISPATCH = Object.freeze({ claim_status: "NOT_ACQUIRED", dispatch_status: "NOT_RUN" });

export function checkCodeRetry(cwd, input = {}, options = {}) {
  const scope = normalizeScope(input.scope);
  const key = readInvariantKey(input.invariantKey);
  if (key === null) return unknownResult(scope, key);
  const candidateHeadSha = readHeadSha(input.candidateHeadSha);
  const location = locate(cwd, options);
  return withPhysicalStateLock(location, () => {
    const events = loadLedgers(location, options).events;
    const failures = events.filter(event => event.scope === scope && event.kind === "failure"
      && event.invariant_key === key);
    if (failures.length === 0) {
      return { status: "ALLOW", code: "FIRST_ATTEMPT", scope, invariant_key: key, occurrences: 0,
        retry_allowed: true, evidence: [], approach_change: null };
    }
    // RPL-534 사례 5: 같은 키에 출시 차단 표식이 있으면 tree가 달라도 재시도하지 않는다(가장 먼저 판정).
    if (failures.some(event => event.release_blocker === true)) {
      return { status: "STOP", code: "RELEASE_BLOCKER", scope, invariant_key: key, occurrences: failures.length,
        retry_allowed: false, evidence: failures.map(evidenceOf), approach_change: null };
    }
    const latest = failures[failures.length - 1];
    const tree = decideRepeatFailure({
      attempt_boundary: NO_CLAIM_NO_DISPATCH,
      failure: { class: "code", failure_fingerprint: latest.strategy, invariant_key: key, tree_sha: latest.head_sha },
      candidate: { tree_sha: candidateHeadSha },
      previous_failures: [],
    });
    if (tree.code === "SAME_CODE_TREE" || tree.code === "CODE_TREE_UNKNOWN") {
      return { status: "STOP", code: tree.code, scope, invariant_key: key, occurrences: failures.length,
        retry_allowed: false, evidence: [], approach_change: null };
    }
    const decision = decide(events, scope, key);
    return { ...decision, retry_allowed: decision.status === "ALLOW" };
  });
}

/** 저장된 장부에서 scope와 key의 최신 실패를 판정한다. 기록은 하지 않는다. */
export function evaluateFailure(cwd, input = {}, options = {}) {
  const scope = normalizeScope(input.scope);
  const key = readInvariantKey(input.invariantKey);
  if (key === null) return unknownResult(scope, key);
  const location = locate(cwd, options);
  return withPhysicalStateLock(location, () => decide(loadLedgers(location, options).events, scope, key));
}

/**
 * 전략 변경을 감사 기록으로 남긴다. 두 가지는 거부한다(fail closed).
 * - 현재 판정이 CHECKPOINT: 독립 설계 재검토 상태이므로 전략 변경으로 풀 수 없다.
 * - new_strategy가 이전에 시도·승인한 전략과 같다(정규화 비교).
 */
export function recordApproachChange(cwd, input = {}, options = {}) {
  const scope = normalizeScope(input.scope);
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
  }, events => {
    const current = decide(events, scope, key);
    if (current.status === "CHECKPOINT") {
      throw fail(
        "approach_change_checkpoint_active",
        "CHECKPOINT 상태입니다. 전략 변경으로 해제할 수 없습니다. Owner 수동 복구 절차 필요(계약 문서 참조).",
      );
    }
    if (historicalStrategies(events, scope, key).has(normalizeStrategy(newStrategy))) {
      throw fail(
        "approach_change_duplicate_strategy",
        "new_strategy가 이전에 시도하거나 승인한 전략과 같습니다. 다른 전략을 쓰세요.",
      );
    }
  }, options);
  return { status: "RECORDED", kind: "approach_change", seq: stored.seq, scope, invariant_key: key };
}

/**
 * clear는 거부한다. 신뢰된 승인 경로가 없어서 by 문자열은 권한 증거가 될 수 없다.
 * 장부 복구는 Owner가 계약 문서의 수동 절차로만 한다(AI 실행 금지).
 */
// 이미 시도한 수정 전략 목록(중복 제거). 근거가 없으면 UNKNOWN.
function priorStrategies(evidence) {
  const unique = [...new Set(evidence.map(item => item.strategy))];
  return unique.length > 0 ? unique.join(" / ") : "UNKNOWN";
}

/**
 * RPL-534 크리티컬 보고 본문. CLI와 F4 드라이버가 같은 형식을 쓴다.
 * meta: { pr, task, impact, ownerDecisionRequired }. 입력에 없는 값은 UNKNOWN(지어내지 않는다).
 * 크리티컬 보고는 Owner 승인 요청이 아니다. 기계가 반복 실패를 근거로 자동 진행을 멈췄다는 기록이다.
 */
export function renderCriticalReport(result, meta = {}) {
  // RPL-534: 출시 차단은 반복 횟수 문구가 아니다. 무엇이 막혔는지, Writer 금지, 재시도 금지를 말한다.
  const releaseBlocked = result.code === "RELEASE_BLOCKER";
  const approach = result.approach_change;
  const newStrategy = releaseBlocked
    ? "미정 — Owner 결정 필요(approach-change로는 풀리지 않는다)"
    : approach ? approach.new_strategy : "미정 — 다음 위임 전 approach-change 필요";
  const impact = typeof meta.impact === "string" && meta.impact.trim() !== "" ? meta.impact.trim() : "UNKNOWN";
  const headShas = [...new Set(result.evidence.map(item => item.head_sha).filter(Boolean))];
  const lines = [
    "CRITICAL_REPORT",
    `- 판정: ${result.status} (${result.code})`,
    `- 대상(scope): ${result.scope}`,
    `- PR: ${meta.pr ?? "UNKNOWN"}`,
    `- Task: ${meta.task ?? "UNKNOWN"}`,
    `- HEAD: ${headShas.length > 0 ? headShas.join(", ") : "UNKNOWN"}`,
    releaseBlocked
      ? `- 문제: 출시 차단(RELEASE_BLOCKER) 표식이 달린 실패가 있어 이 대상(scope)의 Writer 실행을 멈췄다`
      : `- 문제: 같은 원인(invariant_key: ${result.invariant_key})의 반복 실패`,
    releaseBlocked
      ? `- 기록된 실패: ${result.occurrences ?? 0}건 (invariant_key: ${result.invariant_key})`
      : `- 반복 횟수: ${result.occurrences ?? 0}회 (invariant_key: ${result.invariant_key})`,
    "- 동일 유형 근거:",
    ...result.evidence.map(item => (
      `  - #${item.seq} ${item.ts} source=${item.source} head_sha=${item.head_sha ?? "UNKNOWN"} strategy=${item.strategy}`
    )),
    `- 기존 수정 전략: ${priorStrategies(result.evidence)}`,
    `- 영향: ${impact}`,
    `- 중단 범위: ${releaseBlocked ? "이 대상(scope)의 자동 진행 전체" : "같은 원인(invariant_key)의 자동 재시도"}`,
    "- 근본 원인 확인: UNKNOWN (장부에 확인 여부 입력 항목이 없음)",
    `- 새 해결 전략: ${newStrategy}`,
    `- Owner 결정 필요: ${meta.ownerDecisionRequired === true}`,
    ...(releaseBlocked
      ? [
        "- 출시 차단: Owner 결정 전까지 Writer 실행 금지. AI는 재시도하지 않는다.",
        "- 이 보고는 Owner 승인 요청이 아닙니다. 출시 차단 표식을 근거로 이 대상의 자동 진행을 멈췄다는 기계 생성 기록입니다.",
        "- approach-change로는 해제되지 않는다. 해제 방법은 Owner 결정으로만 정한다.",
      ]
      : [
        "- 이 보고는 Owner 승인 요청이 아닙니다. 같은 원인의 반복 실패로 자동 재시도를 멈췄다는 기계 생성 기록입니다.",
        "- 다음 위임 전 approach-change(전략 변경 기록)가 필요합니다. 같은 전략으로 다시 수정하지 마십시오.",
      ]),
  ];
  return lines.join("\n");
}

export function recordClear() {
  throw fail(
    "clear_owner_recovery_required",
    "clear는 AI가 실행할 수 없습니다. 장부 파일 복구는 Owner 수동 복구 절차(계약 문서 \"반복 실패 장부\")로만 합니다.",
  );
}

// Writer·App Server가 오류 코드로 자동으로 만드는 키. 원인을 가리키지 않아 작업마다 같은 이름이 나오는 것이 정상이다.
const GENERIC_WRITER_KEY_PATTERN = /^(?:writer|appserver):/;
const MAX_WARNED_SCOPES = 3;
const MAX_WARNED_SCOPE_LENGTH = 128;

const isGenericWriterFailure = (source, key) => source === "writer" && GENERIC_WRITER_KEY_PATTERN.test(key);

function printableScope(scope) {
  const text = scope.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
  return text.length > MAX_WARNED_SCOPE_LENGTH ? `${text.slice(0, MAX_WARNED_SCOPE_LENGTH)}...` : text;
}

/**
 * RPL-534: 같은 원인 키의 실패가 다른 scope에도 있으면 안내 문구를, 없으면 null을 돌려준다. 읽기만 한다.
 * 횟수는 여전히 scope별로 센다. 이 안내는 판정(ALLOW·STOP·CHECKPOINT)에 쓰지 않는다.
 */
export function renderSameKeyScopeWarning(cwd, input = {}, options = {}) {
  const scope = normalizeScope(input.scope);
  const key = readInvariantKey(input.invariantKey);
  if (key === null || isGenericWriterFailure(input.source, key)) return null;
  const location = locate(cwd, options);
  const events = withPhysicalStateLock(location, () => loadLedgers(location, options).events);
  const others = [...new Set(events
    .filter(event => event.kind === "failure" && event.invariant_key === key && event.scope !== scope
      && !isGenericWriterFailure(event.source, key))
    .map(event => event.scope))];
  if (others.length === 0) return null;
  const shown = others.slice(0, MAX_WARNED_SCOPES).map(printableScope).join(", ");
  const rest = others.length > MAX_WARNED_SCOPES ? ` 외 ${others.length - MAX_WARNED_SCOPES}개` : "";
  return `같은 원인 키(${key})의 실패가 다른 범위에도 있습니다: ${shown}${rest}. `
    + "범위가 다르면 반복으로 세지 않습니다. 같은 원인이면 그 범위로 다시 기록하세요.";
}

// ---- RPL-534: 예전 worktree별 장부와 공유 장부를 합쳐 판정한다 ----
// options.legacyCwd를 주면 그 worktree의 예전 장부를 읽기만 해서 함께 본다. 기록은 항상 공유 장부에만 한다.
// 합친 목록에서 예전 기록의 seq는 "legacy-<번호>"다. seq는 파일마다 따로 매겨지므로 파일 사이의 순서에는 쓰지 않는다.
const isLegacyEvent = event => typeof event.seq === "string";

// 공유 장부 잠금 안에서 부른다. 예전 파일은 원자적으로 교체되므로 잠금 없이 읽어도 반쯤 쓰인 내용을 보지 않는다.
function loadLedgers(location, options) {
  const state = loadState(location);
  if (!options.legacyCwd) return { state, events: [...state.events] };
  const legacyLocation = locate(options.legacyCwd, options);
  if (legacyLocation.filePath === location.filePath) return { state, events: [...state.events] };
  // 저장된 필드 전체(seq와 밀리초 시각 포함)가 같을 때만 파일째 복사된 같은 기록으로 본다.
  // 하나라도 다르면 별개의 실패로 센다(덜 세는 쪽보다 더 세는 쪽이 안전하다).
  const identity = event => JSON.stringify(Object.entries(event).sort(([a], [b]) => (a < b ? -1 : 1)));
  const shared = new Set(state.events.map(identity));
  const legacy = loadState(legacyLocation).events
    .filter(event => !shared.has(identity(event)))
    .map(event => ({ ...event, seq: `legacy-${event.seq}` }));
  const timed = events => events.map(event => ({ event, time: Date.parse(event.ts) }));
  return { state, events: mergeByTime(timed(legacy), timed(state.events)) };
}

// 각 파일 안의 순서는 지키고 파일 사이는 시각으로 정한다. 시각이 같으면 takeFirst가 정한다(기본: 예전 기록 먼저).
function mergeByTime(first, second, takeFirst = () => true) {
  const merged = [];
  let i = 0;
  let j = 0;
  while (i < first.length || j < second.length) {
    const useFirst = j >= second.length || (i < first.length && (first[i].time < second[j].time
      || (first[i].time === second[j].time && takeFirst(first.slice(i), second.slice(j)))));
    merged.push((useFirst ? first[i++] : second[j++]).event);
  }
  return merged;
}

// 지금 쓰는 기록은 이미 읽은 예전 기록보다 뒤의 일이다. 시계가 뒤로 갔어도 그 순서를 시각에 남긴다.
function timestampAfterLegacy(events, event) {
  const latest = Math.max(...events
    .filter(item => isLegacyEvent(item) && item.scope === event.scope)
    .map(item => Date.parse(item.ts)), -Infinity);
  return Date.parse(event.ts) > latest ? event.ts : new Date(latest + 1).toISOString();
}

// 한 scope의 기록을 key 판정용으로 정렬한다. 한쪽 장부에만 기록이 있으면 그대로 돌려준다(기존 판정과 같다).
// 전략 변경만 횟수를 되돌리므로, 순서가 애매하면 변경을 앞에, 실패를 뒤에 둬 실패가 빠지지 않게 한다.
function orderForDecision(scoped, key) {
  const relevant = scoped.filter(event => event.kind === "clear" || event.invariant_key === key);
  if (relevant.every(isLegacyEvent) || !relevant.some(isLegacyEvent)) return relevant;
  const sides = [isLegacyEvent, event => !isLegacyEvent(event)].map(belongs => {
    const own = relevant.filter(belongs);
    // clear는 자기 파일의 기록만 비운다.
    return strictTimes(own.slice(own.findLastIndex(event => event.kind === "clear") + 1));
  });
  const hasChangeNow = side => side.some(item => item.time === side[0].time && item.event.kind === "approach_change");
  const ordered = mergeByTime(...sides, (first, second) => hasChangeNow(first) || !hasChangeNow(second));

  // 상대 파일을 보지 못하고 기록된 전략 변경은, 봤다면 거부됐을 경우 인정하지 않는다(recordApproachChange와 같은 조건).
  // 같은 변경이 두 파일에 다른 시각으로 있으면 앞의 것만 남아, 그 사이의 실패도 그대로 센다.
  const tried = new Set();
  let window = null; // 마지막으로 인정한 전략 변경 뒤의 실패. 변경이 없었으면 null.
  return ordered.filter(event => {
    if (event.kind === "failure") {
      tried.add(normalizeStrategy(event.strategy));
      window?.push({ invariant_key: key });
      return true;
    }
    const strategy = normalizeStrategy(event.new_strategy);
    const atCheckpoint = window !== null && window.length > 0
      && decideTwoFailureStop({ failure: window[0], previous_failures: window.slice(1) }).status === "STOP";
    if (atCheckpoint || tried.has(strategy)) return false;
    tried.add(strategy);
    window = [];
    return true;
  });
}

const STRICTNESS = { ALLOW: 0, STOP: 1, CHECKPOINT: 2 };

// 모든 판정의 입구. 합산 판정과 파일별 판정 중 가장 엄격한 것을 고른다.
// 합치기만 하면 다른 파일의 더 이른 전략 변경이 두 실패 사이에 끼어들어, 이미 걸린 정지가 풀린다.
function decide(events, scope, key) {
  const merged = decideByWindow(events, scope, key);
  const sides = [events.filter(isLegacyEvent), events.filter(event => !isLegacyEvent(event))];
  if (sides.some(side => side.length === 0)) return merged;
  const ordered = orderForDecision(events.filter(event => event.scope === scope), key);
  const lastChange = ordered.findLastIndex(event => event.kind === "approach_change");
  return sides.reduce((strictest, side) => {
    const own = decideByWindow(side, scope, key);
    // 한 파일의 STOP은 그 파일의 마지막 실패 뒤에 인정된 전략 변경이 있을 때만 풀린다(어느 파일에 있든).
    const released = own.status === "STOP"
      && lastChange > ordered.findLastIndex(event => event.kind === "failure" && side.includes(event));
    return !released && STRICTNESS[own.status] > STRICTNESS[strictest.status] ? own : strictest;
  }, merged);
}

// 파일 안에서 시각이 뒤집힌 경우를 파일 순서에 맞춘다. 전략 변경은 이르게, 실패는 늦게 잡는다.
function strictTimes(events) {
  const times = events.map(event => Date.parse(event.ts));
  let nextChange = Infinity;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].kind === "approach_change") nextChange = Math.min(nextChange, times[index]);
    times[index] = Math.min(times[index], nextChange);
  }
  let previous = -Infinity;
  return events.map((event, index) => {
    previous = Math.max(previous, times[index]);
    return { event, time: previous };
  });
}
