import fsDefault from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn as spawnDefault, execFileSync } from "node:child_process";
import { buildCodexExecArgs, buildPolicyCheckedCodexExecArgs, requestedModelMode, resolveCodexExecutable, buildSpawnEnv,
  classifyLoginStatus, classifyUsage } from "./cross-runtime-codex-exec.mjs";
import { summarizeExecEvents, extractEffectiveSettings, evaluateExecOutcome,
  normalizeSandbox, isValidUsage } from "./cross-runtime-codex-observe.mjs";
import { loadExecutionPolicy } from "./model-policy.mjs";
import { checkCodexInstructions, resolveCodexHome } from "./codex-instruction-check.mjs";

// Provider key used by the model policy and runtime capability evidence for Codex exec.
const MODEL_PROVIDER = "openai";
const boundary = { claim_status: "NOT_ACQUIRED", dispatch_status: "NOT_RUN" };
const blocked = code => ({ status: "BLOCKED", code, attemptBoundary: { ...boundary } });
const limit = 64 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeUsage(usage) {
  if (!isValidUsage(usage)) return null;
  const fields = ["input_tokens", "cached_input_tokens", "output_tokens", "cache_write_input_tokens",
    "reasoning_output_tokens"];
  return Object.fromEntries(fields.filter(key => Number.isSafeInteger(usage[key])).map(key => [key, usage[key]]));
}

function rollout(fs, root, id) {
  if (!uuid.test(id || "")) return null;
  const matches = [];
  function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file, depth + 1);
      else if (entry.isFile() && entry.name.startsWith("rollout-") &&
        entry.name.endsWith(`-${id}.jsonl`)) matches.push(file);
    }
  }
  walk(path.join(root, "sessions"), 0);
  return matches.length === 1 ? matches[0] : null;
}

function identity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(":");
}

function checkSegments(fs, file, platform) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const parsed = paths.parse(file);
  let current = parsed.root;
  for (const segment of file.slice(parsed.root.length).split(/[\\/]/).filter(Boolean)) {
    current = paths.join(current, segment);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || (stat.fileAttributes & 0x400)) return false;
  }
  return true;
}

export async function defaultKillTree({ child, platform, env, spawn }) {
  if (!child.pid) return false;
  if (platform === "win32") {
    // Exit 128 after root exit cannot prove orphan absence; PID reuse also limits confirmation.
    const root = Object.entries(env).find(([key]) => key.toUpperCase() === "SYSTEMROOT")?.[1];
    if (!root) return false;
    return new Promise(resolve => {
      try {
        const killer = spawn(path.win32.join(root, "System32", "taskkill.exe"),
          ["/PID", String(child.pid), "/T", "/F"], { shell: false, stdio: "ignore" });
        killer.on("error", () => resolve(false));
        killer.on("exit", code => resolve(code === 0 || code === 128));
        setTimeout(() => resolve(false), 5000).unref();
      } catch { resolve(false); }
    });
  }
  try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") return false; }
  // Unreaped zombies can leave the group visible and conservatively prevent confirmation.
  for (let i = 0; i < 100; i++) {
    try { process.kill(-child.pid, 0); } catch (error) { return error.code === "ESRCH"; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

function runProcess(spawn, exe, args, options, timeout, platform, env, input, rpc = false, killTree = defaultKillTree) {
  return new Promise(resolve => {
    let child, stdout = "", stderr = "", bytes = 0, timedOut = false, overflow = false;
    let rpcBuffer = "", initialized = false;
    let exited = false, closed = false, exitCode = null, settled = false, timer, cleanupStarted = false;
    const finish = confirmed => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut, overflow, exited, treeConfirmed: confirmed && exited,
        pid: child ? child.pid : undefined });
    };
    const cleanup = async () => {
      if (cleanupStarted) return;
      cleanupStarted = true;
      let confirmed = false;
      try { confirmed = await killTree({ child, platform, env, spawn }); } catch {}
      if (!exited) await new Promise(resolveExit => {
        child.once("exit", resolveExit);
        setTimeout(resolveExit, 2000).unref();
      });
      if (!closed) await new Promise(resolveClose => {
        child.once("close", resolveClose);
        setTimeout(resolveClose, 2000).unref();
      });
      finish(confirmed);
    };
    try {
      child = spawn(exe, args, { ...options, shell: false, stdio: "pipe", detached: platform !== "win32" });
      child.on("error", () => { void cleanup(); });
      child.on("exit", code => { clearTimeout(timer); exited = true; exitCode = code; void cleanup(); });
      child.on("close", () => { closed = true; });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > limit) { if (!overflow) { overflow = true; void cleanup(); } return; }
        stdout += chunk.toString();
        if (rpc) {
          rpcBuffer += chunk;
          let end;
          while ((end = rpcBuffer.indexOf("\n")) !== -1) {
            const line = rpcBuffer.slice(0, end);
            rpcBuffer = rpcBuffer.slice(end + 1);
            try {
              const msg = JSON.parse(line);
              if (msg.id === 1 && !initialized) {
                initialized = true;
                if (msg.error || !msg.result) { void cleanup(); continue; }
                child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
                child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read" }) + "\n");
              }
              if (msg.id === 2) void cleanup();
            } catch {}
          }
        }
      });
      child.stderr.on("data", chunk => { if (stderr.length < 65536) stderr += chunk.toString().slice(0, 65536); });
      child.stdin.on("error", () => {});
      if (rpc) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { clientInfo: { name: "oh-my-ai-runner", version: "0" } } }) + "\n");
      else child.stdin.end(input || "");
      timer = setTimeout(() => { timedOut = true; void cleanup(); }, timeout);
    } catch { finish(false); }
  });
}

export async function runCodexReadOnly(request, deps = {}) {
  if (request?.sandbox !== undefined && request.sandbox !== "read-only") return blocked("WRITER_LEASE_REQUIRED");
  return runCodex(request, deps, "read-only");
}

// Shared exec pipeline. Callers choose the sandbox; only runCodexReadOnly and runCodexWriter may call it.
// report.processTreeUnconfirmed is set when any spawned process tree could not be proven gone.
// extraEnv is merged after the allowlist; only the Writer uses it (push guard).
// hooks.beforeExecAsync (Writer only) is awaited after the async prep (login, usage, rollout), and a falsy result blocks the run.
// hooks.beforeExecSync (Writer only) runs synchronously right before the exec spawn; a non-null result blocks the run.
// Deep copy and freeze of plain request data. Every check and the spawn argv read only this copy, so a caller
// that mutates its own request object after the policy check cannot change what runs.
function snapshotRequest(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(snapshotRequest));
  if (value && typeof value === "object") {
    return Object.freeze(Object.fromEntries(Object.keys(value).map(key => [key, snapshotRequest(value[key])])));
  }
  return value;
}

// Wrapper: attaches the global-instruction check result (instructions) to whatever runCodexCore returns.
async function runCodex(input, deps, sandbox, report = {}, extraEnv = {}, hooks = {}) {
  const instr = { summary: null };
  const result = await runCodexCore(input, deps, sandbox, report, extraEnv, hooks, instr);
  return instr.summary && result && typeof result === "object" ? { ...result, instructions: instr.summary } : result;
}

