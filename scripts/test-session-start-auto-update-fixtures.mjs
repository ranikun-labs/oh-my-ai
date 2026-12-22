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
  assert.equal(startSession(work).message, "", "work branch with a known default branch");
  dropOriginHead(work);
  assert.equal(startSession(work).message, "", "work branch with an unknown default branch");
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

// RPL-481: install-shared 가 Core Skill 을 Codex 에도 연결하므로 dev-main-flow 가 이미 있어도 단계를 더하지 않는다.
// 더하면 이름 충돌만으로 설치 전체가 failed 로 남아 세션마다 재설치한다.
test("detached + clean: an existing dev-main-flow entry adds no extra install step", () => {
  const f = manage(detachedFixture("detached-devflow"));
  advanceRemote(f);
  fs.mkdirSync(path.join(f.home, ".agents", "skills", "dev-main-flow"), { recursive: true });
  const calls = [];
  const out = runDetached(f, { calls });
  assert.equal(out.applied, true);
  assert.deepEqual(calls, [["install-shared"]]);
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

// RPL-481: 같은 SHA 의 확정된 실패는 다음 세션에서 한 번만 바로 재시도하고, 그 뒤에는 6시간 제한을 따른다.
const FAILED_NOTE = /설치 실패, 최신 안전장치 미적용/;
function failingSession(f, calls, now) {
  const out = runDetached(f, { now, calls });
  if (readState(f).install_status === "running") finishInstall({ env: f.env(), sha: head(f), exitCode: 2, now });
  return out;
}

test("repeated install failure on the same SHA: one immediate retry, then only every 6 hours, and the failure stays visible", () => {
  const f = manage(detachedFixture("failed-throttle"));
  advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  assert.match(failingSession(f, calls, NOW + MINUTE).message, /설치 재시도/);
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

test("an interrupted install after repeated failures still recovers as before (the limit covers confirmed failures only)", () => {
  const f = manage(detachedFixture("failed-then-interrupted"));
  advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  failingSession(f, calls, NOW + MINUTE);
  const later = NOW + MINUTE + 6 * HOUR;
  runDetached(f, { now: later, calls });
  assert.equal(readState(f).install_status, "running");
  setLockMtime(f, later);
  assert.match(runDetached(f, { now: later + 31 * MINUTE, calls }).message, /설치 재시도/);
  assert.equal(calls.length, 4);
});

test("repeated install failure does not block a new version: the new SHA is installed at once and gets its own retry", () => {
  const f = manage(detachedFixture("failed-new-sha"));
  advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  failingSession(f, calls, NOW + MINUTE);
  const next = advanceRemote(f);
  const later = NOW + MINUTE + 6 * HOUR;
  assert.equal(failingSession(f, calls, later).applied, true);
  assert.equal(head(f), next);
  assert.equal(calls.length, 3);
  assert.match(failingSession(f, calls, later + MINUTE).message, /설치 재시도/, "the failure count starts over for a new SHA");
  assert.equal(calls.length, 4);
  assert.match(failingSession(f, calls, later + 2 * MINUTE).message, FAILED_NOTE);
  assert.equal(calls.length, 4);
});

test("a success clears the failure count, so a later failure is retried at once again", () => {
  const f = manage(detachedFixture("failed-reset"));
  const sha = advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  runDetached(f, { now: NOW + MINUTE, calls });
  assert.equal(finishInstall({ env: f.env(), sha, exitCode: 0, now: NOW + MINUTE }), true);
  assert.equal(readState(f).failed_attempts, 0);
});

test("a failed state file written before the failure count existed: one immediate retry, then the 6 hour limit", () => {
  const f = manage(detachedFixture("failed-old-state"));
  advanceRemote(f);
  const calls = [];
  failingSession(f, calls, NOW);
  const { failed_attempts: _dropped, ...old } = readState(f);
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
  git(f.clone, ["checkout", "-q", "--detach", "HEAD~1"]);
  assert.deepEqual(runDetached(f, { now: NOW + 2 * MINUTE, calls }), { applied: false, message: "" });
  assert.equal(calls.length, 2);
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

test("unverified install (unknown) does not loop: the tree or HEAD that caused it also stops the next session", () => {
  for (const mode of ["dirty", "head"]) {
    const f = manage(detachedFixture(`unknown-loop-${mode}`));
    advanceRemote(f);
    const calls = [];
    runDetached(f, { calls });
    runInstallScript(f, mode);
    assert.equal(readState(f).install_status, "unknown");
    for (const later of [MINUTE, 2 * MINUTE]) runDetached(f, { now: NOW + later, calls });
    assert.equal(calls.length, 1, `${mode}: must not reinstall`);
  }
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

// ---- 실제 make install-shared·setup.sh 로 도는 자동 갱신 (RPL-481) ----
// 원본 저장소의 복사본을 원격으로 삼아 독립 clone 과 임시 HOME 에서만 설치한다.
let realRemote = null;
function realInstallFixture(label) {
  if (!realRemote) {
    const base = fs.mkdtempSync(path.join(tempRoot, "real-install-"));
    const seed = path.join(base, "seed");
    realRemote = path.join(base, "remote.git");
    const skip = (src) => !path.relative(repoRoot, src).split(path.sep).some((part) => part === ".git" || part === "node_modules");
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

// 제품과 같은 설치 스크립트를 자동 갱신이 정한 단계 그대로 돌린다. 분리 실행만 동기 실행으로 바꿔 끝난 상태를 바로 확인한다.
function realInstall({ repo, env, steps, logPath, sha }) {
  const lib = path.join(repoRoot, "scripts", "lib", "session-start-auto-update.mjs");
  const result = spawnSync("bash", ["-c", installScript(), "oh-my-ai-auto-install", repo, logPath, sha, process.execPath, lib, ...steps], { env, encoding: "utf8", timeout: 120000 });
  assert.equal(result.status, 0, `install script did not finish: ${result.error ?? result.stderr}`);
  return { started: true, note: "finished" };
}

const realSession = (f, now) => runDetached(f, { now, runInstall: realInstall });
const installLog = (f) => fs.readFileSync(path.join(stateDirOf(f), "auto-update-install.log"), "utf8");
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

// 첫 자동 갱신이 성공으로 확정되고, 이어지는 두 세션(6시간 제한 안·밖)이 설치를 다시 하지 않고 HOME 도 바꾸지 않는지 본다.
function assertInstallsOnce(f) {
  const start = Date.now();
  assert.equal(realSession(f, start).applied, true);
  const state = readState(f);
  assert.equal(state.install_status, "succeeded", installLog(f));
  assert.equal(state.installed_sha, head(f));
  const before = snapshot(f.home);
  for (const later of [MINUTE, 7 * HOUR]) {
    assert.deepEqual(realSession(f, start + later), { applied: false, message: "" });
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
});

test("real install: a user Skill with a managed name is kept and does not cause a reinstall every session", () => {
  const f = realInstallFixture("name-conflict");
  const userSkill = path.join(f.skills, "dev-main-flow");
  const body = "---\nname: dev-main-flow\ndescription: user-owned\n---\nmine\n";
  fs.mkdirSync(userSkill, { recursive: true });
  fs.writeFileSync(path.join(userSkill, "SKILL.md"), body);
  assertInstallsOnce(f);
  assert.equal(fs.lstatSync(userSkill).isDirectory(), true, "user directory must not become a link");
  assert.deepEqual(fs.readdirSync(userSkill), ["SKILL.md"]);
  assert.equal(fs.readFileSync(path.join(userSkill, "SKILL.md"), "utf8"), body);
  assert.match(installLog(f), /warn: Codex dev-main-flow .*not overwritten/, "the conflict must stay visible in the install log");
});

test("real install: a symlinked ~/.agents is kept and does not cause a reinstall every session", () => {
  const f = realInstallFixture("agents-link");
  const real = path.join(f.root, "dotfiles-agents");
  fs.mkdirSync(path.join(real, "skills", "dev-main-flow"), { recursive: true });
  fs.writeFileSync(path.join(real, "skills", "dev-main-flow", "SKILL.md"), "mine\n");
  fs.symlinkSync(real, path.join(f.home, ".agents"));
  assertInstallsOnce(f);
  assert.equal(fs.readlinkSync(path.join(f.home, ".agents")), real);
  assert.equal(fs.readFileSync(path.join(real, "skills", "dev-main-flow", "SKILL.md"), "utf8"), "mine\n");
});

test("real install: a failing install-shared stays failed, and the next session retries and recovers", () => {
  const f = realInstallFixture("recover");
  const settings = path.join(f.home, ".claude", "settings.json");
  fs.writeFileSync(settings, "{ broken\n");
  const start = Date.now();
  assert.equal(realSession(f, start).applied, true);
  const failed = readState(f);
  assert.equal(failed.install_status, "failed", installLog(f));
  assert.equal(failed.installed_sha, null);
  assert.equal(fs.readFileSync(settings, "utf8"), "{ broken\n", "broken user settings must be preserved");

  fs.writeFileSync(settings, "{}\n");
  assert.match(realSession(f, start + MINUTE).message, /설치 재시도/);
  const recovered = readState(f);
  assert.equal(recovered.install_status, "succeeded", installLog(f));
  assert.equal(recovered.installed_sha, head(f));
  assert.equal(installRuns(f), 2);
});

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
  });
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

cleanup();
for (const line of results) console.log(line);
console.log(`PASS session-start auto-update fixtures (${results.length} cases)`);
