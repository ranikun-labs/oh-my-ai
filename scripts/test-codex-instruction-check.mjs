#!/usr/bin/env node
// Global Codex instruction precheck (RPL-120). Unit cases for lib/codex-instruction-check.mjs, plus the runner
// wiring: read-only, RESUME and Writer must refuse before any child process starts (spawn count 0), and an
// instruction file that changes between the check and the exec spawn must refuse with INSTRUCTIONS_CHANGED.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCodexInstructions, missingLinePrefixes, missingSections, REQUIRED_INSTRUCTION_LINE_PREFIXES,
  REQUIRED_INSTRUCTION_SECTIONS, resolveCodexHome, MAX_INSTRUCTION_BYTES } from "./lib/codex-instruction-check.mjs";
import { runCodexReadOnly, runCodexWriter, ownerApprovalDigest } from "./lib/cross-runtime-codex-runner.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "instruction-check-tests-"));
const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const node = fs.realpathSync.native(process.execPath);
const harnessPath = fileURLToPath(new URL("../AGENTS.md", import.meta.url));
const harness = fs.readFileSync(harnessPath, "utf8");
const thread = "00000000-0000-0000-0000-000000000001";
let count = 0;
let seq = 0;

async function test(name, fn) {
  try { await fn(); count++; } catch (error) { error.message = `${name}: ${error.message}`; throw error; }
}

const dirWith = (content, name = "AGENTS.md") => {
  const dir = fs.mkdtempSync(path.join(root, "codex-home-"));
  if (content !== undefined) fs.writeFileSync(path.join(dir, name), content);
  return dir;
};
const envFor = dir => ({ CODEX_HOME: dir });
const check = dir => checkCodexInstructions(envFor(dir), { platform: "linux" });
// Removes one "## <name>" block (heading up to the next "## " heading).
function dropSection(text, name) {
  const lines = text.split("\n");
  const start = lines.findIndex(line => line.startsWith(`## ${name}`));
  assert.ok(start >= 0, `harness has no section ${name}`);
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  if (end < 0) end = lines.length;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}
// Keeps the heading but drops its body.
function emptySection(text, name) {
  const lines = text.split("\n");
  const start = lines.findIndex(line => line.startsWith(`## ${name}`));
  assert.ok(start >= 0, `harness has no section ${name}`);
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return [...lines.slice(0, start + 1), ...(end < 0 ? [] : lines.slice(end))].join("\n");
}

// Runner fixture: real node runs fake-codex; every spawn is recorded so refusals can be proven to spawn nothing.
function runnerFixture({ home, scenario = "ok", extra = {} }) {
  const calls = [];
  const env = { ...process.env, CODEX_HOME: home, XDG_CONFIG_HOME: policyFixture() };
  const shim = (exe, args, options) => {
    calls.push({ exe, args, env: options?.env });
    if (exe !== node) return spawn(exe, args, options);
    return spawn(process.execPath, [fake, ...args], { ...options,
      env: { ...options.env, FAKE_CODEX_SCENARIO: scenario } });
  };
  const killTree = async ({ child }) => { try { child.kill("SIGKILL"); } catch {} return true; };
  const request = { mode: "NEW", model: "test-model", effort: "low", cwd: root, promptText: "marker",
    timeoutMs: 5000, usageCeilingPercent: 80, configuredExecutablePath: node, worktreeRoots: [root] };
  const deps = { spawn: shim, env, codexHome: home, tmpDir: root, killTree, modelPolicyRole: "reader",
    runtimeCapabilities: runtimeEvidence(), ...extra };
  return { request, deps, calls };
}
const execSpawns = calls => calls.filter(call => call.args?.[0] === "exec").length;

