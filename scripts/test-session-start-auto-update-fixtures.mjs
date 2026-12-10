#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  AUTO_UPDATE_THROTTLE_MS,
  CANONICAL_REMOTE,
  finishInstall,
  installScript,
  normalizeRemoteUrl,
  recordManagedHead,
  runSessionStartAutoUpdate,
} from "./lib/session-start-auto-update.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(scriptDir);
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-auto-update-fixtures."));
const cleanup = () => fs.rmSync(tempRoot, { recursive: true, force: true });

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd, args, env = {}) {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV, ...env },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

let fixtureCount = 0;
/**
 * temp bare remote + seed(작성용) + clone(설치본) + 임시 HOME.
 * HOME/.claude/CLAUDE.md 는 clone/claude/CLAUDE.md 를 가리키는 심볼릭 링크다.
 */
const CANONICAL_ORIGIN = "https://github.com/ranikun-labs/oh-my-ai.git";

function makeFixture(label, { markers = true, origin } = {}) {
  const root = path.join(tempRoot, `${++fixtureCount}-${label}`);
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const clone = path.join(root, "clone");
  const home = path.join(root, "home");
  const stateHome = path.join(root, "state");
  fs.mkdirSync(path.join(seed, "claude"), { recursive: true });
  fs.writeFileSync(path.join(seed, "claude", "CLAUDE.md"), "v1\n");
  fs.writeFileSync(path.join(seed, "VERSION"), "1.0.0\n");
  if (markers) {
    // oh-my-ai 체크아웃의 식별 마커. 없는 저장소는 자동 최신화 대상이 아니다.
    for (const file of ["setup.sh", "scripts/oh-my-ai.mjs", "instructions/harness.md"]) {
      fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
      fs.writeFileSync(path.join(seed, file), "marker\n");
    }
  }
  git(root, ["init", "-q", "-b", "main", seed]);
  git(root, ["init", "-q", "--bare", "-b", "main", remote]);
  git(seed, ["add", "."]);
  git(seed, ["commit", "-q", "-m", "seed"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-q", "origin", "main"]);
  git(root, ["clone", "-q", remote, clone]);
  // 정식 원격 주소를 흉내 내지 않는다. 로컬 bare 저장소를 file:// 주소로 직접 가리키고,
  // 테스트에서는 그 주소를 정식 원격(canonicalOrigin)으로 넘겨 정체성 판정을 실제 fetch 주소 기준으로 검증한다.
  const fileOrigin = `file://${remote}`;
  const originUrl = origin === undefined ? fileOrigin : origin;
  if (originUrl !== null) git(clone, ["config", "remote.origin.url", originUrl]);
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.symlinkSync(path.join(clone, "claude", "CLAUDE.md"), path.join(home, ".claude", "CLAUDE.md"));
  return {
    root, remote, seed, clone, home, stateHome,
    origin: fileOrigin,
    stamp: path.join(stateHome, "oh-my-ai", "auto-update-last-attempt"),
    env(extra = {}) {
      return { HOME: home, XDG_STATE_HOME: stateHome, OH_MY_AI_AUTO_UPDATE: "1", ...extra };
    },
  };
}

let counter = 0;
function advanceRemote(fixture) {
  counter += 1;
  fs.writeFileSync(path.join(fixture.seed, "VERSION"), `1.0.${counter}\n`);
  git(fixture.seed, ["commit", "-qam", `upgrade ${counter}`]);
  git(fixture.seed, ["push", "-q", "origin", "main"]);
  return git(fixture.seed, ["rev-parse", "HEAD"]);
}

const head = (fixture) => git(fixture.clone, ["rev-parse", "HEAD"]);
const NOW = Date.parse("2026-12-01T00:00:00Z");

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push(`PASS ${name}`);
  } catch (error) {
    results.push(`FAIL ${name}: ${error.message}`);
    throw error;
  }
}

test("unrelated repository behind its remote: never fetched or updated", () => {
  // ~/.claude/CLAUDE.md 가 oh-my-ai가 아닌 다른 저장소의 claude/CLAUDE.md 를 가리키는 경우
  const f = makeFixture("unrelated", { markers: false });
  advanceRemote(f);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, false);
  assert.equal(out.message, "");
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
});

test("same marker files but another GitHub remote: never fetched or updated", () => {
  // 마커 파일만 같은 다른 저장소(포크·사내 복제)가 ~/.claude/CLAUDE.md 로 연결된 경우
  const f = makeFixture("other-remote", { origin: "https://github.com/someone-else/oh-my-ai.git" });
  advanceRemote(f);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, false);
  assert.equal(out.message, "");
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
});

test("canonical origin spellings normalize to the canonical identity (credentials, ssh, case, no .git)", () => {
  for (const origin of [
    "https://x-access-token:secret@github.com/ranikun-labs/oh-my-ai.git",
    "git@github.com:ranikun-labs/oh-my-ai.git",
    "ssh://git@github.com/ranikun-labs/oh-my-ai",
    "https://GitHub.com/RaniKun-Labs/OH-MY-AI/",
    CANONICAL_ORIGIN,
  ]) {
    assert.equal(normalizeRemoteUrl(origin), CANONICAL_REMOTE, origin);
  }
});

