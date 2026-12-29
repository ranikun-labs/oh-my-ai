// RPL-168: `f4-e2e-driver.mjs --execute` wiring, stage 1. It connects the existing parts (F4 engine, Checkpoint store,
// source observer, Codex Writer runner, repeated-failure ledger) and adds no engine, queue or schedule of its own.
//
// One call runs at most ONE task, then returns. A finished task becomes DONE only when a later call reads "Jira done +
// PR merged + checks green" from the source; that later call then starts the next task. There is no automatic retry:
// a FAILED or BLOCKED task runs again only when the operator names it (`retryTaskId`).
//
// What this module relies on, and enforces:
// - One process at a time per repository/worktree/state root (run lock). The engine's Checkpoint and Attempt records
//   are not atomic across processes, so two parallel calls must not both reach the engine.
// - The state root is the one the operator pinned in the input file (`execution.stateBinding`); a replaced one is
//   refused. The pin cannot see that the folder was emptied, so the last Attempt id of every task is also kept outside
//   it (run history, next to the failure ledger). A task with history but without that Attempt never runs again.
// - A stored DONE never becomes anything else here (DONE_REGRESSED). The source is read once per call, that reading is
//   compared with the stored DONE rows first, and every save of the call uses the same reading.
// - The input file, prompts, evidence and state live outside the places a Writer can write (worktree, temp folders).
//
// Goal mode (RPL-229, `runF4GoalExecute`): one Host-verified Owner approval covers several independent tasks, so the next
// one may start before the previous one is DONE. f4-goal-approval.mjs holds every rule; this file only asks it. DONE,
// the Checkpoint and the engine are the same as above.
// Jira access is read-only: GET requests to a fixed Atlassian host, with a token taken from the environment only.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createContinuationLedger, createF4AutoContinue } from "./f4-auto-continue.mjs";
import { ownerApprovalDigest, runCodexRequest } from "./cross-runtime-codex-runner.mjs";
import { createF4ScopePreservingCheckpoint } from "./f4-scope-preservation-checkpoint.mjs";
import { createF4ScopePreservationCheckpointUserLocalStore } from "./f4-scope-preservation-checkpoint-user-local-store.mjs";
import { f4PhysicalStateBindingFromLocation, sameF4PhysicalStateBinding } from "./f4-physical-state-binding.mjs";
import { createF4SourceObserver } from "./f4-source-observer.mjs";
import { budgetProblem, createGoalApprovalGate, createGoalRecords, goalEnvironmentDigest, promptDigest } from "./f4-goal-approval.mjs";
import { loadDeltaPolicy } from "./merge-boundary.mjs";
import { checkCodeRetry, checkReleaseBlocker, evaluateScopeFailures, recordFailure, renderCriticalReport,
  resolveLedgerAnchor } from "./failure-ledger.mjs";
import { MODES, readInstalledCapabilities } from "./model-policy.mjs";
import { publishUserLocalStateAtomically, readUserLocalState, resolveUserLocalStateLocation,
  withPhysicalStateLock } from "./user-local-state.mjs";

export const JIRA_EMAIL_ENV = "F4_JIRA_READ_EMAIL";
export const JIRA_TOKEN_ENV = "F4_JIRA_READ_TOKEN";
const JIRA_API = "https://api.atlassian.com/ex/jira";
const JIRA_KEY = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/;
const CLOUD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GITHUB_REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const RUN_LOCK_FILE = "f4/execute-run.json";
const REPOSITORY_LOCK_FILE = "f4/execute-writer.json";
const READ_TIMEOUT_MS = 20_000;
const MAX_COMMENT_PAGES = 20;

const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const readError = status => Object.assign(new Error("SOURCE_READ_FAILED"), status ? { status } : {});

// RPL-120: the decisions that the engine (runF4ExecuteOnce) and the read-only status list (f4-status.mjs) share. Each one
// is pure, or reads only the file it is given. Nothing runs at import time. The engine calls them with its own inputs;
// the status list calls the same functions with the stored records. Keep one copy, here.
// TASK_ID is the pattern of f4-e2e-driver.mjs (the driver is an entry point, so it keeps its own copy; the status test
// compares the two). The same pattern also appears in f4-auto-continue.mjs, and that file is not changed here.
export const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// The Checkpoint projection accepts a present dependsOn only when it is a list of non-empty strings (an absent key is fine).
export const wellFormedDependsOn = value => Array.isArray(value) && value.every(nonEmpty);
export const defaultTemporaryRoots = () => [os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])];

// Per-task input rules, in the engine's order. Returns the refusal code or null.
function taskInputProblem(item, tasks) {
  const task = Object.hasOwn(tasks, item.id) ? tasks[item.id] : null;
  if (!isObject(task) || !BRANCH.test(task.branch ?? "") || !nonEmpty(task.promptFile)
    || !path.isAbsolute(task.promptFile)) return "EXECUTION_TASK_INVALID";
  if (!JIRA_KEY.test(nonEmpty(item.primaryJira) ? item.primaryJira : item.id)) return "JIRA_KEY_INVALID";
  return null;
}

// The prompt text, or null when the file is missing, unreadable or empty.
function promptText(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  return nonEmpty(text) ? text : null;
}

// The Owner-recorded approvals of one task. The engine accepts exactly one entry that names a worktree.
export const ownerApprovalsFor = (approvals, taskId) =>
  Array.isArray(approvals) ? approvals.filter(entry => entry?.taskId === taskId) : [];

// Engine step 1: is an Attempt damaged, given the last Attempt id of the run history (or null) and whether a file exists
// when the Attempt is missing? A STARTING Attempt may be newer than the history (a crash in between), so it is not damaged.
export function attemptDamaged(attempt, lastRun, fileExists) {
  return attempt === null ? lastRun !== null || fileExists : attempt.state !== "STARTING" && attempt.attemptId !== lastRun;
}

