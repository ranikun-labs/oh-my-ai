// RPL-160: 조회(ops-runner)·검수(independent-reviewer) Agent의 Bash 호출을 승인된 명령 목록으로 제한한다.
// Claude Code PreToolUse(Bash)에서만 쓰인다. 입력의 agent_type이 두 역할일 때만 판정하고, 나머지는 null(통과)이다.
//
// 원칙
// - 통과면 null, 거부면 deny 출력. "allow"는 내지 않는다(기존 권한 확인·다른 가드를 건너뛰지 않게).
// - 명령은 연결자(|, &&, ;)로 나눠 각 단순 명령을 목록과 비교한다. 해석할 수 없으면 거부(fail-closed).
// - 목록에 있는 명령도 옵션을 목록으로 본다. 모르는 옵션은 거부한다.
// - 판정은 명령을 실행하지 않는다. 시험 실행 경로와 임시 clone 규칙만 파일 상태(git HEAD 일치, 디렉터리 존재)를 읽는다.
//
// 한계(docs/contracts/agent-manifest-guard.md의 "읽기 전용 Agent Bash 가드" 절과 같다)
// - 허용된 시험 코드(scripts/test-*.mjs 등)가 실행 중 쓰는 것은 막지 못한다.
// - Main이 다른 종류의 Agent에게 맡긴 조회, Codex, 내장 조사 Agent, 가드 설치 전 세션은 대상이 아니다.
// - 추적된 파일의 내용(예: 추적된 비밀 아닌 설정)을 git 조회로 읽는 것은 막지 않는다. 비밀 이름 규칙만 본다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { agentNameKey } from "./agent-model-guard.mjs";
import { decideGhApiRead } from "./gh-api-read-allow.mjs";

export const READONLY_AGENT_ROLES = Object.freeze({
  [agentNameKey("independent-reviewer")]: "independent-reviewer",
  [agentNameKey("ops-runner")]: "ops-runner",
});

// agent_type의 마지막 구간을 정규화한 이름으로 두 역할을 찾는다. 없으면 null.
export function readonlyAgentRoleOf(hookEvent) {
  const raw = hookEvent && typeof hookEvent === "object" ? hookEvent.agent_type : undefined;
  if (typeof raw !== "string") return null;
  const key = agentNameKey(raw);
  return Object.hasOwn(READONLY_AGENT_ROLES, key) ? READONLY_AGENT_ROLES[key] : null;
}

// ---------- 1. 연결자 분리 ----------
// 따옴표 밖의 연결자(|, &&, ;)로 나눈다. 리디렉션은 2>&1, 2>/dev/null, >/dev/null만 허용하고 세그먼트에서 뺀다.
// 따옴표 밖의 위험 문법(치환·백그라운드·glob·브레이스·서브셸·대입 등)과 줄바꿈은 전부 null(해석 불가).
export function splitReadonlyCommand(command) {
  const out = [];
  let buf = "";
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    if (ch === "\n" || ch === "\r") return null;
    if (quote === "'") {
      if (ch === "'") quote = null;
      buf += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "$" || ch === "`" || ch === "\\") return null;
      buf += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; buf += ch; continue; }
    if (ch === "|") {
      if (next === "|" || next === "&") return null;
      out.push({ raw: buf, after: "|" });
      buf = "";
      continue;
    }
    if (ch === "&") {
      if (next !== "&") return null; // 백그라운드·&> 거부
      out.push({ raw: buf, after: "&&" });
      buf = "";
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (next === ";") return null;
      out.push({ raw: buf, after: ";" });
      buf = "";
      continue;
    }
    if (ch === ">") {
      let fd = null;
      const m = /(^|[ \t])(\d)$/.exec(buf);
      if (m) { fd = m[2]; buf = buf.slice(0, buf.length - 1); }
      let j = i + 1;
      if (command[j] === "&") {
        // N>&M 형태: 2>&1만 허용
        if (fd !== "2" || command[j + 1] !== "1") return null;
        j += 2;
        if (!/^(?:[ \t|;&]|$)/.test(command.slice(j))) return null;
        i = j - 1;
        continue;
      }
      while (command[j] === " " || command[j] === "\t") j += 1;
      const m2 = /^\/dev\/null(?=$|[ \t|;&])/.exec(command.slice(j));
      if (!m2) return null;
      if (fd !== null && fd !== "2") return null;
      i = j + m2[0].length - 1;
      continue;
    }
    if (ch === "<" || ch === "(" || ch === ")" || ch === "`" || ch === "$" || ch === "\\"
      || ch === "{" || ch === "}" || ch === "*" || ch === "?" || ch === "[" || ch === "]"
      || ch === "!" || ch === "#") return null;
    if (ch === "~" && (buf === "" || /[ \t]$/.test(buf))) return null; // 틸드 확장
    buf += ch;
  }
  if (quote !== null) return null;
  out.push({ raw: buf, after: null });
  // ASCII 공백만 다듬는다. String.trim()은 NBSP 같은 유니코드 공백도 지워 "\u00a0git"을 "git"으로 바꿔 버린다.
  const trimmed = out.map(s => ({ raw: s.raw.replace(/^[ \t]+|[ \t]+$/g, ""), after: s.after }));
  if (trimmed.some(s => s.raw === "")) return null;
  return trimmed;
}

