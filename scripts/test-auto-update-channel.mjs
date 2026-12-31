#!/usr/bin/env node
// 자동 갱신이 설치 채널(update.channel)을 따르는지 보는 시험(RPL-481). 임시 HOME 과 로컬 bare 원격만 쓴다.
// 설치·시험(stage)은 대체한다. 실제 설치·잠금·복원은 test-session-start-auto-update-fixtures.mjs 가 본다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { applyUpdate, autoUpdateResultLine, autoUpdateStatus, autoUpdateStatusLines, recordManagedHead, runSessionStartAutoUpdate } from "./lib/session-start-auto-update.mjs";
import { CHANNEL_MARKER, resolveUpdateChannel } from "./lib/update-channel.mjs";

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
// 상태 파일에서 바뀌어도 되는 것은 표시용 last_update_result 하나뿐이고, 그 값은 막힘을 나타내야 한다(RPL-481).
function assertBlocked(f, reason, { result = "channel_blocked", ...options } = {}) {
  const look = () => {
    const { last_update_result: _shown, ...rest } = f.state();
    return [f.head(), JSON.stringify(rest), fs.readFileSync(f.config, "utf8")];
  };
  const before = look();
  const out = session(f, options);
  assert.match(out.message, reason);
  assert.equal(out.message.includes("\n"), false);
  assert.deepEqual([out.status, out.installs], [null, 0]);
  assert.deepEqual(look(), before);
  assert.equal(f.state().last_update_result?.result, result);
  assert.match(f.state().last_update_result.reason, reason);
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

test("Codex 단독: CLI 링크만으로 관리 checkout을 찾는다", () => {
  const f = fixture("codex-only");
  fs.unlinkSync(path.join(f.home, ".claude", "CLAUDE.md"));
  fs.writeFileSync(path.join(f.home, ".claude", "CLAUDE.md"), "user instructions\n");
  fs.mkdirSync(path.join(f.home, ".local", "bin"), { recursive: true });
  fs.symlinkSync(path.join(f.clone, "scripts", "oh-my-ai.mjs"), path.join(f.home, ".local", "bin", "oh-my-ai"));
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), true);
  assert.equal(fs.readFileSync(path.join(f.home, ".claude", "CLAUDE.md"), "utf8"), "user instructions\n");
});

test("양쪽 링크가 서로 다른 checkout이면 갱신하지 않는다", () => {
  const f = fixture("mismatched-links");
  const other = path.join(f.root, "other");
  git(f.root, "clone", "-q", f.origin, other);
  fs.mkdirSync(path.join(f.home, ".local", "bin"), { recursive: true });
  fs.symlinkSync(path.join(other, "scripts", "oh-my-ai.mjs"), path.join(f.home, ".local", "bin", "oh-my-ai"));
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), false);
  const before = f.head();
  assert.equal(session(f).status, null);
  assert.equal(f.head(), before);
});

test("Claude 단독과 같은 checkout을 가리키는 양쪽 링크는 허용한다", () => {
  const f = fixture("matching-links");
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), true);
  fs.mkdirSync(path.join(f.home, ".local", "bin"), { recursive: true });
  fs.symlinkSync(path.join(f.clone, "scripts", "oh-my-ai.mjs"), path.join(f.home, ".local", "bin", "oh-my-ai"));
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), true);
});

test("잘못된 CLI 링크는 Claude 링크가 있더라도 거부한다", () => {
  const f = fixture("invalid-cli-link");
  fs.mkdirSync(path.join(f.home, ".local", "bin"), { recursive: true });
  fs.symlinkSync(path.join(f.clone, "VERSION"), path.join(f.home, ".local", "bin", "oh-my-ai"));
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), false);
});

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
  assertBlocked(f, /채널 기준을 확인하지 못함/, { result: "remote_unknown" });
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
  assert.deepEqual([out.installs, f.head()], [0, before]);
  assert.match(out.message, /자동 갱신 건너뜀: 원격에서 새 버전 정보를 받지 못함.*다음 명령: git fetch origin dev/);
  assert.equal(session(f, { now: NOW + 14 * HOUR }).message, "", "하루 1회만 알린다");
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
  assertBlocked(f, /PROD는 아직 준비되지 않음/, { now: NOW + HOUR, result: "remote_unknown" });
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

const last = (f) => f.state().last_update_result;
const runAt = (f, source = "startup") => runSessionStartAutoUpdate({ env: f.env, now: NOW, canonicalOrigin: f.origin, source, listProcesses: processes, startApply: () => assert.fail("건너뛰는 경우 백그라운드를 쓰지 않는다") });

