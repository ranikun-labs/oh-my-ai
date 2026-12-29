#!/usr/bin/env node
// RPL-229: one Host-verified Owner approval for a goal of independent tasks. Same fixture as test-f4-execute-wiring.mjs:
// real driver, engine, stores, runner and git; fake Codex, Jira, GitHub and Host. Every case counts Codex `exec` spawns.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { exitCodeOf } from "./f4-e2e-driver.mjs";
import { childResult, depsFor, git, NODE, pinned, readJson, until, writeJson } from "./f4-execute-fixture.mjs";
import { buildCodexExecArgs } from "./lib/cross-runtime-codex-exec.mjs";
import { CAPABILITIES_FILE } from "./lib/model-policy.mjs";
import { budgetProblem, createGoalApprovalGate, GOAL_ACTIONS, GOAL_APPROVAL_SCHEMA, goalApprovalDigest, goalEnvironmentDigest, goalItemsDigest, isSharedImpactPath,
  pathsOverlap, promptDigest } from "./lib/f4-goal-approval.mjs";

const HOUR = 3_600_000;
const EDITS = { A: ["src/a/new.txt"], B: ["src/b/new.txt"], C: ["src/c/new.txt"] };
const at = offset => new Date(Date.now() + offset).toISOString();

// Tasks A, B, C, each with its own worktree and branch. No Jira comment approves anything.
async function goalFixture({ dependsOn = {}, edits = EDITS, change = () => {}, prepare = () => {}, host = {} } = {}) {
  const f = await pinned({ approved: [], dependsOn });
  fs.mkdirSync(f.file("tasks"));
  const cwd = id => f.file(`tasks/${id}`);
  prepare(f);
  for (const id of ["A", "B", "C"]) git(f.repo, "worktree", "add", "-q", "-b", `feat/${id}`, cwd(id));
  f.control({ scenario: "ok", edits });
  const input = readJson(f.file("input.json"));
  const { configuredExecutablePath, model, effort, timeoutMs, usageCeilingPercent } = input.execution.codex;
  const { env } = depsFor(f.dir);
  const record = { approval_schema_version: GOAL_APPROVAL_SCHEMA, approval_ref: "goal-approval-1", approval_artifact_version: 1,
    approval_status: "active", approval_type: "execution_scope", approved_actions: [...GOAL_ACTIONS], approved_by: "host-owner",
    approved_at: at(-HOUR), expires_at: at(HOUR),
    approved_scope: { objective_id: input.objective.objectiveId, scope_revision: input.objective.scopeRevision,
      items_sha256: goalItemsDigest(input.objective.items), repository: "acme/app",
      runtime: { configuredExecutablePath, model, effort, timeoutMs, usageCeilingPercent },
      environment_sha256: goalEnvironmentDigest({ env, executable: NODE }),
      limits: { max_runs: 3, max_total_tokens: null, max_concurrent_writers: 1 },
      tasks: ["A", "B", "C"].map(id => ({ task_id: id, worktree_path: cwd(id), branch: `feat/${id}`,
        base_revision: git(cwd(id), "rev-parse", "HEAD"), paths: [`src/${id.toLowerCase()}/`], prompt_sha256: promptDigest(`prompt ${id}`),
        independent_of: ["A", "B", "C"].filter(other => other !== id) })) } };
  // Writes the approval and, as the Owner would at the Host, approves exactly this content.
  f.approveGoal = (edit = () => {}, hostChange = host) => {
    edit(record);
    f.input(value => { delete value.approvals; value.goalApproval = record; });
    writeJson(f.file("host.json"), { digest: goalApprovalDigest(record), ...hostChange });
  };
  f.record = record;
  f.cwd = cwd;
  f.head = id => git(cwd(id), "rev-parse", "HEAD");
  f.task = id => record.approved_scope.tasks.find(task => task.task_id === id);
  f.goalDir = () => path.join(f.file("state/f4-goals"), goalApprovalDigest(record));
  f.approveGoal(value => change(value, f));
  return f;
}
const summary = r => [r.status, r.code, r.runnerCalls];
const task = (record, id) => record.approved_scope.tasks.find(entry => entry.task_id === id);

