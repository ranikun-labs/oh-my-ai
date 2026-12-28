// RPL-160: 조회(ops-runner)·검수(independent-reviewer) Agent의 Bash 호출을 승인된 조회 명령으로만 제한한다.
// Claude Code PreToolUse(Bash)에서만 쓰인다. 입력의 agent_type이 두 역할일 때만 판정하고, 나머지는 null(통과)이다.
//
// 원칙
// - 통과면 null, 거부면 deny 출력. "allow"는 내지 않는다(기존 권한 확인·다른 가드를 건너뛰지 않게).
// - 명령은 연결자(|, &&, ;)로 나눠 각 단순 명령을 목록과 비교한다. 해석할 수 없으면 거부한다.
// - 목록에는 상태를 바꾸는 명령과 코드를 실행하는 명령이 없다. 그래서 한 줄에 이어 쓴 명령도
//   판정 시점과 실행 시점의 상태가 같다.
// - 판정은 파일을 읽기만 한다. 저장소 코드·설정에 적힌 실행 항목은 실행하지 않는다.
// - 저장소는 대상 폴더에 .git이 직접 있는 폴더만 인정한다. 위로 올라가며 찾지 않는다.
//
// 한계는 docs/contracts/agent-manifest-guard.md의 "읽기 전용 Agent Bash 가드" 절에 적는다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentNameKey } from "./agent-model-guard.mjs";
import { decideGhApiRead } from "./gh-api-read-allow.mjs";

export const READONLY_AGENT_ROLES = Object.freeze({
  [agentNameKey("independent-reviewer")]: "independent-reviewer",
  [agentNameKey("ops-runner")]: "ops-runner",
});

const MAX_COMMAND_LENGTH = 16384;
const MAX_WALK_ENTRIES = 20000;
const MAX_CONFIG_BYTES = 262144;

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
      if (next !== "&") return null;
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
    if (ch === "~" && (buf === "" || buf.endsWith(" ") || buf.endsWith("\t"))) return null;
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
// 떨어진 값은 '-'로 시작하면 거부한다(옵션이 다음 옵션을 값으로 삼키는 것을 막는다).
// 짧은 옵션 묶음은 글자마다 값 없는 허용 옵션일 때만 받는다. 모르는 옵션은 null.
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
const jqOk = f => !(f.includes("$") || /\benv\b/.test(f)); // gojq의 env·$ENV 읽기 차단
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

