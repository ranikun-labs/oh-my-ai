#!/usr/bin/env node
// Fixture of test-f4-execute-wiring.mjs (RPL-168) and test-f4-goal-approval.mjs (RPL-229), and the child process entry
// (`--child <dir>`) of both. It covers `f4-e2e-driver.mjs --execute` from the input file to the Writer start. Real: driver main, F4 engine,
// Checkpoint store, Attempt ledger, failure ledger, Codex runner, git worktree. Fake: the Codex binary
// (fake-codex.mjs), the Jira fetch and the GitHub GET. No network and no paid call. Every case counts Codex `exec` spawns.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exitCodeOf, main } from "./f4-e2e-driver.mjs";
import { JIRA_EMAIL_ENV, JIRA_TOKEN_ENV } from "./lib/f4-execute-wiring.mjs";
import { DEFAULT_POLICY_PATH, loadDeltaPolicy } from "./lib/merge-boundary.mjs";
import { CAPABILITIES_FILE } from "./lib/model-policy.mjs";

const SELF = fileURLToPath(import.meta.url);
const FAKE = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
export const NODE = fs.realpathSync.native(process.execPath);
export const TOKEN = "fixture-token-must-not-leak";
export const OWNER = "owner-account";
export const CLOUD = "11111111-2222-3333-4444-555555555555";
export const KEYS = { A: "RPL-901", B: "RPL-902", C: "RPL-903" };
export const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
export const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
export const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// The seams of one call, built from files only, so a child process can rebuild the same ones.
export function depsFor(dir) {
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
    return json(200, { fields: { updated: task.updated ?? "t0", status: { statusCategory: { key: task.done || task.jiraOnlyDone ? "done" : "new" } } } });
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
  // The Codex child refuses to start without complete global instructions (RPL-120): ship the harness copy.
  fs.mkdirSync(path.join(dir, "codex-home"), { recursive: true });
  fs.copyFileSync(new URL("../AGENTS.md", import.meta.url), path.join(dir, "codex-home", "AGENTS.md"));
  delete env.OH_MY_AI_STATE_ROOT;
  const shim = (exe, args, options) => {
    if (exe !== NODE) return spawn(exe, args, options);
    const { scenario, hook, edits } = readJson(path.join(dir, "control.json"));
    // The usage probe runs before the last pre-start check, so a hook here acts between the engine's own checks and it.
    if (args.includes("app-server") && hook === "revoke") {
      const input = readJson(path.join(dir, "input.json"));
      writeJson(path.join(dir, "input.json"), { ...input, approvals: [] });
    }
    if (args.includes("exec")) {
      fs.appendFileSync(path.join(dir, "spawns.log"), "exec\n");
      // Goal mode: what "Codex" leaves in the task's own worktree, by worktree folder name.
      const cwd = args[args.indexOf("-C") + 1];
      for (const file of edits?.[path.basename(cwd)] ?? []) {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(cwd, file), `${file}\n`);
      }
      if (hook === "block-usage") {
        // A folder in the place of the usage record makes that one write fail.
        const goals = path.join(dir, "state/f4-goals");
        for (const digest of fs.readdirSync(goals)) {
          for (const name of fs.readdirSync(path.join(goals, digest))) {
            if (name.startsWith("run-")) fs.mkdirSync(path.join(goals, digest, name.replace("run-", "usage-")));
          }
        }
      }
      if (hook === "finish") {
        const now = board();
        for (const id of ["A", "B"]) Object.assign(now.tasks[id], { approved: true, done: id === "A" });
        writeJson(path.join(dir, "board.json"), now);
      }
    }
    return spawn(process.execPath, [FAKE, ...args], { ...options,
      env: { ...options.env, FAKE_CODEX_SCENARIO: scenario, FAKE_CODEX_RECORD: path.join(dir, "record.json") } });
  };
  return { env, jiraFetch, githubGet, ...hostFor(dir), temporaryRoots: [path.join(dir, "tmp")],
    runnerDeps: { spawn: shim, codexHome: env.CODEX_HOME, tmpDir: path.join(dir, "tmp"),
      killTree: async ({ child }) => { try { child.kill("SIGKILL"); } catch { /* already gone */ } return true; } } };
}

// Stands in for the Host's Owner check. Only a test that writes host.json has one.
function hostFor(dir) {
  const file = path.join(dir, "host.json");
  if (!fs.existsSync(file)) return {};
  // The policy of this checkout: the default reads the integration branch, which a CI checkout may not have.
  return { protectedPolicy: loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" }), verifyOwnerApproval: async request => {
    const { change = {}, revokeAfterSpawns = null, fail = false } = readJson(file);
    const log = path.join(dir, "spawns.log");
    const spawns = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0;
    if (fail) throw new Error("host unavailable");
    const status = revokeAfterSpawns !== null && spawns >= revokeAfterSpawns ? "revoked" : "active";
    // The approved digest comes from the Host's own record, not from the request.
    const { approved_by: ignored, ...bound } = request;
    return { ...bound, verified: true, status, owner_id: "host-owner", approval_digest: readJson(file).digest, ...change };
  } };
}

if (process.argv[2] === "--child") {
  const dir = process.argv[3];
  const result = await main(["--execute", "--input", path.join(dir, "input.json")], depsFor(dir));
  process.stdout.write(JSON.stringify(result));
  process.exit(exitCodeOf(result));
}

export function fixture({ approved = ["A", "B", "C"], dependsOn = {}, scenario = "edit_in_scope_uncommitted" } = {}) {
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
export async function pinned(options) {
  const f = fixture(options);
  const first = await f.call();
  assert.equal(first.code, "STATE_BINDING_REQUIRED", JSON.stringify(first));
  f.input(value => { value.execution.stateBinding = first.observedStateBinding; });
  return f;
}
export const childResult = async child => {
  let out = "";
  child.stdout.on("data", chunk => { out += chunk; });
  const [code] = await once(child, "close");
  return { code, result: JSON.parse(out) };
};
export async function until(ready, what) {
  for (let i = 0; i < 400; i += 1) { if (ready()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.fail(`timed out waiting for ${what}`);
}
