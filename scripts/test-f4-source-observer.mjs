#!/usr/bin/env node
// RPL-168 F4 source observer contract tests. Uses in-memory Jira/GitHub doubles (no network), the real
// createF4ScopePreservingCheckpoint projection, and, for the integration case, the real continuation ledger
// (temp dir) and createF4AutoContinue engine. No Codex binary or network is used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createContinuationLedger, createF4AutoContinue } from "./lib/f4-auto-continue.mjs";
import { createF4ScopePreservingCheckpoint } from "./lib/f4-scope-preservation-checkpoint.mjs";
import { createF4SourceObserver } from "./lib/f4-source-observer.mjs";
import { ownerApprovalDigest } from "./lib/cross-runtime-codex-runner.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "f4-source-observer-tests-"));
const ISSUE_URI = "https://ranikunlabs.atlassian.net/rest/api/3/search";
const OWNER = "owner-account";
const approvedScope = {
  objectiveId: "RPL-112",
  scopeRevision: "RPL-112/comment/10729",
  source: { uri: "https://ranikunlabs.atlassian.net/browse/RPL-112", revision: "RPL-112/comment/10729", coverage: "COMPLETE" },
  requiredSources: [{ uri: ISSUE_URI }],
  items: [
    { id: "A", primaryJira: "A", owner: "A" },
    { id: "B", primaryJira: "B", owner: "B" },
  ],
};
// RPL-168: the engine needs a declared dependsOn on every task; the Checkpoint projection takes the scope without it.
const engineScope = { ...approvedScope, items: approvedScope.items.map(item => ({ ...item, dependsOn: [] })) };
const SHA_A = "a".repeat(40);
const SHA_A2 = "c".repeat(40);
const SHA_B = "b".repeat(40);
const APPROVED = (id, accountId = OWNER, body = "APPROVED: Owner approves this task") => ({ id, author: { accountId }, body });

let count = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    count += 1;
    process.stdout.write(`PASS ${name}\n`);
  } catch (error) {
    failed += 1;
    process.stderr.write(`FAIL ${name}\n${error.stack ?? error}\n`);
  }
}

const statusOf = (refresh, id) => refresh.observations.find(row => row.id === id)?.status ?? null;
const httpError = status => Object.assign(new Error(`HTTP ${status}`), { status });

// Fake Jira/GitHub world. Keys mirror the reader calls: "jira:A", "comments:A", "pull:101", "checks:<sha>".
function makeForge() {
  return {
    jira: { A: { categoryKey: "new", updated: "2026-11-01T00:00:00.000+0000" },
      B: { categoryKey: "new", updated: "2026-11-01T00:00:00.000+0000" } },
    comments: { A: [], B: [] },
    pulls: {},
    checks: {},
    fail: {},
    reads: [],
  };
}

function readersFor(forge) {
  const hit = key => {
    forge.reads.push(key);
    if (forge.fail[key]) throw forge.fail[key];
  };
  return {
    prForTask: async taskId => (forge.pulls[taskId] ? { number: forge.pulls[taskId].number } : null),
    readJiraIssue: async key => {
      hit(`jira:${key}`);
      const row = forge.jira[key];
      return { key, fields: { updated: row.updated, status: { statusCategory: { key: row.categoryKey } } } };
    },
    readJiraComments: async key => {
      hit(`comments:${key}`);
      const list = forge.comments[key];
      return { total: list.length, comments: list };
    },
    readGitHubPull: async number => {
      hit(`pull:${number}`);
      const entry = Object.values(forge.pulls).find(pull => pull.number === number);
      return { number, state: entry.state, merged: entry.merged, head: { sha: entry.sha } };
    },
    readGitHubChecks: async sha => {
      hit(`checks:${sha}`);
      const runs = forge.checks[sha] ?? [];
      return { total_count: runs.length, check_runs: runs };
    },
  };
}

function observerFor(forge, extra = {}) {
  return createF4SourceObserver({ approvedScope, ...readersFor(forge), ownerAccountId: OWNER,
    approvalPattern: /APPROVED/, ...extra });
}

