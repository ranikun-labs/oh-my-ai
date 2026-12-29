#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import {
  AUTO_UPDATE_THROTTLE_MS,
  CANONICAL_REMOTE,
  applyUpdate,
  finishInstall,
  normalizeRemoteUrl,
  recordManagedHead,
  runSessionStartAutoUpdate as autoUpdate,
  stageCheck,
} from "./lib/session-start-auto-update.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(scriptDir);
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-auto-update-fixtures."));
const modulePath = path.join(scriptDir, "lib", "session-start-auto-update.mjs");
// 프로세스 목록은 주입한다. 기본값은 이 시험을 부른 세션 하나만 있는 상태다.
const SELF = 990001;
const row = (pid, args, { ppid = 1, uid = process.getuid(), stat = "S" } = {}) => `${pid} ${ppid} ${uid} ${stat} ${args}`;
const processes = (...others) => () => [row(process.pid, "node test", { ppid: SELF }), row(SELF, "/opt/bin/claude --resume"), ...others].join("\n");
// 새 세션 하나: 훅 → 백그라운드(설치만 대체). applied 는 옮기고 설치까지 성공했는지다.
const runSessionStartAutoUpdate = (options) => {
  let started = null;
  const out = autoUpdate({ listProcesses: processes(), source: "startup", startApply: (ctx) => { started = ctx; return true; }, ...options });
  const status = started && applyUpdate({ ...started, listProcesses: processes(), stage: () => "", install: () => 0, complete: () => true });
  return { ...out, applied: status === "succeeded" };
};
// 실제 설치를 돌리는 시험은 오래 걸려 묶음별 워커에서 동시에 돌린다. 각 워커는 자기 묶음만 실행한다.
const SHARDS = ["real-1", "real-2", "real-3", "real-4"];
const shard = isMainThread ? "main" : workerData;
const workers = isMainThread ? SHARDS.map((name) => new Promise((resolve, reject) => {
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: name });
  worker.on("message", resolve);
  worker.on("error", reject);
  worker.on("exit", (code) => reject(new Error(`${name} exited ${code} without a result`)));
})) : [];
for (const worker of workers) worker.catch(() => {});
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
function test(name, fn, group = "main") {
  if (group !== shard) return;
  const started = Date.now();
  try {
    fn();
    results.push(`PASS ${name} (${shard}, ${Date.now() - started}ms)`);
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
  assert.match(out.message, /^oh-my-ai 갱신 준비 [0-9a-f]{7}→[0-9a-f]{7}; install-shared running in background/);
  assert.equal(git(f.clone, ["symbolic-ref", "--short", "HEAD"]), "main", "must stay on the branch");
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

test("diverged history: ff-only refuses and tells the reason once a day", () => {
  const f = makeFixture("diverged");
  advanceRemote(f);
  fs.writeFileSync(path.join(f.clone, "local.txt"), "local\n");
  git(f.clone, ["add", "."]);
  git(f.clone, ["commit", "-qm", "local commit"]);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin });
  assert.equal(out.applied, false);
  assert.match(out.message, /자동 갱신 건너뜀: 설치본이 origin\/main 의 이력에 없음\. 설치 저장소에서 다음 명령: git log --oneline origin\/main\.\.HEAD/);
  const again = (hours) => runSessionStartAutoUpdate({ env: f.env(), now: NOW + hours * 60 * 60 * 1000, canonicalOrigin: f.origin }).message;
  assert.equal(again(7), "", "the same reason is shown once a day");
  assert.match(again(25), /자동 갱신 건너뜀/);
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

// RPL-481: 자동 갱신을 켰는데 건너뛰면 이유와 조치를 한 줄로 알린다. 갱신 조건 자체는 바뀌지 않는다.
const DAY = 24 * 60 * 60 * 1000;
const dropOriginHead = (f) => git(f.clone, ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
const addUntracked = (f, name = "private-notes.txt") => fs.writeFileSync(path.join(f.clone, name), "scratch\n");
const startSession = (f, now = NOW, env = {}) => runSessionStartAutoUpdate({ env: f.env(env), now, canonicalOrigin: f.origin });
function assertSkipped(f, out, ...patterns) {
  assert.equal(out.applied, false);
  for (const pattern of patterns) assert.match(out.message, pattern);
  assert.equal(out.message.includes("\n"), false, "notice must be one line");
  assert.equal(fs.existsSync(f.stamp), false, "a skipped run must not consume the update throttle");
}

test("skip notice: missing origin/HEAD is reported with the fix", () => {
  const f = makeFixture("skip-origin-head");
  advanceRemote(f);
  dropOriginHead(f);
  const before = head(f);
  const out = startSession(f);
  assertSkipped(f, out, /자동 갱신 건너뜀/, /원격 기본 브랜치 정보 없음/, /git remote set-head origin -a/);
  assert.doesNotMatch(out.message, /추적 안 된/);
  assert.equal(head(f), before);
});

test("skip notice: untracked files are reported as a count and left alone", () => {
  const f = makeFixture("skip-untracked");
  advanceRemote(f);
  addUntracked(f);
  addUntracked(f, "second.txt");
  assertSkipped(f, startSession(f), /추적 안 된 항목 2개/);
  assert.equal(fs.existsSync(path.join(f.clone, "private-notes.txt")), true);
});

test("skip notice: both causes appear in one line; the update resumes only after both are fixed", () => {
  const f = makeFixture("skip-both");
  const target = advanceRemote(f);
  dropOriginHead(f);
  addUntracked(f);
  assertSkipped(f, startSession(f), /원격 기본 브랜치 정보 없음/, /추적 안 된 항목 1개/);
  fs.rmSync(path.join(f.clone, "private-notes.txt"));
  assert.equal(startSession(f).applied, false);
  git(f.clone, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const out = startSession(f);
  assert.equal(out.applied, true);
  assert.equal(head(f), target);
  assert.doesNotMatch(out.message, /건너뜀/);
});

test("skip notice: modified files, merge in progress and wrong upstream are reported", () => {
  const f = makeFixture("skip-others");
  fs.writeFileSync(path.join(f.clone, "VERSION"), "local edit\n");
  fs.writeFileSync(path.join(f.clone, ".git", "MERGE_HEAD"), `${head(f)}\n`);
  git(f.clone, ["branch", "--unset-upstream"]);
  assertSkipped(f, startSession(f), /커밋 안 된 변경 1개/, /진행 중인 병합/, /추적 브랜치/);
});

test("skip notice: following the advice for untracked or modified files really resumes the update", () => {
  // 커밋을 권하면 로컬 이력이 갈라져 fast-forward 가 다시 조용히 멈춘다. 안내대로 했을 때 갱신되는지 확인한다.
  const untracked = makeFixture("skip-advice-untracked");
  const untrackedTarget = advanceRemote(untracked);
  addUntracked(untracked);
  const first = startSession(untracked);
  assertSkipped(untracked, first, /저장소 밖으로 옮기기/);
  assert.doesNotMatch(first.message, /커밋하/);
  fs.renameSync(path.join(untracked.clone, "private-notes.txt"), path.join(untracked.root, "private-notes.txt"));
  assert.equal(startSession(untracked).applied, true);
  assert.equal(head(untracked), untrackedTarget);

  const changed = makeFixture("skip-advice-changed");
  const changedTarget = advanceRemote(changed);
  fs.writeFileSync(path.join(changed.clone, "VERSION"), "local edit\n");
  const second = startSession(changed);
  assertSkipped(changed, second, /저장소 밖에 보관하고 되돌리기/);
  assert.doesNotMatch(second.message, /커밋하/);
  fs.copyFileSync(path.join(changed.clone, "VERSION"), path.join(changed.root, "VERSION.kept"));
  git(changed.clone, ["checkout", "--", "VERSION"]);
  assert.equal(startSession(changed).applied, true);
  assert.equal(head(changed), changedTarget);
});

test("skip notice: cancelling a merge in progress as advised really resumes the update", () => {
  const f = makeFixture("skip-advice-merge");
  git(f.seed, ["checkout", "-q", "-b", "side"]);
  fs.writeFileSync(path.join(f.seed, "side.txt"), "side\n");
  git(f.seed, ["add", "."]);
  git(f.seed, ["commit", "-qm", "side"]);
  git(f.seed, ["push", "-q", "origin", "side"]);
  git(f.seed, ["checkout", "-q", "main"]);
  git(f.clone, ["fetch", "-q", "origin", "side"]);
  git(f.clone, ["merge", "-q", "--no-ff", "--no-commit", "FETCH_HEAD"]);
  const target = advanceRemote(f);
  const out = startSession(f);
  assertSkipped(f, out, /진행 중인 병합·리베이스 등이 있음\(확인 후 필요한 내용을 저장소 밖에 보관하고 취소하기\)/);
  git(f.clone, ["merge", "--abort"]);
  assert.equal(startSession(f).applied, true);
  assert.equal(head(f), target);
});

test("skip notice: the upstream command is complete and works as printed", () => {
  const f = makeFixture("skip-advice-upstream");
  const target = advanceRemote(f);
  git(f.clone, ["branch", "--unset-upstream"]);
  const out = startSession(f);
  assertSkipped(f, out, /git branch -u origin\/main 실행/);
  git(f.clone, /git (branch -u \S+)/.exec(out.message)[1].split(" "));
  assert.equal(startSession(f).applied, true);
  assert.equal(head(f), target);
});

test("skip notice: missing origin/HEAD advice tells the user to check the default branch", () => {
  const f = makeFixture("skip-advice-origin-head");
  dropOriginHead(f);
  assertSkipped(f, startSession(f), /set-head origin -a 실행 후 현재 브랜치가 그 기본 브랜치인지 확인/);
});

test("skip notice: reading the state runs no repository-configured command and leaves the index untouched", () => {
  const f = makeFixture("skip-read-only");
  const marker = path.join(f.root, "configured-command-ran");
  const script = path.join(f.root, "monitor.sh");
  fs.writeFileSync(script, `#!/bin/sh\n: > "${marker}"\nexit 1\n`, { mode: 0o755 });
  dropOriginHead(f);
  addUntracked(f);
  // 내용은 같고 시각만 다르면 git status 가 index 를 새로 쓰려 한다.
  fs.utimesSync(path.join(f.clone, "VERSION"), new Date(NOW), new Date(NOW));
  git(f.clone, ["config", "core.fsmonitor", script]);
  const index = path.join(f.clone, ".git", "index");
  const before = fs.readFileSync(index);
  assertSkipped(f, startSession(f), /추적 안 된 항목 1개/);
  assert.equal(fs.existsSync(marker), false, "configured command must not run");
  assert.equal(before.equals(fs.readFileSync(index)), true, "index must not be rewritten");
});

test("skip notice: silent when opted out, in CI, up to date, or on a work branch", () => {
  const off = makeFixture("skip-off");
  dropOriginHead(off);
  addUntracked(off);
  assert.equal(startSession(off, NOW, { OH_MY_AI_AUTO_UPDATE: undefined }).message, "");
  assert.equal(startSession(off, NOW, { CI: "true" }).message, "");

  assert.equal(startSession(makeFixture("skip-current")).message, "");

  const work = makeFixture("skip-work");
  git(work.clone, ["checkout", "-q", "-b", "feature/x"]);
  addUntracked(work);
  // RPL-481: 기본 브랜치가 아닌 작업 브랜치는 조용히 건너뛰지 않고 이유·현재 SHA·다음 명령을 한 번 알린다(하루 1회).
  assert.match(startSession(work).message, /자동 갱신 건너뜀: 기본 브랜치가 아닌 feature\/x에 있음\(현재 [0-9a-f]{7}, 채널 미설정\)/, "work branch with a known default branch");
  assert.equal(startSession(work).message, "", "same notice is not repeated within a day");
  dropOriginHead(work);
  // RPL-481: 기본 브랜치를 모르는 작업 브랜치도 조용하지 않고 이유와 다음 명령을 알린다.
  assert.match(startSession(work).message, /기본 브랜치 정보 없는 작업 브랜치 feature\/x에 있음.*git remote set-head origin -a/, "work branch with an unknown default branch");
});

test("skip notice: detached checkout warns only when the harness manages that HEAD", () => {
  const f = makeFixture("skip-detached");
  git(f.clone, ["checkout", "-q", "--detach"]);
  addUntracked(f);
  assert.equal(startSession(f).message, "", "a HEAD pinned by the user must stay silent");
  fs.rmSync(path.join(f.clone, "private-notes.txt"));
  assert.equal(recordManagedHead({ env: f.env(), canonicalOrigin: f.origin }), true);
  addUntracked(f);
  assertSkipped(f, startSession(f), /추적 안 된 항목 1개/);
});

test("skip notice: the same reason is shown once a day; a new reason is shown at once", () => {
  const f = makeFixture("skip-repeat");
  addUntracked(f);
  assert.notEqual(startSession(f).message, "");
  addUntracked(f, "second.txt");
  assert.equal(startSession(f, NOW + 1000).message, "", "a changed count is still the same reason");
  dropOriginHead(f);
  assertSkipped(f, startSession(f, NOW + 2000), /원격 기본 브랜치 정보 없음/, /추적 안 된 항목 2개/);
  assert.equal(startSession(f, NOW + DAY).message, "");
  assert.notEqual(startSession(f, NOW + 2000 + DAY).message, "");
});

test("skip notice: state that cannot be saved never blocks the session", () => {
  const f = makeFixture("skip-state-fail");
  addUntracked(f);
  // 기록 파일 자리에 디렉터리가 있어 읽기·쓰기가 모두 실패하는 경우: 알림은 나오고 예외는 없다.
  fs.mkdirSync(path.join(f.stateHome, "oh-my-ai", "auto-update-skip-notice"), { recursive: true });
  assertSkipped(f, startSession(f), /추적 안 된 항목 1개/);
  // 상태 디렉터리 자체를 만들 수 없는 경우: 기존 동작대로 조용히 건너뛴다.
  const blocked = path.join(f.root, "not-a-directory");
  fs.writeFileSync(blocked, "");
  assert.deepEqual(startSession(f, NOW, { XDG_STATE_HOME: blocked }), { applied: false, message: "" });
});

test("skip notice: never prints file names, local paths, remote URL or credentials", () => {
  const f = makeFixture("skip-sensitive", { origin: "https://x-access-token:fixture-credential@github.com/ranikun-labs/oh-my-ai.git" });
  dropOriginHead(f);
  addUntracked(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW });
  assertSkipped(f, out, /추적 안 된 항목 1개/);
  for (const secret of ["private-notes", f.root, tempRoot, "github.com", "https:", "x-access-token", "fixture-credential"]) {
    assert.equal(out.message.includes(secret), false, `must not print ${secret}`);
  }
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

test("offline remote: skip with a reason, no throw, throttle still recorded", () => {
  const f = makeFixture("offline");
  advanceRemote(f);
  // 정식 원격 주소가 존재하지 않는 로컬 경로로 해석되는 경우: 정체성은 맞고 fetch 만 실패해야 한다.
  const missing = `file://${path.join(f.root, "does-not-exist.git")}`;
  git(f.clone, ["config", "remote.origin.url", missing]);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: missing });
  assert.equal(out.applied, false);
  assert.match(out.message, /자동 갱신 건너뜀: 원격에서 새 버전 정보를 받지 못함.*다음 명령: git fetch origin main/);
  assert.equal(out.message.includes(f.root), false, "must not print local paths");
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
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const stateDirOf = (f) => path.join(f.stateHome, "oh-my-ai");
const stateFilePath = (f) => path.join(stateDirOf(f), "auto-update-state.json");
const lockFilePath = (f) => path.join(stateDirOf(f), "auto-update.lock");
const readState = (f) => JSON.parse(fs.readFileSync(stateFilePath(f), "utf8"));
const installLog = (f) => fs.readFileSync(path.join(stateDirOf(f), "auto-update-install.log"), "utf8");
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

// 세션 시작 훅 한 번. 백그라운드 실행은 기록만 하고(f.pending), finishApply 가 그 자리에서 이어 실행한다.
// applied 는 메시지가 아니라 실제 HEAD 이동으로 판정한다.
function runDetached(f, { now = NOW, calls = [], started = true, startApply, background = false, ...options } = {}) {
  const before = head(f);
  const out = runSessionStartAutoUpdate({
    env: f.env(),
    now,
    canonicalOrigin: f.origin,
    targetBranch: "main",
    source: "startup",
    // background: 제품과 같은 분리 프로세스를 실제로 띄운다.
    startApply: background ? undefined : startApply ?? ((ctx) => {
      calls.push(ctx);
      if (started) f.pending = ctx;
      return started;
    }),
    ...options,
  });
  return { ...out, applied: head(f) !== before };
}

function finishApply(f, { exitCode = 0, ...options } = {}) {
  const ctx = f.pending;
  f.pending = null;
  return applyUpdate({ listProcesses: processes(), stage: () => "", install: () => exitCode, complete: () => true, ...ctx, ...options });
}

// 훅과 백그라운드를 이어서 실행한 세션 하나.
function fullSession(f, options = {}, finish = {}) {
  const before = head(f);
  const out = runDetached(f, options);
  const status = f.pending ? finishApply(f, finish) : null;
  return { ...out, status, applied: head(f) !== before };
}

test("detached + managed + clean + ancestor: the hook only prepares; the background moves to origin tip and installs once", () => {
  const f = manage(detachedFixture("detached-clean"));
  const target = advanceRemote(f);
  const before = head(f);
  const calls = [];
  const out = runDetached(f, { calls });
  assert.equal(head(f), before, "the hook must not move HEAD");
  assert.equal(calls.length, 1);
  assert.match(out.message, /^oh-my-ai 갱신 준비 [0-9a-f]{7}→[0-9a-f]{7}; install-shared running in background/);
  assert.match(out.message, /설치 진행 중, 최신 안전장치 적용 미확정/);
  let state = readState(f);
  assert.equal(state.target_sha, target);
  assert.equal(state.target_branch, "main");
  assert.equal(state.previous_sha, before);
  assert.equal(state.checkout_sha, before);
  assert.equal(state.install_status, "running");
  const steps = [];
  assert.equal(finishApply(f, { install: (ctx) => { steps.push(ctx.steps); return 0; } }), "succeeded");
  assert.equal(head(f), target);
  const symbolic = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: f.clone, encoding: "utf8" });
  assert.notEqual(symbolic.status, 0, "must stay detached");
  assert.deepEqual(steps, [["install-shared"]]);
  state = readState(f);
  assert.equal(state.checkout_sha, target);
  assert.equal(state.previous_sha, null);
});

// RPL-481: install-shared 가 Core Skill 을 Codex 에도 연결하므로 dev-main-flow 가 이미 있어도 단계를 더하지 않는다.
// 더하면 이름 충돌만으로 설치 전체가 failed 로 남아 세션마다 재설치한다.
test("detached + clean: an existing dev-main-flow entry adds no extra install step", () => {
  const f = manage(detachedFixture("detached-devflow"));
  advanceRemote(f);
  fs.mkdirSync(path.join(f.home, ".agents", "skills", "dev-main-flow"), { recursive: true });
  const steps = [];
  const out = fullSession(f, {}, { install: (ctx) => { steps.push(ctx.steps); return 0; } });
  assert.equal(out.applied, true);
  assert.deepEqual(steps, [["install-shared"]]);
});

test("detached + dirty tracked file: skipped without fetch, stamp, or install", () => {
  const f = manage(detachedFixture("detached-dirty"));
  advanceRemote(f);
  const before = head(f);
  fs.writeFileSync(path.join(f.clone, "VERSION"), "local edit\n");
  const calls = [];
  const out = runDetached(f, { calls });
  // 갱신·설치는 그대로 하지 않고, 건너뛴 이유만 알린다(RPL-481).
  assertSkipped(f, out, /커밋 안 된 변경 1개/);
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
  assert.equal(fullSession(f).applied, true);
  assert.equal(head(f), first);
  assert.equal(readState(f).checkout_sha, first, "state must follow the new HEAD");
  const second = advanceRemote(f);
  assert.equal(fullSession(f, { now: NOW + HOUR * 6 + 1 }).applied, true);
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
  assert.equal(fullSession(f, { calls }).applied, true);
  assert.equal(head(f), target);
  assert.equal(calls.length, 1);
});

test("install result: success records installed_sha and releases the lock; failure keeps the previous installed_sha", () => {
  const f = manage(detachedFixture("detached-result"));
  const first = advanceRemote(f);
  assert.equal(fullSession(f).applied, true);
  let state = readState(f);
  assert.equal(state.install_status, "succeeded");
  assert.equal(state.installed_sha, first);
  assert.equal(fs.existsSync(lockFilePath(f)), false, "lock released by the finished install");
  // 설치가 확정된 뒤 같은 날 다시 열어도 조용하다(최신 적용됨 상태에는 안내를 붙이지 않는다).
  assert.deepEqual(runDetached(f, { now: NOW + MINUTE }), { applied: false, message: "" });

  const second = advanceRemote(f);
  assert.equal(fullSession(f, { now: NOW + HOUR * 6 + 1 }, { exitCode: 1 }).status, "failed");
  state = readState(f);
  assert.equal(state.install_status, "failed");
  assert.equal(state.target_sha, second);
  assert.equal(state.checkout_sha, first, "the previous version must be active again");
  assert.equal(head(f), first);
  assert.equal(state.installed_sha, first, "previous successful install must be kept");
  assert.equal(state.exit_code, 1);
  assert.equal(fs.existsSync(lockFilePath(f)), false);
});

test("failed install is retried on the next session even when HEAD is already the latest", () => {
  const f = manage(detachedFixture("detached-retry"));
  const current = head(f);
  const calls = [];
  fullSession(f, { calls }, { exitCode: 2 });
  assert.equal(readState(f).install_status, "failed");
  const out = runDetached(f, { now: NOW + 2 * MINUTE, calls });
  assert.equal(out.applied, false, "no new commit, so HEAD does not move");
  assert.match(out.message, /설치 재시도/);
  assert.equal(calls.length, 2, "install must run again");
  assert.equal(head(f), current);
  assert.equal(readState(f).install_status, "running");
});

// RPL-481: 같은 SHA 의 실패는 다음 세션에서 한 번만 바로 재시도하고, 그 뒤에는 6시간 제한을 따른다.
const FAILED_NOTE = /설치 실패, 최신 안전장치 미적용/;
const RETRY_NOTE = /갱신 준비|설치 재시도/;
const failingSession = (f, calls, now) => fullSession(f, { now, calls }, { exitCode: 2 });

test("repeated install failure on the same SHA: one immediate retry, then only every 6 hours, and the failure stays visible", () => {
  const f = manage(detachedFixture("failed-throttle"));
  advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  assert.match(failingSession(f, calls, NOW + MINUTE).message, RETRY_NOTE);
  assert.equal(calls.length, 2);
  for (const later of [2 * MINUTE, 3 * MINUTE, 6 * HOUR]) {
    const out = failingSession(f, calls, NOW + later);
    assert.equal(out.applied, false);
    assert.match(out.message, FAILED_NOTE, "the failure must be shown in every session");
    assert.equal(calls.length, 2, "no reinstall inside the 6 hour window");
  }
  failingSession(f, calls, NOW + MINUTE + 6 * HOUR);
  assert.equal(calls.length, 3, "one attempt once the window has passed");
  assert.match(failingSession(f, calls, NOW + 2 * MINUTE + 6 * HOUR).message, FAILED_NOTE);
  assert.equal(calls.length, 3);
});

// I8 로 바뀐 계약: 끊긴 시도도 실패로 센다. 이미 두 번 실패한 버전이 또 끊기면 바로 다시 시도하지 않고 6시간을 기다린다.
test("an interrupted attempt after repeated failures counts as a failure: no immediate retry, one more after the window", () => {
  const f = manage(detachedFixture("failed-then-interrupted"));
  advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  failingSession(f, calls, NOW + MINUTE);
  const later = NOW + MINUTE + 6 * HOUR;
  runDetached(f, { now: later, calls });
  assert.equal(readState(f).install_status, "running");
  setLockMtime(f, later);
  assert.match(runDetached(f, { now: later + 31 * MINUTE, calls }).message, FAILED_NOTE);
  assert.equal(calls.length, 3);
  assert.match(runDetached(f, { now: later + 6 * HOUR, calls }).message, RETRY_NOTE);
  assert.equal(calls.length, 4);
});

test("I9 a new version is tried at once after repeated failures, without waiting 6 hours, and gets its own retry", () => {
  const f = manage(detachedFixture("failed-new-sha"));
  advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  failingSession(f, calls, NOW + MINUTE);
  const next = advanceRemote(f);
  const later = NOW + 2 * MINUTE;
  assert.match(failingSession(f, calls, later).message, /갱신 준비/);
  assert.equal(readState(f).target_sha, next);
  assert.equal(calls.length, 3);
  assert.match(failingSession(f, calls, later + MINUTE).message, RETRY_NOTE, "the failure count starts over for a new SHA");
  assert.equal(calls.length, 4);
  assert.match(failingSession(f, calls, later + 2 * MINUTE).message, FAILED_NOTE);
  assert.equal(calls.length, 4);
  const fixed = advanceRemote(f);
  assert.equal(fullSession(f, { now: later + 3 * MINUTE, calls }).applied, true);
  assert.equal(head(f), fixed);
});

test("a success clears the failure count, so a later failure is retried at once again", () => {
  const f = manage(detachedFixture("failed-reset"));
  const sha = advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  assert.equal(fullSession(f, { now: NOW + MINUTE, calls }).status, "succeeded");
  assert.equal(head(f), sha);
  assert.equal(readState(f).failed_attempts, 0);
});

test("a failed state file written before the failure count existed: one immediate retry, then the 6 hour limit", () => {
  const f = manage(detachedFixture("failed-old-state"));
  const calls = [];
  failingSession(f, calls, NOW);
  const { failed_attempts: _attempts, target_sha: _target, target_branch: _branch, previous_sha: _previous, ...old } = readState(f);
  fs.writeFileSync(stateFilePath(f), JSON.stringify(old));
  assert.match(failingSession(f, calls, NOW + MINUTE).message, /설치 재시도/);
  assert.match(failingSession(f, calls, NOW + 2 * MINUTE).message, FAILED_NOTE);
  assert.equal(calls.length, 2);
});

test("repeated install failure on a checkout a human re-pinned stays silent and untouched", () => {
  const f = manage(detachedFixture("failed-pinned"));
  advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  failingSession(f, calls, NOW + MINUTE);
  git(f.clone, ["checkout", "-q", "--detach", "origin/main"]);
  assert.deepEqual(runDetached(f, { now: NOW + 2 * MINUTE, calls }), { applied: false, message: "" });
  assert.equal(calls.length, 2);
});

test("install interrupted by the SessionStart time limit: stale running state and stale lock recover on the next session", () => {
  // 훅이 5초 제한에 걸려 설치 기동 뒤 상태를 끝내지 못한 상황을 흉내 낸다. 프로세스는 끝났지만 finish 는 없다.
  const f = manage(detachedFixture("detached-interrupted"));
  advanceRemote(f);
  const calls = [];
  runDetached(f, { calls, now: NOW });
  assert.equal(readState(f).install_status, "running");
  setLockMtime(f, NOW);
  const out = runDetached(f, { now: NOW + 31 * MINUTE, calls });
  assert.match(out.message, RETRY_NOTE, "stale running state must be retried even inside the throttle window");
  assert.equal(calls.length, 2);
  assert.equal(readState(f).install_status, "running");
  assert.equal(readState(f).started_at, new Date(NOW + 31 * MINUTE).toISOString());
});

test("install cannot start: state marked failed, lock released, HEAD kept (session not blocked)", () => {
  const f = manage(detachedFixture("detached-install-throws"));
  advanceRemote(f);
  const before = head(f);
  const out = runDetached(f, { startApply: () => { throw new Error("boom"); } });
  assert.equal(head(f), before);
  assert.match(out.message, /설치 시작 실패/);
  assert.equal(readState(f).install_status, "failed");
  assert.equal(readState(f).failed_attempts, 1);
  assert.equal(fs.existsSync(lockFilePath(f)), false);
});

// 실제 설치 단계를 돌린다. make 는 가짜 실행 파일로 바꿔 단계 중 트리를 바꾸는 상황을 재현한다.
//   ok: 아무것도 안 바꿈 / head: 커밋으로 HEAD 이동 / dirty: 추적 안 되는 파일 생성
const FAKE_MAKE = [
  "#!/bin/bash",
  'echo "fake-make-args: $*"',
  'case "$FAKE_MAKE_MODE" in',
  '  head) git commit -q --allow-empty -m "install side effect" ;;',
  '  dirty) echo x > untracked-by-install.txt ;;',
  "esac",
  "exit 0",
  "",
].join("\n");

function finishWithFakeMake(f, mode) {
  const binDir = path.join(f.root, `bin-${mode}`);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "make"), FAKE_MAKE, { mode: 0o755 });
  const env = { ...process.env, ...GIT_ENV, ...f.env(), FAKE_MAKE_MODE: mode, PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
  return finishApply(f, { env, install: undefined });
}

test("install runs make targets, not setup.sh directly", () => {
  const f = manage(detachedFixture("install-steps"));
  advanceRemote(f);
  runDetached(f);
  assert.equal(finishWithFakeMake(f, "ok"), "succeeded");
  const log = installLog(f);
  assert.match(log, /fake-make-args: install-shared\n/);
  assert.doesNotMatch(log, /setup\.sh/);
});

test("install: HEAD moved during an install step is not succeeded (unknown, installed_sha kept)", () => {
  const f = manage(detachedFixture("install-head-moved"));
  advanceRemote(f);
  runDetached(f);
  finishWithFakeMake(f, "head");
  const state = readState(f);
  assert.equal(state.install_status, "unknown");
  assert.equal(state.installed_sha, null);
  assert.equal(state.exit_code, 0);
  assert.equal(fs.existsSync(lockFilePath(f)), false, "lock released");
});

test("install: working tree dirtied during an install step is not succeeded (unknown)", () => {
  const f = manage(detachedFixture("install-dirty"));
  advanceRemote(f);
  runDetached(f);
  finishWithFakeMake(f, "dirty");
  const state = readState(f);
  assert.equal(state.install_status, "unknown");
  assert.equal(state.installed_sha, null);
});

test("unverified install (unknown) does not loop: the tree or HEAD that caused it also stops the next session", () => {
  for (const mode of ["dirty", "head"]) {
    const f = manage(detachedFixture(`unknown-loop-${mode}`));
    advanceRemote(f);
    const calls = [];
    runDetached(f, { calls });
    finishWithFakeMake(f, mode);
    assert.equal(readState(f).install_status, "unknown");
    for (const later of [MINUTE, 2 * MINUTE]) runDetached(f, { now: NOW + later, calls });
    assert.equal(calls.length, 1, `${mode}: must not reinstall`);
  }
});

test("install: clean tree and same HEAD through every step records succeeded (control)", () => {
  const f = manage(detachedFixture("install-clean"));
  const target = advanceRemote(f);
  runDetached(f);
  finishWithFakeMake(f, "ok");
  assert.equal(head(f), target);
  const state = readState(f);
  assert.equal(state.install_status, "succeeded");
  assert.equal(state.installed_sha, target);
});

// 이전 버전의 설치 스크립트는 새 버전으로 옮긴 뒤 이 모듈의 finish-install 을 부른다. 그 상태 파일에는 target_sha 가 없다.
test("finish-install still settles a run started by the previous version, and ignores the new flow", () => {
  const f = manage(detachedFixture("legacy-finish"));
  const sha = head(f);
  const legacy = { ...readState(f), install_status: "running", started_at: new Date(NOW).toISOString() };
  const settle = (state, options) => {
    fs.writeFileSync(stateFilePath(f), JSON.stringify(state));
    fs.writeFileSync(lockFilePath(f), `${NOW}\n`);
    return finishInstall({ env: f.env(), sha, now: NOW, complete: () => true, ...options });
  };
  assert.equal(settle(legacy, { exitCode: 0 }), true);
  assert.equal(readState(f).installed_sha, sha);
  assert.equal(fs.existsSync(lockFilePath(f)), false, "lock released");
  assert.equal(settle(legacy, { exitCode: 0, complete: () => false }), false);
  assert.equal(readState(f).install_status, "warn");
  assert.equal(readState(f).installed_sha, null);
  assert.equal(settle(legacy, { exitCode: 0, verified: false }), false);
  assert.equal(readState(f).install_status, "unknown");
  assert.equal(settle(legacy, { exitCode: 2 }), false);
  assert.equal(readState(f).install_status, "failed");
  assert.equal(readState(f).failed_attempts, 1);
  assert.equal(settle({ ...legacy, target_sha: sha }, { exitCode: 0 }), false);
  assert.equal(readState(f).install_status, "running", "a new-flow run is settled only by applyUpdate");
});

test("record-managed-head keeps the install result for the same SHA", () => {
  const f = manage(detachedFixture("detached-keep"));
  const sha = head(f);
  assert.equal(fullSession(f).status, "succeeded");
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
  const out = runSessionStartAutoUpdate({ env: f.env({ OH_MY_AI_AUTO_UPDATE: undefined }), now: NOW, canonicalOrigin: f.origin, targetBranch: "main", source: "startup", startApply: (ctx) => calls.push(ctx) });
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
  // 최상위 .oh-my-ai 는 실행 중 상태 폴더라 다른 시험이 동시에 파일을 만들고 지운다. 복사 대상에서 뺀다.
  const skip = (src) => !path.relative(repoRoot, src).split(path.sep).some((part, index) => part === ".git" || part === "node_modules" || (index === 0 && part === ".oh-my-ai"));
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

// ---- 실제 make install-shared·setup.sh 로 도는 자동 갱신 (RPL-481) ----
// 원본 저장소의 복사본을 원격으로 삼아 독립 clone 과 임시 HOME 에서만 설치한다.
let realRemote = null;
function realInstallFixture(label) {
  if (!realRemote) {
    const base = fs.mkdtempSync(path.join(tempRoot, "real-install-"));
    const seed = path.join(base, "seed");
    realRemote = path.join(base, "remote.git");
    // 최상위 .oh-my-ai 는 실행 중 상태 폴더라 다른 시험이 동시에 파일을 만들고 지운다. 복사 대상에서 뺀다.
    const skip = (src) => !path.relative(repoRoot, src).split(path.sep).some((part, index) => part === ".git" || part === "node_modules" || (index === 0 && part === ".oh-my-ai"));
    fs.cpSync(repoRoot, seed, { recursive: true, filter: skip, verbatimSymlinks: true });
    git(base, ["init", "-q", "-b", "main", seed]);
    git(seed, ["add", "-f", "-A"]);
    git(seed, ["commit", "-q", "-m", "installed"]);
    git(seed, ["commit", "-q", "--allow-empty", "-m", "upgrade"]);
    git(base, ["clone", "-q", "--bare", seed, realRemote]);
  }
  const root = fs.mkdtempSync(path.join(tempRoot, `real-${label}-`));
  const clone = path.join(root, "clone");
  const home = path.join(root, "home");
  const stateHome = path.join(root, "state");
  const origin = `file://${realRemote}`;
  git(root, ["clone", "-q", origin, clone]);
  git(clone, ["checkout", "-q", "--detach", "HEAD~1"]);
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.symlinkSync(path.join(clone, "claude", "CLAUDE.md"), path.join(home, ".claude", "CLAUDE.md"));
  return manage({
    root, clone, home, stateHome, origin,
    skills: path.join(home, ".agents", "skills"),
    // 호출자의 환경(CLAUDE_DIR·AGENT_DIR·CI 등)을 물려받지 않게 필요한 값만 넘긴다.
    env: () => ({ PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: stateHome, OH_MY_AI_AUTO_UPDATE: "1" }),
  });
}

// 실제 make install-shared 로 끝까지 돌린다. 임시 HOME 시험(stage)은 버전에만 달려 있어 아래 I2 시험에서 따로 돌린다.
const realSession = (f, now) => fullSession(f, { now }, { install: undefined, complete: undefined });
const installRuns = (f) => installLog(f).match(/make install-shared start/g).length;

// HOME 아래 모든 항목의 종류·내용·수정 시각. 두 시점을 비교해 바뀐 것이 없는지 본다.
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map((name) => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    const body = stat.isSymbolicLink() ? fs.readlinkSync(file) : stat.isFile() ? fs.readFileSync(file, "base64") : "dir";
    return `${name} ${stat.mtimeMs} ${body}`;
  });
}

// 첫 자동 갱신이 확정되고, 이어지는 두 세션(6시간 제한 안·밖)이 설치를 다시 하지 않고 HOME 도 바꾸지 않는지 본다.
// 사용자 Skill 때문에 필수 Skill 이 덜 연결되면 warn 이고(I7) installed_sha 는 올리지 않는다.
function assertInstallsOnce(f, status = "succeeded") {
  const start = Date.now();
  const previous = readState(f).installed_sha;
  assert.equal(realSession(f, start).applied, true);
  const state = readState(f);
  assert.equal(state.install_status, status, installLog(f));
  assert.equal(state.installed_sha, status === "succeeded" ? head(f) : previous);
  const before = snapshot(f.home);
  for (const later of [MINUTE, 7 * HOUR]) {
    const out = realSession(f, start + later);
    assert.equal(out.status, null);
    if (status === "succeeded") assert.equal(out.message, "");
    else assert.match(out.message, /완전한 설치를 확인하지 못함\(warn\)/);
  }
  assert.equal(installRuns(f), 1, "later sessions must not reinstall");
  assert.deepEqual(snapshot(f.home), before, "later sessions must not change HOME");
}

test("real install: a clean HOME succeeds once, links the Codex Core Skills, and a second install changes nothing", () => {
  const f = realInstallFixture("clean");
  assertInstallsOnce(f);
  for (const name of ["dev-main-flow", "adaptive-goal-closure", "engineering-communication-ko"]) {
    assert.ok(fs.lstatSync(path.join(f.skills, name)).isSymbolicLink(), `${name} must be linked`);
    assert.ok(fs.existsSync(path.join(f.skills, name, "SKILL.md")), `${name} must resolve`);
  }
  // 설치 자체를 한 번 더 돌려도 HOME 이 그대로여야 한다(멱등).
  const before = snapshot(f.home);
  const again = spawnSync("make", ["install-shared"], { cwd: f.clone, env: f.env(), encoding: "utf8", timeout: 120000 });
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(snapshot(f.home), before, "a second install must be idempotent");
}, "real-1");

test("real install: a branch checkout moves, really installs once, and stays on its branch", () => {
  const f = realInstallFixture("branch");
  fs.rmSync(stateFilePath(f));
  git(f.clone, ["checkout", "-q", "-B", "main", "HEAD"]);
  const start = Date.now();
  assert.equal(realSession(f, start).status, "succeeded", installLog(f));
  assert.equal(head(f), git(f.clone, ["rev-parse", "origin/main"]));
  assert.equal(git(f.clone, ["symbolic-ref", "--short", "HEAD"]), "main");
  assert.equal(readState(f).installed_sha, head(f));
  assert.ok(fs.existsSync(path.join(f.skills, "dev-main-flow", "SKILL.md")), "Core Skill must be linked");
  assert.match(fs.readFileSync(path.join(f.home, ".claude", "settings.json"), "utf8"), /hook claude SessionStart/);
  assert.equal(realSession(f, start + 7 * HOUR).status, null);
  assert.equal(installRuns(f), 1);
}, "real-2");

test("real install: a user Skill with a managed name is kept and does not cause a reinstall every session", () => {
  const f = realInstallFixture("name-conflict");
  const userSkill = path.join(f.skills, "dev-main-flow");
  const body = "---\nname: dev-main-flow\ndescription: user-owned\n---\nmine\n";
  fs.mkdirSync(userSkill, { recursive: true });
  fs.writeFileSync(path.join(userSkill, "SKILL.md"), body);
  assertInstallsOnce(f, "warn");
  assert.equal(fs.lstatSync(userSkill).isDirectory(), true, "user directory must not become a link");
  assert.deepEqual(fs.readdirSync(userSkill), ["SKILL.md"]);
  assert.equal(fs.readFileSync(path.join(userSkill, "SKILL.md"), "utf8"), body);
  assert.match(installLog(f), /warn: Codex dev-main-flow .*not overwritten/, "the conflict must stay visible in the install log");
}, "real-1");

test("real install: a symlinked ~/.agents is kept and does not cause a reinstall every session", () => {
  const f = realInstallFixture("agents-link");
  const real = path.join(f.root, "dotfiles-agents");
  fs.mkdirSync(path.join(real, "skills", "dev-main-flow"), { recursive: true });
  fs.writeFileSync(path.join(real, "skills", "dev-main-flow", "SKILL.md"), "mine\n");
  fs.symlinkSync(real, path.join(f.home, ".agents"));
  assertInstallsOnce(f, "warn");
  assert.equal(fs.readlinkSync(path.join(f.home, ".agents")), real);
  assert.equal(fs.readFileSync(path.join(real, "skills", "dev-main-flow", "SKILL.md"), "utf8"), "mine\n");
}, "real-1");

test("real install: a failing install-shared stays failed, and the next session retries and recovers", () => {
  const f = realInstallFixture("recover");
  const settings = path.join(f.home, ".claude", "settings.json");
  fs.writeFileSync(settings, "{ broken\n");
  const start = Date.now();
  const before = head(f);
  assert.equal(realSession(f, start).status, "failed");
  assert.equal(head(f), before, "a failed install must not leave the new version active");
  const failed = readState(f);
  assert.equal(failed.install_status, "failed", installLog(f));
  assert.equal(failed.installed_sha, null);
  assert.equal(fs.readFileSync(settings, "utf8"), "{ broken\n", "broken user settings must be preserved");

  fs.writeFileSync(settings, "{}\n");
  assert.match(realSession(f, start + MINUTE).message, RETRY_NOTE);
  const recovered = readState(f);
  assert.equal(recovered.install_status, "succeeded", installLog(f));
  assert.equal(recovered.installed_sha, head(f));
  assert.equal(installRuns(f), 2);
}, "real-4");

// 이 이름들은 겹치면 install-shared 자체가 실패한다(setup.sh 의 기존 계약). 실패는 알리되 세션마다 재설치하지 않아야 한다.
for (const dir of [".agents/skills/work-start", ".agents/skills/work-assignment", ".agents/skills/ci-watch", ".claude/skills/work-start"]) {
  test(`real install: a user Skill at ~/${dir} fails the install but is retried only once, kept, and recovers when moved`, () => {
    const f = realInstallFixture("required-link-conflict");
    const userSkill = path.join(f.home, dir);
    fs.mkdirSync(userSkill, { recursive: true });
    fs.writeFileSync(path.join(userSkill, "SKILL.md"), "mine\n");
    const start = Date.now();
    for (let session = 0; session < 4; session += 1) {
      const out = realSession(f, start + session * MINUTE);
      assert.equal(readState(f).install_status, "failed", installLog(f));
      if (session >= 2) assert.match(out.message, FAILED_NOTE);
    }
    assert.equal(installRuns(f), 2, "first install plus one retry");
    assert.deepEqual(fs.readdirSync(userSkill), ["SKILL.md"]);
    assert.equal(fs.readFileSync(path.join(userSkill, "SKILL.md"), "utf8"), "mine\n");

    fs.renameSync(userSkill, path.join(f.root, "moved-skill"));
    realSession(f, start + MINUTE + 6 * HOUR);
    assert.equal(readState(f).install_status, "succeeded", installLog(f));
    assert.equal(readState(f).installed_sha, head(f));
    assert.equal(installRuns(f), 3);
  }, dir.startsWith(".claude") || dir.endsWith("ci-watch") ? "real-3" : "real-2");
}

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

// ---- 안전장치 불변식 I1~I13 (RPL-481) ----
const OLD = NOW - DAY;
const writeSettings = (f, text) => fs.writeFileSync(path.join(f.home, ".claude", "settings.json"), text);
const readStamp = (f) => fs.existsSync(f.stamp) ? fs.readFileSync(f.stamp, "utf8") : null;
async function asyncTest(name, fn) {
  if (shard !== "main") return;
  await fn();
  results.push(`PASS ${name}`);
}
const stateNames = (f) => fs.readdirSync(stateDirOf(f)).filter((name) => /backup|stage|lock/.test(name));

test("I1 only a startup session may change a detached checkout", () => {
  const f = manage(detachedFixture("i1-source"));
  advanceRemote(f);
  fs.writeFileSync(f.stamp, `${OLD}\n`);
  const before = [head(f), readState(f), readStamp(f), snapshot(f.home)];
  for (const source of [undefined, "resume", "clear", "compact", "fork"]) {
    const calls = [];
    runDetached(f, { source, calls });
    assert.equal(calls.length, 0, `${source}: must not start an update`);
    assert.deepEqual([head(f), readState(f), readStamp(f), snapshot(f.home)], before, `${source}: nothing may change`);
  }
  assert.equal(fullSession(f).applied, true, "control: startup updates");
});

test("I3 another session, or an unreadable process list, defers without counting a failure or using the 6 hour window", () => {
  const f = manage(detachedFixture("i3-sessions"));
  const target = advanceRemote(f);
  const before = [head(f), readState(f)];
  const other = 990002;
  for (const [label, listProcesses, reason] of [
    ["claude", processes(row(other, "claude")), /다른 Claude·Codex 세션 1개 실행 중\(PID 990002\)/],
    ["codex", processes(row(other, "/usr/lib/codex exec")), /PID 990002/],
    ["old claude", processes(row(other, "node /x/@anthropic-ai/claude-code/cli.js")), /PID 990002/],
    ["npm codex", processes(row(other, "node /x/@openai/codex/bin/codex.js")), /PID 990002/],
    ["path with spaces", processes(row(other, "/Users/u/Library/Application Support/Claude/claude-code/2.1/claude -p")), /PID 990002/],
    ["ps failed", () => null, /확인하지 못함/],
    ["own session not found", () => row(process.pid, "node test"), /찾지 못함/],
  ]) {
    const calls = [];
    const out = runDetached(f, { calls, listProcesses });
    assert.match(out.message, /자동 갱신 미룸/, label);
    assert.match(out.message, reason, label);
    assert.equal(calls.length, 0, label);
    assert.deepEqual([head(f), readState(f), readStamp(f)], [...before, null], label);
  }
  // 시험하는 동안 새로 생긴 세션: 시작 전 상태로 돌아가고 시도 시각도 지운다.
  assert.equal(fullSession(f, {}, { listProcesses: processes(row(other, "claude")) }).status, "deferred");
  assert.deepEqual([head(f), readState(f), readStamp(f)], [...before, null]);
  assert.deepEqual(stateNames(f), []);
  // 좀비와 다른 사용자, 이름만 비슷한 프로세스는 세션이 아니다.
  const harmless = processes(row(other, "claude", { stat: "Z" }), row(990003, "claude", { uid: process.getuid() + 1 }), row(990004, "node /h/.claude/x.mjs hook claude SessionStart"));
  assert.equal(fullSession(f, { now: NOW + MINUTE, listProcesses: harmless }).applied, true);
  assert.equal(head(f), target);
});

test("I3 a branch checkout is also deferred while another session runs", () => {
  const f = makeFixture("i3-branch");
  const target = advanceRemote(f);
  const before = head(f);
  const out = runSessionStartAutoUpdate({ env: f.env(), now: NOW, canonicalOrigin: f.origin, listProcesses: processes(row(990002, "claude")) });
  assert.match(out.message, /자동 갱신 미룸/);
  assert.equal(head(f), before);
  assert.equal(readStamp(f), null);
  assert.equal(startSession(f).applied, true);
  assert.equal(head(f), target);
});

test("I3 names inside a shell command line are not sessions, but a session started by a shell is", () => {
  const f = manage(detachedFixture("i3-shell"));
  advanceRemote(f);
  // Cloud 컨테이너의 모양을 본뜬 합성 목록: 셸 → 관리 프로그램 → 세션 → 셸 → 훅. 셸 인자에 이름이 들어 있다.
  const wrapped = (...others) => () => [
    row(990010, "/bin/sh -c setup; exec /opt/x/bin/claude --flag"),
    row(990011, "/usr/local/bin/manager task-run", { ppid: 990010 }),
    row(SELF, "/opt/x/bin/claude --preload /x/spare.sock", { ppid: 990011 }),
    row(990012, "/bin/bash -c run /opt/x/bin/claude then @openai/codex", { ppid: SELF }),
    row(process.pid, "node test", { ppid: 990012 }),
    ...others,
  ].join("\n");
  for (const shell of ["-zsh -c /x/codex", "dash -c /x/claude"]) {
    const calls = [];
    runDetached(f, { calls, started: false, listProcesses: wrapped(row(990013, shell)) });
    assert.equal(calls.length, 1, shell);
    fs.rmSync(f.stamp, { force: true });
    manage(f);
    fs.writeFileSync(stateFilePath(f), JSON.stringify({ ...readState(f), install_status: "unknown", target_sha: undefined, failed_attempts: 0 }));
  }
  const nested = wrapped(row(990013, "bash -c /x/claude"), row(990014, "/x/claude -p", { ppid: 990013 }));
  assert.match(runDetached(f, { listProcesses: nested }).message, /세션 1개 실행 중\(PID 990014\)/);
});

test("I3 the npm launcher directly above my Codex is my own session; any other Codex still counts", () => {
  const f = manage(detachedFixture("i3-codex-launcher"));
  advanceRemote(f);
  // npm 은 bin/codex 심링크를 만들고, ps 에는 그 경로가 그대로 나온다.
  const script = path.join(f.root, "lib", "node_modules", "@openai", "codex", "bin", "codex.js");
  const link = path.join(f.root, "codex");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, "");
  fs.symlinkSync(script, link);
  const list = (launcher, own, ...others) => () => [
    row(990020, launcher), row(SELF, own, { ppid: 990020 }), row(process.pid, "node test", { ppid: SELF }), ...others,
  ].join("\n");
  const native = "/x/vendor/codex/codex";
  for (const [label, listProcesses, reason] of [
    ["another launcher", list(`node ${link}`, native, row(990021, `node ${link}`)), /PID 990021/],
    ["another native codex under my launcher", list(`node ${link}`, native, row(990022, native, { ppid: 990020 })), /PID 990022/],
    ["parent is a codex but not the launcher", list("/x/codex exec", native), /PID 990020/],
    ["parent of claude", list(`node ${link}`, "/x/claude"), /PID 990020/],
  ]) assert.match(runDetached(f, { listProcesses }).message, reason, label);
  for (const launcher of [`node ${link}`, "/usr/bin/node /gone/@openai/codex/bin/codex.js"]) {
    const g = manage(detachedFixture("i3-codex-own"));
    advanceRemote(g);
    assert.equal(fullSession(g, { listProcesses: list(launcher, native) }).applied, true, launcher);
  }
});

// 사용자가 .gitignore 로 가려 둔 파일. git status 에는 나오지 않는다.
function ignoredFixture(label) {
  const f = makeFixture(label);
  fs.writeFileSync(path.join(f.seed, ".gitignore"), "docs/\n");
  git(f.seed, ["add", "."]);
  git(f.seed, ["commit", "-qm", "ignore docs"]);
  git(f.seed, ["push", "-q", "origin", "main"]);
  return f;
}
const pushDocs = (f, remove = false) => {
  if (remove) git(f.seed, ["rm", "-q", "docs/note.md"]);
  else {
    fs.mkdirSync(path.join(f.seed, "docs"), { recursive: true });
    fs.writeFileSync(path.join(f.seed, "docs", "note.md"), "tracked\n");
    git(f.seed, ["add", "-f", "docs/note.md"]);
  }
  git(f.seed, ["commit", "-qm", "docs"]);
  git(f.seed, ["push", "-q", "origin", "main"]);
};
const followMain = (f) => {
  git(f.clone, ["fetch", "-q", "origin"]);
  git(f.clone, ["checkout", "-q", "--detach", "origin/main"]);
  return manage(f);
};
const writeNote = (f) => {
  fs.mkdirSync(path.join(f.clone, "docs"), { recursive: true });
  fs.writeFileSync(path.join(f.clone, "docs", "note.md"), "mine\n");
};
const readNote = (f) => fs.readFileSync(path.join(f.clone, "docs", "note.md"), "utf8");

test("I6 an ignored user file that the new version tracks is never overwritten: the move is refused", () => {
  const f = followMain(ignoredFixture("i6-ignored-move"));
  writeNote(f);
  writeSettings(f, '{"theme":"dark"}\n');
  pushDocs(f);
  const before = [head(f), snapshot(f.home)];
  const out = fullSession(f, {}, { install: () => 1 });
  assert.equal(readNote(f), "mine\n", "the user's file must survive");
  assert.equal(out.status, "failed");
  assert.deepEqual([head(f), snapshot(f.home)], before);
  assert.match(runDetached(f, { source: "resume" }).message, /체크아웃 전환이 거부됨.*무시된/);
});

test("I6 an ignored user file created where the previous version tracks a file is kept: the restore halts", () => {
  const f = ignoredFixture("i6-ignored-restore");
  pushDocs(f);
  followMain(f);
  pushDocs(f, true);
  const target = git(f.seed, ["rev-parse", "HEAD"]);
  const out = fullSession(f, {}, { install: () => { writeNote(f); return 1; } });
  assert.equal(readNote(f), "mine\n", "the user's file must survive");
  assert.equal(out.status, "halted");
  assert.equal(head(f), target);
});

test("I8 I10 killed right after the restore moved HEAD back: counted as a failure if settings are back, otherwise halted", () => {
  for (const settingsBack of [true, false]) {
    const f = manage(detachedFixture(`i10-restore-killed-${settingsBack}`));
    const target = advanceRemote(f);
    const previous = head(f);
    writeSettings(f, '{"theme":"dark"}\n');
    runDetached(f);
    // 잠금을 확인하는 마지막 단계 직전에 죽은 것과 같은 상태: 복원은 끝났지만 결과를 쓰지 못했다.
    finishApply(f, { install: () => {
      fs.copyFileSync(stateFilePath(f), `${stateFilePath(f)}.kept`);
      fs.cpSync(path.join(stateDirOf(f), "auto-update-backup"), path.join(f.root, "backup-kept"), { recursive: true });
      return 1;
    } });
    fs.renameSync(`${stateFilePath(f)}.kept`, stateFilePath(f));
    fs.cpSync(path.join(f.root, "backup-kept"), path.join(stateDirOf(f), "auto-update-backup"), { recursive: true });
    assert.deepEqual([head(f), readState(f).install_status, readState(f).checkout_sha, readState(f).previous_sha], [previous, "running", target, previous]);
    if (!settingsBack) writeSettings(f, '{"theme":"dark","hooks":{}}\n');
    const now = NOW + 31 * MINUTE;
    assert.notEqual(runDetached(f, { now, source: "resume" }).message, "", "the state must be shown");
    const out = fullSession(f, { now }, {});
    if (settingsBack) {
      assert.equal(out.status, "succeeded");
      assert.equal(head(f), target);
    } else {
      assert.match(out.message, /자동 갱신 멈춤/);
      assert.equal(readState(f).install_status, "halted");
      assert.equal(head(f), previous);
    }
  }
});

test("I4 a killed session leaves nothing that blocks the next update", () => {
  const f = manage(detachedFixture("i4-killed"));
  advanceRemote(f);
  const child = spawn("sleep", ["60"], { argv0: "claude", stdio: "ignore" });
  // 실제 ps 출력에서 이 자식만 골라, 시험을 돌리는 컴퓨터의 다른 세션에 영향받지 않게 한다.
  const listProcesses = () => {
    const ps = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,uid=,stat=,args="], { encoding: "utf8" }).stdout;
    return processes(...ps.split("\n").filter((line) => line.trim().startsWith(`${child.pid} `)))();
  };
  try {
    assert.match(runDetached(f, { listProcesses }).message, new RegExp(`미룸.*PID ${child.pid}`));
  } finally {
    child.kill("SIGKILL");
  }
  for (let i = 0; i < 100 && /\s[^Z\s]\S*\s+claude/.test(listProcesses().split("\n")[2] ?? ""); i += 1) spawnSync("sleep", ["0.05"]);
  assert.equal(fullSession(f, { listProcesses }).applied, true);
});

test("I8 a killed attempt counts as one failure: two on the same version, then it stops", () => {
  // 백그라운드 프로세스가 스스로 SIGKILL 로 죽는다. 결과를 남길 기회가 없는 강제 종료와 같다.
  const killed = (f, at) => {
    const options = { env: f.env(), repo: f.pending.repo, token: f.pending.token, self: SELF };
    const code = `import { applyUpdate } from ${JSON.stringify(modulePath)};
      const die = () => { process.kill(process.pid, "SIGKILL"); for (;;); };
      applyUpdate({ ...${JSON.stringify(options)}, listProcesses: () => ${JSON.stringify(row(SELF, "claude"))},
        stage: () => ${at === "stage" ? "die()" : '""'}, install: die });`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
    assert.equal(result.signal, "SIGKILL", result.stderr);
    f.pending = null;
  };
  for (const at of ["stage", "install"]) {
    const f = manage(detachedFixture(`i8-${at}`));
    const target = advanceRemote(f);
    const previous = head(f);
    const calls = [];
    let now = NOW;
    for (const attempt of [1, 2]) {
      runDetached(f, { now, calls });
      assert.equal(calls.length, attempt, at);
      assert.equal(readState(f).failed_attempts, attempt, at);
      killed(f, at);
      setLockMtime(f, now);
      assert.equal(readState(f).install_status, "running");
      now += 31 * MINUTE;
    }
    // 시험 중이면 이전 버전 그대로, 전환 뒤면 시험을 통과한 새 버전이다.
    assert.equal(head(f), at === "stage" ? previous : target);
    for (let session = 0; session < 3; session += 1) {
      assert.match(runDetached(f, { now: now + session * MINUTE, calls }).message, at === "stage" ? FAILED_NOTE : /자동 갱신 멈춤/);
    }
    assert.equal(calls.length, 2, `${at}: must stop after two attempts`);
    assert.equal(readState(f).install_status, at === "stage" ? "failed" : "halted");
  }
});

test("I8 an install interrupted once after the move is resumed without another trial and can succeed", () => {
  const f = manage(detachedFixture("i8-resume"));
  const target = advanceRemote(f);
  runDetached(f);
  // 전환 직후, checkout_sha 를 고치기 전에 끊긴 상태.
  git(f.clone, ["checkout", "-q", "--detach", target]);
  setLockMtime(f, NOW);
  const out = fullSession(f, { now: NOW + 31 * MINUTE }, { stage: () => assert.fail("already tested version must not be staged again") });
  assert.equal(out.status, "succeeded");
  assert.equal(readState(f).installed_sha, target);
});

test("I10 a checkout interrupted half way is halted, not repaired", () => {
  for (const kind of ["dirty", "index.lock"]) {
    const f = manage(detachedFixture(`i10-${kind}`));
    advanceRemote(f);
    runDetached(f);
    fs.writeFileSync(kind === "dirty" ? path.join(f.clone, "VERSION") : path.join(f.clone, ".git", "index.lock"), "half\n");
    setLockMtime(f, NOW);
    const calls = [];
    assert.match(runDetached(f, { now: NOW + 31 * MINUTE, calls }).message, /자동 갱신 멈춤/, kind);
    assert.equal(readState(f).install_status, "halted");
    assert.equal(calls.length, 0);
  }
});

test("I10 a failed restore halts: no automatic retry, clear instructions, and only a manual reinstall clears it", () => {
  const f = manage(detachedFixture("i10-halted"));
  const target = advanceRemote(f);
  writeSettings(f, '{"token":"fixture-secret"}\n');
  const edit = path.join(f.clone, "VERSION");
  // 설치가 실패하고, 복원 직전에 작업 트리에 변경이 생긴다.
  const out = fullSession(f, {}, { install: () => { fs.writeFileSync(edit, "human edit\n"); return 1; } });
  assert.equal(out.status, "halted");
  assert.equal(fs.readFileSync(edit, "utf8"), "human edit\n", "the change must be kept");
  const backup = path.join(stateDirOf(f), "auto-update-backup");
  assert.equal(fs.statSync(backup).mode & 0o777, 0o700);
  for (const name of fs.readdirSync(backup)) assert.equal(fs.statSync(path.join(backup, name)).mode & 0o777, 0o600, name);
  assert.equal(fs.readFileSync(path.join(backup, "claude.json"), "utf8"), '{"token":"fixture-secret"}\n');
  assert.equal(installLog(f).includes("fixture-secret"), false, "settings must not reach the log");
  const calls = [];
  advanceRemote(f);
  for (const later of [MINUTE, 7 * HOUR, 14 * HOUR]) {
    const { message } = runDetached(f, { now: NOW + later, calls });
    for (const text of ["자동 갱신 멈춤", "git status 확인", "make install-shared", backup, "auto-update-install.log"]) assert.ok(message.includes(text), text);
  }
  assert.equal(calls.length, 0);
  assert.equal(recordManagedHead({ env: f.env(), canonicalOrigin: f.origin }), false, "a dirty checkout stays halted");
  assert.equal(readState(f).install_status, "halted");
  assert.equal(git(f.clone, ["rev-parse", "HEAD"]), target);
  fs.writeFileSync(edit, git(f.clone, ["show", "HEAD:VERSION"]) + "\n");
  assert.equal(recordManagedHead({ env: f.env(), canonicalOrigin: f.origin }), true);
  assert.equal(readState(f).install_status, "unknown");
});

test("I11 the side that lost the lock neither moves the checkout nor writes the result", () => {
  const f = manage(detachedFixture("i11-lost-lock"));
  advanceRemote(f);
  const before = head(f);
  const status = fullSession(f, {}, { stage: () => { fs.writeFileSync(lockFilePath(f), "someone-else\n"); return ""; }, install: () => assert.fail("must not install") }).status;
  assert.equal(status, "");
  assert.equal(head(f), before);
  assert.equal(readState(f).install_status, "running");
  assert.equal(fs.readFileSync(lockFilePath(f), "utf8"), "someone-else\n", "the other owner's lock must be kept");
});

test("I11 a checkout moved by a human during the trial is left alone", () => {
  const f = manage(detachedFixture("i11-human"));
  const pinned = advanceRemote(f);
  advanceRemote(f);
  const out = fullSession(f, {}, { stage: () => { git(f.clone, ["checkout", "-q", "--detach", pinned]); return ""; } });
  assert.equal(out.status, "deferred");
  assert.equal(head(f), pinned);
});

for (const stale of [false, true]) {
  await asyncTest(`I11 eight sessions at once${stale ? " with a stale lock" : ""}: exactly one update starts`, async () => {
    const f = manage(detachedFixture(`i11-eight-${stale}`));
    advanceRemote(f);
    if (stale) {
      fs.writeFileSync(lockFilePath(f), "old\n");
      setLockMtime(f, Date.now() - 31 * MINUTE);
    }
    const code = `import { runSessionStartAutoUpdate } from ${JSON.stringify(modulePath)};
      runSessionStartAutoUpdate({ env: ${JSON.stringify(f.env())}, canonicalOrigin: ${JSON.stringify(f.origin)}, targetBranch: "main", source: "startup",
        listProcesses: () => process.pid + " 1 " + process.getuid() + " S claude", startApply: () => { console.log("started"); return true; } });`;
    const outputs = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.on("close", () => resolve(text));
    })));
    assert.equal(outputs.filter((text) => text.includes("started")).length, 1);
    assert.equal(readState(f).failed_attempts, 1);
  });
}

