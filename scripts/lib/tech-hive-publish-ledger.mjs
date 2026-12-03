// RPL-197: per-subject step ledger for Tech Hive publication.
// Records detail / catalog / jira_link results so a partial failure resumes
// only the missing step. Remote writes go through a connector passed in by the
// caller (findByMarker / write); this module never calls Confluence or Jira itself.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const STATUSES = new Set(["pending", "done", "failed", "unknown", "skipped"]); // in_progress is set only by claimStep
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 30000;
// A claim is live until its lease ends; the owner extends it with heartbeat()
// while a slow write is in flight. Another session may reopen the step only
// after the lease is proven expired AND it has reread the remote side.
export const CLAIM_LEASE_MS = 15 * 60 * 1000;
// A remote write is abandoned (recorded UNKNOWN) after WRITE_TIMEOUT_MS. The lease
// must outlive that deadline plus LEASE_SAFETY_MARGIN_MS for requests still in flight,
// so that an expired lease means the old write can no longer land in the normal case.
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
  try {
    const data = JSON.parse(raw);
    if (!data || data.schema !== 1 || typeof data.steps !== "object") throw new Error("unexpected shape");
    return data;
  } catch (error) {
    // Resetting would forget a created detail page and invite a duplicate.
    throw new Error(`publish ledger is corrupt; inspect it before resuming: ${file}: ${error.message}`);
  }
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
    subject,
    run_id: crypto.randomUUID(), // namespaces the idempotency key of every step in this run
    order: steps,
    steps: Object.fromEntries(steps.map((name) => [name, { status: "pending" }])),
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

/**
 * Durable "I am about to write this step" intent, taken atomically before the
 * remote write. Exactly one session wins; an interrupted claim stays
 * in_progress and can only be reconciled, so a crash after a successful remote
 * write never leads to a second write. Returns the key and the write deadline.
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
    if (current.status === "done" || current.status === "skipped") throw new Error(`step ${name} is already ${current.status}; nothing to claim`);
    if (current.status === "in_progress") throw new Error(`step ${name} is claimed by ${current.owner}${claimLive(current, now) ? " (live claim)" : " (lease expired)"}; reconcile by reread before any retry`);
    if (current.status === "unknown") throw new Error(`step ${name} is UNKNOWN; reconcile by reread before any retry`);
    const key = stepKey(data, name);
    const writeDeadline = new Date(now + writeTimeoutMs).toISOString();
    data.steps[name] = {
      ...keepRef(current),
      status: "in_progress",
      key,
      owner: String(owner),
      lease_expires_at: new Date(now + leaseMs).toISOString(),
      lease_ms: leaseMs,
      write_deadline: writeDeadline,
      at: new Date(now).toISOString(),
    };
    data.updated_at = data.steps[name].at;
    writeLedger(file, data);
    return { data, key, write_deadline: writeDeadline };
  });
}

function claimLive(step, now) {
  const until = Date.parse(step.lease_expires_at ?? "");
  // A claim without a readable lease is treated as live: never assume expiry.
  return !Number.isFinite(until) || now < until;
}

/** Owner-only lease extension while a slow remote write is still running. */
export function heartbeat(file, subject, name, { owner, now = Date.now() } = {}) {
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current || current.status !== "in_progress" || current.owner !== String(owner ?? "")) {
      throw new Error(`step ${name} is not claimed by ${owner}; the claim was lost — stop and reconcile`);
    }
    current.lease_expires_at = new Date(now + (current.lease_ms ?? CLAIM_LEASE_MS)).toISOString();
    writeLedger(file, data);
    return data;
  });
}

function keepRef(step) {
  return step.ref ? { ref: step.ref } : {};
}

// The key is kept on every record. Lease fields are kept only while the step may
// still have a write in flight (UNKNOWN), so reconcile can wait for the lease to end.
function keepClaim(step, status) {
  const keep = step.key ? { key: step.key } : {};
  if (status === "unknown" && step.lease_expires_at) {
    for (const field of ["owner", "lease_expires_at", "lease_ms", "write_deadline"]) {
      if (step[field] !== undefined) keep[field] = step[field];
    }
  }
  return keep;
}