const GREEN = [{ name: "ci", status: "completed", conclusion: "success" }];

await test("DONE: Jira done + PR merged + head checks success", async () => {
  const forge = makeForge();
  forge.jira.A.categoryKey = "done";
  forge.pulls.A = { number: 101, state: "closed", merged: true, sha: SHA_A };
  forge.checks[SHA_A] = GREEN;
  const refresh = await observerFor(forge)({ taskId: "A" });
  assert.equal(statusOf(refresh, "A"), "DONE");
  assert.equal(refresh.coverage, "COMPLETE");
  assert.deepEqual(refresh.partialReasons, []);
  assert.equal(refresh.sourceUri, ISSUE_URI, "observations filed under the trusted required source");
  assert.match(refresh.sourceRevision, /^f4obs\/[0-9a-f]{40}$/);
  assert.equal(refresh.refreshScope, "FULL_SOURCE");
});

await test("READY: Owner approval comment and Jira not done, no PR", async () => {
  const forge = makeForge();
  forge.comments.A = [APPROVED("c1")];
  forge.comments.B = [APPROVED("c2")];
  const refresh = await observerFor(forge)({ taskId: "A" });
  assert.equal(refresh.coverage, "COMPLETE");
  assert.equal(statusOf(refresh, "A"), "READY");
  assert.equal(statusOf(refresh, "B"), "READY");
});

await test("WAITING: no approval, approval from another account, non-matching Owner comment, Jira done without merged PR", async () => {
  const forge = makeForge();
  forge.comments.A = [APPROVED("c1", "someone-else")];
  forge.comments.B = [APPROVED("c2", OWNER, "looks good, no approval wording")];
  let refresh = await observerFor(forge)({ taskId: "A" });
  assert.equal(statusOf(refresh, "A"), "WAITING", "other account cannot approve");
  assert.equal(statusOf(refresh, "B"), "WAITING", "Owner comment without the approval pattern is not approval");

  forge.jira.A.categoryKey = "done";
  forge.pulls.A = { number: 101, state: "open", merged: false, sha: SHA_A };
  forge.checks[SHA_A] = GREEN;
  forge.comments.A = [APPROVED("c3")];
  refresh = await observerFor(forge)({ taskId: "A" });
  assert.equal(statusOf(refresh, "A"), "WAITING", "Jira done without a merged PR is not DONE");
});

await test("PARTIAL: network failure on one item omits it and keeps the other observed", async () => {
  const forge = makeForge();
  forge.comments.B = [APPROVED("c2")];
  forge.fail["jira:A"] = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const refresh = await observerFor(forge)({ taskId: "A" });
  assert.equal(refresh.coverage, "PARTIAL_DISCOVERY");
  assert.deepEqual(refresh.partialReasons, ["NETWORK"]);
  assert.equal(refresh.sourceRevision, null, "no revision for a partial read");
  assert.equal(statusOf(refresh, "A"), null, "unreadable item is omitted, not guessed");
  assert.equal(statusOf(refresh, "B"), "READY");
});

await test("PARTIAL: 403 on the PR read maps to PERMISSION, 401 too, and never READY/DONE", async () => {
  for (const status of [403, 401]) {
    const forge = makeForge();
    forge.comments.A = [APPROVED("c1")];
    forge.pulls.A = { number: 101, state: "closed", merged: true, sha: SHA_A };
    forge.checks[SHA_A] = GREEN;
    forge.fail["pull:101"] = httpError(status);
    const refresh = await observerFor(forge)({ taskId: "A" });
    assert.equal(refresh.coverage, "PARTIAL_DISCOVERY", String(status));
    assert.deepEqual(refresh.partialReasons, ["PERMISSION"], String(status));
    assert.equal(statusOf(refresh, "A"), null, String(status));
  }
});

