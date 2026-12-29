// RPL-229: one Owner approval for a goal of several independent tasks. This module decides, and stores what was decided.
// It starts nothing and creates no approval. `f4-execute-wiring.mjs` calls it.
//
// - The approval record is only a claim. It counts after the Host's verifier confirms, for this exact digest, that the
//   authenticated Owner approved it and it is still active. F4 implements no identity provider: without a verifier every
//   goal run is refused. Jira/GitHub comment text and author names are never an input.
// - Every task has its own worktree, branch and base commit, so a task never contains the unmerged code of another one,
//   and a HEAD that is not the approved base means somebody else committed.
// - EXECUTION_VERIFIED means "the approved executor ran this task and made this one commit inside the approved paths".
//   It is not DONE and is never written to the Checkpoint. DONE still needs Jira done + PR merged + checks green.
// - Anything that cannot be confirmed is a refusal.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { requestedModelMode } from "./cross-runtime-codex-exec.mjs";
import { ownerApprovalDigest } from "./cross-runtime-codex-runner.mjs";
import { isOwnerConfirmPath } from "./merge-boundary.mjs";
import { installedCapabilitiesPath, MODES, resolveExecutionPolicyPath } from "./model-policy.mjs";

export const GOAL_APPROVAL_SCHEMA = "f4-goal-approval/v1";
// Exactly these. Push, merge, Jira, deploy and install can never be part of a goal approval.
export const GOAL_ACTIONS = Object.freeze(["action.files.modify", "action.git.commit"]);

const RECORD_KEYS = ["approval_schema_version", "approval_ref", "approval_artifact_version", "approval_status", "approval_type",
  "approved_actions", "approved_by", "approved_at", "expires_at", "approved_scope"];
const SCOPE_KEYS = ["objective_id", "scope_revision", "items_sha256", "repository", "runtime", "environment_sha256", "limits", "tasks"];
const RUNTIME_KEYS = ["configuredExecutablePath", "model", "effort", "timeoutMs", "usageCeilingPercent"];
// RPL-120: runtime.modelMode is optional. Absent means standard, so older approvals keep their shape and digest.
const runtimeShapeValid = runtime => isObject(runtime) && MODES.includes(requestedModelMode(runtime))
  && exactKeys(runtime, [...RUNTIME_KEYS, ...(Object.hasOwn(runtime, "modelMode") ? ["modelMode"] : [])]);
const LIMIT_KEYS = ["max_runs", "max_total_tokens", "max_concurrent_writers"];
const TASK_KEYS = ["task_id", "worktree_path", "branch", "base_revision", "paths", "prompt_sha256", "independent_of"];
const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256 = /^[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value) && isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
const instant = value => typeof value === "string" && INSTANT.test(value) ? Date.parse(value) : Number.NaN;

export const goalApprovalDigest = record => ownerApprovalDigest(record);
// What the goal says about each task: its order, its Jira issue and what it depends on.
export const goalItemsDigest = items => promptDigest(JSON.stringify(items.map(item => [item.id, item.primaryJira ?? null, item.dependsOn ?? null])));
export const promptDigest = text => createHash("sha256").update(text, "utf8").digest("hex");

const isInside = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

// Same entry form as the runner's scope: "dir/" covers a folder, "file" covers exactly one path.
function validPaths(paths) {
  return Array.isArray(paths) && paths.length > 0 && paths.length <= 256 && paths.every(entry =>
    nonEmpty(entry) && entry.length <= 512 && !entry.startsWith("/") && !/[\\\0]|^[A-Za-z]:/.test(entry)
    && !entry.replace(/\/$/, "").split("/").some(segment => ["", ".", ".."].includes(segment)));
}
// Compared in lower case, because two spellings can be one file on a case-insensitive disk.
export function pathsOverlap(left, right) {
  const covers = (a, b) => a === b || (a.endsWith("/") && b.startsWith(a)) || `${a}/` === b;
  return left.some(a => right.some(b => covers(a.toLowerCase(), b.toLowerCase()) || covers(b.toLowerCase(), a.toLowerCase())));
}

