#!/usr/bin/env node
// RPL-197: partial publish failure resumes only the failed step. Offline fake connector.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(root, "scripts", "tech-hive-publish-ledger.mjs");
const ledger = await import(path.join(root, "scripts", "lib", "tech-hive-publish-ledger.mjs"));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "th-ledger-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
let passed = 0;
const failed = [];
async function ok(id, fn) {
  try {
    await fn();
  } catch (error) {
    failed.push(id);
    console.log(`failed: ${id}\n  ${error.message.split("\n").slice(0, 3).join("\n  ")}`);
    return;
  }
  passed += 1;
  console.log(`passed: ${id}`);
}

const stepOf = (key) => key.slice(key.lastIndexOf(":") + 1);

// Fake remote: pages carry the idempotency key as their marker, like the real page body would.
// `catalog` scripts the catalog write: "ok", "fail" (definite error) or "ambiguous" (page lands, response lost).
function fakeRemote({ catalog = "ok" } = {}) {
  const pages = [];
  const calls = { detail: 0, catalog: 0, jira_link: 0 };
  let seq = 910000;
  const place = (key) => {
    const step = stepOf(key);
    const id = step === "detail" ? String(++seq) : step === "catalog" ? "row-42" : "RPL-1";
    pages.push({ id, marker: key, step });
    return id;
  };
  return {
    pages,
    calls,
    place,
    async findByMarker(key) {
      return pages.filter((page) => page.marker === key).map((page) => page.id);
    },
    async write(key) {
      const step = stepOf(key);
      calls[step] += 1;
      if (step === "catalog" && catalog === "fail") throw Object.assign(new Error("HTTP 409 catalog row conflict"), { definite: true });
      if (step === "catalog" && catalog === "ambiguous") {
        place(key);
        throw new Error("connection reset after send");
      }
      return { id: place(key) };
    },
  };
}

// Minimal publish procedure as the skill describes it: ask the ledger what to run, publish by marker.
async function publish(file, subject, connector) {
  const state = ledger.loadRun(file, subject, { steps: ["detail", "catalog", "jira_link"] });
  for (const step of ledger.nextSteps(state)) {
    if (step.action !== "run") break; // unconfirmed, interrupted or duplicate: reconcile or decide before any retry
    const result = await ledger.publishStep(file, subject, step.name, { owner: "test", connector });
    if (result.status !== "done") break;
  }
  return ledger.summarize(ledger.loadRun(file, subject));
}

const subject = "https://example.org/vectorlab";

await ok("TH-PL-001 a rejected catalog write is UNVERIFIED (dispatched, unconfirmed), never a silent retry", async () => {
  const file = path.join(tmp, "a.json");
  const summary = await publish(file, subject, fakeRemote({ catalog: "fail" }));
  assert.equal(summary.status, "UNVERIFIED");
  assert.deepEqual(summary.unconfirmed, ["catalog"]);
  assert.deepEqual(summary.done, ["detail"]);
  assert.match(summary.text, /UNVERIFIED/);
  assert.match(summary.text, /catalog/);
  assert.match(summary.text, /910001/); // keep the created detail id for resume
});

await ok("TH-PL-002 an unconfirmed catalog is not re-sent by a plain rerun; after an approved rewrite only catalog is written", async () => {
  const file = path.join(tmp, "a.json");
  const connector = fakeRemote();
  const reconciled = await ledger.reconcileStep(file, subject, "catalog", { connector });
  assert.equal(reconciled.status, "dispatched_unconfirmed");
  let summary = await publish(file, subject, connector);
  assert.equal(connector.calls.catalog, 0, "a plain rerun must not write an unconfirmed step");
  ledger.allowRewrite(file, subject, "catalog", { evidence: "reread by marker: no catalog row", approvedBy: "owner" });
  summary = await publish(file, subject, connector);
  assert.equal(connector.calls.detail, 0, "the detail page is never re-created");
  assert.equal(connector.calls.catalog, 1, "exactly one approved rewrite");
  assert.equal(summary.status, "UNVERIFIED", "a rewritten step is not DONE before its settled audit (RPL-197 round 9)");
  assert.match(summary.text, /재작성 승인 기록: catalog/);
  const settleAfter = Date.parse(ledger.loadRun(file, subject).steps.catalog.settle_after);
  await ledger.reconcileStep(file, subject, "catalog", { connector, now: settleAfter + 1 });
  summary = ledger.summarize(ledger.loadRun(file, subject));
  assert.equal(summary.status, "DONE");
  assert.deepEqual(summary.failed, []);
});

await ok("TH-PL-003 ambiguous write is dispatched_unconfirmed; reconcile by marker, never a blind retry", async () => {
  const file = path.join(tmp, "b.json");
  const remote = fakeRemote({ catalog: "ambiguous" }); // the row lands although the response is lost
  let summary = await publish(file, subject, remote);
  assert.equal(summary.status, "UNVERIFIED");
  assert.deepEqual(summary.unconfirmed, ["catalog"]);
  summary = await publish(file, subject, remote);
  assert.equal(remote.calls.catalog, 1, "must not retry an unconfirmed step before reconcile");
  assert.equal(ledger.nextSteps(ledger.loadRun(file, subject))[0].action, "reconcile");
  const reconciled = await ledger.reconcileStep(file, subject, "catalog", { connector: remote });
  assert.equal(reconciled.status, "done");
  assert.equal(reconciled.verified, true);
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "PARTIAL"); // jira_link still pending
});