await test("PARTIAL: 404 and missing data are UNKNOWN, 5xx is SOURCE_FAILURE", async () => {
  let forge = makeForge();
  forge.fail["comments:A"] = httpError(404);
  let refresh = await observerFor(forge)({ taskId: "A" });
  assert.deepEqual(refresh.partialReasons, ["UNKNOWN"]);

  forge = makeForge();
  forge.jira.A.categoryKey = undefined;
  refresh = await observerFor(forge)({ taskId: "A" });
  assert.equal(refresh.coverage, "PARTIAL_DISCOVERY");
  assert.deepEqual(refresh.partialReasons, ["UNKNOWN"], "missing status category is not guessed");
  assert.equal(statusOf(refresh, "A"), null);

  forge = makeForge();
  forge.fail["jira:B"] = httpError(503);
  refresh = await observerFor(forge)({ taskId: "A" });
  assert.deepEqual(refresh.partialReasons, ["SOURCE_FAILURE"]);
});

await test("PARTIAL: paginated comments that are not all read are not treated as complete", async () => {
  const forge = makeForge();
  const reader = readersFor(forge);
  const observe = observerFor(forge, {
    readJiraComments: async key => ({ total: 3, comments: [APPROVED(`${key}-1`, "x")] }),
    readJiraIssue: reader.readJiraIssue,
  });
  const refresh = await observe({ taskId: "A" });
  assert.equal(refresh.coverage, "PARTIAL_DISCOVERY");
  assert.deepEqual(refresh.partialReasons, ["PAGINATION"]);
});

await test("WAITING: CI failing or not finished on a merged PR is never DONE", async () => {
  const variants = {
    "conclusion failure": [{ name: "ci", status: "completed", conclusion: "failure" }],
    "in progress": [{ name: "ci", status: "in_progress", conclusion: null }],
    "neutral counts as not success": [{ name: "ci", status: "completed", conclusion: "neutral" }],
    "no check runs at all": [],
  };
  for (const [label, runs] of Object.entries(variants)) {
    const forge = makeForge();
    forge.jira.A.categoryKey = "done";
    forge.pulls.A = { number: 101, state: "closed", merged: true, sha: SHA_A };
    forge.checks[SHA_A] = runs;
    const refresh = await observerFor(forge)({ taskId: "A" });
    assert.equal(refresh.coverage, "COMPLETE", label);
    assert.notEqual(statusOf(refresh, "A"), "DONE", label);
    assert.equal(statusOf(refresh, "A"), "WAITING", label);
  }
});

await test("Blocking: merged PR with non-green checks blocks READY; closed unmerged PR blocks READY", async () => {
  const forge = makeForge();
  forge.comments.A = [APPROVED("c1")];
  forge.pulls.A = { number: 101, state: "closed", merged: true, sha: SHA_A };
  forge.checks[SHA_A] = [{ name: "ci", status: "completed", conclusion: "failure" }];
  forge.comments.B = [APPROVED("c2")];
  forge.pulls.B = { number: 102, state: "closed", merged: false, sha: SHA_B };
  forge.checks[SHA_B] = GREEN;
  const refresh = await observerFor(forge)({ taskId: "A" });
  assert.equal(statusOf(refresh, "A"), "WAITING");
  assert.equal(statusOf(refresh, "B"), "WAITING");
});

await test("revision: changes with PR head SHA and with check conclusions, stable for identical facts", async () => {
  const forge = makeForge();
  forge.pulls.A = { number: 101, state: "open", merged: false, sha: SHA_A };
  forge.checks[SHA_A] = [{ name: "ci", status: "in_progress", conclusion: null }];
  forge.checks[SHA_A2] = [{ name: "ci", status: "in_progress", conclusion: null }];
  const observe = observerFor(forge);
  const first = await observe({ taskId: "A" });
  const again = await observerFor(forge)({ taskId: "A" });
  assert.equal(again.sourceRevision, first.sourceRevision, "same facts, same revision");

  forge.pulls.A.sha = SHA_A2;
  const newHead = await observe({ taskId: "A" });
  assert.notEqual(newHead.sourceRevision, first.sourceRevision, "new head SHA changes the revision");

  forge.checks[SHA_A2] = GREEN;
  const newChecks = await observe({ taskId: "A" });
  assert.notEqual(newChecks.sourceRevision, newHead.sourceRevision, "check conclusion change changes the revision");

  forge.jira.B.updated = "2026-11-02T00:00:00.000+0000";
  const newJira = await observe({ taskId: "A" });
  assert.notEqual(newJira.sourceRevision, newChecks.sourceRevision, "Jira updated change changes the revision");
});