export function recordStep(file, subject, name, { status, ref, version, error, note, owner, reconciled, verified, now = Date.now() } = {}) {
  if (!STATUSES.has(status)) throw new Error(`unknown status: ${status}`);
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    const newRef = blank(ref) ? undefined : String(ref); // an empty ref never erases a recorded id
    if (current.status === "done" && current.ref && newRef && current.ref !== newRef) {
      throw new Error(`duplicate ${name}: already done as ${current.ref}; refusing a second record ${newRef}`);
    }
    if (current.status === "done" && status !== "done") {
      throw new Error(`step ${name} is already done as ${current.ref ?? "(no ref)"}; refusing to downgrade to ${status}`);
    }
    if (status === "done" && !newRef && !current.ref) throw new Error(`done ${name} needs the stored id (--ref) from the write or reread`);
    const hasEvidence = !blank(reconciled);
    if (current.status === "in_progress" && String(owner ?? "") !== current.owner) {
      // Fencing: a live claim belongs to its owner even if a reread finds nothing
      // yet (the owner may be about to write). A late former owner is refused too.
      if (claimLive(current, now)) {
        throw new Error(`step ${name} is an active live claim of ${current.owner} until ${current.lease_expires_at}; only that owner may record it`);
      }
      if (!hasEvidence) {
        throw new Error(`step ${name}: claim of ${current.owner} expired; reread the remote side and pass the evidence (--reconciled) before recording ${status}`);
      }
    }
    if (current.status === "unknown" && ["failed", "pending"].includes(status) && !hasEvidence) {
      throw new Error(`step ${name} is UNKNOWN; reread by exact id/identity and pass the evidence (--reconciled) before reopening it`);
    }
    // Verified means a readback by marker confirmed the page; a later plain record of the same id keeps it.
    const keepVerified = status === "done" && current.status === "done" && current.verified === true && (!newRef || newRef === current.ref);
    data.steps[name] = {
      status,
      ...(newRef ? { ref: newRef } : keepRef(current)),
      ...(status === "done" && (verified === true || keepVerified) ? { verified: true } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(error ? { error: String(error).slice(0, 500) } : {}),
      ...(note ? { note: String(note).slice(0, 500) } : {}),
      ...(hasEvidence ? { reconciled: String(reconciled).slice(0, 500) } : {}),
      ...keepClaim(current, status),
      at: new Date(now).toISOString(),
    };
    data.updated_at = data.steps[name].at;
    writeLedger(file, data);
    return data;
  });
}

const TIMED_OUT = Object.freeze({ timedOut: true });

/**
 * One step publish with no false success: claim, look up the marker, write with a
 * hard timeout, then read back by marker. DONE is recorded only when the readback
 * finds exactly the page this write created. Anything else is UNKNOWN.
 * Returns { name, key, status, ref } with the status that was recorded.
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
  const { key } = claimStep(file, subject, name, { owner, now, leaseMs, writeTimeoutMs, marginMs });
  const record = (fields) => {
    recordStep(file, subject, name, { owner, now, ...fields });
    return { name, key, status: fields.status, ref: fields.ref ?? null };
  };

  let existing;
  try {
    existing = await connector.findByMarker(key);
  } catch (error) {
    // Nothing was written yet in this claim, so a failed lookup is a safe failure.
    return record({ status: "failed", error: `marker lookup failed before write; nothing written: ${error.message}` });
  }
  if (existing.length === 1) return record({ status: "done", ref: existing[0], verified: true, note: "found by marker before write; not rewritten" });
  if (existing.length > 1) return record({ status: "unknown", error: `duplicate remote pages: ${existing.join(", ")}` });

  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(TIMED_OUT), writeTimeoutMs); });
  let written;
  try {
    written = await Promise.race([Promise.resolve().then(() => connector.write(key)), timeout]);
  } catch (error) {
    if (error === TIMED_OUT) return record({ status: "unknown", error: "write timed out; reconcile by marker" });
    if (error?.definite === true) return record({ status: "failed", error: error.message });
    return record({ status: "unknown", error: `write outcome ambiguous (${error?.message ?? error}); reconcile by marker` });
  } finally {
    clearTimeout(timer);
  }

  const id = written && !blank(written.id) ? String(written.id) : undefined;
  if (!id) return record({ status: "unknown", error: "write returned no id; reconcile by marker" });
  let after;
  try {
    after = await connector.findByMarker(key);
  } catch (error) {
    return record({ status: "unknown", ref: id, error: `read-back failed after write (${error.message}); reconcile by marker` });
  }
  if (after.length === 1 && String(after[0]) === id) return record({ status: "done", ref: id, verified: true });
  return record({ status: "unknown", ref: id, error: `read-back found ${after.length} page(s) for the marker: ${after.join(", ") || "none"}` });
}

/**
 * Resolves an UNKNOWN (or interrupted) step by its marker. Only after the previous
 * claim's lease has expired, so a write still in flight cannot land afterwards.
 */