test("I12 a different channel is never followed", () => {
  const recorded = manage(detachedFixture("i12-recorded"));
  advanceRemote(recorded);
  fs.writeFileSync(stateFilePath(recorded), JSON.stringify({ ...readState(recorded), target_branch: "dev" }));
  const calls = [];
  const before = head(recorded);
  assert.match(runDetached(recorded, { calls }).message, /설치 채널\(dev\)과 갱신 대상\(main\)이 다르다/);
  assert.equal(head(recorded), before);
  assert.equal(calls.length, 0);

  // dev 버전 설치본: 대상(main)의 조상이 아니므로 옮기지 않는다. 확정되지 않은 지금 버전의 설치만 다시 한다.
  const f = makeFixture("i12-dev");
  git(f.seed, ["checkout", "-q", "-b", "dev"]);
  fs.writeFileSync(path.join(f.seed, "dev.txt"), "dev\n");
  git(f.seed, ["add", "."]);
  git(f.seed, ["commit", "-qm", "dev"]);
  git(f.seed, ["push", "-q", "origin", "dev"]);
  git(f.seed, ["checkout", "-q", "main"]);
  git(f.clone, ["fetch", "-q", "origin", "dev"]);
  git(f.clone, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
  manage(f);
  advanceRemote(f);
  const dev = head(f);
  assert.equal(fullSession(f).status, "succeeded");
  assert.equal(head(f), dev);
  assert.equal(readState(f).target_branch, null, "a version that does not follow the branch must not claim its channel");
});

// 실제 저장소 사본에 커밋을 하나 더한 새 버전. 시험(stage)은 실제 설치로 돈다.
function versionFixture(label, change) {
  const f = realInstallFixture(label);
  const seed = path.join(f.root, "seed");
  const remote = path.join(f.root, "remote.git");
  git(f.root, ["clone", "-q", f.origin, seed]);
  change(seed);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "--allow-empty", "-m", label]);
  git(f.root, ["clone", "-q", "--bare", seed, remote]);
  f.origin = `file://${remote}`;
  git(f.clone, ["config", "remote.origin.url", f.origin]);
  return f;
}
const append = (seed, file, text) => fs.appendFileSync(path.join(seed, file), text);
const editJson = (seed, file, edit) => {
  const value = JSON.parse(fs.readFileSync(path.join(seed, file), "utf8"));
  edit(value);
  fs.writeFileSync(path.join(seed, file), `${JSON.stringify(value, null, 2)}\n`);
};

