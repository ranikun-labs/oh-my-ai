// RPL-120: read-only F4 status list. It explains, from the STORED records only (the F4 Checkpoint, the Attempt files, the
// run history and the input file), why each task is not running. It must never show READY when the engine would stop:
// what it cannot confirm is UNVERIFIED ("확인 안 됨").
// The input checks (loadConfig), the Checkpoint dependsOn rule, the Owner approval choice, Attempt damage, the recovery rule
// and the next-task pick are the engine's own functions from f4-execute-wiring.mjs. The rules this file still copies
// (dependency check, approval HEAD and worktree comparison, objectiveId, file names, history schema) are listed in
// docs/contracts/f4-auto-continue.md, with the reason for each.
// It writes nothing: no lock, no mkdir, no chmod, no network. Child processes: `git rev-parse` only, and only when the
// worktree path resolves: the failure-ledger anchor (1) and HEAD (1), otherwise none.
// It does not call store.readCheckpoint or readUserLocalState, because they take a lock or change permissions.
// It does not verify Jira, GitHub, the failure ledger, or the State Binding. Its output is not an approval to run anything.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isF4ScopePreservationCheckpoint } from "./f4-scope-preservation-checkpoint.mjs";
import { attemptDamaged, attemptNeedsRecovery, chooseNextReady, defaultTemporaryRoots, loadConfig, ownerApprovalsFor,
  TASK_ID, wellFormedDependsOn } from "./f4-execute-wiring.mjs";
import { resolveLedgerAnchor } from "./failure-ledger.mjs";
import { resolveUserLocalStateLocation, resolveUserLocalStateRoot } from "./user-local-state.mjs";

// The file-name rules of the real store and engine. Each one is guarded by a drift test (scripts/test-f4-status.mjs)
// against the file the real code writes. The store and the engine are Owner-confirm paths, so they are not changed here.
const CHECKPOINT_RELATIVE_ROOT = "f4/scope-preservation-checkpoints";
const HISTORY_SCHEMA = "f4-execute-history/v1";
const OBJECTIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");

export const FOOTER = "저장된 기록 기준이며 Jira·GitHub의 현재 상태는 확인하지 않았습니다. 실행 승인이 아닙니다.";
export const NOT_CHECKED = "실패 장부, 상태 폴더 바인딩, Jira, GitHub, 목표 범위 변경(scopeRevision·owner·업무 제거), 승인 기록의 scope 형식, 목표 정의 형식(source, scopeRevision, 업무 항목 키)은 확인하지 않음";
const CATEGORY_LABEL = Object.freeze({
  DONE: "완료",
  RESULT_WAIT: "결과 대기",
  OWNER_WAIT: "Owner 대기",
  NEEDS_PERSON: "사람 확인 필요",
  STOPPED: "중단",
  DEPENDENCY_WAIT: "선행 대기",
  NOT_READY: "준비 안 됨",
  UNVERIFIED: "확인 안 됨",
  READY: "준비됨",
});
const CATEGORIES = Object.freeze(Object.keys(CATEGORY_LABEL));

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const safeCode = value => (typeof value === "string" && SAFE_CODE.test(value) ? value : null);
const isOwnerApprovalCode = value => safeCode(value) !== null && value.startsWith("OWNER_APPROVAL_");
const row = (taskId, category, code, reason) => ({ taskId, category, code, reason });

/**
 * Pure classifier. Inputs are already read by the caller:
 * - attempts: Map taskId -> { status: "missing" | "ok" | "damaged", record }
 * - history: { status: "ok", attempts: { taskId: attemptId } } | { status: "absent" } | { status: "unreadable" }
 * - approvals: [{ taskId, revision, worktreeReal }] where worktreeReal is the real path, or null if it cannot be resolved
 * - worktree: { real, head } of execution.worktreePath; real or head null when unreadable
 * - inputProblems: Map taskId -> refusal code, for the engine's input refusals (see inputProblemsOf)
 * Returns one row per item, in input order: { taskId, category, code, reason }.
 */