const activePolicy = {
  schema_version: 1, policy_version: "test-v1", previous_version: null, status: "ACTIVE",
  approved_by: "test-owner", approved_at: "2026-12-04T00:00:00Z",
  models: [{ provider: "openai", family: "test-family", version: "1", id: "test-model", enabled: true,
    efforts: { low: true, medium: true, high: true, xhigh: false, max: false },
    modes: { standard: true, fast: false } }],
  roles: { reader: { allowed: [{ provider: "openai", model: "test-model", effort: "low", mode: "standard" }], default: [] },
    writer: { allowed: [{ provider: "openai", model: "test-model", effort: "low", mode: "standard" }], default: [] } },
};
const runtimeEvidence = () => ({ openai: { models: ["test-model"], efforts: ["low", "medium", "high"],
  modes: ["standard"], by_model: { "test-model": { efforts: ["low", "medium", "high"], modes: ["standard"] } } } });
function policyFixture() {
  const xdg = fs.mkdtempSync(path.join(root, "xdg-"));
  fs.mkdirSync(path.join(xdg, "oh-my-ai"));
  fs.writeFileSync(path.join(xdg, "oh-my-ai", "model-policy.json"), JSON.stringify(activePolicy));
  return xdg;
}

try {
  // ---- unit: presence and shape ----
  await test("no AGENTS.md is refused as missing", async () => {
    const r = check(dirWith(undefined));
    assert.equal(r.status, "BLOCKED"); assert.equal(r.code, "INSTRUCTIONS_MISSING");
  });
  await test("empty file is refused as missing", async () => {
    assert.equal(check(dirWith("")).code, "INSTRUCTIONS_MISSING");
    assert.equal(check(dirWith("  \n\t\n")).code, "INSTRUCTIONS_MISSING");
  });
  await test("broken symlink is refused as missing", async () => {
    const dir = dirWith(undefined);
    fs.symlinkSync(path.join(root, "does-not-exist.md"), path.join(dir, "AGENTS.md"));
    assert.equal(check(dir).code, "INSTRUCTIONS_MISSING");
  });
  await test("a directory named AGENTS.md is refused as missing", async () => {
    const dir = dirWith(undefined);
    fs.mkdirSync(path.join(dir, "AGENTS.md"));
    assert.equal(check(dir).code, "INSTRUCTIONS_MISSING");
  });
  await test("invalid UTF-8 is refused as incomplete", async () => {
    const r = check(dirWith(Buffer.from([0xff, 0xfe, 0x00, 0x41])));
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE"); assert.equal(r.invalidUtf8, true);
  });
  await test("a file over 1 MiB is refused as incomplete", async () => {
    const r = check(dirWith("a".repeat(MAX_INSTRUCTION_BYTES + 1)));
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE"); assert.equal(r.tooLarge, true);
  });

  // ---- unit: completeness ----
  await test("harness copy passes with matchesHarness true", async () => {
    const r = check(dirWith(harness));
    assert.equal(r.status, "READY"); assert.equal(r.file, "AGENTS.md"); assert.equal(r.matchesHarness, true);
    assert.match(r.sha256, /^[0-9a-f]{64}$/);
  });
  await test("the file cut in the middle of the last section is refused as truncated", async () => {
    // Cut inside the last section's body: every heading is present, only the tail is gone.
    const cut = harness.slice(0, harness.indexOf("\n## 스킬 사용 로그") + 200);
    const r = check(dirWith(cut));
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE"); assert.equal(r.truncated, true);
  });
  await test("a file cut at half its length is refused as incomplete", async () => {
    const r = check(dirWith(harness.slice(0, Math.floor(harness.length / 2))));
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE");
    assert.ok(r.missing.length > 0 || r.truncated === true);
  });
  await test("one deleted required section is named in missing", async () => {
    const r = check(dirWith(dropSection(harness, "품질 기준")));
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE"); assert.deepEqual(r.missing, ["품질 기준"]);
  });
  await test("a required section with an empty body is named in missing", async () => {
    const r = check(dirWith(emptySection(harness, "Execution Policy")));
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE"); assert.deepEqual(r.missing, ["Execution Policy"]);
  });
  await test("a heading that appears only inside a code fence does not count", async () => {
    const text = dropSection(harness, "Git / GitHub 작업 원칙") +
      "\n```\n## Git / GitHub 작업 원칙\nexample\n```\n";
    assert.deepEqual(missingSections(text), ["Git / GitHub 작업 원칙"]);
    assert.equal(check(dirWith(text)).code, "INSTRUCTIONS_INCOMPLETE");
  });
  await test("the whole required list is one exported constant of nine names", async () => {
    assert.equal(REQUIRED_INSTRUCTION_SECTIONS.length, 9);
    assert.ok(REQUIRED_INSTRUCTION_SECTIONS.includes("스킬 사용 로그"));
  });
  await test("the repository AGENTS.md satisfies every required section and line (contract)", async () => {
    assert.deepEqual(missingSections(harness), []);
    assert.deepEqual(missingLinePrefixes(harness), []);
  });
  await test("a removed merge-approval line is named in missing", async () => {
    const text = harness.split("\n").filter(line => !line.startsWith("  - **보고만 하는 병합")).join("\n");
    assert.deepEqual(missingLinePrefixes(text), ["  - **보고만 하는 병합"]);
    assert.equal(check(dirWith(text)).code, "INSTRUCTIONS_INCOMPLETE");
  });
  await test("the required list agrees with the size contract MUST_KEEP (same nine names or 품질 기준·스킬 사용 로그)", async () => {
    const sizeText = fs.readFileSync(fileURLToPath(new URL("./test-codex-agents-size.mjs", import.meta.url)), "utf8");
    const block = /const MUST_KEEP = \[([\s\S]*?)\];/.exec(sizeText);
    assert.ok(block, "MUST_KEEP block not found in test-codex-agents-size.mjs");
    const mustKeep = [...block[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]);
    for (const name of REQUIRED_INSTRUCTION_SECTIONS) {
      const ok = mustKeep.includes(`## ${name}`) || name === "품질 기준" || name === "스킬 사용 로그";
      assert.ok(ok, `required section ${name} is neither in MUST_KEEP nor 품질 기준·스킬 사용 로그`);
    }
    for (const prefix of REQUIRED_INSTRUCTION_LINE_PREFIXES) {
      assert.ok(sizeText.includes(`"${prefix}`), `line prefix is not in test-codex-agents-size.mjs: ${prefix}`);
    }
  });

  // ---- unit: override precedence (Codex uses AGENTS.override.md when it has content) ----
  await test("a complete override wins over a broken AGENTS.md", async () => {
    const dir = dirWith("", "AGENTS.md");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "broken");
    fs.writeFileSync(path.join(dir, "AGENTS.override.md"), harness);
    const r = check(dir);
    assert.equal(r.status, "READY"); assert.equal(r.file, "AGENTS.override.md"); assert.equal(r.matchesHarness, true);
  });
  await test("an incomplete override is refused even when AGENTS.md is complete", async () => {
    const dir = dirWith(harness);
    fs.writeFileSync(path.join(dir, "AGENTS.override.md"), dropSection(harness, "대화 규칙"));
    const r = check(dir);
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE"); assert.equal(r.file, "AGENTS.override.md");
    assert.deepEqual(r.missing, ["대화 규칙"]);
  });
  await test("an empty override falls back to a complete AGENTS.md", async () => {
    const dir = dirWith(harness);
    fs.writeFileSync(path.join(dir, "AGENTS.override.md"), "   \n");
    const r = check(dir);
    assert.equal(r.status, "READY"); assert.equal(r.file, "AGENTS.md");
  });
  await test("an override that is a directory is refused, not skipped", async () => {
    const dir = dirWith(harness);
    fs.mkdirSync(path.join(dir, "AGENTS.override.md"));
    assert.equal(check(dir).code, "INSTRUCTIONS_MISSING");
  });

  // ---- unit: user-written file with the required sections ----
  await test("a user-written AGENTS.md with every required section passes with matchesHarness false", async () => {
    const userText = "# 내 지침\n\n" + REQUIRED_INSTRUCTION_SECTIONS.map(name => `## ${name}\n\n내용 ${name}\n`).join("\n") +
      "\n" + REQUIRED_INSTRUCTION_LINE_PREFIXES.map(prefix => `${prefix}내용\n`).join("");
    const r = check(dirWith(userText));
    assert.equal(r.status, "READY"); assert.equal(r.matchesHarness, false);
  });

  // ---- unit: home resolution (the child's own env, not the dispatcher's deps) ----
  await test("home comes from the child env: CODEX_HOME, then HOME/.codex, then the OS home (absolute only)", async () => {
    assert.deepEqual(resolveCodexHome({ CODEX_HOME: "/a", HOME: "/b" }, { platform: "linux" }), { status: "READY", dir: "/a" });
    assert.deepEqual(resolveCodexHome({ HOME: "/b" }, { platform: "linux" }), { status: "READY", dir: "/b/.codex" });
    assert.deepEqual(resolveCodexHome({ HOME: "" }, { platform: "linux", homedir: () => "/c" }), { status: "READY", dir: "/c/.codex" });
    assert.deepEqual(resolveCodexHome({ codex_home: "C:\\w" }, { platform: "win32" }).dir, "C:\\w");
    assert.equal(resolveCodexHome({ CODEX_HOME: "rel" }, { platform: "linux" }).code, "INSTRUCTIONS_MISSING");
    assert.equal(resolveCodexHome({ HOME: "rel" }, { platform: "linux" }).code, "INSTRUCTIONS_MISSING");
  });
  await test("on win32 HOME is not consulted; the OS home is used", async () => {
    const r = resolveCodexHome({ HOME: "C:\\home\\u" }, { platform: "win32", homedir: () => "C:\\Users\\u" });
    assert.deepEqual(r, { status: "READY", dir: "C:\\Users\\u\\.codex" });
  });
  await test("the check reads the child env directory, not another directory", async () => {
    const good = dirWith(harness); const bad = dirWith(undefined);
    const r = checkCodexInstructions({ CODEX_HOME: bad, HOME: good }, { platform: "linux" });
    assert.equal(r.code, "INSTRUCTIONS_MISSING");
  });

  // ---- review fixes (PR 845): fence rules, BOM and whitespace, CRLF ----
  await test("a closing fence must match the opener's character and length and stand alone", async () => {
    const longer = dropSection(harness, "Execution Policy") + "\n````\n```\n## Execution Policy\n```\n````\n";
    assert.ok(missingSections(longer).includes("Execution Policy"), "``` must not close a ```` fence");
    const trailing = dropSection(harness, "Execution Policy") + "\n```\n```js\n## Execution Policy\n```\n";
    assert.ok(missingSections(trailing).includes("Execution Policy"), "```js must not close a ``` fence");
  });
  await test("a required line inside a code fence does not count", async () => {
    const text = harness.split("\n").filter(line => !line.startsWith("  - **보고만 하는 병합")).join("\n") +
      "\n```\n  - **보고만 하는 병합 example\n```\n";
    assert.deepEqual(missingLinePrefixes(text), ["  - **보고만 하는 병합"]);
  });
  await test("a BOM-only override is not treated as empty: refused, AGENTS.md not used", async () => {
    const dir = dirWith(harness);
    fs.writeFileSync(path.join(dir, "AGENTS.override.md"), "\uFEFF");
    const r = check(dir);
    assert.equal(r.status, "BLOCKED"); assert.equal(r.file, "AGENTS.override.md");
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE");
  });
  await test("an ideographic-space-only override is not treated as empty", async () => {
    const dir = dirWith(harness);
    fs.writeFileSync(path.join(dir, "AGENTS.override.md"), "\u3000\n");
    const r = check(dir);
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE"); assert.equal(r.file, "AGENTS.override.md");
  });
  await test("a CRLF copy of the harness passes as the same file", async () => {
    const r = check(dirWith(harness.replace(/\n/g, "\r\n")));
    assert.equal(r.status, "READY"); assert.equal(r.matchesHarness, true);
  });
  await test("a CRLF copy cut inside the last section is refused as truncated", async () => {
    const cut = harness.slice(0, harness.indexOf("\n## 스킬 사용 로그") + 200).replace(/\n/g, "\r\n");
    const r = check(dirWith(cut));
    assert.equal(r.code, "INSTRUCTIONS_INCOMPLETE"); assert.equal(r.truncated, true);
  });
  await test("the child and the check share one absolute CODEX_HOME (login, app-server and exec)", async () => {
    const yHome = fs.mkdtempSync(path.join(root, "home-y-"));
    fs.mkdirSync(path.join(yHome, ".codex"));
    fs.writeFileSync(path.join(yHome, ".codex", "AGENTS.md"), harness);
    const f = runnerFixture({ home: dirWith(undefined) });
    const env = { ...f.deps.env };
    delete env.CODEX_HOME;
    env.HOME = yHome;
    f.deps.env = env;
    const result = await runCodexReadOnly(f.request, f.deps);
    assert.equal(result.instructions?.status, "READY");
    assert.ok(f.calls.length >= 3, "login, app-server and exec all ran");
    for (const call of f.calls) assert.equal(call.env?.CODEX_HOME, path.join(yHome, ".codex"));
  });
  await test("a relative CODEX_HOME is refused before any child, even if the path exists in the current directory", async () => {
    const base = fs.mkdtempSync(path.join(root, "cwd-"));
    fs.mkdirSync(path.join(base, "rel-home"));
    fs.writeFileSync(path.join(base, "rel-home", "AGENTS.md"), harness);
    const previous = process.cwd();
    process.chdir(base);
    try {
      const f = runnerFixture({ home: "rel-home" });
      const result = await runCodexReadOnly(f.request, f.deps);
      assert.equal(result.code, "INSTRUCTIONS_MISSING");
      assert.equal(f.calls.length, 0);
    } finally { process.chdir(previous); }
  });

  // ---- runner wiring: refusals spawn no child ----
  await test("read-only refuses before the first child process when AGENTS.md is missing", async () => {
    const f = runnerFixture({ home: dirWith(undefined) });
    const result = await runCodexReadOnly(f.request, f.deps);
    assert.equal(result.status, "BLOCKED"); assert.equal(result.code, "INSTRUCTIONS_MISSING");
    assert.equal(f.calls.length, 0);
    assert.equal(result.instructions.code, "INSTRUCTIONS_MISSING");
  });
  await test("read-only refuses an incomplete AGENTS.md with spawn count 0", async () => {
    const f = runnerFixture({ home: dirWith(dropSection(harness, "스킬 사용 로그")) });
    const result = await runCodexReadOnly(f.request, f.deps);
    assert.equal(result.code, "INSTRUCTIONS_INCOMPLETE"); assert.deepEqual(result.instructions.missing, ["스킬 사용 로그"]);
    assert.equal(f.calls.length, 0);
  });
  await test("RESUME refuses with spawn count 0 when AGENTS.md is truncated", async () => {
    const f = runnerFixture({ home: dirWith(harness.slice(0, 2000)) });
    f.request.mode = "RESUME"; f.request.resumeThreadId = thread;
    const result = await runCodexReadOnly(f.request, f.deps);
    assert.equal(result.code, "INSTRUCTIONS_INCOMPLETE");
    assert.equal(f.calls.length, 0);
  });
  await test("a complete AGENTS.md lets the read-only run start and attaches the instruction summary", async () => {
    const f = runnerFixture({ home: dirWith(harness) });
    const result = await runCodexReadOnly(f.request, f.deps);
    assert.notEqual(result.code, "INSTRUCTIONS_MISSING");
    assert.notEqual(result.code, "INSTRUCTIONS_INCOMPLETE");
    assert.equal(result.instructions.status, "READY"); assert.equal(result.instructions.matchesHarness, true);
    assert.ok(f.calls.length > 0);
  });
  await test("the file changes after the check and before exec: INSTRUCTIONS_CHANGED, no exec spawn", async () => {
    const home = dirWith(harness);
    const target = path.join(home, "AGENTS.md");
    let reads = 0;
    const realRead = fs.readFileSync;
    const f = runnerFixture({ home, extra: { fs: { ...fs, readFileSync: (file, ...rest) => {
      if (file === target && ++reads === 2) fs.writeFileSync(target, harness + "\nchanged\n");
      return realRead(file, ...rest);
    } } } });
    const result = await runCodexReadOnly(f.request, f.deps);
    assert.equal(result.code, "INSTRUCTIONS_CHANGED");
    assert.equal(execSpawns(f.calls), 0);
    assert.ok(f.calls.length > 0, "login and usage probes run before the check, the exec does not");
  });
  await test("Writer refuses with spawn count 0 when AGENTS.md is missing", async () => {
    const repo = makeRepo();
    const home = dirWith(undefined);
    const stateRoot = fs.mkdtempSync(path.join(root, "state-"));
    const ownerApproval = { taskId: "RPL-120-T", worktreePath: repo.wt, revision: git(repo.wt, "rev-parse", "HEAD"),
      scope: ["src/"] };
    const f = runnerFixture({ home, extra: { stateRoot, modelPolicyRole: "writer" } });
    f.request = { writerLease: { taskId: "RPL-120-T", attemptId: "attempt-1", worktreePath: repo.wt, ownerApproval,
      ownerApprovalRef: ownerApprovalDigest(ownerApproval) }, mode: "NEW", model: "test-model", effort: "low",
    promptText: "marker", timeoutMs: 5000, usageCeilingPercent: 80, configuredExecutablePath: node };
    f.deps.env = { ...f.deps.env, CODEX_HOME: home };
    const result = await runCodexWriter(f.request, f.deps);
    assert.equal(result.code, "INSTRUCTIONS_MISSING");
    assert.equal(execSpawns(f.calls), 0);
  });
  await test("Writer refuses with spawn count 0 when AGENTS.md is incomplete", async () => {
    const repo = makeRepo();
    const home = dirWith(dropSection(harness, "Core 플랫폼 계약"));
    const stateRoot = fs.mkdtempSync(path.join(root, "state-"));
    const ownerApproval = { taskId: "RPL-120-U", worktreePath: repo.wt, revision: git(repo.wt, "rev-parse", "HEAD"),
      scope: ["src/"] };
    const f = runnerFixture({ home, extra: { stateRoot, modelPolicyRole: "writer" } });
    f.request = { writerLease: { taskId: "RPL-120-U", attemptId: "attempt-1", worktreePath: repo.wt, ownerApproval,
      ownerApprovalRef: ownerApprovalDigest(ownerApproval) }, mode: "NEW", model: "test-model", effort: "low",
    promptText: "marker", timeoutMs: 5000, usageCeilingPercent: 80, configuredExecutablePath: node };
    const result = await runCodexWriter(f.request, f.deps);
    assert.equal(result.code, "INSTRUCTIONS_INCOMPLETE");
    // Core also holds the two merge-approval lines, so their prefixes are reported too.
    assert.deepEqual(result.instructions.missing, ["Core 플랫폼 계약", "  - **보고만 하는 병합", "    - Owner 확인 대상은 "]);
    assert.equal(execSpawns(f.calls), 0);
  });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
console.log(`codex instruction check tests passed: ${count}`);

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
// A real main checkout with one linked worktree, as in the Writer tests.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(root, "repo-"));
  const main = path.join(dir, "main");
  fs.mkdirSync(path.join(main, "src"), { recursive: true });
  fs.writeFileSync(path.join(main, "src", "a.txt"), "a\n");
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.name", "instruction-test");
  git(main, "config", "user.email", "instruction-test@example.invalid");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  const wt = path.join(dir, "wt");
  git(main, "worktree", "add", "-q", "-b", `instr-${++seq}`, wt);
  const remote = path.join(dir, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(main, "remote", "add", "origin", remote);
  return { main, wt, remote, dir };
}