for (const [label, reason, group, change] of [
  ["I2 failing install", "설치 실패", "real-4", (seed) => fs.writeFileSync(path.join(seed, "setup.sh"), "#!/bin/bash\nexit 1\n")],
  ["I2 hook syntax error", null, "real-4", (seed) => append(seed, "scripts/oh-my-ai.mjs", "\n}}} broken\n")],
  ["I2 missing Core Skill source", "필수 Skill 또는 doctor --strict 실패", "real-2", (seed) => {
    fs.rmSync(path.join(seed, "skills", "f1"), { recursive: true });
    assert.equal(spawnSync("make", ["instructions"], { cwd: seed }).status, 0); // 생성물까지 맞춰 둔 버전이다.
  }],
  ["I2 managed hook not registered", null, "real-3", (seed) => editJson(seed, "claude/settings.json", (value) => { delete value.hooks.PreToolUse; })],
  ["I13 unreadable knowledge repository settings", "문서 저장소 설정을 읽지 못함", "real-4", (seed) => fs.writeFileSync(path.join(seed, "config", "knowledge-repos.json"), "{ broken\n")],
]) {
  test(`${label}: the version is never activated`, () => {
    const f = versionFixture("bad-version", change);
    const before = [head(f), snapshot(f.home)];
    const out = fullSession(f, { now: Date.now() }, { stage: undefined, install: () => assert.fail("must not install") });
    assert.equal(out.status, "failed", installLog(f));
    assert.match(installLog(f), reason ? new RegExp(`stage failed: ${reason}`) : /stage failed: /);
    assert.deepEqual([head(f), snapshot(f.home)], before);
    assert.equal(readState(f).failed_attempts, 1);
    assert.deepEqual(stateNames(f), [], "no trial copy, backup or lock may be left");
  }, group);
}

