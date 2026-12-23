#!/usr/bin/env node
// RPL-120 F4 E2E driver fixture tests. Fake runner, in-memory Checkpoint store with revision CAS, fake source
// observer, and a temp state root. No Codex binary, network, or Jira/GitHub call. One real git repo (temp) is
// used only for the dry-run HEAD check.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runF4E2e } from "./f4-e2e-driver.mjs";
import { checkCodeRetry, checkReleaseBlocker, recordFailure } from "./lib/failure-ledger.mjs";

const ISSUE_URI = "https://ranikunlabs.atlassian.net/rest/api/3/search";
const HEAD0 = "a".repeat(40);
const POST_A = "c".repeat(40);
const WRONG = "e".repeat(40);
const POST = { A: POST_A, B: "d".repeat(40), C: "9".repeat(40) };

function objectiveFixture() {
  return {
    objectiveId: "RPL-120-E2E-FIXTURE",
    scopeRevision: "fixture/rev-1",
    source: { uri: "https://ranikunlabs.atlassian.net/browse/RPL-120", revision: "fixture/rev-1", coverage: "COMPLETE" },
    requiredSources: [{ uri: ISSUE_URI }],
    items: [
      { id: "A", primaryJira: "A", owner: "A", dependsOn: [] },
      { id: "B", primaryJira: "B", owner: "B", dependsOn: [] },
      { id: "C", primaryJira: "C", owner: "C", dependsOn: [] },
    ],
  };
}

