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
function ok(id, fn) {
  fn();
  passed += 1;
  console.log(`passed: ${id}`);
}

// Fake connector: counts writes; catalog can be forced to fail or to answer ambiguously.
function fakeConnector({ catalog = "ok" } = {}) {
  const calls = { detail: 0, catalog: 0, jira_link: 0 };
  return {
    calls,
    createDetail() { calls.detail += 1; return { id: "910001", version: 1 }; },
    linkCatalog() {
      calls.catalog += 1;
      if (catalog === "fail") throw new Error("HTTP 409 catalog row conflict");
      if (catalog === "ambiguous") return { ambiguous: true };
      return { id: "row-42" };
    },
    linkJira() { calls.jira_link += 1; return { id: "RPL-1" }; },
  };
}

// Minimal publish procedure as the skill describes it: ask the ledger what to run.
function publish(file, subject, connector) {
  const state = ledger.loadRun(file, subject, { steps: ["detail", "catalog", "jira_link"] });
  for (const step of ledger.nextSteps(state)) {
    if (step.action === "reconcile") break; // ambiguous result: reread before any retry
    ledger.claimStep(file, subject, step.name, { owner: "test" });
    try {
      const result = step.name === "detail" ? connector.createDetail()
        : step.name === "catalog" ? connector.linkCatalog(state.steps.detail.ref)
          : connector.linkJira();
      if (result.ambiguous) {
        ledger.recordStep(file, subject, step.name, { status: "unknown", error: "ambiguous write response", owner: "test" });
        break;
      }
      ledger.recordStep(file, subject, step.name, { status: "done", ref: result.id, version: result.version, owner: "test" });
    } catch (error) {
      ledger.recordStep(file, subject, step.name, { status: "failed", error: error.message, owner: "test" });
      break;
    }
  }
  return ledger.summarize(ledger.loadRun(file, subject));
}

const subject = "https://example.org/vectorlab";

ok("TH-PL-001 catalog failure reports PARTIAL with the failed step name", () => {
  const file = path.join(tmp, "a.json");
  const summary = publish(file, subject, fakeConnector({ catalog: "fail" }));
  assert.equal(summary.status, "PARTIAL");
  assert.deepEqual(summary.failed, ["catalog"]);
  assert.deepEqual(summary.done, ["detail"]);
  assert.match(summary.text, /PARTIAL/);
  assert.match(summary.text, /catalog/);
  assert.match(summary.text, /910001/); // keep the created detail id for resume
});

ok("TH-PL-002 rerun resumes only the failed step and never re-creates the detail page", () => {
  const file = path.join(tmp, "a.json");
  const connector = fakeConnector();
  const summary = publish(file, subject, connector);
  assert.equal(connector.calls.detail, 0);
  assert.equal(connector.calls.catalog, 1);
  assert.equal(summary.status, "DONE");
  assert.deepEqual(summary.failed, []);
});

ok("TH-PL-003 ambiguous write is UNKNOWN and requires reconcile, not a blind retry", () => {
  const file = path.join(tmp, "b.json");
  let summary = publish(file, subject, fakeConnector({ catalog: "ambiguous" }));
  assert.equal(summary.status, "PARTIAL");
  assert.deepEqual(summary.unknown, ["catalog"]);
  const connector = fakeConnector();
  summary = publish(file, subject, connector);
  assert.equal(connector.calls.catalog, 0, "must not retry an UNKNOWN step before reconcile");
  assert.equal(ledger.nextSteps(ledger.loadRun(file, subject))[0].action, "reconcile");
  ledger.recordStep(file, subject, "catalog", { status: "done", ref: "row-42", note: "reread confirmed" });
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "PARTIAL"); // jira_link still pending
});

ok("TH-PL-004 a second, different detail id for the same subject is refused", () => {
  const file = path.join(tmp, "c.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001" });
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "910002" }), /duplicate/i);
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001" }); // idempotent same id
});

ok("TH-PL-005 optional steps can be skipped; skipped is not a failure", () => {
  const file = path.join(tmp, "d.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog", "jira_link"] });
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "1" });
  ledger.recordStep(file, subject, "catalog", { status: "done", ref: "2" });
  ledger.recordStep(file, subject, "jira_link", { status: "skipped", note: "no existing Primary issue" });
  assert.equal(ledger.summarize(ledger.loadRun(file, subject)).status, "DONE");
});

ok("TH-PL-006 CLI records, plans and reports with exit codes", () => {
  const env = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state") };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  assert.equal(run("begin", "--subject", subject, "--steps", "detail,catalog").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "detail", "--status", "done", "--ref", "910001").status, 0);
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
  assert.equal(run("claim", "--subject", subject, "--step", "catalog", "--owner", "cli").status, 0);
  assert.equal(run("heartbeat", "--subject", subject, "--step", "catalog", "--owner", "cli").status, 0);
  assert.notEqual(run("heartbeat", "--subject", subject, "--step", "catalog", "--owner", "other").status, 0);
  assert.equal(run("record", "--subject", subject, "--step", "catalog", "--status", "done", "--ref", "row-1", "--owner", "cli").status, 0);
  assert.equal(run("report", "--subject", subject).status, 0);
});

