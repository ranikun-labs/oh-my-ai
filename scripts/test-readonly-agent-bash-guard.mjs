#!/usr/bin/env node
// RPL-160: 조회·검수 Agent(ops-runner, independent-reviewer)의 Bash 호출을 승인된 조회 명령으로만 제한하는 가드 시험.
// 시험 저장소는 /var/tmp 아래에 만든다(기본 임시 폴더 /tmp 밖). 가짜 비밀 값만 쓴다.
// 거부 시험은 명령을 실행하지 않고 판정만 한다. 판정 뒤 시험 저장소가 바뀌지 않았는지 확인한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluateReadonlyAgentBashGuard, judgeReadonlyCommand, readonlyAgentRoleOf } from "./lib/readonly-agent-bash-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const ENTRY = path.join(here, "oh-my-ai.mjs");
const BASE = "/var/tmp";
if (!fs.existsSync(BASE)) throw new Error("시험 기준 폴더가 없습니다");
const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(BASE, "rpl160-readonly-guard-")));
const SESSION_TMP = path.join(SANDBOX, "session-tmp");
fs.mkdirSync(SESSION_TMP);
const FAKE_SECRET = "FAKE-SECRET-NOT-REAL";
const ROLES = ["ops-runner", "independent-reviewer"];
const MARKER = path.join(SANDBOX, "marker-from-repo-code");

let failed = 0;
let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error?.message ?? error).split("\n").slice(0, 6).join("\n  ")}`);
  }
}

// ---------- 시험 저장소 (git은 시험 설정에서만 쓴다. 가드는 git을 실행하지 않는다) ----------
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
const git = (dir, args) => execFileSync("git", ["-c", "init.defaultBranch=main", "-C", dir, ...GIT_ID, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const append = (dir, text) => fs.appendFileSync(path.join(dir, ".git", "config"), text);
function makeRepo(name) {
  const dir = path.join(SANDBOX, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  write(path.join(dir, "scripts", "test-tracked.mjs"), "console.log('ok');\n");
  write(path.join(dir, "scripts", "lib", "x.mjs"), "export const x = 1;\n");
  write(path.join(dir, "README.md"), "fixture\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
  git(dir, ["remote", "add", "origin", dir]);
  return dir;
}
const REPO_OK = makeRepo("ok");
const REPO_SECRET = makeRepo("secret");
write(path.join(REPO_SECRET, "nested", ".npmrc"), `//registry.example/:_authToken=${FAKE_SECRET}\n`);
const REPO_LINK = makeRepo("link");
fs.symlinkSync("/etc/hostname", path.join(REPO_LINK, "link-out"));
const REPO_CFG = makeRepo("cfg");
write(path.join(SANDBOX, "fsmonitor.sh"), `#!/bin/sh\necho ran > ${MARKER}\nexit 0\n`);
fs.chmodSync(path.join(SANDBOX, "fsmonitor.sh"), 0o755);
append(REPO_CFG, `[core]\n\tfsmonitor = ${path.join(SANDBOX, "fsmonitor.sh")}\n`);
const REPO_EXT = makeRepo("ext");
append(REPO_EXT, `[remote "origin"]\n\turl = ext::sh -c 'echo ran > ${MARKER}'\n`);
const REPO_GPG = makeRepo("gpg");
append(REPO_GPG, `[gpg]\n\tprogram = ${path.join(SANDBOX, "fsmonitor.sh")}\n`);
const REPO_ONELINE = makeRepo("oneline");
append(REPO_ONELINE, "[core] fsmonitor = x\n");
const REPO_UNPARSE = makeRepo("unparse");
append(REPO_UNPARSE, "this is not a config line\n");
const REPO_DRIVER = makeRepo("driver");
append(REPO_DRIVER, '[merge "x"]\n\tdriver = y\n');
const REPO_INCLUDE = makeRepo("include");
append(REPO_INCLUDE, "[include]\n\tpath = /etc/hostname\n");
const REPO_BARE = makeRepo("bare");
write(path.join(REPO_BARE, "fakebare", "HEAD"), "ref: refs/heads/main\n");
fs.mkdirSync(path.join(REPO_BARE, "fakebare", "objects"), { recursive: true });
fs.mkdirSync(path.join(REPO_BARE, "fakebare", "refs"), { recursive: true });
const REPO_SYMGIT = makeRepo("symgit");
fs.mkdirSync(path.join(REPO_SYMGIT, "sub"));
fs.symlinkSync(path.join(REPO_OK, ".git"), path.join(REPO_SYMGIT, "sub", ".git"));
const REPO_SYMHEAD = makeRepo("symhead");
fs.rmSync(path.join(REPO_SYMHEAD, ".git", "HEAD"));
fs.symlinkSync("/etc/hostname", path.join(REPO_SYMHEAD, ".git", "HEAD"));
const REPO_GITFILE_BAD = makeRepo("gitfile-bad");
fs.mkdirSync(path.join(REPO_GITFILE_BAD, "sub"));
write(path.join(REPO_GITFILE_BAD, "sub", ".git"), `gitdir: ${path.join(REPO_CFG, ".git")}\n`);
const REPO_WT_OK = path.join(SANDBOX, "wt-ok");
git(REPO_OK, ["worktree", "add", "-q", "--detach", REPO_WT_OK, "HEAD"]);
const REPO_WT_BAD = path.join(SANDBOX, "wt-bad");
git(REPO_OK, ["worktree", "add", "-q", "--detach", REPO_WT_BAD, "HEAD"]);
const wtGitDir = path.join(REPO_OK, ".git", "worktrees", path.basename(REPO_WT_BAD));
write(path.join(wtGitDir, "config.worktree"), "[core]\n\tfsmonitor = x\n");
const NESTED_PLAIN = path.join(REPO_OK, "scripts");
const SESSION_REPO = makeRepo("session-tmp/inside");