export function classifyF4Tasks({ items, inventory = [], attempts = new Map(), approvals = [], goalApproval,
  history = { status: "absent" }, worktree = { real: null, head: null }, inputProblems = new Map() }) {
  const rows = new Map();
  for (const entry of inventory) if (!rows.has(entry.id)) rows.set(entry.id, entry);
  const context = { rows, approvals, goalApproval, history, worktree, inputProblems,
    recorded: history.status === "ok" ? history.attempts : {} };
  // The Checkpoint projection (engine step 2, before any pick) refuses the whole call when a present dependsOn is malformed.
  const refusal = items.some(item => Object.hasOwn(item, "dependsOn") && !wellFormedDependsOn(item.dependsOn))
    ? "INVALID_CHECKPOINT_INPUT" : null;
  const pick = refusal === null ? pickNext(items, inventory, attempts) : { next: null };
  const judged = items.map(item => {
    const c = { ...context, attempt: attempts.get(item.id) ?? { status: "missing" } };
    const verdict = judgeOne(item, c);
    const stops = inputProblems.has(item.id) || stopsOf(item.id, c, verdict.category)
      || (refusal === null && pick.next === item.id && verdict.code === "DEPENDENCY_UNKNOWN");
    return { verdict, stops };
  });
  return chain(judged, pick, refusal);
}

// Engine step 2 on the stored Checkpoint: the first READY row in the stored order that the engine would pick. The status
// list cannot read the source, so DONE comes from the stored rows only.
function pickNext(items, inventory, attempts) {
  const rank = new Map();
  inventory.forEach((entry, index) => { if (!rank.has(entry.id)) rank.set(entry.id, index); });
  const status = new Map();
  for (const entry of inventory) if (!status.has(entry.id)) status.set(entry.id, entry.status);
  const order = id => rank.get(id) ?? Number.POSITIVE_INFINITY;
  const ready = items.filter(item => status.get(item.id) === "READY")
    .sort((a, b) => order(a.id) - order(b.id))
    .map(item => ({ id: item.id, dependsOn: item.dependsOn ?? [] }));
  const done = new Set(inventory.filter(entry => entry.status === "DONE").map(entry => entry.id));
  const { next } = chooseNextReady({ ready, done, goal: false,
    hasAttempt: id => (attempts.get(id) ?? { status: "missing" }).status !== "missing" });
  return { next };
}

// Whether this task's record can make the engine stop before it picks a later READY row. Engine step 1 reads the record of
// EVERY task, DONE included, before it skips the DONE ones. A task that is not DONE stops the chain when it has an Attempt
// file or a run-history entry: the engine then never reaches a later READY row.
function stopsOf(taskId, c, category) {
  const attempt = c.attempt;
  const recorded = Object.hasOwn(c.recorded, taskId) ? c.recorded[taskId] : null;
  const historyKnown = c.history.status !== "unreadable";
  if (category !== "DONE") {
    return attempt.status === "ok" || attempt.status === "damaged" || (c.history.status === "ok" && recorded !== null);
  }
  if (attempt.status === "damaged") return true;
  // Engine step 1 calls inspect() for every task with an Attempt, DONE included: a run that needs recovery stops the chain.
  if (attempt.status === "ok" && attemptNeedsRecovery(attempt.record)) return true;
  if (!historyKnown) return false;
  if (attempt.status === "missing") return recorded !== null;
  if (attempt.status === "ok") {
    return attempt.record.state === "STARTING" || recorded === null || recorded !== attempt.record.attemptId;
  }
  return false;
}