const shown = (f, now = NOW) => autoUpdateResultLine({ env: f.env, headSha: f.head(), now });
const view = (f, env = {}, now = NOW) => {
  const e = { ...f.env, XDG_CONFIG_HOME: path.join(f.home, ".config"), ...env };
  return autoUpdateStatus({ env: e, now, channel: resolveUpdateChannel({ repoRoot: f.clone, env: e }) });
};

// ---- 브랜치를 체크아웃한 설치본. 고정 설치본과 같은 백그라운드로 옮기고 설치한다. ----
function branchFixture(label, branch = "dev") {
  const f = fixture(label);
  fs.rmSync(f.stateFile); // 고정 설치본의 기록이다. 브랜치 설치본에는 없다.
  git(f.clone, "remote", "set-head", "origin", branch);
  git(f.clone, "checkout", "-q", "-B", branch, "--track", `origin/${branch}`);
  f.next = f.commit(branch, { VERSION: `${branch}-next\n` });
  f.branch = () => git(f.clone, "symbolic-ref", "--short", "HEAD");
  f.run = (now = NOW, finish = {}) => {
    const out = session(f, { now, finish });
    return { ...out, applied: out.status === "succeeded" };
  };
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

test("브랜치 설치본: 미설정이면 지금 브랜치를 따라가고 기준을 밝힌다", () => {
  const f = branchFixture("branch-unset");
  const out = f.run();
  assert.deepEqual([out.applied, out.installs, f.head(), f.branch()], [true, 1, f.next, "dev"]);
  assert.match(out.message, /갱신 준비 .*기준: origin\/dev\(채널 미설정\)/);
});

test("RPL-481 브랜치 설치본: 옮긴 뒤 설치까지 실행하고, 최신이면 다시 설치하지 않는다", () => {
  const f = branchFixture("branch-install");
  f.channel("dev");
  const heads = [];
  const out = f.run(NOW, { install: () => { heads.push(f.head()); return 0; } });
  assert.equal(out.status, "succeeded");
  assert.deepEqual(heads, [f.next], "새 버전으로 옮긴 뒤 한 번 설치한다");
  assert.deepEqual([f.state().installed_sha, f.state().install_branch, f.branch()], [f.next, "dev", "dev"]);
  assert.deepEqual([f.run(NOW + 7 * HOUR).installs, f.run(NOW + 14 * HOUR).message], [0, ""]);
});

test("RPL-481 브랜치 설치본: 설치가 실패하면 이전 커밋·설정·링크와 추적 브랜치로 돌아가고, 다음 세션에 다시 시도한다", () => {
  const f = branchFixture("branch-install-fail");
  f.channel("dev");
  const before = f.head();
  const settings = path.join(f.home, ".claude", "settings.json");
  fs.writeFileSync(settings, "{}\n");
  const skill = path.join(f.home, ".claude", "skills", "new-skill");
  const install = () => {
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.symlinkSync(path.join(f.clone, "claude"), skill);
    return 1;
  };
  assert.equal(f.run(NOW, { install }).status, "failed");
  assert.deepEqual([f.head(), f.branch(), git(f.clone, "rev-parse", "--abbrev-ref", "HEAD@{u}")], [before, "dev", "origin/dev"]);
  assert.equal(fs.lstatSync(skill, { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(settings, "utf8"), "{}\n");
  assert.equal(git(f.clone, "status", "--porcelain"), "");
  assert.deepEqual([last(f).result, last(f).reason], ["failed", "설치 명령이 실패함"]);
  assert.equal(f.run(NOW + HOUR).status, "succeeded");
  assert.equal(f.head(), f.next);
});

test("RPL-481 브랜치 설치본: 다른 프로세스가 있거나 사용자가 브랜치를 옮기거나 시험에 떨어지면 옮기지 않는다", () => {
  const f = branchFixture("branch-defer");
  f.channel("dev");
  const before = f.head();
  const never = () => assert.fail("설치하면 안 된다");
  const other = () => `${processes()}\n990002 1 ${process.getuid()} S codex`;
  const hook = runSessionStartAutoUpdate({ env: f.env, now: NOW, canonicalOrigin: f.origin, source: "startup", listProcesses: other, startApply: never });
  assert.match(hook.message, /자동 갱신 미룸: 다른 Claude·Codex 세션 1개/);
  assert.equal(f.run(NOW, { install: never, listProcesses: other }).status, "deferred");
  assert.equal(f.state().checkout_sha, undefined, "미루면 관리 기록을 만들지 않는다");
  assert.equal(f.run(NOW, { install: never, stage: () => { git(f.clone, "checkout", "-q", "-b", "work"); return ""; } }).status, "deferred");
  assert.deepEqual([f.head(), f.branch()], [before, "work"]);
  git(f.clone, "checkout", "-q", "dev");
  assert.equal(f.run(NOW, { install: never, stage: () => "설치 실패" }).status, "failed");
  assert.deepEqual([f.head(), f.branch()], [before, "dev"]);
});

test("RPL-481 브랜치 설치본: 복원을 끝내지 못하면 멈추고, 사람이 다시 설치하면 풀린다", () => {
  const f = branchFixture("branch-halted");
  f.channel("dev");
  const install = () => {
    fs.writeFileSync(path.join(f.clone, "VERSION"), "mine\n");
    return 1;
  };
  assert.equal(f.run(NOW, { install }).status, "halted");
  assert.equal(fs.readFileSync(path.join(f.clone, "VERSION"), "utf8"), "mine\n");
  assert.match(f.run(NOW + 7 * HOUR).message, /자동 갱신 멈춤/);
  git(f.clone, "checkout", "--", "VERSION");
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), true);
  assert.equal(f.run(NOW + 7 * HOUR).status, "succeeded");
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), false, "정상인 브랜치 설치본은 기록을 바꾸지 않는다");
});