test("승인 1회로 독립 업무 A → B → C를 차례로 실행하고, DONE은 출처 확인 뒤에만 된다", async () => {
  const f = await goalFixture();
  const base = f.head("A");
  const r = await f.call();
  assert.deepEqual(summary(r), ["EXECUTION_VERIFIED", "AWAITING_SOURCE_COMPLETION", 3], JSON.stringify(r));
  assert.deepEqual(r.steps.map(step => [step.taskId, step.code]), [["A", "NEXT_TASK_ALLOWED"], ["B", "NEXT_TASK_ALLOWED"],
    ["C", "NEXT_TASK_ALLOWED"], [null, "AWAITING_SOURCE_COMPLETION"]]);
  assert.equal(f.spawns(), 3);
  assert.equal(exitCodeOf(r), 0);
  for (const id of ["A", "B", "C"]) {
    assert.equal(git(f.cwd(id), "rev-parse", "HEAD^"), base, "각 업무는 승인된 시작 커밋 위의 커밋 1개다");
    const saved = readJson(path.join(f.goalDir(), `execution-${id}.json`));
    assert.deepEqual([saved.state, saved.commit, saved.paths], ["EXECUTION_VERIFIED", f.head(id), EDITS[id]]);
  }
  assert.equal(git(f.wt, "rev-parse", "HEAD"), base, "관리용 폴더는 바뀌지 않는다");
  assert.ok(f.checkpoint().inventory.every(row => row.status !== "DONE"));
  assert.equal(fs.readFileSync(f.checkpointFile(), "utf8").includes("EXECUTION_VERIFIED"), false);

  const again = await f.call();
  assert.deepEqual(summary(again), ["EXECUTION_VERIFIED", "AWAITING_SOURCE_COMPLETION", 0], "같은 업무를 다시 실행하지 않는다");
  f.board("A", { done: true });
  assert.deepEqual((await f.call()).awaiting, ["B", "C"]);
  assert.deepEqual(f.checkpoint().inventory.filter(row => row.status === "DONE").map(row => row.id), ["A"]);
  f.board("B", { done: true });
  f.board("C", { done: true });
  assert.equal((await f.call()).status, "GOAL_DONE");
  assert.equal(f.spawns(), 3);
});

test("Host가 Owner를 확인하지 못하면 시작하지 않는다", async () => {
  const f = await goalFixture();
  const none = await f.call([], { verifyOwnerApproval: undefined });
  assert.deepEqual(summary(none), ["BLOCKED", "OWNER_IDENTITY_UNVERIFIED", 0], "CLI처럼 Host 연결이 없음");
  for (const [name, host] of Object.entries({
    "검증 안 됨": { change: { verified: false } }, "참처럼 보이는 문자열": { change: { verified: "true" } },
    "다른 사람": { change: { owner_id: "someone-else" } }, "다른 내용": { digest: "0".repeat(64) },
    "다른 버전": { change: { approval_artifact_version: 2 } }, "다른 목표": { change: { objective_id: "OTHER" } },
    "다른 범위": { change: { scope_revision: "other" } }, "다른 만료": { change: { expires_at: at(2 * HOUR) } },
    "다른 승인 번호": { change: { approval_ref: "goal-approval-2" } }, "다른 종류": { change: { binding_kind: "other" } },
    "상태 모름": { change: { status: "unknown" } }, "Host 오류": { fail: true },
  })) {
    f.approveGoal(undefined, host);
    assert.equal((await f.call()).code, "OWNER_IDENTITY_UNVERIFIED", name);
  }
  for (const status of ["revoked", "superseded"]) {
    f.approveGoal(undefined, { change: { status } });
    assert.equal((await f.call()).code, "GOAL_APPROVAL_REVOKED", status);
  }
  assert.equal(f.spawns(), 0);
});

