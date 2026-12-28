#!/usr/bin/env node
// RPL-160: 조회·검수 Agent(ops-runner, independent-reviewer)의 Bash 호출을 승인된 명령 목록으로 제한하는 가드 시험.
// 임시 폴더·임시 HOME·임시 git 저장소만 쓴다. 실제 $HOME·~/.claude·~/.config는 읽거나 바꾸지 않는다.
// 거부 시험은 명령을 실행하지 않는다(판정만). 허용 시험도 실제 쓰기 명령은 넣지 않는다.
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
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "rpl160-readonly-guard-"));
const TMP_CLONE_DIR = path.join(SANDBOX, "clone");
const SHA = "0d4948752df00150e68583f9f16ae4d181354c54";
const ROLES = ["ops-runner", "independent-reviewer"];

let failed = 0;
let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error?.message ?? error).split("\n").slice(0, 4).join("\n  ")}`);
  }
}

// 임시 git 저장소: 추적 파일·추적 안 되는 파일·심볼릭 링크를 만든다(node <경로> 판정 시험용).
const FAKE = path.join(SANDBOX, "fakerepo");
fs.mkdirSync(path.join(FAKE, "scripts"), { recursive: true });
fs.writeFileSync(path.join(FAKE, "scripts", "test-tracked.mjs"), "console.log('ok');\n");
fs.writeFileSync(path.join(FAKE, "scripts", "test-tracked.sh"), "echo ok\n");
fs.writeFileSync(path.join(FAKE, "scripts", "validate-tracked.py"), "print('ok')\n");
const gitFake = args => execFileSync("git", ["-C", FAKE, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
gitFake(["init", "-q"]);
gitFake(["add", "."]);
gitFake(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);
fs.writeFileSync(path.join(FAKE, "scripts", "test-untracked.mjs"), "console.log('x');\n");
fs.writeFileSync(path.join(FAKE, "scripts", "test-modified.mjs"), "console.log('changed');\n");
gitFake(["add", "scripts/test-modified.mjs"]);
gitFake(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "m"]);
fs.writeFileSync(path.join(FAKE, "scripts", "test-modified.mjs"), "console.log('edited after commit');\n");
fs.symlinkSync(path.join(FAKE, "scripts", "test-tracked.mjs"), path.join(FAKE, "scripts", "test-link.mjs"));
fs.mkdirSync(path.join(TMP_CLONE_DIR, "x", ".git"), { recursive: true });
const TMP_LINK = path.join(SANDBOX, "to-repo");
fs.symlinkSync(ROOT, TMP_LINK);

const judge = (command, cwd = ROOT) => judgeReadonlyCommand(command, { cwd, tmpRoots: [fs.realpathSync(SANDBOX)] });
const isAllowed = (command, cwd) => judge(command, cwd).ok === true;

// 1) 허용 표: 검수·조회에서 실제로 쓰이는 형태와 목록의 각 명령.
const ALLOWED = [
  "git show HEAD --stat",
  `git -C ${ROOT} diff --stat HEAD~1 HEAD`,
  "git log --oneline -5",
  "git status --short",
  "git rev-parse --show-toplevel",
  "git ls-tree -r HEAD scripts",
  "git ls-files scripts/lib",
  "git ls-remote origin",
  "git grep -n 'readonly' -- scripts",
  "git merge-base HEAD origin/dev",
  "git cat-file -t HEAD",
  "git blame -L 1,5 -- scripts/lib/gh-api-read-allow.mjs",
  "git rev-list --count HEAD",
  "git branch --list 'feat/*'",
  "git worktree list",
  "git remote -v",
  "git fetch origin",
  "git merge-tree HEAD~1 HEAD",
  "git show HEAD:scripts/lib/gh-api-read-allow.mjs | sed -n '1,20p'",
  "git diff --name-only HEAD~1 HEAD | head -20",
  "gh api repos/ranikun-labs/oh-my-ai/pulls/849 --jq '.head.sha | .'",
  "gh pr view 849 --json headRefOid,title",
  "gh pr checks 849",
  "gh run list --limit 5 --json databaseId,status",
  "gh run view 123 --log-failed",
  "cat scripts/lib/gh-api-read-allow.mjs",
  "head -n 20 scripts/lib/gh-api-read-allow.mjs",
  "tail -n 5 scripts/lib/gh-api-read-allow.mjs",
  "wc -l scripts/lib/gh-api-read-allow.mjs",
  "ls -l -a scripts",
  "grep -n 'tokenize' scripts/lib/gh-api-read-allow.mjs",
  "grep -n 'a|b' scripts/lib/gh-api-read-allow.mjs",
  "rg -n 'x' scripts/lib",
  "find scripts/lib -name '*.mjs' -type f",
  "jq -r '.a | .b' scripts/fixtures/x.json",
  "sort -u scripts/lib/x.txt",
  "node scripts/test-agent-model-guard.mjs 2>&1 | tail -5",
  "node --check scripts/lib/readonly-agent-bash-guard.mjs",
  "echo '$HOME'",
  "date +%Y-%m-%d",
  "pwd",
  "cd scripts && git status --short",
  `git clone https://github.com/ranikun-labs/oh-my-ai.git ${TMP_CLONE_DIR}/fresh`,
  `git -C ${TMP_CLONE_DIR}/x checkout --detach ${SHA}`,
];
check("허용 표: 승인된 조회 명령 형태는 모두 통과한다", () => {
  const bad = ALLOWED.filter(c => !isAllowed(c));
  assert.deepEqual(bad.map(c => judge(c).code), [], `막힌 항목: ${bad.join(" | ")}`);
});