await ok("TH-PL-004 a second, different detail id for the same subject is refused", () => {
  const file = path.join(tmp, "c.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  ledger.claimStep(file, subject, "detail", { owner: "x" });
  ledger.recordStep(file, subject, "detail", { epoch: 1, owner: "x", status: "done", ref: "910001", verified: true });
  assert.throws(() => ledger.recordStep(file, subject, "detail", { epoch: 1, status: "done", ref: "910002" }), /duplicate/i);
  ledger.recordStep(file, subject, "detail", { epoch: 1, status: "done", ref: "910001" }); // idempotent same id
});

await ok("TH-PL-005 optional steps can be skipped; skipped is not a failure", () => {
  const file = path.join(tmp, "d.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog", "jira_link"] });
  ledger.claimStep(file, subject, "detail", { owner: "x" });
  ledger.recordStep(file, subject, "detail", { epoch: 1, owner: "x", status: "done", ref: "1", verified: true });
  ledger.claimStep(file, subject, "catalog", { owner: "x" });
  ledger.recordStep(file, subject, "catalog", { epoch: 1, owner: "x", status: "done", ref: "2", verified: true });
  ledger.recordStep(file, subject, "jira_link", { epoch: 0, status: "skipped", note: "no existing Primary issue" });
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "DONE");
});

await ok("TH-PL-006 CLI records, plans and reports with exit codes", () => {
  const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state") };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  assert.equal(run("begin", "--subject", subject, "--steps", "detail,catalog").status, 0);
  assert.equal(run("claim", "--subject", subject, "--step", "detail", "--owner", "cli").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "detail", "--epoch", "1", "--status", "done", "--ref", "910001", "--verified", "--owner", "cli").status, 0);
  assert.equal(run("claim", "--subject", subject, "--step", "catalog", "--owner", "cli").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "catalog", "--epoch", "1", "--status", "failed", "--error", "timeout", "--owner", "cli").status, 0);
  let res = run("plan", "--subject", subject);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /catalog/);
  assert.doesNotMatch(res.stdout, /run: detail/);
  res = run("report", "--subject", subject);
  assert.equal(res.status, 3); // PARTIAL
  assert.match(res.stdout, /PARTIAL/);
  assert.match(res.stdout, /실패 단계: catalog/);
  res = run("record", "--subject", subject, "--step", "detail", "--epoch", "1", "--status", "done", "--ref", "999");
  assert.notEqual(res.status, 0);
  res = run("claim", "--subject", subject, "--step", "catalog", "--owner", "cli");
  assert.equal(res.status, 0);
  assert.match(res.stdout, /idempotency key: th-ledger:/);
  assert.match(res.stdout, /write deadline: /);
  assert.equal(run("heartbeat", "--subject", subject, "--step", "catalog", "--owner", "cli").status, 0);
  assert.notEqual(run("heartbeat", "--subject", subject, "--step", "catalog", "--owner", "other").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "catalog", "--epoch", "2", "--status", "done", "--ref", "row-1", "--verified", "--owner", "cli").status, 0);
  assert.equal(run("report", "--subject", subject).status, 0);
});

await ok("TH-PL-007 corrupt ledger is reported, never silently reset to a fresh run", () => {
  const file = path.join(tmp, "e.json");
  fs.writeFileSync(file, "{broken");
  assert.throws(() => ledger.loadRun(file, subject, { steps: ["detail"] }), /ledger/i);
});

await ok("TH-PL-008 a new run starts only after the previous one is DONE", () => {
  const file = path.join(tmp, "f.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  ledger.claimStep(file, subject, "detail", { owner: "x" });
  ledger.recordStep(file, subject, "detail", { epoch: 1, owner: "x", status: "done", ref: "1", verified: true });
  assert.throws(() => ledger.loadRun(file, subject, { steps: ["detail", "catalog"], fresh: true }), /resume/);
  ledger.claimStep(file, subject, "catalog", { owner: "x" });
  ledger.recordStep(file, subject, "catalog", { epoch: 1, owner: "x", status: "done", ref: "2", verified: true });
  const next = ledger.loadRun(file, subject, { steps: ["detail"], fresh: true });
  assert.equal(next.steps.detail.status, "pending");
});

await ok("TH-PL-009 crash after a successful remote write never re-creates the detail (Codex MAJOR)", async () => {
  const file = path.join(tmp, "g.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  const sessionA = fakeRemote();
  const { key, epoch } = ledger.claimStep(file, subject, "detail", { owner: "session-a" }); // durable intent before the write
  ledger.dispatchStep(file, subject, "detail", { epoch, owner: "session-a" }); // the write is dispatched before it is sent
  await sessionA.write(key); // remote success ...
  // ... process dies here, before the result is recorded.
  const rerun = fakeRemote();
  await publish(file, subject, rerun);
  assert.equal(rerun.calls.detail, 0, "an interrupted dispatched write must be reconciled, not repeated");
  assert.equal(ledger.nextSteps(ledger.loadRun(file, subject))[0].action, "reconcile");
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "session-b" }), /dispatched/, "a dispatched write is never reclaimed");
  // Reconcile by marker finds session-a's page: the step becomes done and verified, and nothing is written again.
  const reconciled = await ledger.reconcileStep(file, subject, "detail", { connector: sessionA });
  assert.equal(reconciled.status, "done");
  assert.equal(reconciled.verified, true);
  assert.equal(ledger.nextSteps(ledger.loadRun(file, subject))[0].name, "catalog");
});

