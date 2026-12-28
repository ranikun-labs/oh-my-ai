// RPL-185: Claude PreToolUse(Bash) 위험 push·병합 차단 (settings 문자열 deny의 2차 방어).
//
// 막는 것:
//   1. 보호 브랜치(master·main·dev)로 가는 push — HEAD:master, refs/heads/master, +HEAD:master, 인자 없는 push(현재 브랜치가 보호 브랜치) 포함
//   2. 보호 브랜치 원격 삭제 — `:master`, `--delete master`
//   3. 강제 push — `--force`, `-f`, `+refspec`, `--mirror`, `--all`. 단 `--force-with-lease`는 보호 브랜치가 아니면 허용(팀 rebase 흐름, .claude/settings.json allow와 일치)
//   4. `gh pr merge` — 병합은 검수 고정 HEAD 경로(RPL-332 gh api rebase 허용 훅)로만 한다
//   5. 해석 실패(따옴표 미종결 등)이거나 대상 저장소를 확정할 수 없는 push — fail-closed 차단
//
// 하지 않는 것: `gh api .../merge` 판정은 RPL-332(허용)·RPL-366(검수 영수증)이 맡는다. 겹치면 결정이 엇갈리므로 손대지 않는다.
// 한계: 스크립트 파일·cd로 옮겨 간 저장소에만 있는 git alias·다른 런타임 subprocess는 못 본다. 최종 방어는 GitHub Ruleset(master).
//
// 명령 해석은 jira-tracking-guard.mjs의 공용 분석기를 쓴다. 두 가드가 같은 해석으로 판정하도록 해석을 고칠 때는 그 파일 한 곳만 고친다.

import { commandEvents, denyEitherReading, fullPushOption, judgeSpawn, parseShellCommands, pushBranchName } from "./jira-tracking-guard.mjs";
import { COMMAND_PARSE_FAILED, GUARD_RECOVERY_HINT, bashOpaque, isCommandParseFailure } from "./guard-failure-deny.mjs";

// RPL-264: dev 는 기본 통합 브랜치이므로 직접 push 를 막는다(PR 병합만). main 은 승격 브랜치다. master 는 호환 경로로 계속 보호한다.
export const PROTECTED_BRANCHES = new Set(["master", "main", "dev"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "builtin", "nice", "timeout", "sudo", "xargs", "stdbuf"]);
// 셸 예약어: `if …; then git push …` 의 `then` 처럼 명령 앞에 붙는다(검수 M1).
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "case", "esac", "select"]);
// 래퍼별로 다음 단어를 값으로 받는 옵션 (검수 1차 MINOR 1). 래퍼마다 다르게 둔다:
// 공통 목록으로 두면 `env -i git …`·`time -p git …`처럼 값 없는 옵션 뒤 명령을 값으로 오인한다 (검수 2차 MINOR 1).
const WRAPPER_VALUE_FLAGS = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-U", "--other-user", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir", "-r", "--role", "-t", "--type", "-T", "--command-timeout"]),
  nice: new Set(["-n", "--adjustment"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  xargs: new Set(["-n", "-L", "-s", "-P", "-I", "-E", "-d", "-a", "--max-args", "--max-lines", "--max-chars", "--max-procs", "--delimiter", "--arg-file"]),
};
// gh 전역 옵션 중 값을 받는 것 (검수 M2).
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
// parseShellCommands는 `$(...)`·백틱 치환 자리를 NUL로 남긴다.
const SUBSTITUTION = "\u0000";
const MAX_DEPTH = 8;
const XARGS_INPUT_REASON = "xargs가 입력에서 받는 push 인자를 확인할 수 없어 차단합니다. push 인자를 명령에 직접 쓰세요";
// RPL-392: 같은 훅에서 뒤에 도는 Jira 가드의 시간을 남기려고 공용 기본값보다 짧게 둔다. 넘으면 거부한다.
const JUDGE_LIMIT_MS = 1500;

const base = (t) => String(t).split("/").pop();
const isAssignment = (t) => /^[A-Za-z_][A-Za-z0-9_]*=/u.test(t);
// 붙여 쓴 리다이렉션(`master>/dev/null`)을 떼어낸다 (검수 1차 MINOR 3).
// bash는 단어 전체가 숫자일 때만 fd 번호로 읽으므로 `feat/x2>/dev/null`의 `2`는 브랜치 이름이다 (검수 2차 MINOR 4).
const stripRedirect = (t) => (/^[0-9]*[<>]/u.test(t) ? "" : String(t).replace(/[<>].*$/u, ""));
// 단독 리다이렉션 연산자(`>`, `2>`, `>>`, `<`)는 다음 단어(파일)를 함께 소비한다 (검수 2차 MINOR 3).
const isBareRedirect = (t) => /^[0-9]*(>>?|<|>\|)$/u.test(t);
const GIT_REPO_ENV = /^(GIT_DIR|GIT_WORK_TREE)=/u;

function denyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `${reason} (RPL-185). 허용 경로: 작업 브랜치에 일반 push → PR → 검수 → 병합.`,
    },
  };
}