// 2) 거부 표: 우회 형태. 각 항목은 판정에서 거부돼야 한다.
const DENIED = [
  // git 전역 옵션·허용 밖 하위 명령·쓰기 옵션
  "git -c core.pager=x log", "git --exec-path=/x status", `git -C ${ROOT} -c x=y show HEAD`,
  "git --git-dir=/x status", '"git" "-c" core.x=y status', "git show --output=/tmp/x HEAD",
  "git show --textconv HEAD:x", "git diff --ext-diff", "git diff --no-index a b",
  "git grep -O vim x", "git grep --open-files-in-pager=vim x", "git grep -Ovim x",
  "git fetch --prune origin", "git fetch origin +refs/heads/x:refs/heads/x", "git fetch https://x.example/r.git",
  "git fetch ext::sh x", "git ls-remote ext::sh", "git ls-remote https://x@host/r.git",
  "git branch -D x", "git branch newname", "git branch -m a b", "git push origin HEAD",
  "git stash", "git reset --hard", "git checkout -- x", "git commit -m x", "git rm x", "git clean -fd",
  "git config --list", "git remote add x y", "git remote remove x", "git worktree add x",
  "git cat-file --batch", "git blame --contents x f", "git rev-parse --git-path x",
  // 우회: 절대 경로·command 접두어·변수 대입·따옴표 분할된 다른 명령
  "/usr/bin/git status", "command git status", "env git status", "FOO=1 git status", "./git status",
  '"r"m x', "git-status", "\u00a0git status", "git\u3000status",
  // 연결자·치환·리디렉션·백그라운드·줄바꿈·서브셸·예약어
  "git status; rm x", "git status && rm x", "git status || rm x", "git status | tee x",
  "echo $(id)", "echo `id`", "cat <(ls)", "cat x &", "cat x\nrm y", "cat x\rrm y",
  "(rm x)", "{ rm x; }", "for f in a; do rm $f; done", "if true; then rm x; fi",
  "cat *.mjs", "cat scripts/lib/*.mjs", 'echo "$HOME"', "echo hi #x", "echo !x",
  "echo x > out", "echo x >> out", "echo x >&2", "cat x 2>&2", "tr a b < x", "cat x 2>/tmp/e",
  "echo x 1>/dev/null", "echo ~/x", "cat ~", "cat x;",
  // 허용 목록 밖 명령과 실행기
  "rm -rf x", "npm test", "npx x", "make test", "awk 'x' f", "perl -e x", "xargs rm", "tee out",
  "python3 -c 'x'", "node -e 'x'", "node -p x", "node --eval x", "node --import x",
  "node scripts/lib/readonly-agent-bash-guard.mjs", "node scripts/test-agent-model-guard.mjs --import=x",
  // gh 쓰기·비밀·허용 밖
  "gh api -X POST repos/x/y/issues", "gh api graphql", "gh api -H 'x: y' repos/x", "gh api repos/x -f a=b",
  "gh api repos/x --jq '.a | env'", "gh pr merge 849 --squash", "gh pr view 849 --web", "gh run view 1 --web",
  "gh pr view https://github.com/x/y/pull/1", "gh pr view 1 -R 'x y'", "gh pr checks 1 --watch",
  "gh run list --json x --template '{{.}}'", "gh auth token", "gh auth status -t", "gh secret list",
  // 비밀·환경 노출
  "env", "printenv", "printenv HOME", "cat .env", "head -n 1 .env.local",
  "cat /root/.config/gh/hosts.yml", "jq . /root/.config/oh-my-ai/model-policy.json",
  "cat /proc/self/environ", "git show HEAD:.env", "git grep -n x -- .env", "git cat-file -p HEAD:.env",
  // 파일 읽기 명령의 쓰기·실행 옵션
  "sed -i 's/a/b/' x", "sed -n '1w /tmp/x' f", "sed -n 'e id' f", "sed 's/a/b/' x", "sed -n -f s.sed f",
  "find . -exec rm {} ;", "find . -delete", "find . -fprint /tmp/x", "find scripts -name x -exec cat {} \\;",
  "sort -o out in", "sort --compress-program=sh x", "sort -T /tmp x", "grep -r x .", "grep --pre=sh x f",
  "rg --pre=sh x f", "rg -z x f", "rg --hidden x .", "uniq in out", "date -s '2020'", "date -f x",
  "jq -f filter.jq x", "jq --arg a b . x", "jq '$ENV' x", "jq 'env' x", "cut -d '' -f1 x",
  // 시험 실행 경로 규칙
  "bash scripts/test-routing-fixtures.sh.bak", "python3 scripts/validate-x.py", "python3 -I -c 'x'",
  "node $HOME/x.mjs", "node scripts/test-agent-model-guard.mjs; rm x",
  // cd 규칙
  "cd /nonexistent && git status", "cd scripts; git status", "cd scripts | git status", "cd",
  // clone·checkout 임시 폴더 규칙
  "git clone https://x.example/r.git /home/user/x", "git clone https://x.example/r.git /tmp/../etc/x",
  `git clone --template=/x https://x.example/r.git ${TMP_CLONE_DIR}/a1`,
  `git clone ext::sh ${TMP_CLONE_DIR}/a2`, `git clone https://x.example/r.git ${TMP_LINK}/clone-link`,
  `git -C ${ROOT} checkout --detach ${SHA}`, `git -C ${TMP_LINK} checkout --detach ${SHA}`,
  `git -C ${TMP_CLONE_DIR}/x checkout -f ${SHA}`, `git -C ${TMP_CLONE_DIR}/x checkout main`,
  `git -C ${TMP_CLONE_DIR}/x checkout --detach ${SHA} -- x`,
];
check("거부 표: 우회·쓰기·비밀·허용 밖 형태는 모두 거부된다", () => {
  const passedWrongly = DENIED.filter(c => isAllowed(c, ROOT));
  assert.deepEqual(passedWrongly, [], `잘못 통과: ${passedWrongly.join(" | ")}`);
});

