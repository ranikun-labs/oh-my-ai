// RPL-120: read-only F4 status list. It explains, from the STORED records only (the F4 Checkpoint, the Attempt files and
// the input file), why each task is not running, so "waiting for the Owner" is not mixed up with "waiting for a result".
// It writes nothing: no lock, no mkdir, no chmod, no network, and no child process except the git identity helper that
// user-local-state already uses. It does not call store.readCheckpoint, because that takes a lock.
// It does not verify Jira or GitHub. Its output is not an approval to run anything.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isF4ScopePreservationCheckpoint } from "./f4-scope-preservation-checkpoint.mjs";
import { resolveUserLocalStateLocation } from "./user-local-state.mjs";

// The store (f4-scope-preservation-checkpoint-user-local-store.mjs) owns this rule. It is copied here only because that
// file is an Owner-confirm path and must not change in this task. test-f4-status.mjs ("drift") fails if this copy and the
// file the real store writes ever differ, so a change to either side cannot pass unnoticed.
const CHECKPOINT_RELATIVE_ROOT = "f4/scope-preservation-checkpoints";
const OBJECTIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
function checkpointRelativePath(objectiveId) {
  if (typeof objectiveId !== "string" || !OBJECTIVE_ID.test(objectiveId)) return null;
  const digest = createHash("sha256").update(objectiveId, "utf8").digest("hex");
  return `${CHECKPOINT_RELATIVE_ROOT}/checkpoint-${digest}.json`;
}

export const FOOTER = "저장된 기록 기준이며 Jira·GitHub의 현재 상태는 확인하지 않았습니다. 실행 승인이 아닙니다.";
const CATEGORY_LABEL = Object.freeze({
  DONE: "완료",
  RESULT_WAIT: "결과 대기",
  OWNER_WAIT: "Owner 대기",
  NEEDS_PERSON: "사람 확인 필요",
  STOPPED: "중단",
  DEPENDENCY_WAIT: "선행 대기",
  NOT_READY: "준비 안 됨",
  READY: "준비됨",
});
const CATEGORIES = Object.freeze(Object.keys(CATEGORY_LABEL));
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const safeCode = value => (typeof value === "string" && SAFE_CODE.test(value) ? value : null);
const isOwnerApprovalCode = value => safeCode(value) !== null && value.startsWith("OWNER_APPROVAL_");

/**
 * Pure classifier. First matching rule wins. `attempts` is a Map: taskId -> { status: "missing" | "ok" | "damaged", record }.
 * Returns one row per item, in input order: { taskId, category, code, reason }.
 */
export function classifyF4Tasks({ items, inventory = [], attempts = new Map(), approvals = [], goalApproval } = {}) {
  const rows = new Map();
  for (const row of inventory) if (!rows.has(row.id)) rows.set(row.id, row);
  const approved = new Set(approvals.map(entry => entry?.taskId));
  return items.map(item => classifyOne(item, {
    rows,
    attempt: attempts.get(item.id) ?? { status: "missing" },
    approved,
    goalApproval,
  }));
}

function classifyOne(item, { rows, attempt, approved, goalApproval }) {
  const taskId = item.id;
  const row = rows.get(taskId);
  const out = (category, code, reason) => ({ taskId, category, code, reason });

  // 1. Stored DONE.
  if (row?.status === "DONE") return out("DONE", "DONE", "저장된 기록에서 완료됨");
  // 2. A file exists but cannot be read or does not match its task.
  if (attempt.status === "damaged") {
    return out("NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED", "실행 기록 파일을 읽을 수 없음. 사람이 확인해야 함");
  }
  if (attempt.status === "ok") return classifyAttempt(attempt.record, out);

  // No Attempt: the task has not started. Dependencies first, then readiness, then approval.
  const deps = item.dependsOn;
  if (!Array.isArray(deps) || !deps.every(dep => typeof dep === "string" && dep.length > 0)) {
    return out("DEPENDENCY_WAIT", "DEPENDENCY_UNKNOWN", "dependsOn이 없거나 올바르지 않아 선행 업무를 확인할 수 없음");
  }
  if (deps.some(dep => rows.get(dep)?.status !== "DONE")) {
    return out("DEPENDENCY_WAIT", "DEPENDS_ON_UNFINISHED", "선행 업무가 아직 완료되지 않음");
  }
  if (!row || row.status !== "READY") {
    return out("NOT_READY", row ? safeCode(row.status) ?? "STATUS_UNKNOWN" : "NOT_OBSERVED",
      "체크포인트에서 실행 준비 상태가 아님");
  }
  // 12. A goal approval exists, but this tool cannot verify it.
  if (isObject(goalApproval)) {
    return out("OWNER_WAIT", "GOAL_APPROVAL_NOT_CHECKED", "목표 승인은 이 도구가 확인할 수 없음. Owner 확인 필요");
  }
  // 13. No Owner approval entry for this task in the input.
  if (!approved.has(taskId)) return out("OWNER_WAIT", "OWNER_APPROVAL_REQUIRED", "Owner 실행 승인 기록이 없음");
  // 14. Ready on the stored record. This does not promise that a run will start.
  return out("READY", "READY", "저장된 기록상 준비되어 있고 실행 승인 기록도 있음");
}

