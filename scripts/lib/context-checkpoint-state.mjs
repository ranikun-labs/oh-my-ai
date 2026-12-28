import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const SCHEMA_VERSION = 2;
const LEGACY_SCHEMA_VERSION = 1;
const STATE_FILE = "context-checkpoint-state.json";
const SUPPORTED_RUNTIMES = new Set(["claude", "codex"]);
const SUPPORTED_SIGNALS = new Set(["file_mutation", "validation_run", "explicit_handoff_boundary"]);
const SUPPORTED_RESOLUTIONS = new Set(["checkpointed", "no_update"]);
const MAX_EVENT_HASHES = 64;
const LOCK_WAIT_MS = 5;
// A holder fsyncs while it owns the lock, so a slow disk can hold it for hundreds of ms.
// Waiters use the remaining operation budget, capped at 1 s: nothing reclaims an orphaned
// lock, so every later hook pays this wait in full. The floor keeps the original 100 ms
// wait when git already used up the budget.
const LOCK_WAIT_MIN_MS = 100;
const LOCK_WAIT_MAX_MS = 1000;
// RPL-120: started from a non-Git parent folder, only direct child folders are read.
// The cap bounds the directory scan; the list shown to the user is capped separately.
const PARENT_SCAN_MAX_DIRS = 50;
const PARENT_LIST_MAX = 5;
const PARENT_NAME_MAX = 80;

// Every git-touching entry point runs under one total deadline. Git calls inside
// it share the remaining budget, so a hook's time limit bounds the whole run,
// not each call. Nested entry points reuse the active deadline.
export const SESSION_END_GIT_BUDGET_MS = 400;
const DEFAULT_GIT_BUDGET_MS = 3000;
const GIT_BUDGET_MAX_MS = 60000;
// PostToolUse and SessionStart hooks have a 5 s limit. The git budget must leave room
// for node startup and state I/O, so it is capped here whatever the env override says.
export const HOOK_GIT_BUDGET_MS = 3000;
let gitDeadlineAt = null;

export function hookGitBudgetMs(env = process.env) {
  return Math.min(gitTimeoutMs(env), HOOK_GIT_BUDGET_MS);
}

function budgeted(impl) {
  return (options = {}, ...rest) => {
    if (gitDeadlineAt !== null) return impl(options, ...rest);
    gitDeadlineAt = Date.now() + gitBudgetFor(options);
    try {
      return impl(options, ...rest);
    } finally {
      gitDeadlineAt = null;
    }
  };
}

function gitBudgetFor(options) {
  const explicit = options?.gitBudgetMs;
  if (Number.isInteger(explicit) && explicit >= 1 && explicit <= GIT_BUDGET_MAX_MS) return explicit;
  return gitTimeoutMs(options?.env || process.env);
}

export const checkpointStatus = budgeted(checkpointStatusImpl);
export const recordCheckpointActivity = budgeted(recordCheckpointActivityImpl);
export const notifyUnresolvedCheckpoint = budgeted(notifyUnresolvedCheckpointImpl);
export const resolveCheckpoint = budgeted(resolveCheckpointImpl);
export const checkpointHandoffPreflight = budgeted(checkpointHandoffPreflightImpl);
export const verifyCheckpointSource = budgeted(verifyCheckpointSourceImpl);
export const verifyRecordedCheckpointSource = budgeted(verifyRecordedCheckpointSourceImpl);

function checkpointStatusImpl(options = {}) {
  const scope = resolveScope(options);
  if (!scope.ok) return unavailable(scope.reason);

  const selected = selectStateLocation(scope, options);
  if (selected.kind === "error") return unavailable(selected.reason, scope);
  const state = selected.kind === "missing"
    ? freshState(scope, nowIso(options))
    : selected.state;
  return publicState(state, { changed: false });
}

function recordCheckpointActivityImpl(options = {}) {
  const runtime = normalizeRuntime(options.runtime);
  if (!runtime) return unavailable("unsupported_runtime");
  const sessionId = normalizeIdentifier(options.sessionId);
  if (!sessionId) return unavailable("session_identity_unavailable");
  const eventId = normalizeIdentifier(options.eventId);
  if (!eventId) return unavailable("event_identity_unavailable");
  const signalKind = String(options.signalKind || "").trim();
  if (!SUPPORTED_SIGNALS.has(signalKind)) return unavailable("unsupported_activity_signal");

  const scope = resolveScope(options);
  if (!scope.ok) return unavailable(scope.reason);
  const timestamp = nowIso(options);
  const eventHash = hashValue("event", runtime, sessionId, eventId, signalKind);
  const sessionHash = hashValue("session", runtime, sessionId);

  return mutateState(scope, options, (state) => {
    const epochIndex = state.unresolved_epochs.findIndex(
      epoch => epoch.runtime === runtime && epoch.session_hash === sessionHash,
    );
    const currentEpoch = epochIndex === -1 ? null : state.unresolved_epochs[epochIndex];
    if (currentEpoch?.seen_event_hashes.includes(eventHash)) {
      return {
        state,
        changed: false,
        focusEpochId: currentEpoch.epoch_id,
      };
    }

    const epoch = currentEpoch
      ? {
          ...currentEpoch,
          activity_signal_kinds: [...new Set([
            ...currentEpoch.activity_signal_kinds,
            signalKind,
          ])].sort(),
          activity_revision: currentEpoch.activity_revision + 1,
          seen_event_hashes: [...currentEpoch.seen_event_hashes, eventHash]
            .slice(-MAX_EVENT_HASHES),
          last_activity_at: timestamp,
        }
      : freshEpoch({
          epochId: state.next_epoch_id,
          runtime,
          sessionHash,
          eventHash,
          signalKind,
          timestamp,
        });
    const unresolvedEpochs = [...state.unresolved_epochs];
    if (epochIndex === -1) unresolvedEpochs.push(epoch);
    else unresolvedEpochs[epochIndex] = epoch;
    return {
      changed: true,
      focusEpochId: epoch.epoch_id,
      state: {
        ...state,
        next_epoch_id: epochIndex === -1 ? crypto.randomUUID() : state.next_epoch_id,
        unresolved_epochs: unresolvedEpochs,
      },
    };
  });
}