test("RPL-481 브랜치 설치본: 재개된 세션은 옮기지 않고 상태 파일도 만들지 않는다", () => {
  const f = branchFixture("branch-resume");
  f.channel("dev");
  const before = f.head();
  assert.match(runAt(f, "resume").message, /재개된 세션은 설치본\([0-9a-f]{7}\)를 옮기지 않음/);
  assert.equal(f.head(), before);
  assert.deepEqual(fs.readdirSync(path.dirname(f.stateFile)), ["auto-update-skip-notice"], "안내 기록만 남긴다");
});

test("RPL-481 브랜치 설치본: 이전 버전이 코드만 옮기고 남긴 설치본은 지금 버전을 설치한다", () => {
  const f = branchFixture("branch-code-only");
  f.channel("dev");
  git(f.clone, "pull", "-q", "--ff-only", f.origin, "dev");
  fs.writeFileSync(f.stateFile, JSON.stringify({ last_update_result: { result: "updated", at: new Date(NOW).toISOString(), to_sha: f.next } }));
  const out = f.run(NOW + 7 * HOUR);
  assert.deepEqual([out.status, out.installs, f.state().installed_sha], ["succeeded", 1, f.next]);
});

test("RPL-481 F1 채널과 같은 브랜치인데 로컬의 원격 기본 브랜치가 다르면, 안내한 명령으로 풀린다", () => {
  const f = branchFixture("f1");
  f.channel("dev");
  git(f.remote, "symbolic-ref", "HEAD", "refs/heads/dev");
  git(f.clone, "remote", "set-head", "origin", "master");
  const { message } = f.run();
  assert.match(message, /원격 기본 브랜치\(origin\/master\)가 채널 브랜치 dev와 다름\. 다음 명령: git remote set-head origin -a/);
  assert.doesNotMatch(message, /git switch/);
  git(f.clone, "remote", "set-head", "origin", "-a");
  assert.equal(f.run().status, "succeeded");
});

test("RPL-481 F2 브랜치 설치본: 채널 미설정의 로컬 커밋과 원격 실패를 하루 1회 이유와 명령으로 알린다", () => {
  const local = branchFixture("f2-local");
  git(local.clone, "commit", "-q", "--allow-empty", "-m", "local");
  assert.match(local.run().message, /이력에 없음\. .*git log --oneline origin\/dev\.\.HEAD/);
  assert.equal(local.run(NOW + 7 * HOUR).message, "");
  for (const channel of [null, "dev"]) {
    const f = branchFixture("f2-remote");
    if (channel) f.channel(channel);
    fs.renameSync(f.remote, `${f.remote}.off`);
    assert.match(f.run().message, /원격에서 새 버전 정보를 받지 못함.*git fetch origin dev/);
    assert.equal(f.run(NOW + 7 * HOUR).message, "");
  }
});

test("RPL-481 F3 코드만 옮겨진 설치본: 중간에 막히거나 원격이 끊겨도 설치가 끝날 때까지 표시가 남는다", () => {
  const f = branchFixture("f3");
  git(f.clone, "pull", "-q", "--ff-only", f.origin, "dev");
  fs.writeFileSync(f.stateFile, JSON.stringify({ last_update_result: { result: "updated", at: new Date(NOW).toISOString(), to_sha: f.next } }));
  assert.match(shown(f), /WARN .*설치가 확정되지 않음\(코드만 옮겨짐\)/);
  f.channel("prod");
  f.run(NOW + 7 * HOUR);
  assert.equal(last(f).result, "channel_blocked");
  f.write("{broken");
  f.run(NOW + 14 * HOUR);
  f.channel("dev");
  const out = f.run(NOW + 21 * HOUR);
  assert.deepEqual([out.status, out.installs, f.state().installed_sha], ["succeeded", 1, f.next]);
  assert.equal(f.run(NOW + 28 * HOUR).installs, 0);
  assert.equal(view(f).install_state, "confirmed");
});

