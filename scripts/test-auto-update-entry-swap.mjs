#!/usr/bin/env node
// 자동 갱신이 훅 진입 파일(scripts/oh-my-ai.mjs)을 한 번에 바꾸는지 보는 시험(RPL-481).
// 임시 HOME 과 로컬 bare 원격만 쓴다. git 을 감싸 체크아웃 직전·직후의 진입 파일을 기록하므로 타이밍에 기대지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { applyUpdate, moveTo, recordManagedHead, runSessionStartAutoUpdate } from "./lib/session-start-auto-update.mjs";

const ENTRY = "scripts/oh-my-ai.mjs";
const NOW = Date.parse("2026-12-01T00:00:00Z");
const SELF = 990001;
const processes = () => `${process.pid} ${SELF} ${process.getuid()} S node test\n${SELF} 1 ${process.getuid()} S claude`;
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-entry-swap.")));
const realGit = process.env.PATH.split(path.delimiter).map((dir) => path.join(dir, "git")).find((file) => fs.existsSync(file));

function git(cwd, ...args) {
  const r = spawnSync(realGit, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function fixture(label, { detached = true } = {}) {
  const root = fs.mkdtempSync(path.join(tempRoot, `${label}-`));
  const [seed, remote, clone, home, bin] = ["seed", "remote.git", "clone", "home", "bin"].map((name) => path.join(root, name));
  const f = { root, seed, clone, home, log: path.join(root, "git.log"), entry: path.join(clone, ENTRY), origin: `file://${remote}` };
  const write = (files) => {
    for (const [file, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
      fs.writeFileSync(path.join(seed, file), body);
    }
  };
  f.commit = (files) => {
    write(files);
    git(seed, "add", "-A", "-f");
    git(seed, "commit", "-q", "-m", "next");
    git(seed, "push", "-q", remote, "master");
    return git(seed, "rev-parse", "HEAD");
  };
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "master");
  write({ "claude/CLAUDE.md": "x\n", "setup.sh": "x\n", "instructions/harness.md": "x\n", ".gitignore": "local.txt\n", [ENTRY]: "old entry\n" });
  fs.chmodSync(path.join(seed, ENTRY), 0o755);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "root");
  git(root, "clone", "-q", "--bare", seed, remote);
  git(root, "clone", "-q", f.origin, clone);
  if (detached) git(clone, "checkout", "-q", "--detach");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.symlinkSync(path.join(clone, "claude", "CLAUDE.md"), path.join(home, ".claude", "CLAUDE.md"));
  fs.mkdirSync(bin);
  // 버전을 옮기는 명령의 앞뒤에서 진입 파일의 inode·권한·내용을 남긴다.
  // after-fetch·before-move 스크립트가 있으면 그 시점에 실행해 사용자가 동시에 고친 상황을 만든다.
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = fetch ] && [ -f '${root}/after-fetch' ]; then '${realGit}' "$@"; code=$?; sh '${root}/after-fetch'; exit $code; fi
case " $* " in *' checkout --detach '*|*' checkout -B '*|*' merge --ff-only '*) ;; *) exec '${realGit}' "$@";; esac
look() { echo "$1 $(ls -i '${f.entry}' | cut -d' ' -f1) $(test -x '${f.entry}' && echo x) $(cat '${f.entry}')" >> '${f.log}'; }
look before
if [ -f '${root}/before-move' ]; then sh '${root}/before-move'; fi
'${realGit}' "$@"
code=$?
look after
exit $code
`, { mode: 0o755 });
  f.env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, XDG_STATE_HOME: path.join(root, "state"), OH_MY_AI_AUTO_UPDATE: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  f.head = () => git(clone, "rev-parse", "HEAD");
  if (detached) assert.equal(recordManagedHead({ env: f.env, canonicalOrigin: f.origin }), true);
  return f;
}

function session(f, finish = {}) {
  let started = null;
  const out = runSessionStartAutoUpdate({ env: f.env, now: NOW, canonicalOrigin: f.origin, source: "startup", listProcesses: processes, startApply: (ctx) => { started = ctx; return true; } });
  const status = started && applyUpdate({ ...started, listProcesses: processes, stage: () => "", install: () => 0, complete: () => true, ...finish });
  return { ...out, status, applied: status === "succeeded" };
}

// 버전을 옮길 때마다 새 진입 파일이 먼저 온전히 놓여 있고, git 은 그 파일을 다시 쓰지 않아야 한다.
function assertSwapped(f, contents) {
  const looks = fs.readFileSync(f.log, "utf8").trim().split("\n").map((line) => /^(\w+) (\d+) (x?) (.*)$/.exec(line).slice(1));
  assert.equal(looks.length, contents.length * 2);
  contents.forEach((content, index) => {
    const [before, after] = looks.slice(index * 2, index * 2 + 2);
    assert.deepEqual(before, ["before", after[1], "x", content]);
    assert.deepEqual(after, ["after", before[1], "x", content]);
  });
  assert.equal(git(f.clone, "status", "--porcelain", "--ignored"), f.ignored ?? "");
}

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n  ${error.stack.split("\n").slice(0, 14).join("\n  ")}`);
  }
}