// The engine's own RECOVERY_REQUIRED rule, read through the engine's inspect() on a one-off read-only view of the Attempt.
// Constructing it does no I/O: it only binds the functions it is given.
export function attemptNeedsRecovery(attempt) {
  const engine = createF4AutoContinue({ ledger: { readAttempt: () => attempt }, approvedScope: { objectiveId: "inspect", items: [] },
    readOwnerApproval: () => null, readWorktreeHead: () => null });
  return engine.inspect("inspect").status === "RECOVERY_REQUIRED";
}

// Engine step 2: the first READY row that has no unmet dependency, or that already has an Attempt. `ready` is in the
// Checkpoint's order: [{id, dependsOn}] with dependsOn already defaulted to []. dependsOn is well-formed here, because
// the Checkpoint projection (step 2, before this) already refused a malformed one. Returns {next, waiting}; `next` is
// null when none qualifies.
export function chooseNextReady({ ready, done, goal, hasAttempt }) {
  const waiting = [];
  for (const { id, dependsOn } of ready) {
    // A goal approval fixes the base commit before the predecessor ran, so it never covers a dependent task.
    const unmet = goal ? dependsOn : dependsOn.filter(dep => !done.has(dep));
    if (unmet.length === 0 || hasAttempt(id)) return { next: id, waiting };
    waiting.push({ taskId: id, dependsOn: unmet });
  }
  return { next: null, waiting };
}

// The Checkpoint schema has no dependsOn, so the projection gets the scope without it, as the engine does for its own
// saves. Only a well-formed value is removed: a malformed one stays, so the projection still rejects the scope.
export function checkpointScope(objective) {
  return { ...objective, items: objective.items.map(item => {
    if (!wellFormedDependsOn(item.dependsOn)) return item;
    const { dependsOn, ...rest } = item;
    return rest;
  }) };
}

// Jira comment body -> text for the whole-line approval match. Only top-level paragraphs count, and the runs of one
// paragraph stay on one line, so "**승인** 하지 않음" is not a line "승인". Anything else (quote, code, list, panel,
// mention, struck-through or code-formatted text) becomes a placeholder that no approval line can equal.
const OPAQUE = "\uFFFC";
const PLAIN_MARKS = new Set(["strong", "em", "underline", "textColor"]);
export function commentText(body) {
  if (typeof body === "string") return body;
  if (!isObject(body) || !Array.isArray(body.content)) return "";
  const inline = node => node?.type === "hardBreak" ? "\n"
    : node?.type === "text" && typeof node.text === "string" && (node.marks ?? []).every(mark => PLAIN_MARKS.has(mark?.type))
      ? node.text : OPAQUE;
  return body.content.map(block => block?.type === "paragraph" ? (block.content ?? []).map(inline).join("") : OPAQUE).join("\n");
}

// Read-only Jira reader. A scoped read token works only through api.atlassian.com, so the host is fixed here and the
// input file can choose just the cloud id. Redirects are refused, so the token never reaches another host. Errors
// carry the HTTP status only.
export function createJiraReader({ cloudId, email, token, fetchImpl = fetch }) {
  const headers = { accept: "application/json",
    authorization: `Basic ${Buffer.from(`${email}:${token}`, "utf8").toString("base64")}` };
  async function get(resource) {
    let response;
    try {
      response = await fetchImpl(`${JIRA_API}/${cloudId}/rest/api/3/${resource}`,
        { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    } catch { throw readError(); }
    if (response.status !== 200) throw readError(response.status);
    try { return await response.json(); } catch { throw readError(502); }
  }
  return {
    readJiraIssue: key => get(`issue/${encodeURIComponent(key)}?fields=updated,status`),
    // Every page is read. If the page limit is hit, `total` stays above the list length and the observer reports
    // PAGINATION instead of judging from a partial list.
    async readJiraComments(key) {
      const comments = [];
      let total = null;
      for (let page = 0; page < MAX_COMMENT_PAGES; page += 1) {
        const body = await get(`issue/${encodeURIComponent(key)}/comment?maxResults=100&startAt=${comments.length}`);
        if (!Array.isArray(body?.comments) || !Number.isSafeInteger(body.total)) throw readError(502);
        total = body.total;
        comments.push(...body.comments);
        if (comments.length >= total || body.comments.length === 0) break;
      }
      return { comments: comments.map(comment => ({ ...comment, body: commentText(comment?.body) })), total };
    },
  };
}

function ghGet(resource) {
  return new Promise((resolve, reject) => {
    execFile("gh", ["api", "--method", "GET", resource], { encoding: "utf8", timeout: READ_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) { reject(readError(Number(/\(HTTP (\d{3})\)/.exec(String(stderr))?.[1]) || undefined)); return; }
      try { resolve(JSON.parse(stdout)); } catch { reject(readError(502)); }
    });
  });
}

// Read-only GitHub reader over the operator's own `gh` login. A task's PR is the single PR from its named branch in
// this repository into the named base branch. More than one is ambiguous and is reported as unreadable, never guessed.
export function createGitHubReader({ repository, base, branches, get = ghGet }) {
  const owner = repository.split("/")[0];
  return {
    async prForTask(taskId) {
      const list = await get(`repos/${repository}/pulls?state=all&per_page=2&base=${encodeURIComponent(base)}`
        + `&head=${encodeURIComponent(`${owner}:${branches[taskId]}`)}`);
      if (!Array.isArray(list)) throw readError(502);
      if (list.length === 0) return null;
      return list.length === 1 ? { number: list[0]?.number } : {};
    },
    readGitHubPull: number => get(`repos/${repository}/pulls/${number}`),
    readGitHubChecks: sha => get(`repos/${repository}/commits/${sha}/check-runs?per_page=100`),
  };
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// The real path of a file or directory that may not exist yet: links in its existing ancestors are resolved.
function physicalPath(candidate) {
  let existing = path.resolve(candidate);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(existing), ...tail); } catch (error) {
      if (error?.code !== "ENOENT" || path.dirname(existing) === existing) throw error;
      tail.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
  }
}