test("RPL-481 F4 상태 표시: 설치 진행 중·미확정과 두 SHA 가 다른 경우를 글로 밝힌다", () => {
  const f = branchFixture("f4");
  f.channel("dev");
  const text = (now) => autoUpdateStatusLines(view(f, {}, now)).join("\n");
  assert.match(text(NOW), /설치 SHA +확인 안 됨 .* · 설치 미확정/);
  f.run(NOW, { stage: () => { assert.match(text(NOW), /설치 SHA .* · 설치 진행 중/); assert.match(text(NOW + HOUR), / · 설치 미확정/); return ""; } });
  assert.doesNotMatch(text(NOW), /미확정|진행 중/);
  f.commit("dev", { VERSION: "manual\n" });
  git(f.clone, "pull", "-q", "--ff-only", f.origin, "dev");
  f.run(NOW + 7 * HOUR);
  assert.match(text(NOW + 7 * HOUR), /설치 SHA .* · 설치 미확정/);
  assert.match(text(NOW + 7 * HOUR), /마지막 결과 +성공 · 이미 최신 · 설치 미확정/);
});

test("RPL-481 F6 재개된 세션: 하루 1회만 알리고, 새 버전이 확인됐을 때만 미뤘다고 한다", () => {
  const f = branchFixture("f6");
  f.channel("dev");
  const at = (now) => runSessionStartAutoUpdate({ env: f.env, now, canonicalOrigin: f.origin, source: "compact", listProcesses: processes, startApply: () => assert.fail("옮기면 안 된다") }).message;
  const first = at(NOW);
  assert.match(first, /새 버전 확인 안 함: 재개된 세션은 설치본/);
  assert.doesNotMatch(first, /미룸/);
  assert.equal(at(NOW + HOUR), "");
  git(f.clone, "fetch", "-q", f.origin, "+refs/heads/dev:refs/remotes/origin/dev");
  assert.match(at(NOW + 2 * HOUR), /자동 갱신 미룸: .*받아 둔 origin\/dev 에 새 버전이 있음/);
  assert.equal(at(NOW + 3 * HOUR), "");
  assert.match(at(NOW + 27 * HOUR), /미룸/);
});



test("RPL-481 상태 표시: 성공·실패·건너뜀·미룸과 이유, 설치·대상 SHA, 마지막 확인 시각", () => {
  const f = branchFixture("status");
  f.channel("dev");
  assert.deepEqual([view(f).last_result, view(f).last_checked_at, view(f).installed_sha], [null, null, null]);
  f.run(NOW);
  assert.deepEqual([view(f).installed_sha, view(f).checkout_sha, view(f).target_sha, view(f).channel], [f.next, f.next, f.next, "dev"]);
  assert.deepEqual([view(f).last_result.outcome, view(f).last_checked_at], ["success", new Date(NOW).toISOString()]);
  // 백그라운드가 남기는 시각은 실제 시계이므로 그 뒤의 시각으로 이어 간다.
  const later = Date.now() + 24 * HOUR;
  const other = () => `${processes()}\n990002 1 ${process.getuid()} S codex`;
  runSessionStartAutoUpdate({ env: f.env, now: later, canonicalOrigin: f.origin, source: "startup", listProcesses: other });
  assert.deepEqual([view(f).last_result.outcome, view(f).last_result.reason], ["deferred", "다른 Claude·Codex 세션 1개 실행 중"]);
  fs.writeFileSync(path.join(f.clone, "secret-name.txt"), "x");
  f.run(later + HOUR);
  f.run(later + 2 * HOUR);
  assert.deepEqual([view(f).last_result.outcome, view(f).last_result.at], ["skipped", new Date(later + 2 * HOUR).toISOString()], "안내를 되풀이하지 않아도 결과는 남는다");
  const text = JSON.stringify(view(f)) + autoUpdateStatusLines(view(f)).join("\n");
  for (const word of [f.root, f.home, "secret-name", "990002"]) assert.equal(text.includes(word), false, word);
  fs.rmSync(path.join(f.clone, "secret-name.txt"));
  fs.renameSync(f.remote, `${f.remote}.off`);
  f.run(later + 7 * HOUR);
  assert.deepEqual([view(f).last_result.outcome, view(f).last_result.result], ["failed", "remote_unknown"]);
  assert.match(autoUpdateStatusLines(view(f)).join("\n"), /마지막 결과 +실패 · 원격을 확인하지 못함/);
});

