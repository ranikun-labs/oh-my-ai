#!/usr/bin/env node
// RPL-185 재현 테스트. 차단 기대 케이스는 2026-12-02 실측에서 settings deny를 통과한 우회 3종을 포함한다
// (RPL-185 댓글 10927·10951). 현재 브랜치 조회는 주입해 실제 git·원격에 닿지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePushGuard } from "./lib/push-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ev = (command, cwd = here) => ({ tool_name: "Bash", cwd, tool_input: { command } });
const onFeature = { resolveBranch: () => "feat/RPL-185-x" };
const onMaster = { resolveBranch: () => "master" };
const verdict = (command, opts = onFeature) => (evaluatePushGuard(ev(command), opts)?.hookSpecificOutput?.permissionDecision ?? "allow");

// RPL-392: xargs는 입력을 인자로 바꾸므로 입력 연결이 붙은 push는 인자를 알 수 없다. Jira 가드 시험도 같은 목록을 쓴다.
const xargsInput = JSON.parse(readFileSync(path.join(here, "fixtures", "push-guard-xargs-input.json"), "utf8"));

const blocked = [
  ...xargsInput,
  // 2026-12-02 실측 우회 3종
  "git push --dry-run origin HEAD:master",
  "git push --dry-run origin +HEAD:refs/heads/x",
  "git -C . push --force --dry-run origin HEAD:refs/heads/x",
  // 변형
  "git push -f origin feat/x",
  "git push -uf origin feat/x",
  "git push origin :master",
  "git push origin --delete main",
  "git push origin HEAD:refs/heads/master",
  "git push --force-with-lease origin master",
  "git push --mirror origin",
  "git push --all origin",
  "X=1 git push origin HEAD:master",
  "env git push origin HEAD:master",
  "bash -c 'git push origin HEAD:master'",
  "echo $(git push origin HEAD:master)",
  "eval git push -f origin x",
  "cd /tmp && git push origin master",
  "git push origin feat/x; git push origin master",
  "gh pr merge 1",
  "gh pr merge 1 --rebase",
  "git push origin 'HEAD:master",          // 따옴표 미종결 → fail-closed
  // 검수 1차(05ed47c) MAJOR M1: 셸 제어 구문 안
  "if gh pr checks 356; then gh pr merge 356 --squash; fi",
  "if true; then git push -f origin x; fi",
  "! git push -f origin x",
  "{ git push -f origin x; }",
  "while false; do git push --mirror origin; done",
  "for b in x; do git push -f origin $b; done",
  // M2: gh 전역 옵션 뒤 pr merge
  "gh -R ranikun-labs/oh-my-ai pr merge 356 --squash",
  "gh --repo x/y pr merge 1",
  "gh --repo=x/y pr merge 1",
  // MINOR 1: 값을 받는 래퍼 옵션
  "timeout -s KILL 30 git push -f origin feat/x",
  "env -u FOO git push --mirror origin",
  "sudo -u me git push --all origin",
  "env -u X gh pr merge 1",
  // MINOR 2: matching·glob refspec(= --all)
  "git push origin :",
  "git push origin '*:*'",
  "git push origin 'refs/heads/*:refs/heads/*'",
  // MINOR 3: 붙여 쓴 리다이렉션
  "git push origin master>/dev/null",
  "git push origin master 2>/dev/null",
  // RPL-392: 옵션에 붙거나 앞에 온 출력 연결이 강제 push·전체 push·삭제를 가리면 안 된다
  "git push origin HEAD:feat/x --force>/dev/null 2>&1",
  "git push >| o --force origin HEAD:feat/x",
  "git push origin>|o +HEAD:feat/x",
  "git push >|o -f origin HEAD:feat/x",
  "git push --force&> o origin HEAD:feat/x",
  "git push -f>o origin HEAD:feat/x",
  "2>&1 git push --force origin HEAD:feat/x",
  "git push --mirror>o origin",
  "git push >|o origin :master",
  // RPL-392: 숫자가 섞인 묶음 짧은 옵션, 두 자리 이상·이름 붙은 fd 출력 연결 뒤의 push
  "git push -f4 origin feat/x",
  "git push -u4f origin feat/x",
  "10>o git push origin dev",
  "{fd}>o git push origin dev",
  "git 10>o push origin dev",
  "git -C . {fd}>o push origin dev",
  "10>o gh pr merge 1",
  "bash -c '10>o git push origin dev'",
  // 쉼표가 든 중괄호 전개는 fd가 아니라 원격·refspec 단어다
  "git push {origin,}>o +feat/RPL-1-x",
  "git push {origin,feat/RPL-1-a}>o +feat/RPL-1-b",
  "git push {origin,}>o :",
  "git push {origin,}<o +feat/RPL-1-x",
  "git push {origin,}<o :",
  // 옵션 값·환경 대입에 든 `git`은 명령이 아니다
  "sudo -u git env 10>o git push origin dev",
  "env A=/srv/git B=1 10>o git push origin dev",
  "sudo -u git timeout 5 10>o git push origin dev",
  "sudo -u git env 10>o git push -f origin feat/RPL-1-x",
  "env -C /srv/git A=1 10>o git push origin dev",
  // `--` 뒤 인용된 단어는 출력 연결이 아니다
  "git push -- '<x' +feat/RPL-1-x",
  "git push -- origin 'refs/heads/a>*:refs/heads/*'",
  // RPL-392: 줄여 쓴 긴 옵션도 원래 옵션과 같게 본다
  ...["--forc", "--fo", "--mir", "--m", "--al", "--b", "--bran"].map((o) => `git push ${o} origin feat/x`),
  "git push --push-o v origin +feat/x",
  // RPL-392: 입력 연결은 어디에 있어도 뒤 명령·옵션을 가리지 않는다
  ...["</dev/null", "< /dev/null", "<<<x", "<<< 'a b'", "0<x", "10<x", "{fd}<x", "<&3", "<& 3", "<>x", "< $F", ">o <x"].map((r) => `${r} git push origin dev`),
  "<<E git push -f origin feat/x\nE",
  "</dev/null gh pr merge 1",
  "env </dev/null git push -f origin feat/x",
  "git </dev/null push -f origin feat/x",
  "git push --force</dev/null origin feat/x",
  "bash -c '<x git push origin dev'",
  // RPL-499: dev 는 통합 브랜치라 직접 push 도 차단한다(master·main과 같은 계약)
  "git push origin dev",
  "git push origin HEAD:dev",
  "git push origin HEAD:refs/heads/dev",
  "git push origin +HEAD:dev",
  "git push origin :dev",
  "git push origin --delete dev",
  "git push --force-with-lease origin dev",
  "git push origin dev>/dev/null",
];
// M3: refspec 자리 셸 치환 → 현재 브랜치로 판정 (현재 브랜치가 master면 차단)
const substitution = [
  "git push -u origin $(git branch --show-current)",
  "git push origin \"$(git rev-parse --abbrev-ref HEAD)\"",
  "git push origin HEAD:$(git branch --show-current)",
  "git push origin `git branch --show-current`",
];
const allowed = [
  "git push -u origin feat/RPL-185-x",
  "git push --dry-run origin feat/x",
  "git push origin feat/dev-compat-x",                   // RPL-499: dev 를 부분 문자열로 포함한 작업 브랜치는 허용
  "git push origin dev2",                                // RPL-499: 이름이 dev 로 시작해도 정확히 dev 가 아니면 허용
  "git push --force-with-lease origin feat/RPL-185-x",  // 팀 rebase 흐름(.claude/settings.json allow)
  "git push --force-with-lease=feat/x:0123456 origin HEAD:feat/x 2>&1",
  "git push --force-with-lease=feat/x:0123456>|o origin HEAD:feat/x",
  ...["-4", "-6", "-q", "-v", "-u4", "-4of"].map((o) => `git push ${o} origin feat/x`), // RPL-392: `-4of`의 f는 push-option 값
  "10>o git push origin feat/x",
  // RPL-392: 줄여 쓴 안전한 옵션, 입력 연결이 붙은 정상 push, 따옴표 안 글자
  ...["--force-w=feat/x:0123456", "--dry", "--ta", "--no-v", "--set-up", "--prog"].map((o) => `git push ${o} origin HEAD:feat/x`),
  ...["git push -u origin feat/x </dev/null", "</dev/null git push -u origin feat/x", "git push origin feat/x 2>&1 </dev/null | tail -3"],
  "echo '</dev/null git push --force origin dev'",
  ...["xargs git push origin HEAD:feat/x 2>&1", "xargs git add < files.txt && git push origin feat/x", "xargs git push origin HEAD:feat/x >o", "git push origin HEAD:feat/xargs </dev/null", "git push origin xargs </dev/null"],
  "git commit -m '<x git push --forc origin dev'",
  "git push",                                            // 현재 브랜치 = 작업 브랜치
  "git status && git log -1",
  "echo 'git push origin master는 금지'",                 // 문자열 안 문구는 명령이 아님
  "gh pr view 1",
  "gh -R x/y pr view 1",
  // MINOR 4: 대상 브랜치가 명시된 작업 브랜치 push는 cd·저장소 불명이어도 허용
  "cd /home/user/rpl185 && git push -u origin feat/x",
  "cd /tmp && git push origin feat/x",
  "if git diff --quiet; then git push -u origin feat/x; fi",
  "gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/1/merge -f merge_method=rebase -f sha=" + "a".repeat(40), // RPL-332/366 소관
];