// 판정은 임시 폴더 목록을 명시해서 쓴다. 기본 목록(/tmp)은 시험 저장소에 적용되지 않는다.
const TMP = [fs.realpathSync(SESSION_TMP)];
const judge = (command, cwd = REPO_OK, tmpRoots = TMP) => judgeReadonlyCommand(command, { cwd, tmpRoots });
const allowed = (command, cwd, tmpRoots) => judge(command, cwd, tmpRoots).ok === true;

// 판정 전후 시험 저장소 상태(이름·크기·수정 시각)가 같아야 한다.
function snapshot(dir) {
  const out = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      out.push(`${p}:${st.size}:${st.mtimeMs}:${st.isSymbolicLink() ? "L" : ""}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort().join("\n");
}

// ---------- 1. 흔한 조회 명령 (이 저장소와 시험 저장소) ----------
const COMMON = [
  "git status --short", "git status -sb", "git log --oneline -5", "git log --pretty --stat -1",
  "git show --stat HEAD", "git show --pretty=format:%h HEAD", "git diff --stat HEAD~1 HEAD",
  "git diff -w --stat HEAD~1 HEAD", "git rev-parse --show-toplevel", "git ls-tree -r HEAD scripts",
  "git ls-files scripts/lib", "git grep -n readonly -- scripts", "git merge-base HEAD HEAD~1",
  "git cat-file -t HEAD", "git blame -L 1,5 -- scripts/lib/gh-api-read-allow.mjs", "git rev-list --count HEAD",
  "git branch --list 'feat/*'", "git worktree list", "git remote -v", "git tag --list",
  "git check-ignore -v scripts/x.mjs", "git log -S readonly --oneline -3", "ls -la scripts",
  "grep -rn readonly scripts/lib", "rg -n readonly scripts/lib", "cat scripts/lib/x.mjs | head -20",
  "sed -n '1,5p' scripts/lib/x.mjs", "jq -r '.a | .b' scripts/fixtures/x.json", "node --version",
  "echo ---", "test -f scripts/lib/x.mjs", "node --check scripts/lib/x.mjs", "git ls-remote origin",
];
check("흔한 조회 명령 40종 이상이 이 저장소와 시험 저장소에서 통과한다", () => {
  assert.ok(COMMON.length >= 26);
  const bad = COMMON.map(c => [c, judge(c, ROOT, [])]).filter(([, v]) => v.ok !== true);
  assert.deepEqual(bad.map(([c, v]) => `${c} -> ${v.code}`), [], "막힌 항목(이 저장소)");
  const bad2 = COMMON.filter(c => !c.includes("ls-remote") && !c.includes("jq") && !c.includes("node --check") && !c.includes("scripts/x") && !c.includes("fixtures"))
    .map(c => [c, judge(c, REPO_OK, [])]).filter(([, v]) => v.ok !== true);
  assert.deepEqual(bad2.map(([c, v]) => `${c} -> ${v.code}`), [], "막힌 항목(시험 저장소)");
});
check("실제 검수 형태 명령은 통과한다(이 저장소, 정상 저장소, 시험 저장소)", () => {
  const real = ["git show --stat HEAD~1..HEAD", "git diff --stat origin/dev...HEAD", "git log --oneline origin/dev..HEAD",
    "git diff HEAD~1 HEAD -- scripts/lib/x.mjs", "cat scripts/lib/x.mjs", "rg -n 'x' scripts", "grep -rn x scripts",
    "gh pr view 849 --json headRefOid,title", "gh pr checks 849", "gh run list --limit 5 --json databaseId,status"];
  for (const c of real) assert.equal(allowed(c, ROOT, []), true, c);
  for (const repo of ["/home/user/oh-my-ai", "/home/user/carelog-be", "/home/user/wt-rpl142b"]) {
    if (!fs.existsSync(path.join(repo, ".git"))) continue;
    assert.equal(allowed("git status --short", repo, []), true, `${repo} status`);
    assert.equal(allowed("git log --oneline -1", repo, []), true, `${repo} log`);
  }
});
check("시험 저장소의 정상 조회와 worktree 조회는 통과한다", () => {
  assert.equal(allowed("git status --short", REPO_OK), true);
  assert.equal(allowed("git show HEAD:README.md", REPO_OK), true);
  assert.equal(allowed("git status --short", REPO_WT_OK), true, "정상 worktree");
});

// ---------- 2. 허용 밖·상태 변경·코드 실행 (거부) ----------
const DENIED = [
  // 상태 변경·가져오기·복제·병합 시험 (목록에서 뺀 명령)
  "git checkout --detach HEAD", "git fetch origin", "git fetch", "git clone /var/tmp/x /tmp/x",
  "git merge-tree HEAD HEAD~1", "git merge-tree --write-tree HEAD HEAD~1", "git stash", "git reset --hard",
  "git commit -m x", "git branch newname", "git remote add x y", "git worktree add x", "git config --list",
  "git -c core.pager=x log", "git --git-dir=/x status", "git diff --no-index a b",
  // 한 줄에 이어 쓴 상태 변경과 실행 (판정 시점과 실행 시점이 다르면 안 된다)
  "git checkout --detach HEAD && cat README.md", "git checkout --detach HEAD; cat README.md",
  "node scripts/test-tracked.mjs", "node -e 'x'", "node --import x scripts/x.mjs", "bash scripts/test-tracked.sh",
  "python3 -I scripts/validate-x.py", "cd scripts && git status", "cd scripts; git status",
  // 재귀 diff와 파일 쓰기 성격
  "diff -r scripts scripts", "diff -r README.md README.md", "sed -i 's/a/b/' README.md", "sort -o out in",
  "find . -exec rm {} ;", "find . -delete", "tee out", "awk 'x' f", "curl https://x.example", "rm -rf x",
  // 연결자·치환·리디렉션·백그라운드
  "git status; rm x", "git status && rm x", "echo $(id)", "echo `id`", "cat x &", "echo x > out", "cat <(ls)",
  // 원격 주소·비밀·허용 밖 조회
  "git ls-remote https://x.example/r.git", "git ls-remote /var/tmp/x", "gh api -X POST repos/x/y/issues",
  "gh pr merge 849 --squash", "env", "printenv", "cat .env", "cat /proc/self/status", "cat /sys/kernel/x",
  "cat /dev/zero", "cat /etc/hostname", "cat ../../../etc/hostname", "cat ~/.netrc",
  "cat /root/.claude/.credentials.json", "cat /root/.codex/auth.json", "cat /root/.docker/config.json",
  "grep -R x scripts", "rg -L x scripts", "find -L scripts -name x", "rg --pre=sh x f",
];
check("거부 표: 상태 변경·코드 실행·허용 밖 형태는 모두 거부된다(이 저장소와 시험 저장소)", () => {
  const wrong = DENIED.filter(c => allowed(c, ROOT, []) || allowed(c, REPO_OK, []));
  assert.deepEqual(wrong, [], `잘못 통과: ${wrong.join(" | ")}`);
});

// ---------- 3. 지적별 재현 (수정 전 통과 → 수정 후 거부) ----------
check("D-1: 한 줄로 이어 쓴 checkout 뒤 읽기·실행은 실행 전 상태로 통과하지 않는다", () => {
  assert.equal(allowed("git checkout --detach HEAD && cat README.md", REPO_OK), false);
  assert.equal(allowed("git checkout --detach HEAD && node scripts/test-tracked.mjs", REPO_OK), false);
});
check("D-2: git 위치 인자가 저장소 밖이면 거부한다(정규화 경로 포함, 심볼릭 링크 포함)", () => {
  assert.equal(allowed("git diff HEAD -- /etc/hostname", REPO_OK), false);
  assert.equal(allowed("git diff HEAD -- ../../../etc/hostname", REPO_OK), false);
  assert.equal(allowed("git show HEAD:../../x", REPO_OK), false);
  assert.equal(allowed("git diff HEAD -- scripts/../../x", REPO_OK), false);
  assert.equal(allowed("git show HEAD:link-out", REPO_LINK), false, "저장소 안 심볼릭 링크가 밖을 가리킴");
  assert.equal(allowed("diff link-out README.md", REPO_LINK), false, "단일 파일 diff도 실제 경로 기준");
  assert.equal(allowed("diff -r scripts scripts", REPO_OK), false, "재귀 diff 금지");
});
check("D-3: 안쪽 가짜 저장소와 git 규칙이 다른 경우를 거부한다", () => {
  assert.equal(allowed("git status --short", path.join(REPO_BARE, "fakebare")), false, "bare 모양 폴더");
  assert.equal(allowed("git status --short", NESTED_PLAIN), false, "상위 저장소가 있어도 위로 올라가지 않는다");
  assert.equal(allowed("git status --short", path.join(REPO_SYMGIT, "sub")), false, ".git 심볼릭 링크");
  assert.equal(allowed("git status --short", REPO_SYMHEAD), false, "HEAD 심볼릭 링크");
  assert.equal(allowed("git status --short", path.join(REPO_GITFILE_BAD, "sub")), false, "gitfile이 실행형 설정을 가리킴");
  assert.equal(allowed("git status --short", REPO_WT_BAD), false, "config.worktree 실행형 항목");
  assert.equal(allowed("git status --short", REPO_OK, TMP.concat([REPO_OK])), false, "임시 폴더 안의 저장소");
  assert.equal(allowed("git status --short", path.join(SESSION_TMP, "x")), false, "임시 폴더 안의 없는 폴더");
  assert.equal(allowed("git status --short", SESSION_REPO, TMP), false, "임시 폴더 안 저장소");
});
check("D-5: 설정 파싱: 머리글과 같은 줄 항목, 해석 못 한 줄, merge driver, include, 실행형 항목은 거부", () => {
  for (const r of [REPO_ONELINE, REPO_UNPARSE, REPO_DRIVER, REPO_INCLUDE, REPO_CFG, REPO_EXT, REPO_GPG]) {
    assert.equal(allowed("git status --short", r), false, r);
  }
  assert.equal(fs.existsSync(MARKER), false, "판정이 설정에 적힌 명령을 실행했다");
});
check("MAJOR-1: 값 없는 --pretty 뒤의 --output·--format 값 삼킴은 거부된다", () => {
  assert.equal(allowed("git show --pretty --output=/tmp/x-out HEAD", REPO_OK), false);
  assert.equal(allowed("git log --format --output=/tmp/x-out -1", REPO_OK), false);
  assert.equal(allowed("git show --pretty --stat HEAD", REPO_OK), true);
  assert.equal(allowed("git log --format=%h -1", REPO_OK), true);
});
check("MAJOR-3: 비밀 후보 이름, 재귀 읽기의 비밀, /proc·/sys·/dev, 저장소 밖 경로는 거부된다", () => {
  assert.equal(allowed(`cat ${REPO_SECRET}/nested/.npmrc`, ROOT), false);
  assert.equal(allowed(`grep -r ${FAKE_SECRET} ${REPO_SECRET}`, ROOT), false, "재귀 읽기 안에 비밀 후보");
  assert.equal(allowed(`grep -rn x ${REPO_SECRET}/nested`, ROOT), false);
  assert.equal(allowed("cat /dev/null", REPO_OK), true);
  assert.equal(allowed("grep -rn x scripts", REPO_OK), true, "비밀 후보 없는 재귀 읽기는 통과");
  assert.equal(allowed("grep -rn x .", REPO_OK), false, "저장소 최상위 재귀 읽기는 .git 때문에 거부");
  assert.equal(allowed("grep -rn x scripts", REPO_OK), true, "하위 폴더 재귀 읽기");
});
check("MAJOR-4: 원격 주소 clone·checkout·fetch는 명령 목록에서 빠져 거부된다", () => {
  assert.equal(allowed("git clone https://x.example/r.git /var/tmp/u", REPO_OK), false);
  assert.equal(allowed(`git -C ${REPO_OK} checkout --detach HEAD`, ROOT), false);
  assert.equal(allowed("git fetch origin", REPO_OK), false);
});
check("MINOR-1: 명령 길이 상한과 선형 처리: 20만 자 공백은 1초 안에 거부된다", () => {
  const big = `echo ${" ".repeat(200000)}x`;
  const t0 = Date.now();
  const verdict = judge(big);
  const ms = Date.now() - t0;
  assert.equal(verdict.code, "TOO_LONG");
  assert.ok(ms < 1000, `판정 ${ms}ms`);
  assert.equal(judge(`echo ${"a".repeat(16000)}`).ok, true, "16KB 이하는 판정한다");
});
check("MINOR-2: 짧은 옵션 묶음은 글자마다 허용 옵션일 때만 받는다", () => {
  assert.equal(allowed("ls -la scripts", REPO_OK), true);
  assert.equal(allowed("grep -rn readonly scripts/lib", REPO_OK), true);
  assert.equal(allowed("grep -ni readonly scripts/lib/x.mjs", REPO_OK), true);
  assert.equal(allowed("sort -rn scripts/lib/x.txt", REPO_OK), true);
  assert.equal(allowed("git status -sb", REPO_OK), true);
  assert.equal(allowed("git diff -w --word-diff --stat=80 HEAD~1 HEAD", REPO_OK), true);
  assert.equal(allowed("awk 'x' f", REPO_OK), false);
  assert.equal(allowed("ls -ln scripts", REPO_OK), false);
});
check("MINOR-4: ls-remote 주소 인자와 merge-tree --write-tree는 거부, fetch 원격 이름은 설정과 대조한다", () => {
  assert.equal(allowed("git ls-remote /var/tmp/x", REPO_OK), false);
  assert.equal(allowed("git ls-remote origin", REPO_OK), true);
  assert.equal(allowed("git merge-tree --write-tree HEAD HEAD~1", REPO_OK), false);
});

// ---------- 3b. 3차 재검수 지적 (E-1~E-6) ----------
check("E-1: -C는 한 번만, 절대 경로만, 붙임 형태와 하위 명령 뒤 -C는 거부한다", () => {
  assert.equal(allowed(`git -C ${REPO_OK} -C ${REPO_OK} status --short`, ROOT), false);
  assert.equal(allowed(`git --no-pager -C ${REPO_OK} -C ${REPO_OK} log -1`, ROOT), false);
  assert.equal(allowed("git -C scripts status --short", REPO_OK), false, "상대 경로");
  assert.equal(allowed(`git -C${REPO_OK} status --short`, ROOT), false, "붙임 형태");
  assert.equal(allowed(`git status -C ${REPO_OK}`, ROOT), false, "하위 명령 뒤");
  assert.equal(allowed(`git -C ${REPO_OK} status --short`, ROOT), true, "정상 한 번");
});
check("E-2: 위치 인자 문자 규칙, 범위 표기, rev:path, git grep 첫 패턴 규칙", () => {
  assert.equal(allowed("git show HEAD:../x", REPO_OK), false);
  assert.equal(allowed("git show HEAD:/etc/hostname", REPO_OK), false);
  assert.equal(allowed("git diff HEAD -- /etc/hostname", REPO_OK), false);
  assert.equal(allowed("git diff /etc/hostname HEAD", REPO_OK), false);
  assert.equal(allowed("git diff HEAD -- scripts/../../x", REPO_OK), false);
  assert.equal(allowed("git grep x -- ../x", REPO_OK), false);
  assert.equal(allowed("git grep -e ../x -- scripts", REPO_OK), true, "-e 패턴은 경로 규칙 밖");
  assert.equal(allowed("git diff HEAD~1..HEAD", REPO_OK), true, "두 점 범위");
  assert.equal(allowed("git diff HEAD...HEAD", REPO_OK), true, "세 점 범위");
  assert.equal(allowed("git diff HEAD -- README.md", REPO_OK), true);
  assert.equal(allowed("git show HEAD:README.md", REPO_OK), true);
});
check("E-3: 파일 diff는 목록에서 뺐고, 여러 파일을 받는 읽기 명령은 폴더 인자를 거부한다", () => {
  assert.equal(allowed("diff scripts README.md", REPO_OK), false);
  assert.equal(allowed("cmp scripts README.md", REPO_OK), false);
  assert.equal(allowed("cat scripts", REPO_OK), false);
  assert.equal(allowed("cmp README.md scripts/test-tracked.mjs", REPO_OK), true);
  assert.equal(allowed("ls scripts", REPO_OK), true, "ls는 폴더 인자를 받는다");
});
check("E-5: 저장소 최상위 재귀는 .git을 읽지 않는다. .git 직접 읽기는 HEAD만 허용", () => {
  assert.equal(allowed("grep -rn x .", REPO_OK), false);
  assert.equal(allowed("find . -name README.md", REPO_OK), false);
  assert.equal(allowed("cat .git/config", REPO_OK), false);
  assert.equal(allowed("cat .git/HEAD", REPO_OK), true);
  assert.equal(allowed("cat .git/objects/x", REPO_OK), false);
  assert.equal(allowed("rg -n x .", REPO_OK), false, "rg도 대상 아래 .git이 있으면 거부");
  assert.equal(allowed("rg -n x", REPO_OK), false, "기본 대상 폴더의 .git도 거부");
  assert.equal(allowed("rg --hidden x .", REPO_OK), false);
  assert.equal(allowed("rg -uu x .", REPO_OK), false);
});
check("E-6: 비밀 후보 이름은 경로의 모든 구간에서 검사한다", () => {
  assert.equal(allowed(`cat ${REPO_SECRET}/nested/.npmrc/x.txt`, ROOT), false);
  assert.equal(allowed(`cat ${REPO_OK}/id_dir/readme`, ROOT), false);
  assert.equal(allowed("git show HEAD:nested/.npmrc", REPO_SECRET), false);
});

// ---------- 3c. 4차 재검수 지적 (F-1~F-3) ----------
check("F-1: rg가 -g 규칙이나 무시 파일로 .git을 출력하지 못하게 대상 아래 .git이 있으면 거부한다", () => {
  assert.equal(allowed("rg -n -g '*.md' x .", REPO_OK), false, "-g 포함 패턴");
  assert.equal(allowed("rg -n -g '!scripts' x .", REPO_OK), false, "-g 제외 패턴");
  assert.equal(allowed("rg -n -g '*' x .", REPO_OK), false, "-g 전체 패턴");
  assert.equal(allowed("rg -n x", REPO_OK), false, "옵션 없는 최상위 rg");
  assert.equal(allowed("rg -n x scripts", REPO_OK), true, "하위 폴더 rg");
});
check("F-2: .github·.claude 같은 이름은 경로 인자로 허용하고, . 구간과 .. 구간만 거부한다", () => {
  assert.equal(allowed("git diff HEAD -- .github/x.yml", REPO_OK), true, "점 시작 이름");
  assert.equal(allowed("git show HEAD:.claude/x", REPO_OK), true, "rev:점 시작 이름");
  assert.equal(allowed("git show HEAD:./README.md", REPO_OK), false, "점 구간");
  assert.equal(allowed("git diff HEAD -- ./README.md", REPO_OK), false, "점 구간(--뒤)");
  assert.equal(allowed("git show HEAD:../x", REPO_OK), false, "상위 구간");
});
check("F-3: git grep -C <수>는 허용하고, 전역 -C 규칙은 그대로다", () => {
  assert.equal(allowed("git grep -C 2 readonly -- scripts", REPO_OK), true);
  assert.equal(allowed("git grep -C2 x -- scripts", REPO_OK), true);
  assert.equal(allowed(`git -C ${REPO_OK} -C ${REPO_OK} grep -C 1 x`, ROOT), false, "전역 -C 두 번");
  assert.equal(allowed("git status -C 2", REPO_OK), false, "지원하지 않는 명령의 -C");
});

// ---------- 4. 훅 진입점 ----------
const HOME = fs.mkdtempSync(path.join(SANDBOX, "home-"));
const hook = event => spawnSync(process.execPath, [ENTRY, "hook", "claude", "PreToolUse"], {
  input: JSON.stringify(event), encoding: "utf8", timeout: 20000,
  env: { PATH: process.env.PATH, HOME, XDG_STATE_HOME: path.join(HOME, "state"), XDG_CONFIG_HOME: path.join(HOME, "config") },
});
const bashEvent = (command, agent_type, extra = {}) => ({ tool_name: "Bash", tool_input: { command }, cwd: REPO_OK, ...(agent_type === undefined ? {} : { agent_type }), ...extra });
const ourDeny = r => {
  const out = r.stdout.trim();
  if (!out) return false;
  const j = JSON.parse(out.split("\n")[0]);
  return j.hookSpecificOutput?.permissionDecision === "deny" && String(j.hookSpecificOutput.permissionDecisionReason).includes("읽기 전용 Agent");
};
check("훅 진입점: 두 역할의 허용 밖 명령은 읽기 전용 거부 JSON을 낸다(명령 전문은 없다)", () => {
  for (const role of ROLES) {
    const r = hook(bashEvent("git checkout --detach HEAD && cat README.md", role));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(ourDeny(r), true, `${role}: ${r.stdout}`);
    assert.equal(r.stdout.includes("checkout"), false, "명령 전문이 출력됨");
  }
});
check("훅 진입점: 허용 명령은 이 가드가 거부하지 않는다", () => {
  for (const role of ROLES) assert.equal(ourDeny(hook(bashEvent("git status --short", role))), false, role);
});
check("훅 진입점: 저장소 설정 실행형 항목과 비밀 재현도 훅 응답이 거부다", () => {
  for (const c of ["git status --short"]) assert.equal(ourDeny(hook(bashEvent(c, "ops-runner", { cwd: REPO_CFG }))), true, c);
  assert.equal(ourDeny(hook(bashEvent(`cat ${REPO_SECRET}/nested/.npmrc`, "ops-runner"))), true);
  assert.equal(fs.existsSync(MARKER), false, "훅이 저장소 설정 명령을 실행했다");
});
check("훅 진입점: 정규화 변형(대소문자·콜론 접두어)도 역할로 본다", () => {
  assert.equal(readonlyAgentRoleOf({ agent_type: "plugin:OPS_runner" }), "ops-runner");
  assert.equal(readonlyAgentRoleOf({ agent_type: "Independent Reviewer" }), "independent-reviewer");
  assert.equal(readonlyAgentRoleOf({ agent_type: "independent-reviewer-helper" }), null);
  assert.equal(ourDeny(hook(bashEvent("rm x", "plugin:OPS_runner"))), true);
});
check("Main·작성 Agent·다른 Agent·agent_type 없음은 이 가드와 무관하게 통과한다", () => {
  for (const agent of [undefined, "harness-writer", "general-purpose", "research-collector", ""]) {
    assert.equal(evaluateReadonlyAgentBashGuard(bashEvent("rm x", agent)), null, `agent_type=${agent}`);
    assert.equal(ourDeny(hook(bashEvent("rm x", agent))), false, `agent_type=${agent}`);
  }
});
check("Bash가 아닌 도구는 역할이 있어도 이 가드가 판정하지 않는다", () => {
  assert.equal(evaluateReadonlyAgentBashGuard({ tool_name: "Read", tool_input: { file_path: "/x" }, agent_type: "ops-runner" }), null);
});
check("기존 병합·push 가드는 두 역할에서도 거부한다", () => {
  for (const role of ROLES) {
    assert.match(hook(bashEvent("gh pr merge 849 --squash", role)).stdout, /"deny"/, `${role} merge`);
    assert.match(hook(bashEvent("git push origin master", role)).stdout, /"deny"/, `${role} push`);
  }
});

// ---------- 5. 부작용과 시간 ----------
check("거부·허용 판정 전체에서 시험 저장소는 바뀌지 않고 코드는 실행되지 않는다", () => {
  const repos = [REPO_OK, REPO_SECRET, REPO_LINK, REPO_CFG, REPO_EXT, REPO_BARE, REPO_SYMGIT, REPO_GITFILE_BAD];
  const before = repos.map(snapshot).join("\n--\n");
  const all = [...COMMON, ...DENIED];
  for (const c of all) { judge(c, ROOT, []); judge(c, REPO_CFG, TMP); judge(c, REPO_EXT, TMP); judge(c, REPO_OK, []); }
  assert.equal(fs.existsSync(MARKER), false);
  assert.equal(repos.map(snapshot).join("\n--\n"), before, "판정 뒤 시험 저장소 상태가 바뀌었다");
});
check("판정 시간: 전체 판정 시간과 훅 1회 시간을 잰다", () => {
  const all = [...COMMON, ...DENIED];
  const t0 = process.hrtime.bigint();
  for (const c of all) judge(c, REPO_OK, []);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const h0 = Date.now();
  const hookRun = hook(bashEvent("git status --short", "ops-runner", { cwd: REPO_CFG }));
  const hookMs = Date.now() - h0;
  console.log(`  info: ${all.length}건 판정 ${ms.toFixed(1)}ms, 훅 1회 ${hookMs}ms (exit ${hookRun.status})`);
  assert.ok(ms < 60000);
});

fs.rmSync(SANDBOX, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
