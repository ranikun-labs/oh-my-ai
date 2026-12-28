// RPL-160: 조회(ops-runner)·검수(independent-reviewer) Agent의 Bash 호출을 승인된 명령 목록으로 제한한다.
// Claude Code PreToolUse(Bash)에서만 쓰인다. 입력의 agent_type이 두 역할일 때만 판정하고, 나머지는 null(통과)이다.
//
// 원칙
// - 통과면 null, 거부면 deny 출력. "allow"는 내지 않는다(기존 권한 확인·다른 가드를 건너뛰지 않게).
// - 명령은 연결자(|, &&, ;)로 나눠 각 단순 명령을 목록과 비교한다. 해석할 수 없으면 거부(fail-closed).
// - 목록에 있는 명령도 옵션을 목록으로 본다. 모르는 옵션은 거부한다.
// - 판정은 저장소 코드를 실행하지 않는다. 가드 자신의 git 호출은 안전 설정(hook·fsmonitor·pager 끔, bare 저장소 명시만)과
//   GIT_* 환경 정리를 쓰고, 저장소 설정 파일은 git을 띄우지 않고 텍스트로 읽는다.
//
// 한계(docs/contracts/agent-manifest-guard.md의 "읽기 전용 Agent Bash 가드" 절과 같다)
// - 허용된 시험 코드가 실행 중 쓰는 것은 막지 못한다.
// - Main이 다른 종류의 Agent에게 맡긴 조회, Codex, 내장 조사 Agent, 가드 설치 전 세션은 대상이 아니다.
// - 추적된 파일의 내용을 git 조회로 읽는 것은 비밀 이름 규칙 밖이면 막지 못한다.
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

const MAX_COMMAND_LENGTH = 16384;
const MAX_WALK_ENTRIES = 20000;

// agent_type의 마지막 구간을 정규화한 이름으로 두 역할을 찾는다. 없으면 null.
export function readonlyAgentRoleOf(hookEvent) {
  const raw = hookEvent && typeof hookEvent === "object" ? hookEvent.agent_type : undefined;
  if (typeof raw !== "string") return null;
  const key = agentNameKey(raw);
  return Object.hasOwn(READONLY_AGENT_ROLES, key) ? READONLY_AGENT_ROLES[key] : null;
}

// ---------- 1. 연결자 분리 ----------
const trimAscii = s => {
  let a = 0;
  let b = s.length;
  while (a < b && (s[a] === " " || s[a] === "\t")) a += 1;
  while (b > a && (s[b - 1] === " " || s[b - 1] === "\t")) b -= 1;
  return s.slice(a, b);
};

// 따옴표 밖의 연결자(|, &&, ;)로 나눈다. 리디렉션은 2>&1, 2>/dev/null, >/dev/null만 허용하고 세그먼트에서 뺀다.
// 따옴표 밖의 위험 문법과 줄바꿈은 전부 null(해석 불가). 길이 상한과 선형 처리는 호출자가 보장한다.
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
        if (!/^(?:[ \t|;&]|$)/.test(command.slice(j, j + 1))) return null;
        i = j - 1;
        continue;
      }
      while (command[j] === " " || command[j] === "\t") j += 1;
      const m2 = /^\/dev\/null(?=$|[ \t|;&])/.exec(command.slice(j, j + 10));
      if (!m2) return null;
      if (fd !== null && fd !== "2") return null;
      i = j + m2[0].length - 1;
      continue;
    }
    if (ch === "<" || ch === "(" || ch === ")" || ch === "`" || ch === "$" || ch === "\\"
      || ch === "{" || ch === "}" || ch === "*" || ch === "?" || ch === "[" || ch === "]"
      || ch === "!" || ch === "#") return null;
    if (ch === "~" && (buf === "" || buf.endsWith(" ") || buf.endsWith("\t"))) return null; // 틸드 확장
    buf += ch;
  }
  if (quote !== null) return null;
  out.push({ raw: buf, after: null });
  const trimmed = out.map(s => ({ raw: trimAscii(s.raw), after: s.after }));
  if (trimmed.some(s => s.raw === "")) return null;
  return trimmed;
}

// 검증된 세그먼트를 단어로 나눈다. 따옴표는 벗기고, 따옴표 밖의 틸드(HEAD~1)는 그대로 둔다.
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
// 규칙: 떨어진 값은 '-'로 시작하면 거부한다(옵션이 다음 옵션을 값으로 삼키는 것을 막는다).
// 짧은 옵션 묶음(-la, -rn)은 글자마다 값 없는 허용 옵션일 때만 받는다. 모르는 옵션은 null.
function parseArgs(args, spec) {
  const opts = [];
  const pos = [];
  let onlyPos = false;
  const bool = spec.bool ?? [];
  const val = spec.val ?? {};
  const attached = spec.attached ?? [];
  const takeValue = (name, i) => {
    const v = args[i + 1];
    if (v === undefined || v.startsWith("-")) return null;
    const check = val[name];
    if (check && !check(v)) return null;
    return v;
  };
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i];
    if (onlyPos) { pos.push(t); continue; }
    if (t === "--") { onlyPos = true; continue; }
    if (!(t.startsWith("-") && t.length > 1)) { pos.push(t); continue; }
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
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
        if (takeValue(t, i) === null) return null;
        opts.push(t);
        i += 1;
        continue;
      }
      return null;
    }
    if (bool.includes(t)) { opts.push(t); continue; }
    if (Object.hasOwn(val, t)) {
      if (takeValue(t, i) === null) return null;
      opts.push(t);
      i += 1;
      continue;
    }
    if (attached.some(re => re.test(t))) { opts.push(t); continue; }
    if (/^-[A-Za-z0-9]{2,}$/.test(t) && [...t.slice(1)].every(ch => bool.includes(`-${ch}`))) {
      for (const ch of t.slice(1)) opts.push(`-${ch}`);
      continue;
    }
    return null;
  }
  if (spec.maxPos !== undefined && pos.length > spec.maxPos) return null;
  if (spec.minPos !== undefined && pos.length < spec.minPos) return null;
  return { opts, pos };
}

