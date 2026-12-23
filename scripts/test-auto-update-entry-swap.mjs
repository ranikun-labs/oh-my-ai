#!/usr/bin/env node
// 자동 갱신이 훅 진입 파일(scripts/oh-my-ai.mjs)을 한 번에 바꾸는지 보는 시험(RPL-481).
// 임시 HOME 과 로컬 bare 원격만 쓴다. git 을 감싸 체크아웃 직전·직후의 진입 파일을 기록하므로 타이밍에 기대지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { applyUpdate, recordManagedHead, runSessionStartAutoUpdate } from "./lib/session-start-auto-update.mjs";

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
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
case " $* " in *' checkout --detach '*|*' merge --ff-only '*) ;; *) exec '${realGit}' "$@";; esac
look() { echo "$1 $(ls -i '${f.entry}' | cut -d' ' -f1) $(test -x '${f.entry}' && echo x) $(cat '${f.entry}')" >> '${f.log}'; }
look before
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
  return { ...out, status: started && applyUpdate({ ...started, listProcesses: processes, stage: () => "", install: () => 0, complete: () => true, ...finish }) };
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

test("수동 갱신(update --apply): fast-forward 할 때도 한 번에 바꾼다", () => {
  const f = fixture("manual", { detached: false });
  const target = f.commit({ [ENTRY]: "new entry\n", "other.txt": "new\n" });
  const facade = new URL("./lib/oh-my-ai-facade.mjs", import.meta.url).href;
  const code = `import { runFacade } from ${JSON.stringify(facade)}; runFacade("update", ["--apply"], { repoRoot: ${JSON.stringify(f.clone)}, env: process.env });`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: f.clone, env: f.env, encoding: "utf8" });
  assert.match(r.stdout, /fast-forwarded to origin\/master/, r.stdout + r.stderr);
  assert.equal(f.head(), target);
  assertSwapped(f, ["new entry"]);
});

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log(failed ? `entry swap: ${failed} failed` : "PASS entry swap");
process.exitCode = failed ? 1 : 0;
