#!/usr/bin/env node
// RPL-120: read-only F4 status list (scripts/lib/f4-status.mjs, scripts/f4-status.mjs). Covers every classification rule
// (table), approval and run-history rules, the chain rules, damaged vs missing records, Checkpoint missing vs unreadable,
// CLI exit codes, that a run leaves the State Root and the run-history root byte-for-byte unchanged, drift guards against
// the file names the real store and engine write, and end-to-end cases whose state is written by the real engine
// (f4-execute-fixture.mjs). No network, no paid call, no real Codex: the fixture uses the fake Codex binary.
// The module is imported as a namespace so that a missing export fails only the cases that need it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import os from "node:os";
import { depsFor, fixture, git, pinned, TOKEN } from "./f4-execute-fixture.mjs";
import { TASK_ID } from "./lib/f4-execute-wiring.mjs";
import * as status from "./lib/f4-status.mjs";
import { resolveLedgerAnchor } from "./lib/failure-ledger.mjs";

const CLI = fileURLToPath(new URL("./f4-status.mjs", import.meta.url));
const OBJECTIVE_ID = "RPL-120-EXECUTE-FIXTURE";
const T = "T";
const D = "D";
const HEAD = "h1";
const WT = "/wt";
const ap = (extra = {}) => ({ taskId: T, revision: HEAD, worktreeReal: WT, ...extra });
const ok = record => ({ status: "ok", record: { taskId: T, attemptId: "a1", ...record } });
const HISTORY_OK = { status: "ok", attempts: { [T]: "a1" } };
const HISTORY_EMPTY = { status: "ok", attempts: {} };

