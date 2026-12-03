// RPL-197: per-subject step ledger for Tech Hive publication (round 9 model).
// Invariants:
//  D1  at most ONE automatic remote write per idempotency key. Once a write is
//      dispatched, no code path here writes that key again; resume = marker lookup.
//  D2  per-step epoch fencing. Every claim bumps the epoch; every change that follows remote I/O
//      (dispatch, record, reconcile, audit) is a compare-and-set on the epoch the caller holds.
//      A stale epoch changes nothing and is reported as STALE.
//  D3  success is decided only by a marker lookup that returns exactly the recorded page.
//  T   one transition table (RULES for remote-result transitions, MANUAL for the CLI `record`).
//      publishStep and the CLI both change a step only through advance(), so neither can skip it.
// Remote writes go through a connector passed in by the caller (findByMarker / write);
// this module never calls Confluence or Jira itself.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MODEL = 2; // runs with this model carry epochs; older runs are refused for claims
export const STATUSES = new Set(["pending", "claimed", "dispatched", "dispatched_unconfirmed", "done", "duplicate", "failed", "skipped"]);
const LEGACY_STATUS = { in_progress: "claimed", unknown: "dispatched_unconfirmed" };
const UNCONFIRMED = ["dispatched", "dispatched_unconfirmed"];
const UNRESOLVED = ["claimed", "dispatched", "dispatched_unconfirmed"];
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 30000;
// The claim lease bounds only the claimed-but-not-dispatched phase. A reopen always changes
// the epoch, so a dispatched write is never reopened by time.
export const CLAIM_LEASE_MS = 15 * 60 * 1000;
export const WRITE_TIMEOUT_MS = 5 * 60 * 1000;
export const LEASE_SAFETY_MARGIN_MS = 5 * 60 * 1000;

// Target status -> the statuses a compare-and-set may start from. Used by publishStep, dispatch
// and reconcile/audit. `done` from `done` is the audit path only (reconcile), never a record.
export const RULES = {
  dispatched: { from: ["claimed"] },
  done: { from: ["claimed", "dispatched", "dispatched_unconfirmed", "done"] }, // unconfirmed -> done: a reconcile by marker found its page
  dispatched_unconfirmed: { from: ["dispatched", "dispatched_unconfirmed", "done"] },
  duplicate: { from: ["claimed", "dispatched", "dispatched_unconfirmed", "done"] },
  failed: { from: ["claimed"] },
  skipped: { from: ["pending", "claimed"] },
};
// What the manual `record` (CLI) may do. Narrower than RULES: no reopen, no audit, no downgrade.
const MANUAL = {
  done: ["claimed", "dispatched"], // claimed only with --verified (a pre-write lookup found exactly that page)
  dispatched_unconfirmed: ["dispatched"],
  failed: ["claimed"],
  skipped: ["pending", "claimed"],
};
const MANUAL_TARGET = { done: "done", unconfirmed: "dispatched_unconfirmed", failed: "failed", skipped: "skipped" };
// Fields every transition keeps: the epoch, the key, the rewrite trail and the settle window.
const CARRIED = ["rewrites", "approved_by", "settle_after", "settled_at", "dispatched_at"];