await ok("TH-PL-010 concurrent sessions: exactly one claim wins (Codex MAJOR)", () => {
  const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state-race") };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  assert.equal(run("begin", "--subject", subject, "--steps", "detail,catalog").status, 0);
  const script = `
    const { spawn } = require("node:child_process");
    let done = 0; const codes = [];
    for (let i = 0; i < 8; i++) {
      const p = spawn(process.execPath, [${JSON.stringify(cli)}, "claim", "--subject", ${JSON.stringify(subject)}, "--step", "detail", "--owner", "s" + i], { env: process.env });
      p.on("exit", (code) => { codes.push(code); if (++done === 8) console.log(JSON.stringify(codes)); });
    }`;
  const res = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env });
  const codes = JSON.parse(res.stdout.trim());
  assert.equal(codes.filter((code) => code === 0).length, 1, `claim exit codes: ${codes}`);
});

await ok("TH-PL-011 an unconfirmed write reopens only by a human-approved rewrite, never by reread or a plain record (Codex MAJOR)", async () => {
  const file = path.join(tmp, "h.json");
  ledger.loadRun(file, subject, { steps: ["detail"] });
  const hanging = { findByMarker: async () => [], write: () => new Promise(() => {}) };
  const a = await ledger.publishStep(file, subject, "detail", { owner: "x", connector: hanging, writeTimeoutMs: 50, marginMs: 50 });
  assert.equal(a.status, "dispatched_unconfirmed");
  assert.throws(() => ledger.recordStep(file, subject, "detail", { epoch: 1, status: "failed", error: "retry" }), /dispatched_unconfirmed|reconcil|rewrite/i);
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "x" }), /rewrite/);
  assert.throws(() => ledger.recordStep(file, subject, "detail", { epoch: 1, status: "failed", reconciled: "reread by title: no page exists" }), /rewrite|reconcil/i);
  const r = await ledger.reconcileStep(file, subject, "detail", { connector: { findByMarker: async () => [] } });
  assert.equal(r.status, "dispatched_unconfirmed", "a stale or empty reread never reopens a dispatched write");
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "x" }), /rewrite/);
  assert.throws(() => ledger.allowRewrite(file, subject, "detail", { evidence: "reread: no page", approvedBy: "" }), /approved/);
  ledger.allowRewrite(file, subject, "detail", { evidence: "reread: no page", approvedBy: "owner" });
  ledger.claimStep(file, subject, "detail", { owner: "x" });
});

await ok("TH-PL-012 an empty ref never erases a recorded id; done needs an id (Codex MAJOR)", () => {
  const file = path.join(tmp, "i.json");
  ledger.loadRun(file, subject, { steps: ["detail"] });
  ledger.claimStep(file, subject, "detail", { owner: "x" });
  assert.throws(() => ledger.recordStep(file, subject, "detail", { epoch: 1, owner: "x", status: "done", ref: "" }), /ref/i);
  ledger.recordStep(file, subject, "detail", { epoch: 1, owner: "x", status: "done", ref: "910001", verified: true });
  ledger.recordStep(file, subject, "detail", { epoch: 1, status: "done", ref: "" });
  assert.equal(ledger.loadRun(file, subject).steps.detail.ref, "910001");
});

await ok("TH-PL-013 a live claim cannot be reopened by another session, whatever its reread says (Codex MAJOR)", async () => {
  const file = path.join(tmp, "j.json");
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  const a = fakeRemote();
  const b = fakeRemote();
  const { key } = ledger.claimStep(file, subject, "detail", { owner: "A", now: t0 }); // A claims, then pauses before writing
  // B rereads the remote side, finds nothing yet, and tries to reopen and take the step.
  assert.throws(
    () => ledger.recordStep(file, subject, "detail", { epoch: 1, status: "failed", owner: "B", reconciled: "reread: no page", now: t0 + 60_000 }),
    /live claim|active/i,
  );
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "B", now: t0 + 60_000 }), /claimed by A/);
  ledger.dispatchStep(file, subject, "detail", { epoch: 1, owner: "A", now: t0 + 80_000 }); // A resumes, dispatches, writes
  await a.write(key);
  ledger.recordStep(file, subject, "detail", { epoch: 1, status: "done", ref: "910001", owner: "A", now: t0 + 90_000 });
  assert.equal(a.calls.detail + b.calls.detail, 1, "only one detail page may be created");
});