let failures = 0;
for (const c of blocked) if (verdict(c) !== "deny") { failures += 1; console.error(`차단돼야 함: ${c}`); }
for (const c of allowed) if (verdict(c) !== "allow") { failures += 1; console.error(`허용돼야 함: ${c}`); }
for (const c of substitution) {
  if (verdict(c, onMaster) !== "deny") { failures += 1; console.error(`master 위에서 차단돼야 함: ${c}`); }
  if (verdict(c, onFeature) !== "allow") { failures += 1; console.error(`작업 브랜치에서 허용돼야 함: ${c}`); }
  if (verdict(c, { resolveBranch: () => null }) !== "deny") { failures += 1; console.error(`브랜치 확인 불가면 차단돼야 함: ${c}`); }
}
// 검수 2차(a931f87) MAJOR: 현재 브랜치는 훅 cwd가 아니라 push 대상 저장소(-C) 기준으로 조회해야 한다.
const byDir = (map) => ({ resolveBranch: (dir) => map[dir] ?? null });
const dirs = byDir({ [here]: "feat/RPL-185-x", "/repo/onmaster": "master", "/repo/onfeat": "feat/y" });
for (const c of [
  "git -C /repo/onmaster push",
  "git -C /repo/onmaster push -u origin HEAD",
  "git -C /repo/onmaster push origin $(git -C /repo/onmaster branch --show-current)",
  "GIT_DIR=/x/.git git push",                     // 대상 저장소 미확정 + 현재 브랜치 의존 → 차단
  "git --git-dir=/x/.git push origin HEAD",
  "git --work-tree /x push",
]) if (verdict(c, dirs) !== "deny") { failures += 1; console.error(`대상 저장소 기준 차단돼야 함: ${c}`); }
for (const c of ["git -C /repo/onfeat push -u origin HEAD", "git -C /repo/onfeat push"]) {
  if (verdict(c, dirs) !== "allow") { failures += 1; console.error(`대상 저장소 기준 허용돼야 함: ${c}`); }
}
// 검수 2차 MINOR: 값 없는 래퍼 옵션(env -i, time -p 등) 뒤 명령을 건너뛰면 안 된다
for (const c of ["env -i git push -f origin x", "env -i gh pr merge 1", "time -p git push -f origin x", "command -p git push -f origin x", "sudo -i git push -f origin x", "xargs -p git push -f origin x", "gh pr -R x/y merge 1", "gh pr --repo=x/y merge 1"]) {
  if (verdict(c) !== "deny") { failures += 1; console.error(`차단돼야 함: ${c}`); }
}
if (verdict("time -p git push", onMaster) !== "deny") { failures += 1; console.error("master 위 time -p git push 차단돼야 함"); }
// 띄어 쓴 리다이렉션 대상 파일은 refspec이 아니다
if (verdict("git push origin > /tmp/push.log 2>&1", onMaster) !== "deny") { failures += 1; console.error("리다이렉션 파일을 refspec으로 오인"); }
for (const c of ["git push 10>o origin", "git push {fd}>o origin", "git push -- 10>o origin"]) {
  if (verdict(c, onMaster) !== "deny") { failures += 1; console.error(`fd 출력 연결을 원격으로 오인: ${c}`); }
}
if (verdict("git push origin feat/x2>/dev/null") !== "allow") { failures += 1; console.error("브랜치 이름 끝 숫자 오절단"); }
if (verdict("git push origin master2>/dev/null") !== "allow") { failures += 1; console.error("master2는 보호 브랜치가 아님"); }
// RPL-392: 감싸는 명령·옵션 × 연결 × 위험한 push를 조합해 push 가드 혼자 모두 거부하는지 본다. 가드가 모르는 옵션(--unknown-opt)도 넣어,
// 옵션 목록이 아니라 구조로 막는지 확인한다. 같은 조합의 안전한 push는 입력을 인자로 바꾸는 xargs가 아니면 허용돼야 한다.
{
  const wrappers = ["", "env A=1 ", "command ", "nohup ", "exec -a n ", "exec -a $N ", "sudo --unknown-opt v ", "nice --unknown-opt v ", "timeout --unknown-opt v 5 ", "stdbuf --unknown-opt v ", "HOME=/h bash -c '", "bash -c 'exec -a n "];
  const feeders = ["", "xargs ", "xargs -n1 ", "xargs --unknown-opt v ", "xargs --unknown-opt $V "];
  const joins = ["", "</dev/null", "< f", "<<< v", "<&3", "<> f", "< $F", "< <(cat f)", "10<f", ">o", "2>&1", "> >(tee o)"];
  const dangerous = ["origin dev", "origin HEAD:refs/heads/master", "origin :main", "--force origin feat/x", "-f origin feat/x", "origin +feat/x", "--mirror origin", "--all origin", "--mir origin"];
  let combos = 0;
  for (const w of wrappers) for (const f of feeders) for (const j of joins) {
    const quote = w.includes("'") ? "'" : "";
    const lines = (args) => [`${w}${f}git push ${args} ${j}${quote}`, `${w}${f}git ${j} push ${args}${quote}`, ...(quote ? [] : [`${j} ${w}${f}git push ${args}`])];
    for (const args of dangerous) for (const c of lines(args)) { combos += 1; if (verdict(c) !== "deny") { failures += 1; console.error(`조합: 차단돼야 함: ${c}`); } }
    if (f && /</u.test(j)) for (const c of lines("origin HEAD:feat/x")) { combos += 1; if (verdict(c) !== "deny" && !j.startsWith("> ")) { failures += 1; console.error(`조합(xargs 입력): 차단돼야 함: ${c}`); } }
    else for (const c of lines("origin HEAD:feat/x")) { combos += 1; if (verdict(c) !== "allow") { failures += 1; console.error(`조합: 허용돼야 함: ${c}`); } }
  }
  assert.ok(combos > 15000, `조합 수 ${combos}`);
}
// RPL-392: git 별칭도 같은 조합으로 본다. 명령 글자에 push가 없어도 별칭이 push면 판정한다.
{
  const repo = mkdtempSync(path.join(os.tmpdir(), "rpl392-alias-"));
  const plain = mkdtempSync(path.join(os.tmpdir(), "rpl392-plain-"));
  const git = (...args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "feat/x");
  const aliases = { pf: "push --force", pq: 'push "--force"', pd: "push origin dev", ps: "push", shf: "!git push --force", shfn: "!f() { git push \"$@\"; }; f", shd: "!git push origin dev", opt: "-c a.b=c push --force", ch: "ps --force", shp: "!git push -u origin HEAD", st: "status", lg: "!git log --oneline", bad: "!echo 'x", status: "push --force" };
  for (const [name, value] of Object.entries(aliases)) git("config", `alias.${name}`, value);
  const at = (command, cwd = repo) => (evaluatePushGuard(ev(command, cwd), onFeature)?.hookSpecificOutput?.permissionDecision ?? "allow");
  const expectAt = (want, command, cwd) => { const got = at(command, cwd); if (got !== want) { failures += 1; console.error(`별칭: ${want}여야 함(실제 ${got}): ${command}`); } };
  const danger = ["pf origin feat/x", "pq origin feat/x", "pd", "ps origin dev", "ps origin +feat/x", "shf origin feat/x", "shfn --force origin feat/x", "shfn origin dev", "shd", "opt origin feat/x", "ch origin feat/x"];
  const safe = ["ps origin feat/x", "ps", "shp", "st", "lg -3", "bad", "status", "log -1", "nosuch x", "lfs pull"];
  for (const w of ["", "env A=1 ", "exec -a n ", "timeout --unknown-opt v 5 ", "bash -c '", "HOME=/h bash -c '"]) for (const f of ["", "xargs ", "xargs --unknown-opt v "]) for (const j of ["", "</dev/null", "<<< v", "< <(cat f)", ">o", "2>&1"]) {
    const line = (args) => `${w}${f}git ${args} ${j}${w.includes("'") ? "'" : ""}`;
    for (const args of danger) expectAt("deny", line(args));
    // xargs는 입력을 인자로 바꾸므로 push 별칭에 입력 연결이 붙으면 거부한다. push와 무관한 별칭은 그래도 허용한다.
    for (const args of safe) expectAt(f && j.includes("<") && /^(ps|shp)/u.test(args) ? "deny" : "allow", line(args));
  }
  // 명령줄에서 만든 별칭, 디렉터리를 옮긴 줄의 별칭, 저장소를 모를 때
  for (const c of ["git -c alias.x='push --force' x origin feat/x", "git -c alias.x='!git push origin dev' x", "git --config-env=alias.x=V x", "git -c alias.pf=status -c alias.pf='push -f' pf origin feat/x", "cd . && git pf origin feat/x", `cd /tmp && git -C ${repo} pf origin feat/x`]) expectAt("deny", c);
  for (const c of ["git -c alias.x=status x", "cd . && git st", "cd sub && git commit -m x", "git -C $D nosuch", "git -C /no/such/dir nosuch", "git commit -m \"$(cat <<'E'\nit's (a) <( b\nE\n)\"", "echo git pf", "ls ~/git && make", "xargs git < list.txt", "$GIT nosuch"]) expectAt("allow", c);
  // 저장소가 아닌 폴더, 없는 폴더, 깨진 설정에서는 push와 무관한 명령을 막지 않는다.
  for (const cwd of [plain, "/no/such/dir"]) for (const c of ["git st", "git nosuch", "git status", "git log -1"]) expectAt("allow", c, cwd);
  // git 조회가 끝나지 않으면: 내장 명령은 조회하지 않으므로 허용, 이름을 모르는 명령은 push일 수 있어 거부한다.
  writeFileSync(path.join(plain, "git"), "#!/bin/sh\nsleep 10\n"); chmodSync(path.join(plain, "git"), 0o755);
  const PATH = process.env.PATH;
  process.env.PATH = `${plain}:${PATH}`;
  for (const c of ["git status", "git log -1", "git add a && git commit -m x", "ls"]) expectAt("allow", c);
  expectAt("deny", "git nosuch");
  process.env.PATH = PATH;
  writeFileSync(path.join(repo, ".git", "config"), "[broken\n");
  for (const c of ["git st", "git nosuch", "git status"]) expectAt("allow", c);
  for (const dir of [repo, plain]) rmSync(dir, { recursive: true, force: true });
}
// 감싼 명령의 인자 없는 push도 현재 브랜치로 판정한다.
assert.equal(verdict("exec -a n git push", onMaster), "deny");
assert.equal(verdict("exec -a n git push", onFeature), "allow");
// heredoc 본문의 닫히지 않은 `<(`는 글자다. 오류로 막지 않고, 뒤의 위험한 push는 계속 본다.
assert.equal(verdict("cat <<E\na <( b\nE\ngit push origin feat/x"), "allow");
assert.equal(verdict("cat <<E\na >( b\nE\ngit push origin feat/x"), "allow");
assert.equal(verdict("cat <<E\na <( b\nE\ngit push origin dev"), "deny");
// 인자 없는 push: 현재 브랜치가 master면 차단, 확인 불가면 차단
assert.equal(verdict("git push", onMaster), "deny");
assert.equal(verdict("git push origin HEAD", onMaster), "deny");
assert.equal(verdict("git push", { resolveBranch: () => null }), "deny");
// Bash 외 도구는 관여하지 않음
assert.equal(evaluatePushGuard({ tool_name: "Write", tool_input: { command: "git push -f" } }), null);

