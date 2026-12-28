#!/usr/bin/env node
// RPL-120: read-only F4 status list (scripts/lib/f4-status.mjs, scripts/f4-status.mjs). Covers every classification rule,
// damaged vs missing records, Checkpoint missing vs unreadable, CLI exit codes, that a run leaves the State Root
// byte-for-byte unchanged, and one end-to-end case whose state is written by the real engine (f4-execute-fixture.mjs).
// No network, no paid call, no real Codex: the fixture uses the fake Codex binary.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { fixture, pinned, TOKEN } from "./f4-execute-fixture.mjs";
import { checkpointLocationFor, classifyF4Tasks, FOOTER, main } from "./lib/f4-status.mjs";

const CLI = fileURLToPath(new URL("./f4-status.mjs", import.meta.url));
const OBJECTIVE_ID = "RPL-120-EXECUTE-FIXTURE";
const T = "T";
const D = "D";

// ---- Table: one rule per row, first matching rule wins -----------------------------------------------------------
const ok = record => ({ status: "ok", record: { taskId: T, ...record } });
const cases = [
  ["1 DONE 행은 손상된 기록보다 먼저", { inventory: [{ id: T, status: "DONE" }], attempt: { status: "damaged" } }, ["DONE", "DONE"]],
  ["2 손상된 실행 기록", { attempt: { status: "damaged" } }, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"]],
  ["3 Owner 승인 차단", { attempt: ok({ state: "BLOCKED", code: "OWNER_APPROVAL_REQUIRED" }) }, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]],
  ["3 승인 코드 형식이 어긋나면 차단으로 본다", { attempt: ok({ state: "BLOCKED", code: "OWNER_APPROVAL_bad code" }) }, ["STOPPED", "BLOCKED"]],
  ["8 승인이 아닌 차단 코드", { attempt: ok({ state: "BLOCKED", code: "RUNNER_LIMIT" }) }, ["STOPPED", "RUNNER_LIMIT"]],
  ["8 차단 코드 없음", { attempt: ok({ state: "BLOCKED" }) }, ["STOPPED", "BLOCKED"]],
  ["8 실패", { attempt: ok({ state: "FAILED", code: "RUNNER_EXIT" }) }, ["STOPPED", "RUNNER_EXIT"]],
  ["4 시작 기록만 있음", { attempt: ok({ state: "STARTING" }) }, ["NEEDS_PERSON", "RUNNING_OR_INTERRUPTED"]],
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
  ["12 목표 승인이 있음", { inventory: [{ id: T, status: "READY" }], goal: {}, approvals: [{ taskId: T }] }, ["OWNER_WAIT", "GOAL_APPROVAL_NOT_CHECKED"]],
  ["13 READY, 승인 없음", { inventory: [{ id: T, status: "READY" }] }, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]],
  ["13 다른 업무의 승인만 있음", { inventory: [{ id: T, status: "READY" }], approvals: [{ taskId: D }] }, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]],
  ["14 READY, 승인 있음", { inventory: [{ id: T, status: "READY" }], approvals: [{ taskId: T }] }, ["READY", "READY"]],
];

function classifyOne(spec) {
  const item = spec.item ?? { id: T, dependsOn: [] };
  const attempts = new Map(spec.attempt === undefined ? [] : [[T, spec.attempt]]);
  const [row] = classifyF4Tasks({
    items: [item],
    inventory: spec.inventory ?? [{ id: T, status: "READY" }],
    attempts,
    approvals: spec.approvals ?? [],
    goalApproval: spec.goal,
  });
  return [row.category, row.code];
}

test("분류 규칙표: 첫 번째로 맞는 규칙이 이긴다", () => {
  for (const [label, spec, expected] of cases) {
    assert.deepEqual(classifyOne(spec), expected, label);
  }
});

test("분류: 입력 순서를 유지하고, 행 하나당 결과 하나를 낸다", () => {
  const rows = classifyF4Tasks({
    items: [{ id: "B", dependsOn: [] }, { id: "A", dependsOn: [] }],
    inventory: [{ id: "A", status: "DONE" }],
    attempts: new Map(),
  });
  assert.deepEqual(rows.map(row => row.taskId), ["B", "A"]);
  assert.deepEqual(rows[1].category, "DONE");
});

