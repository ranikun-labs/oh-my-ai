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
    try {
      const result = step.name === "detail" ? connector.createDetail()
        : step.name === "catalog" ? connector.linkCatalog(state.steps.detail.ref)
          : connector.linkJira();
      if (result.ambiguous) {
        ledger.recordStep(file, subject, step.name, { status: "unknown", error: "ambiguous write response" });
        break;
      }
      ledger.recordStep(file, subject, step.name, { status: "done", ref: result.id, version: result.version });
    } catch (error) {
      ledger.recordStep(file, subject, step.name, { status: "failed", error: error.message });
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
  assert.equal(run("record", "--subject", subject, "--step", "catalog", "--status", "done", "--ref", "row-1").status, 0);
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

console.log(`tech-hive publish ledger: ${passed} PASS (fake connector; real Confluence/Jira writes NOT_RUN)`);