test("look-alike origins (fork, suffix, other host, other owner): never updated", () => {
  for (const [name, origin] of [
    ["suffix", "https://github.com/ranikun-labs/oh-my-ai-fork.git"],
    ["other-owner", "https://github.com/ranikun-labs-old/oh-my-ai.git"],
    ["other-host", "https://gitlab.com/ranikun-labs/oh-my-ai.git"],
    ["subpath", "https://github.com/ranikun-labs/oh-my-ai/tree/main"],
  ]) {
    const f = makeFixture(`lookalike-${name}`, { origin });
    advanceRemote(f);
    const before = head(f);
    const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
    assert.equal(out.applied, false, `origin ${name} must not be treated as oh-my-ai`);
    assert.equal(head(f), before);
  }
});

test("repro: multi-valued origin URL: the checked URL must be the one fetched", () => {
  // 재현: origin 주소가 두 개다. git config --get 은 마지막 값(정식 GitHub 주소)을 보지만,
  // git fetch origin 은 첫 번째 값(공격자 저장소)에서 가져온다. 확인한 주소와 실제 fetch 주소가 달라 거부해야 한다.
  const f = makeFixture("multi-origin", { origin: null });
  git(f.clone, ["config", "remote.origin.url", f.remote]);
  git(f.clone, ["config", "--add", "remote.origin.url", CANONICAL_ORIGIN]);
  advanceRemote(f);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, false, "ambiguous origin (multiple URLs) must be refused");
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
});

test("repro: insteadOf redirects the real fetch away from the displayed origin: refused", () => {
  // 재현: 설정된 origin 은 정식 GitHub 주소로 보이지만 insteadOf 규칙이 실제 fetch 를 다른 저장소로 돌린다.
  // 확인한 주소와 fetch 한 주소가 다르므로 갱신하지 않아야 한다.
  const f = makeFixture("insteadof-redirect", { origin: null });
  git(f.clone, ["config", "remote.origin.url", CANONICAL_ORIGIN]);
  git(f.clone, ["config", `url.${f.remote}.insteadOf`, CANONICAL_ORIGIN]);
  advanceRemote(f);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW });
  assert.equal(out.applied, false, "displayed origin differs from the fetched URL: must be refused");
  assert.equal(head(f), before);
});

test("behind and clean: fast-forwards and reports one line", () => {
  const f = makeFixture("behind");
  const target = advanceRemote(f);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, true);
  assert.equal(head(f), target);
  assert.notEqual(head(f), before);
  assert.match(out.message, /^oh-my-ai updated [0-9a-f]{7}→[0-9a-f]{7}; re-run make install-dev-main-flow/);
});

test("repro: fetch touches only the target branch; non-target remote-tracking refs and single-branch config are kept", () => {
  // 재현: 자동 최신화가 `+refs/heads/*:refs/remotes/origin/*` 로 받아서
  //  (a) 설정된 single-branch fetch 범위(main 만)를 무시하고 secret 브랜치 추적 ref 를 새로 만들고,
  //  (b) 대상이 아닌 origin/dev 추적 ref 를 원격 최신값(devB)으로 덮어쓴다.
  const f = makeFixture("single-branch-scope");
  const seedRun = (args) => git(f.seed, args);
  seedRun(["checkout", "-q", "-b", "dev"]);
  fs.writeFileSync(path.join(f.seed, "dev.txt"), "devA\n");
  seedRun(["add", "."]);
  seedRun(["commit", "-qm", "dev A"]);
  seedRun(["push", "-q", "origin", "dev"]);
  seedRun(["checkout", "-q", "-b", "secret", "main"]);
  fs.writeFileSync(path.join(f.seed, "secret.txt"), "s\n");
  seedRun(["add", "."]);
  seedRun(["commit", "-qm", "secret"]);
  seedRun(["push", "-q", "origin", "secret"]);
  seedRun(["checkout", "-q", "main"]);
  // 클론: 원격 dev 를 받아 origin/dev 를 devA 로 만든 뒤, single-branch 설정(main 만)을 건다.
  git(f.clone, ["fetch", "-q", "--no-tags", "origin", "+refs/heads/dev:refs/remotes/origin/dev"]);
  git(f.clone, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
  const devA = git(f.clone, ["rev-parse", "refs/remotes/origin/dev"]);
  // 원격 dev 를 devB 로 전진시킨다. 클론의 origin/dev 는 devA 로 남아 있어야 한다.
  seedRun(["checkout", "-q", "dev"]);
  fs.writeFileSync(path.join(f.seed, "dev.txt"), "devB\n");
  seedRun(["commit", "-qam", "dev B"]);
  seedRun(["push", "-q", "origin", "dev"]);
  seedRun(["checkout", "-q", "main"]);
  const target = advanceRemote(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, true, "main must still fast-forward");
  assert.equal(head(f), target);
  assert.equal(git(f.clone, ["rev-parse", "refs/remotes/origin/dev"]), devA, "non-target origin/dev must not be overwritten");
  const secretRef = spawnSync("git", ["rev-parse", "-q", "--verify", "refs/remotes/origin/secret"], { cwd: f.clone, encoding: "utf8" });
  assert.notEqual(secretRef.status, 0, "branch outside single-branch config must not get a remote-tracking ref");
});

test("dirty working tree: skipped without fetching or stamping", () => {
  const f = makeFixture("dirty");
  advanceRemote(f);
  const before = head(f);
  fs.writeFileSync(path.join(f.clone, "VERSION"), "local edit\n");
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, false);
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
});