// Validates `execution` and loads the prompts. Returns {ok:false, code} on the first problem; nothing has run by then.
// Input-only checks: no network, no lock, no write. The status list runs the same function before it reads any record.
export function loadConfig({ objective, execution, stateRoot, runDir, inputPath, temporaryRoots }) {
  const bad = (code, extra = {}) => ({ ok: false, code, ...extra });
  if (!isObject(execution)) return bad("EXECUTE_WIRING_REQUIRED");
  const { worktreePath, jira, github, codex, tasks } = execution;
  if ([stateRoot, runDir, worktreePath].some(value => !nonEmpty(value) || !path.isAbsolute(value))) {
    return bad("EXECUTION_PATH_INVALID");
  }
  if (!isObject(jira) || !CLOUD_ID.test(jira.cloudId ?? "") || !nonEmpty(jira.ownerAccountId)
    || !nonEmpty(jira.approvalLine) || /[\r\n]/.test(jira.approvalLine)) return bad("EXECUTION_JIRA_INVALID");
  if (!isObject(github) || !GITHUB_REPOSITORY.test(github.repository ?? "") || !BRANCH.test(github.base ?? "")) {
    return bad("EXECUTION_GITHUB_INVALID");
  }
  // model, effort and the numeric limits are judged by the runner (model policy, request checks). Only presence here.
  if (!isObject(codex) || [codex.configuredExecutablePath, codex.model, codex.effort].some(value => !nonEmpty(value))
    || (codex.modelMode !== undefined && !MODES.includes(codex.modelMode))
    || !Number.isInteger(codex.timeoutMs) || !Number.isFinite(codex.usageCeilingPercent)
    || (codex.writerCommit !== undefined && typeof codex.writerCommit !== "boolean")) return bad("EXECUTION_CODEX_INVALID");
  if (!isObject(tasks)) return bad("EXECUTION_TASK_INVALID");

  let worktree;
  try { worktree = fs.realpathSync(worktreePath); } catch { return bad("EXECUTION_PATH_INVALID"); }
  // The Codex workspace-write sandbox can write the worktree and the temp folders. Anything that decides a later run
  // (approvals, prompts, state) must therefore live outside both.
  const guarded = [stateRoot, runDir, ...(inputPath ? [inputPath] : [])];
  const prompts = {};
  const branches = {};
  for (const item of objective.items) {
    const problem = taskInputProblem(item, tasks);
    if (problem) return bad(problem, { taskId: item.id });
    const task = tasks[item.id];
    guarded.push(task.promptFile);
    branches[item.id] = task.branch;
    const text = promptText(task.promptFile);
    if (text === null) return bad("PROMPT_UNREADABLE", { taskId: item.id });
    prompts[item.id] = text;
  }
  // One branch must not stand for two tasks: one merged PR would then complete both.
  if (new Set(Object.values(branches)).size !== objective.items.length) return bad("EXECUTION_TASK_INVALID");
  try {
    const writable = [worktree, ...temporaryRoots.map(physicalPath)];
    if (guarded.map(physicalPath).some(file => writable.some(root => isInside(root, file)))) {
      return bad("EXECUTION_PATH_WRITABLE_BY_WRITER");
    }
  } catch { return bad("EXECUTION_PATH_INVALID"); }
  return { ok: true, worktree, prompts, branches, guarded };
}

// Exclusive run record. The physical state lock is synchronous, so it only guards this read-check-write; the record
// itself marks the whole asynchronous run. A record whose process is gone on this host is taken over. A live process,
// another host or an unreadable record refuses the run.
function acquireRunLock(location) {
  const token = randomUUID();
  const mine = { schema: "f4-execute-run/v1", token, pid: process.pid, host: os.hostname() };
  const outcome = withPhysicalStateLock(location, () => {
    const raw = readUserLocalState(location);
    const held = raw === null ? null : JSON.parse(raw);
    if (held !== null && held.token !== null) {
      if (held.host !== mine.host || !Number.isSafeInteger(held.pid) || held.pid <= 0) return { ok: false, held };
      try {
        process.kill(held.pid, 0);
        return { ok: false, held };
      } catch (error) { if (error?.code !== "ESRCH") return { ok: false, held }; }
    }
    publishUserLocalStateAtomically(location, JSON.stringify(mine));
    return { ok: true };
  });
  if (!outcome.ok) return outcome;
  return { ok: true, release() {
    withPhysicalStateLock(location, () => {
      const raw = readUserLocalState(location);
      if (raw !== null && JSON.parse(raw).token === token) {
        publishUserLocalStateAtomically(location, JSON.stringify({ ...mine, token: null }));
      }
    });
  } };
}

// Last started Attempt per task, `{taskId: attemptId}`, for one objective in one repository (every worktree).
function createRunHistory(anchor, objectiveId, env) {
  const name = createHash("sha256").update(objectiveId, "utf8").digest("hex");
  const location = resolveUserLocalStateLocation(anchor, `f4/execute-history-${name}.json`, { env });
  const load = () => {
    const raw = readUserLocalState(location);
    if (raw === null) return {};
    const record = JSON.parse(raw);
    if (record?.schema !== "f4-execute-history/v1" || !isObject(record.attempts)) throw new Error("HISTORY_INVALID");
    return record.attempts;
  };
  return {
    filePath: location.filePath,
    read: () => withPhysicalStateLock(location, load),
    // Written before the runner is called. A value that changed since `expected` was read means another run started
    // this task (for example from a second worktree), so this one must not.
    replace: (taskId, expected, attemptId) => withPhysicalStateLock(location, () => {
      const attempts = load();
      if ((attempts[taskId] ?? null) !== expected) throw new Error("HISTORY_CHANGED");
      publishUserLocalStateAtomically(location, JSON.stringify({ schema: "f4-execute-history/v1", objectiveId,
        attempts: { ...attempts, [taskId]: attemptId } }));
    }),
  };
}