test("I2 the trial has a time limit and never passes the caller's directories to the installer", () => {
  const f = manage(detachedFixture("i2-limits"));
  const target = head(f);
  const bin = path.join(f.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "make"), "#!/bin/bash\nenv | cut -d= -f1 | sort | tr '\\n' ' '\nexec sleep 30\n", { mode: 0o755 });
  const logPath = path.join(stateDirOf(f), "auto-update-install.log");
  const env = { ...f.env(), PATH: `${bin}${path.delimiter}${process.env.PATH}`, CLAUDE_DIR: "/x", CODEX_DIR: "/x", AGENT_DIR: "/x", LOCAL_BIN: "/x", CLAUDE_CODE_REMOTE: "true" };
  const start = Date.now();
  assert.equal(stageCheck({ repo: f.clone, target, env, stateDir: stateDirOf(f), logPath, timeoutMs: 1500 }), "설치 실패");
  assert.ok(Date.now() - start < 10000, "must stop at the limit");
  assert.doesNotMatch(installLog(f), /CLAUDE_|CODEX_DIR|AGENT_DIR|LOCAL_BIN|XDG_|OH_MY_AI/);
  assert.match(installLog(f), /HOME .*PATH .*TMPDIR/);
});

// RPL-481: 얕은 복제에서는 원격 추적 ref(origin/<branch>)에만 있는 새 커밋을 시험용 사본이 꺼내지 못했다.
// 일반 복제와 같은 단계까지 가야 한다(통과 기준: 설치 전 단계인 "필수 Skill 또는 doctor --strict 실패"까지 진행).
for (const shallow of [false, true]) {
  test(`RPL-481 ${shallow ? "shallow" : "full"} clone: the trial copy checks out a target that only the remote-tracking ref has`, () => {
    const f = makeFixture(shallow ? "stage-shallow" : "stage-full");
    fs.rmSync(f.clone, { recursive: true, force: true });
    git(f.root, shallow ? ["clone", "-q", "--depth", "1", f.origin, f.clone] : ["clone", "-q", f.origin, f.clone]);
    const target = advanceRemote(f);
    git(f.clone, ["fetch", "-q", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    const before = head(f);
    assert.notEqual(before, target, "the target must be new to the local branch");
    const bin = path.join(f.root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "make"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    fs.mkdirSync(stateDirOf(f), { recursive: true });
    const env = { ...f.env(), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const reason = stageCheck({ repo: f.clone, target, env, stateDir: stateDirOf(f), logPath: path.join(stateDirOf(f), "auto-update-install.log"), timeoutMs: 20000 });
    assert.equal(reason, "필수 Skill 또는 doctor --strict 실패", `${shallow ? "shallow" : "full"}: ${installLog(f)}`);
    assert.equal(head(f), before, "the source checkout must not move");
    assert.deepEqual(stateNames(f), [], "no trial copy may be left");
  });
}

const homeFiles = (f) => snapshot(f.home).map((line) => line.replace(/ [\d.]+ /, " ")).filter((line) => !line.endsWith(" dir"));

test("I5 I6 a failed install after the move restores HEAD, both settings files and links; user items are untouched", () => {
  const f = realInstallFixture("restore");
  writeSettings(f, '{"theme":"dark",  "token":"fixture-secret"}\n');
  fs.chmodSync(path.join(f.home, ".claude", "settings.json"), 0o640);
  fs.mkdirSync(path.join(f.home, ".claude", "skills", "mine"), { recursive: true });
  fs.writeFileSync(path.join(f.home, ".claude", "skills", "mine", "SKILL.md"), "mine\n");
  fs.symlinkSync(path.join(f.clone, "README.md"), path.join(f.home, ".claude", "skills", "user-link"));
  const before = [head(f), homeFiles(f)];
  let installed = 0;
  // 시험은 통과했지만 실제 HOME 에서만 실패한 경우: 실제 설치를 끝까지 한 뒤 실패로 끝낸다.
  const install = ({ repo, env }) => {
    assert.equal(spawnSync("make", ["install-shared"], { cwd: repo, env, encoding: "utf8" }).status, 0);
    installed = homeFiles(f).length;
    return 1;
  };
  assert.equal(fullSession(f, { now: Date.now() }, { install }).status, "failed", installLog(f));
  assert.ok(installed > before[1].length + 10, "control: the install really changed HOME");
  assert.deepEqual([head(f), homeFiles(f)], before);
  assert.equal(fs.statSync(path.join(f.home, ".claude", "settings.json")).mode & 0o777, 0o640);
  assert.equal(readState(f).checkout_sha, before[0]);
  assert.deepEqual(stateNames(f), []);
  assert.equal(installLog(f).includes("fixture-secret"), false);

  // 설치 뒤 사람이 고친 설정은 덮지 않고 멈춘다.
  const settings = path.join(f.home, ".claude", "settings.json");
  const edited = (ctx) => {
    install(ctx);
    fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), theme: "light" }));
    return 1;
  };
  assert.equal(fullSession(f, { now: Date.now() + MINUTE }, { install: edited }).status, "halted");
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).theme, "light");
}, "real-2");