test("untracked file counts as dirty", () => {
  const f = makeFixture("untracked");
  advanceRemote(f);
  const before = head(f);
  fs.writeFileSync(path.join(f.clone, "notes.txt"), "scratch\n");
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin }).applied, false);
  assert.equal(head(f), before);
});

test("diverged history: ff-only refuses and stays silent", () => {
  const f = makeFixture("diverged");
  advanceRemote(f);
  fs.writeFileSync(path.join(f.clone, "local.txt"), "local\n");
  git(f.clone, ["add", "."]);
  git(f.clone, ["commit", "-qm", "local commit"]);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, false);
  assert.equal(out.message, "");
  assert.equal(head(f), before);
});

test("not opted in: no fetch and no stamp", () => {
  const f = makeFixture("optout");
  advanceRemote(f);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env({ OH_MY_AI_AUTO_UPDATE: undefined }), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, false);
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
});

test("opt-in value other than 1 is not enough", () => {
  const f = makeFixture("optvalue");
  advanceRemote(f);
  const before = head(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env({ OH_MY_AI_AUTO_UPDATE: "true" }), now: NOW, canonicalOrigin: f.origin }).applied, false);
  assert.equal(head(f), before);
});

test("non-default branch: skipped", () => {
  const f = makeFixture("branch");
  advanceRemote(f);
  git(f.clone, ["checkout", "-q", "-b", "feature"]);
  const before = head(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin }).applied, false);
  assert.equal(head(f), before);
});

test("in-progress merge: skipped", () => {
  const f = makeFixture("merging");
  advanceRemote(f);
  fs.writeFileSync(path.join(f.clone, ".git", "MERGE_HEAD"), `${head(f)}\n`);
  const before = head(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin }).applied, false);
  assert.equal(head(f), before);
});

test("throttle: second attempt within 6h skipped, allowed after window", () => {
  const f = makeFixture("throttle");
  const first = advanceRemote(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin }).applied, true);
  assert.equal(head(f), first);
  advanceRemote(f);
  const beforeThrottled = head(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW + AUTO_UPDATE_THROTTLE_MS - 1, canonicalOrigin: f.origin }).applied, false);
  assert.equal(head(f), beforeThrottled);
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW + AUTO_UPDATE_THROTTLE_MS, canonicalOrigin: f.origin }).applied, true);
  assert.notEqual(head(f), beforeThrottled);
});

test("offline remote: silent skip, no throw, throttle still recorded", () => {
  const f = makeFixture("offline");
  advanceRemote(f);
  // 정식 원격 주소가 존재하지 않는 로컬 경로로 해석되는 경우: 정체성은 맞고 fetch 만 실패해야 한다.
  const missing = `file://${path.join(f.root, "does-not-exist.git")}`;
  git(f.clone, ["config", "remote.origin.url", missing]);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: missing });
  assert.deepEqual(out, { applied: false, message: "" });
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), true);
});

test("CI environment: never runs", () => {
  const f = makeFixture("ci");
  advanceRemote(f);
  const before = head(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env({ CI: "true" }), now: NOW, canonicalOrigin: f.origin }).applied, false);
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
});

test("state directory not writable: never runs", () => {
  const f = makeFixture("state");
  advanceRemote(f);
  const before = head(f);
  fs.mkdirSync(f.stateHome, { recursive: true });
  fs.writeFileSync(path.join(f.stateHome, "oh-my-ai"), "not a directory\n");
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin }).applied, false);
  assert.equal(head(f), before);
});

test("no ~/.claude/CLAUDE.md symlink: never runs", () => {
  const f = makeFixture("nolink");
  advanceRemote(f);
  fs.rmSync(path.join(f.home, ".claude", "CLAUDE.md"));
  fs.writeFileSync(path.join(f.home, ".claude", "CLAUDE.md"), "plain\n");
  const before = head(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin }).applied, false);
  assert.equal(head(f), before);
});

test("hook entry point: a non-canonical checkout is never updated by the session hook", () => {
  const f = makeFixture("hook-noncanonical");
  advanceRemote(f);
  const before = head(f);
  const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "oh-my-ai.mjs"), "hook", "claude", "SessionStart"], {
    input: "{}",
    encoding: "utf8",
    env: { ...f.env({ OH_MY_AI_AUTO_UPDATE: "1" }), PATH: process.env.PATH },
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes("oh-my-ai updated"), false);
  assert.equal(head(f), before);
});