// Returns the verdict row for one task. The READY path ends in READY or in an Owner-side reason; the chain decides the rest.
function judgeOne(item, c) {
  const taskId = item.id;
  const row0 = c.rows.get(taskId);
  const attempt = c.attempt;
  const recorded = Object.hasOwn(c.recorded, taskId) ? c.recorded[taskId] : null;
  const historyKnown = c.history.status !== "unreadable";
  const verdict = (category, code, reason) => row(taskId, category, code, reason);

  // 1. Stored DONE.
  if (row0?.status === "DONE") return verdict("DONE", "DONE", "저장된 기록에서 완료됨");
  // 2. A file exists but cannot be read or does not match its task.
  if (attempt.status === "damaged") {
    return verdict("NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED", "실행 기록 파일을 읽을 수 없음. 사람이 확인해야 함");
  }
  if (attempt.status === "ok") {
    const record = attempt.record;
    // 2b. The run history of this repository must confirm the Attempt (engine step 1, attemptDamaged).
    if (historyKnown) {
      if (attemptDamaged(record, recorded, true)) {
        return verdict("NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED", "실행 기록이 이 저장소의 실행 이력과 맞지 않음");
      }
      if (recorded !== record.attemptId) {
        return verdict("NEEDS_PERSON", "RUNNING_OR_INTERRUPTED",
          "이 저장소의 실행 이력에 없음. 다른 저장소의 기록일 수 있음. 사람이 확인해야 함");
      }
    }
    return verdict(...classifyAttempt(record));
  }

  // No Attempt file. 2b: the history still has a run for this task, so the file was removed or never kept.
  if (historyKnown && attemptDamaged(null, recorded, false)) {
    return verdict("NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED", "실행 이력에는 기록이 있으나 실행 기록 파일이 없음");
  }

  // The stored DONE and the stored Attempt come first (above). A task without a stored record is refused by the input check.
  if (c.inputProblems.has(taskId)) {
    return verdict("NOT_READY", c.inputProblems.get(taskId), "엔진이 입력을 거부함. 업무 설정과 프롬프트 파일을 확인해야 함");
  }
  // 10. No Attempt: dependencies first.
  const deps = item.dependsOn;
  if (!Array.isArray(deps) || !deps.every(dep => typeof dep === "string" && dep.length > 0)) {
    return verdict("DEPENDENCY_WAIT", "DEPENDENCY_UNKNOWN", "dependsOn이 없거나 올바르지 않아 선행 업무를 확인할 수 없음");
  }
  if (deps.some(dep => c.rows.get(dep)?.status !== "DONE")) {
    return verdict("DEPENDENCY_WAIT", "DEPENDS_ON_UNFINISHED", "선행 업무가 아직 완료되지 않음");
  }
  // 11. Not ready on the stored record.
  if (!row0 || row0.status !== "READY") {
    if (row0?.status === "WAITING") {
      return verdict("UNVERIFIED", "WAITING_REASON_NOT_RECORDED",
        "Owner 승인 댓글, PR, CI 중 무엇을 기다리는지 기록에 없음");
    }
    return verdict("NOT_READY", row0 ? safeCode(row0.status) ?? "STATUS_UNKNOWN" : "NOT_OBSERVED",
      "체크포인트에서 실행 준비 상태가 아님");
  }
  // READY path from here: the engine would pick this task in step 2 if it is the first one.
  if (!historyKnown) {
    return row(taskId, "UNVERIFIED", "RUN_HISTORY_UNREADABLE", "실행 이력을 읽을 수 없어 실행 가능 여부를 확인할 수 없음");
  }
  // 12. A goal approval exists, but this tool cannot verify it.
  if (isObject(c.goalApproval)) {
    return row(taskId, "OWNER_WAIT", "GOAL_APPROVAL_NOT_CHECKED", "목표 승인은 이 도구가 확인할 수 없음. Owner 확인 필요");
  }
  // 13. Owner approval: exactly one entry, on this worktree, on the current HEAD.
  const found = ownerApprovalsFor(c.approvals, taskId);
  if (found.length === 0) return row(taskId, "OWNER_WAIT", "OWNER_APPROVAL_REQUIRED", "Owner 실행 승인 기록이 없음");
  if (found.length > 1) return row(taskId, "OWNER_WAIT", "OWNER_APPROVAL_AMBIGUOUS", "같은 업무의 승인 기록이 여러 개임");
  if (c.worktree.real === null || c.worktree.head === null) {
    return row(taskId, "UNVERIFIED", "WORKTREE_HEAD_UNREADABLE", "작업 폴더의 HEAD를 읽을 수 없어 승인 상태를 확인할 수 없음");
  }
  const approval = found[0];
  if (approval.worktreeReal !== c.worktree.real) {
    return row(taskId, "OWNER_WAIT", "OWNER_APPROVAL_OTHER_WORKTREE", "승인이 다른 작업 폴더에 대한 것임");
  }
  if (approval.revision !== c.worktree.head) {
    return row(taskId, "OWNER_WAIT", "OWNER_APPROVAL_STALE", "승인 뒤에 작업 폴더의 HEAD가 바뀌어 승인이 오래됨");
  }
  // 14. Ready on the stored record and approved on this HEAD. This does not promise that a run will start.
  return row(taskId, "READY", "READY", "저장된 기록상 준비되어 있고 현재 HEAD에 대한 승인도 있음");
}