test("RPL-481 상태 표시: 방식은 정책과 실행 스위치로 정하고, 대상을 모르면 null 과 확인 안 됨이다", () => {
  const f = fixture("status-mode");
  const mode = (policy, env) => {
    f.write(JSON.stringify({ update: { policy } }));
    const { value, active } = view(f, env).mode;
    return [value, active];
  };
  const off = { OH_MY_AI_AUTO_UPDATE: undefined };
  assert.deepEqual([mode("AUTO"), mode("AUTO", off), mode("AUTO", { CI: "true" }), mode("CHECK"), mode("OFF"), mode(undefined, off), mode(undefined)],
    [["auto", true], ["auto", false], ["auto", false], ["manual", false], ["off", false], ["manual", false], ["auto", true]]);
  assert.deepEqual([view(f).target_sha, view(f).target_note, view(f).channel], [null, "확인 안 됨", null]);
  assert.match(autoUpdateStatusLines(view(f, off)).join("\n"), /대상 SHA +확인 안 됨/);
  f.write("{broken");
  assert.equal(view(f).mode.value, "unknown");
});

// ---- 마지막 갱신 결과(last_update_result)와 doctor 한 줄 ----

test("결과 구분: 재설치 → 갱신 → 이미 최신 → 원격 확인 불가 → 채널 막힘 → 실패 순서로 바뀐다", () => {
  const f = fixture("result");
  f.channel("dev");
  const start = f.head();
  // 첫 세션은 버전을 옮기지 않고 설치만 한다. install_status 는 전과 같고, 갱신으로 표시하지 않는다.
  assert.equal(session(f).status, "succeeded");
  assert.equal(f.state().install_status, "succeeded");
  assert.deepEqual([last(f)?.result, last(f)?.reinstalled, last(f)?.from_sha, last(f)?.to_sha, last(f)?.channel], ["already_latest", true, start, start, "dev"]);
  assert.match(shown(f), /자동 갱신 결과 이미 최신\(같은 버전을 다시 설치함\)/);

  const next = f.commit("dev", { VERSION: "next\n" });
  assert.equal(session(f, { now: NOW + 7 * HOUR }).status, "succeeded");
  assert.deepEqual([last(f).result, last(f).reinstalled, last(f).from_sha, last(f).to_sha], ["updated", false, start, next]);
  assert.match(shown(f), new RegExp(`결과 새 버전으로 갱신됨 ${start.slice(0, 12)}→${next.slice(0, 12)} .*설치 SHA ${next.slice(0, 12)}`));

  assert.equal(session(f, { now: NOW + 14 * HOUR }).status, null);
  assert.deepEqual([last(f).result, last(f).reinstalled, last(f).at], ["already_latest", false, new Date(NOW + 14 * HOUR).toISOString()]);
  assert.doesNotMatch(shown(f), /WARN/);

  fs.renameSync(f.remote, `${f.remote}.off`);
  assert.match(session(f, { now: NOW + 21 * HOUR }).message, /원격에서 새 버전 정보를 받지 못함/);
  assert.equal(last(f).result, "remote_unknown");
  assert.match(shown(f), /WARN 원격을 확인하지 못함 .*설치 SHA .*원인: /);
  fs.renameSync(`${f.remote}.off`, f.remote);

  f.channel("prod");
  session(f, { now: NOW + 28 * HOUR });
  assert.equal(last(f).result, "channel_blocked");
  assert.match(shown(f), /WARN 채널이 맞지 않아 갱신 안 함 .*원인: PROD는 아직/);

  f.channel("dev");
  const bad = f.commit("dev", { VERSION: "bad\n" });
  assert.equal(session(f, { now: NOW + 35 * HOUR, finish: { install: () => 1 } }).status, "failed");
  assert.deepEqual([last(f).result, last(f).from_sha, last(f).to_sha], ["failed", next, bad]);
  assert.match(shown(f), new RegExp(`WARN 갱신·설치 실패 .*설치 SHA ${next.slice(0, 12)} .*원인: 설치 명령이 실패함`));
});

test("결과 구분: 채널 미설정·원격 실패에서 재설치만 성공해도 이미 최신이나 갱신으로 적지 않는다", () => {
  const f = fixture("result-unset");
  assert.equal(session(f).status, "succeeded");
  assert.deepEqual([f.state().install_status, last(f)?.result, last(f)?.reinstalled], ["succeeded", "channel_blocked", true]);
  assert.match(shown(f), /WARN .*다시 설치함.*update\.channel/);
  const off = fixture("result-offline");
  off.channel("dev");
  fs.renameSync(off.remote, `${off.remote}.off`);
  assert.equal(session(off).status, "succeeded");
  assert.deepEqual([last(off).result, last(off).reinstalled], ["remote_unknown", true]);
});

