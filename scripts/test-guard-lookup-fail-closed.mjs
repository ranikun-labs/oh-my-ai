#!/usr/bin/env node
// RPL-520: 판정 중 git 조회가 답을 주지 못하면 push 가드와 Jira 가드가 허용하지 않는지 본다. 정상 조회의 판정은 그대로여야 한다.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluatePushGuard } from "./lib/push-guard.mjs";
import { evaluatePreToolUse, isJiraTrackingOptedIn, OPT_IN_MARKER, resolveGuardContext } from "./lib/jira-tracking-guard.mjs";

const top = mkdtempSync(path.join(os.tmpdir(), "rpl520-"));
const saved = { ...process.env };
const realNow = Date.now;
let failures = 0;
const check = (label, ok, seen) => { if (!ok) { failures += 1; console.error(`실패: ${label} (관측: ${seen})`); } };

// 사용자 전역 설정이 결과를 바꾸지 않게 빈 설정을 쓴다.
const globalConfig = path.join(top, "gitconfig");
writeFileSync(globalConfig, "[user]\n\tname = t\n\temail = t@example.invalid\n");
Object.assign(process.env, { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" });
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "CLAUDE_CODE_REMOTE"]) delete process.env[name];

const repo = path.join(top, "repo");
const git = (dir, ...args) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
};
const initRepo = (dir) => { mkdirSync(dir); git(dir, "init", "-q", "-b", "feat/RPL-520-x"); git(dir, "commit", "-q", "--allow-empty", "-m", "RPL-520"); };

// 가짜 git 하나만 있는 PATH. body가 null이면 git이 없는 PATH다.
let count = 0;
const fakePath = (body, mode = 0o755) => {
  const dir = path.join(top, `bin${count += 1}`);
  mkdirSync(dir);
  if (body !== null) { writeFileSync(path.join(dir, "git"), `#!/bin/sh\n${body}\n`); chmodSync(path.join(dir, "git"), mode); }
  return dir;
};
const withPath = (dir, run) => { process.env.PATH = dir; try { return run(); } finally { process.env.PATH = saved.PATH; } };

const event = (command, cwd) => ({ tool_name: "Bash", cwd, tool_input: { command } });
const push = (command, cwd = repo) => evaluatePushGuard(event(command, cwd))?.hookSpecificOutput;
const jira = (command, cwd = repo) => evaluatePreToolUse(event(command, cwd), { cloud: false })?.hookSpecificOutput;
const guards = [["push 가드", push], ["Jira 가드", jira]];
const decision = (out) => out?.permissionDecision ?? "allow";
const show = (out) => `${decision(out)}: ${out?.permissionDecisionReason ?? "이유 없음"}`;