function classifyAttempt(record) {
  const state = record.state;
  // 3. Blocked on an Owner approval.
  if (state === "BLOCKED" && isOwnerApprovalCode(record.code)) return ["OWNER_WAIT", record.code, "Owner 승인 대기"];
  // 4. Started, outcome not recorded.
  if (state === "STARTING") return ["NEEDS_PERSON", "RUNNING_OR_INTERRUPTED", "실행 중이거나 중단됨. 기록만으로는 구분할 수 없음"];
  // 5. Outcome lost.
  if (state === "UNKNOWN") return ["NEEDS_PERSON", "RESULT_UNKNOWN", "실행 결과를 알 수 없음. 사람이 확인해야 함"];
  // 6. Dispatched: the runner status decides whether the result is only pending.
  if (state === "DISPATCHED") {
    return typeof record.runnerStatus === "string"
      ? ["RESULT_WAIT", "COMPLETION_PENDING", "Writer 실행은 끝났고 완료 확인을 기다리는 중"]
      : ["NEEDS_PERSON", "RESULT_UNKNOWN", "실행 결과를 알 수 없음. 사람이 확인해야 함"];
  }
  // 7. Runner finished; the source (Jira done, PR merged, CI) is not confirmed yet.
  if (state === "COMPLETED") return ["RESULT_WAIT", "SOURCE_NOT_DONE", "Jira 완료, PR 병합, CI 확인 대기"];
  // 8. Stopped.
  if (state === "FAILED" || state === "BLOCKED") {
    return ["STOPPED", safeCode(record.code) ?? state, "기록된 사유로 중단됨"];
  }
  // 9. Anything else.
  return ["NEEDS_PERSON", "ATTEMPT_STATE_UNKNOWN", "알 수 없는 실행 상태. 사람이 확인해야 함"];
}

// Engine step 2 has a single pick. A stopper anywhere blocks every READY verdict. Without a stopper, only the pick may stay
// READY; every other READY row waits behind it. A refused input or no pick shows no READY at all.
function chain(judged, pick, refusal) {
  const stopper = judged.find(entry => entry.stops);
  if (stopper) {
    return judged.map(({ verdict }) => verdict.category !== "READY" ? verdict
      : row(verdict.taskId, "UNVERIFIED", "BLOCKED_BY_OTHER_TASK",
        `${stopper.verdict.taskId} 업무의 기록이 엔진을 먼저 멈추게 할 수 있음`));
  }
  if (refusal !== null) {
    return judged.map(({ verdict }) => verdict.category !== "READY" ? verdict
      : row(verdict.taskId, "UNVERIFIED", refusal, "업무 목록의 dependsOn 형식이 맞지 않아 엔진이 체크포인트 입력을 거부함"));
  }
  if (pick.next === null) {
    return judged.map(({ verdict }) => verdict.category !== "READY" ? verdict
      : row(verdict.taskId, "UNVERIFIED", "NEXT_TASK_UNKNOWN", "엔진이 다음 업무를 고르는 단계를 확인할 수 없음"));
  }
  return judged.map(({ verdict }) => {
    if (verdict.category !== "READY" || verdict.taskId === pick.next) return verdict;
    return row(verdict.taskId, "UNVERIFIED", "AFTER_OTHER_TASK", `${pick.next} 업무가 먼저 엔진 순서를 차지함`);
  });
}

// The engine's own input check (loadConfig: no network, no lock, no write). A refusal stops the whole call, so when the
// refusal names no task, every task is listed. If the check itself cannot run, every task is shown as NOT_READY.
function inputProblemsOf(input, args, temporaryRoots) {
  let config;
  try {
    config = loadConfig({ objective: { objectiveId: input.objectiveId, items: input.items }, execution: input.execution,
      stateRoot: args.stateRoot, runDir: input.runDir, inputPath: path.resolve(args.input), temporaryRoots });
  } catch {
    config = { ok: false, code: "INPUT_CHECK_UNAVAILABLE" };
  }
  if (config.ok) return new Map();
  const ids = config.taskId ? [config.taskId] : input.items.map(item => item.id);
  return new Map(ids.map(id => [id, config.code]));
}

// ---- Read-only I/O -------------------------------------------------------------------------------------------------

// The file names below are the same rules the store and engine use (see the comment at the top).
export function checkpointLocationFor(stateRoot, worktreePath, objectiveId) {
  if (typeof objectiveId !== "string" || !OBJECTIVE_ID.test(objectiveId)) return null;
  const relativePath = `${CHECKPOINT_RELATIVE_ROOT}/checkpoint-${sha256(objectiveId)}.json`;
  return resolveUserLocalStateLocation(worktreePath, relativePath, { stateRootOverride: stateRoot });
}

// The run history the engine keeps per repository (anchor = main worktree, normal user state root from env).
export function historyLocationFor(anchor, objectiveId, env = process.env) {
  if (typeof objectiveId !== "string" || !OBJECTIVE_ID.test(objectiveId)) return null;
  return resolveUserLocalStateLocation(anchor, `f4/execute-history-${sha256(objectiveId)}.json`, { env });
}