const isDigits = v => /^\d+$/.test(v);
const isSignedDigits = v => /^\+?\d+$/.test(v);
const isName = v => /^[A-Za-z0-9._/*-]+$/.test(v);
const isOneChar = v => v.length === 1;
const isListRange = v => /^[0-9,-]+$/.test(v);
const jqOk = f => !(f.includes("$") || /\benv\b/.test(f)); // gojq의 env·$ENV 읽기 차단(gh-api-read-allow와 같은 규칙)
const isRepo = v => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(v);
const isJsonFields = v => /^[A-Za-z0-9_,]+$/.test(v);
const isGitSha = v => /^[0-9a-f]{7,64}$/.test(v);
const isGitRef = v => /^[A-Za-z0-9._/-]+$/.test(v) && !v.startsWith("-");
const isWorkflowRef = v => /^[A-Za-z0-9._/-]+$/.test(v);
const isStatusFormat = v => v === "v1" || v === "v2";
const isWordMode = v => ["plain", "color", "porcelain", "none"].includes(v);

// ---------- 3. 경로·비밀 판정 ----------
const SECRET_NAMES = new Set([".netrc", ".git-credentials", ".npmrc", ".pypirc", ".credentials.json", "auth.json"]);
const SECRET_SEGMENTS = ["/.claude/.credentials.json", "/.codex/auth.json", "/.docker/config.json", "/.config/gh",
  "/.config/oh-my-ai/model-policy.json", "/.ssh", "/.gnupg", "/.aws"];
const HOME_REAL = (() => { try { return fs.realpathSync(os.homedir()); } catch { return null; } })();

// 파일 이름이 비밀 후보인지(.env*, 인증서·키·자격 증명 파일).
export function secretName(name) {
  return name.startsWith(".env") || SECRET_NAMES.has(name) || /^id_[A-Za-z0-9_-]+$/.test(name) || name.endsWith(".pem");
}
// 경로 어딘가에 비밀 위치 구간이 있는지.
export function secretSegment(p) {
  const probe = `${p}/`;
  return SECRET_SEGMENTS.some(s => probe.includes(`${s}/`));
}

// 존재하는 가장 긴 앞부분을 realpath로 풀고 남은 이름을 붙인다. 끊어진 심볼릭 링크는 null(판정 불가 = 거부).
export function resolveExisting(abs) {
  let cur = abs;
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      let link = false;
      try { link = fs.lstatSync(cur).isSymbolicLink(); } catch { link = false; }
      if (link) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

const insideDir = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// 임시 폴더 기준 목록(realpath). 기본값은 os.tmpdir()과 /tmp다.
export function defaultTmpRoots() {
  const roots = new Set();
  for (const r of [os.tmpdir(), "/tmp"]) {
    try { roots.add(fs.realpathSync(r)); } catch { /* 없으면 건너뜀 */ }
  }
  return [...roots];
}

// 디렉터리에서 위로 올라가 .git(폴더 또는 gitfile)을 찾는다.
// 반환: { root, dotgit, isFile } | { bad: 코드 } | null(저장소 없음).
// .git 없이 HEAD·objects·refs만 있는 폴더는 bare 모양이므로 bad로 본다(추적 파일로 만든 가짜 저장소 차단).
export function findRepo(startDir) {
  let cur = startDir;
  for (;;) {
    const dotgit = path.join(cur, ".git");
    let st = null;
    try { st = fs.lstatSync(dotgit); } catch { st = null; }
    if (st) {
      if (st.isSymbolicLink()) return { bad: "SYMLINK_GIT" };
      return { root: cur, dotgit, isFile: st.isFile() };
    }
    if (["HEAD", "objects", "refs"].every(n => fs.existsSync(path.join(cur, n)))) return { bad: "BARE_SHAPE" };
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

// 저장소의 공용 설정 폴더와 개별 설정 폴더. gitfile이면 gitdir과 commondir를 따라간다.
function repoDirs(repo) {
  if (!repo.isFile) return { gitDir: repo.dotgit, commonDir: repo.dotgit };
  const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(repo.dotgit, "utf8"));
  if (!m) throw new Error("gitfile without gitdir");
  const gitDir = path.resolve(repo.root, m[1].trim());
  let commonDir = gitDir;
  try { commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim()); } catch { /* 일반 worktree */ }
  return { gitDir, commonDir };
}