function classifyAttempt(record, out) {
  const state = record.state;
  // 3. Blocked on an Owner approval.
  if (state === "BLOCKED" && isOwnerApprovalCode(record.code)) return out("OWNER_WAIT", record.code, "Owner 승인 대기");
  // 4. Started, outcome not recorded.
  if (state === "STARTING") {
    return out("NEEDS_PERSON", "RUNNING_OR_INTERRUPTED", "실행 중이거나 중단됨. 기록만으로는 구분할 수 없음");
  }
  // 5. Outcome lost.
  if (state === "UNKNOWN") return out("NEEDS_PERSON", "RESULT_UNKNOWN", "실행 결과를 알 수 없음. 사람이 확인해야 함");
  // 6. Dispatched: the runner status decides whether the result is only pending.
  if (state === "DISPATCHED") {
    return typeof record.runnerStatus === "string"
      ? out("RESULT_WAIT", "COMPLETION_PENDING", "Writer 실행은 끝났고 완료 확인을 기다리는 중")
      : out("NEEDS_PERSON", "RESULT_UNKNOWN", "실행 결과를 알 수 없음. 사람이 확인해야 함");
  }
  // 7. Runner finished; the source (Jira done, PR merged, CI) is not confirmed yet.
  if (state === "COMPLETED") {
    return out("RESULT_WAIT", "SOURCE_NOT_DONE", "Jira 완료, PR 병합, CI 확인 대기");
  }
  // 8. Stopped.
  if (state === "FAILED" || state === "BLOCKED") {
    return out("STOPPED", safeCode(record.code) ?? state, "기록된 사유로 중단됨");
  }
  // 9. Anything else.
  return out("NEEDS_PERSON", "ATTEMPT_STATE_UNKNOWN", "알 수 없는 실행 상태. 사람이 확인해야 함");
}

// ---- Read-only I/O -------------------------------------------------------------------------------------------------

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
  if (checkpointRelativePath(objectiveId) === null) return null;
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
    approvals: raw.approvals ?? [],
    goalApproval: raw.goalApproval,
  };
}

// Walks down from the State Root without creating anything. "missing" when a folder or the file is absent; a file or
// folder that is a symbolic link, of the wrong type, or readable by others makes the record "unreadable".
// The file path the tool reads for this objective. Exported so the drift test can compare it with the real store's file.
export function checkpointLocationFor(stateRoot, worktreePath, objectiveId) {
  const relativePath = checkpointRelativePath(objectiveId);
  if (relativePath === null) return null;
  return resolveUserLocalStateLocation(worktreePath, relativePath, { stateRootOverride: stateRoot });
}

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

// ---- Entry point ---------------------------------------------------------------------------------------------------

export function main(argv) {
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
  const tasks = classifyF4Tasks({
    items: input.items,
    inventory: checkpoint.inventory,
    attempts: readAttempts(args.stateRoot, input.items.map(item => item.id)),
    approvals: input.approvals,
    goalApproval: input.goalApproval,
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
    const body = { status: "OK", checkpoint: checkpointStatus, counts, tasks, footer: FOOTER };
    return { exitCode: 0, stdout: `${JSON.stringify(body, null, 2)}\n`, stderr: "" };
  }
  const countLine = `checkpoint: ${checkpointStatus} · 업무 ${tasks.length}개 · `
    + CATEGORIES.map(category => `${CATEGORY_LABEL[category]} ${counts[category]}`).join(" · ");
  const lines = tasks.map(task => `${task.taskId}  ${CATEGORY_LABEL[task.category]}  ${task.code}  ${task.reason}`);
  return { exitCode: 0, stdout: `${[countLine, ...lines, FOOTER].join("\n")}\n`, stderr: "" };
}
