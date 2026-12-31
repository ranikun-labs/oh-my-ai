#!/usr/bin/env node
// RPL-481: 실제 진입점(oh-my-ai.mjs hook <runtime> SessionStart)이 시작 종류(source)를 자동 갱신에 넘기는지 본다.
// 갱신 규칙 자체(경쟁·복원·미룸 등)는 test-session-start-auto-update-fixtures.mjs 가 덮는다. 여기서는 연결만 본다.
// 임시 HOME 과 로컬 bare 저장소만 쓴다. 정식 주소로 가는 fetch 는 PATH 의 git 대체본이 로컬 저장소로 돌린다.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-source-wiring."));
const CANONICAL_ORIGIN = "https://github.com/ranikun-labs/oh-my-ai.git";
const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd, ...args) {
  const result = spawnSync(REAL_GIT, args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

// 지금 작업 트리를 설치본 버전으로 삼는다.
const seed = path.join(tempRoot, "seed");
fs.cpSync(repoRoot, seed, {
  recursive: true,
  verbatimSymlinks: true,
  // 최상위 .oh-my-ai 는 다른 시험이 만들고 지우는 실행 상태라 복사하면 ENOENT 가 난다. 하위의 같은 이름 폴더는 그대로 복사한다.
  filter: (src) => {
    const parts = path.relative(repoRoot, src).split(path.sep);
    return !parts.some((part) => part === ".git" || part === "node_modules") && parts[0] !== ".oh-my-ai";
  },
});
git(tempRoot, "init", "-q", "-b", "master", seed);
git(seed, "add", "-f", "-A");
git(seed, "commit", "-q", "-m", "installed");

// 관리 기록이 있는 고정(detached) 설치본과, 그보다 한 커밋 앞선 원격.
function installedFixture(label, change = () => {}) {
  const root = path.join(tempRoot, label);
  const [author, remote, clone, home, bin] = ["author", "remote.git", "clone", "home", "bin"].map((name) => path.join(root, name));
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(bin);
  git(root, "clone", "-q", seed, author);
  git(root, "clone", "-q", seed, clone);
  change(author);
  git(author, "commit", "-q", "-a", "--allow-empty", "-m", "upgrade");
  git(root, "clone", "-q", "--bare", author, remote);
  git(clone, "checkout", "-q", "--detach");
  git(clone, "config", "remote.origin.url", CANONICAL_ORIGIN);
  fs.symlinkSync(path.join(clone, "claude", "CLAUDE.md"), path.join(home, ".claude", "CLAUDE.md"));
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{\"mine\":true}\n");
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1" = fetch ]; then
  for arg do
    shift
    [ "$arg" = '${CANONICAL_ORIGIN}' ] && arg='file://${remote}'
    set -- "$@" "$arg"
  done
fi
exec '${REAL_GIT}' "$@"
`, { mode: 0o755 });
  // 이 시험을 돌리는 컴퓨터의 다른 세션에 영향받지 않게, 훅을 띄운 세션 하나만 보이게 한다.
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh
echo "$PPID 990001 ${process.getuid()} S node hook"
echo "990001 1 ${process.getuid()} S claude"
`, { mode: 0o755 });
  const stateDir = path.join(root, "state", "oh-my-ai");
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    XDG_STATE_HOME: path.dirname(stateDir),
    OH_MY_AI_AUTO_UPDATE: "1",
  };
  const f = { clone, home, remote, stateDir, env, target: git(author, "rev-parse", "HEAD") };
  const recorded = spawnSync(process.execPath, [path.join(clone, "scripts/lib/session-start-auto-update.mjs"), "record-managed-head"], { env, encoding: "utf8" });
  assert.match(recorded.stdout, /^managed-head recorded/, recorded.stderr);
  return f;
}

const head = (f) => git(f.clone, "rev-parse", "HEAD");
const lock = (f) => path.join(f.stateDir, "auto-update.lock");
const state = (f) => JSON.parse(fs.readFileSync(path.join(f.stateDir, "auto-update-state.json"), "utf8"));
const log = (f) => fs.readFileSync(path.join(f.stateDir, "auto-update-install.log"), "utf8");