// 설정 파일을 텍스트로 읽는다(git 실행 없음). 없으면 빈 목록, 읽기 오류는 던진다(호출자가 거부).
function configEntries(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return []; throw e; }
  const out = [];
  let section = "";
  let sub = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (header) { section = header[1].toLowerCase(); sub = header[2] ?? null; continue; }
    const key = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (key) out.push({ name: `${section}${sub !== null ? `.${sub}` : ""}.${key[1].toLowerCase()}`.toLowerCase(), value: key[2] ?? "" });
  }
  return out;
}

// 저장소 실행형 설정(fsmonitor·pager·hooksPath·외부 diff·필터·alias·include 등). 하나라도 있으면 거부한다.
const DANGEROUS_CONFIG = [
  /^core\.(fsmonitor|sshcommand|pager|hookspath|askpass|worktree|gitproxy|editor)$/,
  /^(include|includeif)(\.|$)/,
  /^alias\./,
  /^protocol\.ext\./,
  /^diff\.external$/,
  /^diff\..+\.(command|textconv)$/,
  /^filter\..+\.(clean|smudge|process)$/,
  /^uploadpack\./,
  /^remote\..+\.(uploadpack|receivepack|vcs|promisor)$/,
  /^credential(\..+)?\.helper$/,
  /^gpg(\..+)?\.program$/,
  /^url\..+\.insteadof$/,
  /^url\..+\.pushinsteadof$/,
];
function unsafeConfig(repo) {
  const dirs = repoDirs(repo);
  const files = new Set([path.join(dirs.commonDir, "config"), path.join(dirs.gitDir, "config")]);
  for (const f of files) {
    for (const e of configEntries(f)) {
      if (DANGEROUS_CONFIG.some(re => re.test(e.name))) return true;
      // ext:: 전송은 명령을 실행한다. 원격 주소에 있으면 fetch·ls-remote가 명령을 띄운다.
      if (/(^|\s)ext::/i.test(e.value ?? "")) return true;
    }
  }
  return false;
}
// 저장소 설정의 remote 이름 목록(URL은 읽지 않는다).
function remoteNames(repo) {
  const dirs = repoDirs(repo);
  const names = new Set();
  for (const f of new Set([path.join(dirs.commonDir, "config"), path.join(dirs.gitDir, "config")])) {
    let text;
    try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const m of text.matchAll(/^\s*\[\s*remote\s+"([^"]+)"\s*\]/gm)) names.add(m[1]);
  }
  return names;
}

// 읽기 경로 판정. 허용 범위는 임시 폴더 또는 정상 저장소 안이다. 홈 폴더 자체가 저장소이면 제외한다.
// 반환: null(허용) | "PATH"(범위 밖) | "SECRET"(비밀 후보).
export function readPathCode(token, dir, tmpRoots) {
  if (token === "-") return null;
  const abs = path.resolve(dir, token);
  if (abs === "/dev/null") return null;
  if (abs === "/dev" || abs.startsWith("/dev/") || abs === "/proc" || abs.startsWith("/proc/") || abs === "/sys" || abs.startsWith("/sys/")) return "PATH";
  const real = resolveExisting(abs);
  if (real === null) return "PATH";
  if (secretName(path.basename(abs)) || secretName(path.basename(real)) || secretSegment(real) || secretSegment(abs)) return "SECRET";
  if (tmpRoots.some(r => insideDir(real, r))) return null;
  let isDir = false;
  try { isDir = fs.statSync(real).isDirectory(); } catch { isDir = false; }
  const repo = findRepo(isDir ? real : path.dirname(real));
  if (!repo || repo.bad) return "PATH";
  if (HOME_REAL !== null && repo.root === HOME_REAL) return "PATH";
  return null;
}

// 재귀 읽기 대상 폴더 안에 비밀 후보가 있는지 본다. 심볼릭 링크는 따라가지 않고, .git 폴더는 건너뛴다.
export function treeCode(absDir) {
  let real;
  try { real = resolveExisting(absDir); } catch { return "PATH"; }
  if (real === null) return "PATH";
  let st;
  try { st = fs.lstatSync(real); } catch { return null; }
  if (!st.isDirectory()) return null;
  const queue = [real];
  let seen = 0;
  while (queue.length > 0) {
    const d = queue.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      seen += 1;
      if (seen > MAX_WALK_ENTRIES) return "TREE_LIMIT";
      const full = path.join(d, e.name);
      if (secretName(e.name) || secretSegment(full)) return "SECRET";
      if (e.isDirectory() && e.name !== ".git") queue.push(full);
    }
  }
  return null;
}

// 여러 경로 중 첫 번째 거부 사유.
function readPathsCode(tokens, dir, tmpRoots) {
  for (const t of tokens) {
    const code = readPathCode(t, dir, tmpRoots);
    if (code) return code;
  }
  return null;
}

// git 인자 중 "rev:path" 형태의 path 쪽 비밀 이름을 본다.
const gitArgSecret = t => {
  const p = t.includes(":") ? t.slice(t.lastIndexOf(":") + 1) : t;
  return p !== "" && (secretName(path.basename(p)) || secretSegment(p));
};