test("hook entry point: opt-out keeps the session output unchanged", () => {
  const f = makeFixture("hook-optout");
  advanceRemote(f);
  const before = head(f);
  const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "oh-my-ai.mjs"), "hook", "claude", "SessionStart"], {
    input: "{}",
    encoding: "utf8",
    env: { ...f.env({ OH_MY_AI_AUTO_UPDATE: undefined }), PATH: process.env.PATH },
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes("oh-my-ai updated"), false);
  assert.equal(head(f), before);
});

// ---- detached 관리 체크아웃 경로 (Cloud 개인 환경, RPL-481/RPL-205) ----
// 픽스처 원격의 기본 브랜치는 main 이다. 기본값 판정과 분리하려고 targetBranch 로 main 을 명시한다(RPL-264 이후 기본값도 main, 원격에 main 이 없으면 master).
const DETACHED = { targetBranch: "main" };
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const stateDirOf = (f) => path.join(f.stateHome, "oh-my-ai");
const stateFilePath = (f) => path.join(stateDirOf(f), "auto-update-state.json");
const lockFilePath = (f) => path.join(stateDirOf(f), "auto-update.lock");
const readState = (f) => JSON.parse(fs.readFileSync(stateFilePath(f), "utf8"));
const setLockMtime = (f, ms) => fs.utimesSync(lockFilePath(f), ms / 1000, ms / 1000);

function detachedFixture(label, options) {
  const f = makeFixture(label, options);
  git(f.clone, ["checkout", "-q", "--detach"]);
  return f;
}

// 하네스가 관리하는 detached 체크아웃으로 표시한다(setup 의 record-managed-head). 실패하면 픽스처를 버린다.
function manage(f) {
  assert.equal(recordManagedHead({ env: f.env(), canonicalOrigin: f.origin }), true, "managed checkout must be recorded");
  return f;
}

// 설치 실행을 대체한다. 호출 기록과 시작 여부만 남긴다. 실제 installer 는 아래 별도 테스트에서만 돌린다.
function fakeInstall(calls, { started = true } = {}) {
  return (ctx) => {
    calls.push(ctx.steps);
    return { started, note: `${ctx.steps.join(" + ")} running in background` };
  };
}

function runDetached(f, { now = NOW, calls = [], started = true, runInstall } = {}) {
  return runSessionStartAutoUpdate({
    env: f.env(),
    now,
    canonicalOrigin: f.origin,
    ...DETACHED,
    runInstall: runInstall ?? fakeInstall(calls, { started }),
  });
}

test("detached + managed + clean + ancestor: moves to origin tip, runs install once, reports one line", () => {
  const f = manage(detachedFixture("detached-clean"));
  const target = advanceRemote(f);
  const before = head(f);
  const calls = [];
  const out = runDetached(f, { calls });
  assert.equal(out.applied, true);
  assert.equal(head(f), target);
  assert.notEqual(head(f), before);
  const symbolic = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: f.clone, encoding: "utf8" });
  assert.notEqual(symbolic.status, 0, "must stay detached");
  assert.deepEqual(calls, [["install-shared"]]);
  assert.match(out.message, /^oh-my-ai updated [0-9a-f]{7}→[0-9a-f]{7}; install-shared running in background/);
  assert.match(out.message, /설치 진행 중, 최신 안전장치 적용 미확정/);
  const state = readState(f);
  assert.equal(state.checkout_sha, target);
  assert.equal(state.install_status, "running");
});

test("detached + clean: installs dev-main-flow only when it was installed before", () => {
  const f = manage(detachedFixture("detached-devflow"));
  advanceRemote(f);
  fs.mkdirSync(path.join(f.home, ".agents", "skills", "dev-main-flow"), { recursive: true });
  const calls = [];
  const out = runDetached(f, { calls });
  assert.equal(out.applied, true);
  assert.deepEqual(calls, [["install-shared", "install-dev-main-flow"]]);
});

// RPL-264: 기본 대상은 main 이다. 원격에 main 이 있으면 main 을 따른다(targetBranch 를 넘기지 않는다).
test("RPL-264 detached + default target: origin has main, follows origin/main without an explicit targetBranch", () => {
  const f = manage(detachedFixture("rpl264-main-default"));
  const target = advanceRemote(f);
  const calls = [];
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, runInstall: fakeInstall(calls) });
  assert.equal(out.applied, true, JSON.stringify(out));
  assert.equal(head(f), target);
  assert.deepEqual(calls, [["install-shared"]]);
});

// RPL-264: 원격에 main 이 없으면(전환 전) master 로 fallback 한다. 기존 설치 호환.
test("RPL-264 detached + default target: origin has no main, falls back to master", () => {
  const f = manage(detachedFixture("rpl264-master-fallback"));
  // 원격의 main 을 master 로 옮긴다(전환 전 상태). 클론은 그대로 둔다.
  git(f.remote, ["update-ref", "refs/heads/master", "refs/heads/main"]);
  git(f.remote, ["symbolic-ref", "HEAD", "refs/heads/master"]);
  git(f.remote, ["update-ref", "-d", "refs/heads/main"]);
  fs.writeFileSync(path.join(f.seed, "VERSION"), "master-1\n");
  git(f.seed, ["commit", "-qam", "master advance"]);
  git(f.seed, ["push", "-q", "origin", "HEAD:refs/heads/master"]);
  const target = git(f.seed, ["rev-parse", "HEAD"]);
  const calls = [];
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, runInstall: fakeInstall(calls) });
  assert.equal(out.applied, true, JSON.stringify(out));
  assert.equal(head(f), target);
});