function tree(root, keep = () => true) {
  return fs.readdirSync(root, { recursive: true }).filter(keep).sort().map((name) => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    return [name, stat.isSymbolicLink() ? fs.readlinkSync(file) : stat.isFile() ? fs.readFileSync(file, "base64") : "dir"];
  });
}
// HEAD, 받은 원격 버전, HOME 의 링크·설정, 자동 갱신 상태 파일(시도 시각·잠금 포함).
const everything = (f) => [
  head(f),
  git(f.clone, "rev-parse", "refs/remotes/origin/master"),
  tree(f.home),
  tree(f.stateDir, (name) => name.startsWith("auto-update") && name !== NOTICE),
];
// 하루 1회 안내를 위한 시각 기록. 갱신 판단에는 쓰지 않는다. 재개된 세션이 쓸 수 있는 것은 이 파일의 안내 시각뿐이다.
const NOTICE = "auto-update-skip-notice";
function assertOnlyNoticeTimes(f) {
  const file = path.join(f.stateDir, NOTICE);
  const notice = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  for (const [key, value] of Object.entries(notice)) {
    assert.ok(["resume", "resume-newer"].includes(key) && Number.isInteger(value), `a resumed session may only write its notice time, not ${key}`);
  }
}

function sessionStart(f, runtime, input, env = f.env) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(f.clone, "scripts", "oh-my-ai.mjs"), "hook", runtime, "SessionStart"], {
    cwd: f.home, env, encoding: "utf8", timeout: 20000, input: typeof input === "string" ? input : JSON.stringify(input),
  });
  assert.equal(result.status, 0, result.stderr);
  return { stdout: result.stdout, message: result.stdout ? JSON.parse(result.stdout).systemMessage ?? "" : "", ms: Date.now() - started };
}

// 끝나지 않으면 느린 것인지 멈춘 것인지 가릴 수 있게 상태·잠금·살아 있는 프로세스·단계별 시각이 든 로그를 남긴다.
function diagnose(f) {
  const read = (name) => {
    try {
      return fs.readFileSync(path.join(f.stateDir, name), "utf8");
    } catch (error) {
      return `(${error.code})`;
    }
  };
  const processes = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,stat=,etime=,args="], { encoding: "utf8" }).stdout || "";
  return [
    `now: ${new Date().toISOString()}`,
    `state: ${read("auto-update-state.json").replace(/\s+/g, " ")}`,
    `lock: ${read("auto-update.lock")}`,
    `processes:\n${processes.split("\n").filter((line) => line.includes(tempRoot)).join("\n")}`,
    // CI 는 마지막 60줄만 보여 준다. 실패 이유까지 보이게 상태는 한 줄로, 로그는 단계별 시각과 마지막 출력만 남긴다.
    `install log steps:\n${read("auto-update-install.log").split("\n").filter((line) => line.startsWith("[20")).join("\n")}`,
    `install log tail:\n${read("auto-update-install.log").split("\n").slice(-15).join("\n")}`,
  ].join("\n");
}

// 속도는 컴퓨터마다 다르다(시험 설치·실제 설치·doctor 두 번). 그래서 짧은 고정 시간이 아니라 살아 있는지로 판정한다.
// 잠금을 남기고 죽었으면 바로 실패하고, 살아 있으면 CI 의 파일당 제한(300초) 전까지만 기다린다.
const DEADLINE = Date.now() + 240 * 1000;
function waitForBackground(f) {
  const marker = path.join(path.basename(tempRoot), path.basename(path.dirname(f.clone)), "clone");
  const alive = () => {
    const ps = spawnSync("ps", ["-axww", "-o", "stat=,args="], { encoding: "utf8" });
    assert.equal(ps.status, 0, "ps must work to watch the background update");
    return ps.stdout.split("\n").some((line) => !line.startsWith("Z") && line.includes(" apply-update ") && line.includes(marker));
  };
  const started = Date.now();
  while (fs.existsSync(lock(f))) {
    // 잠금을 풀고 막 끝난 경우와 구분하려고, 프로세스가 없으면 잠금을 한 번 더 본다.
    if (!alive() && fs.existsSync(lock(f))) assert.fail(`the background update died and left its lock\n${diagnose(f)}`);
    if (Date.now() > DEADLINE) assert.fail(`the background update is still running after ${Date.now() - started}ms\n${diagnose(f)}`);
    spawnSync("sleep", ["0.2"]);
  }
  return Date.now() - started;
}

const event = (source) => ({ hook_event_name: "SessionStart", session_id: "wiring", source });

function test(name, fn) {
  const started = Date.now();
  const detail = fn();
  console.log(`PASS ${name} (${Date.now() - started}ms${detail ? `, ${detail}` : ""})`);
}

