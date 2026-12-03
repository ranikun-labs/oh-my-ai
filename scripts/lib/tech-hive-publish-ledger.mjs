// RPL-197: per-subject step ledger for Tech Hive publication (round 8 model).
// Invariants:
//  D1  at most ONE automatic remote write per idempotency key. Once a write is
//      dispatched, no code path here writes that key again; resume = marker lookup.
//  D2  per-step epoch fencing. Every claim bumps the epoch; every result of remote I/O
//      is a compare-and-set on the epoch it started with. A stale result is discarded (STALE).
//  D3  success is decided only by a marker lookup that returns exactly the recorded page.
// Remote writes go through a connector passed in by the caller (findByMarker / write);
// this module never calls Confluence or Jira itself.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MODEL = 2; // runs with this model carry epochs; older runs are refused for claims
export const STATUSES = new Set(["pending", "claimed", "dispatched", "dispatched_unconfirmed", "done", "duplicate", "failed", "skipped"]);
const MANUAL_STATUSES = new Set(["pending", "done", "failed", "skipped"]); // what `record` may set by hand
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

// Fields every transition keeps: the epoch, the key and the rewrite trail.
function carry(current) {
  const keep = { epoch: current.epoch, key: current.key };
  for (const field of ["rewrites", "approved_by"]) if (current[field] !== undefined) keep[field] = current[field];
  return keep;
}

function claimLive(step, now) {
  const until = Date.parse(step.lease_expires_at ?? "");
  // A claim without a readable lease is treated as live: never assume expiry.
  return !Number.isFinite(until) || now < until;
}

/**
 * Compare-and-set on the epoch (D2). Applies only when the step still has the epoch the
 * caller started with and one of the allowed statuses. Otherwise nothing is written and
 * the result is STALE. `fields` may be a function of the current step (it can refuse by throwing).
 */
function casRecord(file, subject, name, { epoch, allowed, now, owner, event, detail, liveAt }, fields) {
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    if (current.epoch !== epoch || !allowed.includes(current.status)) {
      return { stale: true, name, status: "STALE", current_status: current.status, current_epoch: current.epoch, epoch };
    }
    if (liveAt !== undefined && current.status === "claimed" && !claimLive(current, liveAt)) {
      return { stale: true, name, status: "STALE", current_status: current.status, current_epoch: current.epoch, epoch, reason: "lease expired before dispatch" };
    }
    const changes = typeof fields === "function" ? fields(current) : fields;
    const next = { ...carry(current), ...changes, epoch: current.epoch };
    commit(data, name, next, { event, at: now, owner: owner ?? current.owner, detail: changes.error ?? changes.reconciled ?? detail });
    writeLedger(file, data);
    return { stale: false, name, status: next.status, ref: next.ref ?? null, refs: next.refs, verified: next.verified === true, epoch: next.epoch };
  });
}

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

/** Manual bookkeeping (CLI `record`). Cannot touch a dispatched write, a duplicate, or a live claim. */
export function recordStep(file, subject, name, { status, ref, version, error, note, owner, reconciled, verified, now = Date.now() } = {}) {
  if (!STATUSES.has(status)) throw new Error(`unknown status: ${status}`);
  if (!MANUAL_STATUSES.has(status)) throw new Error(`status ${status} is set only by claim, publish or reconcile, not by record`);
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    if (UNCONFIRMED.includes(current.status) || current.status === "duplicate") {
      throw new Error(`step ${name} is ${current.status} (epoch ${current.epoch}): only reconcile by marker or a person-approved rewrite may change it`);
    }
    const newRef = blank(ref) ? undefined : String(ref); // an empty ref never erases a recorded id
    if (current.status === "done" && current.ref && newRef && current.ref !== newRef) {
      throw new Error(`duplicate ${name}: already done as ${current.ref}; refusing a second record ${newRef}`);
    }
    if (current.status === "done" && status !== "done") {
      throw new Error(`step ${name} is already done as ${current.ref ?? "(no ref)"}; refusing to downgrade to ${status}`);
    }
    if (status === "done" && !newRef && !current.ref) throw new Error(`done ${name} needs the stored id (--ref) from the write or reread`);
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
    // Verified means a readback by marker confirmed the page; a later plain record of the same id keeps it.
    const keepVerified = status === "done" && current.status === "done" && current.verified === true && (!newRef || newRef === current.ref);
    const next = {
      ...carry(current),
      status,
      ...(newRef ? { ref: newRef } : current.status === "done" && current.ref ? { ref: current.ref } : {}),
      ...(status === "done" && (verified === true || keepVerified) ? { verified: true } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(error ? { error: String(error).slice(0, 500) } : {}),
      ...(note ? { note: String(note).slice(0, 500) } : {}),
      ...(hasEvidence ? { reconciled: String(reconciled).slice(0, 500) } : {}),
    };
    commit(data, name, next, { event: `recorded_${status}`, at: now, owner });
    writeLedger(file, data);
    return data;
  });
}