try {
  initRepo(repo);
  git(repo, "config", "alias.up", "push --force");
  git(repo, "config", "alias.st", "status");
  // 1. 답을 주지 못한 조회: 별칭일 수 있는 명령은 거부하고, 이유에 오류 코드나 신호를 적는다.
  const sleep = spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim();
  const faults = [
    ["신호로 끝남", fakePath("kill -9 $$"), "SIGKILL"],
    ["실행할 수 없는 git", fakePath("exit 0", 0o644), "EACCES"],
    ["git이 없음", fakePath(null), "ENOENT"],
    ["알 수 없는 종료 상태", fakePath("exit 3"), "exit 3"],
    ["원인 모를 치명 오류", fakePath("echo 'fatal: out of memory' >&2; exit 128"), "exit 128"],
    ["감싼 프로그램이 신호로 끝남", fakePath("exit 137"), "exit 137"],
  ];
  for (const [label, dir, code] of faults) {
    for (const [name, guard] of guards) {
      const out = withPath(dir, () => guard("git up origin feat/x"));
      check(`${label}, ${name}: 거부`, decision(out) === "deny", show(out));
      check(`${label}, ${name}: 이유에 ${code}`, out?.permissionDecisionReason?.includes(`(${code})`), show(out));
      check(`${label}, ${name}: 이유에 명령 글자 없음`, !out?.permissionDecisionReason?.includes("feat/x"), show(out));
      // 내장 명령은 조회하지 않으므로 git 조회가 실패해도 그대로 허용한다.
      for (const c of ["git status", "git log -1", "git add a && git commit -m x", "ls"]) {
        const plain = withPath(dir, () => guard(c));
        check(`${label}, ${name}: 허용 ${c}`, decision(plain) === "allow", show(plain));
      }
    }
  }
  // 2. 제한 시간: 시스템 시각이 바뀌어도 답 없는 조회는 거부하고, 정상 조회는 시각 때문에 거부하지 않는다.
  const slow = fakePath(`exec ${sleep} 10`);
  const withClock = (at, run) => { let calls = 0; Date.now = () => at(calls += 1); try { return run(); } finally { Date.now = realNow; } };
  const start = realNow();
  for (const [name, guard] of guards) {
    const t = performance.now();
    const out = withPath(slow, () => guard("git up origin feat/x"));
    check(`시간 초과, ${name}: 거부`, decision(out) === "deny", show(out));
    check(`시간 초과, ${name}: 크기만 탓하지 않음`, /git 조회|git 응답/u.test(out?.permissionDecisionReason), show(out));
    check(`시간 초과, ${name}: 3초 안`, performance.now() - t < 3000, `${Math.round(performance.now() - t)}ms`);
    const limit = guard === push ? 1500 : 2200;
    const back = withClock((n) => (n === 2 ? start + limit - 100 : start), () => withPath(slow, () => guard("git up origin feat/x")));
    check(`시각이 뒤로 감, ${name}: 거부`, decision(back) === "deny", show(back));
    const ahead = withClock((n) => start + n * 3600000, () => guard("git st"));
    check(`시각이 앞으로 감, ${name}: 정상 조회 허용`, decision(ahead) === "allow", show(ahead));
  }
  // 3. 정상 조회의 판정은 그대로다.
  for (const [name, guard] of guards) {
    for (const c of ["git push -u origin feat/RPL-520-x", "git push origin HEAD:feat/RPL-520-x", "git status", "git log -1", "git unset-name", "git st", `git -C ${top}/none unset-name`, `git -C ${top}/none push origin feat/RPL-520-x`]) {
      const out = guard(c);
      check(`정상, ${name}: 허용 ${c}`, decision(out) === "allow", show(out));
    }
    for (const cwd of [top, path.join(top, "none"), globalConfig]) for (const c of ["git unset-name", "git status"]) {
      const out = guard(c, cwd);
      check(`저장소 아닌 위치, ${name}: 허용 ${c}`, decision(out) === "allow", show(out));
    }
  }
  check("push 별칭은 거부", decision(push("git up origin feat/x")) === "deny", "allow");
  // 4. 저장소 설정을 읽을 수 없거나 폴더가 아직 없어도 사용자 전역 별칭은 본다. 전역 설정이 깨지면 별칭일 수 있어 거부한다.
  const broken = path.join(top, "broken");
  initRepo(broken);
  writeFileSync(path.join(broken, ".git", "config"), "[broken\n");
  const stale = path.join(top, "stale");
  mkdirSync(stale);
  writeFileSync(path.join(stale, ".git"), `gitdir: ${top}/removed\n`);
  for (const dir of [broken, stale]) {
    const out = push("git unset-name", dir);
    check(`읽을 수 없는 저장소: 모르는 이름 허용 ${path.basename(dir)}`, decision(out) === "allow", show(out));
  }
  git(top, "config", "--global", "alias.gup", "push --force");
  for (const dir of [broken, stale, path.join(top, "none"), globalConfig]) {
    const out = push(`git -C ${dir} gup origin feat/x`);
    check(`전역 push 별칭: 거부 ${path.basename(dir)}`, decision(out) === "deny", show(out));
  }
  const badConfig = path.join(top, "badconfig");
  writeFileSync(badConfig, "[broken\n");
  process.env.GIT_CONFIG_GLOBAL = badConfig;
  for (const [name, guard] of guards) {
    const out = guard("git unset-name");
    check(`깨진 전역 설정, ${name}: 거부`, decision(out) === "deny" && out.permissionDecisionReason.includes("(exit 128)"), show(out));
    const absent = guard("git unset-name", path.join(top, "none"));
    check(`깨진 전역 설정, 없는 폴더, ${name}: 거부`, decision(absent) === "deny", show(absent));
    check(`깨진 전역 설정, ${name}: 내장 명령 허용`, decision(guard("git status")) === "allow", "deny");
  }
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  // 저장소를 쓸 수 있는지는 git이 내는 글이 아니라 종료 상태로 가른다(글은 git 버전마다 다르다).
  const byState = [
    ["저장소는 되는데 설정만 못 읽음", fakePath('case "$*" in *rev-parse*) exit 0 ;; *-C*) echo "fatal: bad config" >&2; exit 128 ;; esac; exit 1'), "deny"],
    ["저장소 확인이 신호로 끝남", fakePath('case "$*" in *rev-parse*) exit 137 ;; *-C*) echo "fatal: bad config" >&2; exit 128 ;; esac; exit 1'), "deny"],
    ["처음 보는 글로 저장소를 못 쓴다고 함", fakePath('case "$*" in *-C*) echo "fatal: unfamiliar" >&2; exit 128 ;; esac; exit 1'), "allow"],
    ["모든 조회가 128", fakePath("exit 128"), "deny"],
  ];
  for (const [label, dir, want] of byState) for (const [name, guard] of guards) {
    const out = withPath(dir, () => guard("git unset-name"));
    check(`${label}, ${name}: ${want}`, decision(out) === want, show(out));
  }
  // 5. 판정 밖의 조회(Jira 생성 검사, pre-push 훅): 답이 없으면 관리 대상으로 본다.
  const killed = faults[0][1];
  const outside = path.join(top, "outside");
  mkdirSync(outside);
  process.env.GIT_DIR = path.join(repo, ".git");
  check("판정 밖 조회 실패: 관리 대상", withPath(killed, () => isJiraTrackingOptedIn(outside)) === true, false);
  delete process.env.GIT_DIR;
  const context = (cwd) => resolveGuardContext({ cwd, gitDir: null, workTree: null }, {}).optedIn;
  check("저장소 조회 실패: 관리 대상", withPath(killed, () => context(repo)) === true, false);
  check("표시 없는 저장소: 관리 대상 아님", context(repo) === false && context(path.join(top, "none")) === false, true);
  // 저장소를 따로 지정한 호출은 그 저장소를 읽지 못하면 관리 대상으로 본다.
  const pointed = { cwd: outside, gitDir: path.join(repo, ".git"), workTree: null };
  for (const code of [128, 137]) {
    const dir = fakePath(`exit ${code}`);
    check(`지정한 저장소 조회 실패 ${code}: 관리 대상`, withPath(dir, () => resolveGuardContext(pointed, {}).optedIn) === true, false);
    const out = withPath(dir, () => jira(`git --git-dir=${pointed.gitDir} push origin feat/no-key`, outside));
    check(`지정한 저장소 조회 실패 ${code}: 키 없는 push 거부`, decision(out) === "deny", show(out));
  }
  check("지정하지 않은 저장소 조회 실패 137: 관리 대상", withPath(fakePath("exit 137"), () => context(outside)) === true, false);
  check("지정한 저장소를 읽음: 관리 대상 아님", resolveGuardContext(pointed, {}).optedIn === false, true);
  check("저장소 아닌 폴더: 관리 대상 아님", context(outside) === false, true);
  // 6. 이름이 맞는 관리 대상 저장소의 원격을 읽지 못하면 그 저장소의 규칙을 적용한다.
  const managed = path.join(top, "managed");
  initRepo(managed);
  mkdirSync(path.dirname(path.join(managed, OPT_IN_MARKER)), { recursive: true });
  writeFileSync(path.join(managed, OPT_IN_MARKER), "");
  git(managed, "remote", "add", "origin", "https://github.com/example/managed.git");
  const create = (slug) => jira(`gh pr create -R ${slug} --title "x" --head feat/x`);
  check("형제 저장소: 거부", decision(create("example/managed")) === "deny", show(create("example/managed")));
  const beside = path.join(top, "beside");
  mkdirSync(beside);
  initRepo(path.join(beside, "repo"));
  git(managed, "worktree", "add", "-q", "--detach", path.join(beside, "tree"));
  mkdirSync(path.dirname(path.join(beside, "tree", OPT_IN_MARKER)), { recursive: true });
  writeFileSync(path.join(beside, "tree", OPT_IN_MARKER), "");
  const unreadable = (url) => writeFileSync(path.join(managed, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n[broken\n`);
  for (const name of ["managed-tools", "managed.tools", "managed2"]) {
    unreadable(`https://github.com/example/${name}.git`);
    check(`이름이 더 긴 저장소 ${name}: 허용`, decision(create("example/managed")) === "allow", show(create("example/managed")));
  }
  for (const url of ["https://github.com/example/managed", "git@github.com:example/managed.git", "https://github.com/Example/Managed/"]) {
    unreadable(url);
    check(`원격을 읽지 못한 형제 저장소 ${url}: 거부`, decision(create("example/managed")) === "deny", show(create("example/managed")));
  }
  unreadable("https://github.com/example/managed.git");
  const fromTree = jira('gh pr create -R example/managed --title "x" --head feat/x', path.join(beside, "repo"));
  check("원격을 읽지 못한 형제 작업 폴더(worktree): 거부", decision(fromTree) === "deny", show(fromTree));
  check("원격을 읽지 못한 형제 저장소: 거부", decision(create("example/managed")) === "deny", show(create("example/managed")));
  check("다른 저장소 PR: 허용", decision(create("example/other")) === "allow", show(create("example/other")));
} finally {
  Date.now = realNow;
  process.env.PATH = saved.PATH;
  rmSync(top, { recursive: true, force: true });
}
if (failures) { console.error(`guard-lookup-fail-closed: ${failures}건 실패`); process.exit(1); }
console.log("guard-lookup-fail-closed: PASS");