try {
  test("claude: only startup updates; every other source changes nothing", () => {
    const f = installedFixture("claude");
    const before = everything(f);
    const inputs = [
      event(undefined), event("resume"), event("clear"), event("compact"), event("fork"),
      event("Startup"), event("startup "), event(""), event(null), event(["startup"]), event({ startup: true }),
      { ...event(undefined), nested: { source: "startup" } }, "", "source=startup", "[\"startup\"]",
    ];
    for (const input of inputs) {
      const { message } = sessionStart(f, "claude", input);
      assert.doesNotMatch(message, /갱신 준비/, JSON.stringify(input));
      assert.deepEqual(everything(f), before, `${JSON.stringify(input)}: nothing may change`);
      assertOnlyNoticeTimes(f);
    }

    // 갱신을 끈 세션의 출력에 안내 한 줄만 더해져야 한다.
    const plain = sessionStart(f, "claude", event("startup"), { ...f.env, OH_MY_AI_AUTO_UPDATE: "" });
    assert.deepEqual(everything(f), before, "opted out: startup changes nothing");
    const out = sessionStart(f, "claude", event("startup"));
    const note = out.message.split("\n").find((line) => line.includes("갱신 준비"));
    assert.ok(note, `startup must start the update: ${out.stdout}`);
    const withoutNote = JSON.parse(out.stdout);
    withoutNote.systemMessage = out.message.split("\n").filter((line) => line !== note).join("\n") || undefined;
    assert.deepEqual(JSON.parse(JSON.stringify(withoutNote)), plain.stdout ? JSON.parse(plain.stdout) : {});

    const background = waitForBackground(f);
    assert.equal(state(f).install_status, "succeeded", log(f));
    assert.equal(head(f), f.target);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, ".claude", "settings.json"), "utf8")).mine, true);
    return `startup hook ${out.ms}ms, opted out ${plain.ms}ms, background ${background}ms`;
  });

  test("codex: startup uses the installed CLI and preserves personal Claude instructions", () => {
    const f = installedFixture("codex-cli-only");
    const instructions = path.join(f.home, ".claude", "CLAUDE.md");
    fs.unlinkSync(instructions);
    fs.writeFileSync(instructions, "personal instructions\n");
    const bin = path.join(f.home, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(path.join(f.clone, "scripts", "oh-my-ai.mjs"), path.join(bin, "oh-my-ai"));
    assert.match(sessionStart(f, "codex", event("startup")).message, /갱신 준비/);
    waitForBackground(f);
    assert.equal(state(f).install_status, "succeeded", log(f));
    assert.equal(head(f), f.target);
    assert.equal(fs.readFileSync(instructions, "utf8"), "personal instructions\n");
  });

  test("codex: startup is passed through, other sources are not; a version that fails its trial is not applied", () => {
    const f = installedFixture("codex", (author) => fs.writeFileSync(path.join(author, "setup.sh"), "#!/bin/bash\nexit 1\n"));
    const before = everything(f);
    for (const source of [undefined, "resume", "clear", "compact", "fork", "unknown"]) {
      sessionStart(f, "codex", event(source));
      assert.deepEqual(everything(f), before, `${source}: nothing may change`);
      assertOnlyNoticeTimes(f);
    }
    assert.match(sessionStart(f, "codex", event("startup")).message, /갱신 준비/);
    waitForBackground(f);
    assert.equal(state(f).install_status, "failed", log(f));
    assert.deepEqual([head(f), tree(f.home)], [before[0], before[2]], "HEAD, links and settings are kept");
  });

  test("an update error never blocks the session start", () => {
    const f = installedFixture("offline");
    // 설치가 이미 확정된 상태. 미확정이면 원격이 없어도 지금 버전을 다시 설치한다(모듈의 기존 동작).
    fs.writeFileSync(path.join(f.stateDir, "auto-update-state.json"), JSON.stringify({ ...state(f), install_status: "succeeded", installed_sha: head(f) }));
    const before = [head(f), tree(f.home)];
    fs.rmSync(f.remote, { recursive: true });
    sessionStart(f, "claude", event("startup"));
    assert.ok(fs.existsSync(path.join(f.stateDir, "auto-update-last-attempt")), "the update was attempted");
    assert.deepEqual([head(f), tree(f.home)], before);
    assert.equal(fs.existsSync(lock(f)), false);
  });
  console.log("PASS session-start source wiring");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
}