function notifyUnresolvedCheckpointImpl(options = {}) {
  const runtime = normalizeRuntime(options.runtime);
  if (!runtime) return unavailableNotification("unsupported_runtime");
  const sessionId = normalizeIdentifier(options.sessionId);
  if (!sessionId) return unavailableNotification("session_identity_unavailable");
  const boundaryKind = normalizeBoundary(options.boundaryKind);
  if (!boundaryKind) return unavailableNotification("boundary_unavailable");

  const scope = resolveScope(options);
  if (!scope.ok) {
    if (scope.reason === "worktree_identity_unavailable") {
      return parentDirectoryNotification(options, runtime, sessionId);
    }
    return unavailableNotification(scope.reason);
  }
  const currentSessionHash = hashValue("session", runtime, sessionId);
  const timestamp = nowIso(options);

  const result = mutateState(scope, options, (state) => {
    const eligibleEpochs = state.unresolved_epochs.filter(
      epoch => epoch.runtime === runtime && epoch.session_hash !== currentSessionHash,
    );
    if (eligibleEpochs.length === 0) {
      return { state, changed: false, notify: false };
    }

    let notify = false;
    const unresolvedEpochs = state.unresolved_epochs.map((epoch) => {
      if (epoch.runtime !== runtime || epoch.session_hash === currentSessionHash) return epoch;
      const notificationBoundary = hashValue(
        "notification",
        scope.repositoryHash,
        scope.worktreeHash,
        runtime,
        currentSessionHash,
        epoch.epoch_id,
        boundaryKind,
      );
      const existing = epoch.notification_boundaries.find(
        notification => notification.boundary_hash === notificationBoundary,
      );
      if (existing?.activity_revision === epoch.activity_revision) return epoch;
      notify = true;
      const notification = {
        boundary_hash: notificationBoundary,
        activity_revision: epoch.activity_revision,
        notified_at: timestamp,
      };
      return {
        ...epoch,
        notification_boundaries: [
          ...epoch.notification_boundaries.filter(
            candidate => candidate.boundary_hash !== notificationBoundary,
          ),
          notification,
        ],
      };
    });
    return {
      changed: notify,
      notify,
      prior_unresolved_count: eligibleEpochs.length,
      state: {
        ...state,
        unresolved_epochs: unresolvedEpochs,
      },
    };
  });

  if (result.availability !== "available") {
    return { ...result, notify: true, manual_checkpoint_required: true };
  }
  return { ...result, notify: Boolean(result.notify) };
}

function resolveCheckpointImpl(options = {}) {
  const resolution = String(options.resolution || "").trim().replace("-", "_");
  if (!SUPPORTED_RESOLUTIONS.has(resolution)) return unavailable("unsupported_resolution");

  const promotionSourceRef = normalizePromotionSource(
    options.promotionSourceRef,
    resolution,
  );
  if (!promotionSourceRef.ok) return unavailable(promotionSourceRef.reason);
  const epochId = normalizeOptionalEpochId(options.epochId);
  if (!epochId.ok) return unavailable(epochId.reason);

  const scope = resolveScope(options);
  if (!scope.ok) return unavailable(scope.reason);
  // Reuse is refused before any state write when the Git source evidence is not verified.
  if (options.sourceEvidence && options.sourceEvidence.status !== "LOCAL_SOURCE_MATCH") {
    return {
      ...unavailable("source_evidence_not_reusable", scope),
      reuse_eligible: false,
      allow_handoff: false,
      hard_block: true,
      source_evidence: options.sourceEvidence,
    };
  }
  const timestamp = nowIso(options);
  const sourceIdentity = options.sourceEvidence?.status === "LOCAL_SOURCE_MATCH"
    ? pickIdentity(options.sourceEvidence.identity)
    : null;

  return mutateState(scope, options, (state) => {
    if (state.unresolved_epochs.length === 0) {
      if (
        state.last_resolution?.resolution === resolution
        && state.last_resolution?.promotion_source_ref === promotionSourceRef.value
        && (!epochId.value || state.last_resolution?.epoch_id === epochId.value)
      ) {
        return { state, changed: false };
      }
      return {
        error: "no_unresolved_checkpoint",
      };
    }

    if (state.unresolved_epochs.length > 1 && !epochId.value) {
      return { error: "multiple_unresolved_checkpoints" };
    }
    const targetIndex = epochId.value
      ? state.unresolved_epochs.findIndex(epoch => epoch.epoch_id === epochId.value)
      : 0;
    if (targetIndex === -1) return { error: "checkpoint_epoch_not_found" };
    const target = state.unresolved_epochs[targetIndex];
    const unresolvedEpochs = state.unresolved_epochs.filter((_, index) => index !== targetIndex);

    return {
      changed: true,
      resolved_epoch_id: target.epoch_id,
      state: {
        ...state,
        unresolved_epochs: unresolvedEpochs,
        last_resolution: {
          epoch_id: target.epoch_id,
          resolution,
          resolved_at: timestamp,
          promotion_source_ref: promotionSourceRef.value,
          // Only a verified source is recorded; a resolution without one leaves nothing to reuse.
          source_identity: sourceIdentity,
        },
      },
    };
  });
}