test("결과 구분: 시험 실패·덜 된 설치는 실패, 진행 중·미판정은 비움, 미룸은 앞 결과를 둔다", () => {
  const f = fixture("result-open");
  f.channel("dev");
  session(f);
  const before = last(f);
  assert.equal(before?.result, "already_latest");
  f.commit("dev", { VERSION: "next\n" });
  const later = (n) => ({ now: NOW + n * 7 * HOUR });
  const stage = () => {
    assert.equal(last(f), undefined, "진행 중");
    assert.match(shown(f, NOW + 7 * HOUR), /진행 중, 결과 아직 없음/);
    assert.match(shown(f, NOW + 9 * HOUR), /WARN 설치가 중간에 끊김/);
    return "";
  };
  assert.equal(session(f, { ...later(1), finish: { stage, listProcesses: () => null } }).status, "deferred");
  assert.deepEqual(last(f), before);
  assert.equal(session(f, { ...later(2), finish: { stage: () => "훅 실행 실패" } }).status, "failed");
  assert.match(last(f).reason, /사전 시험 실패\(훅 실행 실패\)/);
  assert.equal(session(f, { ...later(3), finish: { complete: () => false } }).status, "warn");
  assert.equal(last(f).result, "failed");
  // 완전한 설치가 확인되지 않은 채 원격만 최신이면 정상으로 보이지 않는다.
  session(f, later(4));
  assert.equal(last(f).result, "already_latest");
  assert.match(shown(f), /WARN 이미 최신 .*설치가 확정되지 않음\(상태 warn\)/);
  f.commit("dev", { VERSION: "dirty\n" });
  const install = () => {
    fs.writeFileSync(path.join(f.clone, "junk"), "");
    return 0;
  };
  assert.equal(session(f, { ...later(5), finish: { install } }).status, "unknown");
  assert.equal(last(f), undefined);
  assert.match(shown(f), /WARN 판정 기록 없음\(설치 상태 unknown\)/);
});

test("결과 구분: 끊긴 갱신을 이어 끝내면 처음 버전에서 갱신된 것으로 적는다", () => {
  const f = fixture("result-resume");
  f.channel("dev");
  const from = f.head();
  const target = interruptInstall(f);
  session(f, { now: NOW + HOUR });
  assert.deepEqual([last(f)?.result, last(f)?.from_sha, last(f)?.to_sha], ["updated", from, target]);
});