// RPL-264 M-1: master 를 따라가는 브랜치 체크아웃은 원격에 main 이 생기면 옮기지 않는다(조용한 채널 이탈 방지).
function branchOnMasterFixture(label, { withMain }) {
  const f = makeFixture(label);
  git(f.remote, ["update-ref", "refs/heads/master", "refs/heads/main"]);
  if (!withMain) {
    git(f.remote, ["symbolic-ref", "HEAD", "refs/heads/master"]);
    git(f.remote, ["update-ref", "-d", "refs/heads/main"]);
  }
  git(f.clone, ["fetch", "-q", "origin"]);
  git(f.clone, ["checkout", "-q", "-B", "master", "--track", "origin/master"]);
  git(f.clone, ["remote", "set-head", "origin", "master"]);
  return f;
}
function advanceMaster(f) {
  fs.writeFileSync(path.join(f.seed, "VERSION"), "master-advance\n");
  git(f.seed, ["commit", "-qam", "master advance"]);
  git(f.seed, ["push", "-q", "origin", "HEAD:refs/heads/master"]);
  return git(f.seed, ["rev-parse", "HEAD"]);
}

test("RPL-264 M-1 branch checkout on master: origin has main, so master is not followed (one-line note)", () => {
  const f = branchOnMasterFixture("rpl264-m1-branch", { withMain: true });
  const before = head(f);
  advanceMaster(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, runInstall: fakeInstall([]) });
  assert.equal(out.applied, false, JSON.stringify(out));
  assert.equal(head(f), before, "master checkout must not move once main exists");
  assert.match(out.message, /git checkout main/);
});

test("RPL-264 M-1 branch checkout on master: origin has no main, master is still followed (regression guard)", () => {
  const f = branchOnMasterFixture("rpl264-m1-master-only", { withMain: false });
  const target = advanceMaster(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, runInstall: fakeInstall([]) });
  assert.equal(out.applied, true, JSON.stringify(out));
  assert.equal(head(f), target);
});

// RPL-264 m-1: 조회 실패·main 이 뒤처짐·main 과 갈라짐이면 detached 체크아웃은 옮기지 않는다.
test("RPL-264 m-1 detached: remote unreachable (probe and fetch fail) never moves the checkout", () => {
  const f = manage(detachedFixture("rpl264-probe-fail"));
  const before = head(f);
  const hidden = `${f.remote}.hidden`;
  fs.renameSync(f.remote, hidden);
  try {
    const out = runDetached(f, { calls: [] });
    assert.equal(head(f), before, "unknown remote state must not move the checkout");
    assert.doesNotMatch(out.message, /updated/);
  } finally {
    fs.renameSync(hidden, f.remote);
  }
});

test("RPL-264 m-1 detached: local commit ahead of origin/main (behind) is not moved", () => {
  const f = makeFixture("rpl264-behind");
  git(f.clone, ["checkout", "-q", "--detach"]);
  fs.writeFileSync(path.join(f.clone, "LOCAL.txt"), "local\n");
  git(f.clone, ["add", "LOCAL.txt"]);
  git(f.clone, ["commit", "-qm", "local ahead"]);
  manage(f);
  const before = head(f);
  runDetached(f, { calls: [] });
  assert.equal(head(f), before, "a checkout ahead of origin/main must not move backwards");
});

test("RPL-264 m-1 detached: local commit diverged from origin/main is not moved", () => {
  const f = makeFixture("rpl264-diverged");
  git(f.clone, ["checkout", "-q", "--detach"]);
  fs.writeFileSync(path.join(f.clone, "LOCAL.txt"), "local\n");
  git(f.clone, ["add", "LOCAL.txt"]);
  git(f.clone, ["commit", "-qm", "local diverged"]);
  manage(f);
  const before = head(f);
  advanceRemote(f);
  runDetached(f, { calls: [] });
  assert.equal(head(f), before, "a diverged checkout must not be moved");
});

test("detached + dirty tracked file: skipped without fetch, stamp, or install", () => {
  const f = manage(detachedFixture("detached-dirty"));
  advanceRemote(f);
  const before = head(f);
  fs.writeFileSync(path.join(f.clone, "VERSION"), "local edit\n");
  const calls = [];
  const out = runDetached(f, { calls });
  assert.deepEqual(out, { applied: false, message: "" });
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
  assert.equal(calls.length, 0);
});

test("detached + untracked file: skipped", () => {
  const f = manage(detachedFixture("detached-untracked"));
  advanceRemote(f);
  const before = head(f);
  fs.writeFileSync(path.join(f.clone, "scratch.txt"), "x\n");
  const calls = [];
  assert.equal(runDetached(f, { calls }).applied, false);
  assert.equal(head(f), before);
  assert.equal(calls.length, 0);
});