// ---------- 4. 가드 자신의 git 호출 ----------
const SAFE_GIT_PREFIX = ["-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat"];
function guardEnv() {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/",
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}
// 저장소 설정 검사를 통과한 저장소에서만 부른다. 실패(예외)는 호출자가 거부로 바꾼다.
function guardGit(dir, args) {
  return execFileSync("git", [...SAFE_GIT_PREFIX, "-C", dir, ...args], {
    env: guardEnv(), timeout: 3000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

// ---------- 5. git 명령 ----------
const GIT_READ = {
  show: { bool: ["--stat", "--name-only", "--name-status", "--oneline", "--no-patch", "-s", "-p", "--patch", "--no-color", "--shortstat", "--numstat", "--raw", "--abbrev-commit", "--pretty", "-w", "--word-diff"],
    val: { "--format": null, "--pretty": null, "-U": isDigits, "--unified": isDigits, "--stat": isDigits, "--word-diff": isWordMode }, attached: [/^-U\d+$/] },
  diff: { bool: ["--stat", "--name-only", "--name-status", "--numstat", "--shortstat", "--summary", "--cached", "--staged", "--no-color", "--no-ext-diff", "--patch", "-p", "--no-patch", "-s", "--check", "--exit-code", "--quiet", "--raw", "--full-index", "--minimal", "--patience", "--histogram", "--no-renames", "-w", "--word-diff"],
    val: { "-U": isDigits, "--unified": isDigits, "--diff-filter": isName, "--stat": isDigits, "--word-diff": isWordMode }, attached: [/^-U\d+$/] },
  log: { bool: ["--oneline", "--stat", "--name-only", "--name-status", "--no-patch", "-s", "-p", "--patch", "--graph", "--first-parent", "--no-merges", "--merges", "--all", "--decorate", "--no-decorate", "--no-color", "--date-order", "--topo-order", "--reverse", "--follow", "--shortstat", "--numstat", "--root", "--abbrev-commit", "--no-abbrev-commit", "--branches", "--tags", "--remotes", "--pretty"],
    val: { "-n": isDigits, "--max-count": isDigits, "--skip": isDigits, "--since": null, "--until": null, "--after": null, "--before": null, "--author": null, "--grep": null, "--format": null, "--pretty": null, "--date": null, "--abbrev": isDigits, "-S": null, "-G": null }, attached: [/^-\d+$/, /^-[SG].+$/] },
  status: { bool: ["-s", "--short", "-b", "--branch", "--porcelain", "--ignored", "--no-renames"], val: { "--porcelain": isStatusFormat, "--untracked-files": v => ["no", "normal", "all"].includes(v) }, attached: [/^-u(no|normal|all)$/] },
  "rev-parse": { bool: ["--verify", "--quiet", "-q", "--short", "--abbrev-ref", "--show-toplevel", "--is-inside-work-tree", "--is-bare-repository", "--show-prefix", "--git-dir", "--git-common-dir", "--absolute-git-dir", "--symbolic-full-name", "--show-cdup", "--is-inside-git-dir"], val: {} },
  "ls-tree": { bool: ["-r", "-t", "-d", "-l", "--long", "--name-only", "--name-status", "--full-tree", "--full-name"], val: {} },
  "ls-files": { bool: ["-c", "--cached", "-o", "--others", "-m", "--modified", "-d", "--deleted", "-s", "--stage", "--full-name", "--exclude-standard"], val: {} },
  grep: { bool: ["-n", "-i", "-I", "-w", "-E", "-F", "-G", "-P", "-l", "-L", "-c", "-h", "-H", "-o", "-q", "-v", "-x", "-r", "-R", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp", "--count", "--files-with-matches", "--files-without-match", "--no-color", "--cached", "--heading", "--break", "--full-name"],
    val: { "-e": null, "-A": isDigits, "-B": isDigits, "-C": isDigits }, attached: [/^-[ABC]\d+$/] },
  "merge-base": { bool: ["--is-ancestor", "--all", "--fork-point", "--octopus", "--independent"], val: {} },
  "cat-file": { bool: ["-t", "-s", "-p", "-e"], val: {}, maxPos: 1, minPos: 1 },
  blame: { bool: ["-w", "-s", "-e", "--porcelain", "--line-porcelain", "--show-email", "-f", "--root"], val: { "-L": null, "--date": null } },
  "rev-list": { bool: ["--count", "--all", "--first-parent", "--no-merges", "--merges", "--reverse", "--oneline", "--left-right", "--ancestry-path", "--branches", "--tags", "--remotes", "--topo-order", "--date-order"],
    val: { "-n": isDigits, "--max-count": isDigits, "--since": null, "--until": null, "--author": null, "--grep": null }, attached: [/^-\d+$/] },
  "merge-tree": { bool: ["--name-only", "--no-messages"], val: {}, minPos: 2, maxPos: 3 },
};

// 가드가 판정할 때 쓰는 git 저장소 정보. repo가 없거나 위험하면 코드를 돌려준다.
function repoOf(dir, tmpRoots) {
  let real;
  try { real = resolveExisting(dir); } catch { return { code: "NOT_REPO" }; }
  if (real === null) return { code: "NOT_REPO" };
  const repo = findRepo(real);
  if (!repo) return { code: "NOT_REPO" };
  if (repo.bad) return { code: repo.bad };
  if (unsafeConfig(repo)) return { code: "UNSAFE_CONFIG" };
  return { repo, real };
}

function judgeGit(args, ctx) {
  let i = 0;
  let dir = ctx.dir;
  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "-C") {
      if (args[i + 1] === undefined) return "GIT_OPTION";
      dir = path.resolve(ctx.dir, args[i + 1]);
      i += 2;
    } else if (args[i] === "--no-pager") {
      i += 1;
    } else {
      return "GIT_GLOBAL";
    }
  }
  const sub = args[i];
  if (sub === undefined) return "GIT_SUB";
  const rest = args.slice(i + 1);
  // 작업 폴더(-C 또는 현재 폴더)도 허용 범위 안이어야 한다.
  const dirCode = readPathCode(dir, "/", ctx.tmpRoots);
  if (dirCode) return dirCode;

  if (sub === "clone") {
    const parsed = parseArgs(rest, {
      bool: ["-q", "--quiet", "--no-tags", "--single-branch", "--no-checkout"],
      val: { "--depth": isDigits, "--branch": isName, "-b": isName },
    });
    if (!parsed || parsed.pos.length !== 2) return "GIT_OPTION";
    const [source, dest] = parsed.pos;
    // 원본은 임시 폴더 밖의 로컬 저장소 절대 경로만 허용한다. 원격 URL과 상대 경로는 거부한다.
    if (!path.isAbsolute(source) || source.includes("::")) return "GIT_REMOTE";
    const srcReal = resolveExisting(source);
    if (srcReal === null || ctx.tmpRoots.some(r => insideDir(srcReal, r))) return "CLONE_SOURCE";
    const srcRepo = findRepo(srcReal);
    if (!srcRepo || srcRepo.bad || srcRepo.root !== srcReal || unsafeConfig(srcRepo)) return "CLONE_SOURCE";
    const destReal = resolveExisting(path.resolve(dir, dest));
    if (destReal === null || !ctx.tmpRoots.some(r => insideDir(destReal, r) && destReal !== r)) return "CLONE_OUTSIDE_TMP";
    try { if (fs.lstatSync(destReal).isSymbolicLink()) return "CLONE_OUTSIDE_TMP"; } catch { /* 아직 없음 */ }
    return null;
  }

  // 나머지 명령은 저장소 안에서만 판정한다.
  const info = repoOf(dir, ctx.tmpRoots);
  if (info.code) return info.code;
  const pathArgsSecret = list => list.some(gitArgSecret);

  if (Object.hasOwn(GIT_READ, sub)) {
    const parsed = parseArgs(rest, GIT_READ[sub]);
    if (!parsed) return "GIT_OPTION";
    if (pathArgsSecret(parsed.pos)) return "SECRET";
    return null;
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
    case "tag": {
      const parsed = parseArgs(rest, { bool: ["--list", "-l"], val: {} });
      if (!parsed) return "GIT_OPTION";
      if (parsed.pos.length > 0 && !parsed.opts.some(o => o === "--list" || o === "-l")) return "GIT_SUB";
      return null;
    }
    case "check-ignore": {
      const parsed = parseArgs(rest, { bool: ["-q", "--quiet", "-v", "--verbose", "-n", "--non-matching"], val: {}, minPos: 1 });
      if (!parsed) return "GIT_OPTION";
      return pathArgsSecret(parsed.pos) ? "SECRET" : null;
    }
    case "range-diff": {
      const parsed = parseArgs(rest, { bool: ["--no-color"], val: {}, minPos: 1, maxPos: 3 });
      if (!parsed) return "GIT_OPTION";
      return null;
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
      if (parsed.pos.length > 0 && !remoteNames(info.repo).has(parsed.pos[0])) return "GIT_REMOTE";
      if (parsed.pos.slice(1).some(r => !isGitRef(r))) return "GIT_REFSPEC";
      return null;
    }
    case "ls-remote": {
      const parsed = parseArgs(rest, { bool: ["--heads", "--tags", "--refs"], val: {}, maxPos: 2 });
      if (!parsed) return "GIT_OPTION";
      if (parsed.pos.length >= 1 && !remoteNames(info.repo).has(parsed.pos[0])) return "GIT_REMOTE";
      if (parsed.pos.slice(1).some(r => !isGitRef(r))) return "GIT_REFSPEC";
      return null;
    }
    case "checkout": {
      const parsed = parseArgs(rest, { bool: ["--detach"], val: {}, maxPos: 1, minPos: 1 });
      if (!parsed || !parsed.opts.includes("--detach") || !isGitSha(parsed.pos[0])) return "GIT_OPTION";
      // 임시 폴더 안의 clone에서만 허용한다.
      if (!ctx.tmpRoots.some(r => insideDir(info.real, r) && info.real !== r)) return "CHECKOUT_OUTSIDE_TMP";
      if (info.repo.isFile) return "CHECKOUT_OUTSIDE_TMP";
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
  "run list": { bool: [], val: { "--json": isJsonFields, "--jq": jqOk, "-q": jqOk, "--repo": isRepo, "-R": isRepo, "--limit": isDigits, "-L": isDigits, "--branch": isWorkflowRef, "-b": isWorkflowRef, "--workflow": isWorkflowRef, "-w": isWorkflowRef, "--status": isName, "-s": isName, "--event": isName, "-e": isName, "--user": isName, "-u": isName }, maxPos: 0, posCheck: () => false },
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
const FILE_READ = {
  cat: { spec: { bool: ["-n"], val: {} }, files: true },
  head: { spec: { bool: ["-q", "-v"], val: { "-n": isSignedDigits, "-c": isSignedDigits }, attached: [/^-\d+$/] }, files: true },
  tail: { spec: { bool: ["-q", "-v"], val: { "-n": isSignedDigits, "-c": isSignedDigits }, attached: [/^-\d+$/] }, files: true },
  wc: { spec: { bool: ["-l", "-w", "-c", "-m", "-L"], val: {} }, files: true },
  ls: { spec: { bool: ["-l", "-a", "-A", "-1", "-d", "-h", "-t", "-S", "-r"], val: {} }, files: true },
  stat: { spec: { bool: ["-L"], val: { "-c": null } }, files: true },
  file: { spec: { bool: ["-b", "-i", "-L", "-s", "-n"], val: {} }, files: true },
  nl: { spec: { bool: [], val: {} }, files: true },
  cut: { spec: { bool: ["-s"], val: { "-d": isOneChar, "-f": isListRange, "-c": isListRange, "-b": isListRange } }, files: true },
  tr: { spec: { bool: ["-d", "-s", "-c"], val: {}, maxPos: 2 }, files: false },
  uniq: { spec: { bool: ["-c", "-d", "-u", "-i"], val: { "-f": isDigits, "-s": isDigits, "-w": isDigits }, maxPos: 1 }, files: true },
  diff: { spec: { bool: ["-u", "-r", "-q", "-s", "-i", "-w", "-b", "-B", "-N", "--brief", "--recursive"], val: { "-U": isDigits, "--unified": isDigits }, attached: [/^-U\d+$/] }, files: true, recursive: true, minPos: 2, maxPos: 2 },
  cmp: { spec: { bool: ["-s", "-l", "-b"], val: {}, minPos: 2, maxPos: 2 }, files: true },
  sha256sum: { spec: { bool: ["-c"], val: {} }, files: true },
  basename: { spec: { bool: ["-a"], val: { "-s": null } }, files: false },
  dirname: { spec: { bool: [], val: {} }, files: false },
  realpath: { spec: { bool: ["-e", "-m", "-q", "-s"], val: {} }, files: true },
  pwd: { spec: { bool: ["-L", "-P"], val: {}, maxPos: 0 }, files: false },
  printf: { spec: { bool: [], val: {} }, files: false },
  true: { spec: { bool: [], val: {}, maxPos: 0 }, files: false },
  date: { spec: { bool: ["-u", "--utc", "-R", "--rfc-email"], val: {} }, files: false, datePos: true },
  jq: { spec: { bool: ["-r", "-c", "-e", "-S", "-s", "-M", "-j", "-a", "-n", "-C", "--raw-output", "--compact-output", "--sort-keys", "--slurp", "--exit-status", "--null-input", "--join-output", "--ascii-output", "--monochrome-output", "--color-output"], val: {} }, files: true, jqFilter: true },
  sort: { spec: { bool: ["-r", "-n", "-u", "-f", "-h", "-V", "-s", "-b", "-d", "-i", "-g"], val: { "-k": v => /^\d[\d.,]*[nrbdfghiMRV]*$/.test(v), "-t": isOneChar }, attached: [/^-k\d[\d.,]*[nrbdfghiMRV]*$/, /^-t.$/] }, files: true },
  grep: { spec: { bool: ["-n", "-i", "-I", "-w", "-E", "-F", "-G", "-P", "-l", "-L", "-c", "-h", "-H", "-o", "-q", "-s", "-v", "-x", "-r", "-R", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp", "--count", "--files-with-matches", "--files-without-match", "--no-filename", "--with-filename", "--only-matching", "--quiet", "--no-messages", "--recursive"], val: { "-e": null, "-A": isDigits, "-B": isDigits, "-C": isDigits, "-m": isDigits }, attached: [/^-[ABCm]\d+$/] }, files: true, patternPos: true, grep: true },
  rg: { spec: { bool: ["-n", "-i", "-w", "-x", "-F", "-S", "-s", "-l", "-c", "-H", "-h", "-o", "-q", "-v", "--no-heading", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--fixed-strings", "--smart-case", "--files-with-matches", "--files-without-match", "--count", "--no-filename", "--with-filename", "--only-matching", "--quiet", "--no-messages"], val: { "-e": null, "-A": isDigits, "-B": isDigits, "-C": isDigits, "-m": isDigits, "-g": null }, attached: [/^-[ABC]\d+$/] }, files: true, patternPos: true, recursive: true },
  sed: { spec: { bool: ["-n"], val: {} }, files: true, sed: true },
  find: { files: true, find: true },
  test: { test: true },
  echo: { echo: true },
};

const SED_SCRIPT = /^(?:\d+|\$|\/[^/]*\/)(?:,(?:\d+|\$|\/[^/]*\/))?p$/;

function judgeFileRead(name, args, ctx) {
  const entry = FILE_READ[name];
  if (entry.echo) return null;
  if (entry.test) {
    if (args.length !== 2 || !["-f", "-d", "-e"].includes(args[0])) return "OPTION";
    return readPathCode(args[1], ctx.dir, ctx.tmpRoots);
  }
  if (entry.find) return judgeFind(args, ctx);
  if (entry.sed) {
    const parsed = parseArgs(args, entry.spec);
    if (!parsed || !parsed.opts.includes("-n") || parsed.pos.length < 1) return "SED_OPTION";
    if (!SED_SCRIPT.test(parsed.pos[0])) return "SED_SCRIPT";
    return readPathsCode(parsed.pos.slice(1), ctx.dir, ctx.tmpRoots);
  }
  if (entry.datePos) {
    const parsed = parseArgs(args, entry.spec);
    if (!parsed) return "OPTION";
    return parsed.pos.every(p => p.startsWith("+")) && parsed.pos.length <= 1 ? null : "OPTION";
  }
  const parsed = parseArgs(args, entry.spec);
  if (!parsed) return "OPTION";
  if (entry.grep || name === "rg") {
    if (parsed.opts.includes("-R")) return "FOLLOW";
  }
  let files = parsed.pos;
  if (entry.jqFilter) {
    if (parsed.pos.length < 1 || !jqOk(parsed.pos[0])) return "JQ_FILTER";
    files = parsed.pos.slice(1);
  }
  if (entry.patternPos && !parsed.opts.includes("-e")) {
    if (parsed.pos.length < 1) return "OPTION";
    files = parsed.pos.slice(1);
  }
  const recursive = parsed.opts.some(o => o === "-r" || o === "--recursive") || (name === "rg");
  if (entry.files) {
    const bad = readPathsCode(files, ctx.dir, ctx.tmpRoots);
    if (bad) return bad;
  }
  if (recursive && (name === "grep" || name === "rg" || name === "diff")) {
    const targets = files.length > 0 ? files : ["."];
    for (const t of targets) {
      const code = treeCode(path.resolve(ctx.dir, t));
      if (code) return code;
    }
  }
  return null;
}

function judgeFind(args, ctx) {
  let i = 0;
  const paths = [];
  while (i < args.length && !args[i].startsWith("-")) { paths.push(args[i]); i += 1; }
  const bad = readPathsCode(paths, ctx.dir, ctx.tmpRoots);
  if (bad) return bad;
  for (const p of paths) {
    const code = treeCode(path.resolve(ctx.dir, p));
    if (code) return code;
  }
  const valued = new Set(["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-newer", "-size", "-mtime"]);
  const flags = new Set(["-print", "-print0", "-prune", "-empty", "-true", "-false", "-o", "-a", "-H"]);
  for (; i < args.length; i += 1) {
    const t = args[i];
    if (flags.has(t)) continue;
    if (!valued.has(t)) return "FIND_OPTION";
    const v = args[i + 1];
    if (v === undefined) return "FIND_OPTION";
    if (t === "-type" && !["f", "d", "l"].includes(v)) return "FIND_OPTION";
    if ((t === "-maxdepth" || t === "-mindepth") && !isDigits(v)) return "FIND_OPTION";
    if (t === "-newer") {
      const code = readPathCode(v, ctx.dir, ctx.tmpRoots);
      if (code) return code;
    }
    i += 1;
  }
  return null;
}

// ---------- 8. 시험 실행 ----------
// 시험 파일이 추적되고, 내용이 HEAD와 같고, 작업 폴더가 깨끗하며, HEAD가 임시 폴더 밖 저장소의 origin 기준 브랜치의 조상일 때만 허용한다.
// PR HEAD 코드는 이 조건에서 빠진다. 판정 실패·예외는 거부다.
function testRunnable(target, relRe, ctx) {
  try {
    const abs = path.resolve(ctx.dir, target);
    const st = fs.lstatSync(abs);
    if (!st.isFile()) return false;
    const real = resolveExisting(abs);
    if (real === null) return false;
    const info = repoOf(path.dirname(real), ctx.tmpRoots);
    if (info.code) return false;
    const rel = path.relative(fs.realpathSync(info.repo.root), real).split(path.sep).join("/");
    if (!relRe.test(rel)) return false;
    guardGit(info.repo.root, ["ls-files", "--error-unmatch", "--", rel]);
    const blob = guardGit(info.repo.root, ["cat-file", "blob", `HEAD:${rel}`]);
    if (!blob.equals(fs.readFileSync(real))) return false;
    if (guardGit(info.repo.root, ["status", "--porcelain", "--untracked-files=all"]).length !== 0) return false;
    const head = guardGit(info.repo.root, ["rev-parse", "HEAD"]).toString("utf8").trim();
    const base = repoOf(ctx.hookCwd, ctx.tmpRoots);
    if (base.code) return false;
    for (const ref of ["origin/dev", "origin/master", "origin/main"]) {
      try {
        guardGit(base.repo.root, ["merge-base", "--is-ancestor", head, ref]);
        return true;
      } catch {
        // 이 ref에 조상이 아니거나 없다. 다음 ref를 본다.
      }
    }
    return false;
  } catch {
    return false;
  }
}

function judgeTestRun(name, args, ctx) {
  if (name === "node" && args.length === 1 && args[0] === "--version") return null;
  if (name === "node" && args[0] === "--check") {
    return args.length === 2 && !args[1].startsWith("-") && readPathCode(args[1], ctx.dir, ctx.tmpRoots) === null ? null : "NODE_CHECK";
  }
  if (name === "python3") {
    if (args[0] !== "-I" || args.length < 2) return "TEST_RUN";
    const [target, ...rest] = args.slice(1);
    if (target.startsWith("-") || rest.some(a => a.startsWith("-"))) return "TEST_RUN";
    return testRunnable(target, /^scripts\/(?:validate|test)-[A-Za-z0-9._-]+\.py$/, ctx) ? null : "TEST_RUN";
  }
  const relRe = name === "node" ? /^scripts\/test-[A-Za-z0-9._-]+\.mjs$/ : /^scripts\/test-[A-Za-z0-9._-]+\.sh$/;
  if (args.length < 1 || args[0].startsWith("-")) return "TEST_RUN";
  if (args.slice(1).some(a => a.startsWith("-"))) return "TEST_RUN";
  return testRunnable(args[0], relRe, ctx) ? null : "TEST_RUN";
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
  if (command.length > MAX_COMMAND_LENGTH) return { ok: false, name: "", code: "TOO_LONG" };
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
      let isDir = false;
      try { isDir = fs.statSync(target).isDirectory(); } catch { isDir = false; }
      if (!isDir || readPathCode(target, "/", tmpRoots) !== null) return { ok: false, name: label, code: "CD" };
      dir = target;
      continue;
    }
    const code = judgeCommand(name, words.slice(1), { dir, raw: seg.raw, tmpRoots, hookCwd: cwd });
    if (code !== null) return { ok: false, name: label, code };
  }
  return { ok: true, name: "", code: "ALLOW" };
}

const CODE_KO = Object.freeze({
  NO_COMMAND: "명령 문자열이 없습니다",
  TOO_LONG: "명령이 너무 깁니다(16KB 초과)",
  SYNTAX: "연결자·치환·리디렉션·백그라운드 등 해석할 수 없는 문법입니다",
  ASSIGNMENT: "변수 대입 접두어가 붙어 있습니다",
  UNLISTED: "허용 목록에 없는 명령입니다",
  CD: "cd는 && 또는 단독으로만 쓸 수 있고 허용된 실제 디렉터리여야 합니다",
  GIT_GLOBAL: "git 전역 옵션(-C, --no-pager 이외)은 허용되지 않습니다",
  GIT_SUB: "허용되지 않은 git 하위 명령입니다",
  GIT_OPTION: "허용 목록에 없는 git 옵션이거나 값이 잘못됐습니다",
  GIT_BRANCH_WRITE: "git branch는 목록 조회만 허용됩니다",
  GIT_REMOTE: "git 원격은 저장소 설정에 있는 이름만 허용됩니다(URL과 경로는 불가)",
  GIT_REFSPEC: "git 참조 이름은 단순 이름만 허용됩니다",
  CLONE_SOURCE: "git clone 원본은 임시 폴더 밖의 로컬 저장소 최상위 절대 경로만 허용됩니다",
  CLONE_OUTSIDE_TMP: "git clone 목적지는 임시 폴더 안이어야 합니다",
  CHECKOUT_OUTSIDE_TMP: "git checkout --detach는 임시 폴더 안의 clone(정상 .git 폴더)에서만 허용됩니다",
  NOT_REPO: "git 저장소가 아니거나 저장소를 확인할 수 없습니다",
  BARE_SHAPE: "저장소 안에 묻힌 bare 모양 폴더라 거부합니다",
  SYMLINK_GIT: ".git이 심볼릭 링크라 거부합니다",
  UNSAFE_CONFIG: "저장소 설정에 실행형 항목(fsmonitor·hook 경로·외부 diff·필터·alias·include 등)이 있어 거부합니다",
  GH_SUB: "허용되지 않은 gh 명령입니다(읽기 명령만 허용)",
  GH_OPTION: "허용 목록에 없는 gh 옵션이거나 값이 잘못됐습니다",
  GH_API: "gh api는 GET 조회만 허용됩니다",
  OPTION: "허용 목록에 없는 옵션이거나 인자 개수가 맞지 않습니다",
  FIND_OPTION: "find는 이름·형식 조회 옵션만 허용됩니다(실행·삭제·출력 파일 옵션 불가)",
  SED_OPTION: "sed는 -n과 주소+p 형태만 허용됩니다",
  SED_SCRIPT: "sed 스크립트는 주소와 p만 허용됩니다",
  JQ_FILTER: "jq 필터는 환경 변수 읽기(env·$)를 쓸 수 없습니다",
  FOLLOW: "심볼릭 링크를 따라가는 재귀 옵션(-R)은 허용되지 않습니다",
  NODE_CHECK: "node --check는 허용된 파일 한 개만 받습니다",
  TEST_RUN: "시험 실행은 추적되고 HEAD와 같으며 작업 폴더가 깨끗하고 origin 기준 브랜치 조상인 scripts/test-* 파일만 허용됩니다",
  PATH: "허용 범위(임시 폴더 또는 정상 저장소) 밖의 경로입니다",
  SECRET: "토큰·정책·환경 변수·.env·인증서 같은 비밀 후보 경로는 읽을 수 없습니다",
  TREE_LIMIT: "재귀 읽기 대상이 너무 커서 비밀 후보 검사를 끝낼 수 없습니다",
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