/**
 * Human-approved rewrite (D1 override): the only way to write an unconfirmed key again.
 * Bumps the epoch so any late result of the earlier write is fenced off.
 */
export function allowRewrite(file, subject, name, { evidence, approvedBy, now = Date.now() } = {}) {
  if (blank(evidence)) throw new Error("rewrite needs the reread evidence (--evidence)");
  if (blank(approvedBy)) throw new Error("rewrite needs a person as --approved-by");
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    if (current.status !== "dispatched_unconfirmed") {
      throw new Error(`step ${name} is ${current.status}; a rewrite is allowed only for dispatched_unconfirmed`);
    }
    const next = {
      status: "pending",
      epoch: current.epoch + 1,
      key: current.key,
      rewrites: (current.rewrites ?? 0) + 1,
      approved_by: String(approvedBy),
    };
    commit(data, name, next, { event: "rewrite_approved", at: now, owner: approvedBy, detail: evidence });
    writeLedger(file, data);
    return data;
  });
}

const TIMED_OUT = Object.freeze({ timedOut: true });

const view = (name, result) => (result.stale
  ? { name, status: "STALE", epoch: result.epoch, current_status: result.current_status, current_epoch: result.current_epoch, reason: result.reason }
  : { name, status: result.status, epoch: result.epoch, ref: result.ref, refs: result.refs, verified: result.verified });

/**
 * One step publish. Claim, pre-write lookup, dispatch (CAS on epoch + live lease),
 * write under a hard timeout, readback. DONE only when readback returns exactly this write's id.
 * Returns { name, epoch, status, ref } where status is what was recorded, or STALE.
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
  const cas = (allowed, fields, extra = {}) => casRecord(file, subject, name, { epoch, allowed, now, owner, ...extra }, fields);
  const finish = (result) => ({ ...view(name, result), key });

  let found;
  try {
    found = (await connector.findByMarker(key)).map(String);
  } catch (error) {
    // Nothing was dispatched in this claim, so a failed lookup is a safe failure.
    return finish(cas(["claimed"], { status: "failed", error: `marker lookup failed before dispatch; nothing written: ${error.message}` }, { event: "lookup_failed" }));
  }
  if (found.length === 1) {
    return finish(cas(["claimed"], { status: "done", ref: found[0], verified: true, note: "found by marker before dispatch; not rewritten" }, { event: "found_before_dispatch" }));
  }
  if (found.length > 1) {
    return finish(cas(["claimed"], { status: "duplicate", refs: found, error: `duplicate remote pages: ${found.join(", ")}` }, { event: "duplicate_before_dispatch" }));
  }

  // Dispatch (D1/D2): after this CAS the key may reach the remote, and it is never written again automatically.
  const dispatched = cas(["claimed"], { status: "dispatched", dispatched_epoch: epoch, dispatched_at: iso(now) }, { event: "dispatched", liveAt: now });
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
    return finish(cas(UNCONFIRMED, { status: "dispatched_unconfirmed", error: why }, { event: "unconfirmed" }));
  } finally {
    clearTimeout(timer);
  }

  const id = written && !blank(written.id) ? String(written.id) : undefined;
  if (!id) return finish(cas(UNCONFIRMED, { status: "dispatched_unconfirmed", error: "write returned no id; reconcile by marker" }, { event: "unconfirmed" }));
  let after;
  try {
    after = (await connector.findByMarker(key)).map(String);
  } catch (error) {
    return finish(cas(UNCONFIRMED, { status: "dispatched_unconfirmed", ref: id, error: `read-back failed after write (${error.message}); reconcile by marker` }, { event: "readback_failed" }));
  }
  if (after.length === 1 && after[0] === id) return finish(cas(UNCONFIRMED, { status: "done", ref: id, verified: true }, { event: "verified" }));
  if (after.length > 1) return finish(cas(UNCONFIRMED, { status: "duplicate", refs: after, error: `duplicate remote pages: ${after.join(", ")}` }, { event: "duplicate_after_write" }));
  return finish(cas(UNCONFIRMED, { status: "dispatched_unconfirmed", ref: id, error: `read-back found ${after.length} page(s) for the marker: ${after.join(", ") || "none"}` }, { event: "readback_mismatch" }));
}

/**
 * Applies a marker lookup result under the epoch the lookup started with (D2/D3).
 * 1 id -> done (verified); >1 -> duplicate; 0 -> failed only for a never-dispatched claim,
 * otherwise the step stays dispatched_unconfirmed (no rewrite).
 */