// ---- Real files: damaged vs missing ------------------------------------------------------------------------------
test("손상된 Attempt 파일과 없는 파일을 구분한다 (실제 파일)", () => {
  const f = fixture({ approved: [] });
  const state = f.file("state");
  fs.mkdirSync(path.join(state, "f4-continue"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(state, "f4-continue", "attempt-A.json"), "{broken", { mode: 0o600 });
  fs.writeFileSync(path.join(state, "f4-continue", "attempt-B.json"),
    JSON.stringify({ taskId: "X", state: "STARTING" }), { mode: 0o600 });
  // attempt-C.json is absent: a missing record is not damage.
  const result = main(["--input", f.file("input.json"), "--state-root", state, "--json"]);
  assert.equal(result.exitCode, 0, result.stdout);
  const body = JSON.parse(result.stdout);
  assert.equal(body.checkpoint, "missing");
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  assert.deepEqual(byId.A, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"], "JSON이 깨진 파일");
  assert.deepEqual(byId.B, ["NEEDS_PERSON", "ATTEMPT_RECORD_DAMAGED"], "taskId가 맞지 않는 파일");
  assert.deepEqual(byId.C, ["NOT_READY", "NOT_OBSERVED"], "없는 파일은 손상이 아님");
});

// ---- Checkpoint missing vs unreadable ----------------------------------------------------------------------------
test("체크포인트가 없으면 missing으로 보이고 성공한다", () => {
  const f = fixture({ approved: [] });
  const result = main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"]);
  assert.equal(result.exitCode, 0);
  const body = JSON.parse(result.stdout);
  assert.equal(body.checkpoint, "missing");
  assert.ok(body.tasks.every(task => task.category === "NOT_READY" && task.code === "NOT_OBSERVED"));
  assert.equal(fs.existsSync(path.join(f.file("state"), "repositories")), false, "없는 기록 폴더를 만들지 않는다");
});

test("체크포인트 파일이 깨졌으면 빈 목록이 아니라 CHECKPOINT_UNREADABLE로 멈춘다", () => {
  const f = fixture({ approved: [] });
  const state = f.file("state");
  const location = checkpointLocationFor(state, f.wt, OBJECTIVE_ID);
  fs.mkdirSync(path.dirname(location.filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(location.filePath, "{not json", { mode: 0o600 });
  const result = main(["--input", f.file("input.json"), "--state-root", state]);
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "중단: CHECKPOINT_UNREADABLE\n");
});

// ---- CLI exit codes ----------------------------------------------------------------------------------------------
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

  const ok = runCli(["--input", input, "--state-root", state]);
  assert.equal(ok.code, 0, ok.stderr);
  const lines = ok.stdout.trimEnd().split("\n");
  assert.match(lines[0], /^checkpoint: missing · 업무 3개 · /);
  assert.equal(lines.at(-1), FOOTER);
  assert.equal(lines.length, 1 + 3 + 1, "개수 줄, 업무별 한 줄, 고정 문장");
});

// ---- No write: the State Root stays byte-for-byte the same ---------------------------------------------------------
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

test("없는 State Root는 만들지 않고, 기존 State Root는 실행 전후가 같다", () => {
  const f = fixture({ approved: [] });
  const absent = f.file("no-such-state");
  const result = main(["--input", f.file("input.json"), "--state-root", absent]);
  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(absent), false);
});

// ---- End to end: state written by the real engine -----------------------------------------------------------------
test("실제 엔진이 만든 상태: A는 결과 대기, B·C는 Owner 승인 대기, 아무것도 쓰지 않는다", async () => {
  const f = await pinned({});
  f.approve("A");
  const run = await f.call();
  assert.equal(run.status, "TASK_FINISHED", JSON.stringify(run));
  const state = f.file("state");
  const before = snapshot(state);

  const result = main(["--input", f.file("input.json"), "--state-root", state, "--json"]);
  assert.equal(result.exitCode, 0, result.stdout);
  assert.equal(result.stdout.includes(TOKEN), false, "토큰이 출력에 없어야 함");
  const body = JSON.parse(result.stdout);
  assert.equal(body.checkpoint, "present");
  const byId = Object.fromEntries(body.tasks.map(task => [task.taskId, [task.category, task.code]]));
  // The engine recorded A as COMPLETED (runner finished, source not confirmed), so rule 7 applies, not rule 6.
  assert.equal(JSON.parse(fs.readFileSync(f.attempt("A"), "utf8")).state, "COMPLETED");
  assert.deepEqual(byId.A, ["RESULT_WAIT", "SOURCE_NOT_DONE"]);
  assert.deepEqual(byId.B, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]);
  assert.deepEqual(byId.C, ["OWNER_WAIT", "OWNER_APPROVAL_REQUIRED"]);
  assert.deepEqual(snapshot(state), before, "실행 전후 State Root가 같아야 함");
});

// Drift guard (RPL-120): the tool's copy of the checkpoint path rule must find the file the REAL store/engine wrote.
test("드리프트: 실제 저장소가 쓴 체크포인트를 도구가 같은 경로에서 찾는다", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const state = f.file("state");
  const realFile = f.checkpointFile();
  const computed = checkpointLocationFor(state, f.wt, OBJECTIVE_ID);
  assert.equal(computed.filePath, realFile, "도구가 계산한 경로와 실제 저장 파일 경로가 같아야 함");
  assert.ok(fs.existsSync(computed.filePath));
  const body = JSON.parse(main(["--input", f.file("input.json"), "--state-root", state, "--json"]).stdout);
  assert.equal(body.checkpoint, "present", "실제 체크포인트를 missing으로 보면 규칙이 어긋난 것");
});

test("실제 엔진 상태의 체크포인트 권한이 넓으면 고치지 않고 멈춘다", async () => {
  const f = await pinned({});
  f.approve("A");
  assert.equal((await f.call()).status, "TASK_FINISHED");
  const file = f.checkpointFile();
  fs.chmodSync(file, 0o644);
  const result = main(["--input", f.file("input.json"), "--state-root", f.file("state"), "--json"]);
  assert.equal(result.exitCode, 2);
  assert.deepEqual(JSON.parse(result.stdout), { status: "BLOCKED", code: "CHECKPOINT_UNREADABLE" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o644, "상태 도구가 권한을 바꾸면 안 됨");
});