test("Jira 댓글은 목표 승인이 아니고, 목표 승인과 건별 승인은 섞을 수 없다", async () => {
  const f = await goalFixture();
  for (const id of ["A", "B", "C"]) f.board(id, { approved: true });
  assert.equal((await f.call([], { verifyOwnerApproval: undefined })).code, "OWNER_IDENTITY_UNVERIFIED");
  f.input(value => { value.approvals = []; });
  assert.equal((await f.call()).code, "GOAL_AND_TASK_APPROVAL_MIXED");
  f.input(value => { delete value.approvals; });
  assert.equal((await f.call(["--retry", "A"])).code, "GOAL_AND_TASK_APPROVAL_MIXED");
  f.input(value => { value.goalApproval = null; });
  assert.equal((await f.call()).code, "GOAL_APPROVAL_REQUIRED");
  assert.equal(f.spawns(), 0);
});

test("승인 내용이 실제 실행 조건과 하나라도 다르면 Host가 확인해도 시작하지 않는다", async () => {
  const f = await goalFixture();
  const original = structuredClone(f.record);
  const scope = value => value.approved_scope;
  for (const [code, edits] of Object.entries({
    GOAL_APPROVAL_INVALID: [v => { v.extra = 1; }, v => { delete v.approval_ref; }, v => { v.approval_artifact_version = 0; },
      v => { v.approval_type = "merge"; }, v => { v.approved_at = at(HOUR / 2); }, v => { v.expires_at = "tomorrow"; },
      v => { scope(v).tasks = []; }, v => { task(v, "A").paths = ["../"]; }, v => { task(v, "A").paths = []; },
      v => { task(v, "A").depends = []; }, v => { scope(v).limits.max_runs = 0; }, v => { scope(v).limits.max_total_tokens = "many"; }],
    GOAL_APPROVAL_NOT_ACTIVE: [v => { v.approval_status = "revoked"; }],
    GOAL_ACTIONS_NOT_ALLOWED: [v => { v.approved_actions.push("action.git.push"); }, v => { v.approved_actions = []; }],
    GOAL_CONCURRENCY_NOT_ALLOWED: [v => { scope(v).limits.max_concurrent_writers = 2; }],
    GOAL_APPROVAL_EXPIRED: [v => { v.approved_at = at(-2 * HOUR); v.expires_at = at(-HOUR); }],
    GOAL_SCOPE_MISMATCH: [v => { scope(v).objective_id = "OTHER"; }, v => { scope(v).scope_revision = "other"; },
      v => { scope(v).repository = "acme/other"; }, v => { task(v, "A").branch = "feat/other"; }],
    GOAL_RUNTIME_CHANGED: [v => { scope(v).runtime.model = "other"; }, v => { scope(v).runtime.timeoutMs += 1; },
      v => { scope(v).environment_sha256 = "0".repeat(64); }],
    GOAL_PROMPT_CHANGED: [v => { task(v, "B").prompt_sha256 = "0".repeat(64); }],
    GOAL_WORKTREE_INVALID: [v => { task(v, "B").worktree_path = f.file("missing"); }],
    GOAL_WORKTREE_SHARED: [v => { task(v, "B").worktree_path = task(v, "A").worktree_path; },
      v => { task(v, "B").worktree_path = path.join(task(v, "A").worktree_path, "src"); }, v => { task(v, "A").worktree_path = f.wt; }],
  })) {
    for (const edit of edits) {
      f.approveGoal(value => { for (const key of Object.keys(value)) delete value[key]; Object.assign(value, structuredClone(original)); edit(value); });
      const r = await f.call();
      assert.deepEqual(summary(r), ["BLOCKED", code, 0], `${edit} ${JSON.stringify(r)}`);
    }
  }
  assert.equal(f.spawns(), 0);
});

