#!/usr/bin/env node
// RPL-389: Owner 질문 박스 결정이 결정 로그에 기록될 때까지 훅이 알리는 대기 큐 테스트.
// 모든 상태는 임시 디렉터리(OH_MY_AI_STATE_ROOT, HOME)에만 쓴다. 실제 ~/.claude·실제 state를 건드리지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "scripts", "oh-my-ai.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "decision-queue-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

const stateRoot = path.join(tmp, "state");
fs.mkdirSync(stateRoot, { mode: 0o700 });
fs.chmodSync(stateRoot, 0o700);
const homeDir = path.join(tmp, "home");
fs.mkdirSync(homeDir, { mode: 0o700 });

const baseEnv = {
  ...process.env,
  OH_MY_AI_STATE_ROOT: stateRoot,
  HOME: homeDir,
  CLAUDE_CODE_SESSION_ID: "",
};

const repo = path.join(tmp, "product");
fs.mkdirSync(repo);
git(repo, ["init", "-q"]);
fs.writeFileSync(path.join(repo, "README.md"), "x\n");
git(repo, ["add", "README.md"]);
commit(repo, "chore: init");

const plainDir = path.join(tmp, "plain");
fs.mkdirSync(plainDir);

let failed = 0;
const cases = [];
const ok = (name, fn) => cases.push([name, fn]);

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function commit(cwd, message) {
  git(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", message]);
}

function runHook(event, payload, cwd = repo) {
  const r = spawnSync(process.execPath, [cli, "hook", "claude", event], {
    input: JSON.stringify({ hook_event_name: event, cwd, ...payload }),
    encoding: "utf8",
    env: baseEnv,
    cwd,
  });
  return r;
}

function listDecisions(cwd = repo) {
  const r = spawnSync(process.execPath, [cli, "decisions", "list", "--json"], {
    encoding: "utf8",
    env: baseEnv,
    cwd,
  });
  assert.equal(r.status, 0, `decisions list failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

function askPost(question, header, label, cwd = repo) {
  return runHook("PostToolUse", {
    tool_name: "AskUserQuestion",
    tool_input: {
      questions: [{
        question,
        header,
        multiSelect: false,
        options: [{ label: "A안", description: "설명" }, { label: "B안", description: "설명" }],
      }],
    },
    tool_response: { questions: [], answers: { [question]: label } },
  }, cwd);
}

function bashPost(command, cwd = repo, { stdout = "", stderr = "" } = {}) {
  return runHook("PostToolUse", {
    tool_name: "Bash",
    tool_input: { command },
    tool_response: { stdout, stderr, interrupted: false },
  }, cwd);
}

// 실제 git commit 성공 출력("[branch sha] 제목")을 흉내 낸다. 훅은 이 줄로 새 커밋을 확인한다.
function commitPost(message, cwd = repo) {
  const sha = git(cwd, ["rev-parse", "--short", "HEAD"]).trim();
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  return bashPost(`git commit -m "${message}"`, cwd, { stdout: `[${branch} ${sha}] ${message}\n` });
}

// 커밋 시각은 초 단위라 같은 초 안의 기록은 비우기 대상으로 보지 않는다. 테스트는 시각 차이를 1.1초 만든다.
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 테스트 순서는 상태를 공유하므로 순차 실행한다.
const QUESTION = "RPL-389 결정 로그 훅 범위를 어떻게 할까요?";

ok("DQ-001 AskUserQuestion 답 1건이면 대기 1", () => {
  const r = askPost(QUESTION, "범위", "A안");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 1);
});

ok("DQ-002 같은 질문·같은 답을 다시 받아도 대기 1", () => {
  askPost(QUESTION, "범위", "A안");
  const list = listDecisions();
  assert.equal(list.count, 1);
  assert.deepEqual(list.headers, ["범위"]);
});

ok("DQ-003 저장된 파일에 질문 전문·긴 꼬리·비밀값 형태가 없다", () => {
  const longQuestion = `${"가".repeat(130)}FULLQUESTIONTAILMARKER 비밀번호는 sk-ABCDEF1234567890abcdef 입니다`;
  askPost(longQuestion, "긴질문", "B안");
  askPost(`${"나".repeat(130)}PLAINTAILMARKER`, "평문꼬리", "A안");
  const file = findPendingFile();
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes("FULLQUESTIONTAILMARKER"), "long question tail leaked");
  assert.ok(!text.includes("PLAINTAILMARKER"), "plain long question tail leaked (120-char cap not applied)");
  assert.ok(!text.includes("sk-ABCDEF1234567890abcdef"), "secret-like value leaked");
  const parsed = JSON.parse(text);
  for (const item of parsed.items) assert.ok(item.summary.length <= 120, "summary over 120 chars");
});

ok("DQ-004 UserPromptSubmit는 대기가 있으면 advisory 문구를 알린다(막지 않음)", () => {
  const r = runHook("UserPromptSubmit", { prompt: "오늘 할 일 정리해줘" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /기록 안 된 Owner 결정 \d+개/);
  assert.match(r.stdout, /범위/);
});

ok("DQ-005 Stop도 대기가 있으면 알리고 decision:block을 내지 않는다", () => {
  const r = runHook("Stop", { stop_hook_active: false, transcript_path: "" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /기록 안 된 Owner 결정 \d+개/);
  assert.doesNotMatch(r.stdout, /"decision"\s*:\s*"block"/);
});

ok("DQ-006 일반 프롬프트 오탐 없음: 대기 0이면 알림 없음", () => {
  const clear = spawnSync(process.execPath, [cli, "decisions", "clear"], { encoding: "utf8", env: baseEnv, cwd: repo });
  assert.equal(clear.status, 0, clear.stderr);
  assert.equal(listDecisions().count, 0);
  const r = runHook("UserPromptSubmit", { prompt: "오늘 할 일 정리해줘" });
  assert.doesNotMatch(r.stdout, /기록 안 된 Owner 결정/);
});

ok("DQ-007 다른 파일만 담은 커밋이면 대기 그대로", () => {
  askPost(QUESTION, "범위", "A안");
  fs.writeFileSync(path.join(repo, "other.md"), "o\n");
  git(repo, ["add", "other.md"]);
  commit(repo, "docs: other");
  const r = commitPost("docs: other");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 1);
});

ok("DQ-008 decision-log.md를 포함한 커밋이면 대기 0", () => {
  fs.mkdirSync(path.join(repo, "docs", "decisions"), { recursive: true });
  fs.writeFileSync(path.join(repo, "docs", "decisions", "decision-log.md"), "- 2026-12-08 결정\n");
  git(repo, ["add", "docs/decisions/decision-log.md"]);
  sleepMs(1100);
  commit(repo, "docs: 결정 로그 기록");
  const r = commitPost("docs: 결정 로그 기록");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 0);
});

ok("DQ-009 판정이 애매한 명령(cd 포함)이면 비우지 않는다", () => {
  askPost(QUESTION, "범위", "A안");
  const r = bashPost(`cd ${repo} && git commit -m "docs: 결정 로그 기록"`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 1);
});

ok("DQ-010 무관한 Bash 명령은 대기를 바꾸지 않는다", () => {
  const r = bashPost("ls -la");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 1);
});

ok("DQ-011 Git 저장소 밖에서는 상태를 만들지 않고 실패하지 않는다", () => {
  const r = askPost(QUESTION, "범위", "A안", plainDir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(stateRoot)), true);
});

ok("DQ-012 수동 clear 명령이 대기를 비운다", () => {
  const clear = spawnSync(process.execPath, [cli, "decisions", "clear"], { encoding: "utf8", env: baseEnv, cwd: repo });
  assert.equal(clear.status, 0, clear.stderr);
  assert.equal(listDecisions().count, 0);
});

ok("DQ-013 push 범위(upstream 기준)에 decision-log.md가 있고 기록이 push 이전이면 대기 0", () => {
  const remote = path.join(tmp, "remote.git");
  git(tmp, ["init", "-q", "--bare", remote]);
  git(repo, ["checkout", "-q", "-b", "feature/rpl-389-push"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-q", "-u", "origin", "HEAD"]);
  fs.writeFileSync(path.join(repo, "docs-a.md"), "a\n");
  git(repo, ["add", "docs-a.md"]);
  commit(repo, "docs: a");
  git(repo, ["push", "-q", "origin", "HEAD"]);
  askPost(QUESTION, "푸시범위", "A안");
  assert.equal(listDecisions().count, 1);
  sleepMs(1100);
  fs.writeFileSync(path.join(repo, "decision-log.md"), "- 결정\n");
  git(repo, ["add", "decision-log.md"]);
  commit(repo, "docs: 결정 로그");
  git(repo, ["push", "-q", "origin", "HEAD"]);
  const r = bashPost("git push -q origin HEAD");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 0);
});

ok("DQ-014 push 대상이 다른 refspec이면 대기 그대로", () => {
  askPost(QUESTION, "푸시범위", "A안");
  const r = bashPost("git push origin HEAD:other-branch");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 1);
  spawnSync(process.execPath, [cli, "decisions", "clear"], { encoding: "utf8", env: baseEnv, cwd: repo });
});

ok("DQ-015 F1 재현: 결정 로그 커밋 뒤에 기록한 결정은 실패한 무관 커밋으로 지워지지 않는다", () => {
  fs.writeFileSync(path.join(repo, "decision-log.md"), "- 결정 2\n");
  git(repo, ["add", "decision-log.md"]);
  commit(repo, "docs: 결정 로그 2");
  askPost("RPL-389 D2 범위?", "D2", "A안");
  askPost("RPL-389 D3 범위?", "D3", "B안");
  assert.equal(listDecisions().count, 2);
  const r = bashPost("git commit -m unrelated", repo, { stdout: "On branch feature/rpl-389-push\nnothing to commit, working tree clean\n" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 2);
});

ok("DQ-016 push가 거부되면(rejected) upstream 기록이 있어도 대기를 비우지 않는다", () => {
  const r = bashPost("git push origin HEAD", repo, { stderr: " ! [rejected]        HEAD -> feature/rpl-389-push (non-fast-forward)\nerror: failed to push some refs" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 2);
  spawnSync(process.execPath, [cli, "decisions", "clear"], { encoding: "utf8", env: baseEnv, cwd: repo });
});

ok("DQ-017 여러 개를 고른 답 \"A안, B안\"은 두 라벨로 나뉜다", () => {
  askPost(QUESTION, "복수", "A안, B안");
  const list = listDecisions();
  assert.equal(list.count, 2);
  assert.deepEqual(list.items.map(item => item.answer_label).sort(), ["A안", "B안"]);
  spawnSync(process.execPath, [cli, "decisions", "clear"], { encoding: "utf8", env: baseEnv, cwd: repo });
});

ok("DQ-018 선택 라벨에 비밀값 형태가 있으면 라벨을 저장하지 않는다", () => {
  runHook("PostToolUse", {
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "키를 어떻게 할까요?", header: "키", options: [{ label: "sk-ABCDEF1234567890xyz" }, { label: "다른 안" }] }] },
    tool_response: { answers: { "키를 어떻게 할까요?": "sk-ABCDEF1234567890xyz" } },
  });
  const text = fs.readFileSync(findPendingFile(), "utf8");
  assert.ok(!text.includes("sk-ABCDEF1234567890xyz"), "secret-like label leaked");
  assert.equal(listDecisions().count, 1);
});

ok("DQ-019 decision-log 커밋 뒤 다른 파일만 amend하면 기록 안 된 결정을 비우지 않는다", () => {
  spawnSync(process.execPath, [cli, "decisions", "clear"], { encoding: "utf8", env: baseEnv, cwd: repo });
  fs.writeFileSync(path.join(repo, "decision-log.md"), "- 결정 3\n");
  git(repo, ["add", "decision-log.md"]);
  sleepMs(1100);
  commit(repo, "docs: 결정 로그 3");
  askPost("RPL-389 D2 amend 범위?", "D2", "A안");
  assert.equal(listDecisions().count, 1);
  sleepMs(1100);
  fs.writeFileSync(path.join(repo, "other.md"), "o2\n");
  git(repo, ["add", "other.md"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--amend", "--no-edit"]);
  const sha = git(repo, ["rev-parse", "--short", "HEAD"]).trim();
  const branch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const r = bashPost("git commit --amend --no-edit", repo, { stdout: `[${branch} ${sha}] docs: 결정 로그 3\n` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listDecisions().count, 1, "amend that did not write decision-log.md cleared the queue");
});

function findPendingFile() {
  const hits = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else if (name === "pending.json" && full.includes(`${path.sep}decisions${path.sep}`)) hits.push(full);
    }
  };
  walk(stateRoot);
  assert.equal(hits.length, 1, `expected one decisions/pending.json, got ${hits.length}`);
  return hits[0];
}

for (const [name, fn] of cases) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n  ${error.message.split("\n")[0]}`);
  }
}

if (failed > 0) {
  console.error(`${failed} owner decision queue test(s) failed`);
  process.exit(1);
}
console.log(`owner decision queue tests passed (${cases.length})`);