async function runCodexCore(input, deps, sandbox, report, extraEnv, hooks, instr) {
  const fs = deps.fs || fsDefault, spawn = deps.spawn || spawnDefault, env = deps.env || process.env;
  const platform = deps.platform || process.platform, now = deps.now || Date.now;
  const start = now();
  let dispatched = false, dir, request;
  try { request = snapshotRequest(input); } catch { return blocked("REQUEST_INVALID"); }
  const requested = { model: request?.model, effort: request?.effort, sandbox,
    cwd: request?.cwd, mode: request?.mode, modelMode: requestedModelMode(request), modelProvider: MODEL_PROVIDER };
  try {
    if (!Array.isArray(request.worktreeRoots)) return blocked("WORKTREE_ROOT_INVALID");
    if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 2147483647 ||
        !Number.isFinite(request.usageCeilingPercent) || request.usageCeilingPercent < 0 ||
        request.usageCeilingPercent > 100 || typeof request.promptText !== "string") return blocked("REQUEST_INVALID");
    const paths = platform === "win32" ? path.win32 : path.posix;
    const probe = { ...request, sandbox,
      outputLastMessagePath: paths.join(paths.parse(request.cwd || "").root || paths.sep, "message.txt") };
    const validation = buildCodexExecArgs(probe, platform);
    if (validation.status !== "READY") return validation;
    // Model policy gate (RPL-224), shared by read-only and Writer, before any process is started.
    // Fail-closed: a missing, corrupt or non-ACTIVE execution policy returns its status (POLICY_MISSING,
    // POLICY_INVALID, POLICY_NOT_APPROVED). Missing runtime evidence gives RUNTIME_UNSUPPORTED from the resolver.
    // The dispatcher supplies role and runtimeCapabilities in deps. The mode is the one the request names (RPL-120);
    // a refused mode is never replaced by another one.
    const policy = loadExecutionPolicy(env);
    if (policy.status !== "VALID") return blocked(policy.status);
    const modelGate = buildPolicyCheckedCodexExecArgs(probe, {
      policy: policy.policy, role: deps.modelPolicyRole, provider: MODEL_PROVIDER, mode: requested.modelMode,
      runtimeCapabilities: deps.runtimeCapabilities, platform,
    });
    if (modelGate.status !== "READY") return modelGate;
    if (request.worktreeRoots.some(root => typeof root !== "string" || !paths.isAbsolute(root))) {
      return blocked("WORKTREE_ROOT_INVALID");
    }
    let roots;
    try { roots = request.worktreeRoots.map(root => fs.realpathSync.native(root)); }
    catch { return blocked("WORKTREE_ROOT_INVALID"); }
    const resolve = configuredPath => resolveCodexExecutable({ platform, configuredPath,
      worktreeRoots: [...request.worktreeRoots, ...roots], exists: file => fs.existsSync(file) });
    const candidate = resolve(request.configuredExecutablePath);
    if (candidate.status !== "READY") return candidate;
    if (!checkSegments(fs, candidate.path, platform)) return blocked("EXECUTABLE_REPARSE_POINT");
    const executable = fs.realpathSync.native(candidate.path);
    const real = resolve(executable);
    if (real.status !== "READY") return real;
    if (!checkSegments(fs, executable, platform)) return blocked("EXECUTABLE_REPARSE_POINT");
    const initial = identity(fs.statSync(executable));
    const clean = buildSpawnEnv(env, platform);
    if (clean.status !== "READY") return clean;
    const spawnEnv = { ...clean.env, ...extraEnv };
    // One Codex home for the whole run. The check, login, app-server, exec and the rollout read all use this absolute
    // path, and the child receives it as CODEX_HOME. A relative path would resolve against the child's cwd instead.
    const resolvedHome = resolveCodexHome(spawnEnv, { platform, homedir: deps.homedir });
    if (resolvedHome.status !== "READY") {
      instr.summary = { status: "BLOCKED", code: "INSTRUCTIONS_MISSING" };
      return blocked("INSTRUCTIONS_MISSING");
    }
    const homeKey = Object.keys(spawnEnv).find(key => (platform === "win32" ? key.toUpperCase() : key) === "CODEX_HOME")
      || "CODEX_HOME";
    spawnEnv[homeKey] = resolvedHome.dir;
    // Global instructions (AGENTS.md) must be present and complete before the first child process (login).
    const instructions = checkCodexInstructions(spawnEnv, { fs, platform, homedir: deps.homedir });
    instr.summary = instructions;
    if (instructions.status !== "READY") return blocked(instructions.code);
    const options = { env: spawnEnv, cwd: os.tmpdir() };
    if (identity(fs.statSync(executable)) !== initial) return blocked("EXECUTABLE_CHANGED");
    // Writer only: report.onChild runs right after each spawn, before the child can do work, so its pid is recorded.
    const spawnFn = report.onChild ? (...args) => { const child = spawn(...args); report.onChild(child); return child; }
      : spawn;
    const track = (...args) => runProcess(...args).then(result => {
      if (Number.isInteger(result.pid)) (report.pids ||= []).push(result.pid);
      if (!result.treeConfirmed) report.processTreeUnconfirmed = true;
      return result;
    });
    const login = await track(spawnFn, executable, ["login", "status"], options, 10000, platform,
      spawnEnv, null, false, deps.killTree);
    if (!login.treeConfirmed) return blocked("PROCESS_TREE_EXIT_UNCONFIRMED");
    const auth = classifyLoginStatus(login);
    if (auth.status !== "READY") return auth;
    if (identity(fs.statSync(executable)) !== initial) return blocked("EXECUTABLE_CHANGED");
    const usageProcess = await track(spawnFn, executable, ["app-server"], options, 15000, platform, spawnEnv,
      null, true, deps.killTree);
    if (!usageProcess.treeConfirmed) return blocked("PROCESS_TREE_EXIT_UNCONFIRMED");
    if (usageProcess.timedOut) return blocked("USAGE_UNKNOWN");
    let usageResult;
    for (const line of usageProcess.stdout.split(/\r?\n/)) {
      try { const item = JSON.parse(line); if (item.id === 2) usageResult = item.result; } catch {}
    }
    const usageGate = classifyUsage(usageResult, { ceilingPercent: request.usageCeilingPercent,
      ownerException: request.ownerUsageException === true });
    if (usageGate.status !== "READY") return usageGate;
    const home = resolvedHome.dir;
    const readRollout = file => {
      if (fs.statSync(file).size > limit) throw new Error("rollout too large");
      const data = fs.readFileSync(file);
      if (data.length > limit) throw new Error("rollout too large");
      return data.toString("utf8");
    };
    let baseline;
    if (request.mode === "RESUME") {
      const file = rollout(fs, home, request.resumeThreadId);
      if (!file) return blocked("ROLLOUT_NOT_FOUND");
      let saved;
      try { saved = extractEffectiveSettings(readRollout(file)); baseline = saved.turnIds; }
      catch { return { status: "INDETERMINATE", code: "ROLLOUT_UNREADABLE", retryAllowed: false }; }
      // Codex resumes with the tier saved in the thread, so a run in another mode than the checked one stops here.
      if (saved.selectedMode === "UNKNOWN") {
        if (requested.modelMode !== "standard") return blocked("RESUME_MODE_UNKNOWN");
      } else if (saved.selectedMode !== requested.modelMode) return blocked("RESUME_MODE_MISMATCH");
    }
    dir = fs.mkdtempSync(path.join(deps.tmpDir || os.tmpdir(), "codex-runner-"));
    const outputLastMessagePath = path.join(dir, "message.txt");
    if (fs.existsSync(outputLastMessagePath)) return blocked("OUTPUT_PATH_EXISTS");
    const args = buildCodexExecArgs({ ...request, sandbox, outputLastMessagePath }, platform);
    if (args.status !== "READY") return args;
    // Writer only: the Owner approval is re-read after the whole async prep (login, app-server, rollout), since a
    // revocation during those awaits must stop the spawn. After this point nothing awaits before the spawn.
    if (hooks.beforeExecAsync && !(await hooks.beforeExecAsync())) return blocked("OWNER_APPROVAL_CHANGED");
    // Order matters: the HEAD re-check shells out to git, so the executable identity check must run after it.
    // The async prep above (login, app-server, rollout) is where HEAD can move, so the Writer re-checks it here.
    const gate = hooks.beforeExecSync ? hooks.beforeExecSync() : null;
    if (gate) return gate;
    if (identity(fs.statSync(executable)) !== initial) return blocked("EXECUTABLE_CHANGED");
    // Synchronous re-read right before the exec spawn: a changed name or hash means the checked file is gone.
    // No await between this check and the spawn below.
    const recheck = checkCodexInstructions(spawnEnv, { fs, platform, homedir: deps.homedir });
    if (recheck.status !== "READY" || recheck.file !== instructions.file || recheck.sha256 !== instructions.sha256) {
      instr.summary = { status: "BLOCKED", code: "INSTRUCTIONS_CHANGED", file: recheck.file ?? instructions.file };
      return blocked("INSTRUCTIONS_CHANGED");
    }
    // The argv that will run must carry the model, effort and sandbox that the policy gate verified (same snapshot).
    const modelAt = args.argv.indexOf("-m");
    const sandboxArgOk = request.mode === "RESUME" ? args.argv.includes(`sandbox_mode=${sandbox}`)
      : args.argv[args.argv.indexOf("-s") + 1] === sandbox;
    if (modelAt < 0 || args.argv[modelAt + 1] !== request.model ||
        !args.argv.includes(`model_reasoning_effort=${request.effort}`) || !sandboxArgOk) {
      return blocked("SPAWN_ARGS_MISMATCH");
    }
    // No await and no external call between the identity check and the spawn inside track().
    // A TOCTOU window still remains between the OS spawn and exec.
    dispatched = true;
    const execution = await track(spawnFn, executable, args.argv, { ...options, cwd: args.spawnCwd },
      request.timeoutMs, platform, spawnEnv, request.promptText, false, deps.killTree);
    const events = summarizeExecEvents(execution.stdout);
    const threadId = request.mode === "RESUME" ? request.resumeThreadId : events.threadId;
    const file = rollout(fs, home, threadId);
    let effective = {};
    if (file) {
      try { effective = extractEffectiveSettings(readRollout(file)); }
      catch { return { status: "INDETERMINATE", code: "ROLLOUT_UNREADABLE", retryAllowed: false,
        processTreeExitConfirmed: execution.treeConfirmed }; }
    }
    let outcome = execution.overflow ? { status: "INDETERMINATE", code: "OUTPUT_LIMIT", retryAllowed: false } :
      evaluateExecOutcome({ requested, exitCode: execution.exitCode, timedOut: execution.timedOut, events,
        effective, baseline: baseline ? { turnIds: baseline } : undefined, platform });
    if (outcome.status === "SUCCEEDED" && request.mode === "NEW" && effective.turnContextCount !== 1) {
      outcome = { status: "INDETERMINATE", code: "TURN_COUNT_UNEXPECTED", retryAllowed: false };
    }
    if (!execution.treeConfirmed) {
      outcome = { status: "INDETERMINATE", code: "PROCESS_TREE_EXIT_UNCONFIRMED", retryAllowed: false };
    }
    let finalMessage = null;
    if (outcome.status === "SUCCEEDED") {
      try {
        const stat = fs.lstatSync(outputLastMessagePath);
        if (stat.size > 1024 * 1024 || !stat.isFile() || stat.isSymbolicLink()) throw new Error();
        const message = fs.readFileSync(outputLastMessagePath);
        if (message.length > 1024 * 1024) throw new Error();
        finalMessage = message.toString("utf8");
      } catch { outcome = { status: "INDETERMINATE", code: "FINAL_MESSAGE_UNAVAILABLE", retryAllowed: false }; }
    }
    return { ...outcome, threadId, turnId: effective.turnId, requested,
      effective: { model: effective.model, effort: effective.effort, sandbox: normalizeSandbox(effective.sandbox),
        cwd: effective.cwd, modelProvider: effective.modelProvider, selectedMode: effective.selectedMode ?? "UNKNOWN" },
      // Codex records the selected tier only. No event or rollout line shows the tier the server applied.
      effectiveMode: "UNKNOWN", usage: safeUsage(events.usage),
      usageBasis: events.usageBasis, finalMessage, durationMs: now() - start,
      processTreeExitConfirmed: execution.treeConfirmed, retryAllowed: outcome.status === "SUCCEEDED" };
  } catch {
    // After dispatch we cannot prove the child is gone, so the Writer lease must stay held.
    if (dispatched) report.processTreeUnconfirmed = true;
    return dispatched ? { status: "INDETERMINATE", code: "RUNNER_ERROR", retryAllowed: false,
      processTreeExitConfirmed: false, durationMs: now() - start } : blocked("RUNNER_ERROR");
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  }
}