test("승인 뒤 프롬프트·모델 정책·Codex 설정이 바뀌면 멈춘다", async () => {
  const f = await goalFixture();
  fs.writeFileSync(f.file("prompt-A.txt"), "something else");
  assert.equal((await f.call()).code, "GOAL_PROMPT_CHANGED");
  fs.writeFileSync(f.file("prompt-A.txt"), "prompt A");
  fs.writeFileSync(f.file("codex-home/config.toml"), "sandbox_mode = \"danger-full-access\"\n");
  const r = await f.call();
  assert.equal(r.code, "GOAL_RUNTIME_CHANGED");
  assert.match(r.observedEnvironmentSha256, /^[0-9a-f]{64}$/);
  fs.rmSync(f.file("codex-home/config.toml"));
  fs.appendFileSync(f.file("config/oh-my-ai/model-policy.json"), " ");
  assert.equal((await f.call()).code, "GOAL_RUNTIME_CHANGED");
  assert.equal(f.spawns(), 0);
});

// RPL-120: 모드는 모델·강도와 같은 자리(approved_scope.runtime)에서 승인된다. 생략은 standard이고 기존 승인 해시가 그대로다.
test("승인된 모드로만 실행하고, 승인 뒤 모드가 바뀌면 멈춘다", async () => {
  const fastOnly = f => {
    for (const name of ["config/oh-my-ai/model-policy.json", `config/oh-my-ai/${CAPABILITIES_FILE}`]) {
      const text = fs.readFileSync(f.file(name), "utf8");
      writeJson(f.file(name), JSON.parse(text.replaceAll('"standard":true', '"standard":false').replaceAll('"fast":false', '"fast":true')
        .replaceAll('"mode":"standard"', '"mode":"fast"').replaceAll('["standard"]', '["standard","fast"]')));
    }
  };
  const f = await goalFixture({ prepare: fastOnly, change: v => { v.approved_scope.limits.max_runs = 1; } });
  const setMode = mode => f.input(value => { value.execution.codex.modelMode = mode; });
  setMode("fast");
  assert.equal((await f.call()).code, "GOAL_RUNTIME_CHANGED", "승인은 모드를 적지 않아 standard다");
  setMode("turbo");
  assert.equal((await f.call()).code, "EXECUTION_CODEX_INVALID");
  f.approveGoal(v => { v.approved_scope.runtime.modelMode = "turbo"; });
  setMode("fast");
  assert.equal((await f.call()).code, "GOAL_APPROVAL_INVALID");
  f.approveGoal(v => { v.approved_scope.runtime.modelMode = "fast"; });
  setMode("standard");
  assert.equal((await f.call()).code, "GOAL_RUNTIME_CHANGED");
  f.input(value => { delete value.execution.codex.modelMode; });
  assert.equal((await f.call()).code, "GOAL_RUNTIME_CHANGED");
  assert.equal(f.spawns(), 0);
  setMode("fast");
  const r = await f.call();
  assert.equal(f.spawns(), 1, JSON.stringify(r));
  const { argv } = readJson(f.file("record.json"));
  assert.equal(argv[argv.indexOf("--service-tier") + 1], "fast");
});

test("의존 업무는 목표 승인으로 실행하지 않는다. 선행이 DONE이어도 건별 승인이 필요하다", async () => {
  const f = await goalFixture({ dependsOn: { B: ["A"], C: ["A"] } });
  const r = await f.call();
  assert.deepEqual([...summary(r), r.awaiting], ["STOPPED", "DEPENDS_ON_UNFINISHED", 1, ["A"]], JSON.stringify(r));
  f.board("A", { done: true });
  assert.equal((await f.call()).code, "DEPENDENT_NEEDS_TASK_APPROVAL");
  assert.equal(f.spawns(), 1);
});