// Without --evidence-stdin no source identity is verified, so the result must
// never claim reuse. Handoff stays advisory here; the evidence-bound path is the
// only one that can block (see withSourceEvidence).
function checkpointHandoffPreflightImpl(options = {}) {
  return {
    ...checkpointPreflightState(options),
    source_evidence: {
      status: "NOT_PROVIDED",
      reason_code: "source_evidence_not_provided",
      approval_validity: "NOT_VERIFIED",
      reuse_eligible: false,
    },
    reuse_eligible: false,
  };
}

function checkpointPreflightState(options) {
  const status = checkpointStatus(options);
  if (status.availability !== "available") {
    return {
      availability: "unavailable",
      checkpoint_state: null,
      unresolved_count: null,
      context_checkpoint: "unavailable / manual review required",
      allow_handoff: true,
      hard_block: false,
      manual_checkpoint_required: true,
      choices: ["checkpoint", "no_update", "continue_unresolved"],
    };
  }
  if (status.checkpoint_state === "review_needed") {
    return {
      availability: "available",
      checkpoint_state: "review_needed",
      context_checkpoint: "review_needed / unresolved",
      allow_handoff: true,
      hard_block: false,
      manual_checkpoint_required: false,
      unresolved_count: status.unresolved_count,
      choices: ["checkpoint", "no_update", "continue_unresolved"],
    };
  }
  return {
    availability: "available",
    checkpoint_state: "clean",
    unresolved_count: 0,
    context_checkpoint: "clean",
    allow_handoff: true,
    hard_block: false,
    manual_checkpoint_required: false,
    choices: [],
  };
}

// Record mode (resolve --evidence-stdin): the evidence must match the current Git state.
// The verified identity is what the checkpoint stores, so later reuse checks compare against it.
function verifyCheckpointSourceImpl({ cwd, baseRef, evidence }) {
  if (!identityShapeOk(evidence)) return sourceResult("NOT_REUSABLE", "invalid_source_identity");
  const reason = verifyCurrentSource({ cwd, baseRef, identity: evidence });
  if (reason) return sourceResult("NOT_REUSABLE", reason);
  return sourceResult("LOCAL_SOURCE_MATCH", null, { identity: pickIdentity(evidence) });
}

// Reuse mode (handoff preflight): the reference is the identity recorded by the last
// checkpoint resolution, never a value rebuilt from the current Git state. Caller evidence
// is an assertion only: null means none was given, anything else must equal the record.
function verifyRecordedCheckpointSourceImpl({ cwd, baseRef, recorded, evidence }) {
  if (!identityShapeOk(recorded)) return sourceResult("NOT_REUSABLE", "checkpoint_source_not_recorded");
  if (evidence !== null) {
    if (!identityShapeOk(evidence)) return sourceResult("NOT_REUSABLE", "invalid_source_identity");
    if (!sameIdentity(evidence, recorded)) return sourceResult("NOT_REUSABLE", "evidence_mismatch");
  }
  const reason = verifyCurrentSource({ cwd, baseRef, identity: recorded });
  if (reason) return sourceResult("NOT_REUSABLE", reason);
  return sourceResult("LOCAL_SOURCE_MATCH", null, { identity: pickIdentity(recorded) });
}

// Compares the current Git state with one identity. Returns a reason code, or null when it matches.
function verifyCurrentSource({ cwd, baseRef, identity }) {
  if (typeof baseRef !== "string" || !/^refs\/(heads|remotes)\/.+$/u.test(baseRef)) {
    return "invalid_base_ref";
  }
  const headTree = gitCommandOutcome(cwd, ["rev-parse", "HEAD", "HEAD^{tree}"]);
  if (!headTree.ok) return headTree.reason === "budget_exhausted" ? "budget_exhausted" : "git_unavailable";
  const [head, tree] = headTree.stdout.split(/\r?\n/u);
  if (head !== identity.head || tree !== identity.tree) return "head_or_tree_changed";

  const base = gitCommandOutcome(cwd, ["show-ref", "--verify", "--hash", baseRef]);
  if (!base.ok && base.reason === "budget_exhausted") return "budget_exhausted";
  const ancestor = gitCommandOutcome(cwd, ["merge-base", "--is-ancestor", identity.base, head]);
  if (!ancestor.ok && ancestor.reason === "budget_exhausted") return "budget_exhausted";
  if (!base.ok || !ancestor.ok) return "base_not_verified";
  if (base.stdout !== identity.base) return "base_changed";

  const root = gitCommandOutcome(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root.ok) return root.reason === "budget_exhausted" ? "budget_exhausted" : "git_unavailable";
  const visibility = worktreeVisibilityReason(root.stdout);
  if (visibility) return visibility;

  const dirty = gitCommandOutcome(cwd, ["--no-optional-locks", "-c", "core.fsmonitor=false",
    "status", "--porcelain=v1",
    "--untracked-files=all", "--ignore-submodules=none"]);
  if (!dirty.ok) return dirty.reason;
  if (dirty.stdout) return "worktree_dirty";
  return null;
}

function sourceResult(status, reasonCode, extra = {}) {
  return {
    status,
    ...(reasonCode ? { reason_code: reasonCode } : {}),
    approval_validity: "NOT_VERIFIED",
    reuse_eligible: status === "LOCAL_SOURCE_MATCH",
    ...extra,
  };
}

const SHA_PATTERN = /^[a-f0-9]{40}$/u;