// Files that decide how other code is built, installed, configured or instructed. A task that changed one may affect
// every other task, whatever the approved paths say.
const SHARED_FILE = /^(?:package\.json|.*lock(?:\.json|\.ya?ml|b)?|go\.(?:mod|sum|work)|cargo\.toml|requirements[^/]*\.txt|pyproject\.toml|pipfile|setup\.(?:py|cfg)|gemfile|.*\.gradle(?:\.kts)?|gradle\.properties|.*\.versions\.toml|pom\.xml|dockerfile.*|.*compose.*\.ya?ml|makefile|cmakelists\.txt|tsconfig.*\.json|.*\.config\.[cm]?[jt]s|agents.*\.md|claude\.md|.*\.(?:sql|proto|tf|env))$/;
export function isSharedImpactPath(file) {
  const segments = file.toLowerCase().split("/");
  return segments.some(segment => segment.startsWith(".")) || SHARED_FILE.test(segments.at(-1));
}

/**
 * Digest of the user-level settings that decide what a Codex run may do: model policy, runtime capabilities, Codex
 * config and Codex instructions, plus the identity of the executable. Contents are hashed, never returned.
 */
export function goalEnvironmentDigest({ env = process.env, codexHome = null, executable }) {
  const home = codexHome || env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const hash = createHash("sha256");
  for (const file of [resolveExecutionPolicyPath(env).path, installedCapabilitiesPath(env), path.join(home, "config.toml"),
    path.join(home, "AGENTS.md"), path.join(home, "AGENTS.override.md")]) {
    let content = null;
    try { content = fs.readFileSync(file); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    hash.update(content === null ? "absent;" : `${content.length}:`).update(content ?? "");
  }
  const real = fs.realpathSync(executable);
  const stat = fs.statSync(real);
  return hash.update(JSON.stringify([real, stat.size, stat.mtimeMs])).digest("hex");
}

// Shape and internal consistency. Returns null or a refusal code.
function shapeProblem(record) {
  if (!exactKeys(record, RECORD_KEYS) || record.approval_schema_version !== GOAL_APPROVAL_SCHEMA
    || record.approval_type !== "execution_scope" || !nonEmpty(record.approval_ref) || !nonEmpty(record.approved_by)
    || !Number.isSafeInteger(record.approval_artifact_version) || record.approval_artifact_version < 1) return "GOAL_APPROVAL_INVALID";
  if (record.approval_status !== "active") return "GOAL_APPROVAL_NOT_ACTIVE";
  if (!isDeepStrictEqual(record.approved_actions, [...GOAL_ACTIONS])) return "GOAL_ACTIONS_NOT_ALLOWED";
  if (!(instant(record.approved_at) < instant(record.expires_at))) return "GOAL_APPROVAL_INVALID";
  const scope = record.approved_scope;
  if (!exactKeys(scope, SCOPE_KEYS) || !runtimeShapeValid(scope.runtime) || !exactKeys(scope.limits, LIMIT_KEYS)
    || !SHA256.test(scope.environment_sha256 ?? "") || !Array.isArray(scope.tasks) || scope.tasks.length === 0) {
    return "GOAL_APPROVAL_INVALID";
  }
  const { max_runs: runs, max_total_tokens: tokens, max_concurrent_writers: writers } = scope.limits;
  if (!Number.isSafeInteger(runs) || runs < 1 || !(tokens === null || (Number.isSafeInteger(tokens) && tokens > 0))) {
    return "GOAL_APPROVAL_INVALID";
  }
  if (writers !== 1) return "GOAL_CONCURRENCY_NOT_ALLOWED";
  const ids = scope.tasks.map(task => task?.task_id);
  if (new Set(ids).size !== ids.length) return "GOAL_APPROVAL_INVALID";
  for (const task of scope.tasks) {
    if (!exactKeys(task, TASK_KEYS) || !nonEmpty(task.task_id) || !nonEmpty(task.worktree_path)
      || !path.isAbsolute(task.worktree_path) || !nonEmpty(task.branch) || !REVISION.test(task.base_revision ?? "")
      || !validPaths(task.paths) || !SHA256.test(task.prompt_sha256 ?? "") || !Array.isArray(task.independent_of)
      || !task.independent_of.every(id => id !== task.task_id && ids.includes(id))) return "GOAL_APPROVAL_INVALID";
  }
  return null;
}

/**
 * deps:
 *   read          () => the approval record, read again on every check
 *   verifyHost    async (request) => evidence. The Host's port. It must check the authenticated Owner itself; the request
 *                 holds claims to compare, never the source of the expected identity.
 *   expected      { objective, repository, codex, branches, promptDigests, controlWorktree, readEnvironment }
 *   git           async (cwd, args) => stdout
 *   policy        the protected-path policy ({delta})
 *   now           () => ms
 */
export function createGoalApprovalGate({ read, verifyHost, expected, git, policy, now = Date.now }) {
  let pinnedDigest = null;

  function recordProblem(record) {
    const shape = shapeProblem(record);
    if (shape) return shape;
    const scope = record.approved_scope;
    const { objective, codex, branches, promptDigests } = expected;
    if (scope.objective_id !== objective.objectiveId || scope.scope_revision !== objective.scopeRevision
      || scope.items_sha256 !== goalItemsDigest(objective.items) || scope.repository !== expected.repository) return "GOAL_SCOPE_MISMATCH";
    if (RUNTIME_KEYS.some(key => scope.runtime[key] !== codex[key])
      || requestedModelMode(scope.runtime) !== requestedModelMode(codex)) return "GOAL_RUNTIME_CHANGED";
    let environment;
    try { environment = expected.readEnvironment(); } catch { return "GOAL_RUNTIME_CHANGED"; }
    if (environment !== scope.environment_sha256) return "GOAL_RUNTIME_CHANGED";
    const roots = [expected.controlWorktree];
    for (const task of scope.tasks) {
      if (!objective.items.some(item => item.id === task.task_id) || branches[task.task_id] !== task.branch) return "GOAL_SCOPE_MISMATCH";
      if (promptDigests[task.task_id] !== task.prompt_sha256) return "GOAL_PROMPT_CHANGED";
      let real;
      try { real = fs.realpathSync(task.worktree_path); } catch { return "GOAL_WORKTREE_INVALID"; }
      if (roots.some(root => isInside(root, real) || isInside(real, root))) return "GOAL_WORKTREE_SHARED";
      roots.push(real);
    }
    const time = now();
    if (instant(record.approved_at) > time) return "GOAL_APPROVAL_INVALID";
    return time >= instant(record.expires_at) ? "GOAL_APPROVAL_EXPIRED" : null;
  }

  // record -> Host -> the same record. Returns {code, record, digest}; code null means approved right now.
  async function check() {
    let record;
    try { record = read(); } catch { return { code: "GOAL_APPROVAL_REQUIRED" }; }
    if (!isObject(record)) return { code: "GOAL_APPROVAL_REQUIRED" };
    const problem = recordProblem(record);
    if (problem) return { code: problem };
    const digest = goalApprovalDigest(record);
    if (pinnedDigest !== null && digest !== pinnedDigest) return { code: "GOAL_APPROVAL_CHANGED" };
    if (typeof verifyHost !== "function") return { code: "OWNER_IDENTITY_UNVERIFIED", digest };
    const claim = { binding_kind: "f4_goal_approval", approval_ref: record.approval_ref,
      approval_artifact_version: record.approval_artifact_version, approval_digest: digest,
      objective_id: record.approved_scope.objective_id, scope_revision: record.approved_scope.scope_revision,
      approved_by: record.approved_by, expires_at: record.expires_at };
    let evidence;
    try { evidence = await verifyHost(Object.freeze({ ...claim })); } catch { return { code: "OWNER_IDENTITY_UNVERIFIED", digest }; }
    if (!isObject(evidence)) return { code: "OWNER_IDENTITY_UNVERIFIED", digest };
    if (evidence.status === "revoked" || evidence.status === "superseded") return { code: "GOAL_APPROVAL_REVOKED", digest };
    const { approved_by: owner, ...bound } = claim;
    if (evidence.verified !== true || evidence.status !== "active" || evidence.owner_id !== owner
      || Object.entries(bound).some(([key, value]) => evidence[key] !== value)) return { code: "OWNER_IDENTITY_UNVERIFIED", digest };
    // The Host call is an await: the record, the environment and the clock are looked at once more after it.
    let again;
    try { again = read(); } catch { return { code: "GOAL_APPROVAL_CHANGED", digest }; }
    if (!isObject(again) || goalApprovalDigest(again) !== digest) return { code: "GOAL_APPROVAL_CHANGED", digest };
    const late = recordProblem(again);
    if (late) return { code: late, digest };
    pinnedDigest ??= digest;
    return { code: null, record: again, digest };
  }

  const taskOf = (record, taskId) => record.approved_scope.tasks.find(task => task.task_id === taskId) ?? null;

  // The per-task approval in the shape that the engine and the runner already check. null when the goal lacks the task.
  function deriveTaskApproval({ record, digest }, taskId) {
    const task = taskOf(record, taskId);
    return task === null ? null : { taskId, worktreePath: task.worktree_path, revision: task.base_revision,
      scope: [...task.paths], goalApprovalDigest: digest };
  }

  // A goal must not carry a file that needs the Owner each time. Files that exist at the base are looked up; a new one
  // is caught by `changedPathsProblem` before the commit.
  async function protectedPath(record) {
    for (const task of record.approved_scope.tasks) {
      const named = task.paths.filter(entry => !entry.endsWith("/"));
      const listed = (await git(task.worktree_path, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", task.base_revision, "--",
        ...task.paths])).split("\0").filter(Boolean);
      const hit = [...named, ...listed].find(file => isOwnerConfirmPath(file, policy));
      if (hit !== undefined) return { taskId: task.task_id, path: hit };
    }
    return null;
  }

  const inPaths = (file, paths) => paths.some(entry => entry.endsWith("/") ? file.startsWith(entry) : file === entry);
  function changedPathsProblem(task, changed) {
    if (!Array.isArray(changed) || changed.length === 0) return "NO_CHANGES";
    if (changed.some(file => typeof file !== "string" || !inPaths(file, task.paths))) return "SCOPE_EXCEEDED";
    return changed.some(file => isOwnerConfirmPath(file, policy)) ? "GOAL_PROTECTED_PATH" : null;
  }

  const commonDir = async cwd => (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  const readHead = async cwd => (await git(cwd, ["rev-parse", "--verify", "HEAD"])).trim();

  // The task's worktree is on its approved branch, at `revision`.
  async function worktreeProblem(task, revision) {
    try {
      // The one-Writer lock belongs to one repository, so a clone elsewhere would escape it.
      if (await commonDir(task.worktree_path) !== await commonDir(expected.controlWorktree)) return "GOAL_WORKTREE_INVALID";
      if ((await git(task.worktree_path, ["symbolic-ref", "-q", "HEAD"])).trim() !== `refs/heads/${task.branch}`) return "GOAL_BRANCH_MISMATCH";
      return await readHead(task.worktree_path) === revision ? null : "FOREIGN_COMMIT";
    } catch { return "GOAL_WORKTREE_INVALID"; }
  }

  /** What the run actually did, read from git and not from the runner's word. {code} or {evidence}. */
  async function verifyExecution(task, writer) {
    try {
      const { task_id: taskId, worktree_path: cwd, base_revision: base } = task;
      if (writer?.taskId !== taskId || writer.preHead !== base) return { code: "EXECUTION_UNPROVEN" };
      if (!REVISION.test(writer.commit ?? "")) return { code: await readHead(cwd) === base ? "NO_CHANGES" : "FOREIGN_COMMIT" };
      const moved = await worktreeProblem(task, writer.commit);
      if (moved) return { code: moved };
      const [, ...parents] = (await git(cwd, ["rev-list", "--parents", "-n", "1", writer.commit])).trim().split(" ");
      if (!isDeepStrictEqual(parents, [base])) return { code: "FOREIGN_COMMIT" };
      const paths = (await git(cwd, ["diff", "--no-ext-diff", "--no-renames", "-z", "--name-only", base, writer.commit]))
        .split("\0").filter(Boolean);
      const problem = changedPathsProblem(task, paths);
      return problem ? { code: problem } : { evidence: { commit: writer.commit, paths } };
    } catch { return { code: "EXECUTION_UNPROVEN" }; }
  }

  /**
   * May `next` start although `prior` ran in this goal and is not DONE (or is)? null = every effect is ruled out.
   * `execution` is the EXECUTION_VERIFIED record of `prior`.
   */
  async function influenceProblem(record, nextId, priorId, execution) {
    const next = taskOf(record, nextId);
    const prior = taskOf(record, priorId);
    const itemOf = id => expected.objective.items.find(item => item.id === id);
    if (next === null || prior === null || !isObject(execution)) return "INDEPENDENCE_UNKNOWN";
    // Order: neither may name the other. Meaning (code, runtime, data): only the Owner can state it, in the approval.
    if ([[nextId, priorId], [priorId, nextId]].some(([id, other]) => !Array.isArray(itemOf(id)?.dependsOn)
      || itemOf(id).dependsOn.includes(other))) return "INDEPENDENCE_UNKNOWN";
    if (!next.independent_of.includes(priorId)) return "INDEPENDENCE_UNKNOWN";
    if (pathsOverlap(next.paths, [...prior.paths, ...execution.paths])) return "PATHS_OVERLAP";
    if (execution.paths.some(isSharedImpactPath)) return "SHARED_FILES_CHANGED";
    // The prior commit cannot be in the next task's base: the approval digest, under which `execution` is stored, fixes
    // that base before the prior task ran, and the caller has checked that the next worktree is still on it.
    return worktreeProblem(prior, execution.commit);
  }

  return Object.freeze({ check, taskOf, deriveTaskApproval, protectedPath, changedPathsProblem, worktreeProblem,
    verifyExecution, influenceProblem });
}

/**
 * Goal records under <stateRoot>/f4-goals/<approval digest>/, one set per approval version. Every file is written once
 * (O_EXCL). A record that exists but cannot be read throws, so it is never taken for "nothing happened".
 */
export function createGoalRecords(stateRoot, digest) {
  if (!SHA256.test(digest)) throw new TypeError("goal approval digest required");
  const dir = path.join(stateRoot, "f4-goals", digest);
  const write = (name, value) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ ...value, goalApprovalDigest: digest }), { flag: "wx", mode: 0o600 });
  };
  const read = name => {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, name), "utf8"); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
    const value = JSON.parse(raw);
    if (!isObject(value) || value.goalApprovalDigest !== digest) throw new Error("GOAL_RECORD_INVALID");
    return value;
  };
  const names = prefix => {
    try { return fs.readdirSync(dir).filter(name => name.startsWith(prefix) && name.endsWith(".json")); }
    catch (error) { if (error?.code === "ENOENT") return []; throw error; }
  };
  const readExecution = taskId => {
    const value = read(`execution-${taskId}.json`);
    if (value !== null && (value.state !== "EXECUTION_VERIFIED" || value.taskId !== taskId || !nonEmpty(value.attemptId)
      || !REVISION.test(value.commit ?? "") || !Array.isArray(value.paths) || value.paths.length === 0 || !value.paths.every(nonEmpty))) throw new Error("GOAL_RECORD_INVALID");
    return value;
  };
  return Object.freeze({
    startRun: ({ taskId, attemptId }) => write(`run-${attemptId}.json`, { taskId, attemptId }),
    finishRun: ({ taskId, attemptId, tokens }) => write(`usage-${attemptId}.json`, { taskId, attemptId, tokens }),
    saveExecution: value => write(`execution-${value.taskId}.json`, { ...value, state: "EXECUTION_VERIFIED" }),
    readExecution,
    halt: value => { try { write("halt.json", value); } catch (error) { if (error?.code !== "EEXIST") throw error; } },
    readHalt: () => read("halt.json"),
    // Runs started so far and the tokens they used. A run without a known token count makes the total null.
    spent: () => {
      const runs = names("run-").map(name => name.slice("run-".length));
      const used = runs.map(name => read(`usage-${name}`)?.tokens ?? null);
      return { runs: runs.length, tokens: used.some(value => !Number.isSafeInteger(value)) ? null : used.reduce((sum, value) => sum + value, 0) };
    },
  });
}

// Checked before a run. The token count is known only after a run, so the last run can go over the limit once.
export function budgetProblem(record, spent, now = Date.now()) {
  const { limits, runtime } = record.approved_scope;
  if (spent.runs >= limits.max_runs) return "BUDGET_EXCEEDED";
  if (now + runtime.timeoutMs > instant(record.expires_at)) return "GOAL_TIME_INSUFFICIENT";
  if (limits.max_total_tokens === null || spent.runs === 0) return null;
  if (spent.tokens === null) return "BUDGET_UNKNOWN";
  return spent.tokens >= limits.max_total_tokens ? "BUDGET_EXCEEDED" : null;
}