// 명령 단어 목록에서 래퍼·환경 대입을 걷어 실제 프로그램부터 시작하는 단어 목록을 돌려준다.
function stripWrappers(words) {
  let i = 0;
  const envRepo = words.some((w, k) => GIT_REPO_ENV.test(w) && k < words.findIndex((x) => base(x) === "git"));
  while (i < words.length) {
    const w = words[i];
    if (isAssignment(w) || RESERVED.has(w)) { i += 1; continue; }
    if (WRAPPERS.has(base(w))) {
      const valueFlags = WRAPPER_VALUE_FLAGS[base(w)] ?? new Set();
      i += 1;
      while (i < words.length) {
        const opt = words[i];
        if (valueFlags.has(opt)) { i += 2; continue; }
        if (opt.startsWith("-") || isAssignment(opt) || /^\d+(\.\d+)?[smhd]?$/u.test(opt)) { i += 1; continue; }
        break;
      }
      continue;
    }
    break;
  }
  const out = words.slice(i);
  out.envRepo = envRepo;
  out.xargsInput = words.xargsInput === true && words.slice(0, i).some((w) => base(w) === "xargs");
  return out;
}

// git 전역 옵션(-C, -c, --git-dir 등)을 건너뛰고 서브커맨드 위치를 찾는다.
function gitSubcommandIndex(words) {
  let i = 1;
  while (i < words.length) {
    const w = words[i];
    if (w === "-C" || w === "-c" || w === "--git-dir" || w === "--work-tree" || w === "--namespace") { i += 2; continue; }
    if (w.startsWith("-")) { i += 1; continue; }
    return i;
  }
  return -1;
}

// push 대상 저장소 위치: -C(누적, 상대경로는 cwd 기준). --git-dir·--work-tree·GIT_DIR 지정이나
// 셸 확장(`$`·`~`)이 섞이면 위치를 확정할 수 없으므로 null(→ 현재 브랜치 의존 push는 차단) (검수 2차 MAJOR).
function gitTargetDir(words, cwd) {
  if (words.envRepo) return null;
  let dir = cwd;
  for (let i = 1; i < words.length; i += 1) {
    const w = words[i];
    if (w === "-C") {
      const v = words[i + 1];
      if (v === undefined || /[$~\u0000]/u.test(v)) return null;
      dir = v.startsWith("/") ? v : `${dir}/${v}`;
      i += 1;
      continue;
    }
    if (w === "--git-dir" || w === "--work-tree" || w.startsWith("--git-dir=") || w.startsWith("--work-tree=")) return null;
    if (w === "-c" || w === "--namespace") { i += 1; continue; }
    if (!w.startsWith("-")) break;
  }
  return dir;
}