export function reconcileWithLookup(file, subject, name, { epoch, ids, now = Date.now(), owner } = {}) {
  const found = ids.map(String);
  const reconciled = `marker lookup found ${found.length ? found.join(", ") : "none"}`;
  return casRecord(file, subject, name, { epoch, allowed: UNRESOLVED, now, owner, event: "reconciled", liveAt: undefined }, (current) => {
    if (found.length === 1) return { status: "done", ref: found[0], verified: true, reconciled };
    if (found.length > 1) return { status: "duplicate", refs: found, error: `duplicate remote pages: ${found.join(", ")}`, reconciled };
    if (current.status === "claimed") {
      if (claimLive(current, now)) throw new Error(`step ${name}: claim of ${current.owner} is still live until ${current.lease_expires_at}; reconcile after it expires`);
      return { status: "failed", reconciled };
    }
    return { status: "dispatched_unconfirmed", reconciled };
  });
}

/**
 * Resolves an interrupted or unconfirmed step by its marker. A dispatched write is never
 * reopened by time, so reconcile of one that finds nothing stays unconfirmed.
 */
export async function reconcileStep(file, subject, name, { connector, now = Date.now() } = {}) {
  if (typeof connector?.findByMarker !== "function") throw new Error("reconcileStep needs a connector with findByMarker(key)");
  const data = loadRun(file, subject);
  const current = data.steps[name];
  if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
  if (current.status === "done" || current.status === "skipped") return { name, status: current.status, ref: current.ref ?? null, verified: current.verified === true };
  if (current.status === "duplicate") throw new Error(`step ${name} is DUPLICATE (${(current.refs ?? []).join(", ")}); a person must decide`);
  if (!UNRESOLVED.includes(current.status)) throw new Error(`step ${name} is ${current.status}; only claimed or unconfirmed writes are reconciled`);
  if (current.status === "claimed" && claimLive(current, now)) {
    throw new Error(`step ${name}: claim of ${current.owner ?? "unknown owner"} is still live until ${current.lease_expires_at ?? "unknown"}; reconcile after it expires`);
  }
  const ids = await connector.findByMarker(current.key ?? stepKey(data, name));
  return view(name, reconcileWithLookup(file, subject, name, { epoch: current.epoch, ids, now }));
}

/** Steps still to execute, in order. Anything unresolved blocks later steps. */
export function nextSteps(data) {
  const plan = [];
  for (const name of data.order) {
    const step = data.steps[name];
    if (step.status === "done" || step.status === "skipped") continue;
    if (step.status === "duplicate") return [{ name, action: "decide", previous: step.status }];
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
  // A done step counts only when a readback by marker verified it (or a human passed --verified).
  const unverified = done.filter((name) => data.steps[name].verified !== true);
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
    ...(unverified.length ? [`재조회 미확인 완료 단계: ${unverified.join(", ")} — DONE으로 보고하지 않는다`] : []),
    ...(rewritten.length ? [`재작성 승인 기록: ${rewritten.map((n) => `${n} (승인자 ${data.steps[n].approved_by ?? "unknown"}, rewrites ${data.steps[n].rewrites})`).join(", ")} — 이후 중복이 보이면 DUPLICATE로 보고된다`] : []),
    ...data.order.map(line),
    next.length ? `다음: ${next.map((s) => `${s.action}: ${s.name}`).join(" → ")}` : "다음: 없음",
  ].join("\n");
  return { status, done, failed, unconfirmed, duplicate, pending, skipped, unverified, rewritten, next, text };
}
