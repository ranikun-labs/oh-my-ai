#!/usr/bin/env node
// RPL-502: 설치 경로(make install-shared)가 Cloud 세션 자동 갱신 기록 파일을 실제로 만드는지 고정하는 회귀 테스트.
// 원인: record-managed-head 는 setup 마지막 단계로 문서에만 있고 설치 경로 어디에서도 호출되지 않았다.
// 그래서 auto-update-state.json 이 생기지 않았고 Cloud detached 체크아웃 갱신 경로가 시작되지 못했다.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL_POLICY_LOG, startSessionModelPolicyInstall } from "./lib/session-start-model-policy.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function installSharedCommands() {
  // make -n 은 명령을 실행하지 않고 전개된 명령만 출력한다.
  return execFileSync("make", ["-n", "-C", root, "install-shared"], { encoding: "utf8", env: { ...process.env, CLAUDE_CODE_REMOTE: "" } });
}

const checks = [];
function check(name, fn) {
  checks.push({ name, fn });
}

check("install-shared records the managed Cloud checkout (auto-update state file)", () => {
  const out = installSharedCommands();
  assert.match(out, /session-start-auto-update\.mjs record-managed-head/,
    "install-shared must call record-managed-head so the auto-update state file exists");
});

check("Cloud-only model policy install runs in a Cloud session and is skipped elsewhere", () => {
  // make -n 이 출력한 Cloud 분기 셸 줄만 떼어 실제로 실행한다. 스텁 스크립트로 호출 여부만 본다.
  const line = installSharedCommands().split("\n").find(l => l.includes("cloud-setup-model-policy.sh"));
  assert.ok(line, "install-shared must reference cloud-setup-model-policy.sh");
  const dir = mkdtempSync(path.join(tmpdir(), "rpl502-"));
  try {
    mkdirSync(path.join(dir, "scripts"));
    writeFileSync(path.join(dir, "scripts", "cloud-setup-model-policy.sh"), "#!/bin/sh\necho CLOUD_POLICY_RAN\n", { mode: 0o755 });
    const run = remote => execFileSync("sh", ["-c", line], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, CLAUDE_CODE_REMOTE: remote } });
    assert.match(run("true"), /CLOUD_POLICY_RAN/, "Cloud session (CLAUDE_CODE_REMOTE=true) must run the policy install");
    assert.doesNotMatch(run(""), /CLOUD_POLICY_RAN/, "non-Cloud session must not run the policy install");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitForLog(file, pattern) {
  for (let i = 0; i < 100; i += 1) {
    if (existsSync(file) && pattern.test(readFileSync(file, "utf8"))) return readFileSync(file, "utf8");
    sleep(100);
  }
  return existsSync(file) ? readFileSync(file, "utf8") : "(no log)";
}
const SOURCE = "example.invalid/owner/policy@dev";
// 실제 훅 진입점을 임시 HOME 에서 실행한다. 정책 저장소는 임시 저장소이고 원격은 없는 로컬 경로다.
function hookSession(dir, runtime, extra) {
  const home = path.join(dir, "home");
  const repo = path.join(dir, "ai-instructions");
  mkdirSync(home, { recursive: true });
  const base = { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(dir, "state"), XDG_CONFIG_HOME: path.join(dir, "cfg"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const git = (...a) => execFileSync("git", a, { cwd: dir, env: base, stdio: "ignore" });
  if (!existsSync(repo)) {
    const origin = path.join(dir, "origin.git");
    git("init", "-q", "--bare", origin);
    git("init", "-q", repo);
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", "fixture");
    git("-C", repo, "push", "-q", origin, "HEAD:refs/heads/dev");
    git("-C", repo, "remote", "add", "origin", "https://example.invalid/owner/policy.git");
    git("-C", repo, "config", `url.${origin}.insteadOf`, "https://example.invalid/owner/policy.git");
  }
  const result = spawnSync(process.execPath, [path.join(root, "scripts", "oh-my-ai.mjs"), "hook", runtime, "SessionStart"], {
    cwd: dir, input: "{}", encoding: "utf8", timeout: 20000, env: { ...base, AI_INSTRUCTIONS_DIR: repo, ...extra },
  });
  return { result, log: path.join(dir, "state", "oh-my-ai", MODEL_POLICY_LOG) };
}

check("Cloud SessionStart hook retries the policy install in the background and logs the refusal code (claude, codex)", () => {
  for (const runtime of ["claude", "codex"]) {
    const dir = mkdtempSync(path.join(tmpdir(), "rpl502-hook-"));
    try {
      const { result, log } = hookSession(dir, runtime, { CLAUDE_CODE_REMOTE: "true", OH_MY_AI_POLICY_TRUSTED_SOURCE: SOURCE });
      assert.equal(result.status, 0, result.stderr);
      assert.match(waitForLog(log, /active policy unchanged/), /INSTALL_SHA_MISSING/, runtime);
      hookSession(dir, runtime, { CLAUDE_CODE_REMOTE: "true", OH_MY_AI_POLICY_TRUSTED_SOURCE: SOURCE, OH_MY_AI_POLICY_APPROVED_SHA: "a".repeat(40) });
      assert.match(waitForLog(log, /INSTALL_SHA_MISMATCH[\s\S]*active policy unchanged/), /INSTALL_SHA_MISMATCH/, runtime);
      assert.equal(existsSync(path.join(dir, "cfg", "oh-my-ai", "model-policy.json")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

check("SessionStart hook starts nothing outside Cloud or without a trusted source", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rpl502-local-"));
  try {
    for (const extra of [{ OH_MY_AI_POLICY_TRUSTED_SOURCE: SOURCE }, { CLAUDE_CODE_REMOTE: "false", OH_MY_AI_POLICY_TRUSTED_SOURCE: SOURCE }, { CLAUDE_CODE_REMOTE: "true" }]) {
      const { result, log } = hookSession(dir, "claude", extra);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(log), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

check("the session-start launcher does not wait for the child and survives a spawn failure", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rpl502-spawn-"));
  try {
    const env = { CLAUDE_CODE_REMOTE: "true", OH_MY_AI_POLICY_TRUSTED_SOURCE: SOURCE, XDG_STATE_HOME: dir, HOME: dir };
    let options = null;
    let unref = 0;
    const started = startSessionModelPolicyInstall({ env, spawn: (cmd, args, o) => { options = o; return { on() {}, unref() { unref += 1; } }; } });
    assert.equal(started, true);
    assert.equal(options.detached, true);
    assert.equal(options.stdio[0], "ignore");
    assert.equal(unref, 1);
    assert.equal(startSessionModelPolicyInstall({ env, spawn: () => { throw new Error("spawn failed"); } }), false);
    // 상태 디렉터리를 만들 수 없어도 예외가 나오지 않는다.
    writeFileSync(path.join(dir, "file"), "");
    assert.equal(startSessionModelPolicyInstall({ env: { ...env, XDG_STATE_HOME: path.join(dir, "file") } }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const { name, fn } of checks) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n  ${err.message.split("\n")[0]}`);
  }
}
if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log(`all ${checks.length} check(s) passed`);
}