test("고정 설치본: 갱신할 때 진입 파일을 한 번에 바꾼다", () => {
  const f = fixture("move");
  const target = f.commit({ [ENTRY]: "new entry\n", "other.txt": "new\n" });
  assert.equal(session(f).status, "succeeded");
  assert.equal(f.head(), target);
  assertSwapped(f, ["new entry"]);
});

test("고정 설치본: 설치가 실패해 되돌릴 때도 한 번에 바꾼다", () => {
  const f = fixture("restore");
  const before = f.head();
  f.commit({ [ENTRY]: "new entry\n" });
  assert.equal(session(f, { install: () => 1 }).status, "failed");
  assert.equal(f.head(), before);
  assertSwapped(f, ["new entry", "old entry"]);
});

test("git 이 전환을 거부하면 진입 파일과 작업 트리가 그대로다", () => {
  const f = fixture("refused");
  const before = f.head();
  f.commit({ [ENTRY]: "new entry\n", "local.txt": "tracked\n" });
  fs.writeFileSync(path.join(f.clone, "local.txt"), "mine\n");
  assert.equal(session(f).status, "failed");
  assert.equal(f.head(), before);
  assert.equal(fs.readFileSync(f.entry, "utf8"), "old entry\n");
  assert.ok(fs.statSync(f.entry).mode & 0o100);
  assert.equal(fs.readFileSync(path.join(f.clone, "local.txt"), "utf8"), "mine\n");
  assert.equal(git(f.clone, "status", "--porcelain", "--ignored"), "!! local.txt");
});

test("진입 파일이 바뀌지 않는 갱신은 그 파일을 건드리지 않는다", () => {
  const f = fixture("same");
  const inode = fs.statSync(f.entry).ino;
  f.commit({ "other.txt": "new\n" });
  assert.equal(session(f).status, "succeeded");
  assert.equal(fs.statSync(f.entry).ino, inode);
  assertSwapped(f, ["old entry"]);
});

test("브랜치 설치본: fast-forward 할 때도 한 번에 바꾼다", () => {
  const f = fixture("branch", { detached: false });
  const target = f.commit({ [ENTRY]: "new entry\n", "other.txt": "new\n" });
  assert.equal(session(f).applied, true);
  assert.equal(f.head(), target);
  assertSwapped(f, ["new entry"]);
});

test("브랜치 설치본: 설치가 실패해 되돌릴 때도 한 번에 바꾸고 브랜치에 남는다", () => {
  const f = fixture("branch-restore", { detached: false });
  const before = f.head();
  f.commit({ [ENTRY]: "new entry\n" });
  assert.equal(session(f, { install: () => 1 }).status, "failed");
  assert.equal(f.head(), before);
  assert.equal(git(f.clone, "rev-parse", "--abbrev-ref", "HEAD@{u}"), "origin/master");
  assertSwapped(f, ["new entry", "old entry"]);
});

// 진입 파일·인덱스·HEAD 를 함께 본다.
const snapshot = (f) => ({ head: f.head(), body: fs.readFileSync(f.entry, "utf8"), mode: fs.statSync(f.entry).mode & 0o777, index: git(f.clone, "ls-files", "--stage", "--", ENTRY), status: git(f.clone, "status", "--porcelain") });

for (const [name, diverged] of [["앞선", false], ["갈라진", true]]) {
  test(`브랜치 설치본: 원격보다 ${name} 로컬 커밋이 있으면 아무것도 바꾸지 않는다`, () => {
    const f = fixture("local-commit", { detached: false });
    fs.writeFileSync(f.entry, "local entry\n");
    git(f.clone, "commit", "-q", "-am", "local");
    if (diverged) f.commit({ [ENTRY]: "new entry\n" });
    const before = snapshot(f);
    assert.equal(session(f).applied, false);
    assert.deepEqual(snapshot(f), before);
    assert.equal(before.status, "");
  });
}

for (const [name, script, status] of [
  ["작업 트리에서 고친", (f) => `echo 'my edit' > '${f.entry}'`, "M"],
  ["스테이징한", (f) => `echo 'my edit' > '${f.entry}'; '${realGit}' -C '${f.clone}' add ${ENTRY}`, "M "],
  ["스테이징만 다른", (f) => `echo 'my edit' > '${f.entry}'; '${realGit}' -C '${f.clone}' add ${ENTRY}; echo 'old entry' > '${f.entry}'`, "MM"],
  ["권한을 바꾼", (f) => `chmod 644 '${f.entry}'`, "M"],
  ["git 이 변경을 무시하게 표시하고 고친", (f) => `'${realGit}' -C '${f.clone}' update-index --assume-unchanged ${ENTRY}; echo 'my edit' > '${f.entry}'`, ""],
]) {
  test(`깨끗함을 확인한 뒤 사용자가 ${name} 진입 파일은 덮어쓰지 않는다`, () => {
    const f = fixture("user-edit", { detached: false });
    f.commit({ [ENTRY]: "new entry\n" });
    fs.writeFileSync(path.join(f.root, "after-fetch"), script(f));
    const expected = fixture("user-edit-expected", { detached: false });
    spawnSync("sh", ["-c", script(expected)]);
    assert.equal(session(f).applied, false);
    const after = snapshot(f);
    assert.deepEqual({ ...after, head: "" }, { ...snapshot(expected), head: "" });
    assert.equal(after.status.split(ENTRY)[0].trimEnd(), status.trimEnd());
    assert.equal(git(f.clone, "ls-files", "--others"), "", "임시 파일이 남으면 안 된다");
  });
}

