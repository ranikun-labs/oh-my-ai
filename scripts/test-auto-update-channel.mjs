#!/usr/bin/env node
// 자동 갱신이 설치 채널(update.channel)을 따르는지 보는 시험(RPL-481). 임시 HOME 과 로컬 bare 원격만 쓴다.
// 설치·시험(stage)은 대체한다. 실제 설치·잠금·복원은 test-session-start-auto-update-fixtures.mjs 가 본다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { applyUpdate, recordManagedHead, runSessionStartAutoUpdate } from "./lib/session-start-auto-update.mjs";
import { CHANNEL_MARKER } from "./lib/update-channel.mjs";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-update-channel."));
const NOW = Date.parse("2026-12-01T00:00:00Z");
const HOUR = 60 * 60 * 1000;
const SELF = 990001;
const processes = () => `${process.pid} ${SELF} ${process.getuid()} S node test\n${SELF} 1 ${process.getuid()} S claude`;

function git(cwd, ...args) {
  const id = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid"];
  const r = spawnSync("git", [...id, ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

// 원격: master(기존 기준) → dev(채널 기능 있음). main 은 채널 기능이 없는 옛 버전에서 시작한다.
function fixture(label, { installed = "dev" } = {}) {
  const root = fs.mkdtempSync(path.join(tempRoot, `${label}-`));
  const [seed, remote, clone, home] = ["seed", "remote.git", "clone", "home"].map((name) => path.join(root, name));
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "master");
  const f = { root, seed, remote, clone, home, origin: `file://${remote}`, config: path.join(home, ".config", "oh-my-ai", "config.json") };
  f.commit = (branch, files) => {
    git(seed, "checkout", "-q", branch);
    for (const [file, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
      if (body === null) fs.rmSync(path.join(seed, file));
      else fs.writeFileSync(path.join(seed, file), body);
    }
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", `${branch} commit`);
    if (fs.existsSync(remote)) f.push(branch);
    return git(seed, "rev-parse", "HEAD");
  };
  f.push = (branch) => git(seed, "push", "-q", "--force", remote, `${branch}:refs/heads/${branch}`);
  const markers = Object.fromEntries(["claude/CLAUDE.md", "setup.sh", "scripts/oh-my-ai.mjs", "instructions/harness.md"].map((file) => [file, "marker\n"]));
  fs.writeFileSync(path.join(seed, "VERSION"), "0\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "root");
  f.commit("master", markers);
  git(seed, "branch", "main");
  git(seed, "branch", "dev");
  f.dev = f.commit("dev", { [CHANNEL_MARKER]: "marker\n" });
  git(root, "clone", "-q", "--bare", seed, remote);
  git(root, "clone", "-q", f.origin, clone);
  git(clone, "checkout", "-q", "--detach", `origin/${installed}`);
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.symlinkSync(path.join(clone, "claude", "CLAUDE.md"), path.join(home, ".claude", "CLAUDE.md"));
  // XDG_CONFIG_HOME 을 넘기지 않는다: 설정도 이 HOME 에서 찾아야 하고 실제 사용자의 설정을 읽으면 안 된다.
  f.env = { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(root, "state"), OH_MY_AI_AUTO_UPDATE: "1" };
  f.stateFile = path.join(root, "state", "oh-my-ai", "auto-update-state.json");
  f.state = () => JSON.parse(fs.readFileSync(f.stateFile, "utf8"));
  f.head = () => git(clone, "rev-parse", "HEAD");
  f.write = (body) => {
    fs.mkdirSync(path.dirname(f.config), { recursive: true });
    fs.writeFileSync(f.config, body);
  };
  f.channel = (channel) => f.write(JSON.stringify({ update: { channel }, context: { inject: "off" } }));
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), true);
  return f;
}

// 새 세션 하나: 훅 → (시작했으면) 백그라운드.
function session(f, { now = NOW, finish = {} } = {}) {
  let started = null;
  let installs = 0;
  const out = runSessionStartAutoUpdate({ env: f.env, now, canonicalOrigin: f.origin, source: "startup", listProcesses: processes, startApply: (ctx) => { started = ctx; return true; } });
  const status = started && applyUpdate({ ...started, listProcesses: processes, stage: () => "", install: () => { installs += 1; return 0; }, complete: () => true, ...finish });
  assert.equal(fs.existsSync(path.join(path.dirname(f.stateFile), "auto-update.lock")), false, "잠금이 남으면 안 된다");
  return { message: out.message, status, installs };
}

// 막힌 세션: HEAD·설치·상태·설정이 그대로이고 이유를 알린다.
function assertBlocked(f, reason, options) {
  const before = [f.head(), fs.readFileSync(f.stateFile, "utf8"), fs.readFileSync(f.config, "utf8")];
  const out = session(f, options);
  assert.match(out.message, reason);
  assert.equal(out.message.includes("\n"), false);
  assert.deepEqual([out.status, out.installs], [null, 0]);
  assert.deepEqual([f.head(), fs.readFileSync(f.stateFile, "utf8"), fs.readFileSync(f.config, "utf8")], before);
}

let failed = 0;
function test(name, fn) {
  const start = Date.now();
  try {
    fn();
    console.log(`PASS ${name} (${Date.now() - start}ms)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n  ${error.stack.split("\n").slice(0, 12).join("\n  ")}`);
  }
}

test("dev: origin/dev 로만 옮기고 사용자 설정은 그대로다", () => {
  const f = fixture("dev");
  f.channel("dev");
  const config = fs.readFileSync(f.config, "utf8");
  f.commit("master", { VERSION: "master\n" });
  const tip = f.commit("dev", { VERSION: "dev-2\n" });
  const out = session(f);
  assert.equal(out.status, "succeeded");
  assert.match(out.message, /갱신 준비 .*기준: origin\/dev\(채널 dev\)/);
  assert.equal(f.head(), tip);
  assert.deepEqual([f.state().target_branch, f.state().installed_sha], ["dev", tip]);
  assert.equal(fs.readFileSync(f.config, "utf8"), config);
  assert.equal(session(f, { now: NOW + 7 * HOUR }).message, "", "최신이면 조용하다");
});

test("설치가 실패하면 이전 버전과 설정이 그대로다", () => {
  const f = fixture("fail");
  f.channel("dev");
  const before = [f.head(), fs.readFileSync(f.config, "utf8")];
  f.commit("dev", { VERSION: "bad\n" });
  assert.equal(session(f, { finish: { install: () => 1 } }).status, "failed");
  assert.deepEqual([f.head(), fs.readFileSync(f.config, "utf8")], before);
});

test("prod: 준비 전에는 아무것도 바꾸지 않고, 설치본을 포함한 승격이 오면 옮긴다", () => {
  const f = fixture("prod");
  f.channel("prod");
  assertBlocked(f, /PROD는 아직 준비되지 않음/);
  // 승격: main 이 dev 를 merge commit 으로 받는다. 로컬의 옛 ref 가 아니라 새로 받은 ref 로 판정해야 한다.
  git(f.seed, "checkout", "-q", "main");
  git(f.seed, "merge", "-q", "--no-ff", "-m", "promote", "dev");
  f.push("main");
  const promoted = git(f.seed, "rev-parse", "main");
  assert.equal(session(f, { now: NOW + 7 * HOUR }).status, "succeeded");
  assert.equal(f.head(), promoted);
  assert.equal(f.state().target_branch, "main");
});

test("되돌아가기 금지: 준비된 main 이 설치본보다 뒤면 prod 로 바꿔도 옮기지 않는다", () => {
  const f = fixture("rollback");
  git(f.seed, "branch", "-f", "main", "dev");
  f.push("main");
  const newer = f.commit("dev", { VERSION: "newer\n" });
  f.channel("dev");
  assert.equal(session(f).status, "succeeded");
  f.channel("prod");
  assertBlocked(f, /prod 채널의 이력에 없음.*자동으로 옮기지 않는다/, { now: NOW + 7 * HOUR });
  assert.equal(f.head(), newer);
});

test("갈라짐: 원격 dev 가 다시 쓰였으면 옮기지 않는다", () => {
  const f = fixture("diverged");
  f.channel("dev");
  git(f.seed, "checkout", "-q", "-B", "dev", "master");
  f.commit("dev", { [CHANNEL_MARKER]: "rewritten\n" });
  assertBlocked(f, /dev 채널의 이력에 없음/);
});

test("얕은 클론: 기준은 확인됐어도 이력 관계를 모르면 옮기지 않는다", () => {
  const f = fixture("shallow");
  f.channel("dev");
  fs.rmSync(f.clone, { recursive: true });
  git(f.root, "clone", "-q", "--depth", "1", "--branch", "dev", f.origin, f.clone);
  git(f.clone, "checkout", "-q", "--detach");
  git(f.seed, "checkout", "-q", "-B", "dev", "master");
  f.commit("dev", { [CHANNEL_MARKER]: "rewritten\n" });
  assertBlocked(f, /dev 채널의 이력에 있는지 확인하지 못함/);
});

test("기준 브랜치가 원격에 없으면 확인 못 함으로 두고 옮기지 않는다", () => {
  const f = fixture("missing");
  f.channel("prod");
  git(f.remote, "update-ref", "-d", "refs/heads/main");
  git(f.clone, "update-ref", "-d", "refs/remotes/origin/main");
  assertBlocked(f, /채널 기준을 확인하지 못함/);
});

test("깨진 설정: 채널을 추측하지 않고 멈추며 파일을 고치지 않는다", () => {
  const f = fixture("broken");
  f.commit("dev", { VERSION: "next\n" });
  for (const body of ["{broken", '{"update":{"channel":"main"}}']) {
    f.write(body);
    assertBlocked(f, /설정 파일을 읽지 못해/);
  }
});

test("채널 키를 모르는 버전으로는 옮기지 않는다", () => {
  const f = fixture("unsupported");
  f.channel("dev");
  f.commit("dev", { [CHANNEL_MARKER]: null });
  assertBlocked(f, /update\.channel 설정을 아는 버전인지 확인되지 않음/);
  // 되돌아올 버전(지금 설치본)이 모르는 경우도 같다.
  const old = fixture("unsupported-previous", { installed: "master" });
  old.channel("dev");
  assertBlocked(old, /update\.channel 설정을 아는 버전인지 확인되지 않음/);
});

test("시험하는 동안 채널을 바꾸거나 설정이 깨지면 옮기지 않고 미룬다", () => {
  const f = fixture("changed");
  f.commit("dev", { VERSION: "next\n" });
  const before = f.head();
  for (const change of [() => f.channel("prod"), () => f.write("{broken"), () => fs.rmSync(f.config)]) {
    f.channel("dev");
    const out = session(f, { finish: { stage: () => { change(); return ""; }, install: () => assert.fail("설치하면 안 된다") } });
    assert.equal(out.status, "deferred");
    assert.equal(f.head(), before);
  }
});

test("받지 못했으면(오프라인) 설치본을 옮기지 않는다", () => {
  const f = fixture("offline");
  f.channel("dev");
  assert.equal(session(f).status, "succeeded");
  const before = f.head();
  f.commit("dev", { VERSION: "next\n" });
  fs.renameSync(f.remote, `${f.remote}.off`);
  const out = session(f, { now: NOW + 7 * HOUR });
  assert.deepEqual([out.message, out.installs, f.head()], ["", 0, before]);
});

// 전환한 뒤 설치가 강제 종료된 상태로 만든다.
function interruptInstall(f) {
  const previous = f.head();
  const target = f.commit("dev", { VERSION: "interrupted\n" });
  assert.equal(session(f).status, "succeeded");
  assert.equal(f.head(), target);
  fs.writeFileSync(f.stateFile, JSON.stringify({ ...f.state(), install_status: "running", installed_sha: null, previous_sha: previous, failed_attempts: 1, started_at: new Date(NOW).toISOString() }));
  return target;
}

test("끊긴 설치를 이어 할 때도 바꾼 채널의 최신 기준으로 판정하고, 설치할 버전은 지금 버전이다", () => {
  const f = fixture("resume");
  f.channel("dev");
  const target = interruptInstall(f);
  f.channel("prod");
  git(f.seed, "checkout", "-q", "main");
  git(f.seed, "merge", "-q", "--no-ff", "-m", "promote", "dev");
  f.push("main");
  const out = session(f, { now: NOW + HOUR });
  assert.match(out.message, /설치 재시도/);
  assert.deepEqual([out.status, out.installs, f.head(), f.state().installed_sha], ["succeeded", 1, target, target]);
  assert.equal(session(f, { now: NOW + 8 * HOUR }).status, "succeeded");
  assert.equal(f.head(), git(f.seed, "rev-parse", "main"));
});

test("끊긴 설치: 받지 못해도 로컬 기준에 맞으면 지금 버전만 다시 설치하고, 맞지 않으면 멈춘다", () => {
  const f = fixture("resume-offline");
  f.channel("dev");
  const target = interruptInstall(f);
  fs.renameSync(f.remote, `${f.remote}.off`);
  f.channel("prod");
  assertBlocked(f, /PROD는 아직 준비되지 않음/, { now: NOW + HOUR });
  f.channel("dev");
  const out = session(f, { now: NOW + HOUR });
  assert.deepEqual([out.status, out.installs, f.head()], ["succeeded", 1, target]);
});

test("미설정: 기존처럼 origin/master 를 따르고 기준을 밝힌다", () => {
  const f = fixture("unset", { installed: "master" });
  const tip = f.commit("master", { VERSION: "master-2\n" });
  const out = session(f);
  assert.equal(out.status, "succeeded");
  assert.match(out.message, /기준: origin\/master\(채널 미설정\)/);
  assert.equal(f.head(), tip);
  assert.equal(fs.existsSync(f.config), false);
});

test("미설정인 dev 설치본: 옮기지 않고, 채널을 추측하지 않으며, 정하는 방법을 알린다", () => {
  const f = fixture("unset-dev");
  assert.match(session(f).message, /설치 재시도 .*업데이트 채널 미설정/);
  f.commit("dev", { VERSION: "next\n" });
  const out = session(f, { now: NOW + 7 * HOUR });
  assert.match(out.message, /^oh-my-ai 자동 갱신 안 함\. 업데이트 채널 미설정: .*origin\/master .*ohmyai config set update\.channel/);
  assert.deepEqual([out.status, f.head()], [null, f.dev]);
  // 사용자가 정하면 다음 확인 때 그 채널을 따른다.
  f.channel("dev");
  assert.equal(session(f, { now: NOW + 14 * HOUR }).status, "succeeded");
  assert.notEqual(f.head(), f.dev);
});

// ---- 브랜치를 체크아웃한 설치본. 세션 훅이 fast-forward 까지 바로 한다. ----
function branchFixture(label, branch = "dev") {
  const f = fixture(label);
  fs.rmSync(f.stateFile); // 고정 설치본의 기록이다. 브랜치 설치본에는 없다.
  git(f.clone, "remote", "set-head", "origin", branch);
  git(f.clone, "checkout", "-q", "-B", branch, "--track", `origin/${branch}`);
  f.next = f.commit(branch, { VERSION: `${branch}-next\n` });
  f.run = (now = NOW) => runSessionStartAutoUpdate({ env: f.env, now, canonicalOrigin: f.origin, source: "startup", listProcesses: processes, startApply: () => assert.fail("브랜치 설치본은 백그라운드를 쓰지 않는다") });
  // 막힌 세션: 버전·브랜치·설정이 그대로이고 이유 한 줄을 알린다. 같은 안내를 세션마다 되풀이하지 않는다.
  f.blocked = (reason) => {
    const look = () => [f.head(), git(f.clone, "symbolic-ref", "HEAD"), fs.readFileSync(f.config, "utf8")];
    const before = look();
    const out = f.run();
    assert.deepEqual(look(), before);
    assert.equal(out.applied, false);
    assert.match(out.message, reason);
    assert.equal(out.message.includes("\n"), false);
    assert.equal(f.run().message, "");
  };
  return f;
}

test("브랜치 설치본: dev 채널 + dev 브랜치는 갱신한다", () => {
  const f = branchFixture("branch-dev");
  f.channel("dev");
  assert.equal(f.run().applied, true);
  assert.equal(f.head(), f.next);
});

test("브랜치 설치본: 채널과 브랜치가 다르면 갱신하지 않고 브랜치도 바꾸지 않는다", () => {
  const f = branchFixture("branch-mismatch");
  f.channel("prod");
  f.blocked(/자동 갱신 안 함: prod 채널\(origin\/main\)과 설치본의 브랜치\(origin\/dev\)가 다름/);
  const main = branchFixture("branch-mismatch-main", "main");
  main.channel("dev");
  main.blocked(/dev 채널\(origin\/dev\)과 설치본의 브랜치\(origin\/main\)가 다름/);
});

test("브랜치 설치본: prod 채널 + main 브랜치는 준비된 뒤에만 갱신한다", () => {
  const f = branchFixture("branch-prod", "main");
  f.channel("prod");
  f.blocked(/PROD는 아직 준비되지 않음/);
  git(f.seed, "merge", "-q", "--no-ff", "-m", "promote", "-X", "theirs", "dev");
  f.push("main");
  // 지금 설치본이 채널 설정을 모르는 버전이면 준비된 뒤에도 옮기지 않는다.
  assert.match(f.run(NOW + 7 * HOUR).message, /아는 버전인지 확인되지 않음/);
  git(f.clone, "merge", "-q", "--ff-only", "origin/main");
  const tip = f.commit("main", { VERSION: "main-2\n" });
  assert.equal(f.run(NOW + 14 * HOUR).applied, true);
  assert.equal(f.head(), tip);
});

test("브랜치 설치본: 설정이 깨졌거나 이력이 갈라졌으면 갱신하지 않는다", () => {
  const f = branchFixture("branch-broken");
  f.write("{broken");
  f.blocked(/설정 파일을 읽지 못해/);
  const diverged = branchFixture("branch-diverged");
  diverged.channel("dev");
  git(diverged.clone, "-c", "user.name=x", "commit", "-q", "--allow-empty", "-m", "local");
  diverged.blocked(/dev 채널의 이력에 없음/);
});

test("브랜치 설치본: 미설정이면 기존 동작과 안내 문구 그대로다", () => {
  const f = branchFixture("branch-unset");
  const before = f.head();
  assert.deepEqual(f.run(), {
    applied: true,
    message: `oh-my-ai updated ${before.slice(0, 7)}→${f.next.slice(0, 7)}; re-run make install-dev-main-flow if new skills were added`,
  });
  assert.equal(f.head(), f.next);
});

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log(failed ? `auto-update channel: ${failed} failed` : "PASS auto-update channel");
process.exitCode = failed ? 1 : 0;