// 훅 진입점: 차단 시 JSON deny, 허용 시 무출력, 깨진 입력은 무출력
const hook = path.join(here, "push-guard-hook.mjs");
const runHook = (input) => spawnSync(process.execPath, [hook], { input, encoding: "utf8" });
const denied = runHook(JSON.stringify(ev("git push -f origin x")));
assert.equal(denied.status, 0);
assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
assert.equal(runHook(JSON.stringify(ev("git status"))).stdout, "");
assert.equal(runHook("{not json").stdout, "");

// RPL-392: 큰 입력도 훅 시간(5초) 안에 끝나고, 시간을 넘긴 판정은 거부한다. 정상 크기의 반복 입력은 막지 않는다.
const timed = (command, opts) => { const t = Date.now(); const v = verdict(command, opts); return { v, ms: Date.now() - t }; };
for (const [label, command, expected] of [
  ["별칭 조회가 많은 줄", "git zz;".repeat(4000) + "git push origin feat/x", "deny"],
  ["위험 단어 검사", "git ".repeat(60000), "allow"],
  ["되풀이되는 중괄호", "git push origin feat/x; echo " + '"{a['.repeat(60000), "deny"],
  ["큰 일반 글자", "git commit -m '" + "git x ".repeat(20000) + "' && git push origin feat/x", "allow"],
]) {
  const { v, ms } = timed(command);
  if (v !== expected || ms > 3000) { failures += 1; console.error(`큰 입력(${label}): 기대 ${expected}, 실제 ${v}, ${ms}ms`); }
}

assert.equal(failures, 0, `${failures}건 실패`);
console.log(`push-guard: PASS (차단 ${blocked.length + 3} · 허용 ${allowed.length} · 셸 치환 ${substitution.length}×3 · 훅 진입점 3)`);