// 파일 이름이 비밀 후보인지(.env*, 인증 파일, 키·인증서 파일).
export function secretName(name) {
  return name.startsWith(".env") || SECRET_NAMES.has(name) || /^id_/.test(name)
    || name.endsWith(".pem") || name.endsWith(".key") || name.endsWith(".p12");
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

// 읽기 대상이 속한 저장소를 위로 올라가며 찾는다(읽기 전용 판정). 심볼릭 .git이면 판정 불가(null).
// git 명령의 저장소 판정은 이 함수를 쓰지 않는다(repoAt만 쓴다).
function enclosingRepo(realDir) {
  let cur = realDir;
  for (;;) {
    let st = null;
    try { st = fs.lstatSync(path.join(cur, ".git")); } catch { st = null; }
    if (st) return st.isSymbolicLink() ? null : cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

// .git 아래에서 읽을 수 있는 것은 저장소의 HEAD 파일 하나뿐이다.
function isRepoHeadPath(parts) {
  const i = parts.indexOf(".git");
  return i === parts.length - 2 && parts[i + 1] === "HEAD";
}

// 여러 파일을 받는 읽기 명령은 일반 파일만 받는다(폴더·장치 불가). /dev/null과 없는 경로는 통과한다.
function regularFilesCode(tokens, dir) {
  for (const t of tokens) {
    const abs = path.resolve(dir, t);
    if (abs === "/dev/null") continue;
    let st = null;
    try { st = fs.statSync(abs); } catch { st = null; }
    if (st && !st.isFile()) return "NOT_REGULAR";
  }
  return null;
}

// 읽기 경로 판정. 허용 범위는 임시 폴더 안이거나, 정상 저장소 안(.git 구성 요소 제외, 홈 폴더 자체 저장소 제외)이다.
// 반환: null(허용) | "PATH"(범위 밖) | "SECRET"(비밀 후보).
export function readPathCode(token, dir, tmpRoots) {
  if (token === "-") return null;
  const abs = path.resolve(dir, token);
  if (abs === "/dev/null") return null;
  if (abs === "/dev" || abs.startsWith("/dev/") || abs === "/proc" || abs.startsWith("/proc/") || abs === "/sys" || abs.startsWith("/sys/")) return "PATH";
  const real = resolveExisting(abs);
  if (real === null) return "PATH";
  if (secretSegment(real) || secretSegment(abs)) return "SECRET";
  const realParts = real.split(path.sep);
  if (realParts.some(c => secretName(c)) || abs.split(path.sep).some(c => secretName(c))) return "SECRET";
  if (realParts.includes(".git") && !isRepoHeadPath(realParts)) return "PATH";
  if (tmpRoots.some(r => insideDir(real, r))) return null;
  let isDir = false;
  try { isDir = fs.statSync(real).isDirectory(); } catch { isDir = false; }
  const root = enclosingRepo(isDir ? real : path.dirname(real));
  if (!root || root === HOME_REAL) return "PATH";
  return null;
}

// 재귀 읽기 대상 폴더 안에 비밀 후보가 있는지 본다. 심볼릭 링크는 따라가지 않고, .git 폴더 안으로는 내려가지 않는다.
// 단, .git/config에 자격 증명이 든 원격 주소가 있으면 비밀로 본다.
export function treeCode(absDir, { allowGit = false } = {}) {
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
      if (e.name === ".git") {
        if (!allowGit) return "GIT_IN_TREE";
        if (e.isDirectory() && credentialInConfig(path.join(full, "config"))) return "SECRET";
        continue;
      }
      if (e.isDirectory()) queue.push(full);
    }
  }
  return null;
}

function credentialInConfig(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return false;
    return /:\/\/[^\s/@]+@/.test(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

// 여러 경로 중 첫 번째 거부 사유.
function readPathsCode(tokens, dir, tmpRoots) {
  for (const t of tokens) {
    const code = readPathCode(t, dir, tmpRoots);
    if (code) return code;
  }
  return null;
}

// ---------- 4. 저장소 판정 (git 명령용) ----------
// 대상 폴더(-C 또는 훅 입력 cwd)의 realpath에 .git이 직접 있어야 저장소다. 위로 올라가지 않는다.
// .git 심볼릭 링크, HEAD·config 심볼릭 링크, 임시 폴더 안 저장소, 실행형 설정, 해석 못 한 설정은 거부한다.
// 반환: { repo: { root, gitDir, commonDir, entries } } | { code }.
export function repoAt(dirAbs, tmpRoots) {
  let real;
  try { real = resolveExisting(dirAbs); } catch { return { code: "NOT_REPO" }; }
  if (real === null) return { code: "NOT_REPO" };
  if (tmpRoots.some(r => insideDir(real, r))) return { code: "TEMP_REPO" };
  const dotgit = path.join(real, ".git");
  let st;
  try { st = fs.lstatSync(dotgit); } catch { return { code: "NOT_REPO" }; }
  if (st.isSymbolicLink()) return { code: "SYMLINK_GIT" };
  let gitDir;
  let commonDir;
  if (st.isDirectory()) {
    gitDir = dotgit;
    commonDir = dotgit;
  } else if (st.isFile()) {
    if (st.size > 4096) return { code: "NOT_REPO" };
    const lines = fs.readFileSync(dotgit, "utf8").split("\n").filter(l => l.trim() !== "");
    if (lines.length !== 1 || !lines[0].startsWith("gitdir:")) return { code: "NOT_REPO" };
    gitDir = path.resolve(real, lines[0].slice("gitdir:".length).trim());
    const gst = safeLstat(gitDir);
    if (!gst || gst.isSymbolicLink() || !gst.isDirectory()) return { code: "NOT_REPO" };
    commonDir = gitDir;
    const cfile = path.join(gitDir, "commondir");
    const cst = safeLstat(cfile);
    if (cst) {
      if (cst.isSymbolicLink() || !cst.isFile() || cst.size > 4096) return { code: "NOT_REPO" };
      const text = fs.readFileSync(cfile, "utf8").trim();
      if (text === "" || text.includes("\n")) return { code: "NOT_REPO" };
      commonDir = path.resolve(gitDir, text);
      const kst = safeLstat(commonDir);
      if (!kst || kst.isSymbolicLink() || !kst.isDirectory()) return { code: "NOT_REPO" };
    }
  } else {
    return { code: "NOT_REPO" };
  }
  // 저장소 핵심 항목은 심볼릭 링크면 거부한다(git이 따라가는 위치를 바깥으로 돌릴 수 있다).
  // HEAD는 개별 폴더에, objects·refs는 공용 폴더에 있다(worktree는 git의 배치를 따른다).
  const layout = [[gitDir, "HEAD"], [commonDir, "objects"], [commonDir, "refs"]];
  for (const [base, name] of layout) {
    const s = safeLstat(path.join(base, name));
    if (!s) return { code: "NOT_REPO" };
    if (s.isSymbolicLink()) return { code: "SYMLINK_IN_GITDIR" };
  }
  const entries = [];
  for (const file of new Set([path.join(commonDir, "config"), path.join(gitDir, "config"), path.join(gitDir, "config.worktree")])) {
    const s = safeLstat(file);
    if (!s) continue;
    if (s.isSymbolicLink() || !s.isFile() || s.size > MAX_CONFIG_BYTES) return { code: "UNSAFE_CONFIG" };
    const parsed = parseConfigStrict(fs.readFileSync(file, "utf8"));
    if (parsed === null) return { code: "UNSAFE_CONFIG" };
    if (parsed.some(isExecutableEntry)) return { code: "UNSAFE_CONFIG" };
    entries.push(...parsed);
  }
  return { repo: { root: real, gitDir, commonDir, entries } };
}

function safeLstat(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

// 설정 파일을 텍스트로 읽는다. 해석하지 못하는 줄이 하나라도 있으면 null(거부)이다.
// 머리글과 같은 줄의 항목, 줄 이어 쓰기(\), 이름 없는 항목은 해석 불가로 본다.
function parseConfigStrict(text) {
  const out = [];
  let section = "";
  let sub = null;
  for (const raw of text.split("\n")) {
    const line = trimAscii(raw.replace(/\r$/, ""));
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.endsWith("\\")) return null;
    if (line.startsWith("[")) {
      const m = /^\[([A-Za-z][A-Za-z0-9.-]*)(?:[ \t]+"((?:[^"\\]|\\.)*)")?\][ \t]*(?:[#;].*)?$/.exec(line);
      if (!m) return null;
      section = m[1].toLowerCase();
      sub = m[2] ?? null;
      out.push({ section, sub, key: "", value: "" });
      continue;
    }
    if (section === "") return null;
    const m = /^([A-Za-z][A-Za-z0-9-]*)(?:[ \t]*=[ \t]*(.*))?$/.exec(line);
    if (!m) return null;
    out.push({ section, sub, key: m[1].toLowerCase(), value: m[2] ?? "" });
  }
  return out;
}

// 실행형 설정: 명령·프로그램·도우미·외부 도구·주소 바꿈·포함 파일·별칭 등. 하나라도 있으면 저장소를 거부한다.
const DANGEROUS_SECTIONS = new Set(["include", "includeif", "alias", "protocol", "url", "filter", "credential",
  "gpg", "sendemail", "difftool", "mergetool", "uploadpack", "receivepack"]);
const DANGEROUS_KEY = /(command|program|helper|driver|textconv|hook|pager|editor|askpass|process|clean|smudge|upload|receive|insteadof|fsmonitor|sshcommand|external|exec|proxy|worktree|gitdir|commondir|include|alias)/;
function isExecutableEntry(e) {
  if (DANGEROUS_SECTIONS.has(e.section) || e.section.startsWith("protocol.") || e.section.startsWith("url.")) return true;
  if (e.key !== "" && DANGEROUS_KEY.test(e.key)) return true;
  if (e.value.includes("ext::") || e.value.startsWith("!")) return true;
  return false;
}

function remoteNamesOf(entries) {
  const names = new Set();
  for (const e of entries) if (e.section === "remote" && e.sub !== null) names.add(e.sub);
  return names;
}

// git 위치 인자 검사. 명령마다 인자의 뜻이 달라서 모드별로 본다.
// rev: 앞부분은 리비전(범위 A..B, A...B 포함), 뒤의 `--` 다음은 경로.
// path: 모든 인자가 경로. tree: 첫 인자만 리비전, 나머지는 경로. grep은 첫 패턴을 빼고 rev 모드.
const REV_CHARS = /^[A-Za-z0-9._/@^{}*~-]+$/;

// `--`를 기준으로 옵션·앞 인자(pre)·뒤 인자(post, 경로)를 나눈다.
function parseGitArgs(list, spec) {
  const k = list.indexOf("--");
  const optPart = k === -1 ? list : list.slice(0, k);
  const post = k === -1 ? [] : list.slice(k + 1);
  const parsed = parseArgs(optPart, spec);
  if (!parsed) return null;
  return { opts: parsed.opts, pre: parsed.pos, post };
}

// 경로 인자. 상대 경로만 허용하고 `..`·`~`·`.`로 시작하는 것은 거부한다(절대 경로는 여기서 막는다).
// 정규화와 realpath가 저장소 안이어야 하고, 비밀 이름 구간이나 .git 구간이면 거부한다.
function repoPathCode(t, root) {
  if (t === "") return null;
  if (path.isAbsolute(t) || /^[~.]/.test(t) || t.split("/").includes("..")) return "GIT_PATH";
  const abs = path.resolve(root, t);
  if (!insideDir(abs, root)) return "GIT_PATH";
  const real = resolveExisting(abs);
  if (real === null || !insideDir(real, root)) return "GIT_PATH";
  const parts = path.relative(root, real).split(path.sep);
  if (parts.some(c => c === ".git" || secretName(c))) return "SECRET";
  if (secretSegment(real)) return "SECRET";
  return null;
}

// 리비전 인자. 절대 경로·`~`·`.` 시작과 `..` 경로 구간은 거부한다. rev:path는 path 쪽을 경로 규칙으로 본다.
// 범위 A..B, A...B는 양쪽을 각각 리비전으로 본다. 그 밖의 인자는 저장소 안에 같은 이름이 있으면 경로로도 풀릴 수 있어 거부한다.
function revTokenCode(t, root) {
  if (/^[/~.]/.test(t)) return "GIT_PATH";
  if (t.includes(":")) {
    const colon = t.indexOf(":");
    const rev = t.slice(0, colon);
    const p = t.slice(colon + 1);
    if (rev !== "" && !REV_CHARS.test(rev)) return "GIT_REV";
    return repoPathCode(p, root);
  }
  if (t.includes("..")) {
    const parts = t.split(/\.\.\.?/);
    if (parts.length > 2) return "GIT_REV";
    for (const part of parts) {
      if (part !== "" && (/^[/~.]/.test(part) || !REV_CHARS.test(part))) return "GIT_REV";
    }
    return null;
  }
  if (!REV_CHARS.test(t)) return "GIT_REV";
  if (fs.existsSync(path.join(root, t))) return "GIT_PATH";
  return null;
}

function gitPositionalCode(mode, pre, post, root) {
  for (let idx = 0; idx < pre.length; idx += 1) {
    const t = pre[idx];
    const code = mode === "path" || (mode === "tree" && idx > 0) ? repoPathCode(t, root) : revTokenCode(t, root);
    if (code) return code;
  }
  for (const t of post) {
    const code = repoPathCode(t, root);
    if (code) return code;
  }
  return null;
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
  grep: { bool: ["-n", "-i", "-I", "-w", "-E", "-F", "-G", "-P", "-l", "-L", "-c", "-h", "-H", "-o", "-q", "-v", "-x", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp", "--count", "--files-with-matches", "--files-without-match", "--no-color", "--cached", "--heading", "--break", "--full-name"],
    val: { "-e": null, "-A": isDigits, "-B": isDigits, "-C": isDigits }, attached: [/^-[ABC]\d+$/] },
  "merge-base": { bool: ["--is-ancestor", "--all", "--fork-point", "--octopus", "--independent"], val: {} },
  "cat-file": { bool: ["-t", "-s", "-p", "-e"], val: {}, maxPos: 1, minPos: 1 },
  blame: { bool: ["-w", "-s", "-e", "--porcelain", "--line-porcelain", "--show-email", "-f", "--root"], val: { "-L": null, "--date": null } },
  "rev-list": { bool: ["--count", "--all", "--first-parent", "--no-merges", "--merges", "--reverse", "--oneline", "--left-right", "--ancestry-path", "--branches", "--tags", "--remotes", "--topo-order", "--date-order"],
    val: { "-n": isDigits, "--max-count": isDigits, "--since": null, "--until": null, "--author": null, "--grep": null }, attached: [/^-\d+$/] },
};

// git 위치 인자 모드(명령별). 자세한 규칙은 gitPositionalCode 주석.
const GIT_POS_MODE = {
  show: "rev", diff: "rev", log: "rev", "rev-list": "rev", "merge-base": "rev", "cat-file": "rev",
  "range-diff": "rev", "rev-parse": "rev", branch: "rev", tag: "rev", grep: "rev",
  "ls-tree": "tree", "ls-files": "path", status: "path", "check-ignore": "path", blame: "path",
};

function judgeGit(args, ctx) {
  let dir = ctx.dir;
  let cCount = 0;
  let i = 0;
  // 전역 옵션: -C는 한 번만, 절대 경로만. 붙임 형태(-C/x)와 두 번째 -C는 거부한다.
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C") {
      cCount += 1;
      const v = args[i + 1];
      if (cCount > 1 || v === undefined || !path.isAbsolute(v)) return "GIT_OPTION";
      dir = v;
      i += 2;
    } else if (a.startsWith("-C")) {
      return "GIT_OPTION";
    } else if (a === "--no-pager") {
      i += 1;
    } else {
      return "GIT_GLOBAL";
    }
  }
  const sub = args[i];
  if (sub === undefined) return "GIT_SUB";
  const rest = args.slice(i + 1);
  if (rest.some(a => a === "-C" || a.startsWith("-C"))) return "GIT_OPTION";
  const info = repoAt(dir, ctx.tmpRoots);
  if (info.code) return info.code;
  const { repo } = info;

  if (Object.hasOwn(GIT_READ, sub)) {
    const p = parseGitArgs(rest, GIT_READ[sub]);
    if (!p) return "GIT_OPTION";
    let pre = p.pre;
    // git grep은 -e가 없으면 첫 인자가 패턴이다. 패턴은 경로 규칙에서 뺀다.
    if (sub === "grep" && !p.opts.includes("-e") && pre.length > 0) pre = pre.slice(1);
    return gitPositionalCode(GIT_POS_MODE[sub], pre, p.post, repo.root);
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
      const p = parseGitArgs(rest, { bool: ["--list", "-l"], val: {} });
      if (!p) return "GIT_OPTION";
      if (p.pre.length + p.post.length > 0 && !p.opts.some(o => o === "--list" || o === "-l")) return "GIT_SUB";
      return gitPositionalCode("rev", p.pre, p.post, repo.root);
    }
    case "check-ignore": {
      const p = parseGitArgs(rest, { bool: ["-q", "--quiet", "-v", "--verbose", "-n", "--non-matching"], val: {} });
      if (!p || p.pre.length + p.post.length === 0) return "GIT_OPTION";
      return gitPositionalCode("path", p.pre, p.post, repo.root);
    }
    case "range-diff": {
      const p = parseGitArgs(rest, { bool: ["--no-color"], val: {} });
      if (!p || p.pre.length + p.post.length < 1 || p.pre.length + p.post.length > 3) return "GIT_OPTION";
      return gitPositionalCode("rev", p.pre, p.post, repo.root);
    }
    case "branch": {
      const p = parseGitArgs(rest, {
        bool: ["-a", "--all", "-r", "--remotes", "-v", "-vv", "--list", "-l", "--show-current", "--no-color"],
        val: { "--contains": null, "--merged": null, "--no-merged": null, "--points-at": null, "--sort": null, "--format": null },
      });
      if (!p) return "GIT_OPTION";
      if (p.pre.length + p.post.length > 0 && !p.opts.some(o => o === "--list" || o === "-l")) return "GIT_BRANCH_WRITE";
      return gitPositionalCode("rev", p.pre, p.post, repo.root);
    }
    case "ls-remote": {
      const parsed = parseArgs(rest, { bool: ["--heads", "--tags", "--refs"], val: {}, maxPos: 2 });
      if (!parsed) return "GIT_OPTION";
      if (parsed.pos.length >= 1 && !remoteNamesOf(repo.entries).has(parsed.pos[0])) return "GIT_REMOTE";
      if (parsed.pos.slice(1).some(r => !isGitRef(r))) return "GIT_REFSPEC";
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
  tr: { spec: { bool: ["-d", "-s", "-c"], val: {}, maxPos: 2 }, files: false },
  cmp: { spec: { bool: ["-s", "-l", "-b"], val: {}, minPos: 2, maxPos: 2 }, files: true },
  basename: { spec: { bool: ["-a"], val: { "-s": null } }, files: false },
  dirname: { spec: { bool: [], val: {} }, files: false },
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
  const recursive = parsed.opts.some(o => o === "-r" || o === "--recursive") || name === "rg";
  if (entry.files) {
    const bad = readPathsCode(files, ctx.dir, ctx.tmpRoots);
    if (bad) return bad;
    if (!recursive && name !== "ls") {
      const notRegular = regularFilesCode(files, ctx.dir);
      if (notRegular) return notRegular;
    }
  }
  if (recursive && (name === "grep" || name === "rg")) {
    const targets = files.length > 0 ? files : ["."];
    if (files.length === 0) {
      const code = readPathCode(".", ctx.dir, ctx.tmpRoots);
      if (code) return code;
    }
    for (const t of targets) {
      const code = treeCode(path.resolve(ctx.dir, t), { allowGit: name === "rg" });
      if (code) return code;
    }
  }
  return null;
}

function judgeFind(args, ctx) {
  let i = 0;
  const paths = [];
  while (i < args.length && !args[i].startsWith("-")) { paths.push(args[i]); i += 1; }
  if (paths.length === 0) paths.push(".");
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

// ---------- 8. node: 버전과 문법 검사만 ----------
// node --check는 파일을 구문 분석만 하고 실행하지 않는다. 시험 파일 실행은 이 역할 목록에 없다.
function judgeNode(args, ctx) {
  if (args.length === 1 && args[0] === "--version") return null;
  if (args.length === 2 && args[0] === "--check" && !args[1].startsWith("-")) {
    return readPathCode(args[1], ctx.dir, ctx.tmpRoots) === null ? null : "NODE_CHECK";
  }
  return "NODE_RUN";
}

// ---------- 9. 명령 한 개 판정 ----------
function judgeCommand(name, args, ctx) {
  if (name === "git") return judgeGit(args, ctx);
  if (name === "gh") return judgeGh(args, ctx);
  if (name === "node") return judgeNode(args, ctx);
  if (Object.hasOwn(FILE_READ, name)) return judgeFileRead(name, args, ctx);
  return "UNLISTED";
}

const SAFE_NAME = /^[A-Za-z0-9._/-]{1,40}$/;

// 전체 명령 판정. ok면 통과, 아니면 막힌 명령 이름(안전한 형태만)과 사유 코드.
// 명령 안에서 디렉터리를 바꾸지 않는다. 모든 명령은 훅 입력 cwd 기준이다.
export function judgeReadonlyCommand(command, { cwd = process.cwd(), tmpRoots = defaultTmpRoots() } = {}) {
  if (typeof command !== "string") return { ok: false, name: "", code: "NO_COMMAND" };
  if (command.length > MAX_COMMAND_LENGTH) return { ok: false, name: "", code: "TOO_LONG" };
  const segs = splitReadonlyCommand(command);
  if (!segs) return { ok: false, name: "", code: "SYNTAX" };
  for (const seg of segs) {
    const words = splitWords(seg.raw);
    if (!words || words.length === 0) return { ok: false, name: "", code: "SYNTAX" };
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return { ok: false, name: "", code: "ASSIGNMENT" };
    const name = words[0];
    const label = SAFE_NAME.test(name) ? name : "(이름 확인 불가)";
    const code = judgeCommand(name, words.slice(1), { dir: cwd, raw: seg.raw, tmpRoots });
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
  GIT_GLOBAL: "git 전역 옵션(-C, --no-pager 이외)은 허용되지 않습니다",
  GIT_SUB: "허용되지 않은 git 하위 명령입니다(조회 명령만 허용)",
  GIT_OPTION: "허용 목록에 없는 git 옵션이거나 값이 잘못됐습니다",
  GIT_BRANCH_WRITE: "git branch는 목록 조회만 허용됩니다",
  GIT_REMOTE: "git 원격은 저장소 설정에 있는 이름만 허용됩니다(URL과 경로는 불가)",
  GIT_REFSPEC: "git 참조 이름은 단순 이름만 허용됩니다",
  GIT_PATH: "git 인자의 경로가 저장소 밖을 가리킵니다",
  GIT_IN_TREE: "재귀 읽기 대상 안에 .git이 있어 거부합니다(grep·find는 .git을 읽지 않는다)",
  GIT_REV: "git 리비전 인자가 허용 문법(이름, 범위 A..B, rev:상대경로)이 아닙니다",
  NOT_REGULAR: "여러 파일을 받는 읽기 명령은 일반 파일만 받습니다(폴더·장치 불가)",
  NOT_REPO: "대상 폴더에 .git이 직접 있는 저장소가 아니므로 git 조회를 거부합니다(위로 올라가며 찾지 않습니다)",
  TEMP_REPO: "임시 폴더 안의 저장소는 git 조회를 거부합니다",
  SYMLINK_GIT: ".git이 심볼릭 링크라 거부합니다",
  SYMLINK_IN_GITDIR: "저장소의 HEAD·objects·refs 중 심볼릭 링크가 있어 거부합니다",
  UNSAFE_CONFIG: "저장소 설정에 실행형 항목이 있거나 해석할 수 없어 거부합니다",
  GH_SUB: "허용되지 않은 gh 명령입니다(읽기 명령만 허용)",
  GH_OPTION: "허용 목록에 없는 gh 옵션이거나 값이 잘못됐습니다",
  GH_API: "gh api는 GET 조회만 허용됩니다",
  OPTION: "허용 목록에 없는 옵션이거나 인자 개수가 맞지 않습니다",
  FIND_OPTION: "find는 이름·형식 조회 옵션만 허용됩니다(실행·삭제·출력 파일 옵션 불가)",
  SED_OPTION: "sed는 -n과 주소+p 형태만 허용됩니다",
  SED_SCRIPT: "sed 스크립트는 주소와 p만 허용됩니다",
  JQ_FILTER: "jq 필터는 환경 변수 읽기(env·$)를 쓸 수 없습니다",
  FOLLOW: "심볼릭 링크를 따라가는 재귀 옵션(-R)은 허용되지 않습니다",
  NODE_CHECK: "node --check는 허용 범위 안의 파일 한 개만 받습니다",
  NODE_RUN: "node는 --version과 --check만 허용됩니다(스크립트 실행 불가)",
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