test("영향이 없다고 확인되지 않으면 다음 업무를 시작하지 않는다", async () => {
  const cases = [
    ["INDEPENDENCE_UNKNOWN", { change: v => { task(v, "B").independent_of = ["C"]; } }],
    ["PATHS_OVERLAP", { change: v => { task(v, "B").paths = ["src/"]; } }],
    ["PATHS_OVERLAP", { change: v => { task(v, "B").paths = ["SRC/A/other.txt"]; } }],
    ["SHARED_FILES_CHANGED", { edits: { ...EDITS, A: ["src/a/package.json"] } }],
  ];
  for (const [code, options] of cases) {
    const f = await goalFixture(options);
    const r = await f.call();
    assert.deepEqual([...summary(r), r.taskId, r.priorTaskId], ["STOPPED", code, 1, "B", "A"], JSON.stringify(r));
    assert.equal(f.spawns(), 1);
    assert.equal(fs.existsSync(f.attempt("B")), false);
  }
});

test("A 실행 뒤 A나 B의 폴더에 다른 커밋이 생기면 B를 시작하지 않는다", async () => {
  for (const [id, code] of [["A", "FOREIGN_COMMIT"], ["B", "FOREIGN_COMMIT"]]) {
    const f = await goalFixture({ change: v => { v.approved_scope.limits.max_runs = 1; } });
    assert.equal((await f.call()).code, "BUDGET_EXCEEDED");
    git(f.cwd(id), "commit", "-q", "--allow-empty", "-m", "outside");
    assert.deepEqual(summary(await f.call()), ["STOPPED", code, 0], id);
    assert.equal(f.spawns(), 1);
  }
  const branch = await goalFixture();
  git(branch.cwd("A"), "checkout", "-q", "-b", "other");
  assert.equal((await branch.call()).code, "GOAL_BRANCH_MISMATCH");
  const clone = await goalFixture({ prepare: f => { git(f.dir, "clone", "-q", f.repo, f.file("clone")); },
    change: (v, f) => { git(f.file("clone"), "checkout", "-q", "-b", "feat/A"); task(v, "A").worktree_path = f.file("clone"); } });
  assert.equal((await clone.call()).code, "GOAL_WORKTREE_INVALID", "다른 저장소 복제본은 Writer 잠금을 피하므로 거부한다");
  assert.equal(branch.spawns() + clone.spawns(), 0);
});

test("실행 중 외부 커밋이 끼면 커밋하지 않고 목표를 중단한다", async () => {
  const f = await goalFixture();
  f.control({ scenario: "edit_in_scope", edits: {} });
  f.approveGoal(v => { task(v, "A").paths = ["src/"]; });
  const r = await f.call();
  assert.deepEqual(summary(r), ["STOPPED", "FOREIGN_COMMIT", 1], JSON.stringify(r));
  assert.deepEqual([(await f.call()).code, (await f.call()).haltCode], ["GOAL_HALTED", "FOREIGN_COMMIT"]);
  assert.equal(f.spawns(), 1);
});

test("실행 중 승인이 철회되면 커밋하지 않고, 다시 활성으로 보여도 이어 가지 않는다", async () => {
  const f = await goalFixture({ host: { revokeAfterSpawns: 1 } });
  const base = f.head("A");
  const r = await f.call();
  assert.deepEqual(summary(r), ["STOPPED", "GOAL_APPROVAL_REVOKED", 1], JSON.stringify(r));
  assert.equal(f.head("A"), base, "철회 뒤에는 커밋이 없다");
  f.approveGoal(undefined, {});
  assert.equal((await f.call()).code, "GOAL_HALTED");
  assert.equal(f.spawns(), 1);
});

test("A와 B 사이에 승인이 철회되면 B를 시작하지 않는다", async () => {
  const f = await goalFixture({ change: v => { v.approved_scope.limits.max_runs = 1; } });
  await f.call();
  f.approveGoal(undefined, { change: { status: "revoked" } });
  assert.deepEqual(summary(await f.call()), ["BLOCKED", "GOAL_APPROVAL_REVOKED", 0]);
  assert.equal(f.spawns(), 1);
});

