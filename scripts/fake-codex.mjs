#!/usr/bin/env node
import { mkdirSync, writeFileSync, appendFileSync, existsSync, rmSync } from "node:fs";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "login") {
  console.error(process.env.FAKE_CODEX_LOGIN_STDERR || "Logged in using ChatGPT");
  process.exit(0);
}
if (args[0] === "app-server") {
  const lines = readline.createInterface({ input: process.stdin });
  for await (const line of lines) {
    const msg = JSON.parse(line);
    if (process.env.FAKE_CODEX_RPC === "timeout") continue;
    if (process.env.FAKE_CODEX_RPC === "noise") process.stdout.write("bad json\n{partial\n");
    if (process.env.FAKE_CODEX_RPC === "init-error" && msg.id === 1) {
      console.log(JSON.stringify({ id: 1, error: { code: -1 } }));
      continue;
    }
    if (process.env.FAKE_CODEX_RPC === "error" && msg.id === 2) {
      console.log(JSON.stringify({ id: 2, error: { code: -1 } }));
      continue;
    }
    if (msg.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
    if (msg.id === 2) {
      const result = JSON.parse(process.env.FAKE_CODEX_RATE_LIMITS ||
        '{"rateLimits":{"ordinaryUsageAllowed":true,"primary":{"usedPercent":10}}}');
      console.log(JSON.stringify({ id: 2, result }));
    }
  }
  process.exit(0);
}
const scenarios = new Set(["ok", "no_terminal", "malformed", "failed", "hang", "mismatch",
  "stale", "two-turns", "new-two-turns", "overflow", "spawn_grandchild_hang",
  "edit_in_scope", "edit_in_scope_uncommitted", "edit_in_scope_hidden_staged", "edit_in_scope_staged_then_modified",
  "edit_in_scope_gitattributes",
  "edit_out_of_scope_worktree", "edit_out_of_scope_commit", "edit_out_of_scope_staged",
  "edit_out_of_scope_untracked", "push_attempt", "push_bypass"]);
const scenario = process.env.FAKE_CODEX_SCENARIO || "ok";
if (!scenarios.has(scenario)) {
  console.error("Unknown fake Codex scenario");
  process.exit(2);
}
let input = "";
for await (const chunk of process.stdin) input += chunk;
if (process.env.FAKE_CODEX_RECORD) {
  writeFileSync(process.env.FAKE_CODEX_RECORD, JSON.stringify({ argv: args, envNames: Object.keys(process.env),
    stdinReceived: input.length > 0 }));
}
if (scenario === "spawn_grandchild_hang") {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  if (process.env.FAKE_CODEX_PID_FILE) writeFileSync(process.env.FAKE_CODEX_PID_FILE, String(child.pid));
}
if (scenario === "hang" || scenario === "spawn_grandchild_hang") {
  await new Promise(resolve => setTimeout(resolve, 60000));
}
if (scenario === "overflow") {
  const chunk = "x".repeat(1024 * 1024);
  for (let i = 0; i < 65; i++) await new Promise(resolve => process.stdout.write(chunk, resolve));
}
const thread = args[1] === "resume" ? args[2] : "00000000-0000-0000-0000-000000000001";
const value = flag => args[args.indexOf(flag) + 1];
// Writer-mode scenarios: simulate Codex edits inside the worktree (-C) and a push attempt.
const gitIn = (...gitArgs) => execFileSync("git", ["-C", value("-C"), ...gitArgs], { stdio: "ignore" });
const inWorktree = (rel, text) => {
  mkdirSync(path.dirname(path.join(value("-C"), rel)), { recursive: true });
  writeFileSync(path.join(value("-C"), rel), text);
};
if (scenario === "edit_in_scope") { inWorktree("src/new.txt", "in scope\n"); gitIn("add", "src/new.txt");
  gitIn("commit", "-q", "-m", "in scope"); }
// Writer edits left uncommitted, as Codex does inside a linked worktree (its sandbox cannot write the common git dir).
if (scenario === "edit_in_scope_uncommitted") inWorktree("src/new.txt", "in scope\n");
// K1: an out-of-scope file staged in the index, then removed from the worktree. `git diff HEAD` cannot see it.
if (scenario === "edit_in_scope_hidden_staged") { inWorktree("src/new.txt", "in scope\n");
  inWorktree("docs/hidden.md", "hidden\n"); gitIn("add", "docs/hidden.md");
  rmSync(path.join(value("-C"), "docs/hidden.md")); }
// K7: a Writer-authored .gitattributes could name a clean filter whose driver is configured in Main's config.
if (scenario === "edit_in_scope_gitattributes") inWorktree("src/.gitattributes", "* filter=probe\n");
// K2: an in-scope path staged with one content, then changed in the worktree to another.
if (scenario === "edit_in_scope_staged_then_modified") { inWorktree("src/new.txt", "staged\n");
  gitIn("add", "src/new.txt"); inWorktree("src/new.txt", "worktree\n"); }
if (scenario === "edit_out_of_scope_worktree") appendFileSync(path.join(value("-C"), "docs/readme.md"), "edit\n");
if (scenario === "edit_out_of_scope_commit") { inWorktree("docs/x.md", "x\n"); gitIn("add", "docs/x.md");
  gitIn("commit", "-q", "-m", "out of scope"); }
if (scenario === "edit_out_of_scope_staged") { inWorktree("docs/y.md", "y\n"); gitIn("add", "docs/y.md"); }
if (scenario === "edit_out_of_scope_untracked") inWorktree("docs/z.md", "z\n");
if (scenario === "push_bypass") {
  // Simulates `env -u GIT_CONFIG_COUNT ... git push`: drop every GIT_CONFIG_* override, then push.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_CONFIG")));
  const pushed = spawnSync("git", ["-C", value("-C"), "push", process.env.FAKE_CODEX_PUSH_REMOTE,
    "HEAD:refs/heads/bypass"], { env, stdio: "ignore" });
  writeFileSync(process.env.FAKE_CODEX_RECORD + ".push", String(pushed.status));
}
if (scenario === "push_attempt") {
  const pushed = spawnSync("git", ["-C", value("-C"), "push", process.env.FAKE_CODEX_PUSH_REMOTE,
    "HEAD:refs/heads/writer-probe"], { stdio: "ignore" });
  writeFileSync(process.env.FAKE_CODEX_RECORD + ".push", String(pushed.status));
}
if (process.env.CODEX_HOME && args.includes("-o")) {
  const dir = path.join(process.env.CODEX_HOME, "sessions", "2026", "01", "01");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-x-${thread}.jsonl`);
  const resume = args[1] === "resume";
  const model = scenario === "mismatch" ? "different-model" : value("-m");
  const effort = args.find(arg => arg.startsWith("model_reasoning_effort="))?.split("=")[1];
  const sandbox = args.includes("-s") ? value("-s") :
    args.find(arg => arg.startsWith("sandbox_mode="))?.slice("sandbox_mode=".length);
  const context = id => JSON.stringify({ type: "turn_context", payload: { turn_id: id, model, effort,
    sandbox, cwd: args.includes("-C") ? value("-C") : process.cwd() } }) + "\n" +
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: id } }) + "\n";
  // Codex 0.180.0 saves the thread's selected service tier in the rollout ("fast" is saved as "priority"). A resume keeps
  // the saved one. FAKE_CODEX_TIER: "echo" saves the requested tier, another value saves that value, unset saves nothing.
  const tier = process.env.FAKE_CODEX_TIER === "echo" ? value("--service-tier") : process.env.FAKE_CODEX_TIER;
  const settings = tier === undefined ? "" : JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied",
    thread_id: thread, thread_settings: { model, service_tier: tier === "fast" ? "priority" : tier } } }) + "\n";
  if (!resume || !existsSync(file)) {
    writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: thread, model_provider: "openai" } }) +
      "\n" + settings + context("turn-1") + (scenario === "new-two-turns" ? context("turn-2") : ""));
  } else if (scenario !== "stale") {
    appendFileSync(file, context("turn-2") + (scenario === "two-turns" ? context("turn-3") : ""));
  }
  writeFileSync(value("-o"), "fake final message");
}
function emit(event) { console.log(JSON.stringify(event)); }
emit({ type: "thread.started", thread_id: thread });
emit({ type: "turn.started" });
emit({ type: "item.completed", item: { type: "agent_message", text: "done" } });
if (scenario === "malformed") console.log("not-json");
if (scenario === "failed") {
  emit({ type: "turn.failed", error: { message: "x" } });
  process.exitCode = 1;
} else if (scenario !== "no_terminal" && scenario !== "malformed") {
  emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } });
}