test("I6 a symlinked settings.json keeps its target and content when the install fails", () => {
  const f = realInstallFixture("settings-link");
  const real = path.join(f.root, "dotfiles-settings.json");
  const settings = path.join(f.home, ".claude", "settings.json");
  fs.writeFileSync(real, '{"theme":"dark"}\n');
  fs.symlinkSync(real, settings);
  const before = [head(f), homeFiles(f)];
  assert.equal(realSession(f, Date.now()).status, "failed", installLog(f));
  assert.deepEqual([head(f), homeFiles(f)], before);
  assert.equal(fs.readlinkSync(settings), real);
  assert.equal(fs.readFileSync(real, "utf8"), '{"theme":"dark"}\n');
}, "real-3");

test("I7 exit 0 with a required Skill not linked is warn, not succeeded, and is not reinstalled", () => {
  const f = realInstallFixture("i7-f1");
  const userSkill = path.join(f.home, ".claude", "skills", "f1");
  fs.mkdirSync(userSkill, { recursive: true });
  fs.writeFileSync(path.join(userSkill, "SKILL.md"), "mine\n");
  assertInstallsOnce(f, "warn");
  assert.equal(fs.readFileSync(path.join(userSkill, "SKILL.md"), "utf8"), "mine\n");
}, "real-3");

