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
  normalizeRemoteUrl,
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
// 픽스처 원격 기본 브랜치는 main 이므로 targetBranch 로 main 을 넘긴다(실제 기본값은 master).
const DETACHED = { targetBranch: "main" };
function detachedFixture(label, options) {
  const f = makeFixture(label, options);
  git(f.clone, ["checkout", "-q", "--detach"]);
  return f;
}
function fakeInstall(calls) {
  return (ctx) => {
    calls.push(ctx.steps);
    return `${ctx.steps.join(" + ")} running in background`;
  };
}

test("detached + clean + ancestor: moves to origin tip, runs install once, reports one line", () => {
  const f = detachedFixture("detached-clean");
  const target = advanceRemote(f);
  const before = head(f);
  const calls = [];
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall(calls) });
  assert.equal(out.applied, true);
  assert.equal(head(f), target);
  assert.notEqual(head(f), before);
  const symbolic = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: f.clone, encoding: "utf8" });
  assert.notEqual(symbolic.status, 0, "must stay detached");
  assert.deepEqual(calls, [["install-shared"]]);
  assert.match(out.message, /^oh-my-ai updated [0-9a-f]{7}→[0-9a-f]{7}; install-shared running in background/);
});

test("detached + clean: installs dev-main-flow only when it was installed before", () => {
  const f = detachedFixture("detached-devflow");
  advanceRemote(f);
  fs.mkdirSync(path.join(f.home, ".agents", "skills", "dev-main-flow"), { recursive: true });
  const calls = [];
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall(calls) });
  assert.equal(out.applied, true);
  assert.deepEqual(calls, [["install-shared", "install-dev-main-flow"]]);
});

test("detached + dirty tracked file: skipped without fetch or stamp", () => {
  const f = detachedFixture("detached-dirty");
  advanceRemote(f);
  const before = head(f);
  fs.writeFileSync(path.join(f.clone, "VERSION"), "local edit\n");
  const calls = [];
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall(calls) });
  assert.deepEqual(out, { applied: false, message: "" });
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
  assert.equal(calls.length, 0);
});

test("detached + untracked file: skipped", () => {
  const f = detachedFixture("detached-untracked");
  advanceRemote(f);
  const before = head(f);
  fs.writeFileSync(path.join(f.clone, "scratch.txt"), "x\n");
  const calls = [];
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall(calls) }).applied, false);
  assert.equal(head(f), before);
  assert.equal(calls.length, 0);
});

test("detached + local commit not in origin history: skipped, HEAD kept", () => {
  const f = detachedFixture("detached-local-commit");
  advanceRemote(f);
  fs.writeFileSync(path.join(f.clone, "local.txt"), "local\n");
  git(f.clone, ["add", "."]);
  git(f.clone, ["commit", "-qm", "local commit"]);
  const before = head(f);
  const calls = [];
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall(calls) });
  assert.deepEqual(out, { applied: false, message: "" });
  assert.equal(head(f), before);
  assert.equal(calls.length, 0);
});

test("detached + merge in progress: skipped", () => {
  const f = detachedFixture("detached-merging");
  advanceRemote(f);
  fs.writeFileSync(path.join(f.clone, ".git", "MERGE_HEAD"), `${head(f)}\n`);
  const before = head(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall([]) }).applied, false);
  assert.equal(head(f), before);
});

test("detached + non-canonical origin: never fetched or moved", () => {
  const f = detachedFixture("detached-other-remote", { origin: "https://github.com/someone-else/oh-my-ai.git" });
  advanceRemote(f);
  const before = head(f);
  assert.equal(runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall([]) }).applied, false);
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
});

test("detached + not opted in (variable unset): nothing happens (Community default OFF)", () => {
  const f = detachedFixture("detached-optout");
  advanceRemote(f);
  const before = head(f);
  const calls = [];
  const out = runSessionStartAutoUpdate({ env: f.env({ OH_MY_AI_AUTO_UPDATE: undefined }), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: fakeInstall(calls) });
  assert.deepEqual(out, { applied: false, message: "" });
  assert.equal(head(f), before);
  assert.equal(fs.existsSync(f.stamp), false);
  assert.equal(calls.length, 0);
});

test("detached + install runner throws: update still applied, session not blocked", () => {
  const f = detachedFixture("detached-install-throws");
  const target = advanceRemote(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, ...DETACHED, runInstall: () => { throw new Error("boom"); } });
  assert.equal(out.applied, true);
  assert.equal(head(f), target);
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