test("git 이 거부한 뒤 되돌릴 때도 그 사이 사용자가 고친 진입 파일은 덮어쓰지 않는다", () => {
  const f = fixture("edit-refused");
  const before = snapshot(f);
  f.commit({ [ENTRY]: "new entry\n", "local.txt": "tracked\n" });
  fs.writeFileSync(path.join(f.clone, "local.txt"), "mine\n");
  fs.writeFileSync(path.join(f.root, "before-move"), `echo 'my edit' > '${f.entry}'`);
  session(f);
  const after = snapshot(f);
  assert.deepEqual([after.head, after.body, after.index], [before.head, "my edit\n", before.index]);
});

test("줄바꿈 변환을 켠 설치본에서도 git 이 꺼낸 것과 같은 내용을 놓는다", () => {
  const f = fixture("crlf");
  git(f.clone, "config", "core.autocrlf", "true");
  fs.rmSync(f.entry);
  git(f.clone, "checkout", "--", ENTRY);
  assert.equal(fs.readFileSync(f.entry, "utf8"), "old entry\r\n");
  const target = f.commit({ [ENTRY]: "new entry\n" });
  assert.equal(session(f).status, "succeeded");
  assert.equal(f.head(), target);
  assert.equal(fs.readFileSync(f.entry, "utf8"), "new entry\r\n");
  assert.equal(git(f.clone, "status", "--porcelain"), "");
});

test("이동 명령이 0으로 끝나도 HEAD 가 대상이 아니면 옮긴 것으로 보지 않고 되돌린다", () => {
  const f = fixture("no-move");
  const before = snapshot(f);
  const target = f.commit({ [ENTRY]: "new entry\n" });
  git(f.clone, "fetch", "-q", "origin");
  const result = moveTo(f.clone, target, () => ({ ok: true }), f.env, 5000);
  assert.equal(result.ok, false);
  assert.deepEqual(snapshot(f), before);
});

function manualUpdate(f) {
  const facade = new URL("./lib/oh-my-ai-facade.mjs", import.meta.url).href;
  const code = `import { runFacade } from ${JSON.stringify(facade)}; process.exitCode = runFacade("update", ["--apply"], { repoRoot: ${JSON.stringify(f.clone)}, env: process.env });`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: f.clone, env: f.env, encoding: "utf8" });
}

// 새 버전이 사용자의 무시된(ignored) 파일과 같은 경로를 추적하기 시작한 경우.
function ignoredOverlap(label) {
  const f = fixture(label, { detached: false });
  f.commit({ [ENTRY]: "new entry\n", "local.txt": "tracked\n" });
  fs.writeFileSync(path.join(f.clone, "local.txt"), "mine\n");
  const before = snapshot(f);
  f.assertKept = () => {
    assert.equal(fs.readFileSync(path.join(f.clone, "local.txt"), "utf8"), "mine\n");
    assert.deepEqual(snapshot(f), before);
  };
  return f;
}

test("브랜치 설치본: 무시된 사용자 파일과 겹치면 옮기지 않고 이유를 알린다", () => {
  const f = ignoredOverlap("ignored-auto");
  const out = session(f);
  f.assertKept();
  assert.equal(out.applied, false);
  assert.equal(out.status, "failed");
  assert.equal(session(f).status, "failed", "한 번은 바로 다시 시도한다");
  f.assertKept();
  const third = session(f);
  assert.equal(third.status, null, "같은 버전에서 두 번 실패하면 6시간 안에는 시도하지 않는다");
  assert.match(third.message, /설치 실패.*무시된\(ignored\) 파일/);
  f.assertKept();
});

test("수동 갱신: 무시된 사용자 파일과 겹치면 옮기지 않고 파일 이름을 보여 준다", () => {
  const f = ignoredOverlap("ignored-manual");
  const r = manualUpdate(f);
  f.assertKept();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /fast-forward failed: [^]*local\.txt[^]*nothing applied/);
});

test("수동 갱신(update --apply): fast-forward 할 때도 한 번에 바꾼다", () => {
  const f = fixture("manual", { detached: false });
  const target = f.commit({ [ENTRY]: "new entry\n", "other.txt": "new\n" });
  const r = manualUpdate(f);
  assert.match(r.stdout, /fast-forwarded to origin\/master/, r.stdout + r.stderr);
  assert.equal(f.head(), target);
  assertSwapped(f, ["new entry"]);
});

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log(failed ? `entry swap: ${failed} failed` : "PASS entry swap");
process.exitCode = failed ? 1 : 0;