test("결과 구분: 옛 상태 파일·없는 파일·깨진 파일을 읽고, 표시 값이 엉뚱해도 갱신 판단은 같다", () => {
  const f = fixture("result-old");
  f.channel("dev");
  session(f);
  const { last_update_result: _dropped, ...old } = f.state();
  fs.writeFileSync(f.stateFile, JSON.stringify(old));
  assert.match(shown(f), /결과 판정 기록 없음\(설치 상태 succeeded\)/);
  const next = f.commit("dev", { VERSION: "next\n" });
  fs.writeFileSync(f.stateFile, JSON.stringify({ ...old, last_update_result: { result: "toString" } }));
  assert.match(shown(f), /판정 기록 없음/);
  assert.equal(session(f, { now: NOW + 7 * HOUR }).status, "succeeded");
  assert.deepEqual([f.head(), last(f)?.result], [next, "updated"]);
  fs.writeFileSync(f.stateFile, "{broken");
  assert.match(shown(f), /WARN 상태 파일을 읽지 못함/);
  fs.rmSync(f.stateFile);
  assert.match(shown(f), /기록 없음\(아직/);
});

test("결과 구분: 기록하지 못하거나 다른 실행이 잠금을 쥐었으면 상태·잠금을 그대로 두고 안내만 한다", () => {
  const f = fixture("result-write");
  f.write("{broken");
  const before = fs.readFileSync(f.stateFile, "utf8");
  const start = () => runSessionStartAutoUpdate({ env: f.env, now: NOW, canonicalOrigin: f.origin, source: "startup", listProcesses: processes });
  const lock = path.join(path.dirname(f.stateFile), "auto-update.lock");
  fs.writeFileSync(lock, "other\n");
  fs.utimesSync(lock, 1, 1); // 오래된 잠금도 표시 때문에 뺏지 않는다.
  assert.match(start().message, /설정 파일을 읽지 못해/);
  assert.deepEqual([fs.readFileSync(f.stateFile, "utf8"), fs.readFileSync(lock, "utf8")], [before, "other\n"]);
  fs.rmSync(lock);
  // 상태 파일의 임시 파일 자리를 폴더로 막아 쓰기만 실패하게 한다(root 에서도 실패한다).
  const blocker = `${f.stateFile}.${process.pid}.tmp`;
  fs.mkdirSync(blocker);
  assert.match(start().message, /설정 파일을 읽지 못해/);
  assert.equal(fs.readFileSync(f.stateFile, "utf8"), before);
  assert.equal(fs.existsSync(lock), false);
  fs.rmdirSync(blocker);
  start();
  assert.equal(last(f)?.result, "channel_blocked", "막은 것을 풀면 기록된다");
});

test("결과 구분: 브랜치 설치본도 다섯 결과를 적지만 고정 HEAD 의 관리 기록으로 쓰이지 않는다", () => {
  const f = branchFixture("result-branch");
  f.channel("prod");
  f.run();
  assert.deepEqual([Object.keys(f.state()), last(f).result], [["last_update_result"], "channel_blocked"]);
  f.channel("dev");
  fs.renameSync(f.remote, `${f.remote}.off`);
  f.run(NOW + 7 * HOUR);
  assert.equal(last(f).result, "remote_unknown");
  fs.renameSync(`${f.remote}.off`, f.remote);
  fs.writeFileSync(path.join(f.clone, ".git", "info", "exclude"), "ignored\n");
  fs.writeFileSync(path.join(f.clone, "ignored"), "mine\n");
  f.commit("dev", { ignored: "theirs\n" });
  assert.equal(f.run(NOW + 14 * HOUR).applied, false);
  assert.equal(last(f).result, "failed");
  fs.rmSync(path.join(f.clone, "ignored"));
  assert.equal(f.run(NOW + 21 * HOUR).applied, true);
  assert.equal(last(f).result, "updated");
  assert.doesNotMatch(shown(f), /WARN/);
  f.run(NOW + 28 * HOUR);
  assert.equal(last(f).result, "already_latest");
  // 고정 체크아웃으로 바뀌어도 브랜치 설치본의 기록만으로는 옮기지 않는다.
  git(f.clone, "checkout", "-q", "--detach");
  const pinned = f.head();
  f.commit("dev", { VERSION: "later\n" });
  assert.deepEqual([session(f, { now: NOW + 35 * HOUR }).status, f.head()], [null, pinned]);
  git(f.clone, "commit", "-q", "--allow-empty", "-m", "moved");
  assert.match(shown(f), /WARN 이미 최신 .*그 뒤 설치본이 바뀜/);
});

// ---- RPL-481: 건너뛸 때 조용하지 않고 이유·현재 SHA·다음 명령을 한 줄로 알린다. 옮기거나 설치하지 않는 것은 그대로다. ----
test("RPL-481 분리 HEAD(관리 기록 없음)+채널 dev: 옮기지 않고 이유와 다음 명령을 한 줄로 알린다", () => {
  const f = fixture("rpl481-unmanaged");
  fs.rmSync(f.stateFile);
  f.channel("dev");
  const before = f.head();
  const out = runAt(f);
  assert.equal(out.applied, false);
  assert.match(out.message, /^oh-my-ai 자동 갱신 건너뜀: 분리된 HEAD\([0-9a-f]{7}\)는 하네스 관리 기록이 없어 자동 갱신 안 함\. dev 기준으로 옮기려면 git switch --detach origin\/dev 후 make install-shared/);
  assert.equal(out.message.includes("\n"), false);
  assert.equal(f.head(), before);
});

test("RPL-481 분리 HEAD(관리 기록 없음)+채널 미설정: 사람이 고정한 HEAD라 알리지 않는다", () => {
  const f = fixture("rpl481-unmanaged-unset");
  fs.rmSync(f.stateFile);
  assert.equal(runAt(f).message, "");
});

test("RPL-481 작업 브랜치(기본 브랜치 아님)+채널 dev: 옮기지 않고 현재 SHA·뒤처진 정도·다음 명령을 알린다", () => {
  const f = branchFixture("rpl481-feature-dev");
  git(f.clone, "remote", "set-head", "origin", "dev");
  git(f.clone, "checkout", "-q", "-B", "fix/x", "--track", "origin/master");
  f.channel("dev");
  f.blocked(/자동 갱신 건너뜀: 기본 브랜치가 아닌 fix\/x에 있음\(현재 [0-9a-f]{7}, origin\/dev보다 \d+커밋 뒤\(마지막으로 받은 기준 기준\)\)\. 다음 명령: git switch dev/);
});

test("RPL-481 작업 브랜치+채널 미설정: 옮기지 않고 기준을 정하는 명령을 알린다", () => {
  const f = branchFixture("rpl481-feature-unset");
  git(f.clone, "remote", "set-head", "origin", "dev");
  git(f.clone, "checkout", "-q", "-B", "fix/x", "--track", "origin/master");
  f.write(JSON.stringify({ context: { inject: "off" } }));
  f.blocked(/기본 브랜치가 아닌 fix\/x에 있음\(현재 [0-9a-f]{7}, 채널 미설정\)\. 다음 명령: ohmyai config set update\.channel dev 또는 prod/);
});

test("RPL-481 재개된 세션(source=resume): 분리 HEAD를 옮기지 않고 미룬 이유를 알린다", () => {
  const f = fixture("rpl481-resume");
  f.channel("dev");
  const before = f.head();
  const out = runAt(f, "resume");
  assert.equal(out.applied, false);
  assert.match(out.message, /재개된 세션은 분리된 HEAD\([0-9a-f]{7}\)를 옮기지 않음/);
  assert.equal(f.head(), before);
});

// 기존 update.policy 의 뜻(docs/harness/cli.md): CHECK = 수동(알리기만), AUTO = 저장만 된 자동, OFF = 끔(확인·알림 없음).
// 파일에 명시한 값만 뜻을 바꾼다. 값이 없으면(기본) 지금 동작(OH_MY_AI_AUTO_UPDATE=1 이면 자동)을 그대로 둔다.
test("RPL-481 update.policy=OFF(끔): 실행 스위치가 켜져 있어도 옮기지 않고 아무것도 알리지 않는다", () => {
  const f = fixture("rpl481-policy-off");
  f.write(JSON.stringify({ update: { channel: "dev", policy: "OFF" }, context: { inject: "off" } }));
  const before = f.head();
  assert.equal(runAt(f).message, "");
  assert.equal(f.head(), before);
});

test("RPL-481 update.policy=CHECK(수동): 옮기지 않고 직접 실행할 명령을 하루 1회 알린다", () => {
  const f = fixture("rpl481-policy-check");
  f.write(JSON.stringify({ update: { channel: "dev", policy: "CHECK" }, context: { inject: "off" } }));
  const before = f.head();
  const out = runAt(f);
  assert.equal(out.applied, false);
  assert.match(out.message, /수동 모드\(update\.policy=CHECK\): 자동으로 옮기지 않음/);
  assert.equal(f.head(), before);
  assert.equal(runAt(f).message, "", "하루 1회만 알린다");
});

test("RPL-481 update.policy=AUTO 인데 실행 스위치가 없으면 자동이 안 되는 이유와 켜는 방법을 한 줄로 알린다", () => {
  const f = fixture("rpl481-policy-auto-off");
  f.write(JSON.stringify({ update: { channel: "dev", policy: "AUTO" }, context: { inject: "off" } }));
  const before = f.head();
  const out = runSessionStartAutoUpdate({ env: { ...f.env, OH_MY_AI_AUTO_UPDATE: undefined }, now: NOW, canonicalOrigin: f.origin, source: "startup", listProcesses: processes });
  assert.match(out.message, /update\.policy=AUTO 이지만 실행 스위치 OH_MY_AI_AUTO_UPDATE=1 이 없음/);
  assert.equal(out.applied, false);
  assert.equal(f.head(), before);
});

// 사람이 한 번 옮겨 관리 기록이 생기면(install 이 하는 것과 같은 기록) 다음 시작부터 자동 갱신된다.
test("RPL-481 사람이 옮겨 관리 기록이 생긴 뒤 다음 시작에서 dev 로 자동 갱신된다", () => {
  const f = fixture("rpl481-human-move");
  fs.rmSync(f.stateFile);
  f.commit("dev", { VERSION: "dev-2\n" });
  git(f.clone, "fetch", "-q", "origin");
  git(f.clone, "checkout", "-q", "--detach", "origin/dev");
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), true);
  f.channel("dev");
  let started = null;
  const out = runSessionStartAutoUpdate({ env: f.env, now: NOW, canonicalOrigin: f.origin, source: "startup", listProcesses: processes, startApply: (ctx) => { started = ctx; return true; } });
  assert.equal(out.applied, false);
  assert.ok(started, "관리 기록이 생긴 뒤에는 백그라운드 갱신이 시작돼야 한다");
});

// 옛 master 기준 설치본(채널 기능 없음)은 dev 채널로 자동으로 옮기지 않는다. 사람이 직접 옮겨야 한다.
test("RPL-481 옛 master 기준 설치본은 dev 채널로 자동으로 옮기지 않고 이유를 알린다", () => {
  const f = fixture("rpl481-old-master");
  git(f.clone, "checkout", "-q", "--detach", "origin/master");
  assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), true);
  f.channel("dev");
  const before = f.head();
  const out = runAt(f);
  assert.equal(out.applied, false);
  assert.match(out.message, /아는 버전인지 확인되지 않음/);
  assert.equal(f.head(), before);
});

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log(failed ? `auto-update channel: ${failed} failed` : "PASS auto-update channel");
process.exitCode = failed ? 1 : 0;