function identityShapeOk(value) {
  return Boolean(value) && typeof value === "object"
    && [value.base, value.head, value.tree].every(item => typeof item === "string" && SHA_PATTERN.test(item));
}

function pickIdentity(value) {
  return { base: value.base, head: value.head, tree: value.tree };
}

function sameIdentity(left, right) {
  return left.base === right.base && left.head === right.head && left.tree === right.tree;
}

// git status and ls-files -v hide paths marked assume-unchanged or skip-worktree. That
// applies to the superproject and to every submodule, whose index is separate. Each
// initialized submodule is therefore checked on its own index, recursively. Returns a
// reason code when visibility is not verified, otherwise null.
const HIDDEN_INDEX_FLAG = /(?:^|\0)[a-zS] /u;
// One index listing gives the hidden-flag tag, the mode (160000 = gitlink, i.e. a submodule),
// the stage (>0 = unmerged) and the exact path. `-z` keeps paths with spaces, tabs or
// parentheses verbatim, so `git submodule status` output (and its "(describe)" suffix) is
// never parsed. gitCommandOutcome trims stdout, which is safe: every entry ends with NUL.
const INDEX_ENTRY = /^([^ \0]+) (\d{6}) [0-9a-f]+ ([0-3])\t/u;

function worktreeVisibilityReason(root) {
  const entries = gitCommandOutcome(root, ["ls-files", "-v", "-s", "-z"]);
  if (!entries.ok) return entries.reason;
  if (HIDDEN_INDEX_FLAG.test(entries.stdout)) return "worktree_visibility_unverified";

  const submodulePaths = new Set();
  for (const entry of entries.stdout.split("\0")) {
    const match = INDEX_ENTRY.exec(entry);
    if (!match) continue;
    if (match[3] !== "0") return "worktree_dirty";
    if (match[2] === "160000") submodulePaths.add(entry.slice(entry.indexOf("\t") + 1));
  }

  for (const relative of submodulePaths) {
    // An initialized submodule has its own .git pointer. Without one it is inactive (never
    // initialized or deinitialized): its content is not inspected, so it cannot be verified
    // as clean. Reported explicitly, never skipped silently.
    if (!fs.existsSync(path.join(root, relative, ".git"))) return "submodule_inactive_unverified";
    const nested = worktreeVisibilityReason(path.join(root, relative));
    if (nested) return nested;
  }
  return null;
}

// Applies a source verdict to a handoff preflight. NOT_REUSABLE refuses the reuse claim and
// blocks the handoff, except when no checkpoint source was recorded: then there is nothing
// to reuse, and the handoff stays advisory as it was before evidence existed.
export function withSourceEvidence(preflight, sourceEvidence) {
  const reuseEligible = sourceEvidence.status === "LOCAL_SOURCE_MATCH";
  const notRecorded = sourceEvidence.reason_code === "checkpoint_source_not_recorded";
  return {
    ...preflight,
    source_evidence: sourceEvidence,
    reuse_eligible: reuseEligible,
    allow_handoff: notRecorded
      ? preflight.allow_handoff === true
      : reuseEligible && preflight.allow_handoff === true,
    hard_block: notRecorded
      ? preflight.hard_block === true
      : !reuseEligible || preflight.hard_block === true,
  };
}

function mutateState(scope, options, transform) {
  const selected = selectStateLocation(scope, options);
  if (selected.kind === "error") return unavailable(selected.reason, scope);
  try {
    const outcome = withStateLock(selected.location, options, () => {
      const current = readStateAt(selected.location, scope, options);
      if (current.kind === "error") return { error: current.reason };
      const state = current.kind === "missing"
        ? freshState(scope, nowIso(options))
        : current.state;
      const transformed = transform(state);
      if (transformed.error) return transformed;
      if (transformed.changed) writeStateAt(selected.location, transformed.state, options);
      return transformed;
    });

    if (outcome.error) return unavailable(outcome.error, scope);
    const {
      state,
      changed,
      focusEpochId,
      ...outcomeExtras
    } = outcome;
    return {
      ...publicState(state, {
        changed: Boolean(changed),
        focusEpochId,
      }),
      ...outcomeExtras,
    };
  } catch (error) {
    return unavailable(reasonForStorageError(error), scope);
  }
}

function resolveScope(options) {
  if (options.faults?.identity) return { ok: false, reason: "repository_identity_unavailable" };
  const cwd = String(options.cwd || process.cwd());
  const worktreeOutcome = gitCommandOutcome(cwd, ["rev-parse", "--show-toplevel"]);
  if (!worktreeOutcome.ok) {
    return { ok: false, reason: worktreeOutcome.reason === "budget_exhausted"
      ? "budget_exhausted"
      : "worktree_identity_unavailable" };
  }
  const worktree = worktreeOutcome.stdout;
  if (!worktree) return { ok: false, reason: "worktree_identity_unavailable" };
  const commonDirOutcome = gitCommandOutcome(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!commonDirOutcome.ok && commonDirOutcome.reason === "budget_exhausted") {
    return { ok: false, reason: "budget_exhausted" };
  }
  // --path-format needs Git 2.31+; older Git falls back to the relative form.
  const commonDirRaw = commonDirOutcome.ok
    ? commonDirOutcome.stdout
    : gitPath(cwd, ["rev-parse", "--git-common-dir"]);
  if (!commonDirRaw) return { ok: false, reason: "repository_identity_unavailable" };

  try {
    const worktreePath = fs.realpathSync(worktree);
    const commonDirPath = fs.realpathSync(
      path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(cwd, commonDirRaw),
    );
    return {
      ok: true,
      repositoryHash: hashValue("repository", commonDirPath),
      worktreeHash: hashValue("worktree", worktreePath),
      worktreePath,
    };
  } catch {
    return { ok: false, reason: "repository_identity_unavailable" };
  }
}