check("거부 표: 붙여쓴 옵션·--옵션=값·절대 경로 git은 거부 사유가 있다", () => {
  assert.equal(judge("git -Ovim x").ok, false);
  assert.equal(judge("git grep -O vim x").ok, false);
  assert.equal(judge("/usr/bin/git status").name, "/usr/bin/git");
});

// 3) 실제 쓰인 형태(검수 기록의 예)는 통과해야 한다.
check("검수에서 쓰인 형태: git -C 경로 diff --stat A B, gh api --jq, git show | sed, node 시험 | tail 은 통과", () => {
  assert.equal(isAllowed(`git -C ${ROOT} diff --stat ${SHA} HEAD`), true);
  assert.equal(isAllowed("gh api repos/x/y/pulls/1 --jq '.head | .sha'"), true);
  assert.equal(isAllowed(`git show ${SHA}:scripts/lib/gh-api-read-allow.mjs | sed -n '1,20p'`), true);
  assert.equal(isAllowed(`node ${ROOT}/scripts/test-agent-model-guard.mjs 2>&1 | tail -5`), true);
});

// 4) 시험 실행: 추적되고 HEAD와 같은 파일만 허용한다.
check("node 시험 경로: 추적·HEAD 일치 파일은 통과, 추적 안 됨·수정됨·심볼릭 링크·다른 이름은 거부", () => {
  assert.equal(isAllowed("node scripts/test-tracked.mjs", FAKE), true);
  assert.equal(isAllowed("node scripts/test-untracked.mjs", FAKE), false);
  assert.equal(isAllowed("node scripts/test-modified.mjs", FAKE), false);
  assert.equal(isAllowed("node scripts/test-link.mjs", FAKE), false);
  assert.equal(isAllowed("node scripts/lib/x.mjs", FAKE), false);
  assert.equal(isAllowed("node ../scripts/test-tracked.mjs", path.join(FAKE, "scripts")), true);
});
check("bash·python3 시험 경로도 같은 조건을 따른다", () => {
  assert.equal(isAllowed("bash scripts/test-tracked.sh", FAKE), true);
  assert.equal(isAllowed("bash scripts/test-untracked.sh", FAKE), false);
  assert.equal(isAllowed("python3 -I scripts/validate-tracked.py", FAKE), true);
  assert.equal(isAllowed("python3 -I scripts/validate-untracked.py", FAKE), false);
});