// 셸 문자열 안의 모든 단순 명령(단어 목록)을 재귀로 모은다. 해석 실패는 예외로 올린다.
function collectCommands(script, depth = 0, out = []) {
  if (depth > MAX_DEPTH) throw Object.assign(new Error("nesting too deep"), { code: COMMAND_PARSE_FAILED });
  // RPL-392: 입력·출력 연결은 공용 파서가 뺀다. 여기서 단어만 보고 떼면 `--force>/dev/null`·`>| o --force`의 강제 push를 놓친다.
  const parsed = parseShellCommands(script, { dropRedirects: true });
  for (const body of parsed.bodies) collectCommands(body, depth + 1, out);
  for (const raw of parsed.commands) {
    const words = stripWrappers(raw);
    if (!words.length) continue;
    const prog = base(words[0]);
    if (SHELLS.has(prog)) {
      const c = words.indexOf("-c");
      if (c >= 0 && words[c + 1] !== undefined) collectCommands(words[c + 1], depth + 1, out);
      continue;
    }
    if (prog === "eval") { collectCommands(words.slice(1).join(" "), depth + 1, out); continue; }
    out.push(words);
  }
  return out;
}

// push 인자에서 플래그와 refspec을 나눈다.
export function analyzePush(args) {
  const flags = { force: false, lease: false, del: false, mirror: false, all: false };
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = fullPushOption(args[i]); // RPL-392: git은 줄여 쓴 긴 옵션도 받는다
    if (isBareRedirect(a)) { i += 1; continue; }
    if (a === "--") { positional.push(...args.slice(i + 1).filter((x) => !isBareRedirect(x))); break; }
    if (a === "--force" || a === "-f") flags.force = true;
    else if (a.startsWith("--force-with-lease") || a === "--force-if-includes") flags.lease = true;
    else if (a === "--delete" || a === "-d") flags.del = true;
    else if (a === "--mirror") flags.mirror = true;
    else if (a === "--all" || a === "--branches") flags.all = true;
    // 묶음 짧은 옵션(-uf 등). RPL-392: 숫자 옵션이 섞여도 읽는다. `o` 뒤는 push-option 값이라 새 판정에서 뺀다.
    else if ((/^-[a-zA-Z]+$/u.test(a) && a.includes("f")) || /^-[^-o]*f/u.test(a)) flags.force = true;
    else if (a === "-o" || a === "--push-option" || a === "--repo" || a === "--receive-pack" || a === "--exec") i += 1;
    else if (!a.startsWith("-")) {
      const cleaned = stripRedirect(a);
      if (cleaned) positional.push(cleaned);
    }
  }
  const refspecs = positional.slice(1); // 첫 위치 인자는 원격
  const plusRefspec = refspecs.some((r) => r.startsWith("+"));
  // `:`(matching)·glob refspec은 여러 브랜치를 한꺼번에 미므로 --all과 같다 (검수 MINOR 2).
  const matching = refspecs.some((r) => r.replace(/^\+/u, "") === ":" || r.includes("*"));
  // 치환 자리(`$(git branch --show-current)` 등)는 값을 알 수 없다 → "현재 브랜치"로 판정 (검수 M3).
  const destinations = refspecs.map((r) => {
    const s = r.replace(/^\+/u, "");
    const dst = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
    if (dst.includes(SUBSTITUTION)) return "HEAD";
    return pushBranchName(dst);
  });
  return { flags, refspecs, plusRefspec, matching, destinations };
}