test("detached + local commit not in origin history: HEAD kept, never moved to origin", () => {
  // 기록된 HEAD가 로컬 커밋이면 분기 때문에 옮기지 않는다. 설치 확정 상태가 아니므로 현재 HEAD의 설치만 다시 시도한다.
  const f = detachedFixture("detached-local-commit");
  advanceRemote(f);
  fs.writeFileSync(path.join(f.clone, "local.txt"), "local\n");
  git(f.clone, ["add", "."]);
  git(f.clone, ["commit", "-qm", "local commit"]);
  manage(f);
  const before = head(f);
  const calls = [];
  const out = runDetached(f, { calls });
  assert.equal(out.applied, false);
  assert.match(out.message, /설치 재시도/);
  assert.equal(head(f), before, "HEAD must stay on the local commit");
  assert.equal(calls.length, 1, "only the install of the current HEAD is retried");
});

test("detached + merge in progress: skipped", () => {
  const f = manage(detachedFixture("detached-merging"));
  advanceRemote(f);
  fs.writeFileSync(path.join(f.clone, ".git", "MERGE_HEAD"), `${head(f)}\n`);
  const before = head(f);
  assert.equal(runDetached(f, { calls: [] }).applied, false);
  assert.equal(head(f), before);
});

test("detached + no managed state (unmanaged or human-pinned checkout): never moved, never installed", () => {
  // 수동 설치나 검수용 고정 체크아웃처럼 setup 이 관리 대상으로 기록하지 않은 HEAD는 절대 옮기지 않는다.
  const f = detachedFixture("detached-unmanaged");
  advanceRemote(f);
  const before = head(f);
  const calls = [];
  assert.deepEqual(runDetached(f, { calls }), { applied: false, message: "" });
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(stateFilePath(f)), false);
  assert.equal(calls.length, 0);
});

test("detached + managed state differs from HEAD (human pinned another SHA): never moved or installed, state kept", () => {
  const f = manage(detachedFixture("detached-pinned"));
  const pinned = advanceRemote(f);
  advanceRemote(f);
  git(f.clone, ["fetch", "-q", "origin"]);
  git(f.clone, ["checkout", "-q", "--detach", pinned]);
  const stateBefore = readState(f);
  assert.notEqual(stateBefore.checkout_sha, pinned);
  const calls = [];
  assert.deepEqual(runDetached(f, { calls }), { applied: false, message: "" });
  assert.equal(head(f), pinned);
  assert.deepEqual(readState(f), stateBefore, "state must not change on skip");
  assert.equal(calls.length, 0);
});

test("detached + managed: state follows HEAD after a move, and the next move works after the throttle", () => {
  const f = manage(detachedFixture("detached-rerecord"));
  const first = advanceRemote(f);
  assert.equal(runDetached(f, { calls: [] }).applied, true);
  assert.equal(head(f), first);
  assert.equal(readState(f).checkout_sha, first, "state must follow the new HEAD");
  // 실제 설치 프로세스가 끝나면 finish-install 이 잠금을 푼다. 이 단계를 생략하면 잠금이 남아 다음 갱신이 막힌다.
  assert.equal(finishInstall({ env: f.env(), sha: first, exitCode: 0, now: NOW }), true);
  const second = advanceRemote(f);
  assert.equal(runDetached(f, { now: NOW + HOUR * 6 + 1, calls: [] }).applied, true);
  assert.equal(head(f), second);
  assert.equal(readState(f).checkout_sha, second);
});

test("install lock held by another session: skipped, nothing fetched or moved, message says it is installing", () => {
  const f = manage(detachedFixture("detached-locked"));
  advanceRemote(f);
  const before = head(f);
  fs.writeFileSync(lockFilePath(f), `${NOW}\n`);
  setLockMtime(f, NOW - MINUTE);
  const calls = [];
  const out = runDetached(f, { calls });
  assert.equal(out.applied, false);
  assert.match(out.message, /설치·갱신 중/);
  assert.equal(head(f), before);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(lockFilePath(f)), true, "a busy lock belongs to the other session");
});

test("install lock older than 30 minutes is reclaimed and the update proceeds", () => {
  const f = manage(detachedFixture("detached-stale-lock"));
  const target = advanceRemote(f);
  fs.writeFileSync(lockFilePath(f), `${NOW}\n`);
  setLockMtime(f, NOW - 31 * MINUTE);
  const calls = [];
  assert.equal(runDetached(f, { calls }).applied, true);
  assert.equal(head(f), target);
  assert.equal(calls.length, 1);
});

test("install result: success records installed_sha and releases the lock; failure keeps the previous installed_sha", () => {
  const f = manage(detachedFixture("detached-result"));
  const first = advanceRemote(f);
  assert.equal(runDetached(f, { calls: [] }).applied, true);
  assert.equal(finishInstall({ env: f.env(), sha: first, exitCode: 0, now: NOW }), true);
  let state = readState(f);
  assert.equal(state.install_status, "succeeded");
  assert.equal(state.installed_sha, first);
  assert.equal(fs.existsSync(lockFilePath(f)), false, "lock released by the finished install");
  // 설치가 확정된 뒤 같은 날 다시 열어도 조용하다(최신 적용됨 상태에는 안내를 붙이지 않는다).
  assert.deepEqual(runDetached(f, { now: NOW + MINUTE, calls: [] }), { applied: false, message: "" });

  const second = advanceRemote(f);
  assert.equal(runDetached(f, { now: NOW + HOUR * 6 + 1, calls: [] }).applied, true);
  assert.equal(finishInstall({ env: f.env(), sha: second, exitCode: 1, now: NOW + HOUR * 6 + 1 }), false);
  state = readState(f);
  assert.equal(state.install_status, "failed");
  assert.equal(state.checkout_sha, second);
  assert.equal(state.installed_sha, first, "previous successful install must be kept");
  assert.equal(state.exit_code, 1);
  assert.equal(fs.existsSync(lockFilePath(f)), false);
});