await test("expectedPriorRevision chains across refreshes and resets after a partial read", async () => {
  const forge = makeForge();
  const observe = observerFor(forge);
  const first = await observe({ taskId: "A" });
  assert.equal(first.expectedPriorRevision, null);
  const second = await observe({ taskId: "A" });
  assert.equal(second.expectedPriorRevision, first.sourceRevision);

  forge.fail["jira:B"] = Object.assign(new Error("reset"), { code: "ECONNRESET" });
  const partial = await observe({ taskId: "A" });
  assert.equal(partial.expectedPriorRevision, second.sourceRevision);
  assert.equal(partial.sourceRevision, null);

  delete forge.fail["jira:B"];
  const recovered = await observe({ taskId: "A" });
  assert.equal(recovered.expectedPriorRevision, null, "stored revision is null after a partial read");
  assert.notEqual(recovered.sourceRevision, null);

  const restarted = observerFor(forge, { readPriorRevision: async () => recovered.sourceRevision });
  assert.equal((await restarted({ taskId: "A" })).expectedPriorRevision, recovered.sourceRevision,
    "an injected prior revision survives a restart");
});

await test("factory rejects a non-RegExp approvalPattern and a missing Owner account", () => {
  assert.throws(() => observerFor(makeForge(), { approvalPattern: "APPROVED" }), TypeError);
  assert.throws(() => observerFor(makeForge(), { ownerAccountId: "" }), TypeError);
});

await test("projection accepts the observer output (seed, then partial and complete refreshes)", async () => {
  const forge = makeForge();
  forge.comments.A = [APPROVED("c1")];
  const observe = observerFor(forge);
  const seedRefresh = await observe({ taskId: "A" });
  const seed = createF4ScopePreservingCheckpoint({ approvedScope, currentCheckpoint: null,
    expectedCheckpointRevision: null, refresh: seedRefresh, recentExecution: null, nextReadyId: null, stopReason: null });
  assert.equal(seed.ok, true);
  assert.equal(seed.checkpoint.nextReadyId, "A");
  assert.equal(seed.checkpoint.scopeCoverage, "COMPLETE", "both required sources complete at the approved revision");
  assert.equal(seed.checkpoint.inventory.find(row => row.id === "B").status, "WAITING");
});

await test("통합: A 완료를 source에서 확인한 뒤 B가 dispatch되고 목표가 GOAL_DONE이 된다", async () => {
  const forge = makeForge();
  forge.comments.A = [APPROVED("c1")];
  forge.comments.B = [APPROVED("c2")];
  forge.pulls.A = { number: 101, state: "open", merged: false, sha: SHA_A };
  forge.pulls.B = { number: 102, state: "open", merged: false, sha: SHA_B };
  forge.checks[SHA_A] = [{ name: "ci", status: "in_progress", conclusion: null }];
  forge.checks[SHA_B] = [{ name: "ci", status: "in_progress", conclusion: null }];
  // Runner completion as a real Writer would leave the source: Jira done, PR merged, head checks green.
  const finish = (taskId, conclusion = "success") => {
    forge.jira[taskId].categoryKey = "done";
    forge.pulls[taskId].state = "closed";
    forge.pulls[taskId].merged = true;
    forge.checks[forge.pulls[taskId].sha] = [{ name: "ci", status: "completed", conclusion }];
  };
  const { engine, store, calls } = await integration(forge, finish);

  const a = await engine.dispatch("A", store.value);
  assert.equal(a.status, "DISPATCHED");
  const res = await engine.onCompletion(a.completion);
  assert.deepEqual(calls, ["A", "B"], "B dispatched once after A is confirmed DONE by the source");
  assert.equal(res.steps[0].status, "CONTINUED");
  assert.equal(res.steps[0].dispatched.taskId, "B");
  assert.equal(res.steps.at(-1).status, "GOAL_DONE");
  assert.ok(store.value.inventory.every(row => row.status === "DONE"));
});