test("the real background process runs the whole flow: trial, move, install, check", () => {
  const f = realInstallFixture("end-to-end");
  const target = git(f.clone, ["rev-parse", "origin/main"]);
  const before = head(f);
  // 백그라운드는 실제 ps 를 읽는다. 시험을 돌리는 컴퓨터의 다른 세션에 영향받지 않게 ps 만 대체한다.
  const bin = path.join(f.root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\necho '${row(SELF, "claude")}'\n`, { mode: 0o755 });
  const env = { ...f.env(), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const out = runDetached(f, { now: Date.now(), env, background: true });
  assert.match(out.message, /갱신 준비/);
  assert.equal(readState(f).previous_sha, before);
  for (let i = 0; i < 600 && fs.existsSync(lockFilePath(f)); i += 1) spawnSync("sleep", ["0.1"]);
  assert.equal(readState(f).install_status, "succeeded", installLog(f));
  assert.equal(readState(f).installed_sha, target);
  assert.equal(head(f), target);
  assert.deepEqual(stateNames(f), []);
}, "real-4");

cleanup();
if (!isMainThread) {
  parentPort.postMessage(results);
} else {
  for (const worker of workers) results.push(...await worker);
  for (const line of results) console.log(line);
}
if (isMainThread) console.log(`PASS session-start auto-update fixtures (${results.length} cases)`);