// Writer mode: Owner-approved, one Writer per task and per worktree, confined to one linked worktree.
// Codex never pushes; Claude Main reviews the diff and performs any push.
const taskIdPattern = /^[A-Za-z0-9][\w.-]{0,127}$/;
const revisionPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const PUSH_DENIED_BASE = "oh-my-ai-writer-push-denied://";

// Raw stdout: callers trim single-value output themselves; -z lists must not be trimmed.
// Trace2 is switched off by environment, which wins over trace2.* settings. Git opens the trace file named there before
// it does anything else, so no check of the settings could come first.
function defaultGit(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    timeout: 60000, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0",
      GIT_TRACE2: "0", GIT_TRACE2_PERF: "0", GIT_TRACE2_EVENT: "0" } });
}

// Advertised refs of every configured remote. Read-only. A remote that cannot be read throws.
function remoteState(git, cwd) {
  return git(cwd, ["remote"]).split(/\r?\n/).filter(Boolean).sort()
    .map(name => `${name}\n${git(cwd, ["ls-remote", "--refs", name])}`).join("\0");
}

// The only settings accepted from a file that a Writer can edit. None of them changes what the calls here list, commit
// or read from a remote. Everything else is refused, so a setting this list does not know cannot slip through.
// Aliases and filters are not harmless: the user's own commands and the refusal to commit a filtered file rely on them.
const harmlessSettings = [/^color\./, /^core\.quotepath$/];

// The root directory below which `file` can be changed, or undefined. The path is followed one step at a time, as the
// system does, because a link anywhere on the way can sit inside a root while both ends are outside.
function rootOnTheWay(fs, roots, file) {
  const parts = text => text.split(path.sep === "\\" ? /[\\/]/ : "/").filter(part => part !== "" && part !== ".");
  const idOf = stat => `${stat.dev}:${stat.ino}`;
  let at = path.parse(file).root, links = 0;
  const rest = parts(file.slice(at.length));
  while (rest.length > 0) {
    const part = rest.shift();
    if (part === "..") { at = path.dirname(at); continue; }
    const root = roots.get(idOf(fs.lstatSync(at, { bigint: true })));
    if (root !== undefined) return root;
    const next = path.join(at, part);
    if (!fs.lstatSync(next).isSymbolicLink()) { at = next; continue; }
    if (++links > 40) throw new Error("too many symbolic links");
    const target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) at = path.parse(target).root;
    rest.unshift(...parts(path.isAbsolute(target) ? target.slice(at.length) : target));
  }
  return undefined;
}

