#!/usr/bin/env node
// RPL-168: `f4-e2e-driver.mjs --execute` from the input file to the Writer start. Real: driver main, F4 engine,
// Checkpoint store, Attempt ledger, failure ledger, Codex runner, git worktree. Fake: the Codex binary
// (fake-codex.mjs), the Jira fetch and the GitHub GET. No network and no paid call. Every case counts Codex `exec` spawns.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { exitCodeOf, main } from "./f4-e2e-driver.mjs";
import { commentText, createGitHubReader, createJiraReader, JIRA_EMAIL_ENV, JIRA_TOKEN_ENV } from "./lib/f4-execute-wiring.mjs";
import { recordFailure, resolveLedgerAnchor } from "./lib/failure-ledger.mjs";
import { CAPABILITIES_FILE } from "./lib/model-policy.mjs";

const SELF = fileURLToPath(import.meta.url);
const FAKE = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const NODE = fs.realpathSync.native(process.execPath);
const TOKEN = "fixture-token-must-not-leak";
const OWNER = "owner-account";
const CLOUD = "11111111-2222-3333-4444-555555555555";
const KEYS = { A: "RPL-901", B: "RPL-902", C: "RPL-903" };
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// The seams of one call, built from files only, so a child process can rebuild the same ones.
function depsFor(dir) {
  const board = () => readJson(path.join(dir, "board.json"));
  const json = (status, body) => ({ status, json: async () => body });
  const jiraFetch = async url => {
    const { tasks, jiraStatus, commentTotal } = board();
    if (jiraStatus) return json(jiraStatus, {});
    const [, key, comments] = /\/issue\/([A-Z]+-\d+)(\/comment)?/.exec(url);
    const task = tasks[Object.keys(KEYS).find(id => KEYS[id] === key)];
    if (comments) {
      const list = task.approved && url.endsWith("startAt=0") ? [{ id: "1", author: { accountId: OWNER }, body: task.comment ?? "F4 실행 승인" }] : [];
      return json(200, { comments: list, total: commentTotal ?? list.length });
    }
    return json(200, { fields: { updated: task.updated ?? "t0", status: { statusCategory: { key: task.done ? "done" : "new" } } } });
  };
  const githubGet = async resource => {
    const { tasks } = board();
    const head = /[?&]head=([^&]+)/.exec(resource);
    if (head) {
      const id = decodeURIComponent(head[1]).split("/").at(-1);
      return tasks[id].done ? [{ number: id.charCodeAt(0) }] : [];
    }
    if (resource.includes("/check-runs")) return { total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] };
    return { state: "closed", merged: true, head: { sha: "f".repeat(40) } };
  };
  const env = { ...process.env, CODEX_HOME: path.join(dir, "codex-home"), XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: path.join(dir, "xdg-state"), [JIRA_EMAIL_ENV]: "reader@example.invalid", [JIRA_TOKEN_ENV]: TOKEN };
  delete env.OH_MY_AI_STATE_ROOT;
  const shim = (exe, args, options) => {
    if (exe !== NODE) return spawn(exe, args, options);
    const { scenario, hook } = readJson(path.join(dir, "control.json"));
    // The usage probe runs before the last pre-start check, so a hook here acts between the engine's own checks and it.
    if (args.includes("app-server") && hook === "revoke") {
      const input = readJson(path.join(dir, "input.json"));
      writeJson(path.join(dir, "input.json"), { ...input, approvals: [] });
    }
    if (args.includes("exec")) {
      fs.appendFileSync(path.join(dir, "spawns.log"), "exec\n");
      if (hook === "finish") {
        const now = board();
        for (const id of ["A", "B"]) Object.assign(now.tasks[id], { approved: true, done: id === "A" });
        writeJson(path.join(dir, "board.json"), now);
      }
    }
    return spawn(process.execPath, [FAKE, ...args], { ...options,
      env: { ...options.env, FAKE_CODEX_SCENARIO: scenario, FAKE_CODEX_RECORD: path.join(dir, "record.json") } });
  };
  return { env, jiraFetch, githubGet, temporaryRoots: [path.join(dir, "tmp")],
    runnerDeps: { spawn: shim, codexHome: env.CODEX_HOME, tmpDir: path.join(dir, "tmp"),
      killTree: async ({ child }) => { try { child.kill("SIGKILL"); } catch { /* already gone */ } return true; } } };
}