// Read-only lookup for a session started outside any Git repository (RPL-120).
// Never writes state, never marks a notification, never resolves anything.
function parentDirectoryNotification(options, runtime, sessionId) {
  const cwd = String(options.cwd || process.cwd());
  // MINOR-3: a .git at or above the start folder means git failed inside a repository, so do not scan children.
  if (hasGitMarkerUp(cwd)) return unavailableNotification("worktree_identity_unavailable");
  const lookup = lookupChildRepositories(cwd, options);
  if (lookup.items.length === 0) return unavailableNotification("worktree_identity_unavailable");
  const repositories = lookup.items.slice(0, PARENT_LIST_MAX).map(item => ({
    name: item.name,
    checkpoint_state: item.state.checkpoint_state,
    unresolved_count: item.state.unresolved_count,
  }));
  const base = {
    parent_scan: true,
    repositories,
    more_repository_count: Math.max(0, lookup.items.length - PARENT_LIST_MAX),
    unverified_repository_count: lookup.unverified,
  };
  if (lookup.items.length > 1) {
    return { ...unavailable("parent_directory_multiple_repositories"), ...base, notify: true };
  }
  const [single] = lookup.items;
  const currentSessionHash = hashValue("session", runtime, sessionId);
  const sameRuntime = single.state.unresolved_epochs.filter(
    epoch => epoch.runtime === runtime && epoch.session_hash !== currentSessionHash,
  );
  const otherRuntime = single.state.unresolved_epochs.filter(epoch => epoch.runtime !== runtime);
  return {
    ...single.state,
    ...base,
    changed: false,
    repository_name: single.name,
    manual_checkpoint_required: false,
    notify: sameRuntime.length > 0,
    prior_unresolved_count: sameRuntime.length,
    other_runtime_unresolved_count: otherRuntime.length,
  };
}

// Scans direct child folders (no symlinks, no dot-folders). The cap counts folders that carry a
// .git marker. Returns found states plus `unverified`: folders past the cap and folders whose
// state could not be checked (git failure, budget exhausted, unreadable state).
function lookupChildRepositories(cwd, options) {
  let entries;
  try {
    entries = fs.readdirSync(cwd, { withFileTypes: true });
  } catch {
    return { items: [], unverified: 1 };
  }
  const gitNames = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => entry.name)
    .sort()
    .filter(name => hasGitMarker(path.join(cwd, name)));
  const examined = gitNames.slice(0, PARENT_SCAN_MAX_DIRS);
  let unverified = gitNames.length - examined.length;
  const items = [];
  for (const name of examined) {
    const scope = resolveScope({ ...options, cwd: path.join(cwd, name) });
    if (!scope.ok) {
      unverified += 1;
      continue;
    }
    const loaded = loadCurrentState(scope, options);
    if (loaded.kind === "error") {
      unverified += 1;
      continue;
    }
    if (loaded.kind !== "present") continue;
    items.push({ name: safeRepositoryName(name), state: publicState(loaded.state, { changed: false }) });
  }
  return { items, unverified };
}

// Folder names are shown to the user: control characters become spaces, length is capped (RPL-120).
function safeRepositoryName(name) {
  return name.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, PARENT_NAME_MAX);
}

function hasGitMarker(directory) {
  try {
    const stat = fs.lstatSync(path.join(directory, ".git"));
    return !stat.isSymbolicLink() && (stat.isDirectory() || stat.isFile());
  } catch {
    return false;
  }
}