// Settings that are not on the list above and come from a file inside a linked worktree of this repository, where a
// Writer can edit: git config can include a file from there. Settings from anywhere else (.git/config, user, system)
// are the user's own. A file in a worktree may include another one only without a condition and only inside the same
// worktree, because only that one is judged too. Returns names with the middle part masked: it can hold an address with a token, or a path.
function untrustedSettings(git, fs, cwd) {
  const linked = git(cwd, ["worktree", "list", "--porcelain"]).split("\n").filter(line => line.startsWith("worktree "))
    .slice(1).map(line => line.slice("worktree ".length));
  const roots = new Map();
  for (const dir of [cwd, ...linked]) {
    let real;
    try { real = fs.realpathSync.native(dir); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    const stat = fs.statSync(real, { bigint: true });
    roots.set(`${stat.dev}:${stat.ino}`, real);
  }
  const inside = (root, file) => { const rel = path.relative(root, file); return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
  const fields = git(cwd, ["config", "--list", "--show-origin", "--includes", "-z"]).split("\0");
  if (fields.length % 2 !== 1) throw new Error("unexpected config listing");
  const origins = new Map(), found = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const origin = fields[i], entry = fields[i + 1], cut = entry.indexOf("\n");
    const key = cut < 0 ? entry : entry.slice(0, cut), value = cut < 0 ? "" : entry.slice(cut + 1);
    if (origin === "command line:" || harmlessSettings.some(pattern => pattern.test(key))) continue;
    // Any origin that cannot be placed is refused, never taken for the user's own.
    const name = origin.startsWith("file:") && !inexact(origin) ? origin.slice("file:".length) : null;
    const file = name === null || path.isAbsolute(name) ? name : `${cwd}${path.sep}${name}`; // not joined: ".." must stay
    if (file !== null && !origins.has(file)) origins.set(file, rootOnTheWay(fs, roots, file));
    const root = file === null ? null : origins.get(file);
    if (root === undefined) continue;
    if (key === "include.path" && root !== null && !value.startsWith("~") &&
        !value.startsWith("%(") && inside(root, path.resolve(fs.realpathSync.native(path.dirname(file)), value))) continue;
    found.push(key.replace(/\.[^]*\./, ".*."));
  }
  return [...new Set(found)];
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

// Digest of the whole Owner approval record. The lease carries this digest as ownerApprovalRef,
// so editing target, scope or revision after approval changes the digest and the run is refused.
export function ownerApprovalDigest(approval) {
  return createHash("sha256").update(JSON.stringify(canonical(approval))).digest("hex");
}

// Scope entries: "dir/" covers every path under dir; "file" covers exactly that path.
function validScope(scope) {
  return Array.isArray(scope) && scope.length > 0 && scope.length <= 256 && scope.every(entry =>
    typeof entry === "string" && entry.length > 0 && entry.length <= 512 && !entry.startsWith("/") &&
    !/[\\\0]|^[A-Za-z]:/.test(entry) && !entry.split("/").some(segment => segment === "." || segment === ".."));
}

const inScope = (file, scope) => scope.some(entry => entry.endsWith("/") ? file.startsWith(entry) : file === entry);
const splitZ = text => text.split("\0").filter(Boolean);
// Git output is decoded as UTF-8, and bytes that are not valid become U+FFFD. Such a name matches nothing on disk, so
// a check would take the file for missing. Names used for a safety decision go through here and throw instead.
const inexact = text => text.includes("\ufffd");
export function exactPaths(names) {
  if (names.some(inexact)) throw new Error("git returned a name that is not valid UTF-8");
  return names;
}

// `pre` holds leading git options (e.g. -c flags) so the Writer commit path can isolate hooks and fsmonitor.
// The index is listed on its own: `git diff HEAD` cannot see a path that was staged and then reverted in the
// worktree, and a bare `git commit` would still commit that staged change.
const cachedPaths = (git, cwd, pre = []) =>
  splitZ(git(cwd, [...pre, "diff", "--cached", "--no-ext-diff", "-z", "--name-only", "--no-renames", "HEAD"]));
// Worktree against HEAD, plus untracked non-ignored files.
const worktreePaths = (git, cwd, pre = []) =>
  [...splitZ(git(cwd, [...pre, "diff", "--no-ext-diff", "-z", "--name-only", "--no-renames", "HEAD"])),
    ...splitZ(git(cwd, [...pre, "ls-files", "-z", "--others", "--exclude-standard"]))];

const commitPaths = (git, cwd, from, to) =>
  splitZ(git(cwd, ["diff", "--no-ext-diff", "-z", "--name-only", "--no-renames", from, to]));

// Filter drivers (RPL-238). `git add` runs filter.<name>.clean or .process as Main, and so do reads that compare a
// worktree file with the index (`git diff`, the index refresh in `git commit`). Returns the names of the drivers
// that can run a command on add, or that are marked required and therefore must not be skipped.
// "" as a value switches a command off, so a later empty value wins over an earlier command, as in git itself.
function filterDrivers(git, cwd) {
  const drivers = new Map();
  for (const entry of splitZ(git(cwd, ["config", "-z", "--list"]))) {
    const cut = entry.indexOf("\n"), key = cut < 0 ? entry : entry.slice(0, cut);
    const match = /^filter\.([^]*)\.(clean|process|required)$/.exec(key);
    if (!match) continue;
    const value = cut < 0 ? (match[2] === "required" ? "true" : "") : entry.slice(cut + 1);
    drivers.set(match[1], { ...drivers.get(match[1]), [match[2]]: value });
  }
  return [...drivers].filter(([, driver]) => driver.clean || driver.process ||
    (driver.required && !/^(false|no|off|0+)$/i.test(driver.required))).map(([name]) => name);
}

// Flags that keep every driver from running. They are never a way to commit a filtered file: that file is refused
// (see filteredFiles). A name that contains "=" or is not valid UTF-8 cannot be written as a -c flag, so it throws and
// the caller refuses.
function filterOffFlags(drivers) {
  exactPaths(drivers);
  if (drivers.some(name => name.includes("="))) throw new Error("filter driver name cannot be overridden");
  return drivers.flatMap(name => ["-c", `filter.${name}.clean=`, "-c", `filter.${name}.process=`,
    "-c", `filter.${name}.required=false`]);
}

// Files whose content `git add` would pass to one of the drivers. check-attr applies every attribute source (each
// directory, info/attributes, the user file) and runs no filter. Deleted files and symlinks are never filtered.
function filteredFiles(git, fs, cwd, files, drivers) {
  const regular = files.filter(file => {
    try { return fs.lstatSync(path.join(cwd, file)).isFile(); }
    catch (error) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false; throw error; }
  });
  if (regular.length === 0 || drivers.length === 0) return [];
  const hits = [];
  for (let start = 0; start < regular.length; start += 500) { // a fresh git-lfs worktree can list thousands of files
    const part = regular.slice(start, start + 500);
    const fields = git(cwd, ["check-attr", "-z", "filter", "--", ...part]).split("\0");
    if (fields.length !== part.length * 3 + 1) throw new Error("unexpected check-attr output");
    part.forEach((file, i) => { if (drivers.includes(fields[i * 3 + 2])) hits.push({ file, driver: fields[i * 3 + 2] }); });
  }
  return hits;
}

// .gitattributes files that can decide the attributes of `files` but are not exactly what `revision` holds. An ignore rule
// can hide such a file from every listing, so each parent directory is read directly. The name is matched without
// case because git reads it through the file system. CRLF is accepted for a checkout that converts line ends.
function untrustedAttributes(git, fs, cwd, files, revision) {
  const dirs = new Set([""]);
  for (const file of files) {
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) dirs.add(dir);
  }
  const found = [];
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(path.join(cwd, dir)); }
    catch (error) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue; throw error; }
    for (const name of names) if (name.toLowerCase() === ".gitattributes") found.push(path.posix.join(dir, name));
  }
  if (found.length === 0) return [];
  const trusted = new Map(splitZ(git(cwd, ["ls-tree", "-z", revision, "--", ...found])).map(entry => {
    const tab = entry.indexOf("\t");
    return [entry.slice(tab + 1), entry.slice(0, tab).split(" ")[2]];
  }));
  return found.filter(file => {
    const oid = trusted.get(file), full = path.join(cwd, file);
    if (!oid || !fs.lstatSync(full).isFile()) return true;
    const bytes = fs.readFileSync(full);
    const blobId = data => createHash(oid.length === 64 ? "sha256" : "sha1")
      .update(`blob ${data.length}\0`).update(data).digest("hex");
    return blobId(bytes) !== oid && blobId(Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1")) !== oid;
  }).sort();
}

// Paths recorded as a nested repository (mode 160000) in `git ls-files -s -z` output.
export const gitlinksIn = entries => exactPaths(splitZ(entries).filter(entry => entry.startsWith("160000 "))
  .map(entry => entry.slice(entry.indexOf("\t") + 1)));

// Nested repositories (gitlinks) with anything in their directory. Git never runs inside: their config can name
// commands. Files without a .git count too, because git does not report them either. One that is not initialized is an
// empty or missing directory. Any other error is thrown, so the caller refuses.
function populatedGitlinks(git, fs, cwd) {
  return [...new Set(gitlinksIn(git(cwd, ["ls-files", "-s", "-z"])))].filter(dir => {
    try { return fs.readdirSync(path.join(cwd, dir)).length > 0; }
    catch (error) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false; throw error; }
  });
}

// Identity of a file on disk. ctime is included because a process cannot set it back after a write.
const stampOf = stat => [stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
function fileStamp(fs, file) {
  try { return stampOf(fs.lstatSync(file, { bigint: true })); } catch { return null; }
}

// Tracked files that the index marks as "do not look" (assume-unchanged or skip-worktree), with their state on disk.
// `git diff` never reports a change to one, whatever the settings are. A sparse checkout has many, all missing.
function unwatchedFiles(git, fs, cwd) {
  const stateOf = file => {
    try { return stampOf(fs.lstatSync(path.join(cwd, file), { bigint: true })); }
    catch (error) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "missing"; throw error; }
  };
  return new Map(exactPaths(splitZ(git(cwd, ["ls-files", "-v", "-z"])).filter(entry => /^[a-zS] /.test(entry))
    .map(entry => entry.slice(2))).map(file => [file, stateOf(file)]));
}

// What the index recorded about each file when git last wrote or verified it, down to the nanosecond. Git keeps the
// low 32 bits of each number. A listing in another format yields no entry, so the file then counts as changed.
function indexStats(git, cwd) {
  const stats = new Map();
  const entry = /([^\0]+)\0  ctime: (\d+):(\d+)\n  mtime: (\d+):(\d+)\n  dev: \d+\tino: (\d+)\n  uid: \d+\tgid: \d+\n  size: (\d+)\tflags: [0-9a-f]+\n/gy;
  for (const [, file, ...numbers] of git(cwd, ["ls-files", "-z", "--debug"]).matchAll(entry)) {
    stats.set(file, numbers.map(BigInt));
  }
  return stats;
}
function untouchedSinceIndex(recorded, stat) {
  if (!recorded) return false;
  const low = value => BigInt.asUintN(32, value), second = 1000000000n;
  const [ctime, ctimeNs, mtime, mtimeNs, ino, size] = recorded;
  // Size 0 is git's own mark for "compare the content next time". The times and the inode still have to match.
  return low(stat.ctimeNs / second) === ctime && stat.ctimeNs % second === ctimeNs &&
    low(stat.mtimeNs / second) === mtime && stat.mtimeNs % second === mtimeNs &&
    low(stat.ino) === ino && (size === 0n || low(stat.size) === size);
}

