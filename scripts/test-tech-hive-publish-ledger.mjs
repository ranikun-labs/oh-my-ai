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
async function ok(id, fn) {
  await fn();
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
    if (step.action === "reconcile") break; // UNKNOWN or interrupted: reconcile by marker before any retry
    const result = await ledger.publishStep(file, subject, step.name, { owner: "test", connector });
    if (result.status !== "done") break;
  }
  return ledger.summarize(ledger.loadRun(file, subject));
}

const subject = "https://example.org/vectorlab";

await ok("TH-PL-001 catalog failure reports PARTIAL with the failed step name", async () => {
  const file = path.join(tmp, "a.json");
  const summary = await publish(file, subject, fakeRemote({ catalog: "fail" }));
  assert.equal(summary.status, "PARTIAL");
  assert.deepEqual(summary.failed, ["catalog"]);
  assert.deepEqual(summary.done, ["detail"]);
  assert.match(summary.text, /PARTIAL/);
  assert.match(summary.text, /catalog/);
  assert.match(summary.text, /910001/); // keep the created detail id for resume
});

await ok("TH-PL-002 rerun resumes only the failed step and never re-creates the detail page", async () => {
  const file = path.join(tmp, "a.json");
  const connector = fakeRemote();
  const summary = await publish(file, subject, connector);
  assert.equal(connector.calls.detail, 0);
  assert.equal(connector.calls.catalog, 1);
  assert.equal(summary.status, "DONE");
  assert.deepEqual(summary.failed, []);
});

await ok("TH-PL-003 ambiguous write is UNKNOWN and requires reconcile, not a blind retry", async () => {
  const file = path.join(tmp, "b.json");
  let summary = await publish(file, subject, fakeRemote({ catalog: "ambiguous" }));
  assert.equal(summary.status, "PARTIAL");
  assert.deepEqual(summary.unknown, ["catalog"]);
  const connector = fakeRemote();
  summary = await publish(file, subject, connector);
  assert.equal(connector.calls.catalog, 0, "must not retry an UNKNOWN step before reconcile");
  assert.equal(ledger.nextSteps(ledger.loadRun(file, subject))[0].action, "reconcile");
  ledger.recordStep(file, subject, "catalog", { status: "done", ref: "row-42", note: "reread confirmed", verified: true });
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "PARTIAL"); // jira_link still pending
});

await ok("TH-PL-004 a second, different detail id for the same subject is refused", () => {
  const file = path.join(tmp, "c.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001" });
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "910002" }), /duplicate/i);
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001" }); // idempotent same id
});

await ok("TH-PL-005 optional steps can be skipped; skipped is not a failure", () => {
  const file = path.join(tmp, "d.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog", "jira_link"] });
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "1", verified: true });
  ledger.recordStep(file, subject, "catalog", { status: "done", ref: "2", verified: true });
  ledger.recordStep(file, subject, "jira_link", { status: "skipped", note: "no existing Primary issue" });
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "DONE");
});

await ok("TH-PL-006 CLI records, plans and reports with exit codes", () => {
  const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state") };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  assert.equal(run("begin", "--subject", subject, "--steps", "detail,catalog").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "detail", "--status", "done", "--ref", "910001", "--verified").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "catalog", "--status", "failed", "--error", "timeout").status, 0);
  let res = run("plan", "--subject", subject);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /catalog/);
  assert.doesNotMatch(res.stdout, /run: detail/);
  res = run("report", "--subject", subject);
  assert.equal(res.status, 3); // PARTIAL
  assert.match(res.stdout, /PARTIAL/);
  assert.match(res.stdout, /실패 단계: catalog/);
  res = run("record", "--subject", subject, "--step", "detail", "--status", "done", "--ref", "999");
  assert.notEqual(res.status, 0);
  res = run("claim", "--subject", subject, "--step", "catalog", "--owner", "cli");
  assert.equal(res.status, 0);
  assert.match(res.stdout, /idempotency key: th-ledger:/);
  assert.match(res.stdout, /write deadline: /);
  assert.equal(run("heartbeat", "--subject", subject, "--step", "catalog", "--owner", "cli").status, 0);
  assert.notEqual(run("heartbeat", "--subject", subject, "--step", "catalog", "--owner", "other").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "catalog", "--status", "done", "--ref", "row-1", "--verified", "--owner", "cli").status, 0);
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
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "1", verified: true });
  assert.throws(() => ledger.loadRun(file, subject, { steps: ["detail", "catalog"], fresh: true }), /resume/);
  ledger.recordStep(file, subject, "catalog", { status: "done", ref: "2", verified: true });
  const next = ledger.loadRun(file, subject, { steps: ["detail"], fresh: true });
  assert.equal(next.steps.detail.status, "pending");
});