test("범위 밖 변경·변경 없음·실패는 실행 확인이 아니며 다음 업무로 가지 않는다", async () => {
  for (const [name, control] of Object.entries({
    outside: { scenario: "ok", edits: { ...EDITS, A: ["src/b/stolen.txt"] } },
    nothing: { scenario: "ok", edits: { B: EDITS.B } }, failed: { scenario: "failed", edits: EDITS } })) {
    const f = await goalFixture();
    f.control(control);
    const r = await f.call();
    assert.deepEqual([r.status, r.runnerCalls, f.spawns()], ["STOPPED", 1, 1], `${name} ${JSON.stringify(r)}`);
    if (name === "nothing") assert.equal(r.code, "NO_CHANGES");
    assert.equal(fs.existsSync(path.join(f.goalDir(), "execution-A.json")), false, name);
    assert.equal((await f.call()).code, "GOAL_HALTED", name);
  }
});

test("보호 파일이 범위에 있거나 새로 생기면 목표 승인으로 처리하지 않는다", async () => {
  const listed = await goalFixture({ prepare: f => {
    fs.mkdirSync(path.join(f.repo, "src/b"), { recursive: true });
    fs.writeFileSync(path.join(f.repo, "src/b/auth-rule.txt"), "x\n");
    git(f.repo, "add", "-A");
    git(f.repo, "commit", "-q", "-m", "protected");
  } });
  const r = await listed.call();
  assert.deepEqual([...summary(r), r.taskId, r.path], ["BLOCKED", "GOAL_PROTECTED_PATH", 0, "B", "src/b/auth-rule.txt"], "뒤 업무에만 있어도 처음부터 거부");
  const named = await goalFixture({ change: v => { task(v, "C").paths = ["config/review-policy.json"]; } });
  assert.equal((await named.call()).code, "GOAL_PROTECTED_PATH");
  const created = await goalFixture({ edits: { ...EDITS, A: ["src/a/secret-loader.txt"] } });
  const base = created.head("A");
  const late = await created.call();
  assert.deepEqual(summary(late), ["STOPPED", "GOAL_PROTECTED_PATH", 1], JSON.stringify(late));
  assert.equal(created.head("A"), base, "커밋 전에 막는다");
  assert.deepEqual([listed.spawns(), named.spawns(), created.spawns()], [0, 0, 1]);
});

test("실행 횟수·토큰·남은 시간 한도를 넘기면 시작하지 않는다", async () => {
  for (const [change, calls, code] of [
    [v => { v.approved_scope.limits.max_runs = 2; }, 2, "BUDGET_EXCEEDED"],
    [v => { v.approved_scope.limits.max_total_tokens = 12; }, 1, "BUDGET_EXCEEDED"],
    [v => { v.approved_scope.limits.max_total_tokens = 13; }, 2, "BUDGET_EXCEEDED"],
    [v => { v.expires_at = at(30_000); }, 0, "GOAL_TIME_INSUFFICIENT"],
  ]) {
    const f = await goalFixture({ change });
    const r = await f.call();
    assert.deepEqual([r.status, r.code, f.spawns()], ["STOPPED", code, calls], JSON.stringify(r));
  }
  const record = { expires_at: at(HOUR), approved_scope: { runtime: { timeoutMs: 1 }, limits: { max_runs: 5, max_total_tokens: 100 } } };
  assert.equal(budgetProblem(record, { runs: 1, tokens: null }), "BUDGET_UNKNOWN");
});

test("동시에 하나만: 다른 상태 폴더로 겹쳐 불러도 Writer는 하나다", async () => {
  const f = await goalFixture();
  f.control({ scenario: "hang", edits: EDITS });
  const child = f.child();
  const finished = childResult(child).catch(() => null);
  try {
    await until(() => f.spawns() === 1, "first Writer");
    fs.mkdirSync(f.file("state2"), { mode: 0o700 });
    f.input(value => { value.stateRoot = f.file("state2"); delete value.execution.stateBinding; });
    const first = await f.call();
    f.input(value => { value.execution.stateBinding = first.observedStateBinding; });
    const second = await f.call();
    assert.deepEqual([second.code, second.holder?.pid], ["EXECUTE_ALREADY_RUNNING", child.pid], JSON.stringify(second));
    assert.equal(f.spawns(), 1);
  } finally {
    child.kill("SIGKILL");
    await finished;
  }
});