test("failed install is retried on the next session even when HEAD is already the latest", () => {
  const f = manage(detachedFixture("detached-retry"));
  const first = advanceRemote(f);
  const calls = [];
  runDetached(f, { calls });
  finishInstall({ env: f.env(), sha: first, exitCode: 2, now: NOW });
  const out = runDetached(f, { now: NOW + 2 * MINUTE, calls });
  assert.equal(out.applied, false, "no new commit, so HEAD does not move");
  assert.match(out.message, /설치 재시도/);
  assert.equal(calls.length, 2, "install must run again");
  assert.equal(head(f), first);
  assert.equal(readState(f).install_status, "running");
});

test("install interrupted by the SessionStart time limit: stale running state and stale lock recover on the next session", () => {
  // 훅이 5초 제한에 걸려 설치 기동 뒤 상태를 끝내지 못한 상황을 흉내 낸다. 프로세스는 끝났지만 finish 는 없다.
  const f = manage(detachedFixture("detached-interrupted"));
  advanceRemote(f);
  const calls = [];
  assert.equal(runDetached(f, { calls, now: NOW }).applied, true);
  assert.equal(readState(f).install_status, "running");
  setLockMtime(f, NOW);
  const out = runDetached(f, { now: NOW + 31 * MINUTE, calls });
  assert.match(out.message, /설치 재시도/, "stale running state must be retried even inside the throttle window");
  assert.equal(calls.length, 2);
  assert.equal(readState(f).install_status, "running");
  assert.equal(readState(f).started_at, new Date(NOW + 31 * MINUTE).toISOString());
});

test("install cannot start: state marked failed, lock released, update still applied (session not blocked)", () => {
  const f = manage(detachedFixture("detached-install-throws"));
  const target = advanceRemote(f);
  const out = runDetached(f, { runInstall: () => { throw new Error("boom"); } });
  assert.equal(out.applied, true);
  assert.equal(head(f), target);
  assert.match(out.message, /설치 시작 실패/);
  assert.equal(readState(f).install_status, "failed");
  assert.equal(fs.existsSync(lockFilePath(f)), false);
});

test("install runs make targets, not setup.sh directly, and reports the result through finish-install", () => {
  const script = installScript();
  assert.match(script, /make "\$step"/);
  assert.match(script, /finish-install/);
  assert.doesNotMatch(script, /setup\.sh/);
});

// 설치 스크립트를 실제로 bash 로 돌린다. make 는 가짜 실행 파일로 바꿔 단계 중 트리를 바꾸는 상황을 재현한다.
//   ok: 아무것도 안 바꿈 / head: 커밋으로 HEAD 이동 / dirty: 추적 안 되는 파일 생성
const FAKE_MAKE = [
  "#!/bin/bash",
  'case "$FAKE_MAKE_MODE" in',
  '  head) git commit -q --allow-empty -m "install side effect" ;;',
  '  dirty) echo x > untracked-by-install.txt ;;',
  "esac",
  "exit 0",
  "",
].join("\n");