function hasGitMarkerUp(start) {
  let current = path.resolve(start);
  for (;;) {
    if (hasGitMarker(current)) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function gitPath(cwd, args) {
  return gitCommand(cwd, args) ?? "";
}

function gitCommand(cwd, args) {
  const outcome = gitCommandOutcome(cwd, args);
  return outcome.ok ? outcome.stdout : null;
}

// maxBuffer must cover full-index listings: Node's 1 MiB default fails on ~60k paths.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

// Total git budget per checkpoint operation. 1000 ms rejected valid checkpoints on
// a 60k-file repository. Hooks have 5 s (SessionEnd: 1 s) limits, so the default
// stays at 3 s and SessionEnd passes SESSION_END_GIT_BUDGET_MS. Override with
// OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS (1..60000); invalid values fall back.
export function gitTimeoutMs(env = process.env) {
  const raw = env.OH_MY_AI_CHECKPOINT_GIT_TIMEOUT_MS;
  if (typeof raw !== "string" || !/^[1-9][0-9]*$/u.test(raw)) return DEFAULT_GIT_BUDGET_MS;
  const value = Number(raw);
  return value <= GIT_BUDGET_MAX_MS ? value : DEFAULT_GIT_BUDGET_MS;
}

// Per-call timeout is capped by the remaining shared deadline.
function gitCallTimeout(requested) {
  const base = Number.isFinite(requested) ? requested : gitTimeoutMs();
  if (gitDeadlineAt === null) return Math.floor(base);
  return Math.floor(Math.min(base, gitDeadlineAt - Date.now()));
}

// A timeout caused by the shared deadline is reported as budget_exhausted, not as a
// per-call git_timeout, so the caller can tell the budget ran out.
function budgetLimited(requested) {
  if (gitDeadlineAt === null) return false;
  const base = Number.isFinite(requested) ? requested : gitTimeoutMs();
  return gitDeadlineAt - Date.now() <= base;
}

export function gitCommandOutcome(cwd, args, { timeout, maxBuffer = GIT_MAX_BUFFER } = {}) {
  const limit = gitCallTimeout(timeout);
  if (limit < 1) {
    return { ok: false, reason: gitDeadlineAt === null ? "git_timeout" : "budget_exhausted" };
  }
  const exhausted = budgetLimited(timeout);
  try {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: limit,
      maxBuffer,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.error?.code === "ETIMEDOUT") {
      return { ok: false, reason: exhausted ? "budget_exhausted" : "git_timeout" };
    }
    if (result.error?.code === "ENOBUFS") return { ok: false, reason: "git_output_limit" };
    if (result.error) return { ok: false, reason: "git_unavailable" };
    if (result.status !== 0) return { ok: false, reason: "git_failed" };
    return { ok: true, stdout: result.stdout.trim() };
  } catch {
    return { ok: false, reason: "git_unavailable" };
  }
}

function stateLocations(scope, env) {
  const stateHome = env.XDG_STATE_HOME
    ? String(env.XDG_STATE_HOME)
    : env.HOME
      ? path.join(String(env.HOME), ".local", "state")
      : "";
  const locations = [];
  if (path.isAbsolute(stateHome)) {
    locations.push(path.join(
      stateHome,
      "oh-my-ai",
      "context-checkpoint",
      scope.repositoryHash,
      scope.worktreeHash,
      STATE_FILE,
    ));
  }
  locations.push(path.join(scope.worktreePath, ".oh-my-ai", "state", STATE_FILE));
  return [...new Set(locations)];
}

function loadCurrentState(scope, options) {
  for (const location of stateLocations(scope, options.env || process.env)) {
    let exists;
    try {
      if (options.faults?.read) throw fault("state_read_failed");
      exists = fs.existsSync(location);
    } catch {
      return { kind: "error", reason: "state_read_failed" };
    }
    if (!exists) continue;
    const loaded = readStateAt(location, scope, options);
    return loaded.kind === "present" ? { ...loaded, location } : loaded;
  }
  return { kind: "missing" };
}

function selectStateLocation(scope, options) {
  const loaded = loadCurrentState(scope, options);
  if (loaded.kind === "error") return loaded;
  const candidates = loaded.kind === "present"
    ? [loaded.location]
    : stateLocations(scope, options.env || process.env);
  let lastReason = "state_write_failed";
  for (const location of candidates) {
    try {
      probeStateLocation(location, options);
      return loaded.kind === "present"
        ? loaded
        : { kind: "missing", location };
    } catch (error) {
      lastReason = reasonForStorageError(error);
      if (loaded.kind === "present") break;
    }
  }
  return { kind: "error", reason: lastReason };
}

function readStateAt(location, scope, options) {
  try {
    if (options.faults?.read) throw fault("state_read_failed");
    if (!fs.existsSync(location)) return { kind: "missing" };
    ensureSafeLocation(location);
    const parsed = JSON.parse(fs.readFileSync(location, "utf8"));
    const state = normalizeState(parsed, scope);
    if (!state) return { kind: "error", reason: "state_schema_mismatch" };
    return { kind: "present", state };
  } catch (error) {
    if (error.code === "ENOENT") return { kind: "missing" };
    return {
      kind: "error",
      reason: error instanceof SyntaxError ? "state_corrupt" : reasonForStorageError(error),
    };
  }
}

function normalizeState(state, scope) {
  if (validState(state, scope)) return state;
  if (!validLegacyState(state, scope)) return null;
  const migrated = migrateLegacyState(state, scope);
  return validState(migrated, scope) ? migrated : null;
}

function validState(state, scope) {
  return state
    && state.schema_version === SCHEMA_VERSION
    && state.repository_hash === scope.repositoryHash
    && state.worktree_hash === scope.worktreeHash
    && state.availability === "available"
    && isOpaqueEpochId(state.next_epoch_id)
    && Array.isArray(state.unresolved_epochs)
    && state.unresolved_epochs.every(validEpoch)
    && new Set(state.unresolved_epochs.map(epoch => epoch.epoch_id)).size
      === state.unresolved_epochs.length
    && validLastResolution(state.last_resolution);
}

function validLegacyState(state, scope) {
  return state
    && state.schema_version === LEGACY_SCHEMA_VERSION
    && state.repository_hash === scope.repositoryHash
    && state.worktree_hash === scope.worktreeHash
    && ["clean", "review_needed"].includes(state.checkpoint_state)
    && state.availability === "available"
    && isOpaqueEpochId(state.epoch_id)
    && Array.isArray(state.activity_signal_kinds)
    && state.activity_signal_kinds.every(kind => SUPPORTED_SIGNALS.has(kind))
    && Number.isInteger(state.activity_revision)
    && state.activity_revision >= 0
    && Array.isArray(state.seen_event_hashes)
    && state.seen_event_hashes.every(isHash)
    && (state.runtime === null || SUPPORTED_RUNTIMES.has(state.runtime))
    && (state.session_hash === null || isHash(state.session_hash))
    && (state.resolution === null || SUPPORTED_RESOLUTIONS.has(state.resolution))
    && (state.promotion_source_ref === null || isSanitizedReference(state.promotion_source_ref));
}

function validEpoch(epoch) {
  return epoch
    && isOpaqueEpochId(epoch.epoch_id)
    && SUPPORTED_RUNTIMES.has(epoch.runtime)
    && isHash(epoch.session_hash)
    && Array.isArray(epoch.activity_signal_kinds)
    && epoch.activity_signal_kinds.every(kind => SUPPORTED_SIGNALS.has(kind))
    && Number.isInteger(epoch.activity_revision)
    && epoch.activity_revision >= 1
    && Array.isArray(epoch.seen_event_hashes)
    && epoch.seen_event_hashes.every(isHash)
    && typeof epoch.first_activity_at === "string"
    && typeof epoch.last_activity_at === "string"
    && Array.isArray(epoch.notification_boundaries)
    && epoch.notification_boundaries.every(validNotificationBoundary);
}

function validNotificationBoundary(notification) {
  return notification
    && isHash(notification.boundary_hash)
    && Number.isInteger(notification.activity_revision)
    && notification.activity_revision >= 1
    && typeof notification.notified_at === "string";
}

function validLastResolution(resolution) {
  return resolution === null || (
    resolution
    && (resolution.epoch_id === null || isOpaqueEpochId(resolution.epoch_id))
    && SUPPORTED_RESOLUTIONS.has(resolution.resolution)
    && typeof resolution.resolved_at === "string"
    && (resolution.source_identity == null || identityShapeOk(resolution.source_identity))
    && (
      resolution.promotion_source_ref === null
      || isSanitizedReference(resolution.promotion_source_ref)
    )
  );
}

function freshState(scope, timestamp) {
  return {
    schema_version: SCHEMA_VERSION,
    repository_hash: scope.repositoryHash,
    worktree_hash: scope.worktreeHash,
    next_epoch_id: crypto.randomUUID(),
    unresolved_epochs: [],
    last_resolution: null,
    availability: "available",
    created_at: timestamp,
  };
}

function freshEpoch({
  epochId,
  runtime,
  sessionHash,
  eventHash,
  signalKind,
  timestamp,
}) {
  return {
    epoch_id: epochId,
    runtime,
    session_hash: sessionHash,
    activity_signal_kinds: [signalKind],
    activity_revision: 1,
    seen_event_hashes: [eventHash],
    first_activity_at: timestamp,
    last_activity_at: timestamp,
    notification_boundaries: [],
  };
}

function migrateLegacyState(state, scope) {
  const timestamp = state.created_at || state.first_activity_at || nowIso({});
  const migrated = freshState(scope, timestamp);
  if (state.checkpoint_state === "review_needed" && state.runtime && state.session_hash) {
    migrated.unresolved_epochs = [{
      epoch_id: state.epoch_id,
      runtime: state.runtime,
      session_hash: state.session_hash,
      activity_signal_kinds: [...state.activity_signal_kinds],
      activity_revision: state.activity_revision,
      seen_event_hashes: [...state.seen_event_hashes],
      first_activity_at: state.first_activity_at || timestamp,
      last_activity_at: state.last_activity_at || timestamp,
      notification_boundaries: (
        isHash(state.last_notified_boundary)
        && Number.isInteger(state.last_notified_revision)
        && typeof state.last_notified_at === "string"
      )
        ? [{
            boundary_hash: state.last_notified_boundary,
            activity_revision: state.last_notified_revision,
            notified_at: state.last_notified_at,
          }]
        : [],
    }];
  } else {
    migrated.next_epoch_id = state.epoch_id;
  }
  if (state.resolution) {
    migrated.last_resolution = {
      epoch_id: null,
      resolution: state.resolution,
      resolved_at: state.resolved_at || timestamp,
      promotion_source_ref: state.promotion_source_ref,
    };
  }
  return migrated;
}

function probeStateLocation(location, options) {
  fs.mkdirSync(path.dirname(location), { recursive: true, mode: 0o700 });
  ensureSafeLocation(location);
  const suffix = `${process.pid}.${crypto.randomUUID()}`;
  const temporary = path.join(
    path.dirname(location),
    `.${path.basename(location)}.${suffix}.capability-probe.tmp`,
  );
  const renamed = path.join(
    path.dirname(location),
    `.${path.basename(location)}.${suffix}.capability-probe.ready`,
  );
  let descriptor;
  try {
    if (options.faults?.probeWrite) throw fault("state_write_failed");
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, "context-checkpoint-capability-probe\n", "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    if (options.faults?.probeRename) throw fault("atomic_rename_failed");
    fs.renameSync(temporary, renamed);
    fs.unlinkSync(renamed);
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* already closed */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* no temporary probe */ }
    try { fs.unlinkSync(renamed); } catch { /* no renamed probe */ }
    throw error;
  }
}