// 5) 명령 단위 판정은 상대 경로·임시 폴더 규칙을 cwd 기준으로 본다.
check("clone 목적지: 심볼릭 링크로 임시 폴더 밖을 가리키면 거부, 안이면 통과", () => {
  assert.equal(isAllowed(`git clone https://x.example/r.git ${TMP_LINK}/c`), false);
  assert.equal(isAllowed(`git clone https://x.example/r.git ${TMP_CLONE_DIR}/c`), true);
  assert.equal(isAllowed("git clone https://x.example/r.git ../escape", ROOT), false);
});

// 6) 훅 진입점: 역할 판정, 거부 JSON, 다른 Agent 통과, 기존 가드 유지, 거부 뒤 파일 변화 0.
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
check("기존 병합·push 가드는 두 역할에서도 거부한다(순서 뒤에 있어도 여전히 거부)", () => {
  for (const role of ROLES) {
    const merge = hook(bashEvent("gh pr merge 849 --squash", role));
    assert.match(merge.stdout, /"deny"/, `${role} merge`);
    const push = hook(bashEvent("git push origin master", role));
    assert.match(push.stdout, /"deny"/, `${role} push`);
  }
  assert.match(hook(bashEvent("gh pr merge 849 --squash", undefined)).stdout, /"deny"/);
});
check("거부된 명령은 실행되지 않는다: 거부 뒤 표식 파일이 생기지 않는다", () => {
  const marker = path.join(SANDBOX, "marker-should-not-exist");
  const r = hook(bashEvent(`touch ${marker}`, "ops-runner"));
  assert.equal(ourDeny(r), true);
  assert.equal(fs.existsSync(marker), false);
});

// 7) 판정 시간: 거부·허용 표 전체를 한 번씩 판정하고 시간을 잰다(보고용).
check("판정 시간: 판정 함수 한 번은 밀리초 단위다(허용·거부 표 전체)", () => {
  const all = [...ALLOWED, ...DENIED];
  const t0 = process.hrtime.bigint();
  for (const c of all) judge(c, FAKE);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  info: ${all.length}건 판정 ${ms.toFixed(1)}ms (git HEAD 확인 포함, 평균 ${(ms / all.length).toFixed(2)}ms)`);
  assert.ok(ms < 60000, `판정 시간 ${ms}ms`);
});

fs.rmSync(SANDBOX, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