if (process.argv[2] === "--child") {
  const dir = process.argv[3];
  const result = await main(["--execute", "--input", path.join(dir, "input.json")], depsFor(dir));
  process.stdout.write(JSON.stringify(result));
  process.exit(exitCodeOf(result));
}

function fixture({ approved = ["A", "B", "C"], dependsOn = {}, scenario = "edit_in_scope_uncommitted" } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "f4-execute-")));
  const repo = path.join(dir, "main");
  const wt = path.join(dir, "wt");
  for (const sub of ["main/src", "codex-home", "tmp", "config/oh-my-ai"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.mkdirSync(path.join(dir, "state"), { mode: 0o700 });
  fs.writeFileSync(path.join(repo, "src", "a.txt"), "a\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "execute-test");
  git(repo, "config", "user.email", "execute-test@example.invalid");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "worktree", "add", "-q", "-b", "work", wt);
  execFileSync("git", ["init", "-q", "--bare", path.join(dir, "remote.git")]);
  git(repo, "remote", "add", "origin", path.join(dir, "remote.git"));

  const tuple = { provider: "openai", model: "test-model", effort: "low", mode: "standard" };
  writeJson(path.join(dir, "config/oh-my-ai/model-policy.json"), { schema_version: 1, policy_version: "test-v1",
    previous_version: null, status: "ACTIVE", approved_by: "test-owner", approved_at: "2026-12-04T00:00:00Z",
    models: [{ provider: "openai", family: "test-family", version: "1", id: "test-model", enabled: true,
      efforts: { low: true, medium: true, high: true, xhigh: false, max: false }, modes: { standard: true, fast: false } }],
    roles: { writer: { allowed: [tuple], default: [] } } });
  writeJson(path.join(dir, "config/oh-my-ai", CAPABILITIES_FILE), { openai: { models: ["test-model"],
    efforts: ["low", "medium", "high"], modes: ["standard"],
    by_model: { "test-model": { efforts: ["low", "medium", "high"], modes: ["standard"] } } } });

  const ids = Object.keys(KEYS);
  for (const id of ids) fs.writeFileSync(path.join(dir, `prompt-${id}.txt`), `prompt ${id}`);
  const input = {
    objective: { objectiveId: "RPL-120-EXECUTE-FIXTURE", scopeRevision: "fixture/rev-1",
      source: { uri: "https://ranikunlabs.atlassian.net/browse/RPL-120", revision: "fixture/rev-1", coverage: "COMPLETE" },
      requiredSources: [{ uri: "https://ranikunlabs.atlassian.net/rest/api/3/search" }],
      items: ids.map(id => ({ id, primaryJira: KEYS[id], owner: "o", dependsOn: dependsOn[id] ?? [] })) },
    approvals: [], stateRoot: path.join(dir, "state"), runDir: path.join(dir, "run"),
    execution: { worktreePath: wt, jira: { cloudId: CLOUD, ownerAccountId: OWNER, approvalLine: "F4 실행 승인" },
      github: { repository: "acme/app", base: "dev" },
      codex: { configuredExecutablePath: NODE, model: "test-model", effort: "low", timeoutMs: 60_000,
        usageCeilingPercent: 80, writerCommit: true },
      tasks: Object.fromEntries(ids.map(id => [id, { branch: `feat/${id}`, promptFile: path.join(dir, `prompt-${id}.txt`) }])) } };
  const file = name => path.join(dir, name);
  writeJson(file("input.json"), input);
  writeJson(file("control.json"), { scenario });
  writeJson(file("board.json"), { tasks: Object.fromEntries(ids.map(id => [id, { approved: approved.includes(id) }])) });
  const edit = (name, change) => { const value = readJson(file(name)); change(value); writeJson(file(name), value); };
  const f = {
    dir, wt, repo, file,
    input: change => edit("input.json", change),
    control: value => writeJson(file("control.json"), value),
    board: (id, value) => edit("board.json", board => Object.assign(board.tasks[id], value)),
    boardRoot: value => edit("board.json", board => Object.assign(board, value)),
    approve: (...tasks) => edit("input.json", value => { value.approvals = tasks.map(taskId => ({ taskId, worktreePath: wt,
      revision: git(wt, "rev-parse", "HEAD"), scope: ["src/"] })); }),
    spawns: () => fs.existsSync(file("spawns.log")) ? fs.readFileSync(file("spawns.log"), "utf8").trim().split("\n").length : 0,
    call: (extra = [], change = {}) => main(["--execute", "--input", file("input.json"), ...extra], { ...depsFor(dir), ...change }),
    child: () => spawn(process.execPath, [SELF, "--child", dir], { stdio: ["ignore", "pipe", "inherit"] }),
    attempt: id => path.join(dir, "state/f4-continue", `attempt-${id}.json`),
    checkpointFile: () => path.join(dir, "state", fs.readdirSync(file("state"), { recursive: true })
      .find(name => /checkpoint-[0-9a-f]{64}\.json$/.test(name))),
    checkpoint: () => readJson(f.checkpointFile()).checkpoint,
  };
  return f;
}

// Pins the state root the way an operator does: the first call prints the observed binding, and it is copied once.
async function pinned(options) {
  const f = fixture(options);
  const first = await f.call();
  assert.equal(first.code, "STATE_BINDING_REQUIRED", JSON.stringify(first));
  f.input(value => { value.execution.stateBinding = first.observedStateBinding; });
  return f;
}
const childResult = async child => {
  let out = "";
  child.stdout.on("data", chunk => { out += chunk; });
  const [code] = await once(child, "close");
  return { code, result: JSON.parse(out) };
};
async function until(ready, what) {
  for (let i = 0; i < 400; i += 1) { if (ready()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.fail(`timed out waiting for ${what}`);
}

test("한 번에 한 업무: A 실행 → 출처 완료 확인 → B 승인 → B 실행 → 모두 완료면 GOAL_DONE", async () => {
  const f = await pinned({ dependsOn: { B: ["A"] } });
  f.approve("A");
  const a = await f.call();
  assert.deepEqual([a.status, a.code, a.taskId, a.runnerCalls], ["TASK_FINISHED", "AWAITING_SOURCE_COMPLETION", "A", 1], JSON.stringify(a));
  assert.equal(exitCodeOf(a), 0);
  assert.equal(a.runner.postHead, git(f.wt, "rev-parse", "HEAD"));
  assert.equal(f.spawns(), 1);

  // Codex finished, but nothing was merged: not DONE, and nothing else starts.
  const early = await f.call();
  assert.deepEqual([early.code, early.taskId, early.runnerCalls], ["COMPLETION_NOT_CONFIRMED_BY_SOURCE", "A", 0]);
  assert.equal(exitCodeOf(early), 2);

  f.board("A", { done: true });
  const unapproved = await f.call();
  assert.deepEqual([unapproved.code, unapproved.taskId], ["OWNER_APPROVAL_REQUIRED", "B"], JSON.stringify(unapproved));
  assert.equal(fs.existsSync(f.attempt("B")), false, "승인 전에는 Attempt를 만들지 않아 나중에 재시도가 필요 없다");
  assert.equal(f.checkpoint().inventory.find(row => row.id === "A").status, "DONE");
  assert.equal(f.checkpoint().nextReadyId, "B");

  f.approve("B");
  const b = await f.call();
  assert.deepEqual([b.status, b.taskId, b.runnerCalls], ["TASK_FINISHED", "B", 1], JSON.stringify(b));
  assert.equal(f.spawns(), 2);
  f.board("B", { done: true });
  f.board("C", { done: true });
  const end = await f.call();
  assert.deepEqual([end.status, end.runnerCalls], ["GOAL_DONE", 0], JSON.stringify(end));
  assert.equal(f.spawns(), 2);
});

test("실행 도중 출처가 A 완료로 바뀌어도 같은 호출에서 B를 시작하지 않는다", async () => {
  const f = await pinned();
  f.approve("A", "B");
  f.control({ scenario: "ok", hook: "finish" });
  const r = await f.call();
  assert.deepEqual([r.status, r.taskId, r.runnerCalls], ["TASK_FINISHED", "A", 1], JSON.stringify(r));
  assert.equal(f.spawns(), 1);
});

test("Owner 승인이 없거나 HEAD가 다르면 Codex를 시작하지 않는다", async () => {
  const f = await pinned();
  assert.equal((await f.call()).code, "OWNER_APPROVAL_REQUIRED");
  f.approve("A");
  git(f.wt, "commit", "-q", "--allow-empty", "-m", "outside");
  const stale = await f.call();
  assert.equal(stale.code, "OWNER_APPROVAL_STALE");
  assert.equal(stale.worktreeHead, git(f.wt, "rev-parse", "HEAD"));
  f.approve("A");
  f.input(value => { value.approvals[0].worktreePath = f.repo; });
  assert.equal((await f.call()).code, "OWNER_APPROVAL_REQUIRED", "다른 작업 폴더의 승인은 쓰지 않는다");
  f.approve("A", "A");
  assert.equal((await f.call()).code, "OWNER_APPROVAL_REQUIRED", "같은 업무의 승인이 둘이면 고르지 않는다");
  assert.equal(f.spawns(), 0);
});

test("Writer 시작 직전에 Owner가 승인을 지우면 Codex를 시작하지 않는다", async () => {
  const f = await pinned();
  f.approve("A");
  f.control({ scenario: "ok", hook: "revoke" });
  const r = await f.call();
  assert.equal(r.code, "OWNER_APPROVAL_MISMATCH", JSON.stringify(r));
  assert.equal(r.runnerCalls, 1, "Runner까지는 갔다");
  assert.equal(f.spawns(), 0, "Codex 실행은 없다");
});

test("선행 업무가 완료 전이면 멈추고, 독립 업무만 골라 실행한다", async () => {
  const blocked = await pinned({ approved: ["B"], dependsOn: { B: ["A"] } });
  blocked.approve("B");
  const r = await blocked.call();
  assert.deepEqual([r.code, r.waiting], ["DEPENDS_ON_UNFINISHED", [{ taskId: "B", dependsOn: ["A"] }]], JSON.stringify(r));
  assert.equal(blocked.spawns(), 0);
  const independent = await pinned({ approved: ["B", "C"], dependsOn: { B: ["A"] } });
  independent.approve("B", "C");
  const c = await independent.call();
  assert.deepEqual([c.status, c.taskId], ["TASK_FINISHED", "C"], JSON.stringify(c));
  assert.equal(independent.spawns(), 1);
});

test("범위 안에 출시 차단 기록이 있으면 다른 업무도 시작하지 않는다", async () => {
  const f = await pinned();
  f.approve("A");
  recordFailure(resolveLedgerAnchor(f.wt), { scope: "C", source: "review", invariantKey: "rb-x1", strategy: "s",
    headSha: git(f.wt, "rev-parse", "HEAD"), releaseBlocker: true }, { env: depsFor(f.dir).env, legacyCwd: f.wt });
  const r = await f.call();
  assert.deepEqual([r.code, r.taskId], ["RELEASE_BLOCKER", "C"], JSON.stringify(r));
  assert.equal(f.spawns(), 0);
});

test("실패한 업무는 요청 없이 재시도하지 않고, 같은 원인 2회 실패 뒤에는 요청해도 멈춘다", async () => {
  const f = await pinned({ scenario: "failed" });
  f.approve("A");
  assert.equal((await f.call()).code, "RUNNER_FAILED");
  assert.equal((await f.call()).code, "RETRY_NOT_REQUESTED");
  assert.equal(f.spawns(), 1);
  assert.equal((await f.call(["--retry", "B"])).code, "NOT_AFTER_COMPLETION", "실패한 업무를 건너뛰지 않는다");
  f.board("A", { updated: "t1" });
  const sameTree = await f.call(["--retry", "A"]);
  assert.deepEqual([sameTree.code, sameTree.runnerCalls], ["FAILURE_LEDGER_STOP", 0], JSON.stringify(sameTree));
  for (const updated of ["t2", "t3"]) {
    git(f.wt, "commit", "-q", "--allow-empty", "-m", updated);
    f.approve("A");
    f.board("A", { updated });
    const r = await f.call(["--retry", "A"]);
    assert.equal(r.code, updated === "t2" ? "RUNNER_FAILED" : "FAILURE_LEDGER_STOP", JSON.stringify(r));
  }
  assert.equal(f.spawns(), 2, "세 번째 실행은 없다");
});

test("Jira를 읽지 못하거나 일부만 읽으면 아무것도 저장·실행하지 않는다", async () => {
  const f = await pinned();
  f.approve("A");
  for (const [change, reason] of [[{ jiraStatus: 401 }, "PERMISSION"], [{ jiraStatus: 503 }, "SOURCE_FAILURE"],
    [{ jiraStatus: null, commentTotal: 7 }, "PAGINATION"]]) {
    f.boardRoot(change);
    const r = await f.call();
    assert.deepEqual([r.code, r.partialReasons], ["PARTIAL_DISCOVERY", [reason]], JSON.stringify(r));
  }
  f.boardRoot({ commentTotal: null });
  const hub = await f.call([], { githubGet: async () => { throw new Error("offline"); } });
  assert.deepEqual([hub.code, hub.partialReasons], ["PARTIAL_DISCOVERY", ["NETWORK"]]);
  const none = await f.call([], { env: { ...depsFor(f.dir).env, [JIRA_TOKEN_ENV]: "" } });
  assert.deepEqual([none.status, none.code, none.missingEnv], ["BLOCKED", "JIRA_READ_CREDENTIAL_REQUIRED", [JIRA_TOKEN_ENV]]);
  assert.equal(f.spawns(), 0);
  assert.throws(() => f.checkpointFile(), "Checkpoint가 없어야 한다");
});

test("Jira 토큰은 Codex 환경·증거·상태 파일 어디에도 남지 않는다", async () => {
  const f = await pinned();
  f.approve("A");
  const r = await f.call();
  assert.equal(r.status, "TASK_FINISHED", JSON.stringify(r));
  const { envNames } = readJson(f.file("record.json"));
  assert.equal(envNames.some(name => name.startsWith("F4_JIRA")), false);
  const encoded = Buffer.from(`reader@example.invalid:${TOKEN}`).toString("base64");
  for (const name of fs.readdirSync(f.dir, { recursive: true })) {
    const file = path.join(f.dir, name);
    if (!fs.statSync(file).isFile()) continue;
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes(TOKEN) || text.includes(encoded), false, name);
  }
});

test("저장된 DONE은 출처가 되돌아가도 바뀌지 않고, 실행이 멈춘다", async () => {
  const f = await pinned();
  f.approve("A");
  await f.call();
  f.board("A", { done: true });
  await f.call();
  const before = fs.readFileSync(f.checkpointFile(), "utf8");
  f.approve("B");
  f.board("A", { done: false });
  const r = await f.call();
  assert.deepEqual([r.code, r.taskId, r.runnerCalls], ["DONE_REGRESSED", "A", 0], JSON.stringify(r));
  assert.equal(fs.readFileSync(f.checkpointFile(), "utf8"), before);
  assert.equal(f.spawns(), 1);
});

test("손상된 기록은 '실행한 적 없음'으로 읽지 않는다", async () => {
  const damage = async (locate, code) => {
    const f = await pinned();
    f.approve("A");
    assert.equal((await f.call()).status, "TASK_FINISHED");
    f.board("A", { done: true });
    const file = locate(f);
    fs.writeFileSync(file, "{broken");
    const r = await f.call();
    assert.deepEqual([r.code, r.runnerCalls], [code, 0], JSON.stringify(r));
    assert.equal(f.spawns(), 1);
  };
  await damage(f => f.attempt("A"), "ATTEMPT_RECORD_DAMAGED");
  await damage(f => f.checkpointFile(), "CHECKPOINT_UNAVAILABLE");
  const continueDir = f => path.join(f.dir, "state/f4-continue");
  await damage(f => path.join(continueDir(f), fs.readdirSync(continueDir(f)).find(name => name.startsWith("event-"))), "RECOVERY_REQUIRED");
  const f = await pinned({ scenario: "failed" });
  f.approve("A");
  assert.equal((await f.call()).code, "RUNNER_FAILED");
  const ledger = fs.readdirSync(f.file("xdg-state"), { recursive: true }).find(name => name.endsWith("failure-ledger.json"));
  fs.writeFileSync(path.join(f.file("xdg-state"), ledger), "{broken");
  assert.equal((await f.call(["--retry", "A"])).code, "FAILURE_LEDGER_UNAVAILABLE");
  assert.equal(f.spawns(), 1);
});

test("실행 직후 죽어 완료 이벤트가 없어도 A를 다시 실행하지 않고 이어 간다", async () => {
  const f = await pinned();
  f.approve("A");
  await f.call();
  const { completedBy, ...attempt } = readJson(f.attempt("A"));
  writeJson(f.attempt("A"), { ...attempt, state: "DISPATCHED" });
  for (const name of fs.readdirSync(f.file("state/f4-continue"))) {
    if (name.startsWith("event-")) fs.rmSync(path.join(f.file("state/f4-continue"), name));
  }
  f.board("A", { done: true });
  f.approve("B");
  const r = await f.call();
  assert.deepEqual([r.status, r.taskId], ["TASK_FINISHED", "B"], JSON.stringify(r));
  assert.equal(f.spawns(), 2);
});

test("상태 폴더가 바뀌거나 비워지면 처음 실행으로 오인하지 않는다", async () => {
  const f = await pinned();
  f.approve("A");
  await f.call();
  fs.renameSync(f.file("state"), f.file("state-old"));
  fs.mkdirSync(f.file("state"), { mode: 0o700 });
  const r = await f.call();
  assert.deepEqual([r.status, r.code, r.runnerCalls], ["BLOCKED", "STATE_BINDING_MISMATCH", 0], JSON.stringify(r));
  assert.equal(f.spawns(), 1);
});

test("상태 폴더는 그대로인데 내용만 지워져도 같은 업무를 두 번 실행하지 않는다", async () => {
  for (const scenario of ["ok", "failed"]) {
    for (const target of ["state/f4-continue/attempt-A.json", "state/f4-continue", "state/repositories", "state/*"]) {
      const f = await pinned({ scenario });
      f.approve("A");
      await f.call();
      assert.equal(f.spawns(), 1);
      const doomed = target === "state/*" ? fs.readdirSync(f.file("state")).map(name => `state/${name}`) : [target];
      for (const name of doomed) fs.rmSync(f.file(name), { recursive: true });
      const r = await f.call();
      assert.deepEqual([r.status, r.runnerCalls], ["STOPPED", 0], `${scenario} ${target} ${JSON.stringify(r)}`);
      if (target !== "state/repositories") assert.equal(r.code, "ATTEMPT_RECORD_DAMAGED");
      assert.equal(f.spawns(), 1);
    }
  }
});

test("실행 이력은 상태 폴더 밖에 있어야 하고, 손상되면 시작하지 않는다", async () => {
  const f = await pinned();
  f.approve("A");
  await f.call();
  const name = fs.readdirSync(f.file("xdg-state"), { recursive: true }).find(entry => /execute-history-[0-9a-f]{64}\.json$/.test(entry));
  fs.writeFileSync(path.join(f.file("xdg-state"), name), "{broken");
  assert.equal((await f.call()).code, "RUN_HISTORY_UNAVAILABLE");
  const inside = await f.call([], { env: { ...depsFor(f.dir).env, XDG_STATE_HOME: f.file("state") } });
  assert.equal(inside.code, "STATE_ROOT_HOLDS_RUN_HISTORY", JSON.stringify(inside));
  assert.equal(f.spawns(), 1);
});

test("상태 폴더가 이력 파일의 상위 폴더면 어느 깊이든 거부한다", async () => {
  const f = await pinned();
  f.approve("A");
  await f.call();
  const base = f.file("xdg-state");
  const history = fs.readdirSync(base, { recursive: true }).find(entry => /execute-history-[0-9a-f]{64}\.json$/.test(entry));
  // Every folder from the state base down to the one that holds the history file.
  for (let folder = path.dirname(history); folder !== "."; folder = path.dirname(folder)) {
    f.input(value => { value.stateRoot = path.join(base, folder); delete value.execution.stateBinding; });
    const pin = await f.call();
    if (pin.observedStateBinding) f.input(value => { value.execution.stateBinding = pin.observedStateBinding; });
    const r = await f.call();
    assert.deepEqual([r.code, r.runnerCalls], ["STATE_ROOT_HOLDS_RUN_HISTORY", 0], `${folder} ${JSON.stringify(r)}`);
  }
  assert.equal(f.spawns(), 1);
});

test("서식이 섞인 거부·인용·취소선 댓글을 승인으로 읽지 않는다", async () => {
  const text = (value, ...marks) => ({ type: "text", text: value, ...(marks.length ? { marks: marks.map(type => ({ type })) } : {}) });
  const doc = (...content) => ({ type: "doc", version: 1, content });
  const p = (...content) => ({ type: "paragraph", content });
  const line = "F4 실행 승인";
  const f = await pinned();
  f.approve("A");
  for (const body of [doc(p(text(line, "strong"), text(" 하지 않음"))), doc(p(text(line, "code"), text("이라고 쓰면 시작합니다"))),
    doc(p({ type: "mention", attrs: { text: "@x" } }, text(line))), doc(p(text(line, "strike"))), doc(p(text(line, "code"))),
    doc({ type: "blockquote", content: [p(text(line))] }), doc({ type: "codeBlock", content: [text(line)] })]) {
    for (const id of ["A", "B", "C"]) f.board(id, { comment: body });
    const r = await f.call();
    assert.deepEqual([r.code, r.runnerCalls], ["NO_VERIFIED_READY", 0], JSON.stringify([body, r]));
  }
  assert.equal(f.spawns(), 0);
  assert.equal(commentText(doc(p(text("확인함"), { type: "hardBreak" }, text("F4 ", "strong"), text("실행 승인")))), `확인함\n${line}`);
  f.board("A", { comment: doc(p(text("확인했습니다.")), p(text(line))) });
  assert.equal((await f.call()).status, "TASK_FINISHED");
});

test("Writer가 쓸 수 있는 곳(작업 폴더·임시 폴더)의 입력·프롬프트·상태는 거부한다", async () => {
  const f = await pinned();
  f.approve("A");
  for (const place of [f.wt, f.file("tmp")]) {
    fs.writeFileSync(path.join(place, "p.txt"), "x");
    f.input(value => { value.execution.tasks.B.promptFile = path.join(place, "p.txt"); });
    assert.equal((await f.call()).code, "EXECUTION_PATH_WRITABLE_BY_WRITER");
    fs.rmSync(path.join(place, "p.txt"));
  }
  f.input(value => { value.execution.tasks.B.promptFile = f.file("prompt-B.txt"); value.stateRoot = path.join(f.wt, "s"); });
  assert.equal((await f.call()).code, "EXECUTION_PATH_WRITABLE_BY_WRITER");
  assert.equal(f.spawns(), 0);
});

test("두 프로세스가 겹치면 하나만 진행하고, 그동안 Checkpoint의 DONE도 바뀌지 않는다", async () => {
  const f = await pinned({ dependsOn: { B: ["A"] } });
  f.approve("A");
  await f.call();
  f.board("A", { done: true });
  f.approve("B");
  f.control({ scenario: "hang" });
  const child = f.child();
  const finished = childResult(child).catch(() => null);
  await until(() => f.spawns() === 2, "B start");
  const before = fs.readFileSync(f.checkpointFile(), "utf8");
  f.board("A", { done: false });
  const second = await f.call();
  assert.deepEqual([second.status, second.code, second.holder.pid], ["BLOCKED", "EXECUTE_ALREADY_RUNNING", child.pid], JSON.stringify(second));
  assert.equal(fs.readFileSync(f.checkpointFile(), "utf8"), before);
  assert.equal(f.spawns(), 2);
  child.kill("SIGKILL");
  await finished;
});

test("실행 중 강제 종료된 업무는 새 프로세스가 다시 실행하지 않는다", async () => {
  const f = await pinned({ scenario: "hang" });
  f.approve("A");
  const child = f.child();
  const finished = childResult(child).catch(() => null);
  await until(() => f.spawns() === 1, "A start");
  child.kill("SIGKILL");
  await finished;
  f.control({ scenario: "ok" });
  const { code, result } = await childResult(f.child());
  assert.deepEqual([code, result.code, result.taskId, result.runnerCalls], [2, "RECOVERY_REQUIRED", "A", 0], JSON.stringify(result));
  const retry = await f.call(["--retry", "A"]);
  assert.equal(retry.code, "RECOVERY_REQUIRED", "재시도 요청으로도 불명확한 실행을 덮지 않는다");
  assert.equal(f.spawns(), 1);
});

test("Jira 읽기는 고정 주소에 GET만 보내고, 댓글은 모든 쪽을 읽는다", async () => {
  const seen = [];
  const reader = createJiraReader({ cloudId: CLOUD, email: "e", token: "t", fetchImpl: async (url, options) => {
    seen.push([url, options]);
    const start = Number(/startAt=(\d+)/.exec(url)[1]);
    return { status: 200, json: async () => ({ total: 150, comments: Array(start === 0 ? 100 : 50).fill({}) }) };
  } });
  const { comments, total } = await reader.readJiraComments("RPL-1");
  assert.deepEqual([comments.length, total, seen.length], [150, 150, 2]);
  for (const [url, options] of seen) {
    assert.ok(url.startsWith(`https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3/issue/RPL-1/comment?`));
    assert.deepEqual([options.method, options.redirect], ["GET", "error"]);
  }
});

test("같은 브랜치의 PR이 둘이면 하나를 고르지 않는다", async () => {
  const seen = [];
  const reader = createGitHubReader({ repository: "acme/app", base: "dev", branches: { A: "feat/A" },
    get: async resource => { seen.push(resource); return [{ number: 1 }, { number: 2 }]; } });
  assert.deepEqual(await reader.prForTask("A"), {});
  assert.match(seen[0], /base=dev&head=acme%3Afeat%2FA$/);
});

test("execution 블록이 없으면 기존처럼 EXECUTE_WIRING_REQUIRED다", async () => {
  const f = fixture();
  f.input(value => { delete value.execution; });
  assert.equal((await f.call()).code, "EXECUTE_WIRING_REQUIRED");
});