function runInstallScript(f, mode) {
  const binDir = path.join(f.root, `bin-${mode}`);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "make"), FAKE_MAKE, { mode: 0o755 });
  const logPath = path.join(stateDirOf(f), "auto-update-install.log");
  const sha = head(f);
  const result = spawnSync("bash", [
    "-c", installScript(), "oh-my-ai-auto-install",
    f.clone, logPath, sha, process.execPath,
    path.join(repoRoot, "scripts", "lib", "session-start-auto-update.mjs"),
    "install-shared", "install-dev-main-flow",
  ], {
    env: { ...process.env, ...GIT_ENV, ...f.env(), FAKE_MAKE_MODE: mode, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `install script failed: ${result.stderr}`);
  return sha;
}

test("install: HEAD moved during an install step is not succeeded (unknown, installed_sha kept)", () => {
  const f = manage(detachedFixture("install-head-moved"));
  advanceRemote(f);
  assert.equal(runDetached(f, { calls: [] }).applied, true);
  runInstallScript(f, "head");
  const state = readState(f);
  assert.equal(state.install_status, "unknown");
  assert.equal(state.installed_sha, null);
  assert.equal(state.exit_code, 0);
  assert.equal(fs.existsSync(lockFilePath(f)), false, "lock released");
});

test("install: working tree dirtied during an install step is not succeeded (unknown)", () => {
  const f = manage(detachedFixture("install-dirty"));
  advanceRemote(f);
  assert.equal(runDetached(f, { calls: [] }).applied, true);
  runInstallScript(f, "dirty");
  const state = readState(f);
  assert.equal(state.install_status, "unknown");
  assert.equal(state.installed_sha, null);
});

test("install: clean tree and same HEAD through every step records succeeded (control)", () => {
  const f = manage(detachedFixture("install-clean"));
  const target = advanceRemote(f);
  assert.equal(runDetached(f, { calls: [] }).applied, true);
  const sha = runInstallScript(f, "ok");
  assert.equal(sha, target);
  const state = readState(f);
  assert.equal(state.install_status, "succeeded");
  assert.equal(state.installed_sha, target);
});

test("record-managed-head keeps the install result for the same SHA", () => {
  const f = manage(detachedFixture("detached-keep"));
  const sha = head(f);
  runDetached(f, { calls: [] });
  finishInstall({ env: f.env(), sha, exitCode: 0, now: NOW });
  assert.equal(recordManagedHead({ env: f.env(), canonicalOrigin: f.origin }), true);
  assert.equal(readState(f).install_status, "succeeded");
  assert.equal(readState(f).installed_sha, sha);
});

test("recordManagedHead: refuses a non-canonical checkout (no state written)", () => {
  const f = detachedFixture("record-other-remote", { origin: "https://github.com/someone-else/oh-my-ai.git" });
  assert.equal(recordManagedHead({ env: f.env(), canonicalOrigin: f.origin }), false);
  assert.equal(fs.existsSync(stateFilePath(f)), false);
});

test("detached + non-canonical origin: never fetched or moved", () => {
  const f = detachedFixture("detached-other-remote", { origin: "https://github.com/someone-else/oh-my-ai.git" });
  advanceRemote(f);
  const before = head(f);
  assert.equal(runDetached(f, { calls: [] }).applied, false);
  assert.equal(head(f), before);
});

test("detached + not opted in (variable unset): nothing happens (Community default OFF)", () => {
  const f = manage(detachedFixture("detached-optout"));
  advanceRemote(f);
  const before = head(f);
  const calls = [];
  const out = runSessionStartAutoUpdate({ env: f.env({ OH_MY_AI_AUTO_UPDATE: undefined }), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall(calls) });
  assert.deepEqual(out, { applied: false, message: "" });
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
  assert.equal(calls.length, 0);
});

test("installer in a temp copy with temp HOME: a conflicting install keeps the user's existing files", () => {
  // 실제 setup.sh 를 한 번 돌린다. 설치는 git pre-commit 훅을 저장소 hooks 에 쓰므로 원본 저장소가 아니라
  // 독립된 복사본(자체 .git)과 임시 HOME 에서만 돌린다.
  const copyRoot = fs.mkdtempSync(path.join(tempRoot, "installer-copy-"));
  const copy = path.join(copyRoot, "repo");
  const skip = (src) => !src.split(path.sep).some((part) => part === ".git" || part === "node_modules");
  fs.cpSync(repoRoot, copy, { recursive: true, filter: skip });
  git(copy, ["init", "-q"]);
  const home = path.join(copyRoot, "home");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), `${JSON.stringify({ theme: "dark" })}\n`);
  fs.writeFileSync(path.join(home, ".local", "bin", "oh-my-ai"), "user-owned\n");
  const result = spawnSync("bash", [path.join(copy, "setup.sh"), "--install-shared"], {
    cwd: copy,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, ".local", "state") },
    timeout: 120000,
  });
  assert.equal(typeof result.status, "number", result.error ? String(result.error) : "installer did not finish");
  assert.equal(fs.readFileSync(path.join(home, ".local", "bin", "oh-my-ai"), "utf8"), "user-owned\n", "conflicting user file must not be replaced");
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).theme, "dark", "user settings must survive the merge");
});

test("settings merge (install path): existing user keys and hooks survive merge-runtime-hooks", () => {
  // 설치 명령이 settings 를 덮어쓰지 않는지 확인한다. setup.sh 설치는 merge 모드의 merge-runtime-hooks.mjs 만 호출한다.
  const dir = fs.mkdtempSync(path.join(tempRoot, "settings-merge-"));
  const target = path.join(dir, "settings.json");
  const userSettings = {
    theme: "dark",
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo user-hook", timeout: 5 }] }] },
  };
  fs.writeFileSync(target, `${JSON.stringify(userSettings, null, 2)}\n`);
  const result = spawnSync(process.execPath, [
    path.join(repoRoot, "scripts", "merge-runtime-hooks.mjs"),
    "--mode", "merge", "--runtime", "claude",
    "--source", path.join(repoRoot, "claude", "settings.json"),
    "--target", target,
  ], { encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const merged = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(merged.theme, "dark", "unrelated user key must be kept");
  const commands = merged.hooks.SessionStart.flatMap((entry) => entry.hooks.map((hook) => hook.command));
  assert.ok(commands.includes("echo user-hook"), "user hook must be kept");
  assert.ok(commands.length > 1, "managed hooks must be added");
});

cleanup();
for (const line of results) console.log(line);
console.log(`PASS session-start auto-update fixtures (${results.length} cases)`);