await ok("TH-PL-014 a heartbeat keeps the claim alive; only a proven-expired claim reopens, with reread evidence", () => {
  const file = path.join(tmp, "k.json");
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const lease = ledger.CLAIM_LEASE_MS;
  ledger.loadRun(file, subject, { steps: ["detail"] });
  ledger.claimStep(file, subject, "detail", { owner: "A", now: t0 });
  ledger.heartbeat(file, subject, "detail", { owner: "A", now: t0 + lease - 1000 }); // still writing
  assert.throws(() => ledger.recordStep(file, subject, "detail", { epoch: 1, status: "failed", owner: "B", reconciled: "reread: no page", now: t0 + lease + 1000 }), /live claim|active/i);
  const expired = t0 + 2 * lease + 1000;
  assert.throws(() => ledger.recordStep(file, subject, "detail", { epoch: 1, status: "failed", owner: "B", now: expired }), /reread|reconcil/i);
  ledger.recordStep(file, subject, "detail", { epoch: 1, status: "failed", owner: "B", reconciled: "reread by title: no page", now: expired });
  ledger.claimStep(file, subject, "detail", { owner: "B", now: expired + 1000 });
  // A wakes up late: its claim was lost, so it must not record over B.
  assert.throws(() => ledger.recordStep(file, subject, "detail", { epoch: 1, status: "done", ref: "910009", verified: true, owner: "A", now: expired + 2000 }), /claim/i);
  assert.throws(() => ledger.heartbeat(file, subject, "detail", { owner: "A", now: expired + 2000 }), /claim/i);
});

// --- RPL-197 write-timeout / marker design (TH-PL-015..018) ---

await ok("TH-PL-015 Codex scenario: a slow write that lands before the lease ends cannot create a second page (Codex MAJOR)", async () => {
  const file = path.join(tmp, "p15.json");
  const remote = fakeRemote();
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const timing = { leaseMs: 300, writeTimeoutMs: 100, marginMs: 100 };
  ledger.loadRun(file, subject, { steps: ["detail"] });
  // A's create request is slow: it lands after A's 100 ms write timeout, before the 300 ms lease ends.
  const slowA = {
    findByMarker: remote.findByMarker,
    write: (key) => {
      remote.calls.detail += 1;
      return new Promise((resolve) => setTimeout(() => resolve({ id: remote.place(key) }), 150));
    },
  };
  const a = await ledger.publishStep(file, subject, "detail", { owner: "A", connector: slowA, now: t0, ...timing });
  assert.equal(a.status, "dispatched_unconfirmed", "A gave up waiting, so it must not claim DONE");
  await new Promise((resolve) => setTimeout(resolve, 200)); // A's page lands
  assert.equal(remote.pages.length, 1);
  // B resumes 1 ms after the lease expired: reconcile by marker, then publish only what is missing.
  const expired = t0 + timing.leaseMs + 1;
  const reconciled = await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired });
  assert.equal(reconciled.status, "done");
  assert.deepEqual(ledger.nextSteps(ledger.loadRun(file, subject)), [], "no step left to write");
  assert.equal(remote.pages.length, 1, "exactly one remote page");
  assert.equal(remote.calls.detail, 1, "only A's single attempt wrote");
  const state = ledger.loadRun(file, subject);
  assert.equal(state.steps.detail.ref, remote.pages[0].id);
  assert.equal(state.steps.detail.verified, true);
  assert.equal(ledger.summarize(state).status, "DONE");
});

await ok("TH-PL-016 a late page after an approved rewrite is surfaced as DUPLICATE, never hidden as DONE", async () => {
  const file = path.join(tmp, "p16.json");
  const remote = fakeRemote();
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const timing = { leaseMs: 300, writeTimeoutMs: 100, marginMs: 100 };
  ledger.loadRun(file, subject, { steps: ["detail"] });
  let landLate;
  const slowA = {
    findByMarker: remote.findByMarker,
    write: (key) => new Promise((resolve) => { landLate = () => resolve({ id: remote.place(key) }); }),
  };
  const a = await ledger.publishStep(file, subject, "detail", { owner: "A", connector: slowA, now: t0, ...timing });
  assert.equal(a.status, "dispatched_unconfirmed");
  const expired = t0 + timing.leaseMs + 1;
  const reconciled = await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired });
  assert.equal(reconciled.status, "dispatched_unconfirmed", "a dispatched write is never reopened as failed");
  await assert.rejects(ledger.publishStep(file, subject, "detail", { owner: "B", connector: remote, now: expired, ...timing }));
  assert.equal(remote.pages.length, 0, "B did not write without approval");
  ledger.allowRewrite(file, subject, "detail", { evidence: "reread by title: no page", approvedBy: "owner", now: expired });
  // A's late request lands during B's write, before B reads back.
  const connectorB = {
    findByMarker: remote.findByMarker,
    write: async (key) => {
      const written = await remote.write(key);
      landLate();
      return written;
    },
  };
  const b = await ledger.publishStep(file, subject, "detail", { owner: "B", connector: connectorB, now: expired, ...timing });
  assert.equal(b.status, "duplicate");
  const ids = remote.pages.map((page) => page.id);
  assert.equal(ids.length, 2, "the duplicate really exists remotely");
  const summary = ledger.summarize(ledger.loadRun(file, subject));
  assert.equal(summary.status, "DUPLICATE");
  assert.deepEqual(summary.duplicate, ["detail"]);
  for (const id of ids) assert.match(summary.text, new RegExp(id));
  assert.match(summary.text, /duplicate/);
});