test("실행 직후 기록 전에 죽었거나 기록이 손상되면 이어 가지 않는다", async () => {
  const change = v => { v.approved_scope.limits.max_runs = 1; };
  const lost = await goalFixture({ change });
  await lost.call();
  fs.rmSync(path.join(lost.goalDir(), "execution-A.json"));
  assert.equal((await lost.call()).code, "COMPLETION_NOT_CONFIRMED_BY_SOURCE");
  const broken = await goalFixture({ change });
  await broken.call();
  fs.writeFileSync(path.join(broken.goalDir(), "execution-A.json"), "{");
  assert.equal((await broken.call()).code, "GOAL_STATE_UNREADABLE");
  const swapped = await goalFixture({ change });
  await swapped.call();
  const file = path.join(swapped.goalDir(), "execution-A.json");
  writeJson(file, { ...readJson(file), attemptId: "another-attempt" });
  assert.equal((await swapped.call()).code, "GOAL_STATE_UNREADABLE");
  assert.equal(lost.spawns() + broken.spawns() + swapped.spawns(), 3);
});

test("확인되지 않은 실행이 남아 있으면 출처·승인 버전·기록 손실과 관계없이 다음 업무로 가지 않는다", async () => {
  const failedA = async () => {
    const f = await goalFixture();
    f.control({ scenario: "failed", edits: EDITS });
    assert.equal((await f.call()).code, "RUNNER_FAILED");
    f.control({ scenario: "ok", edits: EDITS });
    f.board("A", { jiraOnlyDone: true });
    return f;
  };
  const stops = async (f, name) => {
    const r = await f.call();
    assert.deepEqual([...summary(r), r.taskId], ["STOPPED", "PRIOR_RUN_UNPROVEN", 0, "A"], `${name} ${JSON.stringify(r)}`);
    assert.equal(f.spawns(), 1, name);
  };
  const version = await failedA();
  version.approveGoal(v => { v.approval_artifact_version = 2; });
  await stops(version, "새 승인 버전");
  version.approveGoal(v => { v.approval_artifact_version = 3; v.approved_scope.tasks.shift();
    for (const entry of v.approved_scope.tasks) entry.independent_of = entry.independent_of.filter(id => id !== "A"); });
  await stops(version, "A를 뺀 승인");
  const lost = await failedA();
  fs.rmSync(path.join(lost.goalDir(), "halt.json"));
  await stops(lost, "중단 기록이 없는 같은 승인");
});

test("사용량 기록이 실패해도 중단 기록은 남는다", async () => {
  const f = await goalFixture();
  f.control({ scenario: "failed", edits: EDITS, hook: "block-usage" });
  assert.equal((await f.call()).code, "RUNNER_FAILED");
  assert.equal(readJson(path.join(f.goalDir(), "halt.json")).code, "RUNNER_FAILED");
});

test("변경 파일이 많아도 스스로 남긴 실행 기록을 읽는다", async () => {
  const f = await goalFixture({ edits: { ...EDITS, A: Array.from({ length: 257 }, (_, i) => `src/a/f${i}.txt`) } });
  assert.deepEqual(summary(await f.call()), ["EXECUTION_VERIFIED", "AWAITING_SOURCE_COMPLETION", 3]);
});

test("승인 뒤 업무의 의존 관계나 Jira 번호가 바뀌면 멈춘다", async () => {
  const f = await goalFixture({ dependsOn: { B: ["A"] } });
  f.input(value => { value.objective.items[1].dependsOn = []; });
  assert.equal((await f.call()).code, "GOAL_SCOPE_MISMATCH");
  f.input(value => { value.objective.items[1].dependsOn = ["A"]; value.objective.items[0].primaryJira = "RPL-999"; });
  assert.equal((await f.call()).code, "GOAL_SCOPE_MISMATCH");
  assert.equal(f.spawns(), 0);
});