ok("TH-PL-007 corrupt ledger is reported, never silently reset to a fresh run", () => {
  const file = path.join(tmp, "e.json");
  fs.writeFileSync(file, "{broken");
  assert.throws(() => ledger.loadRun(file, subject, { steps: ["detail"] }), /ledger/i);
});

ok("TH-PL-008 a new run starts only after the previous one is DONE", () => {
  const file = path.join(tmp, "f.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "1" });
  assert.throws(() => ledger.loadRun(file, subject, { steps: ["detail", "catalog"], fresh: true }), /resume/);
  ledger.recordStep(file, subject, "catalog", { status: "done", ref: "2" });
  const next = ledger.loadRun(file, subject, { steps: ["detail"], fresh: true });
  assert.equal(next.steps.detail.status, "pending");
});

ok("TH-PL-009 crash after a successful remote write never re-creates the detail (Codex MAJOR)", () => {
  const file = path.join(tmp, "g.json");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  const connector = fakeConnector();
  ledger.claimStep(file, subject, "detail", { owner: "session-a" }); // durable intent before the write
  connector.createDetail(); // remote success ...
  // ... process dies here, before recordStep.
  const rerun = fakeConnector();
  publish(file, subject, rerun);
  assert.equal(rerun.calls.detail, 0, "an interrupted claimed write must be reconciled, not repeated");
  assert.equal(ledger.nextSteps(ledger.loadRun(file, subject))[0].action, "reconcile");
  // While session-a's claim is live, nobody else may record it, even with evidence.
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", owner: "session-b", reconciled: "reread found 910001" }), /live claim/);
  const afterLease = Date.now() + 2 * ledger.CLAIM_LEASE_MS;
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", owner: "session-b", now: afterLease }), /reread|reconcil/);
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", owner: "session-b", reconciled: "reread by title found 910001", now: afterLease });
  assert.equal(ledger.nextSteps(ledger.loadRun(file, subject))[0].name, "catalog");
});

ok("TH-PL-010 concurrent sessions: exactly one claim wins (Codex MAJOR)", () => {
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

ok("TH-PL-011 unknown or interrupted steps reopen only with reread evidence (Codex MAJOR)", () => {
  const file = path.join(tmp, "h.json");
  ledger.loadRun(file, subject, { steps: ["detail"] });
  ledger.recordStep(file, subject, "detail", { status: "unknown", error: "timeout" });
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "failed", error: "retry" }), /reread|reconcil/i);
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "x" }), /reconcil/i);
  ledger.recordStep(file, subject, "detail", { status: "failed", reconciled: "reread by title: no page exists" });
  ledger.claimStep(file, subject, "detail", { owner: "x" });
});

ok("TH-PL-012 an empty ref never erases a recorded id; done needs an id (Codex MAJOR)", () => {
  const file = path.join(tmp, "i.json");
  ledger.loadRun(file, subject, { steps: ["detail"] });
  assert.throws(() => ledger.recordStep(file, subject, "detail", { status: "done", ref: "" }), /ref/i);
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001" });
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "" });
  assert.equal(ledger.loadRun(file, subject).steps.detail.ref, "910001");
});

ok("TH-PL-013 a live claim cannot be reopened by another session, whatever its reread says (Codex MAJOR)", () => {
  const file = path.join(tmp, "j.json");
  const t0 = Date.parse("2026-12-02T00:00:00Z");
  ledger.loadRun(file, subject, { steps: ["detail", "catalog"] });
  const a = fakeConnector();
  const b = fakeConnector();
  ledger.claimStep(file, subject, "detail", { owner: "A", now: t0 }); // A claims, then pauses before writing
  // B rereads Confluence, finds nothing yet, and tries to reopen and take the step.
  assert.throws(
    () => ledger.recordStep(file, subject, "detail", { status: "failed", owner: "B", reconciled: "reread: no page", now: t0 + 60_000 }),
    /live claim|active/i,
  );
  assert.throws(() => ledger.claimStep(file, subject, "detail", { owner: "B", now: t0 + 60_000 }), /claimed by A/);
  a.createDetail(); // A resumes and writes
  ledger.recordStep(file, subject, "detail", { status: "done", ref: "910001", owner: "A", now: t0 + 90_000 });
  assert.equal(a.calls.detail + b.calls.detail, 1, "only one detail page may be created");
});

ok("TH-PL-014 a heartbeat keeps the claim alive; only a proven-expired claim reopens, with reread evidence", () => {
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

console.log(`tech-hive publish ledger: ${passed} PASS (fake connector; real Confluence/Jira writes NOT_RUN)`);