// Test clock (CLI only, via OH_MY_AI_LEDGER_NOW_MS) is passed in as `now`; the library takes `now` too.
// Cross-process mutual exclusion for read-modify-write. A stale lock is
// reported, never broken automatically: breaking it could admit a second writer.
function withLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (age > LOCK_STALE_MS) throw new Error(`publish ledger lock is stale (${Math.round(age / 1000)}s): inspect, then remove ${lock}`);
      if (Date.now() > deadline) throw new Error(`publish ledger is busy (another session holds ${lock}); retry`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

const blank = (value) => value === undefined || value === null || String(value).trim() === "";
const iso = (ms) => new Date(ms).toISOString();

function assertTiming({ leaseMs, writeTimeoutMs, marginMs }) {
  if (!(writeTimeoutMs + marginMs < leaseMs)) {
    throw new Error(`timing invariant violated: writeTimeoutMs (${writeTimeoutMs}) + marginMs (${marginMs}) must be < leaseMs (${leaseMs})`);
  }
}

function readLedger(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`publish ledger unreadable: ${file}: ${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
    if (!data || data.schema !== 1 || typeof data.steps !== "object") throw new Error("unexpected shape");
  } catch (error) {
    // Resetting would forget a created detail page and invite a duplicate.
    throw new Error(`publish ledger is corrupt; inspect it before resuming: ${file}: ${error.message}`);
  }
  for (const step of Object.values(data.steps)) {
    if (LEGACY_STATUS[step.status]) step.status = LEGACY_STATUS[step.status]; // pre-round-8 runs: read only, claims refused
  }
  return data;
}

function writeLedger(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Loads the run for a subject, creating it with `steps` when absent. */
export function loadRun(file, subject, { steps, fresh = false } = {}) {
  const existing = readLedger(file);
  if (existing) {
    if (existing.subject !== subject) throw new Error(`publish ledger belongs to another subject: ${existing.subject}`);
    if (!fresh) return existing;
    // A new publication may start only after the previous one finished;
    // an unfinished run must be resumed so its created page is reused.
    if (summarize(existing).status !== "DONE") {
      throw new Error(`unfinished publish run for this subject; resume it instead of starting over:\n${summarize(existing).text}`);
    }
  }
  if (!Array.isArray(steps) || steps.length === 0) throw new Error("no publish run recorded for this subject; begin one with its steps");
  return withLock(file, () => {
    const raced = readLedger(file);
    if (raced && !fresh) return raced; // another session began it first
    if (raced && summarize(raced).status !== "DONE") {
      throw new Error(`unfinished publish run for this subject; resume it instead of starting over:\n${summarize(raced).text}`);
    }
    return createRun(file, subject, steps);
  });
}

function createRun(file, subject, steps) {
  const now = new Date().toISOString();
  const data = {
    schema: 1,
    model: MODEL,
    subject,
    run_id: crypto.randomUUID(), // namespaces the idempotency key of every step in this run
    order: steps,
    steps: Object.fromEntries(steps.map((name) => [name, { status: "pending", epoch: 0, history: [] }])),
    created_at: now,
    updated_at: now,
  };
  writeLedger(file, data);
  return data;
}

/** Idempotency key a step's remote write must carry as its marker. */
export function stepKey(data, name) {
  if (blank(data.run_id)) {
    throw new Error("publish run has no idempotency key (begun before RPL-197 markers); reconcile it by hand before claiming");
  }
  return `th-ledger:${data.run_id}:${name}`;
}

// Appends one history entry (append-only) and replaces the step.
function commit(data, name, next, { event, at, owner, detail }) {
  const prev = data.steps[name];
  const entry = {
    epoch: next.epoch ?? prev.epoch ?? 0,
    event,
    at: iso(at),
    owner: owner ? String(owner) : null,
    ...(detail ? { detail: String(detail).slice(0, 500) } : {}),
  };
  data.steps[name] = { ...next, history: [...(prev.history ?? []), entry], at: entry.at };
  data.updated_at = entry.at;
}

function carry(current) {
  const keep = { epoch: current.epoch, key: current.key };
  for (const field of CARRIED) if (current[field] !== undefined) keep[field] = current[field];
  return keep;
}

function claimLive(step, now) {
  const until = Date.parse(step.lease_expires_at ?? "");
  // A claim without a readable lease is treated as live: never assume expiry.
  return !Number.isFinite(until) || now < until;
}

const needsAudit = (step) => step.status === "done"
  && (step.verified !== true || ((step.rewrites ?? 0) > 0 && !step.settled_at));

const staleResult = (name, epoch, current, reason) => ({
  stale: true,
  name,
  status: "STALE",
  epoch,
  current_status: current.status,
  current_epoch: current.epoch,
  reason: reason ?? `epoch ${epoch} is no longer current (${current.epoch}, ${current.status}): the claim was lost`,
});

/**
 * The one compare-and-set (D2). Applies only when the step still has `epoch` and its status is in
 * `from`. An epoch mismatch returns a stale result and writes nothing; a disallowed source status
 * throws. `changes` may be a function of the current step (it may throw to refuse).
 */
function advance(data, name, { epoch, to, from, now, owner, event, detail, liveAt, changes }) {
  const current = data.steps[name];
  if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
  if (current.epoch !== epoch) return staleResult(name, epoch, current);
  if (!from.includes(current.status)) {
    const hint = UNCONFIRMED.includes(current.status) ? " — only reconcile by marker or a person-approved rewrite may change it" : "";
    throw new Error(`refused: step ${name} is ${current.status} (epoch ${current.epoch}); ${to} needs ${from.join(" or ")}${hint}`);
  }
  if (liveAt !== undefined && current.status === "claimed" && !claimLive(current, liveAt)) {
    return staleResult(name, epoch, current, "lease expired before dispatch: nothing may be written under this claim");
  }
  const extra = (typeof changes === "function" ? changes(current) : changes) ?? {};
  const next = { ...carry(current), status: to, ...extra, epoch: current.epoch };
  commit(data, name, next, { event, at: now, owner: owner ?? current.owner, detail: extra.error ?? extra.reconciled ?? detail });
  return { stale: false, name, status: next.status, ref: next.ref ?? null, refs: next.refs, verified: next.verified === true, epoch: next.epoch };
}

// Runs one read-modify-write under the lock. Only a change is written; a stale or refused result never is.
function mutate(file, subject, fn) {
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const result = fn(data);
    if (!result.stale && !result.noop) writeLedger(file, data);
    return result;
  });
}

const view = (name, result) => (result.stale
  ? { name, status: "STALE", epoch: result.epoch, current_status: result.current_status, current_epoch: result.current_epoch, reason: result.reason }
  : { name, status: result.status, epoch: result.epoch, ref: result.ref, refs: result.refs, verified: result.verified });

/**
 * Durable intent before a remote write. Exactly one session wins. The returned epoch is the
 * fence every later result of this claim must present.
 */
export function claimStep(file, subject, name, {
  owner,
  now = Date.now(),
  leaseMs = CLAIM_LEASE_MS,
  writeTimeoutMs = WRITE_TIMEOUT_MS,
  marginMs = LEASE_SAFETY_MARGIN_MS,
} = {}) {
  if (blank(owner)) throw new Error("claim requires an owner (session id)");
  assertTiming({ leaseMs, writeTimeoutMs, marginMs });
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    if (data.model !== MODEL) throw new Error(`publish run predates epoch fencing (RPL-197 round 8); reconcile ${name} by hand before claiming`);
    if (current.status === "done" || current.status === "skipped") throw new Error(`step ${name} is already ${current.status}; nothing to claim`);
    if (current.status === "duplicate") throw new Error(`step ${name} is DUPLICATE (${(current.refs ?? []).join(", ")}); a person must decide before anything is written`);
    if (UNCONFIRMED.includes(current.status)) {
      throw new Error(`step ${name} has a write dispatched at epoch ${current.epoch} that is not confirmed; reconcile by marker, or a person may approve a rewrite (rewrite --evidence ... --approved-by ...)`);
    }
    if (current.status === "claimed" && claimLive(current, now)) {
      throw new Error(`step ${name} is claimed by ${current.owner} (live claim until ${current.lease_expires_at})`);
    }
    const key = stepKey(data, name);
    const epoch = (current.epoch ?? 0) + 1;
    const writeDeadline = iso(now + writeTimeoutMs);
    const next = {
      ...carry(current),
      status: "claimed",
      epoch,
      key,
      owner: String(owner),
      lease_expires_at: iso(now + leaseMs),
      lease_ms: leaseMs,
      write_deadline: writeDeadline,
    };
    commit(data, name, next, { event: "claimed", at: now, owner });
    writeLedger(file, data);
    return { data, key, epoch, write_deadline: writeDeadline };
  });
}

/** Owner-only lease extension while a slow claim is still before its dispatch. */
export function heartbeat(file, subject, name, { owner, now = Date.now() } = {}) {
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current || current.status !== "claimed" || current.owner !== String(owner ?? "")) {
      throw new Error(`step ${name} is not claimed by ${owner}; the claim was lost — stop and reconcile`);
    }
    current.lease_expires_at = iso(now + (current.lease_ms ?? CLAIM_LEASE_MS));
    writeLedger(file, data);
    return data;
  });
}

/**
 * Dispatch (D1/D2): the moment before a write is sent. Only a live claim at its epoch, held by
 * `owner`, may dispatch. Returns a stale result (no write) when the claim is no longer ours.
 * Callers must not send the write unless the result is not stale.
 */
export function dispatchStep(file, subject, name, { epoch, owner, now = Date.now() } = {}) {
  if (!Number.isInteger(epoch)) throw new Error("dispatch needs --epoch (the epoch that claim printed)");
  if (blank(owner)) throw new Error("dispatch needs --owner (the session that holds the claim)");
  return mutate(file, subject, (data) => advance(data, name, {
    epoch,
    to: "dispatched",
    from: RULES.dispatched.from,
    now,
    owner,
    liveAt: now,
    event: "dispatched",
    changes: (current) => {
      if (String(owner) !== current.owner) throw new Error(`refused: the claim on ${name} belongs to ${current.owner}, not ${owner}`);
      return { dispatched_epoch: epoch, dispatched_at: iso(now) };
    },
  }));
}

/**
 * Manual bookkeeping (CLI `record`), a compare-and-set on the epoch. Throws on refusal and on STALE.
 * `done` needs the stored id; from a claim it also needs --verified (a pre-write lookup found it).
 * A done step can only be re-recorded as itself; verifying it is the audit (reconcileWithLookup).
 */
export function recordStep(file, subject, name, { epoch, status, ref, version, error, note, owner, reconciled, verified, now = Date.now() } = {}) {
  const to = MANUAL_TARGET[status];
  if (!to) throw new Error(`status ${status} cannot be recorded by hand: use done|failed|skipped|unconfirmed (claim, dispatch, reconcile and rewrite set the rest)`);
  if (!Number.isInteger(epoch)) throw new Error("record needs --epoch (the epoch that claim or report printed); nothing was changed");
  const newRef = blank(ref) ? undefined : String(ref);
  const result = mutate(file, subject, (data) => {
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    if (current.epoch !== epoch) return staleResult(name, epoch, current);
    if (to === "done" && current.status === "done") {
      if (newRef && newRef !== current.ref) throw new Error(`duplicate ${name}: already done as ${current.ref}; refusing a second record ${newRef}`);
      if (verified === true && current.verified !== true) throw new Error(`${name} is already done as ${current.ref}; verify it by readback with reconcile --found, not by record --verified`);
      return { noop: true, ...view(name, { stale: false, status: "done", epoch, ref: current.ref, refs: current.refs, verified: current.verified === true }) };
    }
    if (to === "done" && !newRef) throw new Error(`done ${name} needs the stored id (--ref) from the write or reread`);
    if (to === "done" && current.status === "claimed" && verified !== true) {
      throw new Error(`claimed ${name} can become done only with --verified, after a pre-write marker lookup found exactly ${newRef}`);
    }
    const hasEvidence = !blank(reconciled);
    if (current.status === "claimed" && String(owner ?? "") !== current.owner) {
      // Fencing: a live claim belongs to its owner even if a reread finds nothing yet.
      if (claimLive(current, now)) {
        throw new Error(`step ${name} is an active live claim of ${current.owner} until ${current.lease_expires_at}; only that owner may record it`);
      }
      if (!hasEvidence) {
        throw new Error(`step ${name}: claim of ${current.owner} expired; reread the remote side and pass the evidence (--reconciled) before recording ${status}`);
      }
    }
    return advance(data, name, {
      epoch,
      to,
      from: MANUAL[to],
      now,
      owner,
      event: `recorded_${to}`,
      changes: {
        ...(newRef ? { ref: newRef } : {}),
        ...(to === "done" ? { verified: verified === true } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(error ? { error: String(error).slice(0, 500) } : {}),
        ...(note ? { note: String(note).slice(0, 500) } : {}),
        ...(hasEvidence ? { reconciled: String(reconciled).slice(0, 500) } : {}),
      },
    });
  });
  if (result.noop) return result;
  if (result.stale) throw new Error(`STALE: ${name} is at epoch ${result.current_epoch} (${result.current_status}), not ${epoch}: the claim was lost; result discarded`);
  return result;
}

/**
 * Human-approved rewrite (D1 override): the only way to write an unconfirmed key again.
 * Bumps the epoch so any late result of the earlier write is fenced off, and opens the settle
 * window: the step stays UNVERIFIED until an audit at or after settle_after finds exactly its page.
 */
export function allowRewrite(file, subject, name, { evidence, approvedBy, now = Date.now(), writeTimeoutMs = WRITE_TIMEOUT_MS, marginMs = LEASE_SAFETY_MARGIN_MS } = {}) {
  if (blank(evidence)) throw new Error("rewrite needs the reread evidence (--evidence)");
  if (blank(approvedBy)) throw new Error("rewrite needs a person as --approved-by");
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    if (current.status !== "dispatched_unconfirmed") {
      throw new Error(`step ${name} is ${current.status}; a rewrite is allowed only for dispatched_unconfirmed`);
    }
    const dispatchedAt = Date.parse(current.dispatched_at ?? "");
    const base = Number.isFinite(dispatchedAt) ? dispatchedAt : now;
    const next = {
      status: "pending",
      epoch: current.epoch + 1,
      key: current.key,
      rewrites: (current.rewrites ?? 0) + 1,
      approved_by: String(approvedBy),
      settle_after: iso(base + writeTimeoutMs + marginMs),
    };
    commit(data, name, next, { event: "rewrite_approved", at: now, owner: approvedBy, detail: evidence });
    writeLedger(file, data);
    return { name, status: "pending", epoch: next.epoch, settle_after: next.settle_after };
  });
}

const TIMED_OUT = Object.freeze({ timedOut: true });

/**
 * One step publish. Claim, pre-write lookup, dispatch (CAS on epoch + live lease),
 * write under a hard timeout, readback. DONE only when readback returns exactly this write's id.
 * Returns { name, epoch, status, ref, key } where status is what was recorded, or STALE.
 */
export async function publishStep(file, subject, name, {
  owner,
  connector,
  now = Date.now(),
  leaseMs = CLAIM_LEASE_MS,
  writeTimeoutMs = WRITE_TIMEOUT_MS,
  marginMs = LEASE_SAFETY_MARGIN_MS,
} = {}) {
  assertTiming({ leaseMs, writeTimeoutMs, marginMs });
  if (typeof connector?.findByMarker !== "function" || typeof connector?.write !== "function") {
    throw new Error("publishStep needs a connector with findByMarker(key) and write(key)");
  }
  const { key, epoch } = claimStep(file, subject, name, { owner, now, leaseMs, writeTimeoutMs, marginMs });
  const step = (to, changes, event) => mutate(file, subject, (data) => advance(data, name, {
    epoch, to, from: RULES[to].from, now, owner, event, changes,
  }));
  const finish = (result) => ({ ...view(name, result), key });

  let found;
  try {
    found = (await connector.findByMarker(key)).map(String);
  } catch (error) {
    // Nothing was dispatched in this claim, so a failed lookup is a safe failure.
    return finish(step("failed", { error: `marker lookup failed before dispatch; nothing written: ${error.message}` }, "lookup_failed"));
  }
  if (found.length === 1) {
    return finish(step("done", { ref: found[0], verified: true, note: "found by marker before dispatch; not rewritten" }, "found_before_dispatch"));
  }
  if (found.length > 1) {
    return finish(step("duplicate", { refs: found, error: `duplicate remote pages: ${found.join(", ")}` }, "duplicate_before_dispatch"));
  }

  // Dispatch (D1/D2): after this CAS the key may reach the remote, and it is never written again automatically.
  const dispatched = dispatchStep(file, subject, name, { epoch, owner, now });
  if (dispatched.stale) return finish(dispatched);

  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(TIMED_OUT), writeTimeoutMs); });
  let written;
  try {
    written = await Promise.race([Promise.resolve().then(() => connector.write(key)), timeout]);
  } catch (error) {
    const why = error === TIMED_OUT
      ? "write timed out; reconcile by marker"
      : error?.definite === true
        ? `write rejected (${error.message}); nothing confirmed, reconcile by marker, no automatic rewrite`
        : `write outcome ambiguous (${error?.message ?? error}); reconcile by marker`;
    return finish(step("dispatched_unconfirmed", { error: why }, "unconfirmed"));
  } finally {
    clearTimeout(timer);
  }

  const id = written && !blank(written.id) ? String(written.id) : undefined;
  if (!id) return finish(step("dispatched_unconfirmed", { error: "write returned no id; reconcile by marker" }, "unconfirmed"));
  let after;
  try {
    after = (await connector.findByMarker(key)).map(String);
  } catch (error) {
    return finish(step("dispatched_unconfirmed", { ref: id, error: `read-back failed after write (${error.message}); reconcile by marker` }, "readback_failed"));
  }
  if (after.length === 1 && after[0] === id) return finish(step("done", { ref: id, verified: true }, "verified"));
  if (after.length > 1) return finish(step("duplicate", { refs: after, error: `duplicate remote pages: ${after.join(", ")}` }, "duplicate_after_write"));
  return finish(step("dispatched_unconfirmed", { ref: id, error: `read-back found ${after.length} page(s) for the marker: ${after.join(", ") || "none"}` }, "readback_mismatch"));
}

/**
 * Applies a marker lookup result under the epoch the lookup started with (D2/D3). Used by the CLI
 * `reconcile` and by reconcileStep. Target status comes from the lookup (see reconcileTarget).
 * Also the post-hoc audit of a done step: exactly its page keeps it done (verified); two or more
 * pages make it DUPLICATE; none (or a different single page) makes it UNVERIFIED.
 */
export function reconcileWithLookup(file, subject, name, { epoch, ids, now = Date.now(), owner } = {}) {
  const found = ids.map(String);
  const reconciled = `marker lookup found ${found.length ? found.join(", ") : "none"}`;
  return mutate(file, subject, (data) => {
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    if (current.epoch !== epoch) return staleResult(name, epoch, current);
    const to = reconcileTarget(name, current, found, now);
    // Audit after the settle window of a rewritten step: exactly its page settles it (F2).
    const settled = to === "done" && current.status === "done" && (current.rewrites ?? 0) > 0
      && current.settle_after !== undefined && now >= Date.parse(current.settle_after);
    return advance(data, name, {
      epoch,
      to,
      from: RULES[to].from,
      now,
      owner,
      event: "reconciled",
      detail: reconciled,
      changes: () => {
        if (to === "done") return { ref: found[0], verified: true, reconciled, ...(settled ? { settled_at: iso(now) } : {}) };
        if (to === "duplicate") return { refs: found, error: `duplicate remote pages: ${found.join(", ")}`, reconciled };
        if (to === "failed") return { reconciled };
        return { ...(current.ref ? { ref: current.ref } : {}), reconciled };
      },
    });
  });
}

function reconcileTarget(name, current, found, now) {
  if (found.length > 1) return "duplicate";
  if (found.length === 1) return current.status === "done" && found[0] !== current.ref ? "dispatched_unconfirmed" : "done";
  if (current.status === "claimed") {
    if (claimLive(current, now)) throw new Error(`step ${name}: claim of ${current.owner} is still live until ${current.lease_expires_at}; reconcile after it expires`);
    return "failed";
  }
  // Nothing found: a dispatched write is never reopened by time, so it stays unconfirmed (no rewrite).
  return "dispatched_unconfirmed";
}

/**
 * Resolves an interrupted or unconfirmed step by its marker, or audits a done step.
 * A dispatched write is never reopened by time, so reconcile of one that finds nothing stays unconfirmed.
 */
export async function reconcileStep(file, subject, name, { connector, now = Date.now() } = {}) {
  if (typeof connector?.findByMarker !== "function") throw new Error("reconcileStep needs a connector with findByMarker(key)");
  const data = loadRun(file, subject);
  const current = data.steps[name];
  if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
  if (current.status === "skipped") return { name, status: current.status, ref: null, verified: false };
  if (current.status === "duplicate") throw new Error(`step ${name} is DUPLICATE (${(current.refs ?? []).join(", ")}); a person must decide`);
  if (current.status !== "done" && !UNRESOLVED.includes(current.status)) throw new Error(`step ${name} is ${current.status}; only claimed, unconfirmed or done (audit) steps are reconciled`);
  if (current.status === "claimed" && claimLive(current, now)) {
    throw new Error(`step ${name}: claim of ${current.owner ?? "unknown owner"} is still live until ${current.lease_expires_at ?? "unknown"}; reconcile after it expires`);
  }
  const ids = await connector.findByMarker(current.key ?? stepKey(data, name));
  return view(name, reconcileWithLookup(file, subject, name, { epoch: current.epoch, ids, now }));
}

/** Steps still to execute, in order. Anything unresolved or unaudited blocks later steps. */
export function nextSteps(data) {
  const plan = [];
  for (const name of data.order) {
    const step = data.steps[name];
    if (step.status === "skipped") continue;
    if (step.status === "duplicate") return [{ name, action: "decide", previous: step.status }];
    if (needsAudit(step)) return [{ name, action: "reconcile", previous: step.status }];
    if (step.status === "done") continue;
    // Claimed but never dispatched, or dispatched without confirmation: reconcile by marker first.
    if (UNRESOLVED.includes(step.status)) return [{ name, action: "reconcile", previous: step.status }];
    plan.push({ name, action: "run", previous: step.status });
  }
  return plan;
}

export function summarize(data) {
  const pick = (...statuses) => data.order.filter((name) => statuses.includes(data.steps[name].status));
  const done = pick("done");
  const failed = pick("failed");
  const unconfirmed = pick(...UNCONFIRMED);
  const duplicate = pick("duplicate");
  const pending = pick("pending", "claimed");
  const skipped = pick("skipped");
  // A done step counts only when a readback by marker verified it, and a rewritten one only after its settled audit.
  const unverified = done.filter((name) => needsAudit(data.steps[name]));
  const rewritten = data.order.filter((name) => (data.steps[name].rewrites ?? 0) > 0);
  const incomplete = failed.length + pending.length;
  let status;
  if (duplicate.length) status = "DUPLICATE";
  else if (unconfirmed.length) status = "UNVERIFIED";
  else if (incomplete === 0) status = unverified.length ? "UNVERIFIED" : "DONE";
  else if (done.length === 0) status = failed.length ? "FAILED" : "NOT_STARTED";
  else status = "PARTIAL";
  const line = (name) => {
    const step = data.steps[name];
    const refs = step.refs?.length ? ` (${step.refs.join(", ")})` : "";
    const ref = step.ref ? ` (${step.ref}${step.version ? ` v${step.version}` : ""})` : "";
    const owner = step.owner ? ` owner ${step.owner}` : "";
    return `  - ${name}: ${step.status} epoch ${step.epoch ?? 0}${owner}${refs}${ref}${step.verified ? " [verified]" : ""}${step.error ? ` — ${step.error}` : ""}${step.note ? ` — ${step.note}` : ""}`;
  };
  const next = nextSteps(data);
  const text = [
    `Tech Hive 게시 결과: ${status} · ${data.subject}`,
    ...(duplicate.length ? [`중복 원격 페이지(duplicate) 단계: ${duplicate.join(", ")} — 자동 재시도·재작성 금지, 사람이 정리 여부를 결정한다`] : []),
    ...(unconfirmed.length ? [`결과 미확인 단계: ${unconfirmed.join(", ")} — 재조회(reconcile)로 확인 전 재작성 금지, 재작성은 사람 승인(rewrite)만`] : []),
    ...(failed.length ? [`실패 단계: ${failed.join(", ")}`] : []),
    ...(unverified.length ? [`재조회 미확인 완료 단계: ${unverified.join(", ")} — DONE으로 보고하지 않는다 (readback 또는 정산 재조회 필요)`] : []),
    ...(rewritten.length ? [`재작성 승인 기록: ${rewritten.map((n) => `${n} (승인자 ${data.steps[n].approved_by ?? "unknown"}, rewrites ${data.steps[n].rewrites}, 정산 시점 ${data.steps[n].settle_after ?? "unknown"})`).join(", ")} — 정산 시점 이후 재조회에서 2개 이상이 보이면 DUPLICATE로 보고된다`] : []),
    ...data.order.map(line),
    next.length ? `다음: ${next.map((s) => `${s.action}: ${s.name}`).join(" → ")}` : "다음: 없음",
  ].join("\n");
  return { status, done, failed, unconfirmed, duplicate, pending, skipped, unverified, rewritten, next, text };
}
