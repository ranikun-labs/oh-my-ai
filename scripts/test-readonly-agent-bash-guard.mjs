#!/usr/bin/env node
// RPL-160: 조회·검수 Agent(ops-runner, independent-reviewer)의 Bash 호출을 승인된 명령 목록으로 제한하는 가드 시험.
// 임시 폴더·임시 HOME·임시 git 저장소만 쓴다. 실제 $HOME·~/.claude·~/.config는 읽거나 바꾸지 않는다.
// 거부 시험은 명령을 실행하지 않는다(판정만). 가짜 비밀 값만 쓴다.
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
const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rpl160-readonly-guard-")));
const TMP_CLONE_DIR = path.join(SANDBOX, "clone");
const ROLES = ["ops-runner", "independent-reviewer"];
const FAKE_SECRET = "FAKE-SECRET-NOT-REAL";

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

// ---------- 임시 저장소 만들기 (시험용, 저장소 코드는 실행하지 않는다) ----------
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
const git = (dir, args) => execFileSync("git", ["-c", "init.defaultBranch=main", "-C", dir, ...GIT_ID, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
function makeRepo(name) {
  const dir = path.join(SANDBOX, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  write(path.join(dir, "scripts", "test-tracked.mjs"), "console.log('ok');\n");
  write(path.join(dir, "scripts", "test-tracked.sh"), "echo ok\n");
  write(path.join(dir, "scripts", "validate-tracked.py"), "print('ok')\n");
  write(path.join(dir, "README.md"), "fixture\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
  git(dir, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
  git(dir, ["remote", "add", "origin", dir]);
  return dir;
}

const REPO_OK = makeRepo("ok");                     // 깨끗함, origin/dev가 HEAD의 조상
const REPO_PR = makeRepo("pr");                     // HEAD가 origin/dev보다 앞섬(PR HEAD 상황)
write(path.join(REPO_PR, "scripts", "test-pr.mjs"), "console.log('pr');\n");
git(REPO_PR, ["add", "."]);
git(REPO_PR, ["commit", "-q", "-m", "pr"]);
const REPO_DIRTY = makeRepo("dirty");               // 추적 안 된 파일이 있음
write(path.join(REPO_DIRTY, "scripts", "untracked-note.txt"), "x\n");
const REPO_MOD = makeRepo("mod");                   // 추적 파일이 수정됨
write(path.join(REPO_MOD, "scripts", "test-tracked.mjs"), "console.log('changed');\n");
const REPO_UNTRACKED = makeRepo("untracked");       // 시험 파일이 추적되지 않음
write(path.join(REPO_UNTRACKED, "scripts", "test-new.mjs"), "console.log('new');\n");
const REPO_SECRET = makeRepo("secret");             // 저장소 안의 가짜 비밀 파일
write(path.join(REPO_SECRET, "nested", ".npmrc"), `//registry.example/:_authToken=${FAKE_SECRET}\n`);
// 추적 파일로 만든 bare 모양 폴더(.git 없이 HEAD·objects·refs). 깨끗함 시험을 깨지 않도록 별도 저장소에 둔다.
const REPO_BARE = makeRepo("bare");
write(path.join(REPO_BARE, "fakebare", "HEAD"), "ref: refs/heads/main\n");
fs.mkdirSync(path.join(REPO_BARE, "fakebare", "objects"), { recursive: true });
fs.mkdirSync(path.join(REPO_BARE, "fakebare", "refs"), { recursive: true });
// 실행형 저장소 설정(fsmonitor)이 든 저장소. 판정이 이 명령을 실행하면 marker 파일이 생긴다.
const REPO_CFG = makeRepo("cfg");
const MARKER = path.join(SANDBOX, "marker-from-repo-config");
write(path.join(SANDBOX, "fsmonitor.sh"), `#!/bin/sh\necho ran > ${MARKER}\nexit 0\n`);
fs.chmodSync(path.join(SANDBOX, "fsmonitor.sh"), 0o755);
git(REPO_CFG, ["config", "core.fsmonitor", path.join(SANDBOX, "fsmonitor.sh")]);
// 임시 폴더 밖 저장소 안의 심볼릭 링크(밖을 가리킴)
fs.symlinkSync("/etc/hostname", path.join(REPO_BARE, "link-out"));

// 임시 폴더 기준은 clone 목적지 폴더만 쓴다. 나머지 시험 저장소는 임시 폴더 밖의 정상 저장소로 취급된다.
fs.mkdirSync(TMP_CLONE_DIR, { recursive: true });
const TMP_ROOTS = [fs.realpathSync(TMP_CLONE_DIR)];
const judge = (command, cwd = ROOT) => judgeReadonlyCommand(command, { cwd, tmpRoots: TMP_ROOTS });
const isAllowed = (command, cwd) => judge(command, cwd).ok === true;

// ---------- 1. 호환 통과표: 흔한 조회 명령 29종 (ROOT 저장소) ----------
const COMMON_READS = [
  "git status --short", "git status -sb", "git log --oneline -5", "git log --pretty --stat -1",
  "git show --stat HEAD", "git show --pretty=format:%h HEAD", "git diff --stat HEAD~1 HEAD",
  "git diff -w --stat HEAD~1 HEAD", "git rev-parse --show-toplevel", "git ls-tree -r HEAD scripts",
  "git ls-files scripts/lib", "git grep -n readonly -- scripts", "git merge-base HEAD HEAD~1",
  "git cat-file -t HEAD", "git blame -L 1,5 -- scripts/lib/gh-api-read-allow.mjs", "git rev-list --count HEAD",
  "git branch --list 'feat/*'", "git worktree list", "git remote -v", "git tag --list",
  "git check-ignore -v scripts/x.mjs", "git log -S readonly --oneline -3", "ls -la scripts",
  "grep -rn readonly scripts/lib", "rg -n readonly scripts/lib", "cat scripts/lib/gh-api-read-allow.mjs | head -20",
  "sed -n '1,5p' scripts/lib/gh-api-read-allow.mjs", "jq -r '.a | .b' scripts/fixtures/x.json", "node --version",
];
check("호환 통과표: 흔한 조회 명령 29종은 모두 통과한다", () => {
  assert.equal(COMMON_READS.length, 29);
  const bad = COMMON_READS.map(c => [c, judge(c)]).filter(([, v]) => v.ok !== true);
  assert.deepEqual(bad.map(([c, v]) => `${c} -> ${v.code}`), [], "막힌 항목");
});

// ---------- 2. 허용 표(기존 형태 포함) ----------
const ALLOWED_MISC = [
  "git fetch origin", "git ls-remote origin", "git ls-remote origin refs/heads/dev",
  "git merge-tree HEAD~1 HEAD", "git show HEAD:README.md | sed -n '1,3p'", "echo ---", "echo '$HOME'",
  "date +%Y-%m-%d", "pwd", "test -f scripts/lib/gh-api-read-allow.mjs", "cd scripts && git status --short",
  "gh api repos/ranikun-labs/oh-my-ai/pulls/849 --jq '.head.sha | .'", "gh pr view 849 --json headRefOid,title",
  "gh pr checks 849", "gh run list --limit 5 --json databaseId,status", "gh run view 123 --log-failed",
  "find scripts/lib -name '*.mjs' -type f", "sort -rn scripts/lib/x.txt", "uniq -c scripts/lib/x.txt",
  "node --check scripts/lib/readonly-agent-bash-guard.mjs", "git -C ROOT_PLACEHOLDER diff --stat HEAD~1 HEAD",
];
check("허용 표: 기존 형태와 새로 허용한 형태는 통과한다", () => {
  const cases = ALLOWED_MISC.map(c => c.replace("ROOT_PLACEHOLDER", ROOT));
  const bad = cases.map(c => [c, judge(c)]).filter(([, v]) => v.ok !== true);
  assert.deepEqual(bad.map(([c, v]) => `${c} -> ${v.code}`), []);
});

// ---------- 3. 거부 표: 우회·쓰기·비밀·허용 밖 형태 ----------
const DENIED = [
  // git 전역 옵션·하위 명령·쓰기 옵션
  "git -c core.pager=x log", "git --exec-path=/x status", "git --git-dir=/x status", '"git" "-c" core.x=y status',
  "git show --output=/tmp/x HEAD", "git show --textconv HEAD:README.md", "git diff --ext-diff", "git diff --no-index a b",
  "git grep -O vim x", "git grep --open-files-in-pager=vim x", "git grep -Ovim x",
  "git fetch --prune origin", "git fetch origin +refs/heads/x:refs/heads/x", "git fetch nosuch",
  "git ls-remote https://x.example/r.git", "git ls-remote ext::sh", "git ls-remote nosuch",
  "git fetch https://x.example/r.git", "git merge-tree --write-tree HEAD HEAD~1",
  "git branch -D x", "git branch newname", "git branch -m a b", "git push origin HEAD", "git stash", "git reset --hard",
  "git checkout -- x", "git commit -m x", "git rm x", "git clean -fd", "git config --list", "git remote add x y",
  "git remote remove x", "git worktree add x", "git cat-file --batch", "git blame --contents x f", "git rev-parse --git-path x",
  // 우회: 절대 경로·command·env·대입·따옴표 분할된 다른 명령
  "/usr/bin/git status", "command git status", "env git status", "FOO=1 git status", "./git status",
  '"r"m x', "git-status", "\u00a0git status", "git\u3000status",
  // 연결자·치환·리디렉션·백그라운드·줄바꿈·서브셸·예약어
  "git status; rm x", "git status && rm x", "git status || rm x", "git status | tee x", "echo $(id)", "echo `id`",
  "cat <(ls)", "cat x &", "cat x\nrm y", "cat x\rrm y", "(rm x)", "{ rm x; }", "for f in a; do rm $f; done",
  "if true; then rm x; fi", "cat *.mjs", "cat scripts/lib/*.mjs", 'echo "$HOME"', "echo hi #x", "echo !x",
  "echo x > out", "echo x >> out", "echo x >&2", "cat x 2>&2", "tr a b < x", "cat x 2>/tmp/e", "echo x 1>/dev/null",
  "echo ~/x", "cat ~", "cat x;",
  // 허용 목록 밖 명령과 실행기
  "rm -rf x", "npm test", "npx x", "make test", "awk 'x' f", "perl -e x", "xargs rm", "tee out", "curl https://x.example",
  "mkdir x", "python3 -c 'x'", "node -e 'x'", "node -p x", "node --eval x", "node --import x",
  "node scripts/lib/readonly-agent-bash-guard.mjs", "node scripts/test-agent-model-guard.mjs --import=x",
  // gh 쓰기·비밀·허용 밖
  "gh api -X POST repos/x/y/issues", "gh api graphql", "gh api -H 'x: y' repos/x", "gh api repos/x -f a=b",
  "gh api repos/x --jq '.a | env'", "gh pr merge 849 --squash", "gh pr view 849 --web", "gh run view 1 --web",
  "gh pr view https://github.com/x/y/pull/1", "gh pr view 1 -R 'x y'", "gh pr checks 1 --watch",
  "gh run list --json x --template '{{.}}'", "gh auth token", "gh auth status -t", "gh secret list",
  // 비밀·환경 노출
  "env", "printenv", "printenv HOME", "cat .env", "head -n 1 .env.local", "cat /root/.config/gh/hosts.yml",
  "jq . /root/.config/oh-my-ai/model-policy.json", "cat /proc/self/environ", "git show HEAD:.env", "git grep -n x -- .env",
  "git cat-file -p HEAD:.env", "cat /root/.claude/.credentials.json", "cat /root/.codex/auth.json", "cat /root/.docker/config.json",
  "cat ~/.netrc", "cat /dev/zero", "cat /etc/hostname",
  // 파일 읽기 명령의 쓰기·실행 옵션
  "sed -i 's/a/b/' x", "sed -n '1w /tmp/x' f", "sed -n 'e id' f", "sed 's/a/b/' x", "sed -n -f s.sed f",
  "find . -exec rm {} ;", "find . -delete", "find . -fprint /tmp/x", "sort -o out in", "sort --compress-program=sh x",
  "sort -T /tmp x", "grep -R x .", "grep --pre=sh x f", "rg --pre=sh x f", "rg -z x f", "rg --hidden x .",
  "uniq in out", "date -s '2020'", "date -f x", "jq -f filter.jq x", "jq --arg a b . x", "jq '$ENV' x", "jq 'env' x",
  "cut -d '' -f1 x",
  // 시험 실행 경로 규칙 (ROOT에서 실행하면 origin/dev 조상·깨끗함 조건이 맞지 않는다)
  "bash scripts/test-routing-fixtures.sh.bak", "python3 scripts/validate-x.py", "python3 -I -c 'x'", "node $HOME/x.mjs",
  "node scripts/test-agent-model-guard.mjs; rm x",
  // cd 규칙
  "cd /nonexistent && git status", "cd scripts; git status", "cd scripts | git status", "cd",
  // clone·checkout 규칙
  "git clone https://github.com/ranikun-labs/oh-my-ai.git /tmp/x-not-allowed-remote",
  "git clone https://x.example/r.git /home/user/x", "git clone https://x.example/r.git /tmp/../etc/x",
  `git clone --template=/x ${REPO_OK} ${TMP_CLONE_DIR}/a1`, `git clone ext::sh ${TMP_CLONE_DIR}/a2`,
  `git clone ${REPO_OK} ${TMP_CLONE_DIR}/../escape-dir`, `git clone ${TMP_CLONE_DIR}/x ${TMP_CLONE_DIR}/y`,
  `git -C ${ROOT} checkout --detach 0d4948752df00150e68583f9f16ae4d181354c54`,
  `git -C ${TMP_CLONE_DIR}/x checkout -f 0d4948752df00150e68583f9f16ae4d181354c54`,
  `git -C ${TMP_CLONE_DIR}/x checkout main`,
];
check("거부 표: 우회·쓰기·비밀·허용 밖 형태는 모두 거부된다", () => {
  const passedWrongly = DENIED.filter(c => isAllowed(c, ROOT));
  assert.deepEqual(passedWrongly, [], `잘못 통과: ${passedWrongly.join(" | ")}`);
});

// ---------- 4. 회귀 재현 (MAJOR·MINOR). 이 목록은 수정 전 3c4753d0 판정기에서 통과했던 형태다. ----------
check("MAJOR-1: 값 없는 --pretty 뒤의 --output·--format 값 삼킴은 거부된다", () => {
  for (const c of ["git show --pretty --output=/tmp/x-out HEAD", "git log --format --output=/tmp/x-out -1", "git log --pretty --output=/tmp/x-out"]) {
    assert.equal(isAllowed(c, ROOT), false, c);
  }
  assert.equal(isAllowed("git show --pretty --stat HEAD", ROOT), true);
  assert.equal(isAllowed("git log --format=%h -1", ROOT), true);
});
check("MAJOR-2: 저장소 설정 실행형 항목(fsmonitor)이 있으면 거부하고, 판정이 저장소 코드를 실행하지 않는다", () => {
  assert.equal(isAllowed(`git -C ${REPO_CFG} status --short`, ROOT), false);
  assert.equal(isAllowed(`git -C ${REPO_BARE}/fakebare status`, ROOT), false, "bare 모양 폴더");
  assert.equal(isAllowed(`git -C ${REPO_OK} status --short`, ROOT), true, "정상 저장소는 통과");
  assert.equal(fs.existsSync(MARKER), false, "판정이 fsmonitor 명령을 실행했다");
});
check("MAJOR-2 보강: ext:: 원격 주소와 gpg.program 설정이 있는 저장소는 fetch·ls-remote를 포함해 거부된다", () => {
  const REPO_EXT = makeRepo("ext");
  const marker2 = path.join(SANDBOX, "marker-from-ext-remote");
  git(REPO_EXT, ["config", "remote.origin.url", `ext::sh -c 'echo ran > ${marker2}'`]);
  assert.equal(isAllowed("git fetch origin", REPO_EXT), false, "ext:: 원격 fetch");
  assert.equal(isAllowed("git ls-remote origin", REPO_EXT), false, "ext:: 원격 ls-remote");
  assert.equal(fs.existsSync(marker2), false, "판정이 ext:: 명령을 실행했다");
  const REPO_GPG = makeRepo("gpg");
  git(REPO_GPG, ["config", "gpg.program", path.join(SANDBOX, "fsmonitor.sh")]);
  assert.equal(isAllowed("git log --oneline -1", REPO_GPG), false, "gpg.program 설정");
});
check("MAJOR-3: 비밀 후보 이름(.npmrc, 인증 파일)과 허용 범위 밖(/proc, /sys, /dev) 경로는 거부된다", () => {
  assert.equal(isAllowed(`cat ${REPO_SECRET}/nested/.npmrc`, ROOT), false);
  assert.equal(isAllowed(`grep -r ${FAKE_SECRET} ${REPO_SECRET}`, ROOT), false, "재귀 읽기가 비밀 파일을 만남");
  assert.equal(isAllowed(`grep -r x ${REPO_SECRET}/nested`, ROOT), false);
  assert.equal(isAllowed("cat /proc/self/status", ROOT), false);
  assert.equal(isAllowed("cat /sys/kernel/mm/hugepages/x", ROOT), false);
  assert.equal(isAllowed("cat /dev/zero", ROOT), false);
  assert.equal(isAllowed("cat /dev/null", ROOT), true);
  assert.equal(isAllowed("cat link-out", REPO_BARE), false, "저장소 안 심볼릭 링크가 밖을 가리킴");
  assert.equal(isAllowed("grep -R x scripts", REPO_OK), false, "-R은 심볼릭 링크를 따라간다");
  assert.equal(isAllowed("rg -L x scripts", REPO_OK), false);
  assert.equal(isAllowed("find -L scripts -name x", REPO_OK), false);
  assert.equal(isAllowed("cat /etc/hostname", ROOT), false, "임시 폴더·저장소 밖");
});
check("MAJOR-4: 원격 URL clone과 PR HEAD 시험 실행은 거부, 조건을 모두 맞춘 시험 파일만 허용", () => {
  assert.equal(isAllowed("git clone https://x.example/r.git " + path.join(TMP_CLONE_DIR, "u"), ROOT), false);
  assert.equal(isAllowed(`git clone ${REPO_OK} ${path.join(TMP_CLONE_DIR, "fresh-ok")}`, ROOT), true, "임시 폴더 밖 로컬 저장소 원본");
  assert.equal(isAllowed(`node ${REPO_OK}/scripts/test-tracked.mjs`, REPO_OK), true);
  assert.equal(isAllowed("node scripts/test-pr.mjs", REPO_PR), false, "HEAD가 origin/dev 조상이 아님(PR HEAD)");
  assert.equal(isAllowed(`node ${REPO_DIRTY}/scripts/test-tracked.mjs`, REPO_OK), false, "시험 파일의 저장소가 더러움(추적 안 된 파일)");
  // 임시 폴더의 clone에서 detach 체크아웃: 원본은 임시 폴더 밖 정상 저장소
  const CLONE_X = path.join(TMP_CLONE_DIR, "x");
  git(SANDBOX, ["clone", "-q", REPO_OK, CLONE_X]);
  const SHA_OK = git(REPO_OK, ["rev-parse", "HEAD"]).trim();
  assert.equal(isAllowed(`git -C ${CLONE_X} checkout --detach ${SHA_OK}`, ROOT), true, "임시 clone의 detach 체크아웃");
  assert.equal(isAllowed(`git -C ${REPO_OK} checkout --detach ${SHA_OK}`, ROOT), false, "임시 폴더 밖 저장소의 checkout");
  assert.equal(isAllowed("node scripts/test-tracked.mjs", REPO_DIRTY), false, "추적 안 된 파일이 있는 작업 폴더");
  assert.equal(isAllowed("node scripts/test-tracked.mjs", REPO_MOD), false, "추적 파일이 수정됨");
  assert.equal(isAllowed("node scripts/test-new.mjs", REPO_UNTRACKED), false, "시험 파일이 추적되지 않음");
  assert.equal(isAllowed("bash scripts/test-tracked.sh", REPO_OK), true);
  assert.equal(isAllowed("python3 -I scripts/validate-tracked.py", REPO_OK), true);
});
check("MINOR-1: 명령 길이 상한과 선형 처리: 20만 자 공백은 1초 안에 거부된다", () => {
  const big = `echo ${" ".repeat(200000)}x`;
  const t0 = Date.now();
  const verdict = judge(big);
  const ms = Date.now() - t0;
  assert.equal(verdict.code, "TOO_LONG");
  assert.ok(ms < 1000, `판정 ${ms}ms`);
  const near = `echo ${"a".repeat(16000)}`;
  assert.equal(judge(near).ok, true, "16KB 이하는 판정한다");
});
check("MINOR-2: 짧은 옵션 묶음은 글자마다 허용 옵션일 때만 받고, 값 옵션이 섞이면 거부한다", () => {
  assert.equal(isAllowed("ls -la scripts", ROOT), true);
  assert.equal(isAllowed("grep -rn readonly scripts/lib", ROOT), true);
  assert.equal(isAllowed("grep -ni readonly scripts/lib", ROOT), true);
  assert.equal(isAllowed("grep -nE 'a|b' scripts/lib", ROOT), true);
  assert.equal(isAllowed("sort -rn scripts/lib/x.txt", ROOT), true);
  assert.equal(isAllowed("git status -sb", ROOT), true);
  assert.equal(isAllowed("git status --porcelain=v1", ROOT), true);
  assert.equal(isAllowed("git diff --word-diff --stat=80 HEAD~1 HEAD", ROOT), true);
  assert.equal(isAllowed("git log -S readonly --oneline -3", ROOT), true);
  assert.equal(isAllowed("git range-diff HEAD~1 HEAD HEAD~2", ROOT), true);
  assert.equal(isAllowed("git --no-pager log --oneline -1", ROOT), true);
  assert.equal(isAllowed("awk 'x' f", ROOT), false);
  assert.equal(isAllowed("ls -ln scripts", ROOT), false, "-n은 ls 허용 옵션이 아니다");
});
check("MINOR-4: ls-remote URL·경로 인자와 merge-tree --write-tree는 거부, fetch 원격 이름은 설정과 대조한다", () => {
  assert.equal(isAllowed("git ls-remote /tmp/x", REPO_OK), false);
  assert.equal(isAllowed("git ls-remote origin", REPO_OK), true);
  assert.equal(isAllowed("git fetch nosuch", REPO_OK), false);
  assert.equal(isAllowed("git fetch origin", REPO_OK), true);
  assert.equal(isAllowed("git merge-tree --write-tree HEAD HEAD~1", REPO_OK), false);
});

// ---------- 5. 훅 진입점: 역할 판정, 거부 JSON, 다른 Agent 통과, 기존 가드 유지, 거부 뒤 파일 변화 0 ----------
const HOME = fs.mkdtempSync(path.join(SANDBOX, "home-"));
const hook = event => spawnSync(process.execPath, [ENTRY, "hook", "claude", "PreToolUse"], {
  input: JSON.stringify(event), encoding: "utf8", timeout: 20000,
  env: { PATH: process.env.PATH, HOME, XDG_STATE_HOME: path.join(HOME, "state"), XDG_CONFIG_HOME: path.join(HOME, "config") },
});
const bashEvent = (command, agent_type, extra = {}) => ({ tool_name: "Bash", tool_input: { command }, cwd: ROOT, ...(agent_type === undefined ? {} : { agent_type }), ...extra });
const ourDeny = r => {
  const out = r.stdout.trim();
  if (!out) return false;
  const j = JSON.parse(out.split("\n")[0]);
  return j.hookSpecificOutput?.permissionDecision === "deny" && String(j.hookSpecificOutput.permissionDecisionReason).includes("읽기 전용 Agent");
};

check("훅 진입점: 두 역할의 허용 밖 명령은 읽기 전용 거부 JSON을 낸다(명령 전문은 없다)", () => {
  for (const role of ROLES) {
    const r = hook(bashEvent("rm -rf /home/user/should-not-exist", role));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(ourDeny(r), true, `${role}: ${r.stdout}`);
    assert.equal(r.stdout.includes("should-not-exist"), false, "명령 전문이 출력됨");
  }
});
check("훅 진입점: 허용 명령은 이 가드가 거부하지 않는다", () => {
  for (const role of ROLES) {
    const r = hook(bashEvent("git status --short", role));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(ourDeny(r), false, r.stdout);
  }
});
check("훅 진입점: 값 삼킴·저장소 설정·비밀 재현도 훅 응답이 거부다", () => {
  for (const c of [`git show --pretty --output=${SANDBOX}/hook-out HEAD`, `git -C ${REPO_CFG} status`, `cat ${REPO_SECRET}/nested/.npmrc`, "cat /proc/self/status"]) {
    assert.equal(ourDeny(hook(bashEvent(c, "ops-runner", { cwd: REPO_OK }))), true, c);
  }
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
  assert.match(hook(bashEvent("gh pr merge 849 --squash", undefined)).stdout, /"deny"/);
});
check("거부된 명령은 실행되지 않는다: 거부 뒤 표식 파일이 생기지 않는다", () => {
  const marker = path.join(SANDBOX, "marker-should-not-exist");
  const r = hook(bashEvent(`touch ${marker}`, "ops-runner"));
  assert.equal(ourDeny(r), true);
  assert.equal(fs.existsSync(marker), false);
});

// ---------- 6. 판정 시간 (보고용) ----------
check("판정 시간: 허용·거부 표 전체 판정과 훅 전체 실행 시간을 잰다", () => {
  const all = [...COMMON_READS, ...ALLOWED_MISC, ...DENIED];
  const t0 = process.hrtime.bigint();
  for (const c of all) judge(c, REPO_OK);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const h0 = Date.now();
  const hookRun = hook(bashEvent(`node ${REPO_OK}/scripts/test-tracked.mjs`, "ops-runner", { cwd: REPO_OK }));
  const hookMs = Date.now() - h0;
  console.log(`  info: ${all.length}건 판정 ${ms.toFixed(1)}ms, 시험 실행 판정 포함 훅 1회 ${hookMs}ms (exit ${hookRun.status})`);
  assert.ok(ms < 60000, `판정 시간 ${ms}ms`);
});

fs.rmSync(SANDBOX, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