export async function reconcileStep(file, subject, name, { connector, now = Date.now() } = {}) {
  if (typeof connector?.findByMarker !== "function") throw new Error("reconcileStep needs a connector with findByMarker(key)");
  const data = loadRun(file, subject);
  const current = data.steps[name];
  if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
  if (current.status === "done" || current.status === "skipped") return { name, status: current.status, ref: current.ref ?? null };
  if (current.status !== "unknown" && current.status !== "in_progress") {
    throw new Error(`step ${name} is ${current.status}; only UNKNOWN or interrupted claims are reconciled`);
  }
  const leaseLive = current.lease_expires_at ? claimLive(current, now) : current.status === "in_progress";
  if (leaseLive) {
    throw new Error(`step ${name}: claim of ${current.owner ?? "unknown owner"} is still live until ${current.lease_expires_at ?? "unknown"}; reconcile after it expires`);
  }
  const ids = await connector.findByMarker(current.key ?? stepKey(data, name));
  const reconciled = `marker lookup found ${ids.length ? ids.join(", ") : "none"}`;
  if (ids.length === 1) return recordReconciled(file, subject, name, { status: "done", ref: ids[0], verified: true, reconciled, now });
  if (ids.length === 0) return recordReconciled(file, subject, name, { status: "failed", reconciled, now });
  return recordReconciled(file, subject, name, { status: "unknown", error: `duplicate remote pages: ${ids.join(", ")}`, reconciled, now });
}

function recordReconciled(file, subject, name, fields) {
  recordStep(file, subject, name, fields);
  const step = loadRun(file, subject).steps[name];
  return { name, status: step.status, ref: step.ref ?? null, verified: step.verified === true };
}

/**
 * Steps still to execute, in order. An UNKNOWN step returns a single
 * "reconcile" action: reread by exact id/identity before any retry.
 */
export function nextSteps(data) {
  const plan = [];
  for (const name of data.order) {
    const step = data.steps[name];
    if (step.status === "done" || step.status === "skipped") continue;
    // UNKNOWN, or claimed and never recorded (crash or another live session):
    // the remote write may have happened, so reread before anything else.
    if (step.status === "unknown" || step.status === "in_progress") return [{ name, action: "reconcile", previous: step.status }];
    plan.push({ name, action: "run", previous: step.status });
  }
  return plan;
}

export function summarize(data) {
  const pick = (status) => data.order.filter((name) => data.steps[name].status === status);
  const done = pick("done");
  const failed = pick("failed");
  const unknown = pick("unknown");
  const pending = [...pick("pending"), ...pick("in_progress")];
  const skipped = pick("skipped");
  // A done step counts only when a readback by marker verified it (or a human passed --verified).
  const unverified = done.filter((name) => data.steps[name].verified !== true);
  const incomplete = failed.length + unknown.length + pending.length;
  const status = incomplete === 0 ? (unverified.length ? "UNVERIFIED" : "DONE")
    : done.length === 0 ? (failed.length + unknown.length > 0 ? "FAILED" : "NOT_STARTED")
      : "PARTIAL";
  const line = (name) => {
    const step = data.steps[name];
    return `  - ${name}: ${step.status}${step.ref ? ` (${step.ref}${step.version ? ` v${step.version}` : ""})` : ""}${step.verified ? " [verified]" : ""}${step.error ? ` — ${step.error}` : ""}${step.note ? ` — ${step.note}` : ""}`;
  };
  const next = nextSteps(data);
  const text = [
    `Tech Hive 게시 결과: ${status} · ${data.subject}`,
    ...(failed.length ? [`실패 단계: ${failed.join(", ")}`] : []),
    ...(unknown.length ? [`결과 불명(UNKNOWN) 단계: ${unknown.join(", ")} — 재조회로 확인 전 재시도 금지`] : []),
    ...(unverified.length ? [`재조회 미확인 완료 단계: ${unverified.join(", ")} — DONE으로 보고하지 않는다`] : []),
    ...data.order.map(line),
    next.length ? `다음: ${next.map((s) => `${s.action}: ${s.name}`).join(" → ")}` : "다음: 없음",
  ].join("\n");
  return { status, done, failed, unknown, pending, skipped, unverified, next, text };
}