function withStateLock(location, options, callback) {
  if (options.faults?.lock) throw fault("state_lock_failed");
  fs.mkdirSync(path.dirname(location), { recursive: true, mode: 0o700 });
  ensureSafeLocation(location);
  const lockPath = `${location}.lock`;
  let locked = false;
  const startedAt = Date.now();
  const remaining = gitDeadlineAt === null ? 0 : gitDeadlineAt - startedAt;
  const waitMs = Math.max(LOCK_WAIT_MIN_MS, Math.min(LOCK_WAIT_MAX_MS, remaining));
  // The attempt limit also bounds the wait if the system clock moves backwards.
  const attempts = Math.ceil(waitMs / LOCK_WAIT_MS);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0 && Date.now() - startedAt >= waitMs) break;
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      locked = true;
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
    }
  }
  if (!locked) throw fault("state_lock_failed");
  try {
    return callback();
  } finally {
    try {
      fs.rmdirSync(lockPath);
    } catch {
      // A stale lock makes later updates unavailable rather than unsafe.
    }
  }
}

function writeStateAt(location, state, options) {
  if (options.faults?.write) throw fault("state_write_failed");
  fs.mkdirSync(path.dirname(location), { recursive: true, mode: 0o700 });
  ensureSafeLocation(location);
  const temporary = path.join(
    path.dirname(location),
    `.${path.basename(location)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    if (options.faults?.rename) throw fault("atomic_rename_failed");
    fs.renameSync(temporary, location);
    fs.chmodSync(location, 0o600);
    try {
      const directory = fs.openSync(path.dirname(location), "r");
      fs.fsyncSync(directory);
      fs.closeSync(directory);
    } catch {
      // The atomic file replace is complete; directory fsync is best effort.
    }
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch { /* already closed */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* no temporary file */ }
    throw error;
  }
}

function ensureSafeLocation(location) {
  for (const candidate of [path.dirname(path.dirname(location)), path.dirname(location), location]) {
    try {
      if (fs.lstatSync(candidate).isSymbolicLink()) throw fault("unsafe_state_path");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function publicState(state, extras = {}) {
  const focusEpoch = extras.focusEpochId
    ? state.unresolved_epochs.find(epoch => epoch.epoch_id === extras.focusEpochId) || null
    : state.unresolved_epochs.length === 1
      ? state.unresolved_epochs[0]
      : null;
  const lastNotification = focusEpoch?.notification_boundaries.at(-1) || null;
  const {
    focusEpochId: _focusEpochId,
    ...publicExtras
  } = extras;
  return {
    schema_version: state.schema_version,
    repository_hash: state.repository_hash,
    worktree_hash: state.worktree_hash,
    runtime: focusEpoch?.runtime || null,
    session_hash: focusEpoch?.session_hash || null,
    epoch_id: focusEpoch?.epoch_id
      || (state.unresolved_epochs.length === 0 ? state.next_epoch_id : null),
    activity_signal_kinds: focusEpoch ? [...focusEpoch.activity_signal_kinds] : [],
    activity_revision: focusEpoch?.activity_revision ?? 0,
    first_activity_at: focusEpoch?.first_activity_at || null,
    last_activity_at: focusEpoch?.last_activity_at || null,
    checkpoint_state: state.unresolved_epochs.length > 0 ? "review_needed" : "clean",
    unresolved_count: state.unresolved_epochs.length,
    unresolved_epochs: state.unresolved_epochs.map(publicEpoch),
    last_notified_boundary: lastNotification?.boundary_hash || null,
    last_notified_at: lastNotification?.notified_at || null,
    resolution: state.last_resolution?.resolution || null,
    resolved_at: state.last_resolution?.resolved_at || null,
    promotion_source_ref: state.last_resolution?.promotion_source_ref || null,
    source_identity: state.last_resolution?.source_identity ?? null,
    availability: state.availability,
    manual_checkpoint_required: false,
    ...publicExtras,
  };
}

function publicEpoch(epoch) {
  const lastNotification = epoch.notification_boundaries.at(-1) || null;
  return {
    epoch_id: epoch.epoch_id,
    runtime: epoch.runtime,
    session_hash: epoch.session_hash,
    activity_signal_kinds: [...epoch.activity_signal_kinds],
    activity_revision: epoch.activity_revision,
    first_activity_at: epoch.first_activity_at,
    last_activity_at: epoch.last_activity_at,
    last_notified_boundary: lastNotification?.boundary_hash || null,
    last_notified_at: lastNotification?.notified_at || null,
  };
}

function unavailable(reason, scope = {}) {
  return {
    repository_hash: scope.repositoryHash || null,
    worktree_hash: scope.worktreeHash || null,
    checkpoint_state: null,
    unresolved_count: null,
    unresolved_epochs: [],
    resolution: null,
    availability: "unavailable",
    manual_checkpoint_required: true,
    changed: false,
    reason_code: reason,
  };
}

function unavailableNotification(reason) {
  return { ...unavailable(reason), notify: true };
}

function normalizeRuntime(value) {
  const runtime = String(value || "").trim();
  return SUPPORTED_RUNTIMES.has(runtime) ? runtime : "";
}

function normalizeIdentifier(value) {
  const identifier = String(value || "").trim();
  return identifier.length > 0 && identifier.length <= 512 ? identifier : "";
}

function normalizeBoundary(value) {
  const boundary = String(value || "").trim();
  return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(boundary) ? boundary : "";
}

function normalizeOptionalEpochId(value) {
  if (value === undefined || value === null || value === "") {
    return { ok: true, value: null };
  }
  const epochId = String(value).trim();
  return isOpaqueEpochId(epochId)
    ? { ok: true, value: epochId }
    : { ok: false, reason: "invalid_checkpoint_epoch" };
}

function normalizePromotionSource(value, resolution) {
  if (resolution === "no_update") {
    return value ? { ok: false, reason: "promotion_source_not_allowed" } : { ok: true, value: null };
  }
  const reference = String(value || "").trim();
  if (!reference) return { ok: false, reason: "promotion_source_required" };
  if (!isSanitizedReference(reference)) return { ok: false, reason: "unsafe_promotion_source" };
  return { ok: true, value: reference };
}

function isSanitizedReference(value) {
  return typeof value === "string"
    && value.length <= 160
    && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)
    && !value.startsWith("/")
    && !value.split("/").includes("..")
    && !/secret|token|credential/i.test(value);
}

function isHash(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isOpaqueEpochId(value) {
  return typeof value === "string"
    && value.length <= 160
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

function hashValue(...parts) {
  return crypto.createHash("sha256").update(parts.join("\0")).digest("hex");
}

function nowIso(options) {
  const value = options.now instanceof Date ? options.now : new Date();
  return value.toISOString();
}

function fault(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function reasonForStorageError(error) {
  if (typeof error?.code === "string" && error.code.startsWith("state_")) return error.code;
  if (error?.code === "atomic_rename_failed") return "atomic_rename_failed";
  if (error?.code === "unsafe_state_path") return "unsafe_state_path";
  return "state_write_failed";
}