function currentBranch(cwd) {
  const r = judgeSpawn(["-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"], { timeout: 2000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

// 반환: null(통과) 또는 deny 출력. RPL-392: 해석이 갈리는 출력 연결은 두 해석 중 하나라도 거부면 거부한다.
export function evaluatePushGuard(event, options = {}) {
  if (event?.tool_name !== "Bash") return null;
  return denyEitherReading(String(event?.tool_input?.command ?? ""), (command) => evaluateReading(command, event, options), { limitMs: JUDGE_LIMIT_MS, denyWith: denyOutput });
}

// RPL-392: 다른 프로그램의 인자에서 찾은 push는 글자를 잘못 읽은 것일 수 있어 거부 이유에 알린다.
function withCarriedHint(output) {
  const { hookSpecificOutput: out } = output;
  return { hookSpecificOutput: { ...out, permissionDecisionReason: `${out.permissionDecisionReason} 인자 글자를 push로 읽었을 수 있습니다. 글자라면 파일로 넘기세요.` } };
}

// 대상 브랜치가 명시되지 않아 "어느 저장소의 어느 브랜치인가"에 기대는 push인지.
const usesCurrentBranch = (args) => { const { refspecs, destinations } = analyzePush(args); return !refspecs.length || destinations.includes("HEAD"); };

// push 하나의 판정. 인자 목록과 대상 위치(모르면 null)만 보므로, 명령을 어느 경로로 찾았든 같은 규칙을 쓴다.
// headsOf는 push 시점에 있을 수 있는 현재 브랜치 목록이다. 하나라도 모르거나 보호 브랜치면 거부한다.
function judgePush(args, dir, headsOf) {
  const { flags, refspecs, plusRefspec, matching, destinations } = analyzePush(args);
  if (flags.mirror || flags.all || matching) return denyOutput("`--mirror`·`--all`·`:`·glob refspec push는 보호 브랜치까지 덮어쓸 수 있어 차단합니다");
  if (flags.force || plusRefspec) return denyOutput("강제 push(`--force`·`-f`·`+refspec`)는 차단합니다. 작업 브랜치는 `--force-with-lease`(가능하면 `--force-if-includes` 함께)를 쓰세요");
  const targets = refspecs.length ? destinations : ["HEAD"];
  if (targets.includes("HEAD")) {
    // 인자 없는 push·`HEAD`·치환 자리는 현재 브랜치로 판정한다. 확인할 수 없으면 차단(fail-closed).
    if (dir === null) return denyOutput("push 대상 저장소(--git-dir·--work-tree·GIT_DIR·셸 확장)를 확정할 수 없어 현재 브랜치를 판정할 수 없습니다. 대상 브랜치를 이름으로 명시하세요");
    for (const branch of headsOf(dir)) {
      if (!branch || branch.includes(SUBSTITUTION)) return denyOutput("push 대상(현재 브랜치)을 확인할 수 없어 차단합니다. 대상 브랜치를 이름으로 명시하세요");
      if (PROTECTED_BRANCHES.has(branch)) return denyOutput(`현재 브랜치(${branch})로 가는 보호 브랜치 직접 push는 차단합니다. 작업 브랜치로 보내려면 대상을 이름으로 적으세요(예: git push -u origin HEAD:<작업 브랜치>)`);
    }
  }
  const hit = targets.find((t) => PROTECTED_BRANCHES.has(t));
  if (hit) {
    const what = flags.del || refspecs.some((r) => r.replace(/^\+/u, "").startsWith(":")) ? "보호 브랜치 원격 삭제" : "보호 브랜치 직접 push";
    return denyOutput(`${what}(${hit})는 차단합니다`);
  }
  return null;
}

function evaluateReading(command, event, { resolveBranch = currentBranch }) {
  const cwd = event?.cwd || process.cwd();
  // RPL-392: 한 정규식으로 이으면 긴 입력에서 제곱 시간이 걸린다. 첫 단어를 찾고 그 뒤만 본다.
  const follows = (first, second) => { const at = command.search(first); return at >= 0 && second.test(command.slice(at)); };
  const named = follows(/\bgit\b/u, /\bpush\b/u) || follows(/\bgh\b/u, /\bmerge\b/u);
  // RPL-392: 글자에 push가 없어도 git 별칭이 push일 수 있어 분석한다. 분석기는 git 내장 명령이면 별칭을 조회하지 않는다.
  if (!named && !/\bgit\b/u.test(command)) return null;

  let commands;
  let events;
  try {
    commands = collectCommands(command);
    events = commandEvents(command, cwd);
  } catch (error) {
    // push를 적지 않은 명령은 해석 실패만으로 막지 않는다. 시간이 모자라 별칭을 확인하지 못한 경우는 push일 수 있어 거부한다.
    const detail = String(error?.message ?? error).slice(0, 80);
    const parseFailed = isCommandParseFailure(error);
    if (parseFailed && !named) return null;
    if (parseFailed || error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return denyOutput(`명령을 해석할 수 없어 차단합니다: ${detail}`);
    // RPL-364: 그 밖은 가드 내부 예외다. push를 적었거나 글자로 확정할 수 없는 명령이면 거부한다.
    if (!named && !bashOpaque(command)) return null;
    return denyOutput(`push 가드 내부 오류로 차단합니다: ${detail}. ${GUARD_RECOVERY_HINT}`);
  }

  const branches = new Map();
  const branchOf = (dir) => { if (!branches.has(dir)) branches.set(dir, resolveBranch(dir)); return branches.get(dir); };
  for (const words of commands) {
    const prog = base(words[0]);
    if (prog === "gh") {
      // gh 전역 옵션(-R/--repo 값)을 건너뛰고 `pr merge`를 찾는다 (검수 M2).
      // `gh pr -R x merge`처럼 pr과 merge 사이에도 올 수 있다 (검수 2차 MINOR 2).
      const rest = [];
      for (let i = 1; i < words.length; i += 1) {
        if (words[i].startsWith("-")) { if (GH_VALUE_FLAGS.has(words[i])) i += 1; continue; }
        rest.push(words[i]);
      }
      if (rest[0] === "pr" && rest[1] === "merge") {
        return denyOutput("`gh pr merge`는 차단합니다. 병합은 검수 고정 HEAD의 rebase 병합 경로로만 합니다");
      }
      continue;
    }
    if (prog !== "git") continue;
    const sub = gitSubcommandIndex(words);
    // RPL-392: xargs는 입력을 인자로 바꾼다. 하위 명령이나 push 인자가 거기서 오면 알 수 없으므로 거부한다.
    if (named && words.xargsInput && (sub < 0 || words[sub] === "push" || words[sub].includes("<"))) return denyOutput(XARGS_INPUT_REASON);
    if (sub < 0 || words[sub] !== "push") continue;
    const denied = judgePush(words.slice(sub + 1), gitTargetDir(words, cwd), (dir) => [branchOf(dir)]);
    if (denied) return denied;
  }

  // RPL-392: 공용 분석기가 찾은 push를 다시 판정한다. 위 경로가 감싸는 명령의 옵션을 몰라 git을 못 찾아도 여기서 막는다.
  // 분석기가 '미확인 실행'으로 바꾼 이벤트도 찾은 push 인자를 그대로 싣고 있으므로 이벤트 이름으로 거르지 않는다.
  for (const ev of events) {
    const denied = judgeEvent(ev, named, branchOf);
    if (denied) return ev.carried ? withCarriedHint(denied) : denied;
  }
  return null;
}

function judgeEvent(ev, named, branchOf) {
  if (ev.xargsInput && (named || ev.pushArgs)) return denyOutput(XARGS_INPUT_REASON);
  if (ev.pushUnknown) return denyOutput("git 별칭이 push를 하는지 확인할 수 없어 차단합니다. 별칭 대신 git push를 직접 쓰세요");
  if (!ev.pushArgs) return null;
  const denied = judgePush(ev.pushArgs, ev.gitDir || ev.workTree ? null : ev.cwd, (dir) => (ev.heads ?? [null]).map((name) => name ?? branchOf(dir)));
  if (denied) return denied;
  // RPL-392: 명령줄 설정이 대상을 넓히면 적힌 refspec만으로 판정할 수 없다.
  if (ev.pushConfig?.some((when) => when === "always" || !analyzePush(ev.pushArgs).refspecs.length)) return denyOutput("명령줄 git 설정(-c·--config-env)이 push 대상을 넓힐 수 있어 차단합니다. 설정 없이 대상 브랜치를 이름으로 명시하세요");
  if (ev.carried && usesCurrentBranch(ev.pushArgs)) return denyOutput("다른 프로그램이 실행하는 push라 현재 브랜치를 확인할 수 없어 차단합니다. 대상 브랜치를 이름으로 명시하세요");
  if ((ev.branches ?? []).some((b) => PROTECTED_BRANCHES.has(b))) return denyOutput("보호 브랜치 직접 push는 차단합니다");
  // 대상 저장소를 확정하지 못했을 때는 현재 브랜치에 기대는 push만 차단한다.
  // 브랜치가 이름으로 명시됐고 보호 브랜치가 아니면 저장소를 몰라도 판정에 지장이 없다 (검수 MINOR 4).
  if (ev.unverified && !ev.settledRepo && usesCurrentBranch(ev.pushArgs)) return denyOutput(`push 대상 저장소를 확인할 수 없어 차단합니다${ev.reason ? `: ${ev.reason}` : ""}`);
  return null;
}