// State of a clean worktree before a run, or null when it is dirty. No filter runs: an earlier run may have left
// content, attributes, a driver script or an included config file that decide what a filter command does. With filters
// off, an untouched git-lfs file can be listed too, because its stored form differs. Only such a file may stay, and
// only while it is exactly the file the index recorded. One that was merely touched counts as dirty until `git status`
// refreshes the index. Returns the stamps of the files that stay.
function cleanStart(git, fs, cwd) {
  if (cachedPaths(git, cwd).length > 0) return null;
  const drivers = filterDrivers(git, cwd);
  const listed = [...new Set(worktreePaths(git, cwd, filterOffFlags(drivers)))];
  const stamps = new Map();
  if (listed.length === 0) return stamps;
  const filtered = new Set(filteredFiles(git, fs, cwd, listed, drivers).map(({ file }) => file));
  if (listed.some(file => inexact(file) || !filtered.has(file))) return null;
  const recorded = indexStats(git, cwd);
  for (const file of listed) {
    const stat = fs.lstatSync(path.join(cwd, file), { bigint: true });
    if (!untouchedSinceIndex(recorded.get(file), stat)) return null;
    stamps.set(file, stampOf(stat));
  }
  return stamps;
}

// Push guard for the Codex child env, a best-effort layer. pushInsteadOf "" rewrites every push URL to a helper
// that does not exist, so `git push` fails even with an explicit URL or --no-verify. core.hooksPath adds a
// pre-push hook that also refuses. Both are GIT_CONFIG_* env vars, so a child that unsets them (`env -u`) and
// pushes is NOT stopped here. The real checks are in runCodexWriter: Main compares remote refs before and after
// the run, and the child gets an isolated HOME and an empty global git config, so ~/.gitconfig, ~/.git-credentials,
// ~/.ssh and gh credentials under HOME are not visible. System-level credential helpers are not covered.
export function writerGitGuard(stateRoot, { fs = fsDefault, platform = process.platform } = {}) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const guardDir = paths.join(stateRoot, "writer-git-guard");
  const hooksDir = paths.join(guardDir, "hooks");
  const home = paths.join(guardDir, "home");
  const globalConfig = paths.join(guardDir, "empty.gitconfig");
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(globalConfig, "");
  const hook = paths.join(hooksDir, "pre-push");
  fs.writeFileSync(hook, "#!/bin/sh\necho 'oh-my-ai writer: git push is blocked; Claude Main pushes after review.' >&2\nexit 1\n");
  fs.chmodSync(hook, 0o755);
  return { env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooksDir,
    GIT_CONFIG_KEY_1: `url.${PUSH_DENIED_BASE}.pushInsteadOf`, GIT_CONFIG_VALUE_1: "" } };
}

// Compare-and-delete. Node has no unlink-if-equal, so the file is first moved aside and only the moved bytes are
// compared: a record written after our check cannot be deleted by us. A mismatch is put back with link(), which
// fails instead of overwriting a lock created meanwhile; in that case the moved copy is kept for the operator.
// Returns "RELEASED", "MISSING", "CHANGED" (restored) or "CHANGED_KEPT_ASIDE".
function releaseIfUnchanged(fs, file, expected) {
  const aside = `${file}.release-${randomUUID()}`;
  try { fs.renameSync(file, aside); } catch (error) { return error?.code === "ENOENT" ? "MISSING" : "CHANGED"; }
  let seen = null;
  try { seen = fs.readFileSync(aside, "utf8"); } catch {}
  if (seen === expected) { try { fs.unlinkSync(aside); } catch {} return "RELEASED"; }
  try { fs.linkSync(aside, file); } catch { return "CHANGED_KEPT_ASIDE"; }
  try { fs.unlinkSync(aside); } catch {}
  return "CHANGED";
}

// RPL-534: a FAILED Writer result is appended to the repeated-failure ledger when deps.failureLedger is injected.
// Only FAILED is recorded; SUCCEEDED, BLOCKED and INDETERMINATE are not counted as failures.
// A ledger write that throws turns the result into INDETERMINATE: an unrecorded failure must not be retried.
// RPL-542 M-01: this runs inside runCodexWriterCore, before the Writer lock is released (see recordWriterFailure).
export async function runCodexWriter(input, deps = {}) {
  return runCodexWriterCore(input, deps);
}

// RPL-542 M-01: the record happens while the Writer lock is still held. A run that takes the lock next therefore
// always sees the failure. Writing it after the release would let that run spawn on a stale ledger.
// RPL-543 M-1: the record may be async (adapter). It is awaited, and only recorded === true counts as written.
// A rejected write, a missing answer, or recorded !== true is the same as an unrecorded failure: INDETERMINATE.
// RPL-534 사례 6: a Writer run killed by its time limit (INDETERMINATE/TIMEOUT) is recorded too, as "시간 초과".
// It is not a FAILED result, so the retry rule stays INDETERMINATE (retryAllowed false). Only the record is added.
const isRecordableWriterOutcome = outcome => outcome?.status === "FAILED" ||
  (outcome?.status === "INDETERMINATE" && outcome?.code === "TIMEOUT");

async function recordWriterFailure(outcome, deps = {}) {
  if (!isRecordableWriterOutcome(outcome) || typeof deps.failureLedger?.record !== "function") return outcome;
  const code = typeof outcome.code === "string" ? outcome.code : "FAILED";
  const invariantKey = `writer:${code.toLowerCase()}`;
  const strategy = code === "TIMEOUT" ? "writer 실행 시간 초과(TIMEOUT): 시간 한도에 걸려 강제 종료" : `writer 실행 실패: ${code}`;
  const headSha = /^[0-9a-f]{40}$/.test(outcome.writer?.postHead ?? "") ? outcome.writer.postHead : null;
  try {
    const decision = await deps.failureLedger.record({ scope: outcome.writer?.taskId, source: "writer", invariantKey,
      strategy, headSha });
    if (decision?.recorded !== true) throw new Error("ledger did not confirm the record");
    return { ...outcome, ledgerKey: invariantKey,
      failureLedger: { status: decision?.status ?? null, code: decision?.code ?? null,
        occurrences: decision?.occurrences ?? null } };
  } catch {
    return { ...outcome, status: "INDETERMINATE", code: "FAILURE_LEDGER_WRITE_FAILED", priorCode: code,
      retryAllowed: false };
  }
}