// ---- Table: one rule per row, first matching rule wins ------------------------------------------------------------
const cases = [
  ["1 DONE 행은 손상된 기록보다 먼저", { inventory: [{ id: T, status: "DONE" }], attempt: { status: "damaged" } }, ["DONE", "DONE"]],
  ["2 손상된 실행 기록", { attempt: { status: "damaged" } }, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"]],
  ["3 Owner 승인 차단", { attempt: ok({ state: "BLOCKED", code: "OWNER_APPROVAL_REQUIRED" }) }, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]],
  ["3 승인 코드 형식이 어긋나면 차단으로 본다", { attempt: ok({ state: "BLOCKED", code: "OWNER_APPROVAL_bad code" }) }, ["STOPPED", "BLOCKED"]],
  ["8 승인이 아닌 차단 코드", { attempt: ok({ state: "BLOCKED", code: "RUNNER_LIMIT" }) }, ["STOPPED", "RUNNER_LIMIT"]],
  ["8 차단 코드 없음", { attempt: ok({ state: "BLOCKED" }) }, ["STOPPED", "BLOCKED"]],
  ["8 실패", { attempt: ok({ state: "FAILED", code: "RUNNER_EXIT" }) }, ["STOPPED", "RUNNER_EXIT"]],
  ["4 시작 기록만 있음 (이력 확인됨)", { attempt: ok({ state: "STARTING" }) }, ["NEEDS_PERSON", "RUNNING_OR_INTERRUPTED"]],
  ["5 결과 불명", { attempt: ok({ state: "UNKNOWN" }) }, ["NEEDS_PERSON", "RESULT_UNKNOWN"]],
  ["6 제출됨 + 실행 결과 있음", { attempt: ok({ state: "DISPATCHED", runnerStatus: "SUCCEEDED" }) }, ["RESULT_WAIT", "COMPLETION_PENDING"]],
  ["6 제출됨 + 실행 결과 없음", { attempt: ok({ state: "DISPATCHED" }) }, ["NEEDS_PERSON", "RESULT_UNKNOWN"]],
  ["7 실행 끝, 출처 미확인", { attempt: ok({ state: "COMPLETED" }) }, ["RESULT_WAIT", "SOURCE_NOT_DONE"]],
  ["9 모르는 실행 상태", { attempt: ok({ state: "PAUSED" }) }, ["NEEDS_PERSON", "ATTEMPT_STATE_UNKNOWN"]],
  ["10 dependsOn 없음", { item: { id: T }, inventory: [{ id: T, status: "READY" }] }, ["DEPENDENCY_WAIT", "DEPENDENCY_UNKNOWN"]],
  ["10 dependsOn이 문자열", { item: { id: T, dependsOn: D }, inventory: [{ id: T, status: "READY" }] }, ["DEPENDENCY_WAIT", "DEPENDENCY_UNKNOWN"]],
  ["10 dependsOn에 빈 문자열", { item: { id: T, dependsOn: [""] }, inventory: [{ id: T, status: "READY" }] }, ["DEPENDENCY_WAIT", "DEPENDENCY_UNKNOWN"]],
  ["10 선행 업무가 READY", { item: { id: T, dependsOn: [D] }, inventory: [{ id: T, status: "READY" }, { id: D, status: "READY" }] }, ["DEPENDENCY_WAIT", "DEPENDS_ON_UNFINISHED"]],
  ["10 선행 업무 행 없음", { item: { id: T, dependsOn: ["X"] }, inventory: [{ id: T, status: "READY" }] }, ["DEPENDENCY_WAIT", "DEPENDS_ON_UNFINISHED"]],
  ["10 선행 업무 완료", { item: { id: T, dependsOn: [D] }, inventory: [{ id: T, status: "READY" }, { id: D, status: "DONE" }] }, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]],
  ["11 행 없음", { inventory: [] }, ["NOT_READY", "NOT_OBSERVED"]],
  ["11 준비 상태가 아님", { inventory: [{ id: T, status: "PENDING" }] }, ["NOT_READY", "PENDING"]],
  ["11 WAITING은 이유가 기록되지 않음", { inventory: [{ id: T, status: "WAITING" }] }, ["UNVERIFIED", "WAITING_REASON_NOT_RECORDED"]],
  ["12 목표 승인이 있음", { goal: {}, approvals: [ap()] }, ["OWNER_WAIT", "GOAL_APPROVAL_NOT_CHECKED"]],
  ["13 승인 없음", { approvals: [] }, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]],
  ["13 다른 업무의 승인만 있음", { approvals: [{ taskId: D, revision: HEAD, worktreeReal: WT }] }, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]],
  ["13 승인이 두 개", { approvals: [ap(), ap()] }, ["OWNER_WAIT", "OWNER_APPROVAL_AMBIGUOUS"]],
  ["13 다른 작업 폴더의 승인", { approvals: [ap({ worktreeReal: "/other" })] }, ["OWNER_WAIT", "OWNER_APPROVAL_OTHER_WORKTREE"]],
  ["13 승인 뒤 HEAD가 바뀜", { approvals: [ap({ revision: "h0" })] }, ["OWNER_WAIT", "OWNER_APPROVAL_STALE"]],
  ["13 HEAD를 읽을 수 없음", { worktree: { real: WT, head: null }, approvals: [ap()] }, ["UNVERIFIED", "WORKTREE_HEAD_UNREADABLE"]],
  ["13 작업 폴더를 확인할 수 없음", { worktree: { real: null, head: null }, approvals: [ap()] }, ["UNVERIFIED", "WORKTREE_HEAD_UNREADABLE"]],
  ["14 READY, 현재 HEAD 승인 있음", { approvals: [ap()] }, ["READY", "READY"]],
  ["이력: 이력에 있는 업무의 실행 기록 파일이 없음", { history: HISTORY_OK, attempt: undefined, inventory: [{ id: T, status: "READY" }] }, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"]],
  ["이력: 실행 기록의 attemptId가 이력과 다름", { history: { status: "ok", attempts: { [T]: "other" } }, attempt: ok({ state: "COMPLETED" }) }, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"]],
  ["이력: 이력에 없는 완료 기록", { history: HISTORY_EMPTY, attempt: ok({ state: "COMPLETED" }) }, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"]],
  ["이력: 이력에 없는 시작 기록은 다른 저장소일 수 있음", { history: HISTORY_EMPTY, attempt: ok({ state: "STARTING" }) }, ["NEEDS_PERSON", "RUNNING_OR_INTERRUPTED"]],
  ["이력: 이력을 읽을 수 없으면 준비됨이 아니라 확인 안 됨", { history: { status: "unreadable" }, approvals: [ap()] }, ["UNVERIFIED", "RUN_HISTORY_UNREADABLE"]],
  ["이력: 이력이 없어도(absent) 정상 판정", { history: { status: "absent" }, approvals: [ap()] }, ["READY", "READY"]],
  ["이력: 이력이 없으면 실행 기록 있는 완료 확인 대기 유지", { history: { status: "unreadable" }, attempt: ok({ state: "COMPLETED" }) }, ["RESULT_WAIT", "SOURCE_NOT_DONE"]],
];

function classifyOne(spec) {
  const item = spec.item ?? { id: T, dependsOn: [] };
  const attempts = new Map(spec.attempt === undefined ? [] : [[T, spec.attempt]]);
  const history = spec.history ?? (spec.attempt?.status === "ok" ? HISTORY_OK : HISTORY_EMPTY);
  const [row] = status.classifyF4Tasks({
    items: [item],
    inventory: spec.inventory ?? [{ id: T, status: "READY" }],
    attempts,
    approvals: spec.approvals ?? [],
    goalApproval: spec.goal,
    history,
    worktree: spec.worktree ?? { real: WT, head: HEAD },
  });
  return [row.category, row.code];
}

// One test per rule row, so a failure names the rule.
for (const [label, spec, expected] of cases) {
  test(`분류 규칙: ${label}`, () => {
    assert.deepEqual(classifyOne(spec), expected);
  });
}

test("분류: 입력 순서를 유지하고, 행 하나당 결과 하나를 낸다", () => {
  const rows = status.classifyF4Tasks({
    items: [{ id: "B", dependsOn: [] }, { id: "A", dependsOn: [] }],
    inventory: [{ id: "A", status: "DONE" }],
    attempts: new Map(),
  });
  assert.deepEqual(rows.map(entry => entry.taskId), ["B", "A"]);
  assert.equal(rows[1].category, "DONE");
});

// ---- Chain rules (engine step 1 runs over every task; step 2 picks only the first eligible READY row) -------------
function classifyPair({ first, second, inventory, approvals }) {
  const attempts = new Map(first ? [[T, first]] : []);
  return status.classifyF4Tasks({
    items: [{ id: T, dependsOn: [] }, { id: D, dependsOn: [] }],
    inventory: inventory ?? [{ id: T, status: "READY" }, { id: D, status: "READY" }],
    attempts,
    approvals: approvals ?? [ap(), { taskId: D, revision: HEAD, worktreeReal: WT }],
    history: first ? HISTORY_OK : HISTORY_EMPTY,
    worktree: { real: WT, head: HEAD },
  }).map(entry => [entry.taskId, entry.category, entry.code, entry.reason]);
}

test("연쇄: 엔진을 먼저 멈출 수 있는 다른 업무가 있으면 READY는 확인 안 됨이다", () => {
  const rows = classifyPair({ first: ok({ state: "COMPLETED" }), inventory: [{ id: T, status: "RESULT_WAIT" }, { id: D, status: "READY" }] });
  // T's attempt is the stopper. D is READY and approved, but it cannot be chosen.
  const d = rows.find(entry => entry[0] === D);
  assert.deepEqual([d[1], d[2]], ["UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]);
  assert.match(d[3], /T 업무/);
});

test("연쇄: 앞의 승인 대기 업무가 있으면 뒤의 READY는 확인 안 됨이다", () => {
  const rows = classifyPair({ approvals: [{ taskId: D, revision: HEAD, worktreeReal: WT }] });
  // T is READY-path without approval (OWNER_WAIT) and comes first: it takes the engine's turn.
  const [t, d] = [rows.find(entry => entry[0] === T), rows.find(entry => entry[0] === D)];
  assert.deepEqual([t[1], t[2]], ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]);
  assert.deepEqual([d[1], d[2]], ["UNVERIFIED", "AFTER_OTHER_TASK"]);
});

test("연쇄: 처음으로 고를 수 있는 READY 하나만 READY다", () => {
  const rows = classifyPair({});
  assert.deepEqual(rows.map(entry => [entry[1], entry[2]]), [["READY", "READY"], ["UNVERIFIED", "AFTER_OTHER_TASK"]]);
});

const AB = ["A", "B"];
const rowsOf = (items, inventory, attempts, history, approvals) => status.classifyF4Tasks({
  items: items.map(id => ({ id, dependsOn: [] })),
  inventory: inventory.map(([id, s]) => ({ id, status: s })),
  attempts: new Map(attempts),
  approvals: approvals.map(id => ({ taskId: id, revision: HEAD, worktreeReal: WT })),
  history,
  worktree: { real: WT, head: HEAD },
}).map(entry => [entry.taskId, entry.category, entry.code]);

test("순서: 준비된 업무는 입력 순서가 아니라 저장된 체크포인트 순서로 고른다", () => {
  // Input [B, A]; the stored inventory has A first (the engine's order). Rows print in input order.
  assert.deepEqual(rowsOf(["B", "A"], [["A", "READY"], ["B", "READY"]], [], HISTORY_EMPTY, AB),
    [["B", "UNVERIFIED", "AFTER_OTHER_TASK"], ["A", "READY", "READY"]]);
});

test("차단된 Owner 승인 기록도 다른 준비 업무를 막는다 (분류가 아니라 기록 기준)", () => {
  const attempts = [["A", ok({ state: "BLOCKED", code: "OWNER_APPROVAL_REQUIRED" })]];
  assert.deepEqual(rowsOf(AB, [["A", "READY"], ["B", "READY"]], attempts, { status: "ok", attempts: { A: "a1" } }, AB),
    [["A", "OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"], ["B", "UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]]);
});

test("완료된 업무의 기록이 손상되면 완료는 그대로 두되 다른 준비 업무를 막는다", () => {
  assert.deepEqual(rowsOf(AB, [["A", "DONE"], ["B", "READY"]], [["A", { status: "damaged" }]], HISTORY_EMPTY, AB),
    [["A", "DONE", "DONE"], ["B", "UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]]);
});

test("완료된 업무의 시작 기록(STARTING)도 다른 준비 업무를 막는다", () => {
  assert.deepEqual(rowsOf(AB, [["A", "DONE"], ["B", "READY"]], [["A", ok({ state: "STARTING" })]],
    { status: "ok", attempts: { A: "a1" } }, AB),
    [["A", "DONE", "DONE"], ["B", "UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]]);
});

test("완료된 업무의 파일이 없는데 이력에는 있으면 다른 준비 업무를 막는다", () => {
  assert.deepEqual(rowsOf(AB, [["A", "DONE"], ["B", "READY"]], [], { status: "ok", attempts: { A: "a1" } }, AB),
    [["A", "DONE", "DONE"], ["B", "UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]]);
});

test("완료된 업무의 기록이 정상이면 다른 준비 업무를 막지 않는다", () => {
  assert.deepEqual(rowsOf(AB, [["A", "DONE"], ["B", "READY"]], [["A", ok({ state: "COMPLETED" })]],
    { status: "ok", attempts: { A: "a1" } }, AB),
    [["A", "DONE", "DONE"], ["B", "READY", "READY"]]);
});

// Real engine: the task the tool calls READY must be the one the engine starts.
test("실제 엔진: 입력 순서가 [B, A]여도 엔진이 고르는 업무가 도구의 READY와 같다", async () => {
  const f = await pinned({});
  f.input(value => { value.objective.items.reverse(); });
  // Call 1 saves the Checkpoint and stops at the first task's approval (A is next in the stored order).
  const first = await f.call();
  assert.deepEqual([first.status, first.code, first.taskId], ["STOPPED", "OWNER_APPROVAL_REQUIRED", "A"], JSON.stringify(first));
  f.approve("A", "B");
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  assert.deepEqual(byId.A, ["READY", "READY"]);
  assert.deepEqual(byId.B, ["UNVERIFIED", "AFTER_OTHER_TASK"]);
  const run = await f.call();
  assert.deepEqual([run.status, run.taskId], ["TASK_FINISHED", "A"], "엔진이 시작하는 업무가 READY 업무와 같아야 함");
});

// Real engine: a BLOCKED Owner-approval Attempt that is earlier than a READY task makes the engine refuse the retry.
test("실제 엔진: Owner 승인 차단 기록이 있으면 엔진은 재시도 요청 없이 멈추고 도구는 다른 준비 업무를 막는다", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const attemptFile = f.attempt("A");
  const record = JSON.parse(fs.readFileSync(attemptFile, "utf8"));
  fs.writeFileSync(attemptFile, JSON.stringify({ ...record, state: "BLOCKED", code: "OWNER_APPROVAL_REQUIRED" }), { mode: 0o600 });
  f.approve("A", "B");
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  assert.deepEqual(byId.A, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]);
  assert.deepEqual(byId.B, ["UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]);
  const engine = await f.call();
  assert.deepEqual([engine.status, engine.code, engine.taskId], ["STOPPED", "RETRY_NOT_REQUESTED", "A"], JSON.stringify(engine));
});

// ---- Real files: damaged vs missing -------------------------------------------------------------------------------
test("손상된 Attempt 파일과 없는 파일을 구분한다 (실제 파일)", () => {
  const f = fixture({ approved: [] });
  const state = f.file("state");
  fs.mkdirSync(path.join(state, "f4-continue"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(state, "f4-continue", "attempt-A.json"), "{broken", { mode: 0o600 });
  fs.writeFileSync(path.join(state, "f4-continue", "attempt-B.json"),
    JSON.stringify({ taskId: "X", state: "STARTING" }), { mode: 0o600 });
  // attempt-C.json is absent: a missing record is not damage.
  const result = status.main(["--input", f.file("input.json"), "--state-root", state, "--json"], depsFor(f.dir));
  assert.equal(result.exitCode, 0, result.stdout);
  const body = JSON.parse(result.stdout);
  assert.equal(body.checkpoint, "missing");
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  assert.deepEqual(byId.A, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"], "JSON이 깨진 파일");
  assert.deepEqual(byId.B, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"], "taskId가 맞지 않는 파일");
  assert.deepEqual(byId.C, ["NOT_READY", "NOT_OBSERVED"], "없는 파일은 손상이 아님");
});

// ---- Checkpoint missing vs unreadable -----------------------------------------------------------------------------
test("체크포인트가 없으면 missing으로 보이고 성공한다", () => {
  const f = fixture({ approved: [] });
  const result = status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"], depsFor(f.dir));
  assert.equal(result.exitCode, 0);
  const body = JSON.parse(result.stdout);
  assert.equal(body.checkpoint, "missing");
  assert.ok(body.tasks.every(task => task.category === "NOT_READY" && task.code === "NOT_OBSERVED"));
  assert.equal(fs.existsSync(path.join(f.file("state"), "repositories")), false, "없는 기록 폴더를 만들지 않는다");
});

test("체크포인트 파일이 깨졌으면 빈 목록이 아니라 CHECKPOINT_UNREADABLE로 멈춘다", () => {
  const f = fixture({ approved: [] });
  const state = f.file("state");
  const location = status.checkpointLocationFor(state, f.wt, OBJECTIVE_ID);
  fs.mkdirSync(path.dirname(location.filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(location.filePath, "{not json", { mode: 0o600 });
  const result = status.main(["--input", f.file("input.json"), "--state-root", state], depsFor(f.dir));
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "중단: CHECKPOINT_UNREADABLE\n");
});

// ---- CLI exit codes -----------------------------------------------------------------------------------------------
function runCli(args) {
  const child = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { code: child.status, stdout: child.stdout, stderr: child.stderr };
}

test("CLI 종료 코드: 입력 오류는 2, 성공은 0", () => {
  const f = fixture({ approved: [] });
  const input = f.file("input.json");
  const state = f.file("state");
  const bad = f.file("bad-input.json");
  fs.writeFileSync(bad, "{", { mode: 0o600 });

  const noArgs = runCli([]);
  assert.equal(noArgs.code, 2);
  assert.match(noArgs.stderr, /INPUT_REQUIRED/);

  const noState = runCli(["--input", input]);
  assert.equal(noState.code, 2);
  assert.match(noState.stderr, /STATE_ROOT_REQUIRED/);

  const relative = runCli(["--input", input, "--state-root", "relative/state"]);
  assert.equal(relative.code, 2);
  assert.match(relative.stderr, /STATE_ROOT_INVALID/);

  const broken = runCli(["--input", bad, "--state-root", state]);
  assert.equal(broken.code, 2);
  assert.match(broken.stderr, /INPUT_INVALID/);

  const unknown = runCli(["--input", input, "--state-root", state, "--bogus"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /ARGUMENT_UNKNOWN/);

  const jsonError = runCli(["--input", bad, "--state-root", state, "--json"]);
  assert.equal(jsonError.code, 2);
  assert.deepEqual(JSON.parse(jsonError.stdout), { status: "BLOCKED", code: "INPUT_INVALID" });

  const ok2 = runCli(["--input", input, "--state-root", state]);
  assert.equal(ok2.code, 0, ok2.stderr);
  const lines = ok2.stdout.trimEnd().split("\n");
  assert.match(lines[0], /^checkpoint: missing · 업무 3개 · /);
  assert.equal(lines.at(-2), status.FOOTER);
  assert.equal(lines.at(-1), status.NOT_CHECKED);
  assert.equal(lines.length, 1 + 3 + 2, "개수 줄, 업무별 한 줄, 고정 문장 두 줄");
});

// ---- No write: the State Root and the run-history root stay byte-for-byte the same --------------------------------
function snapshot(root) {
  if (!fs.existsSync(root)) return "ABSENT";
  const entries = [];
  const describe = (rel, full) => {
    const st = fs.lstatSync(full);
    if (st.isDirectory()) return { rel, kind: "dir", mode: st.mode, mtimeMs: st.mtimeMs };
    return { rel, kind: st.isSymbolicLink() ? "link" : "file", mode: st.mode, size: st.size, mtimeMs: st.mtimeMs,
      content: st.isFile() ? fs.readFileSync(full).toString("base64") : null };
  };
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      entries.push(describe(path.relative(root, full), full));
      if (fs.lstatSync(full).isDirectory()) walk(full);
    }
  };
  entries.push(describe(".", root));
  walk(root);
  return entries;
}

function historyRoot(f) {
  return path.join(f.dir, "xdg-state", "oh-my-ai");
}

test("없는 State Root는 만들지 않는다", () => {
  const f = fixture({ approved: [] });
  const absent = f.file("no-such-state");
  const result = status.main(["--input", f.file("input.json"), "--state-root", absent], depsFor(f.dir));
  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(absent), false);
});

// ---- Drift guards: the tool's copies of the file-name rules must match the files the real code writes -------------
test("드리프트: 실제 저장소가 쓴 체크포인트를 도구가 같은 경로에서 찾는다", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const computed = status.checkpointLocationFor(f.file("state"), f.wt, OBJECTIVE_ID);
  assert.equal(computed.filePath, f.checkpointFile(), "도구가 계산한 경로와 실제 저장 파일 경로가 같아야 함");
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  assert.equal(body.checkpoint, "present", "실제 체크포인트를 missing으로 보면 규칙이 어긋난 것");
});

test("드리프트: 실제 엔진이 쓴 실행 이력을 도구가 같은 경로에서 찾는다", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const written = [];
  const walk = dir => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.lstatSync(full).isDirectory()) walk(full);
      else if (/^execute-history-[0-9a-f]{64}\.json$/.test(name)) written.push(full);
    }
  };
  walk(path.join(f.dir, "xdg-state"));
  assert.equal(written.length, 1, "엔진이 쓴 실행 이력 파일이 하나 있어야 함");
  const anchor = resolveLedgerAnchor(f.wt);
  const computed = status.historyLocationFor(anchor, OBJECTIVE_ID, depsFor(f.dir).env);
  assert.equal(computed.filePath, written[0], "도구가 계산한 이력 경로가 실제 파일과 같아야 함");
});

// ---- End to end: state written by the real engine -----------------------------------------------------------------
test("실제 엔진 상태: A는 결과 대기, B·C는 Owner 승인 대기이고 아무것도 쓰지 않는다", async () => {
  const f = await pinned({});
  f.approve("A");
  const run = await f.call();
  assert.equal(run.status, "TASK_FINISHED", JSON.stringify(run));
  const state = f.file("state");
  const before = snapshot(state);
  const historyBefore = snapshot(historyRoot(f));

  const result = status.main(["--input", f.file("input.json"), "--state-root", state, "--json"], depsFor(f.dir));
  assert.equal(result.exitCode, 0, result.stdout);
  assert.equal(result.stdout.includes(TOKEN), false, "토큰이 출력에 없어야 함");
  const body = JSON.parse(result.stdout);
  assert.equal(body.checkpoint, "present");
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  // The engine recorded A as COMPLETED (runner finished, source not confirmed): rule 7 applies.
  assert.equal(JSON.parse(fs.readFileSync(f.attempt("A"), "utf8")).state, "COMPLETED");
  assert.deepEqual(byId.A, ["RESULT_WAIT", "SOURCE_NOT_DONE"]);
  assert.deepEqual(byId.B, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]);
  assert.deepEqual(byId.C, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]);
  assert.deepEqual(snapshot(state), before, "실행 전후 State Root가 같아야 함");
  assert.deepEqual(snapshot(historyRoot(f)), historyBefore, "실행 전후 실행 이력 폴더가 같아야 함");
});

test("실제 엔진 상태: 승인이 두 개면 AMBIGUOUS, 승인 뒤 HEAD가 바뀌면 STALE", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  f.approve("A", "B");
  f.input(value => value.approvals.push({ ...value.approvals.find(entry => entry.taskId === "B") }));
  let body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  assert.equal(body.tasks.find(task => task.taskId === "B").code, "OWNER_APPROVAL_AMBIGUOUS");

  f.approve("A", "B");
  git(f.wt, "commit", "--allow-empty", "-q", "-m", "next");
  body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  assert.equal(body.tasks.find(task => task.taskId === "B").code, "OWNER_APPROVAL_STALE");
});

test("실제 엔진 상태: 결과 대기 업무가 있으면 승인된 READY도 확인 안 됨", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  f.approve("A", "B");
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  const b = body.tasks.find(task => task.taskId === "B");
  assert.deepEqual([b.category, b.code], ["UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]);
  assert.match(b.reason, /A 업무/);
});

test("실제 엔진 상태: 실행 기록 파일을 바꾸면 손상으로 본다 (attemptId 불일치)", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const attemptFile = f.attempt("A");
  const record = JSON.parse(fs.readFileSync(attemptFile, "utf8"));
  fs.writeFileSync(attemptFile, JSON.stringify({ ...record, attemptId: "someone-else" }), { mode: 0o600 });
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  assert.deepEqual(body.tasks.find(task => task.taskId === "A").code, "ATTEMPT_RECORD_DAMAGED");
});

test("실제 엔진 상태: 실행 이력이 없어지면 기록이 있는 업무는 손상으로 본다", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const history = fs.readdirSync(path.join(f.dir, "xdg-state"), { recursive: true })
    .map(name => path.join(f.dir, "xdg-state", name))
    .find(file => /execute-history-[0-9a-f]{64}\.json$/.test(file));
  fs.rmSync(history);
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  assert.equal(body.tasks.find(task => task.taskId === "A").code, "ATTEMPT_RECORD_DAMAGED");
});

test("실제 엔진 상태: 실행 이력을 읽을 수 없으면 승인 업무를 확인 안 됨으로 둔다, 상태는 그대로", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const history = fs.readdirSync(path.join(f.dir, "xdg-state"), { recursive: true })
    .map(name => path.join(f.dir, "xdg-state", name))
    .find(file => /execute-history-[0-9a-f]{64}\.json$/.test(file));
  fs.writeFileSync(history, "{not json", { mode: 0o600 });
  const before = snapshot(historyRoot(f));
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  const b = body.tasks.find(task => task.taskId === "B");
  assert.deepEqual([b.category, b.code], ["UNVERIFIED", "RUN_HISTORY_UNREADABLE"]);
  assert.deepEqual(snapshot(historyRoot(f)), before, "읽기 실패도 파일을 바꾸면 안 됨");
});

test("실제 엔진 상태의 체크포인트 권한이 넓으면 고치지 않고 멈춘다", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const file = f.checkpointFile();
  fs.chmodSync(file, 0o644);
  const result = status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"], depsFor(f.dir));
  assert.equal(result.exitCode, 2);
  assert.deepEqual(JSON.parse(result.stdout), { status: "BLOCKED", code: "CHECKPOINT_UNREADABLE" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o644, "상태 도구가 권한을 바꾸면 안 됨");
});

// RPL-120 defect 1: an earlier task with no dependsOn is picked by the engine (step 2 reads it as []) and refused at
// dispatch (DEPENDENCY_UNKNOWN). The later READY task must not be shown as READY.
test("결함1 연쇄: 앞 업무의 dependsOn이 없으면 엔진이 그 업무에서 멈추므로 뒤 READY는 확인 안 됨이다", () => {
  const rows = status.classifyF4Tasks({
    items: [{ id: "A" }, { id: "B", dependsOn: [] }],
    inventory: [{ id: "A", status: "READY" }, { id: "B", status: "READY" }],
    approvals: [ap({ taskId: "A" }), ap({ taskId: "B" })],
    history: HISTORY_EMPTY,
    worktree: { real: WT, head: HEAD },
  });
  // A is the engine's pick and stops there, so B is blocked (not merely behind A).
  assert.deepEqual(rows.map(row => [row.category, row.code]), [["DEPENDENCY_WAIT", "DEPENDENCY_UNKNOWN"], ["UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]]);
});

// RPL-120 defect 2: engine step 1 calls inspect() for every task with an Attempt, DONE included. UNKNOWN and DISPATCHED
// without runnerStatus need recovery (RECOVERY_REQUIRED), so the engine stops before the later READY task.
function doneWithAttemptThenReady(record) {
  return status.classifyF4Tasks({
    items: [{ id: "A", dependsOn: [] }, { id: "B", dependsOn: [] }],
    inventory: [{ id: "A", status: "DONE" }, { id: "B", status: "READY" }],
    attempts: new Map([["A", { status: "ok", record: { taskId: "A", attemptId: "a1", ...record } }]]),
    approvals: [ap({ taskId: "B" })],
    history: { status: "ok", attempts: { A: "a1" } },
    worktree: { real: WT, head: HEAD },
  });
}

test("결함2 연쇄: 완료된 업무의 실행 기록이 UNKNOWN이면 엔진이 복구를 요구하므로 뒤 READY는 확인 안 됨이다", () => {
  const rows = doneWithAttemptThenReady({ state: "UNKNOWN" });
  assert.deepEqual(rows.map(row => row.category), ["DONE", "UNVERIFIED"], JSON.stringify(rows));
});

test("결함2 연쇄: 완료된 업무의 제출 기록(DISPATCHED, 실행 결과 없음)이면 뒤 READY는 확인 안 됨이다", () => {
  const rows = doneWithAttemptThenReady({ state: "DISPATCHED" });
  assert.deepEqual(rows.map(row => row.category), ["DONE", "UNVERIFIED"], JSON.stringify(rows));
});

// RPL-120 defect 3 (real engine): a missing prompt file makes the engine refuse before any Attempt. The status list
// must not show the first READY task as READY.
test("결함3 실제 엔진: 프롬프트 파일이 없으면 엔진은 PROMPT_UNREADABLE로 막고 도구도 준비됨으로 보지 않는다", async () => {
  const f = await pinned({});
  // Call 1 (no approval) stores the Checkpoint with A READY, so the status list has a READY row to judge.
  assert.equal((await f.call()).code, "OWNER_APPROVAL_REQUIRED");
  f.approve("A", "B", "C");
  fs.rmSync(path.join(f.dir, "prompt-A.txt"));
  const run = await f.call();
  assert.deepEqual([run.status, run.code, run.taskId], ["BLOCKED", "PROMPT_UNREADABLE", "A"], JSON.stringify(run));
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  const a = body.tasks.find(task => task.taskId === "A");
  assert.notEqual(a.category, "READY", JSON.stringify(a));
  assert.equal(a.code, "PROMPT_UNREADABLE");
});

// RPL-120 defect 4: the driver accepts TASK_ID /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/ (no colon, at most 64 characters).
// The status list must refuse the same IDs as INPUT_INVALID instead of showing them.
function invalidIdInput(id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rpl120-id-"));
  const input = path.join(dir, "input.json");
  fs.writeFileSync(input, JSON.stringify({ objective: { objectiveId: "RPL-120-ID", items: [{ id, dependsOn: [] }] },
    execution: { worktreePath: dir } }));
  return status.main(["--input", input, "--state-root", path.join(dir, "state"), "--json"], {});
}

test("결함4 업무 ID: 콜론이 든 ID는 엔진이 거부하므로 도구도 입력 오류로 거부한다", () => {
  const result = invalidIdInput("a:b");
  assert.equal(result.exitCode, 2, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), { status: "BLOCKED", code: "INPUT_INVALID" });
});

test("결함4 업무 ID: 65자 ID는 엔진이 거부하므로 도구도 입력 오류로 거부한다", () => {
  const result = invalidIdInput("x".repeat(65));
  assert.equal(result.exitCode, 2, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), { status: "BLOCKED", code: "INPUT_INVALID" });
});

test("드리프트: 업무 ID 규칙은 도구가 쓰는 엔진 모듈과 드라이버 소스(f4-e2e-driver.mjs)가 같다", () => {
  const driver = fs.readFileSync(fileURLToPath(new URL("./f4-e2e-driver.mjs", import.meta.url)), "utf8");
  assert.ok(driver.includes(`const TASK_ID = ${TASK_ID.toString()};`), "드라이버의 TASK_ID 줄이 엔진 모듈 규칙과 다름");
});

// RPL-120 defect 1 against the real engine: the engine picks A (missing dependsOn reads as []) and stops at dispatch.
// The status list must not show B as READY.
test("결함1 실제 엔진: 앞 업무의 dependsOn이 없으면 엔진은 멈추고 도구는 뒤 업무를 READY로 보지 않는다", async () => {
  const f = await pinned({});
  f.input(value => { delete value.objective.items[0].dependsOn; });
  f.approve("A", "B", "C");
  const run = await f.call();
  assert.equal(run.status, "STOPPED", JSON.stringify(run));
  assert.equal(run.code, "DEPENDENCY_UNKNOWN", JSON.stringify(run));
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  assert.deepEqual(byId.A, ["DEPENDENCY_WAIT", "DEPENDENCY_UNKNOWN"]);
  assert.deepEqual(byId.B, ["UNVERIFIED", "BLOCKED_BY_OTHER_TASK"]);
});

// RPL-120 F1 against the real engine: a present but malformed dependsOn on a later task makes the projection refuse the
// whole call (INVALID_CHECKPOINT_INPUT). Task A is prepared and approved, but must not be shown as READY.
test("결함5 실제 엔진: 뒤쪽 업무의 dependsOn 형식이 틀리면 엔진은 체크포인트 입력을 거부하므로 준비된 A도 READY가 아니다", async () => {
  const f = await pinned({});
  assert.equal((await f.call()).code, "OWNER_APPROVAL_REQUIRED");
  f.input(value => { value.objective.items[2].dependsOn = null; });
  f.approve("A", "B", "C");
  const run = await f.call();
  assert.deepEqual([run.status, run.code], ["STOPPED", "INVALID_CHECKPOINT_INPUT"], JSON.stringify(run));
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  assert.deepEqual(byId.A, ["UNVERIFIED", "INVALID_CHECKPOINT_INPUT"]);
});

// RPL-120 F2 against the real engine: a prompt inside the worktree is refused by the engine's input check (loadConfig),
// which the status list now runs too. The status list must not show A as READY.
test("결함6 실제 엔진: 프롬프트 파일이 작업 폴더 안에 있으면 엔진은 막고 도구도 준비됨으로 보지 않는다", async () => {
  const f = await pinned({});
  assert.equal((await f.call()).code, "OWNER_APPROVAL_REQUIRED");
  const inside = path.join(f.wt, "prompt-A.txt");
  fs.writeFileSync(inside, "prompt A");
  f.input(value => { value.execution.tasks.A.promptFile = inside; });
  f.approve("A", "B", "C");
  const run = await f.call();
  assert.deepEqual([run.status, run.code], ["BLOCKED", "EXECUTION_PATH_WRITABLE_BY_WRITER"], JSON.stringify(run));
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"],
    depsFor(f.dir)).stdout);
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  assert.notEqual(byId.A[0], "READY", JSON.stringify(byId));
  assert.deepEqual(byId.A, ["NOT_READY", "EXECUTION_PATH_WRITABLE_BY_WRITER"]);
});

// RPL-120 F4: the task-id rule also appears in the auto-continue engine module; all three copies must agree.
test("드리프트: 업무 ID 규칙은 자동 연속 모듈(f4-auto-continue.mjs)과도 같다", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("./lib/f4-auto-continue.mjs", import.meta.url)), "utf8");
  assert.ok(source.includes(`const TASK_ID = ${TASK_ID.toString()};`), "자동 연속 모듈의 TASK_ID 줄이 엔진 모듈 규칙과 다름");
});

// RPL-120 N1: an input refusal must not hide a stored record. A DONE or RESULT_WAIT task keeps its category; a task that
// is STARTING keeps "사람 확인 필요". The refusal still blocks every READY row.
test("N1 입력 오류가 있어도 완료된 업무는 DONE으로 남고, 다른 준비 업무는 READY가 아니다", () => {
  const rows = status.classifyF4Tasks({
    items: [{ id: "A", dependsOn: [] }, { id: "B", dependsOn: [] }],
    inventory: [{ id: "A", status: "DONE" }, { id: "B", status: "READY" }],
    approvals: [{ taskId: "B", revision: HEAD, worktreeReal: WT }],
    history: HISTORY_EMPTY,
    worktree: { real: WT, head: HEAD },
    inputProblems: new Map([["A", "PROMPT_UNREADABLE"]]),
  });
  assert.equal(rows[0].category, "DONE", JSON.stringify(rows));
  assert.notEqual(rows[1].category, "READY", JSON.stringify(rows));
});

test("N1 입력 오류가 있어도 실행 중(STARTING) 업무는 사람 확인 필요로 남고, 다른 준비 업무는 READY가 아니다", () => {
  const rows = status.classifyF4Tasks({
    items: [{ id: "A", dependsOn: [] }, { id: "B", dependsOn: [] }],
    inventory: [{ id: "A", status: "READY" }, { id: "B", status: "READY" }],
    attempts: new Map([["A", { status: "ok", record: { taskId: "A", attemptId: "a1", state: "STARTING" } }]]),
    approvals: [{ taskId: "B", revision: HEAD, worktreeReal: WT }],
    history: { status: "ok", attempts: { A: "a1" } },
    worktree: { real: WT, head: HEAD },
    inputProblems: new Map([["A", "EXECUTION_CODEX_INVALID"]]),
  });
  assert.deepEqual([rows[0].category, rows[0].code], ["NEEDS_PERSON", "RUNNING_OR_INTERRUPTED"], JSON.stringify(rows));
  assert.notEqual(rows[1].category, "READY", JSON.stringify(rows));
});

test("N1 실제 엔진: 결과 대기 업무의 프롬프트 파일을 지워도 결과 대기는 그대로 보인다", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  fs.rmSync(path.join(f.dir, "prompt-A.txt"));
  const body = JSON.parse(status.main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"], depsFor(f.dir)).stdout);
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  assert.deepEqual(byId.A, ["RESULT_WAIT", "SOURCE_NOT_DONE"], JSON.stringify(byId));
  assert.notEqual(byId.B[0], "READY", JSON.stringify(byId));
});