function parseArgs(argv) {
  const out = { input: null, stateRoot: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      out.json = true;
    } else if (arg === "--input" || arg === "--state-root") {
      const value = argv[i + 1];
      if (typeof value !== "string" || value.startsWith("--")) return { error: "ARGUMENT_INVALID", json: out.json };
      if (arg === "--input") out.input = value;
      else out.stateRoot = value;
      i += 1;
    } else {
      return { error: "ARGUMENT_UNKNOWN", json: out.json };
    }
  }
  if (!out.input) return { error: "INPUT_REQUIRED", json: out.json };
  if (!out.stateRoot) return { error: "STATE_ROOT_REQUIRED", json: out.json };
  return out;
}

function validateInput(raw) {
  if (!isObject(raw) || !isObject(raw.objective) || !Array.isArray(raw.objective.items)) return null;
  const objectiveId = raw.objective.objectiveId;
  if (typeof objectiveId !== "string" || !OBJECTIVE_ID.test(objectiveId)) return null;
  if (!isObject(raw.execution)) return null;
  const worktreePath = raw.execution.worktreePath;
  if (typeof worktreePath !== "string" || !path.isAbsolute(worktreePath)) return null;
  if (raw.approvals !== undefined && !Array.isArray(raw.approvals)) return null;
  if (raw.goalApproval !== undefined && !isObject(raw.goalApproval)) return null;
  const seen = new Set();
  for (const item of raw.objective.items) {
    if (!isObject(item) || typeof item.id !== "string" || !TASK_ID.test(item.id) || seen.has(item.id)) return null;
    seen.add(item.id);
  }
  return {
    objectiveId,
    worktreePath,
    items: raw.objective.items,
    execution: raw.execution,
    runDir: raw.runDir,
    approvals: raw.approvals ?? [],
    goalApproval: raw.goalApproval,
  };
}

// Walks down from a State Root without creating anything. "missing" when a folder or the file is absent; a file or
// folder that is a symbolic link, of the wrong type, or readable by others makes the record "unreadable".
function readCheckpoint(stateRoot, worktreePath, objectiveId) {
  let location;
  try {
    location = checkpointLocationFor(stateRoot, worktreePath, objectiveId);
  } catch {
    return { status: "unreadable" };
  }
  const folders = directoryChain(location.rootPath, location.directoryPath);
  for (const folder of folders) {
    const stat = lstatOrNull(folder);
    if (stat === "ENOENT") return { status: "missing", inventory: [] };
    if (stat === null || !stat.isDirectory()) return { status: "unreadable" };
  }
  const stat = lstatOrNull(location.filePath);
  if (stat === "ENOENT") return { status: "missing", inventory: [] };
  if (stat === null || !stat.isFile() || (stat.mode & 0o077) !== 0) return { status: "unreadable" };
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return { status: "unreadable" };
  let envelope;
  try {
    envelope = JSON.parse(fs.readFileSync(location.filePath, "utf8"));
  } catch {
    return { status: "unreadable" };
  }
  if (!isObject(envelope) || envelope.schema_version !== 1 || envelope.objective_id !== objectiveId
    || !isF4ScopePreservationCheckpoint(envelope.checkpoint)
    || envelope.checkpoint.objectiveId !== objectiveId) {
    return { status: "unreadable" };
  }
  return { status: "present", inventory: envelope.checkpoint.inventory };
}

function readHistory(worktreeReal, objectiveId, env) {
  let location;
  try {
    const anchor = resolveLedgerAnchor(worktreeReal);
    location = historyLocationFor(anchor, objectiveId, env);
  } catch {
    return { status: "unreadable" };
  }
  for (const folder of directoryChain(location.rootPath, location.directoryPath)) {
    const stat = lstatOrNull(folder);
    if (stat === "ENOENT") return { status: "absent" };
    if (stat === null || !stat.isDirectory()) return { status: "unreadable" };
  }
  const stat = lstatOrNull(location.filePath);
  if (stat === "ENOENT") return { status: "absent" };
  if (stat === null || !stat.isFile() || (stat.mode & 0o077) !== 0) return { status: "unreadable" };
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return { status: "unreadable" };
  let record;
  try {
    record = JSON.parse(fs.readFileSync(location.filePath, "utf8"));
  } catch {
    return { status: "unreadable" };
  }
  if (!isObject(record) || record.schema !== HISTORY_SCHEMA || record.objectiveId !== objectiveId || !isObject(record.attempts)) {
    return { status: "unreadable" };
  }
  return { status: "ok", attempts: record.attempts };
}