async function runCodexWriterCore(input, deps = {}) {
  // Single synchronous deep copy (frozen) of the whole request at entry, writerLease.ownerApproval included.
  // Every later check, including those after awaits (spawn, scope, commit), reads only this copy, so a caller
  // that widens scope or changes revision while the run is in flight cannot change what is verified.
  let request;
  try { request = snapshotRequest(input); } catch { return blocked("REQUEST_INVALID"); }
  // Function callbacks are captured once at entry, not re-read from the caller.
  const preStartCheck = request && typeof request === "object" ? request.preStartCheck : undefined;
  const preCommitCheck = request && typeof request === "object" ? request.preCommitCheck : undefined;
  const fs = deps.fs || fsDefault, env = deps.env || process.env;
  const platform = deps.platform || process.platform, now = deps.now || Date.now;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const stateRoot = deps.stateRoot || paths.join(env.XDG_STATE_HOME || paths.join(os.homedir(), ".local", "state"),
    "oh-my-ai");
  // Every git call of the Writer path goes through this function, so none can miss the isolation. The empty hooks dir
  // stops post-index-change and post-commit (--no-verify does not skip post-commit); core.fsmonitor=false stops the
  // fsmonitor command, which git runs whenever it reads the index. `git diff` must
  // not look inside nested repositories, whose config the Writer can edit. That has to be the command line option:
  // .gitmodules wins over a -c setting. A run never starts with one in place (see populatedGitlinks).
  // The stat settings are forced to git's defaults: with a relaxed one git takes a file whose size and mtime were kept
  // for unchanged, and only ctime gives the edit away. ignoreStat would hide every file that git stages or refreshes.
  const noHooks = paths.join(stateRoot, "writer-git-guard", "no-hooks");
  const git = (cwd, args) => {
    let at = 0;
    while (args[at] === "-c") at += 2;
    at = args[at] === "diff" ? at + 1 : 0;
    return (deps.git || defaultGit)(cwd, ["-c", `core.hooksPath=${noHooks}`, "-c", "core.fsmonitor=false",
      "-c", "core.trustctime=true", "-c", "core.checkStat=default", "-c", "core.ignoreStat=false",
      ...args.slice(0, at), ...(at > 0 ? ["--ignore-submodules=dirty"] : []), ...args.slice(at)]);
  };
  const lease = request?.writerLease;
  if (!lease || typeof lease !== "object" || !nonEmpty(lease.attemptId) || !nonEmpty(lease.ownerApprovalRef) ||
      typeof lease.taskId !== "string" || !taskIdPattern.test(lease.taskId)) {
    return blocked("WRITER_LEASE_REQUIRED");
  }
  const { taskId, attemptId, worktreePath, ownerApproval } = lease;
  if (request.sandbox !== undefined && request.sandbox !== "workspace-write") return blocked("SANDBOX_NOT_ALLOWED");
  if (typeof worktreePath !== "string" || !paths.isAbsolute(worktreePath)) return blocked("WRITER_WORKTREE_INVALID");
  if (request.cwd !== undefined && (typeof request.cwd !== "string" ||
      paths.resolve(request.cwd) !== paths.resolve(worktreePath))) return blocked("WRITER_WORKTREE_INVALID");
  // Opt-in commit after verification (RPL-228). Validated here so a bad message is refused before any spawn or lock.
  if (request.writerCommit !== undefined && typeof request.writerCommit !== "boolean") return blocked("REQUEST_INVALID");
  const commitMessage = request.writerCommitMessage ?? `chore(writer): ${taskId} 시도 ${attemptId} 변경 반영`;
  if (request.writerCommit === true && (typeof commitMessage !== "string" || !nonEmpty(commitMessage) ||
      commitMessage.length > 200 || /[\r\n\0]/.test(commitMessage))) return blocked("REQUEST_INVALID");

  // The Owner approval binds one task, one worktree, a scope and one revision.
  if (!ownerApproval || typeof ownerApproval !== "object" || ownerApproval.taskId !== taskId ||
      typeof ownerApproval.worktreePath !== "string" ||
      paths.resolve(ownerApproval.worktreePath) !== paths.resolve(worktreePath) ||
      typeof ownerApproval.revision !== "string" || !revisionPattern.test(ownerApproval.revision) ||
      !validScope(ownerApproval.scope)) return blocked("OWNER_APPROVAL_INVALID");
  if (ownerApprovalDigest(ownerApproval) !== lease.ownerApprovalRef) return blocked("OWNER_APPROVAL_MISMATCH");

  // Must be a linked worktree whose top level is the given path, never the main checkout.
  let worktree;
  try {
    const [gitDir, commonDir, top] = git(worktreePath, ["rev-parse", "--path-format=absolute",
      "--git-dir", "--git-common-dir", "--show-toplevel"]).trim().split(/\r?\n/);
    worktree = fs.realpathSync.native(worktreePath);
    if (fs.realpathSync.native(top) !== worktree) return blocked("WRITER_WORKTREE_INVALID");
    if (paths.resolve(gitDir) === paths.resolve(commonDir)) return blocked("WRITER_WORKTREE_INVALID");
  } catch { return blocked("WRITER_WORKTREE_INVALID"); }

  // Two O_EXCL records, neither with an expiry: one per task (binds task to its worktree) and one per
  // worktree (binds the worktree to its task). A record leaves only through release() below.
  const lockDir = paths.join(stateRoot, "writer-locks");
  const taskLock = paths.join(lockDir, `task-${taskId}.lock`);
  const worktreeLock = paths.join(lockDir, `worktree-${createHash("sha256").update(worktree).digest("hex")}.lock`);
  // ownerToken is random per acquire, so two runners with the same attemptId, worktree and clock never write equal records.
  const token = JSON.stringify({ taskId, attemptId, worktree, pid: process.pid, acquiredAt: now(),
    ownerToken: randomUUID() });
  const held = [];
  // The record text grows as children spawn, so release and rewrite compare against the current text.
  let current = token;
  const release = () => {
    for (const file of held.splice(0)) releaseIfUnchanged(fs, file, current);
  };
  const readRecord = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
  // Atomic replace (temp file + rename). Failure throws on purpose: a record without the child pids could be
  // released while a child still runs, so a mismatch leaves the lock held and needs the manual release.
  const rewrite = extra => {
    const next = JSON.stringify({ ...JSON.parse(token), ...extra });
    for (const file of held) {
      if (fs.readFileSync(file, "utf8") !== current) throw new Error("lock record changed underneath the writer");
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, next);
      fs.renameSync(tmp, file);
    }
    current = next;
  };
  // pgid of a detached child equals its pid; releaseWriterLock probes both the pid and the group.
  const processRecord = () => ({ pids: [...new Set([process.pid, ...report.pids])],
    pgids: platform === "win32" ? [] : [...new Set(report.pids)] });
  const takeLock = (file, heldCode) => {
    try { fs.mkdirSync(lockDir, { recursive: true }); fs.writeFileSync(file, token, { flag: "wx" }); held.push(file); return null; }
    catch (error) {
      if (error?.code !== "EEXIST") return blocked("WRITER_LEASE_UNAVAILABLE");
      return blocked(heldCode(readRecord(file)));
    }
  };
  const blockedAtLock = takeLock(taskLock, record => record && record.worktree !== worktree
    ? "WRITER_TASK_BOUND_ELSEWHERE" : "WRITER_LEASE_HELD")
    || takeLock(worktreeLock, record => record && record.taskId !== taskId ? "WRITER_WORKTREE_HELD" : "WRITER_LEASE_HELD");
  if (blockedAtLock) { release(); return blockedAtLock; }

  // Released only when no process can still be running. An unconfirmed process tree keeps both records.
  // onChild runs right after every spawn and records the child pid and group in the lock before it can act.
  // If the write fails, the child is killed here, because nothing would otherwise keep track of it.
  const report = { processTreeUnconfirmed: false, pids: [], onChild: child => {
    if (!Number.isInteger(child.pid)) throw new Error("spawned child has no pid");
    report.pids.push(child.pid);
    try { rewrite(processRecord()); }
    catch (error) {
      try { process.kill(platform === "win32" ? child.pid : -child.pid, "SIGKILL"); } catch {}
      throw error;
    }
  } };
  const head = () => git(worktree, ["rev-parse", "HEAD"]).trim();
  // With filters off, an untouched file whose stored form differs from its worktree form (git-lfs) can be listed as
  // changed. Those files are recorded while the tree is known to be clean, and stay excluded while untouched.
  let convertedAtStart = new Map();
  const touchedSinceStart = file => {
    const stamp = convertedAtStart.get(file);
    return !stamp || stamp !== fileStamp(fs, path.join(worktree, file));
  };
  // Files git does not watch are compared with their state at the start. One marked during the run counts as changed.
  let unwatchedAtStart = new Map();
  const unwatchedChanges = () => {
    const current = unwatchedFiles(git, fs, worktree);
    return [...current].filter(([file, state]) => unwatchedAtStart.get(file) !== state).map(([file]) => file);
  };
  // No gitlink had content at the start, so one that has some now was filled during the run and counts as changed.
  const changedPaths = pre => [...worktreePaths(git, worktree, pre).filter(touchedSinceStart),
    ...unwatchedChanges(), ...populatedGitlinks(git, fs, worktree)];
  // Puts the index back after a refusal that follows our own `git add`. Only called once the index was verified to
  // hold nothing but our own staging. It takes git's index.lock and acts only while that is still what is there.
  const restoreIndex = ({ file, before, stagedEntries }) => {
    const lock = `${file}.lock`;
    let held = false;
    try {
      fs.writeFileSync(lock, before, { flag: "wx", mode: fs.statSync(file).mode & 0o777 });
      held = true;
      // Two different names can decode to the same text, so an equal listing proves nothing when one is inexact.
      if (inexact(stagedEntries) || git(worktree, ["ls-files", "-s", "-z"]) !== stagedEntries) return;
      fs.renameSync(lock, file);
      held = false;
    } catch {} finally { if (held) { try { fs.unlinkSync(lock); } catch {} } }
  };
  // Writer commit (RPL-228, opt-in, runs only after every verification pass). Main commits the verified in-scope
  // changes; the sandboxed child cannot write the common git dir, so it never commits them itself.
  // Every check that can refuse runs BEFORE `git add`/`commit`. After the commit, the result is re-verified, and a
  // failure there is INDETERMINATE: a half-done commit is never reported as success.
  const commitVerified = (outcome, scope) => {
    let staging = null;
    const failed = (extra = {}) => {
      let current = null;
      try { current = head(); } catch {}
      if (staging && current === outcome.writer.postHead) restoreIndex(staging);
      return { ...outcome, ...extra, status: "INDETERMINATE", code: "WRITER_COMMIT_FAILED", retryAllowed: false,
        writer: { ...outcome.writer, postHead: current ?? outcome.writer.postHead } };
    };
    try {
      if (head() !== outcome.writer.postHead) return failed();
      // The index must equal HEAD before Main stages anything. A pre-staged or hidden change would otherwise be
      // committed by `git commit` even though the verification never looked at it.
      if (cachedPaths(git, worktree).length > 0) return failed();
      const drivers = filterDrivers(git, worktree);
      const safe = filterOffFlags(drivers);
      const pending = exactPaths([...new Set(changedPaths(safe))].sort());
      if (pending.length === 0) return outcome;
      if (pending.some(file => !inScope(file, scope))) return failed();
      // Git would leave out a change to a file it does not watch, so the commit could not match what was verified.
      if (unwatchedChanges().length > 0) return failed();
      // Attributes can name a filter whose command comes from Main's config and would run as Main. A Writer-authored
      // .gitattributes is refused, and so is any file that attributes already in place send to such a filter.
      if (pending.some(file => path.posix.basename(file).toLowerCase() === ".gitattributes")) return failed();
      // A nested repository (an untracked one is listed as "dir/", a tracked one has mode 160000) is never committed.
      const isDirectory = file => {
        try { return fs.lstatSync(path.join(worktree, file)).isDirectory(); }
        catch (error) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false; throw error; }
      };
      const refuseUnsafe = names => {
        const links = new Set(gitlinksIn(git(worktree, ["ls-files", "-s", "-z"])));
        if (pending.some(file => links.has(file) || isDirectory(file))) return failed();
        const attributes = untrustedAttributes(git, fs, worktree, pending, outcome.writer.preHead);
        if (attributes.length > 0) return failed({ attributesBlocked: attributes.slice(0, 50) });
        const hits = filteredFiles(git, fs, worktree, pending, names);
        return hits.length > 0 ? failed({ filterBlocked: hits.slice(0, 50) }) : null;
      };
      const refused = refuseUnsafe(drivers);
      if (refused) return refused;
      const configValue = key => git(worktree, ["config", "--get", key]).trim();
      if (!configValue("user.name") || !configValue("user.email")) return failed();
      const index = git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).replace(/\r?\n$/, "");
      const before = fs.readFileSync(index);
      git(worktree, [...safe, "add", "--", ...pending]);
      const stagedEntries = git(worktree, ["ls-files", "-s", "-z"]);
      // After staging: the index must hold exactly the pending paths, and must match the worktree for each of them.
      const staged = [...new Set(cachedPaths(git, worktree))].sort();
      if (staged.join("\0") !== pending.join("\0")) return failed();
      if (splitZ(git(worktree, [...safe, "diff", "--no-ext-diff", "-z", "--name-only", "--no-renames"]))
        .some(touchedSinceStart)) return failed();
      // Only now is it known that the index holds our staging and nobody else's. An earlier refusal leaves the index
      // alone, because putting it back could drop a change that someone else staged meanwhile.
      staging = { file: index, before, stagedEntries };
      if (splitZ(git(worktree, ["ls-files", "-z", "--others", "--exclude-standard"])).length > 0) return failed();
      // Attributes or drivers may have changed since the check above. Filters were off during `git add`, so a file
      // that is filtered now was staged unconverted and must not be committed.
      const refusedLate = refuseUnsafe(filterDrivers(git, worktree));
      if (refusedLate) return refusedLate;
      git(worktree, [...safe, "commit", "--no-verify", "-q", "-m", commitMessage]);
      const newHead = head();
      const postHead = outcome.writer.postHead;
      if (newHead === postHead || git(worktree, ["rev-parse", "HEAD^"]).trim() !== postHead) return failed();
      const committed = [...new Set(commitPaths(git, worktree, postHead, newHead))].sort();
      if (committed.join("\0") !== pending.join("\0") || committed.some(file => !inScope(file, scope))) return failed();
      if (cachedPaths(git, worktree).length > 0 || changedPaths(safe).length > 0) return failed();
      return { ...outcome, writer: { ...outcome.writer, commit: newHead, postHead: newHead } };
    } catch {
      return failed();
    }
  };
  try {
    const settled = await (async () => {
    let preHead;
    try { preHead = head(); } catch { return blocked("WRITER_WORKTREE_INVALID"); }
    if (preHead !== ownerApproval.revision) return blocked("REVISION_MISMATCH");
    try { fs.mkdirSync(noHooks, { recursive: true }); } catch { return blocked("WRITER_GUARD_UNAVAILABLE"); }
    // `git diff` does not look inside nested repositories here, so uncommitted work in one could not be seen and Codex
    // could overwrite it. The run is refused before anything starts; deeper nesting sits inside one of these.
    const nestedRefusal = () => {
      let nested;
      try { nested = populatedGitlinks(git, fs, worktree); } catch { return blocked("WRITER_GUARD_UNAVAILABLE"); }
      return nested.length > 0
        ? { ...blocked("WRITER_NESTED_REPOSITORY"), nestedRepositories: nested.slice(0, 50) } : null;
    };
    // Before the first read of file content: in a partial clone that read can already contact a remote. Only masked
    // setting names are reported, a value can hold a secret.
    let untrustedConfig;
    try { untrustedConfig = untrustedSettings(git, fs, worktree); } catch { return blocked("WRITER_GUARD_UNAVAILABLE"); }
    if (untrustedConfig.length > 0) {
      return { ...blocked("WRITER_CONFIG_UNTRUSTED"), configBlocked: untrustedConfig.slice(0, 50) };
    }
    const nestedAtEntry = nestedRefusal();
    if (nestedAtEntry) return nestedAtEntry;
    try {
      convertedAtStart = cleanStart(git, fs, worktree);
      unwatchedAtStart = unwatchedFiles(git, fs, worktree);
    } catch { return blocked("WRITER_GUARD_UNAVAILABLE"); }
    if (convertedAtStart === null) return blocked("WRITER_WORKTREE_DIRTY");
    let remoteBefore;
    try { remoteBefore = remoteState(git, worktree); } catch { return blocked("WRITER_REMOTE_UNVERIFIED"); }
    let guardEnv;
    try {
      const configured = key => { try { return git(worktree, ["config", "--get", key]).trim() || null; } catch { return null; } };
      // HOME is isolated, so the child cannot read the Owner's git identity. Commit identity comes from Main instead.
      const name = configured("user.name"), email = configured("user.email");
      guardEnv = { ...writerGitGuard(stateRoot, { fs, platform }).env,
        CODEX_HOME: deps.codexHome || env.CODEX_HOME || path.join(os.homedir(), ".codex"),
        ...(name ? { GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name } : {}),
        ...(email ? { GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email } : {}) };
    } catch { return blocked("WRITER_GUARD_UNAVAILABLE"); }

    // The revision check above ran before the guard setup. Re-check right before spawn so a HEAD that moved
    // in between never runs. This narrows the window; it cannot close it, because git has no lock here.
    let spawnHead;
    try { spawnHead = head(); } catch { return blocked("WRITER_WORKTREE_INVALID"); }
    if (spawnHead !== ownerApproval.revision) return blocked("REVISION_MISMATCH");

    // RPL-542 M-01: the failure ledger is read again while the Writer lock is held, right before spawn. A STOP or
    // CHECKPOINT recorded by the run that held the lock before this one is visible here. The gate returns null
    // when the run may start. A throw, or any unknown answer, fails closed.
    if (typeof deps.failureGate === "function") {
      let decision;
      try { decision = deps.failureGate(); } catch { return blocked("FAILURE_LEDGER_UNAVAILABLE"); }
      if (decision !== null && decision !== undefined) {
        if (decision.status !== "STOP" && decision.status !== "CHECKPOINT") return blocked("FAILURE_LEDGER_UNAVAILABLE");
        return blocked(`FAILURE_LEDGER_${decision.status}`);
      }
    }

    const roots = Array.isArray(request.worktreeRoots) ? request.worktreeRoots : [];
    // Owner approval re-check, awaited by runCodex after its async prep and right before the exec spawn.
    // Falsy or throwing means not approved. preStartCheck is called exactly once per run, at that point.
    const beforeExecAsync = async () => {
      if (!preStartCheck) return true;
      try { return (await preStartCheck.call(request)) === true; } catch { return false; }
    };
    // Synchronous HEAD gate run by runCodex immediately before the exec spawn (see runCodex).
    const beforeExecSync = () => {
      const nested = nestedRefusal();
      if (nested) return nested;
      let current;
      try { current = head(); } catch { return blocked("WRITER_WORKTREE_INVALID"); }
      return current === ownerApproval.revision ? null : blocked("REVISION_MISMATCH");
    };
    const result = await runCodex({ ...request, cwd: worktree, worktreeRoots: [worktreePath, ...roots] },
      deps, "workspace-write", report, guardEnv, { beforeExecAsync, beforeExecSync });
    let postHead = null;
    try { postHead = head(); } catch {}
    const outcome = { ...result, writer: { taskId, attemptId, worktreePath, preHead, postHead } };
    if (report.processTreeUnconfirmed) return outcome;

    // Codex may have edited a config file that git includes. Nothing below may run with a setting from there.
    try { untrustedConfig = untrustedSettings(git, fs, worktree); } catch { untrustedConfig = null; }
    if (untrustedConfig === null || untrustedConfig.length > 0) {
      return { ...outcome, status: "INDETERMINATE", priorCode: outcome.code ?? null, retryAllowed: false,
        ...(untrustedConfig ? { code: "WRITER_CONFIG_UNTRUSTED", configBlocked: untrustedConfig.slice(0, 50) }
          : { code: "WRITER_REMOTE_UNVERIFIED" }) };
    }

    // Main verifies that no ref moved on any remote. This catches pushes that bypassed the env guard.
    let remoteAfter = null;
    try { remoteAfter = remoteState(git, worktree); } catch {}
    if (remoteAfter === null) return { ...outcome, status: "INDETERMINATE", code: "WRITER_REMOTE_UNVERIFIED", retryAllowed: false };
    if (remoteAfter !== remoteBefore) {
      return { ...outcome, status: "FAILED", priorCode: outcome.code ?? null, code: "WRITER_REMOTE_CHANGED",
        retryAllowed: false };
    }

    // Scope covers committed range preHead..postHead, staged/unstaged changes and untracked files.
    let changed = null;
    if (postHead !== null) {
      try {
        // Listed with filters off: this read must not run one on Writer content.
        const uncommitted = [...cachedPaths(git, worktree),
          ...changedPaths(filterOffFlags(filterDrivers(git, worktree)))];
        changed = [...new Set([...commitPaths(git, worktree, preHead, postHead), ...uncommitted])];
      } catch { changed = null; }
    }
    if (changed === null) return { ...outcome, status: "INDETERMINATE", code: "WRITER_SCOPE_UNVERIFIED", retryAllowed: false };
    const outOfScope = changed.filter(file => !inScope(file, ownerApproval.scope));
    if (outOfScope.length > 0) {
      return { ...outcome, status: "FAILED", priorCode: outcome.code ?? null, code: "WRITER_SCOPE_VIOLATION",
        retryAllowed: false, outOfScope: outOfScope.slice(0, 50), changedCount: changed.length };
    }
    if (request.writerCommit === true && outcome.status === "SUCCEEDED") {
      // RPL-229: the caller's last word before the commit, e.g. an approval revoked during the run. Only `true` passes.
      // A refusal leaves the changes uncommitted for a human and is never retried by itself.
      if (preCommitCheck !== undefined) {
        let approved = false;
        try { approved = (await preCommitCheck.call(request, Object.freeze([...changed]))) === true; } catch {}
        if (!approved) return { ...outcome, status: "INDETERMINATE", code: "WRITER_COMMIT_REFUSED", retryAllowed: false };
      }
      return commitVerified(outcome, ownerApproval.scope);
    }
    return outcome;
    })();
    // RPL-542 M-01: the failure record is written here, before the finally below releases the Writer lock.
    return await recordWriterFailure(settled, deps);
  } finally {
    if (report.processTreeUnconfirmed) rewrite({ ...processRecord(), processTreeUnconfirmed: true }); else release();
  }
}