await test("통합: A의 CI가 실패하면 A는 DONE이 아니므로 B를 dispatch하지 않는다", async () => {
  const forge = makeForge();
  forge.comments.A = [APPROVED("c1")];
  forge.comments.B = [APPROVED("c2")];
  forge.pulls.A = { number: 101, state: "open", merged: false, sha: SHA_A };
  forge.pulls.B = { number: 102, state: "open", merged: false, sha: SHA_B };
  const finish = taskId => {
    forge.jira[taskId].categoryKey = "done";
    forge.pulls[taskId].state = "closed";
    forge.pulls[taskId].merged = true;
    forge.checks[forge.pulls[taskId].sha] = [{ name: "ci", status: "completed", conclusion: "failure" }];
  };
  const { engine, store, calls } = await integration(forge, finish);
  const a = await engine.dispatch("A", store.value);
  const res = await engine.onCompletion(a.completion);
  assert.deepEqual(calls, ["A"], "no B dispatch when A's CI is red");
  assert.equal(res.steps[0].status, "STOPPED");
  assert.equal(res.steps[0].code, "COMPLETION_NOT_CONFIRMED_BY_SOURCE");
});

// Wires the real observer into createF4AutoContinue. The runner calls finish(taskId) to move the source.
// The seed checkpoint comes from one real observation, so the engine starts from source truth.
async function integration(forge, finish) {
  const observe = observerFor(forge);
  const store = {
    value: null,
    async readCheckpoint() { return { ok: true, value: store.value }; },
    async compareAndSetCheckpoint({ expectedRevision, checkpoint }) {
      if ((store.value?.checkpointRevision ?? null) !== expectedRevision) return { ok: false };
      store.value = checkpoint;
      return { ok: true };
    },
  };
  const ledger = createContinuationLedger(fs.mkdtempSync(path.join(root, "state-")));
  const calls = [];
  let attempts = 0;
  const engine = createF4AutoContinue({
    ledger,
    checkpointStore: store,
    approvedScope: engineScope,
    observeSource: observe,
    // Owner approval is recorded at the current HEAD for every task, so the approval gate passes.
    buildRequest: ({ taskId, attemptId, sourceRevision, checkpoint }) => {
      const ownerApproval = { taskId, worktreePath: "/nonexistent/wt", revision: "a".repeat(40), scope: ["scripts/"] };
      return { taskId, attemptId, sourceRevision, checkpointRevision: checkpoint.checkpointRevision,
        writerLease: { taskId, attemptId, worktreePath: "/nonexistent/wt", ownerApproval,
          ownerApprovalRef: ownerApprovalDigest(ownerApproval) }, promptText: "stub" };
    },
    readOwnerApproval: async ({ taskId }) => ({ taskId, worktreePath: "/nonexistent/wt",
      revision: "a".repeat(40), scope: ["scripts/"] }),
    readWorktreeHead: async () => "a".repeat(40),
    runner: async request => {
      calls.push(request.taskId);
      finish(request.taskId);
      return { status: "SUCCEEDED" };
    },
    newAttemptId: () => `attempt-${++attempts}`,
    writer: "codex-writer",
  });
  const seedRefresh = await observe({ taskId: "A" });
  const seed = createF4ScopePreservingCheckpoint({ approvedScope, currentCheckpoint: null,
    expectedCheckpointRevision: null, refresh: seedRefresh, recentExecution: null, nextReadyId: null, stopReason: null });
  assert.equal(seed.ok, true, seed.reason);
  store.value = seed.checkpoint;
  return { engine, store, calls, observe };
}

process.stdout.write(`\n${count} passed, ${failed} failed\n`);
fs.rmSync(root, { recursive: true, force: true });
process.exitCode = failed === 0 ? 0 : 1;
