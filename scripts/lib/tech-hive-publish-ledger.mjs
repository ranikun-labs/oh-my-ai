// RPL-197: per-subject step ledger for Tech Hive publication.
// Records detail / catalog / jira_link results so a partial failure resumes
// only the missing step. It never calls Confluence or Jira itself.
import fs from "node:fs";
import path from "node:path";

export const STATUSES = new Set(["pending", "done", "failed", "unknown", "skipped"]); // in_progress is set only by claimStep
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 30000;
// A claim is live until its lease ends; the owner extends it with heartbeat()
// while a slow write is in flight. Another session may reopen the step only
// after the lease is proven expired AND it has reread the remote side.
export const CLAIM_LEASE_MS = 15 * 60 * 1000;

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
    order: steps,
    steps: Object.fromEntries(steps.map((name) => [name, { status: "pending" }])),
    created_at: now,
    updated_at: now,
  };
  writeLedger(file, data);
  return data;
}

/**
 * Durable "I am about to write this step" intent, taken atomically before the
 * remote write. Exactly one session wins; an interrupted claim stays
 * in_progress and can only be reconciled, so a crash after a successful remote
 * write never leads to a second write.
 */
export function claimStep(file, subject, name, { owner, now = Date.now() } = {}) {
  if (blank(owner)) throw new Error("claim requires an owner (session id)");
  return withLock(file, () => {
    const data = loadRun(file, subject);
    const current = data.steps[name];
    if (!current) throw new Error(`step ${name} is not part of this run (${data.order.join(", ")})`);
    if (current.status === "done" || current.status === "skipped") throw new Error(`step ${name} is already ${current.status}; nothing to claim`);
    if (current.status === "in_progress") throw new Error(`step ${name} is claimed by ${current.owner}${claimLive(current, now) ? " (live claim)" : " (lease expired)"}; reconcile by reread before any retry`);
    if (current.status === "unknown") throw new Error(`step ${name} is UNKNOWN; reconcile by reread before any retry`);
    data.steps[name] = {
      ...keepRef(current),
      status: "in_progress",
      owner: String(owner),
      lease_expires_at: new Date(now + CLAIM_LEASE_MS).toISOString(),
      at: new Date(now).toISOString(),
    };
    data.updated_at = data.steps[name].at;
    writeLedger(file, data);
    return data;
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
    current.lease_expires_at = new Date(now + CLAIM_LEASE_MS).toISOString();
    writeLedger(file, data);
    return data;
  });
}

function keepRef(step) {
  return step.ref ? { ref: step.ref } : {};
}

export function recordStep(file, subject, name, { status, ref, version, error, note, owner, reconciled, now = Date.now() } = {}) {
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
    data.steps[name] = {
      status,
      ...(newRef ? { ref: newRef } : keepRef(current)),
      ...(version !== undefined ? { version } : {}),
      ...(error ? { error: String(error).slice(0, 500) } : {}),
      ...(note ? { note: String(note).slice(0, 500) } : {}),
      ...(hasEvidence ? { reconciled: String(reconciled).slice(0, 500) } : {}),
      at: new Date(now).toISOString(),
    };
    data.updated_at = data.steps[name].at;
    writeLedger(file, data);
    return data;
  });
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
  const status = failed.length + unknown.length + pending.length === 0 ? "DONE"
    : done.length === 0 ? (failed.length + unknown.length > 0 ? "FAILED" : "NOT_STARTED")
      : "PARTIAL";
  const line = (name) => {
    const step = data.steps[name];
    return `  - ${name}: ${step.status}${step.ref ? ` (${step.ref}${step.version ? ` v${step.version}` : ""})` : ""}${step.error ? ` — ${step.error}` : ""}${step.note ? ` — ${step.note}` : ""}`;
  };
  const next = nextSteps(data);
  const text = [
    `Tech Hive 게시 결과: ${status} · ${data.subject}`,
    ...(failed.length ? [`실패 단계: ${failed.join(", ")}`] : []),
    ...(unknown.length ? [`결과 불명(UNKNOWN) 단계: ${unknown.join(", ")} — 재조회로 확인 전 재시도 금지`] : []),
    ...data.order.map(line),
    next.length ? `다음: ${next.map((s) => `${s.action}: ${s.name}`).join(" → ")}` : "다음: 없음",
  ].join("\n");
  return { status, done, failed, unknown, pending, skipped, next, text };
}