await ok("TH-PL-017 timing invariant: writeTimeoutMs + margin must stay below the lease", async () => {
  const file = path.join(tmp, "p17.json");
  ledger.loadRun(file, subject, { steps: ["detail"] });
  const connector = fakeRemote();
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "A", leaseMs: 200, writeTimeoutMs: 100, marginMs: 100 }), /invariant/);
  await assert.rejects(
    ledger.publishStep(file, subject, "detail", { owner: "A", connector, leaseMs: 200, writeTimeoutMs: 100, marginMs: 100 }),
    /invariant/,
  );
  assert.equal(connector.calls.detail, 0, "a rejected timing never reaches the remote");
  assert.equal(ledger.loadRun(file, subject).steps.detail.status, "pending", "a rejected timing never claims the step");
  assert.ok(ledger.WRITE_TIMEOUT_MS + ledger.LEASE_SAFETY_MARGIN_MS < ledger.CLAIM_LEASE_MS, "defaults satisfy the invariant");
  ledger.claimStep(file, subject, "detail", { owner: "A", leaseMs: 300, writeTimeoutMs: 100, marginMs: 100 }); // just inside
});

await ok("TH-PL-018 a done step without readback verification is UNVERIFIED, not DONE; CLI report exits 6", () => {
  const file = path.join(tmp, "p18.json");
  ledger.loadRun(file, subject, { steps: ["detail"] });
  ledger.claimStep(file, subject, "detail", { owner: "x" });
  ledger.dispatchStep(file, subject, "detail", { epoch: 1, owner: "x" });
  ledger.recordStep(file, subject, "detail", { epoch: 1, owner: "x", status: "done", ref: "910001" });
  let summary = ledger.summarize(ledger.loadRun(file, subject));
  assert.equal(summary.status, "UNVERIFIED");
  assert.deepEqual(summary.unverified, ["detail"]);
  // Readback by marker is the audit of the done step: exactly its page verifies it.
  ledger.reconcileWithLookup(file, subject, "detail", { epoch: 1, ids: ["910001"] });
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "DONE");

  const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state-18") };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  assert.equal(run("begin", "--subject", subject, "--steps", "detail").status, 0);
  assert.equal(run("claim", "--subject", subject, "--step", "detail", "--owner", "cli").status, 0);
  assert.equal(run("dispatch", "--subject", subject, "--step", "detail", "--epoch", "1", "--owner", "cli").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "detail", "--epoch", "1", "--status", "done", "--ref", "910001", "--owner", "cli").status, 0);
  const res = run("report", "--subject", subject);
  assert.equal(res.status, 6);
  assert.match(res.stdout, /UNVERIFIED/);
  assert.equal(run("reconcile", "--subject", subject, "--step", "detail", "--epoch", "1", "--found", "910001").status, 0);
  assert.equal(run("report", "--subject", subject).status, 0);
});

// --- RPL-197 round 8: one automatic write per key, epoch fencing, marker decides (R1–R5) ---

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}
const T0 = Date.parse("2026-12-02T00:00:00Z");
const TIMING = { leaseMs: 300, writeTimeoutMs: 100, marginMs: 100 };

await ok("R1 late lookup: an undispatched claim whose lookup lands after a newer publish cannot write (D2)", async () => {
  const file = path.join(tmp, "r1.json");
  const remote = fakeRemote();
  ledger.loadRun(file, subject, { steps: ["detail"] });
  const gate = deferred();
  const connA = { findByMarker: async () => { const seen = []; await gate.promise; return seen; }, write: remote.write };
  const aPending = ledger.publishStep(file, subject, "detail", { owner: "A", connector: connA, now: T0, ...TIMING });
  await tick();
  const expired = T0 + TIMING.leaseMs + 1; // A's claim lease ends while its lookup is in flight
  await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired });
  const b = await ledger.publishStep(file, subject, "detail", { owner: "B", connector: remote, now: expired, ...TIMING });
  assert.equal(b.status, "done");
  gate.resolve(); // A's stale "0 found" arrives now
  const a = await aPending.catch((error) => ({ status: `threw: ${error.message}` }));
  assert.equal(remote.pages.length, 1, "exactly one remote page");
  assert.equal(remote.calls.detail, 1, "A must never write");
  assert.equal(a.status, "STALE");
  const state = ledger.loadRun(file, subject);
  assert.equal(state.steps.detail.status, "done");
  assert.equal(state.steps.detail.verified, true);
  assert.equal(ledger.summarize(state).status, "DONE");
});

await ok("R2 stale lookup cannot overwrite a newer claim's state (D2)", async () => {
  const file = path.join(tmp, "r2.json");
  const remote = fakeRemote();
  ledger.loadRun(file, subject, { steps: ["detail"] });
  ledger.claimStep(file, subject, "detail", { owner: "A", now: T0, ...TIMING });
  const gate = deferred();
  const connA = { findByMarker: async () => { const seen = []; await gate.promise; return seen; }, write: remote.write };
  const expired = T0 + TIMING.leaseMs + 1;
  const aPending = ledger.reconcileStep(file, subject, "detail", { connector: connA, now: expired });
  await tick();
  await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired });
  const b = await ledger.publishStep(file, subject, "detail", { owner: "B", connector: remote, now: expired, ...TIMING });
  assert.equal(b.status, "done");
  gate.resolve();
  const a = await aPending.catch((error) => ({ status: `threw: ${error.message}` }));
  assert.equal(remote.pages.length, 1, "exactly one remote page");
  assert.equal(a.status, "STALE");
  const state = ledger.loadRun(file, subject);
  assert.equal(state.steps.detail.status, "done", "B's state must not be reset by A's old lookup");
  assert.equal(state.steps.detail.ref, remote.pages[0].id);
  assert.equal(state.steps.detail.verified, true);
});