const gitRead = (cwd, args) => new Promise((resolve, reject) => {
  // Fixed settings, so nothing configured in a worktree runs a program when it is read.
  execFile("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

const doneIds = checkpoint => (checkpoint?.inventory ?? []).filter(row => row.status === "DONE").map(row => row.id);

const samePlan = (left, right) => {
  const plain = ({ checkpointRevision, ...rest }) => JSON.parse(JSON.stringify(rest));
  return left !== null && isDeepStrictEqual(plain(left), plain(right));
};

/**
 * One `--execute` call. `objective` is already validated by the driver.
 *   readInput    () => {approvals, stateBinding} read again from the Owner's input file on every use, so a revoked
 *                approval or a changed pin is seen right before the Writer starts
 *   retryTaskId  the one FAILED/BLOCKED task the operator asked to run again, or null
 *   goalMode     take the approval from readInput().goalApproval instead of approvals (RPL-229)
 *   deps         verifyOwnerApproval: the Host's port, goal mode only. There is no default, and the CLI passes none.
 *                Test seams: jiraFetch, githubGet, runnerDeps, temporaryRoots, protectedPolicy
 */
export async function runF4ExecuteOnce({ objective, execution, readInput, stateRoot, runDir, inputPath = null,
  retryTaskId = null, goalMode = false, env = process.env, deps = {} }) {
  const runnerCalls = [];
  const finish = (status, code, extra = {}) => ({ mode: "EXECUTE", status, code, runnerCalls: runnerCalls.length, ...extra });
  const config = loadConfig({ objective, execution, stateRoot, runDir, inputPath,
    temporaryRoots: deps.temporaryRoots ?? defaultTemporaryRoots() });
  if (!config.ok) return finish("BLOCKED", config.code, config.taskId ? { taskId: config.taskId } : {});
  const { worktree, prompts, branches, guarded } = config;
  const ids = objective.items.map(item => item.id);
  if (retryTaskId !== null && !ids.includes(retryTaskId)) return finish("STOPPED", "OUT_OF_SCOPE", { taskId: retryTaskId });

  // The failure ledger and the Writer locks stay at their normal location, shared with cross-runtime-codex-run.mjs.
  // A separate copy per objective would let the same failure be counted from zero again.
  const ledgerOptions = { env, legacyCwd: worktree };
  let anchor;
  try {
    anchor = resolveLedgerAnchor(worktree);
    for (const taskId of ids) {
      const blocked = checkReleaseBlocker(anchor, { scope: taskId }, ledgerOptions);
      if (blocked.code === "RELEASE_BLOCKER") {
        return finish("STOPPED", "RELEASE_BLOCKER", { taskId, immediateReport: renderCriticalReport(blocked, {}) });
      }
    }
  } catch { return finish("BLOCKED", "FAILURE_LEDGER_UNAVAILABLE"); }

  // State root pin. The expected value comes from the Owner's input file, never from the state root itself.
  const stateRootOptions = { stateRootOverride: stateRoot };
  let lockLocation, binding;
  try {
    lockLocation = resolveUserLocalStateLocation(worktree, RUN_LOCK_FILE, stateRootOptions);
    binding = f4PhysicalStateBindingFromLocation({ ...lockLocation });
  } catch { return finish("BLOCKED", "STATE_ROOT_UNAVAILABLE"); }
  if (!binding.ok) return finish("BLOCKED", "STATE_ROOT_UNAVAILABLE");
  const pinned = () => { try { return readInput().stateBinding ?? null; } catch { return null; } };
  if (pinned() === null) return finish("BLOCKED", "STATE_BINDING_REQUIRED", { observedStateBinding: binding.value });
  if (!sameF4PhysicalStateBinding(pinned(), binding.value)) return finish("BLOCKED", "STATE_BINDING_MISMATCH");

  let history;
  try { history = createRunHistory(anchor, objective.objectiveId, env); } catch { return finish("BLOCKED", "RUN_HISTORY_UNAVAILABLE"); }
  // Inside the state root, the history would disappear together with the records it backs up.
  if (isInside(physicalPath(stateRoot), physicalPath(history.filePath))) return finish("BLOCKED", "STATE_ROOT_HOLDS_RUN_HISTORY");

  let gate = null, goal = null, records = null;
  if (goalMode) {
    const refused = await openGoal();
    if (refused) return refused;
  }

  const email = env[JIRA_EMAIL_ENV];
  const token = env[JIRA_TOKEN_ENV];
  if (!nonEmpty(email) || !nonEmpty(token)) {
    return finish("BLOCKED", "JIRA_READ_CREDENTIAL_REQUIRED", { missingEnv: [[JIRA_EMAIL_ENV, email], [JIRA_TOKEN_ENV, token]]
      .filter(([, value]) => !nonEmpty(value)).map(([name]) => name) });
  }
  const installed = readInstalledCapabilities(env);
  if (installed.state === "invalid") return finish("BLOCKED", "RUNTIME_CAPABILITIES_INVALID");

  // The second lock is shared by every worktree and state root of this repository: one Writer at a time (RPL-229).
  const locks = [];
  try {
    for (const locate of [() => lockLocation, () => resolveUserLocalStateLocation(anchor, REPOSITORY_LOCK_FILE, { env })]) {
      let lock;
      try { lock = acquireRunLock(locate()); } catch { return finish("BLOCKED", "EXECUTE_LOCK_UNAVAILABLE"); }
      if (!lock.ok) {
        return finish("BLOCKED", "EXECUTE_ALREADY_RUNNING", { holder: { pid: lock.held?.pid ?? null, host: lock.held?.host ?? null } });
      }
      locks.push(lock);
    }
    const result = await runLocked();
    return { ...result, ...writeEvidence(result) };
  } finally {
    for (const lock of locks.reverse()) lock.release();
  }

  // Goal mode only. Sets gate, goal and records, or returns the refusal.
  async function openGoal() {
    if (execution.codex.writerCommit !== true) return finish("BLOCKED", "GOAL_REQUIRES_WRITER_COMMIT");
    let policy;
    try { policy = deps.protectedPolicy ?? loadDeltaPolicy(); } catch { return finish("BLOCKED", "PROTECTED_POLICY_UNAVAILABLE"); }
    const readEnvironment = () => goalEnvironmentDigest({ env, codexHome: deps.runnerDeps?.codexHome,
      executable: execution.codex.configuredExecutablePath });
    gate = createGoalApprovalGate({ read: () => readInput().goalApproval, verifyHost: deps.verifyOwnerApproval, policy, git: gitRead,
      expected: { objective, repository: execution.github.repository, codex: execution.codex, branches, controlWorktree: worktree,
        promptDigests: Object.fromEntries(ids.map(id => [id, promptDigest(prompts[id])])), readEnvironment } });
    goal = await gate.check();
    if (goal.code) {
      let observed = {};
      if (goal.code === "GOAL_RUNTIME_CHANGED") {
        try { observed = { observedEnvironmentSha256: readEnvironment() }; } catch { /* the code alone is reported */ }
      }
      return finish("BLOCKED", goal.code, observed);
    }
    try {
      const writable = goal.record.approved_scope.tasks.map(task => fs.realpathSync(task.worktree_path));
      if (guarded.map(physicalPath).some(file => writable.some(root => isInside(root, file)))) {
        return finish("BLOCKED", "EXECUTION_PATH_WRITABLE_BY_WRITER");
      }
      const hit = await gate.protectedPath(goal.record);
      if (hit) return finish("BLOCKED", "GOAL_PROTECTED_PATH", hit);
      records = createGoalRecords(stateRoot, goal.digest);
      return goalHalted();
    } catch { return finish("BLOCKED", "GOAL_STATE_UNREADABLE"); }
  }

  function goalHalted() {
    const halted = records.readHalt();
    return halted ? finish("STOPPED", "GOAL_HALTED", { taskId: halted.taskId ?? null, haltCode: halted.code ?? null }) : null;
  }

  async function runLocked() {
    if (goal) {
      // Read again under the lock: the call that held it may have ended this approval in the meantime.
      let halted;
      try { halted = goalHalted(); } catch { return finish("BLOCKED", "GOAL_STATE_UNREADABLE"); }
      if (halted) return halted;
    }
    const objectiveId = objective.objectiveId;
    const created = createF4ScopePreservationCheckpointUserLocalStore({ cwd: worktree, stateRootOptions,
      userLocalState: { resolveUserLocalStateLocation, readUserLocalState, publishUserLocalStateAtomically, withPhysicalStateLock },
      expectedPhysicalStateBinding: { ...binding.value },
      verifyStateRootBinding: request => request.repository_cwd === worktree
        && sameF4PhysicalStateBinding(pinned(), request.physical_state) });
    if (!created.ok) return finish("BLOCKED", "CHECKPOINT_UNAVAILABLE");
    const store = created.value;
    const ledger = createContinuationLedger(stateRoot);

    let ranBefore;
    try { ranBefore = history.read(); } catch { return finish("BLOCKED", "RUN_HISTORY_UNAVAILABLE"); }

    const line = execution.jira.approvalLine.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const observe = createF4SourceObserver({ approvedScope: objective, ownerAccountId: execution.jira.ownerAccountId,
      // The whole line must match, so "승인하지 않음" is not read as "승인".
      approvalPattern: new RegExp(`^[ \\t]*${line}[ \\t]*$`, "m"),
      ...(goal ? { verifiedApprovalId: taskId => gate.taskOf(goal.record, taskId) ? goal.digest : null } : {}),
      ...createJiraReader({ cloudId: execution.jira.cloudId, email, token, fetchImpl: deps.jiraFetch }),
      ...createGitHubReader({ repository: execution.github.repository, base: execution.github.base, branches,
        get: deps.githubGet }) });

    const readHead = ({ worktreePath }) => new Promise((resolve, reject) => {
      execFile("git", ["-C", worktreePath, "rev-parse", "--verify", "HEAD"], { encoding: "utf8" },
        (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
    });
    let goalRefusal = null;
    // Exactly one record per task, for this worktree. Anything else is "no approval".
    const readOwnerApproval = async ({ taskId }) => {
      if (goal) {
        const now = await gate.check();
        if (now.code) { goalRefusal = now.code; throw new Error(now.code); }
        return gate.deriveTaskApproval(now, taskId);
      }
      const found = ownerApprovalsFor(readInput().approvals, taskId);
      if (found.length !== 1 || !nonEmpty(found[0].worktreePath)) return null;
      return fs.realpathSync(found[0].worktreePath) === worktree ? found[0] : null;
    };

    // The source is read once per call. The engine gets exactly this reading (see engineObservation below).
    const observed = await observe();
    if (observed.coverage !== "COMPLETE") {
      return finish("STOPPED", "PARTIAL_DISCOVERY", { partialReasons: observed.partialReasons });
    }
    const statusOf = new Map(observed.observations.map(row => [row.id, row.status]));
    const read = () => store.readCheckpoint({ objectiveId });
    let stored = await read();
    if (!stored.ok) return finish("BLOCKED", "CHECKPOINT_UNAVAILABLE");
    const regressed = doneIds(stored.value).find(id => statusOf.get(id) !== "DONE");
    if (regressed !== undefined) {
      return finish("STOPPED", "DONE_REGRESSED", { taskId: regressed, observedStatus: statusOf.get(regressed) ?? null });
    }
    const priorRevision = checkpoint => checkpoint?.sourceCoverage.find(row => row.uri === observed.sourceUri)?.revision ?? null;

    // The engine continues to the next task by itself when a completion is confirmed. Stage 1 starts tasks only at the
    // one dispatch below, so the engine never sees another READY task:
    // - while an earlier completion is recorded, READY rows are held as WAITING under a distinct revision;
    // - after this call's own run, the source counts as unread, so its completion is confirmed by a later call.
    let engineObservation = null;
    const holdOthers = checkpoint => ({ ...observed, sourceRevision: `${observed.sourceRevision}/hold`,
      expectedPriorRevision: priorRevision(checkpoint),
      observations: observed.observations.map(row => row.status === "READY" ? { ...row, status: "WAITING" } : row) });
    const unread = checkpoint => ({ ...observed, sourceRevision: null, expectedPriorRevision: priorRevision(checkpoint),
      coverage: "PARTIAL_DISCOVERY", partialReasons: ["UNKNOWN"], observations: [] });

    const worktreeOf = taskId => goal ? gate.taskOf(goal.record, taskId).worktree_path : worktree;
    // Right before the runner commits: still approved, nobody else committed, and only approved, unprotected files changed.
    const goalCommitAllowed = async (taskId, changed) => {
      const now = await gate.check();
      const task = gate.taskOf(goal.record, taskId);
      goalRefusal = now.code ?? await gate.worktreeProblem(task, task.base_revision) ?? gate.changedPathsProblem(task, changed);
      return goalRefusal === null;
    };

    let runnerResult = null;
    const engine = createF4AutoContinue({
      ledger, checkpointStore: store, approvedScope: objective, readOwnerApproval, readWorktreeHead: readHead,
      observeSource: async () => engineObservation,
      newAttemptId: () => randomUUID(),
      buildRequest: ({ taskId, attemptId, sourceRevision, checkpoint }) => {
        const approval = goal ? gate.deriveTaskApproval(goal, taskId)
          : readInput().approvals.find(entry => entry?.taskId === taskId);
        if (goal) records.startRun({ taskId, attemptId });
        history.replace(taskId, ranBefore[taskId] ?? null, attemptId);
        const { configuredExecutablePath, model, effort, timeoutMs, usageCeilingPercent, writerCommit, modelMode } = execution.codex;
        return { taskId, attemptId, sourceRevision, checkpointRevision: checkpoint.checkpointRevision,
          mode: "NEW", configuredExecutablePath, model, effort, timeoutMs, usageCeilingPercent,
          promptText: prompts[taskId], worktreeRoots: [],
          ...(goal ? { confineWrites: true, preCommitCheck: changed => goalCommitAllowed(taskId, changed) } : {}),
          ...(writerCommit === undefined ? {} : { writerCommit }),
          ...(modelMode === undefined ? {} : { modelMode }),
          writerLease: { taskId, attemptId, worktreePath: approval?.worktreePath, ownerApproval: approval,
            ownerApprovalRef: ownerApprovalDigest(approval) } };
      },
      failureGate: async ({ taskId, invariantKey }) => checkCodeRetry(anchor, { scope: taskId, invariantKey,
        candidateHeadSha: await readHead({ worktreePath: worktreeOf(taskId) }) }, ledgerOptions),
      runner: async request => {
        if (runnerCalls.length > 0) return { status: "BLOCKED", code: "ONE_TASK_PER_CALL" };
        runnerCalls.push({ taskId: request.taskId, attemptId: request.attemptId });
        // `request` is passed as an object, never as JSON: it carries preStartCheck, the engine's last approval and
        // dependency check right before the Writer starts.
        runnerResult = await runCodexRequest(request, { ...(deps.runnerDeps ?? {}), env: deps.runnerDeps?.env ?? env,
          modelPolicyRole: "writer", runtimeCapabilities: installed.value,
          failureLedger: { record: input => recordFailure(anchor, input, ledgerOptions) },
          failureGate: () => {
            const decision = evaluateScopeFailures(anchor, { scope: request.taskId }, ledgerOptions);
            return decision.status === "ALLOW" ? null : decision;
          } });
        return runnerResult;
      },
    });

    // 1. Attempts left by earlier calls. An unproven one stops everything; a finished one must be confirmed first.
    // Goal mode: `executed` holds the tasks whose run was proven under this approval, DONE or not. Only for such a task
    // the chain may go on without DONE, and only to a task that it cannot affect (step 3).
    const executed = new Map();
    for (const taskId of ids) {
      const attempt = ledger.readAttempt(taskId);
      const lastRun = ranBefore[taskId] ?? null;
      // Unreadable, removed, or an older copy. A STARTING Attempt may be newer than the history (crash in between).
      const damaged = attemptDamaged(attempt, lastRun,
        attempt === null && fs.existsSync(path.join(stateRoot, "f4-continue", `attempt-${taskId}.json`)));
      if (damaged) return finish("STOPPED", "ATTEMPT_RECORD_DAMAGED", { taskId, lastAttemptId: lastRun });
      if (attempt === null) continue;
      if (engine.inspect(taskId).status === "RECOVERY_REQUIRED") {
        return finish("STOPPED", "RECOVERY_REQUIRED", { taskId, attemptId: attempt.attemptId });
      }
      if (goal) {
        let execution;
        try { execution = records.readExecution(taskId); } catch { return finish("STOPPED", "GOAL_STATE_UNREADABLE", { taskId }); }
        if (execution !== null && execution.attemptId !== attempt.attemptId) return finish("STOPPED", "GOAL_STATE_UNREADABLE", { taskId });
        if (execution !== null) executed.set(taskId, execution);
      }
      const settledRun = ["DISPATCHED", "COMPLETED"].includes(attempt.state);
      // Goal mode: a failed or refused run may have left changes, so its effect on the other tasks is unknown. This does
      // not depend on the approval version, on the task being in the approval, or on what Jira says apart from DONE.
      if (goal && !settledRun && !doneIds(stored.value).includes(taskId) && statusOf.get(taskId) !== "DONE") {
        return finish("STOPPED", "PRIOR_RUN_UNPROVEN", { taskId, attemptId: attempt.attemptId, attemptState: attempt.state });
      }
      if (!settledRun || doneIds(stored.value).includes(taskId)) continue;
      if (statusOf.get(taskId) !== "DONE") {
        if (executed.has(taskId) && attempt.state === "COMPLETED") continue;
        return finish("STOPPED", "COMPLETION_NOT_CONFIRMED_BY_SOURCE", { taskId, attemptId: attempt.attemptId });
      }
      const event = ledger.readEvent(`cli-runner:cli:${attempt.attemptId}`)?.event ?? null;
      // A crash right after the run can leave no event. The Attempt still proves the run; only prHead is unknown.
      if (event === null && attempt.state === "COMPLETED") {
        return finish("STOPPED", "RECOVERY_REQUIRED", { taskId, attemptId: attempt.attemptId });
      }
      engineObservation = holdOthers(stored.value);
      const settled = await engine.resume(event ?? { source: "cli-runner", eventId: `cli:${attempt.attemptId}`, taskId,
        attemptId: attempt.attemptId, sourceRevision: attempt.sourceRevision, status: attempt.runnerStatus, prHead: null });
      stored = await read();
      if (!stored.ok) return finish("BLOCKED", "CHECKPOINT_UNAVAILABLE");
      if (!doneIds(stored.value).includes(taskId)) {
        const step = settled.last ?? settled;
        return finish("STOPPED", step.code ?? "COMPLETION_NOT_SAVED", { taskId, attemptId: attempt.attemptId });
      }
    }

    // 2. Store this reading and choose the next task: the first READY row, passing over rows that never ran and whose
    // predecessors are not DONE. A READY row that already has an Attempt is never passed over.
    const current = stored.value;
    const project = nextReadyId => createF4ScopePreservingCheckpoint({ approvedScope: checkpointScope(objective),
      currentCheckpoint: current, expectedCheckpointRevision: current?.checkpointRevision ?? null,
      refresh: { ...observed, expectedPriorRevision: priorRevision(current) }, recentExecution: null, nextReadyId, stopReason: null });
    const first = project(null);
    if (!first.ok) return finish("STOPPED", first.reason ?? "CHECKPOINT_REJECTED");
    const done = new Set(doneIds(first.checkpoint));
    const ready = first.checkpoint.inventory.filter(entry => entry.scopeMember && entry.status === "READY" && !executed.has(entry.id))
      .map(row => ({ id: row.id, dependsOn: objective.items.find(item => item.id === row.id).dependsOn ?? [] }));
    const { next, waiting } = chooseNextReady({ ready, done, goal, hasAttempt: id => ledger.readAttempt(id) !== null });
    const projected = next === null ? first : project(next);
    if (!projected.ok) return finish("STOPPED", projected.reason ?? "CHECKPOINT_REJECTED");
    if (!samePlan(current, projected.checkpoint)) {
      const saved = await store.compareAndSetCheckpoint({ objectiveId, expectedRevision: current?.checkpointRevision ?? null,
        checkpoint: projected.checkpoint });
      if (!saved.ok) return finish("STOPPED", "CHECKPOINT_CONFLICT");
    }
    if (next === null) {
      if (projected.checkpoint.goalDoneEligible) return finish("GOAL_DONE", null);
      const awaiting = [...executed.keys()].filter(id => !done.has(id));
      if (goal && waiting.length > 0) {
        return finish("STOPPED", waiting.some(row => row.dependsOn.some(dep => !done.has(dep))) ? "DEPENDS_ON_UNFINISHED"
          : "DEPENDENT_NEEDS_TASK_APPROVAL", { waiting, awaiting });
      }
      if (awaiting.length > 0) return finish("EXECUTION_VERIFIED", "AWAITING_SOURCE_COMPLETION", { awaiting });
      return waiting.length > 0 ? finish("STOPPED", "DEPENDS_ON_UNFINISHED", { waiting })
        : finish("STOPPED", projected.checkpoint.stopReason ?? "NO_VERIFIED_READY");
    }
    if (retryTaskId !== null && retryTaskId !== next) {
      return finish("STOPPED", "NOT_AFTER_COMPLETION", { taskId: retryTaskId, blockingTaskId: next });
    }
    const prior = ledger.readAttempt(next);
    if (prior !== null && retryTaskId !== next) {
      return finish("STOPPED", "RETRY_NOT_REQUESTED", { taskId: next, attemptId: prior.attemptId, attemptState: prior.state,
        attemptCode: prior.code ?? null });
    }
    if (prior === null && retryTaskId === next) return finish("STOPPED", "NO_SETTLED_ATTEMPT", { taskId: next });

    // 3. The normal order is: A finishes, the Owner approves B on the new HEAD, the next call runs B. Until then B gets
    // no Attempt, so it does not need a retry later. The engine still runs its own approval gate after this.
    let approval = null;
    try { approval = await readOwnerApproval({ taskId: next }); } catch { /* reported as required below */ }
    if (approval === null) return finish("STOPPED", goalRefusal ?? "OWNER_APPROVAL_REQUIRED", { taskId: next });
    if (goal) {
      const task = gate.taskOf(goal.record, next);
      const code = await gate.worktreeProblem(task, task.base_revision);
      if (code) return finish("STOPPED", code, { taskId: next });
      for (const [priorId, execution] of executed) {
        const influence = await gate.influenceProblem(goal.record, next, priorId, execution);
        if (influence) return finish("STOPPED", influence, { taskId: next, priorTaskId: priorId });
      }
      let budget;
      try { budget = budgetProblem(goal.record, records.spent()); } catch { return finish("STOPPED", "GOAL_STATE_UNREADABLE", { taskId: next }); }
      if (budget) return finish("STOPPED", budget, { taskId: next });
    }
    let head = null;
    try { head = await readHead({ worktreePath: worktreeOf(next) }); } catch { return finish("BLOCKED", "WORKTREE_HEAD_UNREADABLE"); }
    if (head !== approval.revision) return finish("STOPPED", "OWNER_APPROVAL_STALE", { taskId: next, worktreeHead: head });

    // 4. The one run of this call.
    const latest = await read();
    if (!latest.ok || !latest.value) return finish("BLOCKED", "CHECKPOINT_UNAVAILABLE");
    const dispatched = await engine.dispatch(next, latest.value);
    const ran = { taskId: next, attemptId: dispatched.attemptId ?? null, runner: runnerResult === null ? null
      : { status: runnerResult.status ?? null, code: runnerResult.code ?? null, postHead: runnerResult.writer?.postHead ?? null } };
    // Goal mode: a run that was started and is not proven ends this approval. Only a new approval version goes on.
    let proven = null;
    if (goal && runnerResult !== null) {
      const { input_tokens: input, output_tokens: output } = runnerResult.usage ?? {};
      const known = Number.isSafeInteger(input) && Number.isSafeInteger(output);
      let code = goalRefusal ?? (dispatched.status === "DISPATCHED" ? null : dispatched.code ?? "DISPATCH_REFUSED");
      if (code === null) {
        const checked = await gate.verifyExecution(gate.taskOf(goal.record, next), runnerResult.writer);
        code = checked.code ?? (await gate.check()).code;
        proven = code ? null : checked.evidence;
      }
      try { records.finishRun({ ...runnerCalls[0], tokens: known ? input + output : null }); } catch { code ??= "GOAL_STATE_UNREADABLE"; }
      if (code) {
        // If this write fails too, the next call still stops: the Attempt has no EXECUTION_VERIFIED record (step 1).
        try { records.halt({ taskId: next, attemptId: ran.attemptId, code }); } catch { return finish("STOPPED", code, { ...ran, haltRecorded: false }); }
        return finish("STOPPED", code, ran);
      }
    }
    if (dispatched.status !== "DISPATCHED") return finish("STOPPED", goalRefusal ?? dispatched.code ?? "DISPATCH_REFUSED", ran);
    engineObservation = unread(latest.value);
    const { last } = await engine.onCompletion(dispatched.completion);
    if (proven && last.code === "COMPLETION_NOT_CONFIRMED_BY_SOURCE") {
      // Written last: a crash before this line leaves a finished run without proof, and the next call stops on it.
      try { records.saveExecution({ taskId: next, attemptId: ran.attemptId, ...proven }); }
      catch { return finish("STOPPED", "GOAL_STATE_UNREADABLE", ran); }
      return finish("EXECUTION_VERIFIED", "NEXT_TASK_ALLOWED", ran);
    }
    // The only expected answer is "not confirmed yet". Anything else is reported as it is, never as finished.
    return last.code === "COMPLETION_NOT_CONFIRMED_BY_SOURCE"
      ? finish("TASK_FINISHED", "AWAITING_SOURCE_COMPLETION", ran) : finish("STOPPED", last.code ?? last.status, ran);
  }

  // Ids, states and codes only: no prompt, request body, comment text or token. One file per call.
  function writeEvidence(result) {
    const evidencePath = path.join(runDir, `f4-execute-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}.json`);
    const ledger = createContinuationLedger(stateRoot);
    const attempts = ids.map(taskId => {
      const attempt = ledger.readAttempt(taskId);
      return { taskId, attemptId: attempt?.attemptId ?? null, state: attempt?.state ?? null, code: attempt?.code ?? null };
    });
    try {
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(evidencePath, `${JSON.stringify({ schema: "f4-execute-evidence/v1",
        objectiveId: objective.objectiveId, result, attempts, calls: runnerCalls }, null, 2)}\n`, { flag: "wx" });
      return { evidencePath };
    } catch { return { evidencePath: null, evidenceCode: "EVIDENCE_WRITE_FAILED" }; }
  }
}

/**
 * One goal call (RPL-229): runs the approved tasks one after another until nothing more may start. Each step is a whole
 * runF4ExecuteOnce call with its own locks and a fresh read of the sources and the approval, so there is no second path.
 */
export async function runF4GoalExecute(options) {
  const steps = [];
  let result;
  do {
    result = await runF4ExecuteOnce({ ...options, goalMode: true });
    steps.push({ status: result.status, code: result.code, taskId: result.taskId ?? null, runnerCalls: result.runnerCalls });
  } while (result.status === "EXECUTION_VERIFIED" && result.code === "NEXT_TASK_ALLOWED" && steps.length <= options.objective.items.length);
  return { ...result, runnerCalls: steps.reduce((sum, step) => sum + step.runnerCalls, 0), steps };
}