// 이미 검증된 세그먼트를 단어로 나눈다. 따옴표는 벗기고, 따옴표 밖의 틸드(HEAD~1)는 그대로 둔다.
function splitWords(raw) {
  const words = [];
  let cur = null;
  let quote = null;
  for (const ch of raw) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur = cur ?? ""; continue; }
    if (ch === " " || ch === "\t") {
      if (cur !== null) { words.push(cur); cur = null; }
      continue;
    }
    cur = (cur ?? "") + ch;
  }
  if (quote !== null) return null;
  if (cur !== null) words.push(cur);
  return words;
}

// ---------- 2. 옵션 파서 ----------
// spec.bool: 값 없는 옵션, spec.val: 값을 받는 옵션(이름 -> 값 검사 함수 또는 null), spec.attached: 붙여쓴 형태 정규식.
// 모르는 옵션은 null. `--`뒤는 전부 위치 인자다.
function parseArgs(args, spec) {
  const opts = [];
  const pos = [];
  let onlyPos = false;
  const bool = spec.bool ?? [];
  const val = spec.val ?? {};
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i];
    if (onlyPos) { pos.push(t); continue; }
    if (t === "--") { onlyPos = true; continue; }
    if (t.startsWith("-") && t.length > 1) {
      const eq = t.startsWith("--") ? t.indexOf("=") : -1;
      if (eq !== -1) {
        const name = t.slice(0, eq);
        if (!Object.hasOwn(val, name)) return null;
        const check = val[name];
        if (check && !check(t.slice(eq + 1))) return null;
        opts.push(name);
        continue;
      }
      if (bool.includes(t)) { opts.push(t); continue; }
      if (Object.hasOwn(val, t)) {
        const v = args[i + 1];
        if (v === undefined) return null;
        const check = val[t];
        if (check && !check(v)) return null;
        opts.push(t);
        i += 1;
        continue;
      }
      if ((spec.attached ?? []).some(re => re.test(t))) { opts.push(t); continue; }
      return null;
    }
    pos.push(t);
  }
  if (spec.maxPos !== undefined && pos.length > spec.maxPos) return null;
  if (spec.minPos !== undefined && pos.length < spec.minPos) return null;
  return { opts, pos };
}

const isDigits = v => /^\d+$/.test(v);
const isSignedDigits = v => /^\+?\d+$/.test(v);
const isName = v => /^[A-Za-z0-9._/*-]+$/.test(v);
const isOneChar = v => v.length === 1;
const isListRange = v => /^[0-9,\-]+$/.test(v);
const jqOk = f => !(f.includes("$") || /\benv\b/.test(f)); // gojq의 env·$ENV 읽기 차단(gh-api-read-allow와 같은 규칙)
const isRepo = v => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(v);
const isJsonFields = v => /^[A-Za-z0-9_,]+$/.test(v);
const isGitSha = v => /^[0-9a-f]{7,64}$/.test(v);
const isRemoteName = v => /^[A-Za-z0-9._-]+$/.test(v);
const isHttpsUrl = v => /^https:\/\/[A-Za-z0-9._/-]+$/.test(v);
const isGitRef = v => /^[A-Za-z0-9._/-]+$/.test(v);
const isWorkflowRef = v => /^[A-Za-z0-9._/-]+$/.test(v);

// ---------- 3. 비밀·환경 경로 ----------
// 경로가 비밀일 가능성이 있는지. 토큰·정책 파일·.env·/proc(환경 변수 노출)을 막는다.
export function isSecretLike(token, dir) {
  if (typeof token !== "string") return true;
  const abs = path.resolve(dir, token);
  const base = path.basename(abs);
  if (base.startsWith(".env")) return true;
  if (/^\.(netrc|git-credentials|npmrc|pypirc)$/.test(base)) return true;
  if (abs === "/proc" || abs.startsWith("/proc/")) return true;
  const parts = abs.split(path.sep);
  if (parts.includes(".ssh") || parts.includes(".gnupg") || parts.includes(".aws")) return true;
  const sep = path.sep;
  if (abs.includes(`${sep}.config${sep}gh`)) return true;
  if (abs.endsWith(`${sep}.config${sep}oh-my-ai${sep}model-policy.json`)) return true;
  return false;
}

// git 인자 중 "rev:path" 형태는 path 쪽을 검사한다.
const gitPathLike = (token, dir) => {
  const p = token.includes(":") ? token.slice(token.lastIndexOf(":") + 1) : token;
  return isSecretLike(p, dir);
};
const anySecret = (items, dir, fn = isSecretLike) => items.some(t => fn(t, dir));

// ---------- 4. 임시 폴더 규칙 ----------
export function defaultTmpRoots() {
  const roots = new Set();
  for (const r of [os.tmpdir(), "/tmp"]) {
    try { roots.add(fs.realpathSync(r)); } catch { /* 없으면 건너뜀 */ }
  }
  return [...roots];
}