await ok("R3 a slow first write is never re-issued by a resume; DONE waits for the page (D1, D3)", async () => {
  const file = path.join(tmp, "r3.json");
  const remote = fakeRemote();
  ledger.loadRun(file, subject, { steps: ["detail"] });
  let landA;
  const slowA = {
    findByMarker: remote.findByMarker,
    write: (key) => { remote.calls.detail += 1; return new Promise((resolve) => { landA = () => resolve({ id: remote.place(key) }); }); },
  };
  const a = await ledger.publishStep(file, subject, "detail", { owner: "A", connector: slowA, now: T0, ...TIMING });
  assert.notEqual(a.status, "done", "A gave up waiting, so it must not claim DONE");
  const expired = T0 + TIMING.leaseMs + 1;
  const b1 = await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired });
  assert.equal(b1.status, "dispatched_unconfirmed", "a dispatched write is never reopened as failed");
  await assert.rejects(ledger.publishStep(file, subject, "detail", { owner: "B", connector: remote, now: expired, ...TIMING }));
  assert.equal(remote.calls.detail, 1, "B must not write");
  assert.notEqual(ledger.summarize(ledger.loadRun(file, subject)).status, "DONE", "no DONE before the page exists");
  landA();
  await tick();
  assert.equal(remote.pages.length, 1);
  const b2 = await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired + 1 });
  assert.equal(b2.status, "done");
  assert.equal(remote.pages.length, 1, "exactly one remote page");
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "DONE");
});

await ok("R4 instant connector: a write that lands while a resume's lookup is in flight never yields a second page or DONE early (D1, D3)", async () => {
  const file = path.join(tmp, "r4.json");
  const remote = fakeRemote();
  ledger.loadRun(file, subject, { steps: ["detail"] });
  const instantA = {
    findByMarker: remote.findByMarker,
    write: (key) => { remote.calls.detail += 1; return new Promise((resolve) => setTimeout(() => resolve({ id: remote.place(key) }), TIMING.writeTimeoutMs + 1)); },
  };
  const a = await ledger.publishStep(file, subject, "detail", { owner: "A", connector: instantA, now: T0, ...TIMING });
  assert.notEqual(a.status, "done");
  const gate = deferred();
  const connB = { findByMarker: async () => { const seen = []; await gate.promise; return seen; }, write: remote.write };
  const expired = T0 + TIMING.leaseMs + 1;
  const bPending = ledger.reconcileStep(file, subject, "detail", { connector: connB, now: expired });
  await sleep(TIMING.writeTimeoutMs + 50); // A's page lands while B's lookup (taken before it) is still pending
  assert.equal(remote.pages.length, 1);
  gate.resolve();
  const b1 = await bPending;
  assert.equal(b1.status, "dispatched_unconfirmed", "stale 0 keeps the step unconfirmed, not failed");
  await assert.rejects(ledger.publishStep(file, subject, "detail", { owner: "B", connector: remote, now: expired, ...TIMING }));
  assert.equal(remote.pages.length, 1, "exactly one remote page");
  const b2 = await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired + 1 });
  assert.equal(b2.status, "done");
  assert.equal(remote.pages.length, 1);
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "DONE");
});

await ok("R5 human rewrite: refused without evidence and approver; with both, exactly one new write; a late second page becomes DUPLICATE (D1 override)", async () => {
  const file = path.join(tmp, "r5.json");
  const remote = fakeRemote();
  ledger.loadRun(file, subject, { steps: ["detail"] });
  let landA;
  const hangA = {
    findByMarker: remote.findByMarker,
    write: (key) => new Promise((resolve) => { landA = () => resolve({ id: remote.place(key) }); }),
  };
  await ledger.publishStep(file, subject, "detail", { owner: "A", connector: hangA, now: T0, ...TIMING });
  const expired = T0 + TIMING.leaseMs + 1;
  const before = ledger.loadRun(file, subject).steps.detail.epoch;
  assert.throws(() => ledger.allowRewrite(file, subject, "detail", { evidence: "", approvedBy: "owner", now: expired }), /evidence/i);
  assert.throws(() => ledger.allowRewrite(file, subject, "detail", { evidence: "reread: no page", approvedBy: "", now: expired }), /approved/i);
  assert.equal(ledger.loadRun(file, subject).steps.detail.status, "dispatched_unconfirmed", "refusals change nothing");
  await ledger.allowRewrite(file, subject, "detail", { evidence: "reread by title: no page", approvedBy: "owner", now: expired });
  const afterEpoch = ledger.loadRun(file, subject).steps.detail.epoch;
  assert.ok(afterEpoch > before, "rewrite bumps the epoch");
  let bWrites = 0;
  // B's rewrite lands late (after its own timeout), so it is unconfirmed like A's first write.
  const slowB = {
    findByMarker: remote.findByMarker,
    write: (key) => { bWrites += 1; return new Promise((resolve) => setTimeout(() => resolve({ id: remote.place(key) }), TIMING.writeTimeoutMs + 50)); },
  };
  const b = await ledger.publishStep(file, subject, "detail", { owner: "B", connector: slowB, now: expired, ...TIMING });
  assert.equal(bWrites, 1, "exactly one new write after the approved rewrite");
  assert.equal(b.status, "dispatched_unconfirmed");
  landA();
  await sleep(TIMING.writeTimeoutMs + 100);
  assert.equal(remote.pages.length, 2, "both pages now exist remotely");
  const c = await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired + 1000 });
  assert.equal(c.status, "duplicate");
  const summary = ledger.summarize(ledger.loadRun(file, subject));
  assert.equal(summary.status, "DUPLICATE");
  for (const page of remote.pages) assert.match(summary.text, new RegExp(page.id));
});

