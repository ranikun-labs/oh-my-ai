#!/usr/bin/env node
// RPL-364 평소 판정 고정 시험: 평범한 명령을 전체 훅 진입점(`oh-my-ai hook claude PreToolUse`)에 넣어 허용·거부가 바뀌지 않았는지 본다.
// 기대값은 가드 예외 처리를 바꾸기 전 커밋(794028966628)에서 같은 명령으로 얻은 결과다. 판정을 일부러 바꾼 변경만 기대값을 고친다.
// 다른 체크아웃과 비교할 때는 그 경로를 인자로 준다: node scripts/test-merge-boundary-guard-parity.mjs <저장소 경로>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const CLI = path.join(ROOT, "scripts", "oh-my-ai.mjs");
const SHA = "a".repeat(40);

// 여러 줄 커밋 메시지(heredoc 을 -m 에 넣는 흔한 형태)와 문서 heredoc.
const commit = (body) => `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;
const doc = (body, file = "notes.md") => `cat > ${file} <<'EOF'\n${body}\nEOF`;

// [기대값, 명령]. a=허용, d=거부. 글자 두 개는 [일반 저장소, 추적을 켠 저장소의 클라우드 세션] 순서다.
const CASES = [
  ["aa", "ls -la"],
  ["aa", "pwd && ls"],
  ["aa", "echo \"it's fine\""],
  ["aa", "echo 'a \"b\" c'"],
  ["aa", "echo $HOME ${USER:-none}"],
  ["aa", "printf '%s\\n' a b c | sort | uniq -c | sort -rn | head -5"],
  ["aa", "find . -name '*.mjs' -not -path './node_modules/*' | xargs wc -l | sort -n | tail -20 | awk '{print $1, $2}'"],
  ["aa", "for f in a b c; do echo \"$f\"; done"],
  ["aa", "for f in scripts/*.mjs; do node --check \"$f\" || exit 1; done"],
  ["aa", "while read -r line; do echo \"$line\"; done < list.txt"],
  ["aa", "if [ -f package.json ]; then npm test; else echo none; fi"],
  ["aa", "node -e 'console.log(1 + 1)'"],
  ["aa", "python3 - <<'PY'\nprint(\"it's ok\")\nPY"],
  ["aa", "npm run build 2>&1 | tail -20"],
  ["aa", "make test > out.log 2>&1; echo $?"],
  ["aa", "grep -rn \"foo(\" src | head"],
  ["aa", "sed -n '1,20p' README.md"],
  ["aa", "jq '.a[] | select(.b == \"c\")' x.json"],
  ["aa", "D=$(date +%F); echo \"$D\""],
  ["aa", "echo `date`"],
  ["aa", "(cd sub && ls) || true"],
  ["aa", "curl -s https://example.com/a?b=c&d=e"],
  ["aa", doc("plain text")],
  ["aa", doc("it's one apostrophe")],
  ["aa", doc("a lone ` backtick")],
  ["aa", doc("an open $( here")],
  ["aa", doc("```sh\nmake test\n```\ndon't skip it")],
  ["aa", "git status"],
  ["aa", "git status --short | wc -l"],
  ["aa", "git diff --stat HEAD~1"],
  ["aa", "git log --oneline -5"],
  ["aa", "git log --format='%h %s' | head -3"],
  ["aa", "git show HEAD:README.md | head"],
  ["aa", "git add -A && git status"],
  ["aa", "git switch -c feat/RPL-1-x"],
  ["aa", "git fetch origin dev"],
  ["aa", "git rebase origin/dev"],
  ["aa", "git stash list"],
  ["aa", "git branch --show-current"],
  ["aa", "git commit -m 'one line'"],
  ["aa", "git commit -m \"fix: it's done (RPL-1)\""],
  ["aa", "git commit -m 'title' -m 'body line'"],
  ["aa", "git commit -F msg.txt"],
  ["aa", commit("fix: plain title\n\nbody line")],
  ["aa", commit("fix: don't fail\n\nbody line")],
  ["aa", commit("fix: don't fail\n\nit's done")],
  ["aa", commit("fix: handle a lone ` in docs")],
  ["aa", commit("fix: call `make test` first")],
  ["aa", commit("fix: the user's file\n\n- first (see note)\n- second \"quoted\"")],
  ["aa", `git add -A && ${commit("docs: what's new")} && git log -1`],
  ["aa", doc("run git status, then don't forget a lone ` mark")],
  ["aa", doc("open $( in text about git log")],
  ["aa", doc("run `git status` first")],
  ["aa", "for r in a b; do git -C \"$r\" status --short; done"],
  ["aa", "git ls-files | xargs grep -l foo | sort | uniq | head -20 | tee out.txt"],
  ["aa", "B=$(git branch --show-current); echo \"on $B\""],
  ["aa", "gh pr view 1 --json title"],
  ["aa", "gh pr list --state open | head"],
  ["aa", "gh run list --limit 3"],
  ["aa", "gh api repos/o/r/pulls/1 --jq .title"],
  ["aa", "gh api \"repos/o/r/pulls/1/comments\" --paginate"],
  ["aa", "git push -u origin HEAD:feat/RPL-1-x"],
  ["aa", "git push origin feat/RPL-1-x"],
  ["dd", "git push origin dev"],
  ["dd", "git push origin HEAD:main"],
  ["dd", "git push --force origin feat/RPL-1-x"],
  ["dd", "git push origin 'HEAD:master"],
  ["dd", `${commit("fix: don't fail")} && git push origin feat/RPL-1-x`],
  ["dd", "gh pr merge 1 --rebase"],
  ["dd", `gh api -X PUT repos/o/r/pulls/1/merge -f merge_method=merge -f sha=${SHA}`],
  ["dd", "gh api -X PUT repos/o/r/pulls/1/merge -f merge_method=rebase"],
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl364-parity-"));
function makeRepo(name, optedIn) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, ".oh-my-ai"), { recursive: true });
  spawnSync("git", ["-C", dir, "init", "-q", "-b", "feat/RPL-1-x"]);
  spawnSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/ranikun-labs/oh-my-ai.git"]);
  if (optedIn) fs.writeFileSync(path.join(dir, ".oh-my-ai", "jira-tracking.enabled"), "");
  return dir;
}
const CONTEXTS = [
  { name: "일반 저장소", cwd: makeRepo("plain", false), cloud: false },
  { name: "추적 켠 저장소·클라우드", cwd: makeRepo("tracked", true), cloud: true },
];

