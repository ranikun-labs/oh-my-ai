// RPL-185: Claude PreToolUse(Bash) 위험 push·병합 차단 (settings 문자열 deny의 2차 방어).
//
// 막는 것:
//   1. 보호 브랜치(master·main)로 가는 push — HEAD:master, refs/heads/master, +HEAD:master, 인자 없는 push(현재 브랜치가 보호 브랜치) 포함
//   2. 보호 브랜치 원격 삭제 — `:master`, `--delete master`
//   3. 강제 push — `--force`, `-f`, `+refspec`, `--mirror`, `--all`. 단 `--force-with-lease`는 보호 브랜치가 아니면 허용(팀 rebase 흐름, .claude/settings.json allow와 일치)
//   4. `gh pr merge` — 병합은 검수 고정 HEAD 경로(RPL-332 gh api rebase 허용 훅)로만 한다
//   5. 해석 실패(따옴표 미종결 등)이거나 대상 저장소를 확정할 수 없는 push — fail-closed 차단
//
// 하지 않는 것: `gh api .../merge` 판정은 RPL-332(허용)·RPL-366(검수 영수증)이 맡는다. 겹치면 결정이 엇갈리므로 손대지 않는다.
// 한계: 스크립트 파일·git alias·다른 런타임 subprocess는 못 본다. 최종 방어는 GitHub Ruleset(master).
//
// 공용 파서는 #244 jira-tracking-guard.mjs의 export만 쓴다(그 파일은 수정하지 않는다: RPL-371과 충돌 방지).

import { spawnSync } from "node:child_process";
import { commandEvents, parseShellCommands } from "./jira-tracking-guard.mjs";

export const PROTECTED_BRANCHES = new Set(["master", "main"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "builtin", "nice", "timeout", "sudo", "xargs", "stdbuf"]);
const MAX_DEPTH = 8;

const base = (t) => String(t).split("/").pop();
const isAssignment = (t) => /^[A-Za-z_][A-Za-z0-9_]*=/u.test(t);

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
  while (i < words.length) {
    const w = words[i];
    if (isAssignment(w)) { i += 1; continue; }
    if (WRAPPERS.has(base(w))) {
      i += 1;
      while (i < words.length && (words[i].startsWith("-") || isAssignment(words[i]) || /^\d+[smhd]?$/u.test(words[i]))) i += 1;
      continue;
    }
    break;
  }
  return words.slice(i);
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

// 셸 문자열 안의 모든 단순 명령(단어 목록)을 재귀로 모은다. 해석 실패는 예외로 올린다.
function collectCommands(script, depth = 0, out = []) {
  if (depth > MAX_DEPTH) throw new Error("nesting too deep");
  const parsed = parseShellCommands(script);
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
    const a = args[i];
    if (a === "--") { positional.push(...args.slice(i + 1)); break; }
    if (a === "--force" || a === "-f") flags.force = true;
    else if (a.startsWith("--force-with-lease") || a === "--force-if-includes") flags.lease = true;
    else if (a === "--delete" || a === "-d") flags.del = true;
    else if (a === "--mirror") flags.mirror = true;
    else if (a === "--all" || a === "--branches") flags.all = true;
    else if (/^-[a-zA-Z]+$/u.test(a) && a.includes("f")) flags.force = true; // 묶음 짧은 옵션(-uf 등)
    else if (a === "-o" || a === "--push-option" || a === "--repo" || a === "--receive-pack" || a === "--exec") i += 1;
    else if (!a.startsWith("-")) positional.push(a);
  }
  const refspecs = positional.slice(1); // 첫 위치 인자는 원격
  const plusRefspec = refspecs.some((r) => r.startsWith("+"));
  const destinations = refspecs.map((r) => {
    const s = r.replace(/^\+/u, "");
    const dst = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
    return dst.replace(/^refs\/heads\//u, "");
  });
  return { flags, refspecs, plusRefspec, destinations };
}

function currentBranch(cwd) {
  const r = spawnSync("git", ["-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf8", timeout: 2000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

// 반환: null(통과) 또는 deny 출력.
export function evaluatePushGuard(event, { resolveBranch = currentBranch } = {}) {
  if (event?.tool_name !== "Bash") return null;
  const command = String(event?.tool_input?.command ?? "");
  const cwd = event?.cwd || process.cwd();
  const looksRisky = /\bgit\b[\s\S]*\bpush\b|\bgh\b[\s\S]*\bmerge\b/u.test(command);
  if (!looksRisky) return null;

  let commands;
  let events;
  try {
    commands = collectCommands(command);
    events = commandEvents(command, cwd);
  } catch (error) {
    return denyOutput(`명령을 해석할 수 없어 차단합니다: ${String(error?.message ?? error).slice(0, 80)}`);
  }

  for (const words of commands) {
    const prog = base(words[0]);
    if (prog === "gh" && words[1] === "pr" && words[2] === "merge") {
      return denyOutput("`gh pr merge`는 차단합니다. 병합은 검수 고정 HEAD의 rebase 병합 경로로만 합니다");
    }
    if (prog !== "git") continue;
    const sub = gitSubcommandIndex(words);
    if (sub < 0 || words[sub] !== "push") continue;
    const { flags, refspecs, plusRefspec, destinations } = analyzePush(words.slice(sub + 1));
    if (flags.mirror || flags.all) return denyOutput("`--mirror`·`--all` push는 보호 브랜치까지 덮어쓸 수 있어 차단합니다");
    if (flags.force || plusRefspec) return denyOutput("강제 push(`--force`·`-f`·`+refspec`)는 차단합니다. 작업 브랜치는 `--force-with-lease`를 쓰세요");
    let targets = destinations;
    if (!refspecs.length) {
      const branch = resolveBranch(cwd);
      if (!branch) return denyOutput("인자 없는 push의 현재 브랜치를 확인할 수 없어 차단합니다. 대상 브랜치를 명시하세요");
      targets = [branch];
    }
    const hit = targets.find((t) => PROTECTED_BRANCHES.has(t) || t === "HEAD" && PROTECTED_BRANCHES.has(resolveBranch(cwd) ?? ""));
    if (hit) {
      const what = flags.del || refspecs.some((r) => r.replace(/^\+/u, "").startsWith(":")) ? "보호 브랜치 원격 삭제" : "보호 브랜치 직접 push";
      return denyOutput(`${what}(${hit === "HEAD" ? resolveBranch(cwd) : hit})는 차단합니다`);
    }
  }

  // #244 파서가 대상 저장소를 확정하지 못한 push(GIT_DIR 셸 확장 등)는 fail-closed.
  for (const ev of events) {
    if (ev.action === "git push" && ev.unverified) return denyOutput(`push 대상 저장소를 확인할 수 없어 차단합니다${ev.reason ? `: ${ev.reason}` : ""}`);
    if (ev.action === "git push" && (ev.branches ?? []).some((b) => PROTECTED_BRANCHES.has(b))) return denyOutput("보호 브랜치 직접 push는 차단합니다");
  }
  return null;
}