function fixture({ statuses = { A: "READY", B: "READY", C: "WAITING" }, approvals, failing = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f4-e2e-driver-"));
  const stateRoot = path.join(dir, "state");
  const runDir = path.join(dir, "run");
  const wt = path.join(dir, "wt");
  const head = { value: HEAD0 };
  const board = { ...statuses };
  const runs = [];
  const store = {
    value: null,
    saveCalls: 0,
    async readCheckpoint() { return { ok: true, value: store.value }; },
    async compareAndSetCheckpoint({ expectedRevision, checkpoint }) {
      store.saveCalls += 1;
      if ((store.value?.checkpointRevision ?? null) !== expectedRevision) return { ok: false };
      store.value = checkpoint;
      return { ok: true };
    },
  };
  let revision = 0;
  const observeSource = async () => {
    revision += 1;
    const prior = store.value?.sourceCoverage?.find(row => row.uri === ISSUE_URI)?.revision ?? null;
    return { sourceUri: ISSUE_URI, sourceRevision: `jira-snapshot/rev-${revision}`, expectedPriorRevision: prior,
      refreshScope: "FULL_SOURCE", coverage: "COMPLETE", partialReasons: [],
      observations: Object.keys(board).map(id => ({ id, status: board[id] })) };
  };
  const runner = async request => {
    runs.push(request.taskId);
    if (failing[request.taskId] === "THROW") throw new Error("runner result lost");
    if (failing[request.taskId] === "FAILED") return { status: "FAILED", code: "CLI_FAILED" };
    // App Server는 실행을 넘기고(DISPATCHED), 나중에 FAILED 완료 이벤트가 온다.
    if (failing[request.taskId] === "APP_FAILED_HEAD") {
      return { status: "DISPATCHED", writer: { postHead: head.value }, completion: { status: "FAILED", code: "APP_TIMEOUT" } };
    }
    if (failing[request.taskId] === "APP_FAILED") {
      return { status: "DISPATCHED", completion: { status: "FAILED", code: "APP_TIMEOUT" } };
    }
    board[request.taskId] = "DONE";
    head.value = POST[request.taskId];
    return { status: "SUCCEEDED", writer: { postHead: POST[request.taskId] } };
  };
  const defaultApprovals = [
    { taskId: "A", worktreePath: wt, revision: HEAD0, scope: ["scripts/"] },
    { taskId: "B", worktreePath: wt, revision: POST_A, scope: ["scripts/"] },
  ];
  let attempt = 0;
  const deps = {
    checkpointStore: store,
    observeSource,
    runner,
    readWorktreeHead: async () => head.value,
    newAttemptId: () => `attempt-${++attempt}`,
  };
  return {
    objective: objectiveFixture(),
    approvals: approvals ?? defaultApprovals,
    stateRoot, runDir, deps, runs, store, head, board,
  };
}

function runInput(f, extra = {}) {
  return { objective: f.objective, approvals: f.approvals, stateRoot: f.stateRoot, runDir: f.runDir, ...extra };
}

function readEvidence(f) {
  return JSON.parse(fs.readFileSync(path.join(f.runDir, "f4-e2e-evidence.json"), "utf8"));
}

test("(a) A 성공 후 B는 승인 revision이 A postHead와 같을 때만 진행한다", async () => {
  const f = fixture();
  const r = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.deepEqual(f.runs, ["A", "B"]);
  const ev = readEvidence(f);
  assert.equal(ev.attempts.find(a => a.taskId === "B").state, "COMPLETED");
  assert.equal(r.mode, "EXECUTE");
});

test("(b) B 승인 revision이 A postHead와 다르면 STALE로 멈추고 B runner는 호출되지 않는다", async () => {
  const f = fixture({
    approvals: [
      { taskId: "A", worktreePath: "unused", revision: HEAD0, scope: ["scripts/"] },
      { taskId: "B", worktreePath: "unused", revision: WRONG, scope: ["scripts/"] },
    ],
  });
  const r = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.deepEqual(f.runs, ["A"]);
  assert.equal(r.status, "STOPPED");
  assert.equal(r.code, "OWNER_APPROVAL_STALE");
  const b = readEvidence(f).attempts.find(a => a.taskId === "B");
  assert.equal(b.state, "BLOCKED");
  assert.equal(b.code, "OWNER_APPROVAL_STALE");
});

test("(c) B 승인 레코드가 없으면 멈추고 B runner는 호출되지 않는다", async () => {
  const f = fixture({
    approvals: [{ taskId: "A", worktreePath: "unused", revision: HEAD0, scope: ["scripts/"] }],
  });
  const r = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.deepEqual(f.runs, ["A"]);
  assert.equal(r.status, "STOPPED");
  const b = readEvidence(f).attempts.find(a => a.taskId === "B");
  assert.equal(b.state, "BLOCKED");
  assert.equal(b.code, "OWNER_APPROVAL_REQUIRED");
});

test("(d) 같은 completion을 두 번 넘기면 두 번째는 중복으로 무시하고 runner를 다시 부르지 않는다", async () => {
  const f = fixture();
  const r = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.deepEqual(f.runs, ["A", "B"]);
  const again = await r.session.onCompletion(r.dispatch.completion);
  assert.equal(again.steps[0].code, "DUPLICATE_EVENT");
  assert.deepEqual(f.runs, ["A", "B"]);
  // A second process run over the same state root must not re-dispatch anything either.
  const rerun = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.notEqual(rerun.status, "DISPATCHED");
  assert.deepEqual(f.runs, ["A", "B"]);
});

test("(e) runner 결과가 유실되면 UNKNOWN으로 멈추고 같은 state에서도 자동 재dispatch하지 않는다", async () => {
  const f = fixture({ failing: { A: "THROW" } });
  const r = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.equal(r.status, "STOPPED");
  assert.equal(r.code, "RESULT_UNKNOWN");
  assert.deepEqual(f.runs, ["A"]);
  assert.equal(readEvidence(f).attempts.find(a => a.taskId === "A").state, "UNKNOWN");
  const rerun = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.notEqual(rerun.status, "DISPATCHED");
  assert.deepEqual(f.runs, ["A"]);
});

test("(f) 승인 범위 밖 작업 요청은 runner와 Checkpoint 저장 전에 멈춘다", async () => {
  const f = fixture();
  const r = await runF4E2e(runInput(f, { requestedTaskIds: ["X"], execute: true, deps: f.deps }));
  assert.equal(r.status, "STOPPED");
  assert.equal(r.code, "OUT_OF_SCOPE");
  assert.deepEqual(f.runs, []);
  assert.equal(f.store.saveCalls, 0);
  assert.equal(fs.existsSync(f.runDir), false);
});

test("(g) dry-run은 runner와 Checkpoint 저장과 파일 쓰기를 하지 않는다", async () => {
  const f = fixture();
  const r = await runF4E2e(runInput(f, { execute: false, deps: f.deps }));
  assert.equal(r.mode, "DRY_RUN");
  assert.equal(r.status, "PLANNED");
  assert.equal(r.runnerCalls, 0);
  assert.equal(r.firstTaskGate, "OK");
  assert.deepEqual(f.runs, []);
  assert.equal(f.store.saveCalls, 0);
  assert.equal(fs.existsSync(f.runDir), false);
});

test("(h) dry-run 기본 HEAD 판정은 실제 git worktree HEAD와 승인 revision을 비교한다", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f4-e2e-driver-git-"));
  const wt = path.join(dir, "wt");
  fs.mkdirSync(wt);
  const git = ["-C", wt, "-c", "user.name=f4-e2e-fixture", "-c", "user.email=f4-e2e-fixture@example.invalid",
    "-c", "commit.gpgsign=false"];
  assert.equal(spawnSync("git", ["init", "-q", wt]).status, 0);
  assert.equal(spawnSync("git", [...git, "commit", "-q", "--allow-empty", "--no-verify", "-m", "fixture"]).status, 0);
  const head = spawnSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const objective = objectiveFixture();
  const ok = await runF4E2e({ objective, approvals: [{ taskId: "A", worktreePath: wt, revision: head, scope: [] }],
    execute: false });
  assert.equal(ok.firstTaskGate, "OK");
  const stale = await runF4E2e({ objective, approvals: [{ taskId: "A", worktreePath: wt, revision: "0".repeat(40), scope: [] }],
    execute: false });
  assert.equal(stale.firstTaskGate, "STALE");
});