function judge(command, ctx, home) {
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, "state") };
  delete env.CLAUDE_CODE_REMOTE;
  delete env.GH_REPO;
  if (ctx.cloud) env.CLAUDE_CODE_REMOTE = "true";
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "hook", "claude", "PreToolUse"], { cwd: ctx.cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("close", (status) => {
      const answers = out.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return {}; } });
      if (status !== 0) resolve(`종료 코드 ${status}`);
      else if (answers.some((o) => o.hookSpecificOutput?.permissionDecision === "deny")) resolve("d");
      else resolve("a");
    });
    child.stdin.end(JSON.stringify({ session_id: "rpl364-parity", hook_event_name: "PreToolUse", cwd: ctx.cwd, tool_name: "Bash", tool_input: { command } }));
  });
}

const jobs = CASES.flatMap(([want, command]) => CONTEXTS.map((ctx, k) => ({ want: want[k], command, ctx })));
const wrong = [];
let next = 0;
// 판정에는 시간 제한이 있으므로 동시에 너무 많이 돌리지 않는다.
await Promise.all(Array.from({ length: Math.min(4, os.cpus().length) }, async (_, id) => {
  const home = path.join(tmp, `home-${id}`);
  fs.mkdirSync(home);
  while (next < jobs.length) {
    const job = jobs[next++];
    const got = await judge(job.command, job.ctx, home);
    if (got !== job.want) wrong.push({ ...job, got });
  }
}));
fs.rmSync(tmp, { recursive: true, force: true });

const newDeny = wrong.filter((w) => w.got === "d").length;
const newAllow = wrong.filter((w) => w.want === "d").length;
for (const w of wrong) console.log(`not ok - [${w.ctx.name}] 기대 ${w.want}, 실제 ${w.got}: ${JSON.stringify(w.command).slice(0, 160)}`);
console.log(`명령 ${CASES.length}개 × 상황 ${CONTEXTS.length}개 = ${jobs.length}건, 다름 ${wrong.length} (새 거부 ${newDeny}, 새 허용 ${newAllow})`);
process.exit(wrong.length ? 1 : 0);