// 절대 경로가 임시 폴더 안인지(심볼릭 링크·.. 정규화 후). 마지막 구간이 심볼릭 링크면 밖으로 본다.
function insideTmp(p, tmpRoots) {
  const abs = path.resolve(p);
  let parent;
  try { parent = fs.realpathSync(path.dirname(abs)); } catch { return false; }
  const full = path.join(parent, path.basename(abs));
  try { if (fs.lstatSync(full).isSymbolicLink()) return false; } catch { /* 아직 없음 */ }
  return tmpRoots.some(r => full !== r && full.startsWith(r + path.sep));
}

// ---------- 5. git ----------
const GIT_READ = {
  show: { bool: ["--stat", "--name-only", "--name-status", "--oneline", "--no-patch", "-s", "-p", "--patch", "--no-color", "--shortstat", "--numstat", "--raw", "--abbrev-commit"],
    val: { "--format": null, "--pretty": null, "-U": isDigits, "--unified": isDigits }, attached: [/^-U\d+$/] },
  diff: { bool: ["--stat", "--name-only", "--name-status", "--numstat", "--shortstat", "--summary", "--cached", "--staged", "--no-color", "--no-ext-diff", "--patch", "-p", "--no-patch", "-s", "--check", "--exit-code", "--quiet", "--raw", "--full-index", "--minimal", "--patience", "--histogram", "--no-renames"],
    val: { "-U": isDigits, "--unified": isDigits, "--diff-filter": isName }, attached: [/^-U\d+$/] },
  log: { bool: ["--oneline", "--stat", "--name-only", "--name-status", "--no-patch", "-s", "-p", "--patch", "--graph", "--first-parent", "--no-merges", "--merges", "--all", "--decorate", "--no-decorate", "--no-color", "--date-order", "--topo-order", "--reverse", "--follow", "--shortstat", "--numstat", "--root", "--abbrev-commit", "--no-abbrev-commit", "--branches", "--tags", "--remotes"],
    val: { "-n": isDigits, "--max-count": isDigits, "--skip": isDigits, "--since": null, "--until": null, "--after": null, "--before": null, "--author": null, "--grep": null, "--format": null, "--pretty": null, "--date": null, "--abbrev": isDigits }, attached: [/^-\d+$/] },
  status: { bool: ["-s", "--short", "-b", "--branch", "--porcelain", "--ignored", "--no-renames"], val: { "--untracked-files": v => ["no", "normal", "all"].includes(v) }, attached: [/^-u(no|normal|all)$/] },
  "rev-parse": { bool: ["--verify", "--quiet", "-q", "--short", "--abbrev-ref", "--show-toplevel", "--is-inside-work-tree", "--is-bare-repository", "--show-prefix", "--git-dir", "--git-common-dir", "--absolute-git-dir", "--symbolic-full-name", "--show-cdup", "--is-inside-git-dir"], val: {} },
  "ls-tree": { bool: ["-r", "-t", "-d", "-l", "--long", "--name-only", "--name-status", "--full-tree", "--full-name"], val: {} },
  "ls-files": { bool: ["-c", "--cached", "-o", "--others", "-m", "--modified", "-d", "--deleted", "-s", "--stage", "--full-name", "--exclude-standard"], val: {} },
  grep: { bool: ["-n", "-i", "-I", "-w", "-E", "-F", "-G", "-P", "-l", "-L", "-c", "-h", "-H", "-o", "-q", "-v", "-x", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp", "--count", "--files-with-matches", "--files-without-match", "--no-color", "--cached", "--heading", "--break", "--full-name"],
    val: { "-e": null, "-A": isDigits, "-B": isDigits, "-C": isDigits }, attached: [/^-[ABC]\d+$/] },
  "merge-base": { bool: ["--is-ancestor", "--all", "--fork-point", "--octopus", "--independent"], val: {} },
  "cat-file": { bool: ["-t", "-s", "-p", "-e"], val: {}, maxPos: 1, minPos: 1 },
  blame: { bool: ["-w", "-s", "-e", "--porcelain", "--line-porcelain", "--show-email", "-f", "--root"], val: { "-L": null, "--date": null } },
  "rev-list": { bool: ["--count", "--all", "--first-parent", "--no-merges", "--merges", "--reverse", "--oneline", "--left-right", "--ancestry-path", "--branches", "--tags", "--remotes", "--topo-order", "--date-order"],
    val: { "-n": isDigits, "--max-count": isDigits, "--since": null, "--until": null, "--author": null, "--grep": null }, attached: [/^-\d+$/] },
  "merge-tree": { bool: ["--write-tree", "--name-only", "--no-messages"], val: {}, minPos: 2, maxPos: 3 },
};

// 저장소 경로(-C)와 현재 디렉터리 기준으로 git 하위 명령을 판정한다. 통과는 null, 아니면 사유 코드.
function judgeGit(args, ctx) {
  let i = 0;
  let dir = ctx.dir;
  if (args[i] === "-C") {
    if (args[i + 1] === undefined) return "GIT_OPTION";
    if (anySecret([args[i + 1]], ctx.dir)) return "SECRET";
    dir = path.resolve(ctx.dir, args[i + 1]);
    i += 2;
  }
  const sub = args[i];
  if (sub === undefined) return "GIT_SUB";
  if (sub.startsWith("-")) return "GIT_GLOBAL";
  const rest = args.slice(i + 1);
  const withSecretCheck = (parsed) => (parsed && !parsed.pos.some(t => gitPathLike(t, dir)) ? null : "SECRET");

  if (Object.hasOwn(GIT_READ, sub)) {
    const parsed = parseArgs(rest, GIT_READ[sub]);
    if (!parsed) return "GIT_OPTION";
    if (sub === "cat-file" && rest.some(t => t.startsWith("--"))) return "GIT_OPTION";
    return withSecretCheck(parsed) ?? null;
  }
  switch (sub) {
    case "worktree": {
      if (rest[0] !== "list") return "GIT_SUB";
      return parseArgs(rest.slice(1), { bool: ["--porcelain", "-v", "--verbose"], val: {}, maxPos: 0 }) ? null : "GIT_OPTION";
    }
    case "remote": {
      if (rest.length === 0) return null;
      return parseArgs(rest, { bool: ["-v", "--verbose"], val: {}, maxPos: 0 }) ? null : "GIT_OPTION";
    }
    case "branch": {
      const parsed = parseArgs(rest, {
        bool: ["-a", "--all", "-r", "--remotes", "-v", "-vv", "--list", "-l", "--show-current", "--no-color"],
        val: { "--contains": null, "--merged": null, "--no-merged": null, "--points-at": null, "--sort": null, "--format": null },
      });
      if (!parsed) return "GIT_OPTION";
      // 위치 인자는 목록 모드(--list)에서만 패턴으로 허용한다. 그 밖의 위치 인자는 새 가지 만들기다.
      if (parsed.pos.length > 0 && !parsed.opts.some(o => o === "--list" || o === "-l")) return "GIT_BRANCH_WRITE";
      return null;
    }
    case "fetch": {
      const parsed = parseArgs(rest, { bool: ["-q", "--quiet", "--no-tags", "--tags"], val: {}, maxPos: 4 });
      if (!parsed) return "GIT_OPTION";
      if (parsed.pos.length > 0 && !isRemoteName(parsed.pos[0])) return "GIT_REMOTE";
      if (parsed.pos.slice(1).some(r => !isGitRef(r) || r.startsWith("-"))) return "GIT_REFSPEC";
      return null;
    }
    case "ls-remote": {
      const parsed = parseArgs(rest, { bool: ["--heads", "--tags", "--refs"], val: {}, maxPos: 1 });
      if (!parsed) return "GIT_OPTION";
      if (parsed.pos.length === 1 && !(isRemoteName(parsed.pos[0]) || isHttpsUrl(parsed.pos[0]))) return "GIT_REMOTE";
      return null;
    }
    case "clone": {
      const parsed = parseArgs(rest, {
        bool: ["-q", "--quiet", "--no-tags", "--single-branch", "--no-checkout"],
        val: { "--depth": isDigits, "--branch": isName, "-b": isName },
      });
      if (!parsed || parsed.pos.length !== 2) return "GIT_OPTION";
      const [source, dest] = parsed.pos;
      const sourceOk = isHttpsUrl(source) || (path.isAbsolute(source) && !source.includes("::") && !source.includes("@"));
      if (!sourceOk) return "GIT_REMOTE";
      if (!insideTmp(path.resolve(dir, dest), ctx.tmpRoots)) return "CLONE_OUTSIDE_TMP";
      return null;
    }
    case "checkout": {
      const parsed = parseArgs(rest, { bool: ["--detach"], val: {}, maxPos: 1, minPos: 1 });
      if (!parsed || !parsed.opts.includes("--detach") || !isGitSha(parsed.pos[0])) return "GIT_OPTION";
      // 임시 폴더 안의 clone에서만 허용한다.
      if (!insideTmp(dir, ctx.tmpRoots)) return "CHECKOUT_OUTSIDE_TMP";
      try {
        if (!fs.lstatSync(path.join(dir, ".git")).isDirectory()) return "CHECKOUT_OUTSIDE_TMP";
      } catch {
        return "CHECKOUT_OUTSIDE_TMP";
      }
      return null;
    }
    default:
      return "GIT_SUB";
  }
}

// ---------- 6. gh ----------
const GH_READ = {
  "pr view": { bool: ["--comments"], val: { "--json": isJsonFields, "--jq": jqOk, "-q": jqOk, "--repo": isRepo, "-R": isRepo }, maxPos: 1, posCheck: v => /^\d+$/.test(v) || isName(v) },
  "pr checks": { bool: ["--required"], val: { "--json": isJsonFields, "--jq": jqOk, "-q": jqOk, "--repo": isRepo, "-R": isRepo }, maxPos: 1, posCheck: v => /^\d+$/.test(v) || isName(v) },
  "run view": { bool: ["--log", "--log-failed", "--exit-status", "-v", "--verbose"], val: { "--json": isJsonFields, "--jq": jqOk, "-q": jqOk, "--repo": isRepo, "-R": isRepo, "--job": isDigits, "--attempt": isDigits }, maxPos: 1, posCheck: v => /^\d+$/.test(v) },
  "run list": { bool: [], val: { "--json": isJsonFields, "--jq": jqOk, "-q": jqOk, "--repo": isRepo, "-R": isRepo, "--limit": isDigits, "-L": isDigits, "--branch": isWorkflowRef, "-b": isWorkflowRef, "--workflow": isWorkflowRef, "-w": isWorkflowRef, "--status": isName, "-s": isName, "--event": isName, "-e": isName, "--user": isName, "-u": isName }, maxPos: 0 },
};

function judgeGh(args, ctx) {
  if (args[0] === "api") return decideGhApiRead(ctx.raw) ? null : "GH_API";
  const key = args.length >= 2 ? `${args[0]} ${args[1]}` : "";
  if (!Object.hasOwn(GH_READ, key)) return "GH_SUB";
  const spec = GH_READ[key];
  const parsed = parseArgs(args.slice(2), spec);
  if (!parsed) return "GH_OPTION";
  if (parsed.pos.some(p => !spec.posCheck(p))) return "GH_OPTION";
  return null;
}

// ---------- 7. 파일 읽기·텍스트 명령 ----------
const REL_SIMPLE = /^[A-Za-z0-9._=/:+-]+$/;

const FILE_READ = {
  cat: { spec: { bool: ["-n"], val: {} }, files: true },
  head: { spec: { bool: ["-q", "-v"], val: { "-n": isSignedDigits, "-c": isSignedDigits }, attached: [/^-\d+$/] }, files: true },
  tail: { spec: { bool: ["-q", "-v"], val: { "-n": isSignedDigits, "-c": isSignedDigits }, attached: [/^-\d+$/] }, files: true },
  wc: { spec: { bool: ["-l", "-w", "-c", "-m", "-L"], val: {} }, files: true },
  ls: { spec: { bool: ["-l", "-a", "-A", "-1", "-R", "-d", "-h", "-t", "-S", "-r"], val: {} }, files: true },
  stat: { spec: { bool: ["-L"], val: { "-c": null } }, files: true },
  file: { spec: { bool: ["-b", "-i", "-L", "-s", "-n"], val: {} }, files: true },
  nl: { spec: { bool: [], val: {} }, files: true },
  cut: { spec: { bool: ["-s"], val: { "-d": isOneChar, "-f": isListRange, "-c": isListRange, "-b": isListRange } }, files: true },
  tr: { spec: { bool: ["-d", "-s", "-c"], val: {}, maxPos: 2 }, files: false },
  uniq: { spec: { bool: ["-c", "-d", "-u", "-i"], val: { "-f": isDigits, "-s": isDigits, "-w": isDigits }, maxPos: 1 }, files: true },
  diff: { spec: { bool: ["-u", "-r", "-q", "-s", "-i", "-w", "-b", "-B", "-N", "--brief", "--recursive"], val: { "-U": isDigits, "--unified": isDigits }, attached: [/^-U\d+$/], minPos: 2, maxPos: 2 }, files: true },
  cmp: { spec: { bool: ["-s", "-l", "-b"], val: {}, minPos: 2, maxPos: 2 }, files: true },
  sha256sum: { spec: { bool: ["-c"], val: {} }, files: true },
  basename: { spec: { bool: ["-a"], val: { "-s": null } }, files: false },
  dirname: { spec: { bool: [], val: {} }, files: false },
  realpath: { spec: { bool: ["-e", "-m", "-q", "-s"], val: {} }, files: true },
  pwd: { spec: { bool: ["-L", "-P"], val: {}, maxPos: 0 }, files: false },
  echo: { spec: { bool: ["-n"], val: {} }, files: false },
  printf: { spec: { bool: [], val: {} }, files: false },
  true: { spec: { bool: [], val: {}, maxPos: 0 }, files: false },
  date: { spec: { bool: ["-u", "--utc", "-R", "--rfc-email"], val: {} }, files: false, datePos: true },
  jq: { spec: { bool: ["-r", "-c", "-e", "-S", "-s", "-M", "-j", "-a", "-n", "-C", "--raw-output", "--compact-output", "--sort-keys", "--slurp", "--exit-status", "--null-input", "--join-output", "--ascii-output", "--monochrome-output", "--color-output"], val: {} }, files: true, jqFilter: true },
  sort: { spec: { bool: ["-r", "-n", "-u", "-f", "-h", "-V", "-s", "-b", "-d", "-i", "-g"], val: { "-k": v => /^\d[\d.,]*[nrbdfghiMRV]*$/.test(v), "-t": isOneChar }, attached: [/^-k\d[\d.,]*[nrbdfghiMRV]*$/, /^-t.$/] }, files: true },
  grep: { spec: { bool: ["-n", "-i", "-I", "-w", "-E", "-F", "-G", "-P", "-l", "-L", "-c", "-h", "-H", "-o", "-q", "-s", "-v", "-x", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp", "--count", "--files-with-matches", "--files-without-match", "--no-filename", "--with-filename", "--only-matching", "--quiet", "--no-messages"], val: { "-e": null, "-A": isDigits, "-B": isDigits, "-C": isDigits, "-m": isDigits }, attached: [/^-[ABCm]\d+$/] }, files: true, patternPos: true },
  rg: { spec: { bool: ["-n", "-i", "-w", "-x", "-F", "-S", "-s", "-l", "-L", "-c", "-H", "-h", "-o", "-q", "-v", "--no-heading", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--fixed-strings", "--smart-case", "--files-with-matches", "--files-without-match", "--count", "--no-filename", "--with-filename", "--only-matching", "--quiet", "--no-messages"], val: { "-e": null, "-A": isDigits, "-B": isDigits, "-C": isDigits, "-m": isDigits, "-g": null }, attached: [/^-[ABC]\d+$/] }, files: true, patternPos: true },
  sed: { spec: { bool: ["-n"], val: {} }, files: true, sed: true },
  find: { files: true, find: true },
};

const SED_SCRIPT = /^(?:\d+|\$|\/[^/]*\/)(?:,(?:\d+|\$|\/[^/]*\/))?p$/;

function judgeFileRead(name, args, ctx) {
  const entry = FILE_READ[name];
  if (entry.find) return judgeFind(args, ctx);
  if (entry.sed) {
    const parsed = parseArgs(args, entry.spec);
    if (!parsed || !parsed.opts.includes("-n") || parsed.pos.length < 1) return "SED_OPTION";
    if (!SED_SCRIPT.test(parsed.pos[0])) return "SED_SCRIPT";
    return anySecret(parsed.pos.slice(1), ctx.dir) ? "SECRET" : null;
  }
  if (name === "date") {
    const parsed = parseArgs(args, entry.spec);
    if (!parsed) return "OPTION";
    return parsed.pos.every(p => p.startsWith("+")) && parsed.pos.length <= 1 ? null : "OPTION";
  }
  const parsed = parseArgs(args, entry.spec);
  if (!parsed) return "OPTION";
  let files = parsed.pos;
  if (entry.jqFilter) {
    if (parsed.pos.length < 1 || !jqOk(parsed.pos[0])) return "JQ_FILTER";
    files = parsed.pos.slice(1);
  }
  if (entry.patternPos && !parsed.opts.includes("-e") && !parsed.opts.includes("--regexp")) {
    if (parsed.pos.length < 1) return "OPTION";
    files = parsed.pos.slice(1);
  }
  if (name === "grep" && parsed.opts.some(o => ["-r", "-R"].includes(o))) return "OPTION";
  if (entry.files && anySecret(files, ctx.dir)) return "SECRET";
  return null;
}

function judgeFind(args, ctx) {
  let i = 0;
  const paths = [];
  while (i < args.length && !args[i].startsWith("-")) { paths.push(args[i]); i += 1; }
  if (anySecret(paths, ctx.dir)) return "SECRET";
  const valued = new Set(["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-newer", "-size", "-mtime"]);
  const flags = new Set(["-print", "-print0", "-prune", "-empty", "-true", "-false", "-o", "-a", "-L", "-H"]);
  for (; i < args.length; i += 1) {
    const t = args[i];
    if (flags.has(t)) continue;
    if (!valued.has(t)) return "FIND_OPTION";
    const v = args[i + 1];
    if (v === undefined) return "FIND_OPTION";
    if (t === "-type" && !["f", "d", "l"].includes(v)) return "FIND_OPTION";
    if ((t === "-maxdepth" || t === "-mindepth") && !isDigits(v)) return "FIND_OPTION";
    if (t === "-newer" && isSecretLike(v, ctx.dir)) return "SECRET";
    i += 1;
  }
  return null;
}

// ---------- 8. 시험 실행 ----------
const GIT_ENV = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

// 경로가 추적되는 시험 파일이고 HEAD 내용과 같은지 확인한다. 실패는 거부(false).
function isTrackedUnchangedTest(target, dir, relRe) {
  try {
    const abs = path.resolve(dir, target);
    const st = fs.lstatSync(abs);
    if (!st.isFile()) return false;
    const root = execFileSync("git", ["-C", path.dirname(abs), "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 3000, env: GIT_ENV() }).trim();
    const realRoot = fs.realpathSync(root);
    const realAbs = fs.realpathSync(abs);
    const rel = path.relative(realRoot, realAbs).split(path.sep).join("/");
    if (!relRe.test(rel)) return false;
    if (realAbs !== path.join(realRoot, rel)) return false;
    execFileSync("git", ["-C", realRoot, "ls-files", "--error-unmatch", "--", rel], { timeout: 3000, stdio: ["ignore", "pipe", "pipe"], env: GIT_ENV() });
    const head = execFileSync("git", ["-C", realRoot, "show", `HEAD:${rel}`], { timeout: 3000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: GIT_ENV() });
    return head.equals(fs.readFileSync(realAbs));
  } catch {
    return false;
  }
}

function judgeTestRun(name, args, ctx) {
  if (name === "node") {
    if (args[0] === "--check") return args.length === 2 && REL_SIMPLE.test(args[1]) && !isSecretLike(args[1], ctx.dir) ? null : "NODE_CHECK";
    if (args.length < 1 || !REL_SIMPLE.test(args[0]) || args[0].startsWith("-")) return "TEST_RUN";
    if (args.slice(1).some(a => a.startsWith("-") || !REL_SIMPLE.test(a))) return "TEST_RUN";
    return isTrackedUnchangedTest(args[0], ctx.dir, /^scripts\/test-[A-Za-z0-9._-]+\.mjs$/) ? null : "TEST_RUN";
  }
  if (name === "bash") {
    if (args.length < 1 || !REL_SIMPLE.test(args[0]) || args[0].startsWith("-")) return "TEST_RUN";
    if (args.slice(1).some(a => a.startsWith("-") || !REL_SIMPLE.test(a))) return "TEST_RUN";
    return isTrackedUnchangedTest(args[0], ctx.dir, /^scripts\/test-[A-Za-z0-9._-]+\.sh$/) ? null : "TEST_RUN";
  }
  // python3 -I <경로>
  if (args[0] !== "-I" || args.length < 2 || !REL_SIMPLE.test(args[1]) || args[1].startsWith("-")) return "TEST_RUN";
  if (args.slice(2).some(a => a.startsWith("-") || !REL_SIMPLE.test(a))) return "TEST_RUN";
  return isTrackedUnchangedTest(args[1], ctx.dir, /^scripts\/(?:validate|test)-[A-Za-z0-9._-]+\.py$/) ? null : "TEST_RUN";
}

// ---------- 9. 명령 한 개 판정 ----------
function judgeCommand(name, args, ctx) {
  if (name === "git") return judgeGit(args, ctx);
  if (name === "gh") return judgeGh(args, ctx);
  if (name === "node" || name === "bash" || name === "python3") return judgeTestRun(name, args, ctx);
  if (Object.hasOwn(FILE_READ, name)) return judgeFileRead(name, args, ctx);
  return "UNLISTED";
}

const SAFE_NAME = /^[A-Za-z0-9._/-]{1,40}$/;

// 전체 명령 판정. ok면 통과, 아니면 막힌 명령 이름(안전한 형태만)과 사유 코드.
export function judgeReadonlyCommand(command, { cwd = process.cwd(), tmpRoots = defaultTmpRoots() } = {}) {
  if (typeof command !== "string") return { ok: false, name: "", code: "NO_COMMAND" };
  const segs = splitReadonlyCommand(command);
  if (!segs) return { ok: false, name: "", code: "SYNTAX" };
  const hasPipe = segs.some(s => s.after === "|");
  let dir = cwd;
  for (const seg of segs) {
    const words = splitWords(seg.raw);
    if (!words || words.length === 0) return { ok: false, name: "", code: "SYNTAX" };
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return { ok: false, name: "", code: "ASSIGNMENT" };
    const name = words[0];
    const label = SAFE_NAME.test(name) ? name : "(이름 확인 불가)";
    if (name === "cd") {
      // cd는 && 또는 끝에서만 허용한다. 파이프 안이거나 ;로 이어지면 뒤 명령의 cwd가 불확실하다.
      const ok = words.length === 2 && !hasPipe && (seg.after === "&&" || seg.after === null) && words[1] !== "-";
      if (!ok) return { ok: false, name: label, code: "CD" };
      const target = path.resolve(dir, words[1]);
      try {
        if (!fs.statSync(target).isDirectory()) return { ok: false, name: label, code: "CD" };
      } catch {
        return { ok: false, name: label, code: "CD" };
      }
      dir = target;
      continue;
    }
    const code = judgeCommand(name, words.slice(1), { dir, raw: seg.raw, tmpRoots });
    if (code !== null) return { ok: false, name: label, code };
  }
  return { ok: true, name: "", code: "ALLOW" };
}

const CODE_KO = Object.freeze({
  NO_COMMAND: "명령 문자열이 없습니다",
  SYNTAX: "연결자·치환·리디렉션·백그라운드 등 해석할 수 없는 문법입니다",
  ASSIGNMENT: "변수 대입 접두어가 붙어 있습니다",
  UNLISTED: "허용 목록에 없는 명령입니다",
  CD: "cd는 && 또는 단독으로만 쓸 수 있고 실제 디렉터리여야 합니다",
  GIT_GLOBAL: "git 전역 옵션(-C 이외)은 허용되지 않습니다",
  GIT_SUB: "허용되지 않은 git 하위 명령입니다",
  GIT_OPTION: "허용 목록에 없는 git 옵션이거나 값이 잘못됐습니다",
  GIT_BRANCH_WRITE: "git branch는 목록 조회만 허용됩니다",
  GIT_REMOTE: "git 원격은 이름이나 https 주소만 허용됩니다",
  GIT_REFSPEC: "git fetch의 refspec은 단순 이름만 허용됩니다",
  CLONE_OUTSIDE_TMP: "git clone 목적지는 임시 폴더 안이어야 합니다",
  CHECKOUT_OUTSIDE_TMP: "git checkout --detach는 임시 폴더 안의 clone에서만 허용됩니다",
  GH_SUB: "허용되지 않은 gh 명령입니다(읽기 명령만 허용)",
  GH_OPTION: "허용 목록에 없는 gh 옵션이거나 값이 잘못됐습니다",
  GH_API: "gh api는 GET 조회만 허용됩니다",
  OPTION: "허용 목록에 없는 옵션이거나 인자 개수가 맞지 않습니다",
  FIND_OPTION: "find는 이름·형식 조회 옵션만 허용됩니다(실행·삭제·출력 파일 옵션 불가)",
  SED_OPTION: "sed는 -n과 주소+p 형태만 허용됩니다",
  SED_SCRIPT: "sed 스크립트는 주소와 p만 허용됩니다",
  JQ_FILTER: "jq 필터는 환경 변수 읽기(env·$)를 쓸 수 없습니다",
  NODE_CHECK: "node --check는 저장소 파일 한 개만 허용됩니다",
  TEST_RUN: "시험 실행은 git에 추적되고 HEAD와 같은 scripts/test-* 파일만 허용됩니다",
  SECRET: "토큰·정책·환경 변수·.env 같은 비밀 후보 경로는 읽을 수 없습니다",
  GUARD_ERROR: "판정 중 내부 오류가 났습니다",
});

export function readonlyDenyMessage(role, verdict) {
  const reason = CODE_KO[verdict.code] ?? "허용 목록 밖의 명령입니다";
  const who = verdict.name ? `막힌 명령: ${verdict.name}` : "막힌 명령: (해석 불가)";
  return `읽기 전용 Agent(${role})의 Bash 호출을 거부했습니다. ${who}. 사유: ${reason}. `
    + "허용되는 대안: git show·diff·log·grep, 파일 cat·head·sed -n·grep, gh api GET·gh pr view 같은 단순 조회 명령 한 개씩. "
    + "막히면 우회하지 말고 확인하지 못함(UNKNOWN/BLOCKED)으로 보고하세요.";
}

// PreToolUse 입력을 보고 거부 출력 객체 또는 null(통과)을 돌려준다. 예외를 던지지 않는다(예외는 거부).
export function evaluateReadonlyAgentBashGuard(hookEvent, options = {}) {
  let role = null;
  try {
    role = readonlyAgentRoleOf(hookEvent);
  } catch {
    return null;
  }
  if (role === null) return null;
  if (hookEvent.tool_name !== "Bash") return null;

  let verdict;
  try {
    const cwd = typeof hookEvent.cwd === "string" && hookEvent.cwd !== "" ? hookEvent.cwd : process.cwd();
    verdict = judgeReadonlyCommand(hookEvent.tool_input?.command, { cwd, tmpRoots: options.tmpRoots });
  } catch {
    verdict = { ok: false, name: "", code: "GUARD_ERROR" };
  }
  if (verdict.ok) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: readonlyDenyMessage(role, verdict),
    },
  };
}