// RPL-168: 승인 범위의 업무에 dependsOn이 있어도 첫 Checkpoint가 저장되고, 막힌 업무와 독립된 업무만 이어진다.
function withDependsOn(f, deps) {
  f.objective.items = f.objective.items.map(({ dependsOn, ...item }) => {
    const next = item.id in deps ? deps[item.id] : dependsOn;
    return next === undefined ? item : { ...item, dependsOn: next };
  });
  return f;
}
function blockedB({ deps, statuses }) {
  const f = fixture({
    statuses,
    approvals: [
      { taskId: "A", worktreePath: "unused", revision: HEAD0, scope: ["scripts/"] },
      { taskId: "B", worktreePath: "unused", revision: WRONG, scope: ["scripts/"] },
      { taskId: "C", worktreePath: "unused", revision: POST_A, scope: ["scripts/"] },
      { taskId: "D", worktreePath: "unused", revision: POST_A, scope: ["scripts/"] },
    ],
  });
  if (statuses.D) f.objective.items.push({ id: "D", primaryJira: "D", owner: "D" });
  return withDependsOn(f, deps);
}

for (const [label, deps] of [["빈 배열", { A: [], B: [], C: [] }], ["선행 업무 지정", { A: [], B: ["A"], C: ["A"] }]]) {
  test(`(dep1) dependsOn이 ${label}이어도 첫 Checkpoint가 저장되고 A 다음 B가 이어진다`, async () => {
    const f = withDependsOn(fixture(), deps);
    const r = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
    assert.notEqual(r.code, "CHECKPOINT_SEED_REJECTED");
    assert.deepEqual(f.runs, ["A", "B"]);
    assert.equal(f.store.value.inventory.some(row => "dependsOn" in row), false, "Checkpoint 스키마는 그대로다");
    assert.deepEqual(f.objective.items.map(item => item.dependsOn), [deps.A, deps.B, deps.C], "입력 승인 범위를 바꾸지 않는다");
  });
}

test("(dep2) B가 막히면 B에 의존하는 D는 건너뛰고 독립된 C만 실행한다", async () => {
  const f = blockedB({ statuses: { A: "READY", B: "READY", D: "READY", C: "READY" },
    deps: { A: [], B: ["A"], C: ["A"], D: ["B"] } });
  // D를 C보다 앞에 둬서 "순서상 다음"이 아니라 의존 정보로 C를 고르는지 본다.
  f.objective.items = ["A", "B", "D", "C"].map(id => f.objective.items.find(item => item.id === id));
  await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.deepEqual(f.runs, ["A", "C"]);
  const states = Object.fromEntries(readEvidence(f).attempts.map(a => [a.taskId, a.state]));
  assert.deepEqual(states, { A: "COMPLETED", B: "BLOCKED", D: null, C: "COMPLETED" });
});