await ok("TH-PL-019 CLI: a stale reconcile is refused, a two-page lookup reports DUPLICATE (exit 7), rewrite needs a person", () => {
  const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state-19") };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  assert.equal(run("begin", "--subject", subject, "--steps", "detail").status, 0);
  const claim = run("claim", "--subject", subject, "--step", "detail", "--owner", "cli");
  assert.equal(claim.status, 0);
  assert.match(claim.stdout, /epoch: 1/);
  assert.notEqual(run("reconcile", "--subject", subject, "--step", "detail", "--epoch", "7", "--found", "none").status, 0, "a stale epoch is discarded");
  assert.notEqual(run("rewrite", "--subject", subject, "--step", "detail", "--evidence", "x", "--approved-by", "owner").status, 0, "rewrite needs a dispatched_unconfirmed step");
  assert.equal(run("reconcile", "--subject", subject, "--step", "detail", "--epoch", "1", "--found", "910001,910002").status, 0);
  const report = run("report", "--subject", subject);
  assert.equal(report.status, 7);
  assert.match(report.stdout, /DUPLICATE/);
  assert.match(report.stdout, /910001, 910002/);
});

// --- RPL-197 round 9: the CLI goes through the same transitions as the library (C1–C5) ---
// Every call spawns the real CLI; OH_MY_AI_LEDGER_NOW_MS moves its clock past the 15-minute lease.
const T9 = Date.parse("2026-12-02T00:00:00Z");
const MIN = 60 * 1000;
const cliAt = (state) => (ms, ...args) => spawnSync(process.execPath, [cli, ...args], {
  encoding: "utf8",
  env: { ...process.env, XDG_STATE_HOME: state, OH_MY_AI_LEDGER_NOW_MS: String(ms) },
});

await ok("C1 Codex scenario: a stalled claim that wakes after another run published cannot dispatch; a late page is DUPLICATE, never DONE", () => {
  const S = cliAt(path.join(tmp, "state-c1"));
  assert.equal(S(T9, "begin", "--subject", subject, "--steps", "detail").status, 0);
  const a = S(T9, "claim", "--subject", subject, "--step", "detail", "--owner", "A");
  assert.equal(a.status, 0);
  assert.match(a.stdout, /epoch: 1/);
  const late = T9 + 16 * MIN; // A's lease has run out; A is stalled
  assert.equal(S(late, "reconcile", "--subject", subject, "--step", "detail", "--epoch", "1", "--found", "none").status, 0, "expired claim, nothing found: reopenable");
  const b = S(late, "claim", "--subject", subject, "--step", "detail", "--owner", "B");
  assert.equal(b.status, 0);
  assert.match(b.stdout, /epoch: 2/);
  assert.equal(S(late, "dispatch", "--subject", subject, "--step", "detail", "--epoch", "2", "--owner", "B").status, 0, "B may write (P2)");
  assert.equal(S(late, "record", "--subject", subject, "--step", "detail", "--epoch", "2", "--status", "done", "--ref", "P2", "--verified", "--owner", "B").status, 0);
  const aLate = S(late + 1000, "dispatch", "--subject", subject, "--step", "detail", "--epoch", "1", "--owner", "A");
  assert.notEqual(aLate.status, 0, "A's stale epoch must not dispatch, so A must not write");
  assert.match(aLate.stderr, /STALE/);
  // A misbehaves and writes P1 anyway; the audit by marker sees both pages.
  assert.equal(S(late + 2000, "reconcile", "--subject", subject, "--step", "detail", "--epoch", "2", "--found", "P1,P2").status, 0);
  const report = S(late + 3000, "report", "--subject", subject);
  assert.equal(report.status, 7, report.stdout);
  assert.match(report.stdout, /DUPLICATE/);
  assert.match(report.stdout, /P1, P2/);
  assert.doesNotMatch(report.stdout, /Tech Hive 게시 결과: DONE/);
});

await ok("C2 record needs --epoch (exit 2); a stale epoch is refused (exit 1) and changes nothing", () => {
  const S = cliAt(path.join(tmp, "state-c2"));
  S(T9, "begin", "--subject", subject, "--steps", "detail");
  S(T9, "claim", "--subject", subject, "--step", "detail", "--owner", "A");
  const noEpoch = S(T9, "record", "--subject", subject, "--step", "detail", "--status", "failed", "--owner", "A");
  assert.equal(noEpoch.status, 2, "record without --epoch is a usage error");
  const stale = S(T9, "record", "--subject", subject, "--step", "detail", "--epoch", "5", "--status", "failed", "--owner", "A");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /STALE/);
  const report = S(T9, "report", "--subject", subject);
  assert.match(report.stdout, /detail: claimed epoch 1 owner A/, "the claim is untouched");
});