function readAttempts(stateRoot, taskIds) {
  const attempts = new Map();
  for (const id of taskIds) attempts.set(id, readAttempt(stateRoot, id));
  return attempts;
}

function readAttempt(stateRoot, id) {
  const file = path.join(stateRoot, "f4-continue", `attempt-${id}.json`);
  const stat = lstatOrNull(file);
  if (stat === "ENOENT") return { status: "missing" };
  if (stat === null || !stat.isFile()) return { status: "damaged" };
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { status: "damaged" };
  }
  if (!isObject(record) || record.taskId !== id) return { status: "damaged" };
  return { status: "ok", record };
}

function directoryChain(root, leaf) {
  const folders = [root];
  let current = root;
  for (const segment of path.relative(root, leaf).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    folders.push(current);
  }
  return folders;
}

// Returns the lstat result, the string "ENOENT" when absent, or null for any other failure.
function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    return error?.code === "ENOENT" ? "ENOENT" : null;
  }
}

// Read-only git rev-parse. Returns the full HEAD SHA or null.
function headOf(worktreeReal) {
  if (worktreeReal === null) return null;
  const result = spawnSync("git", ["-C", worktreeReal, "rev-parse", "--verify", "HEAD"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const sha = String(result.stdout || "").trim();
  return result.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

function realOrNull(file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

// ---- Entry point ---------------------------------------------------------------------------------------------------

export function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const args = parseArgs(argv);
  if (args.error) return failure(args.json, args.error);
  if (!path.isAbsolute(args.stateRoot) || args.stateRoot.includes("\0")) return failure(args.json, "STATE_ROOT_INVALID");

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(args.input, "utf8"));
  } catch {
    return failure(args.json, "INPUT_INVALID");
  }
  const input = validateInput(raw);
  if (!input) return failure(args.json, "INPUT_INVALID");

  const checkpoint = readCheckpoint(args.stateRoot, input.worktreePath, input.objectiveId);
  if (checkpoint.status === "unreadable") return failure(args.json, "CHECKPOINT_UNREADABLE");
  const worktreeReal = realOrNull(input.worktreePath);
  const history = worktreeReal === null ? { status: "unreadable" } : readHistory(worktreeReal, input.objectiveId, env);
  const tasks = classifyF4Tasks({
    items: input.items,
    inventory: checkpoint.inventory,
    attempts: readAttempts(args.stateRoot, input.items.map(item => item.id)),
    approvals: (Array.isArray(input.approvals) ? input.approvals : []).map(entry => ({
      taskId: entry?.taskId,
      revision: entry?.revision,
      worktreeReal: realOrNull(entry?.worktreePath),
    })),
    goalApproval: input.goalApproval,
    history,
    worktree: { real: worktreeReal, head: headOf(worktreeReal) },
    inputProblems: inputProblemsOf(input, args, deps.temporaryRoots ?? defaultTemporaryRoots()),
  });
  return report(args.json, checkpoint.status, tasks);
}

function failure(json, code) {
  if (json) return { exitCode: 2, stdout: `${JSON.stringify({ status: "BLOCKED", code })}\n`, stderr: "" };
  return { exitCode: 2, stdout: "", stderr: `중단: ${code}\n` };
}

function report(json, checkpointStatus, tasks) {
  const counts = Object.fromEntries(CATEGORIES.map(category => [category, tasks.filter(task => task.category === category).length]));
  if (json) {
    const body = { status: "OK", checkpoint: checkpointStatus, counts, tasks, footer: FOOTER, notChecked: NOT_CHECKED };
    return { exitCode: 0, stdout: `${JSON.stringify(body, null, 2)}\n`, stderr: "" };
  }
  const countLine = `checkpoint: ${checkpointStatus} · 업무 ${tasks.length}개 · `
    + CATEGORIES.map(category => `${CATEGORY_LABEL[category]} ${counts[category]}`).join(" · ");
  const lines = tasks.map(task => `${task.taskId}  ${CATEGORY_LABEL[task.category]}  ${task.code}  ${task.reason}`);
  return { exitCode: 0, stdout: `${[countLine, ...lines, FOOTER, NOT_CHECKED].join("\n")}\n`, stderr: "" };
}