test("(dep3) 의존 정보가 없는 업무는 막힌 업무와 독립으로 보지 않아 실행하지 않는다", async () => {
  const f = blockedB({ statuses: { A: "READY", B: "READY", C: "READY" }, deps: { A: [], B: ["A"], C: undefined } });
  const r = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.equal(r.status, "STOPPED");
  assert.deepEqual(f.runs, ["A"]);
});

for (const bad of ["A", null, {}, [""], [1]]) {
  test(`(dep4) dependsOn 형식이 틀리면(${JSON.stringify(bad)}) 저장과 실행 전에 멈춘다`, async () => {
    const f = withDependsOn(fixture(), { A: [], B: bad, C: [] });
    const r = await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
    assert.equal(r.status, "STOPPED");
    assert.equal(r.code, "CHECKPOINT_SEED_REJECTED");
    assert.deepEqual(f.runs, []);
    assert.equal(f.store.saveCalls, 0);
  });
}

// RPL-534 (b): 장부 연결. 주입된 장부는 app-server 완료의 FAILED만 기록하고, 다음 시도 전에 check(SAME_CODE_TREE 등)로 막는다.
function ledgerFake({ checkStatus = ({ count }) => (count >= 2
  ? { status: "STOP", code: "SECOND_OCCURRENCE" } : { status: "ALLOW", code: "FIRST_OCCURRENCE" }) } = {}) {
  const records = [];
  const checks = [];
  const counts = new Map();
  return {
    records, checks,
    async record(input) {
      records.push(input);
      const n = (counts.get(input.invariantKey) ?? 0) + 1;
      counts.set(input.invariantKey, n);
      return { recorded: true, status: n >= 2 ? "STOP" : "ALLOW", code: n >= 2 ? "SECOND_OCCURRENCE" : "FIRST_OCCURRENCE", occurrences: n };
    },
    async check(input) { checks.push(input); return checkStatus({ ...input, count: counts.get(input.invariantKey) ?? 0 }); },
  };
}

test("(b1) app-server 완료를 주입하면 FAILED가 장부에 1건 기록된다(키 appserver:<code>)", async () => {
  const f = fixture({ approvals: [{ taskId: "A", worktreePath: "unused", revision: HEAD0, scope: ["scripts/"] }],
    failing: { A: "APP_FAILED" } });
  const ledger = ledgerFake();
  f.deps.completionSource = "app-server";
  f.deps.failureLedger = ledger;
  await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.equal(ledger.records.length, 1);
  assert.equal(ledger.records[0].invariantKey, "appserver:app_timeout");
  assert.equal(ledger.records[0].scope, "A");
});

test("(b2) 주입이 없으면(cli-runner만) FAILED는 장부에 기록하지 않는다", async () => {
  const f = fixture({ approvals: [{ taskId: "A", worktreePath: "unused", revision: HEAD0, scope: ["scripts/"] }],
    failing: { A: "FAILED" } });
  const ledger = ledgerFake();
  f.deps.failureLedger = ledger;
  await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  await runF4E2e(runInput(f, { execute: true, deps: f.deps }));
  assert.equal(ledger.records.length, 0);
});

test("(b4) --execute CLI 경로는 주입이 없으면 여전히 EXECUTE_WIRING_REQUIRED다", async () => {
  const f = fixture();
  const r = await runF4E2e({ objective: f.objective, approvals: f.approvals, requestedTaskIds: [], execute: true });
  assert.equal(r.code, "EXECUTE_WIRING_REQUIRED");
  assert.equal(r.runnerCalls, 0);
});