await ok("TH-PL-009 crash after a successful remote write never re-creates the detail (Codex MAJOR)", async () => {
  const file = path.join(tmp, "g.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  const sessionA = fakeRemote();
  const { key } = ledger.claimStep(file, subject, "detail", { owner: "session-a" }); // durable intent before the write
  await sessionA.write(key); // remote success ...
  // ... process dies here, before recordStep.
  const rerun = fakeRemote();
  await publish(file, subject, rerun);
  assert.equal(rerun.calls.detail, 0, "an interrupted claimed write must be reconciled, not repeated");
  assert.equal(ledger.nextSteps(ledger.loadRun(file, subject))[0].action, "reconcile");
  // While session-a's claim is live, nobody else may record it, even with evidence.
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", owner: "session-b", reconciled: "reread found 910001" }), /live claim/);
  const afterLease = Date.now() + 2 * ledger.CLAIM_LEASE_MS;
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", owner: "session-b", now: afterLease }), /reread|reconcil/);
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", owner: "session-b", reconciled: "reread by title found 910001", now: afterLease });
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

await ok("TH-PL-011 unknown or interrupted steps reopen only with reread evidence (Codex MAJOR)", () => {
  const file = path.join(tmp, "h.json");
  ledger.loadRun(file, subject, { steps: ["detail"] });
  ledger.recordStep(file, subject, "detail", { status: "unknown", error: "timeout" });
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "failed", error: "retry" }), /reread|reconcil/i);
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "x" }), /reconcil/i);
  ledger.recordStep(file, subject, "detail", { status: "failed", reconciled: "reread by title: no page exists" });
  ledger.claimStep(file, subject, "detail", { owner: "x" });
});

await ok("TH-PL-012 an empty ref never erases a recorded id; done needs an id (Codex MAJOR)", () => {
  const file = path.join(tmp, "i.json");
  ledger.loadRun(file, subject, { steps: ["detail"] });
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "" }), /ref/i);
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001" });
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "" });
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
    () => ledger.recordStep(file, subject, "detail", { status: "failed", owner: "B", reconciled: "reread: no page", now: t0 + 60_000 }),
    /live claim|active/i,
  );
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "B", now: t0 + 60_000 }), /claimed by A/);
  await a.write(key); // A resumes and writes
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", owner: "A", now: t0 + 90_000 });
  assert.equal(a.calls.detail + b.calls.detail, 1, "only one detail page may be created");
});

await ok("TH-PL-014 a heartbeat keeps the claim alive; only a proven-expired claim reopens, with reread evidence", () => {
  const file = path.join(tmp, "k.json");
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  const lease = ledger.CLAIM_LEASE_MS;
  ledger.loadRun(file, subject, { steps: ["detail"] });
  ledger.claimStep(file, subject, "detail", { owner: "A", now: t0 });
  ledger.heartbeat(file, subject, "detail", { owner: "A", now: t0 + lease - 1000 }); // still writing
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "failed", owner: "B", reconciled: "reread: no page", now: t0 + lease + 1000 }), /live claim|active/i);
  const expired = t0 + 2 * lease + 1000;
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "failed", owner: "B", now: expired }), /reread|reconcil/i);
  ledger.recordStep(file, subject, "detail", { status: "failed", owner: "B", reconciled: "reread by title: no page", now: expired });
  ledger.claimStep(file, subject, "detail", { owner: "B", now: expired + 1000 });
  // A wakes up late: its claim was lost, so it must not record over B.
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "910009", owner: "A", now: expired + 2000 }), /claim/i);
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
  assert.equal(a.status, "unknown", "A gave up waiting, so it must not claim DONE");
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

await ok("TH-PL-016 a late page that lands after B wrote is surfaced as a duplicate, never hidden as DONE", async () => {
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
  assert.equal(a.status, "unknown");
  // B reconciles after the lease (A's request has not landed yet), then writes.
  // A's late request lands right after B's write, before B reads back: beyond the margin.
  const connectorB = {
    findByMarker: remote.findByMarker,
    write: async (key) => {
      const written = await remote.write(key);
      landLate();
      return written;
    },
  };
  const expired = t0 + timing.leaseMs + 1;
  const reconciled = await ledger.reconcileStep(file, subject, "detail", { connector: remote, now: expired });
  assert.equal(reconciled.status, "failed");
  const b = await ledger.publishStep(file, subject, "detail", { owner: "B", connector: connectorB, now: expired, ...timing });
  assert.equal(b.status, "unknown");
  const ids = remote.pages.map((page) => page.id);
  assert.equal(ids.length, 2, "the duplicate really exists remotely");
  const summary = ledger.summarize(ledger.loadRun(file, subject));
  assert.notEqual(summary.status, "DONE");
  assert.deepEqual(summary.unknown, ["detail"]);
  for (const id of ids) assert.match(summary.text, new RegExp(id));
  assert.match(summary.text, /duplicate|2 page/);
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
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001" });
  let summary = ledger.summarize(ledger.loadRun(file, subject));
  assert.equal(summary.status, "UNVERIFIED");
  assert.deepEqual(summary.unverified, ["detail"]);
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", verified: true });
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "DONE");

  const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state-18") };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  assert.equal(run("begin", "--subject", subject, "--steps", "detail").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "detail", "--status", "done", "--ref", "910001").status, 0);
  const res = run("report", "--subject", subject);
  assert.equal(res.status, 6);
  assert.match(res.stdout, /UNVERIFIED/);
  assert.equal(run("record", "--subject", subject, "--step", "detail", "--status", "done", "--ref", "910001", "--verified").status, 0);
  assert.equal(run("report", "--subject", subject).status, 0);
});

console.log(`tech-hive publish ledger: ${passed} PASS (fake connector; real Confluence/Jira writes NOT_RUN)`);