await ok("C3 after dispatch neither another owner nor time reopens the step; only a human-approved rewrite does", () => {
  const S = cliAt(path.join(tmp, "state-c3"));
  S(T9, "begin", "--subject", subject, "--steps", "detail");
  assert.equal(S(T9, "claim", "--subject", subject, "--step", "detail", "--owner", "A").status, 0);
  assert.equal(S(T9, "dispatch", "--subject", subject, "--step", "detail", "--epoch", "1", "--owner", "A").status, 0);
  const hour = T9 + 60 * MIN;
  assert.notEqual(S(hour, "claim", "--subject", subject, "--step", "detail", "--owner", "B").status, 0, "dispatched is never claimable by time");
  assert.equal(S(hour, "reconcile", "--subject", subject, "--step", "detail", "--epoch", "1", "--found", "none").status, 0);
  assert.notEqual(S(hour, "claim", "--subject", subject, "--step", "detail", "--owner", "B").status, 0, "dispatched_unconfirmed is not claimable either");
  assert.equal(S(hour, "rewrite", "--subject", subject, "--step", "detail", "--evidence", "reread: no page", "--approved-by", "owner").status, 0);
  const reopened = S(hour, "claim", "--subject", subject, "--step", "detail", "--owner", "B");
  assert.equal(reopened.status, 0);
  assert.match(reopened.stdout, /epoch: 3/, "the rewrite bumps the epoch once and the new claim once more");
});

await ok("C4 (F2) a rewritten step is UNVERIFIED until a settled audit; a late original page then makes DUPLICATE", () => {
  const settle = T9 + 10 * MIN; // dispatched_at (T9) + write timeout (5 min) + margin (5 min)
  const prepare = (state) => {
    const S = cliAt(state);
    S(T9, "begin", "--subject", subject, "--steps", "detail");
    S(T9, "claim", "--subject", subject, "--step", "detail", "--owner", "A");
    S(T9, "dispatch", "--subject", subject, "--step", "detail", "--epoch", "1", "--owner", "A");
    assert.equal(S(T9, "record", "--subject", subject, "--step", "detail", "--epoch", "1", "--status", "unconfirmed", "--owner", "A").status, 0);
    assert.equal(S(T9 + 1000, "rewrite", "--subject", subject, "--step", "detail", "--evidence", "reread: no page", "--approved-by", "owner").status, 0);
    const claimB = S(T9 + MIN, "claim", "--subject", subject, "--step", "detail", "--owner", "B");
    assert.equal(claimB.status, 0);
    const epoch = Number(/epoch: (\d+)/.exec(claimB.stdout)[1]); // rewrite bumped once, this claim once more
    assert.equal(S(T9 + MIN, "dispatch", "--subject", subject, "--step", "detail", "--epoch", String(epoch), "--owner", "B").status, 0);
    assert.equal(S(T9 + MIN + 1000, "record", "--subject", subject, "--step", "detail", "--epoch", String(epoch), "--status", "done", "--ref", "P2", "--verified", "--owner", "B").status, 0);
    return { S, epoch: String(epoch) };
  };
  const { S: S1, epoch: e1 } = prepare(path.join(tmp, "state-c4a"));
  const early = S1(T9 + 2 * MIN, "report", "--subject", subject);
  assert.equal(early.status, 6, "rewritten and not yet settled: UNVERIFIED, not DONE");
  assert.match(early.stdout, /재작성 승인 기록: detail/);
  assert.equal(S1(settle + MIN, "reconcile", "--subject", subject, "--step", "detail", "--epoch", e1, "--found", "P1,P2").status, 0);
  assert.equal(S1(settle + MIN, "report", "--subject", subject).status, 7, "the late original page is a DUPLICATE");

  const { S: S2, epoch: e2 } = prepare(path.join(tmp, "state-c4b"));
  assert.equal(S2(T9 + 2 * MIN, "reconcile", "--subject", subject, "--step", "detail", "--epoch", e2, "--found", "P2").status, 0);
  assert.equal(S2(T9 + 2 * MIN, "report", "--subject", subject).status, 6, "an audit before settle_after does not settle");
  assert.equal(S2(settle + MIN, "reconcile", "--subject", subject, "--step", "detail", "--epoch", e2, "--found", "P2").status, 0);
  assert.equal(S2(settle + MIN, "report", "--subject", subject).status, 0, "settled audit with exactly one page is DONE");
});

await ok("C5 a dispatched write can never be recorded as failed (exit 1, nothing changes)", () => {
  const S = cliAt(path.join(tmp, "state-c5"));
  S(T9, "begin", "--subject", subject, "--steps", "detail");
  S(T9, "claim", "--subject", subject, "--step", "detail", "--owner", "A");
  S(T9, "dispatch", "--subject", subject, "--step", "detail", "--epoch", "1", "--owner", "A");
  const res = S(T9, "record", "--subject", subject, "--step", "detail", "--epoch", "1", "--status", "failed", "--error", "timeout", "--owner", "A");
  assert.equal(res.status, 1);
  const report = S(T9, "report", "--subject", subject);
  assert.equal(report.status, 6, "still dispatched, so UNVERIFIED");
  assert.doesNotMatch(report.stdout, /실패 단계/);
});

console.log(`tech-hive publish ledger: ${passed} PASS (fake connector; real Confluence/Jira writes NOT_RUN)`);
if (failed.length) {
  console.log(`tech-hive publish ledger: ${failed.length} FAIL: ${failed.join(" | ")}`);
  process.exit(1);
}