// RPL-534 (i)(ii)(iii): 재디스패치 전제는 "새 READY 관찰(다른 sourceRevision)"이다. 드라이버 재실행은 체크포인트를
// 갱신하지 않으므로 테스트가 체크포인트 inventory의 A 행을 새 관찰로 바꾼다(엔진 동작은 바꾸지 않는다).
// 장부는 실제 lib(recordFailure·checkCodeRetry)를 쓰고, 저장 위치만 임시 state root로 돌린다.
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function realLedger(stateRootOverride) {
  return {
    record: input => recordFailure(REPO, input, { stateRootOverride }),
    check: input => checkCodeRetry(REPO, input, { stateRootOverride }),
    releaseBlocker: input => checkReleaseBlocker(REPO, input, { stateRootOverride }),
  };
}
function newObservation(f, rev) {
  const v = f.store.value;
  f.store.value = { ...v, inventory: v.inventory.map(row => (row.id === "A"
    ? { ...row, status: "READY", sourceRevision: rev } : row)) };
}
function runA(f) {
  f.approvals = [{ taskId: "A", worktreePath: "unused", revision: f.head.value, scope: ["scripts/"] }];
  return runF4E2e(runInput(f, { execute: true, deps: f.deps }));
}
function failingA(mode) {
  const f = fixture({ failing: { A: mode } });
  f.deps.completionSource = "app-server";
  f.deps.failureLedger = realLedger(path.join(f.stateRoot, "ledger"));
  return f;
}

test("(i) 다른 tree에서 같은 키가 2회 실패하면 3번째 시도는 FAILURE_LEDGER_STOP이다", async () => {
  const POST_B = "b".repeat(40);
  const f = failingA("APP_FAILED_HEAD");
  f.head.value = HEAD0;
  await runA(f);
  f.head.value = POST_A;
  newObservation(f, "rev-2");
  await runA(f);
  f.head.value = POST_B;
  newObservation(f, "rev-3");
  const third = await runA(f);
  assert.equal(third.code, "FAILURE_LEDGER_STOP", JSON.stringify(third));
  assert.equal(third.dispatch.ledgerCode, "TWO_FAILURE_STOP");
  assert.deepEqual(f.runs, ["A", "A"]);
});

test("(ii) 실패한 tree와 같은 tree로 재시도하면 SAME_CODE_TREE로 멈추고 runner를 다시 부르지 않는다", async () => {
  const f = failingA("APP_FAILED_HEAD");
  f.head.value = HEAD0;
  await runA(f);
  newObservation(f, "rev-2");
  const second = await runA(f);
  assert.equal(second.code, "FAILURE_LEDGER_STOP", JSON.stringify(second));
  assert.equal(second.dispatch.ledgerCode, "SAME_CODE_TREE");
  assert.deepEqual(f.runs, ["A"]);
});

test("(iii) 실패 tree를 알 수 없으면(prHead 없음) CODE_TREE_UNKNOWN으로 멈추고 runner를 다시 부르지 않는다", async () => {
  const f = failingA("APP_FAILED");
  f.head.value = HEAD0;
  await runA(f);
  newObservation(f, "rev-2");
  const second = await runA(f);
  assert.equal(second.code, "FAILURE_LEDGER_STOP", JSON.stringify(second));
  assert.equal(second.dispatch.ledgerCode, "CODE_TREE_UNKNOWN");
  assert.deepEqual(f.runs, ["A"]);
});

// RPL-534 사례 5: 출시 차단 표식은 드라이버를 dispatch 없이 멈추고, 결과 JSON에 CRITICAL_REPORT를 담아야 한다.
test("(rb1) 출시 차단 표식이 있으면 runner를 부르지 않고 RELEASE_BLOCKER로 멈추며 immediateReport를 담는다", async () => {
  const f = failingA("APP_FAILED");
  f.head.value = HEAD0;
  recordFailure(REPO, { scope: "A", source: "ci", invariantKey: "rb-driver-key", strategy: "출시 차단 원인",
    releaseBlocker: true }, { stateRootOverride: path.join(f.stateRoot, "ledger") });
  const r = await runA(f);
  assert.equal(r.status, "STOPPED", JSON.stringify(r));
  assert.equal(r.code, "RELEASE_BLOCKER", JSON.stringify(r));
  assert.equal(r.runnerCalls, 0);
  assert.deepEqual(f.runs, []);
  assert.match(r.immediateReport, /^CRITICAL_REPORT/m);
  assert.match(r.immediateReport, /판정: STOP \(RELEASE_BLOCKER\)/);
});