test("새 승인 버전은 이전 승인의 실행 확인을 물려받지 않는다", async () => {
  const f = await goalFixture({ change: v => { v.approved_scope.limits.max_runs = 1; } });
  await f.call();
  f.approveGoal(v => { v.approval_artifact_version = 2; });
  assert.equal((await f.call()).code, "COMPLETION_NOT_CONFIRMED_BY_SOURCE");
  assert.equal(f.spawns(), 1);
});

test("목표 실행의 Codex는 작업 폴더에만 쓰게 하고, 건별 실행의 인자는 그대로다", async () => {
  const f = await goalFixture({ change: v => { v.approved_scope.limits.max_runs = 1; } });
  await f.call();
  const { argv } = readJson(f.file("record.json"));
  for (const flag of ["writable_roots=[]", "network_access=false", "exclude_slash_tmp=true", "exclude_tmpdir_env_var=true"]) {
    assert.equal(argv[argv.indexOf(`sandbox_workspace_write.${flag}`) - 1], "-c", flag);
  }
  const request = { mode: "NEW", model: "m", effort: "low", sandbox: "workspace-write", cwd: f.dir, outputLastMessagePath: f.file("out") };
  assert.equal(JSON.stringify(buildCodexExecArgs(request)).includes("sandbox_workspace_write"), false);
  assert.match(JSON.stringify(buildCodexExecArgs({ ...request, confineWrites: "yes" })), /REQUEST_INVALID/);
});

test("실행 결과는 실행기의 말이 아니라 git으로 확인한다: 시작 커밋 위의 커밋 1개만 인정", async () => {
  const f = await goalFixture();
  const cwd = f.cwd("A");
  const gate = createGoalApprovalGate({ read: () => f.record, expected: { controlWorktree: f.wt }, git: async (dir, args) => git(dir, ...args),
    policy: depsFor(f.dir).protectedPolicy });
  const preHead = f.head("A");
  const commit = name => {
    fs.mkdirSync(path.join(cwd, "src/a"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src/a", name), "x\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", name);
    return f.head("A");
  };
  const verify = writer => gate.verifyExecution(f.task("A"), { taskId: "A", preHead, ...writer });
  const first = commit("one.txt");
  assert.deepEqual(await verify({ commit: first }), { evidence: { commit: first, paths: ["src/a/one.txt"] } });
  assert.equal((await verify({ commit: first, preHead: first })).code, "EXECUTION_UNPROVEN");
  assert.equal((await verify({ commit: first, taskId: "B" })).code, "EXECUTION_UNPROVEN");
  assert.equal((await verify({ commit: commit("two.txt") })).code, "FOREIGN_COMMIT", "커밋이 둘이면 하나는 누구 것인지 모른다");
  assert.equal((await verify({ commit: first })).code, "FOREIGN_COMMIT");
});

test("경로 겹침과 공용 파일 판정", () => {
  for (const [a, b, expected] of [["src/a/", "src/a/x", true], ["src/", "src/a/", true], ["src/a", "src/a/", true], ["Src/A.txt", "src/a.txt", true],
    ["src/a/", "src/ab/", false], ["src/a", "src/ab", false]]) {
    assert.equal(pathsOverlap([a], [b]), expected, `${a} ${b}`);
    assert.equal(pathsOverlap([b], [a]), expected, `${b} ${a}`);
  }
  for (const file of ["package.json", "x/pnpm-lock.yaml", "yarn.lock", "go.sum", ".github/x.yml", "a/.env", "CLAUDE.md", "x/Dockerfile",
    "vite.config.ts", "db/1.sql", "build.gradle.kts"]) assert.equal(isSharedImpactPath(file), true, file);
  for (const file of ["src/a.mjs", "docs/readme.md", "src/block.ts"]) assert.equal(isSharedImpactPath(file), false, file);
});