export function defaultWriterStateRoot(env = process.env) {
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "oh-my-ai");
}

// True when the pid or its process group still exists. EPERM means it exists but is not ours: alive.
function liveProcess(pid, kill) {
  const probe = target => { try { kill(target, 0); return true; } catch (error) { return error.code === "EPERM"; } };
  return probe(pid) || probe(-pid);
}

// Owner identity of a lock record. Null when unreadable, so an unreadable record never matches another one.
function ownerOf(raw) {
  try {
    const record = JSON.parse(raw);
    return JSON.stringify([record.taskId, record.attemptId, record.pid, record.acquiredAt, record.ownerToken]);
  } catch { return null; }
}

// Operator-only manual release. No time-based release exists; this command is the only way to clear a
// record. It refuses while any recorded process is alive, and every release is appended to audit.log.
export function releaseWriterLock(taskId, { by, reason, stateRoot = defaultWriterStateRoot(), fs = fsDefault,
  kill = process.kill.bind(process), now = Date.now, platform = process.platform } = {}) {
  const reject = code => ({ status: "BLOCKED", code, taskId: typeof taskId === "string" ? taskId : null });
  if (typeof taskId !== "string" || !taskIdPattern.test(taskId) || !nonEmpty(by) || !nonEmpty(reason)) {
    return reject("REQUEST_INVALID");
  }
  if (platform === "win32") return reject("LOCK_STATE_UNKNOWN");
  const lockDir = path.join(stateRoot, "writer-locks");
  const taskLock = path.join(lockDir, `task-${taskId}.lock`);
  let taskRaw;
  try { taskRaw = fs.readFileSync(taskLock, "utf8"); } catch { return reject("LOCK_NOT_FOUND"); }
  let record;
  try { record = JSON.parse(taskRaw); } catch { return reject("LOCK_STATE_UNKNOWN"); }
  if (typeof record?.worktree !== "string" || !Number.isInteger(record.pid) || record.pid <= 0) {
    return reject("LOCK_STATE_UNKNOWN");
  }
  const listed = [...(Array.isArray(record.pids) ? record.pids : []),
    ...(Array.isArray(record.pgids) ? record.pgids : [])];
  if (record.processTreeUnconfirmed === true && listed.length === 0) return reject("LOCK_STATE_UNKNOWN");
  const pids = [...new Set([record.pid, ...listed])];
  if (pids.some(pid => !Number.isInteger(pid) || pid <= 0)) return reject("LOCK_STATE_UNKNOWN");
  if (pids.some(pid => liveProcess(pid, kill))) return { ...reject("LOCK_PROCESS_ALIVE"), pids };

  const worktreeLock = path.join(lockDir, `worktree-${createHash("sha256").update(record.worktree).digest("hex")}.lock`);
  const worktreeRaw = (() => { try { return fs.readFileSync(worktreeLock, "utf8"); } catch { return null; } })();
  // Both records must name the same owner. A worktree record written by another owner is not ours to drop, so
  // nothing is removed (fail-closed). A missing worktree record is fine: only the task record is released.
  if (worktreeRaw !== null && ownerOf(worktreeRaw) !== ownerOf(taskRaw)) {
    return { ...reject("LOCK_OWNER_MISMATCH"), pids, worktreeRecordPresent: true };
  }
  const at = new Date(now()).toISOString();
  fs.mkdirSync(lockDir, { recursive: true });
  // Compare-and-delete on what was inspected. If the task lock changed since inspection, another owner took it:
  // nothing is removed and the release is refused. A worktree record that changed is kept; it is not ours to drop.
  const taskOutcome = releaseIfUnchanged(fs, taskLock, taskRaw);
  if (taskOutcome !== "RELEASED") return { ...reject("LOCK_CHANGED_DURING_RELEASE"), pids, taskOutcome };
  const worktreeOutcome = worktreeRaw === null ? "MISSING" : releaseIfUnchanged(fs, worktreeLock, worktreeRaw);
  fs.appendFileSync(path.join(lockDir, "audit.log"), JSON.stringify({ at, by, reason, taskId,
    worktree: record.worktree, pids, lockRecord: record, worktreeRecordPresent: worktreeRaw !== null,
    worktreeOutcome }) + "\n");
  const removed = [path.basename(taskLock), ...(worktreeOutcome === "RELEASED" ? [path.basename(worktreeLock)] : [])];
  return { status: "RELEASED", taskId, by, at, released: removed };
}

// Single dispatch for the existing CLI entry: a writerLease selects Writer mode, otherwise the read-only contract.
export function runCodexRequest(request, deps = {}) {
  return request?.writerLease !== undefined ? runCodexWriter(request, deps) : runCodexReadOnly(request, deps);
}