test("(rb2) 실패한 시도의 키에 출시 차단 표식이 남으면 재디스패치 대신 RELEASE_BLOCKER로 멈춘다", async () => {
  const f = failingA("APP_FAILED");
  f.head.value = HEAD0;
  await runA(f);
  recordFailure(REPO, { scope: "A", source: "ci", invariantKey: "appserver:app_timeout", strategy: "출시 차단 표식",
    releaseBlocker: true }, { stateRootOverride: path.join(f.stateRoot, "ledger") });
  newObservation(f, "rev-2");
  const second = await runA(f);
  // 사전 점검이 범위 전체를 먼저 보므로 같은 차단은 재디스패치 전에 RELEASE_BLOCKER로 멈춘다.
  assert.equal(second.code, "RELEASE_BLOCKER", JSON.stringify(second));
  assert.equal(second.runnerCalls, 0);
  assert.deepEqual(f.runs, ["A"]);
  assert.match(second.immediateReport, /판정: STOP \(RELEASE_BLOCKER\)/);
});

// RPL-534 (x): 종료 상태 전파와 출시 차단 우선 판정.
test("(x1) 출시 차단 조회 장치가 있으면 배선이 없어도 RELEASE_BLOCKER가 먼저 나오고 runner는 0회다", async () => {
  const f = fixture();
  const lookups = [];
  const failureLedger = { releaseBlocker: async ({ scope }) => {
    lookups.push(scope);
    return scope === "B" ? { status: "STOP", code: "RELEASE_BLOCKER", scope, invariant_key: "rb-x1", occurrences: 1,
      evidence: [], approach_change: null } : { status: "ALLOW", code: "NO_RELEASE_BLOCKER", scope };
  } };
  const r = await runF4E2e(runInput(f, { execute: true, deps: { failureLedger } }));
  assert.equal(r.status, "STOPPED", JSON.stringify(r));
  assert.equal(r.code, "RELEASE_BLOCKER", JSON.stringify(r));
  assert.equal(r.taskId, "B");
  assert.equal(r.runnerCalls, 0);
  assert.deepEqual(lookups, ["A", "B"], "the whole scope is checked up to the first blocker, before wiring");
  assert.match(r.immediateReport, /판정: STOP \(RELEASE_BLOCKER\)/);
});

test("(x2) 배선도 출시 차단 조회도 없으면 EXECUTE_WIRING_REQUIRED이고 확인하지 않았다(NOT_RUN)고 드러낸다", async () => {
  const f = fixture();
  const r = await runF4E2e(runInput(f, { execute: true }));
  assert.equal(r.code, "EXECUTE_WIRING_REQUIRED");
  assert.equal(r.releaseBlockerCheck, "NOT_RUN");
  assert.equal(r.runnerCalls, 0);
});

test("(x3) CLI: 범위 밖 요청으로 멈춘 실행은 exit 2이고 성공(0)으로 끝나지 않는다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f4-e2e-driver-exit-"));
  const f = fixture();
  const input = path.join(dir, "input.json");
  fs.writeFileSync(input, JSON.stringify({ objective: f.objective, approvals: [], requestedTaskIds: ["Z"],
    stateRoot: f.stateRoot, runDir: f.runDir }));
  const r = spawnSync(process.execPath, [path.join(REPO, "scripts/f4-e2e-driver.mjs"), "--input", input], { encoding: "utf8" });
  assert.equal(r.status, 2, "stopped run must exit 2: " + r.stdout + r.stderr);
  assert.match(r.stdout, /"code": "OUT_OF_SCOPE"/);
});

test("(x4) CLI: 계획만 한 dry-run은 exit 0을 유지한다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f4-e2e-driver-plan-"));
  const f = fixture();
  const input = path.join(dir, "input.json");
  fs.writeFileSync(input, JSON.stringify({ objective: f.objective, approvals: [], stateRoot: f.stateRoot, runDir: f.runDir }));
  const r = spawnSync(process.execPath, [path.join(REPO, "scripts/f4-e2e-driver.mjs"), "--input", input], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /"status": "PLANNED"/);
});
