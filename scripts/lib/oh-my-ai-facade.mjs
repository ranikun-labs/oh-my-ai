// 사용자용 명령 파사드 (ohmyai / oh-my-ai 공용). 새 설치 엔진을 만들지 않는다.
//  - version / status / skills: 읽기 전용 조회 (skill-discovery, merge-runtime-hooks 재사용)
//  - doctor / install: setup.sh 위임 (install 기본은 --dry-run)
//  - update: git fetch + 기준 ref 비교, --apply는 clean fast-forward 뒤 render + shared(훅 포함) + Core 링크 + doctor
//  - config: ${XDG_CONFIG_HOME:-~/.config}/oh-my-ai/config.json 검증/저장
// 안전 경계: 이 파사드는 Hook/guard/권한 파일을 직접 쓰지 않는다. 쓰기는 setup.sh 또는 config.json 뿐이다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { coreIdsOf, discoverSkills } from "./skill-discovery.mjs";
import {
  CONFIG_KEYS,
  ConfigError,
  configFilePath,
  effectiveConfig,
  parseInput,
  readConfigFile,
  writeConfigFile,
} from "./oh-my-ai-config.mjs";
import { runKnowledge } from "./knowledge.mjs";
import { resolveUpdateChannel, updateChannelLines } from "./update-channel.mjs";
import { redactGitError } from "./remote-redaction.mjs";
import { autoUpdateModeText, autoUpdateResultLine, autoUpdateStatus, autoUpdateStatusLines, moveTo } from "./session-start-auto-update.mjs";
import { docsRootReport, git as docsGit, loadRepoConfig, normalizeRemote, redactText, sanitizeUrl } from "./knowledge-resolve.mjs";
import { nativeGuardState } from "../git-identity-guard.mjs";
import { loadEffectiveMapping, resolveRule } from "./git-identity-policy.mjs";
import { DEFAULT_POLICY_PATH, loadActiveBranchPolicy } from "./merge-boundary.mjs";

export const FACADE_COMMANDS = Object.freeze([
  "version", "--version", "status", "doctor", "install", "update", "config", "skills", "models", "knowledge", "help", "--help", "-h",
]);

// model policy 는 scripts/model-policy.mjs (PR #227) 에 있다. 이 파사드는 정책 로직을 갖지 않고 그대로 넘긴다.
const MODEL_POLICY_SCRIPT = "model-policy.mjs";
const MODEL_POLICY_ABSENT = "model policy: not available in this source (requires #227)";
// mutating: true 는 --apply 가 있어야 스크립트를 호출한다. needsFile: 첫 위치 인자가 파일 경로여야 한다.
const MODEL_SUBCOMMANDS = Object.freeze({
  status: { mutating: false, needsFile: false },
  validate: { mutating: false, needsFile: false },
  diff: { mutating: false, needsFile: true },
  check: { mutating: false, needsFile: false },
  default: { mutating: false, needsFile: false },
  apply: { mutating: true, needsFile: true },
  rollback: { mutating: true, needsFile: false },
});

const BIN = "ohmyai";
const ALIAS = "oh-my-ai";
const EXECUTION_MODES = ["suggest-only", "patch-with-approval", "auto-apply"];
// RPL-317: 승인 레벨은 실행 모드와 별개 축이다. 정의는 instructions/execution-policy.md.
export const APPROVAL_LEVELS = ["careful", "report", "delegate"];
const DEFAULT_APPROVAL_LEVEL = "report";
export const RUN_MODES = ["step", "goal"];
const DEFAULT_RUN_MODE = "goal";
// RPL-350: 기본값 묶음(preset). 문서(instructions/execution-policy.md "기본값 묶음")의 표와 같은 값이어야 한다(테스트가 대조).
// 고정 Owner 확인 목록·보호 파일 규칙은 어떤 preset으로도 바뀌지 않는다. preset은 아래 3개 키의 기본값만 정한다.
export const PRESET_NAMES = ["careful", "standard", "delegate"];
const DEFAULT_PRESET = "standard";
export const PRESETS = {
  careful: { HARNESS_EXECUTION_MODE: "patch-with-approval", HARNESS_APPROVAL_LEVEL: "careful", HARNESS_RUN_MODE: "step" },
  standard: { HARNESS_EXECUTION_MODE: "patch-with-approval", HARNESS_APPROVAL_LEVEL: "report", HARNESS_RUN_MODE: "goal" },
  delegate: { HARNESS_EXECUTION_MODE: "auto-apply", HARNESS_APPROVAL_LEVEL: "delegate", HARNESS_RUN_MODE: "goal" },
};
const GENERATED_FILES = ["CLAUDE.md", "claude/CLAUDE.md", "AGENTS.md", "MINE.md", "skills/skill-index.json"];

// ---------- entry ----------

// 반환: 종료 코드. ctx = { repoRoot, env, stdout(str), stderr(str) }
export function runFacade(command, args, ctx) {
  const out = line => process.stdout.write(`${line}\n`);
  const err = line => process.stderr.write(`${line}\n`);
  const io = { out, err };
  const { repoRoot, env = process.env } = ctx;
  switch (command) {
    case "version":
    case "--version":
      return cmdVersion(repoRoot, args, io);
    case "status":
      return cmdStatus(repoRoot, env, args, io);
    case "doctor":
      return cmdDoctor(repoRoot, env, args, io);
    case "install":
      return cmdInstall(repoRoot, env, args, io);
    case "update":
      return cmdUpdate(repoRoot, env, args, io);
    case "config":
      return cmdConfig(env, args, io);
    case "skills":
      return cmdSkills(repoRoot, env, args, io);
    case "models":
      return cmdModels(repoRoot, env, args, io);
    case "knowledge":
      // RPL-295: 대상은 oh-my-ai 가 아니라 인자로 받은 docs 레포다. 로직은 knowledge.mjs 에 있다.
      return runKnowledge(args, { ...io, env, repoRoot });
    case "help":
    case "--help":
    case "-h":
      return cmdHelp(io);
    default:
      err(`unknown command: ${command}`);
      return 2;
  }
}

// ---------- helpers ----------

function git(repoRoot, args) {
  const r = spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" });
  return { ok: r.status === 0, status: r.status, out: (r.stdout || "").trim(), err: (r.stderr || r.error?.message || "").trim() };
}

function readVersion(repoRoot) {
  try {
    return fs.readFileSync(path.join(repoRoot, "VERSION"), "utf8").trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function gitState(repoRoot) {
  const inside = git(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok) return { isRepo: false };
  const head = git(repoRoot, ["rev-parse", "--short", "HEAD"]);
  const branch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = git(repoRoot, ["status", "--porcelain"]);
  const dirtyFiles = status.out ? status.out.split("\n").length : 0;
  return {
    isRepo: true,
    head: head.ok ? head.out : "unknown",
    branch: branch.ok ? branch.out : "unknown",
    dirtyFiles,
    dirty: dirtyFiles > 0,
  };
}

function dirsFor(env) {
  const home = os.homedir();
  return {
    claude: env.CLAUDE_DIR || path.join(home, ".claude"),
    codex: env.CODEX_DIR || path.join(home, ".codex"),
    agentSkills: env.AGENT_DIR || path.join(home, ".agents"),
    localBin: env.LOCAL_BIN || path.join(home, ".local", "bin"),
  };
}

function setupEnv(env) {
  return { ...env };
}

function runSetup(repoRoot, env, args, { inherit = false } = {}) {
  return spawnSync("bash", [path.join(repoRoot, "setup.sh"), ...args], {
    cwd: repoRoot,
    env: setupEnv(env),
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
  });
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// setup.sh skill_link_state 와 같은 분류 (읽기 전용 미러).
// 출력: ready | absent | stale-source | dangling | conflict | legacy-dir-link
export function linkState(dest, skillId, source, repoRoot) {
  let st;
  try {
    st = fs.lstatSync(dest);
  } catch {
    return "absent";
  }
  if (!st.isSymbolicLink()) return "conflict";
  const target = fs.readlinkSync(dest);
  if (source && target === source) return "ready";
  const old = path.join(repoRoot, "skills", skillId);
  if (source && target === old && source !== old) return "stale-source";
  if (!fs.existsSync(dest)) return "dangling";
  return "conflict";
}

function skillRootState(root, repoRoot) {
  try {
    if (fs.lstatSync(root).isSymbolicLink()) return "legacy-dir-link";
  } catch {
    // 없으면 아래에서 absent로 처리
  }
  return null;
}

// skill-discovery 결과를 이름별로 묶는다. 이름이 정확히 하나일 때만 source 디렉터리를 준다.
function discoveryIndex(repoRoot) {
  const discovery = discoverSkills(repoRoot);
  const byName = new Map();
  for (const skill of discovery.skills) {
    const list = byName.get(skill.name) || [];
    list.push(skill);
    byName.set(skill.name, list);
  }
  const sourceOf = id => {
    const list = byName.get(id) || [];
    return list.length === 1 ? list[0].dir : null;
  };
  return { discovery, byName, sourceOf };
}

function readSkillMeta(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { source: "unknown", explicitOnly: false };
  }
  const lines = text.split("\n");
  if (lines[0] !== "---") return { source: "unknown", explicitOnly: false };
  const end = lines.indexOf("---", 1);
  const fm = lines.slice(1, end === -1 ? lines.length : end);
  const explicitOnly = fm.some(l => /^disable-model-invocation:\s*true\s*$/.test(l));
  let source = "unknown";
  let inMeta = false;
  for (const line of fm) {
    if (/^metadata:\s*$/.test(line)) {
      inMeta = true;
      continue;
    }
    if (/^\S/.test(line)) inMeta = false;
    if (inMeta) {
      const m = line.match(/^\s+source:\s*(.+?)\s*$/);
      if (m) source = m[1].replace(/^["']|["']$/g, "");
    }
  }
  return { source, explicitOnly };
}

// setup.sh codex_policy_gap 과 같은 규칙. 명시 전용 Skill(disable-model-invocation: true)인데
// agents/openai.yaml 에 allow_implicit_invocation: false 가 없으면 Codex 루트에 링크하지 않는다 (암묵 호출 방지).
export function codexPolicyGap(skillDir) {
  if (!readSkillMeta(path.join(skillDir, "SKILL.md")).explicitOnly) return false;
  let yaml = "";
  try {
    yaml = fs.readFileSync(path.join(skillDir, "agents", "openai.yaml"), "utf8");
  } catch {
    // 정책 파일 없음 → 공백
  }
  return !/^[ \t]+allow_implicit_invocation:[ \t]*false[ \t]*(#.*)?$/m.test(yaml);
}

// ---------- version ----------

function cmdVersion(repoRoot, args, { out }) {
  if (args.length > 0) {
    out(`usage: ${BIN} version`);
    return 2;
  }
  const g = gitState(repoRoot);
  const sha = g.isRepo ? g.head : "no-git";
  const dirty = g.isRepo && g.dirty ? ", dirty" : "";
  out(`${BIN} ${readVersion(repoRoot)} (git ${sha}${dirty})`);
  return 0;
}

// ---------- status ----------

function hookMode(repoRoot, env, runtime, target, mode) {
  const dirs = dirsFor(env);
  const source = runtime === "claude"
    ? path.join(repoRoot, "claude", "settings.json")
    : path.join(repoRoot, "codex", "hooks.json");
  const args = [path.join(repoRoot, "scripts", "merge-runtime-hooks.mjs"), "--mode", mode, "--runtime", runtime, "--target", target];
  if (mode === "check") args.push("--source", source);
  if (mode === "enabled" && runtime === "codex") args.push("--config", path.join(dirs.codex, "config.toml"));
  const r = spawnSync(process.execPath, args, { encoding: "utf8" });
  if (r.status !== 0) return "unknown";
  const value = (r.stdout || "").trim();
  return value || "unknown";
}

function hookReport(repoRoot, env) {
  const dirs = dirsFor(env);
  return {
    claude: {
      configured: hookMode(repoRoot, env, "claude", path.join(dirs.claude, "settings.json"), "check"),
      enabled: hookMode(repoRoot, env, "claude", path.join(dirs.claude, "settings.json"), "enabled"),
    },
    codex: {
      configured: hookMode(repoRoot, env, "codex", path.join(dirs.codex, "hooks.json"), "check"),
      enabled: hookMode(repoRoot, env, "codex", path.join(dirs.codex, "hooks.json"), "enabled"),
    },
  };
}

function entrypointState(repoRoot, linkPath) {
  const entry = path.join(repoRoot, "scripts", "oh-my-ai.mjs");
  try {
    const st = fs.lstatSync(linkPath);
    if (!st.isSymbolicLink()) return "conflict";
    if (!fs.existsSync(linkPath)) return "dangling";
    return fs.realpathSync(linkPath) === fs.realpathSync(entry) ? "ready" : "conflict";
  } catch {
    return "absent";
  }
}

// 생성물 drift: 임시 복사본에서 render-instructions.sh 를 돌리고 결과를 현재 파일과 비교한다. 원본은 쓰지 않는다.
function instructionDrift(repoRoot) {
  if (process.platform === "win32") return { state: "unsupported", files: [] };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ohmyai-drift-"));
  try {
    const copy = path.join(tmp, "repo");
    fs.cpSync(repoRoot, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: src => !/(^|[\\/])(\.git|node_modules|profiles[\\/]local)([\\/]|$)/.test(path.relative(repoRoot, src) ? path.relative(repoRoot, src) : ""),
    });
    const r = spawnSync("sh", [path.join(copy, "scripts", "render-instructions.sh")], { cwd: copy, encoding: "utf8" });
    if (r.status !== 0) return { state: "error", files: [], detail: (r.stderr || "").split("\n")[0] };
    const files = [];
    for (const rel of GENERATED_FILES) {
      const current = path.join(repoRoot, rel);
      const rendered = path.join(copy, rel);
      const a = fs.existsSync(current) ? fs.readFileSync(current) : null;
      const b = fs.existsSync(rendered) ? fs.readFileSync(rendered) : null;
      if (!a || !b || !a.equals(b)) files.push(rel);
    }
    return { state: files.length ? "drift" : "clean", files };
  } catch (error) {
    return { state: "error", files: [], detail: error.message };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 결정 순서: 환경 변수 > 프로필 줄 > 기본값. 알 수 없는 값은 standard 로 두고 invalid 로 표시한다.
export function harnessPreset(repoRoot, env) {
  let raw = null;
  let source = "default";
  if (env.HARNESS_PRESET) {
    raw = env.HARNESS_PRESET;
    source = "env";
  } else if (env.HARNESS_PROFILE) {
    const file = path.join(repoRoot, "profiles", "local", env.HARNESS_PROFILE, "PROFILE.md");
    try {
      const m = fs.readFileSync(file, "utf8").match(/^[ \t]*HARNESS_PRESET=([\w-]+)/m);
      if (m) {
        raw = m[1];
        source = "profile";
      }
    } catch {
      // 프로필 파일이 없으면 기본값
    }
  }
  if (raw === null) return { value: DEFAULT_PRESET, source };
  if (PRESET_NAMES.includes(raw)) return { value: raw, source };
  return { value: DEFAULT_PRESET, source: "default", invalid: raw };
}

// 개별 키가 없을 때의 값: 유효한 preset 이 명시돼 있으면 그 값(source=preset), 아니면 기본값.
function presetFallback(repoRoot, env, key, dflt) {
  const preset = harnessPreset(repoRoot, env);
  if (preset.source === "default") return { value: dflt, source: "default" };
  return { value: PRESETS[preset.value][key], source: "preset" };
}

function executionMode(repoRoot, env) {
  if (env.HARNESS_EXECUTION_MODE) return { value: env.HARNESS_EXECUTION_MODE, source: "env" };
  if (env.HARNESS_PROFILE) {
    const file = path.join(repoRoot, "profiles", "local", env.HARNESS_PROFILE, "PROFILE.md");
    try {
      const m = fs.readFileSync(file, "utf8").match(/HARNESS_EXECUTION_MODE=([\w-]+)/);
      if (m) return { value: m[1], source: "profile" };
    } catch {
      // 프로필 파일이 없으면 기본값
    }
  }
  return presetFallback(repoRoot, env, "HARNESS_EXECUTION_MODE", "patch-with-approval");
}

// 알 수 없는 값은 report 로 취급하고 invalid 로 표시한다. delegate 로 올리지 않는다.
export function approvalLevel(repoRoot, env) {
  let raw = null;
  let source = "default";
  if (env.HARNESS_APPROVAL_LEVEL) {
    raw = env.HARNESS_APPROVAL_LEVEL;
    source = "env";
  } else if (env.HARNESS_PROFILE) {
    const file = path.join(repoRoot, "profiles", "local", env.HARNESS_PROFILE, "PROFILE.md");
    try {
      const m = fs.readFileSync(file, "utf8").match(/^[ \t]*HARNESS_APPROVAL_LEVEL=([\w-]+)/m);
      if (m) {
        raw = m[1];
        source = "profile";
      }
    } catch {
      // 프로필 파일이 없으면 기본값
    }
  }
  if (raw === null) return presetFallback(repoRoot, env, "HARNESS_APPROVAL_LEVEL", DEFAULT_APPROVAL_LEVEL);
  if (APPROVAL_LEVELS.includes(raw)) return { value: raw, source };
  return { value: DEFAULT_APPROVAL_LEVEL, source, invalid: raw };
}

// RPL-349: 진행 방식. 기본 goal. 알 수 없는 값은 더 조심하는 step 으로 취급하고 invalid 로 표시한다.
export function runMode(repoRoot, env) {
  let raw = null;
  let source = "default";
  if (env.HARNESS_RUN_MODE) {
    raw = env.HARNESS_RUN_MODE;
    source = "env";
  } else if (env.HARNESS_PROFILE) {
    const file = path.join(repoRoot, "profiles", "local", env.HARNESS_PROFILE, "PROFILE.md");
    try {
      const m = fs.readFileSync(file, "utf8").match(/^[ \t]*HARNESS_RUN_MODE=([\w-]+)/m);
      if (m) {
        raw = m[1];
        source = "profile";
      }
    } catch {
      // 프로필 파일이 없으면 기본값
    }
  }
  if (raw === null) return presetFallback(repoRoot, env, "HARNESS_RUN_MODE", DEFAULT_RUN_MODE);
  if (RUN_MODES.includes(raw)) return { value: raw, source };
  return { value: "step", source, invalid: raw };
}

const DEFAULT_BRANCH = "master";

function realpathOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// 링크/경로가 가리키는 oh-my-ai 소스 루트(scripts/oh-my-ai.mjs 를 가진 조상)를 찾는다.
function rootOfTarget(file) {
  let dir = path.dirname(file);
  for (let i = 0; i < 8; i += 1) {
    if (fs.existsSync(path.join(dir, "scripts", "oh-my-ai.mjs"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function headOf(root) {
  if (!root) return "unknown";
  const r = spawnSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "no-git";
}

// 설치된 링크의 관계: this(이 소스) | other(다른 소스) | absent | dangling | conflict(사용자 파일)
function linkRelation(linkPath, repoRoot) {
  let st;
  try {
    st = fs.lstatSync(linkPath);
  } catch {
    return { relation: "absent", root: null };
  }
  if (!st.isSymbolicLink()) return { relation: "conflict", root: null };
  if (!fs.existsSync(linkPath)) return { relation: "dangling", root: null };
  const target = realpathOr(linkPath);
  const root = rootOfTarget(target);
  if (root && realpathOr(root) === realpathOr(repoRoot)) return { relation: "this", root };
  return { relation: "other", root };
}

function sourceLabel(info, repoRoot, repoHead) {
  if (info.relation === "this") return `this source @ ${repoHead}`;
  if (info.relation === "other") return `other source ${info.root ?? "unknown"} @ ${headOf(info.root)}`;
  return info.relation;
}

// 정책별 실제 동작을 정직하게 적는다. 저장된 값이 곧 실행된 값이 아니다.
function settingsHonesty(config, hooks, entrypoints, repoHead, repoRoot, version, localBin) {
  const policy = config["update.policy"];
  const inject = config["context.inject"];
  const preload = config["context.preload"] ?? [];
  const hookWired = ["claude", "codex"].some(r => hooks[r].configured === "ready" && hooks[r].enabled === "enabled");
  const entryInfo = linkRelation(path.join(localBin, ALIAS), repoRoot);
  const entryThisSource = entrypoints[ALIAS] === "ready" && entryInfo.relation === "this";

  let injectEffective;
  if (hookWired && entryThisSource) {
    injectEffective = `effective: hook reads config (v${version} @ ${repoHead})`;
  } else if (hookWired && entryInfo.relation === "other") {
    injectEffective = `not effective: hooks point to other source (${entryInfo.root ?? "unknown"})`;
  } else {
    injectEffective = "not effective: hooks not installed/other source";
  }

  let policyEffective;
  if (policy === "AUTO") policyEffective = "stored; auto-run NOT IMPLEMENTED (behaves as CHECK)";
  else policyEffective = "manual only (no automatic run path exists)";

  let preloadEffective;
  if (preload.length === 0) preloadEffective = "not injected (empty list)";
  else if (inject === "off") preloadEffective = "not injected (context.inject=off)";
  else if (hookWired && entryThisSource) preloadEffective = `injected on SessionStart (id+summary, cap 2048 bytes)`;
  else preloadEffective = "not injected: hooks not installed/other source";

  return {
    "update.policy": { setting: policy, effective: policyEffective },
    "context.inject": { setting: inject, effective: injectEffective },
    "context.preload": { setting: preload, effective: preloadEffective },
  };
}

function pathHasDir(env, dir) {
  return (env.PATH || "").split(path.delimiter).some(p => p && realpathOr(p) === realpathOr(dir));
}

// 다른 Writer worktree 중 미커밋 변경이 있는 것. 현재 worktree는 제외한다.
function otherDirtyWorktrees(repoRoot) {
  const list = git(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!list.ok) return [];
  const self = realpathOr(repoRoot);
  const entries = [];
  let cur = null;
  for (const line of list.out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice("worktree ".length) };
      entries.push(cur);
    } else if (line.startsWith("branch ") && cur) {
      cur.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
  }
  const dirty = [];
  for (const wt of entries) {
    if (realpathOr(wt.path) === self || !isDir(wt.path)) continue;
    const st = spawnSync("git", ["-C", wt.path, "status", "--porcelain"], { encoding: "utf8" });
    if (st.status !== 0) continue;
    const count = (st.stdout || "").split("\n").filter(Boolean).length;
    if (count > 0) dirty.push({ path: wt.path, branch: wt.branch ?? null, dirtyFiles: count });
  }
  return dirty;
}

function bootstrapHint(localBin) {
  return [
    "=== bootstrap (ohmyai 미설치: 진입점 링크가 없습니다) ===",
    "  git clone <oh-my-ai 저장소 URL> && cd oh-my-ai",
    "  ./setup.sh --install-shared --dry-run    # 변경 없이 미리 보기",
    "  ./setup.sh --install-shared              # 적용 (기존 사용자 파일은 보존)",
    "  ohmyai status                            # 결과 확인",
    `  PATH: ${localBin} 이 PATH에 있어야 ohmyai를 실행할 수 있습니다 (echo $PATH 로 확인, 없으면 셸 설정에 추가).`,
    "  Windows Native: install/doctor/update --apply 는 UNSUPPORTED (bash 필요). WSL 안에서 실행하세요.",
  ].join("\n");
}

// guard doctor 와 같은 판정(nativeGuardState + 매핑 로드)을 현재 폴더의 저장소에 적용한다. 읽기 전용.
// 매핑은 상태 코드만 싣는다. 경로·계정·이메일·규칙 값은 출력하지 않는다.
function gitIdentityGuardState(repoRoot, env) {
  const doctorHint = `→ 확인할 저장소 안에서: node "${path.join(repoRoot, "scripts", "git-identity-guard.mjs")}" doctor`;
  const unknown = reason => `확인 못 함 (${reason}) ${doctorHint}`;
  try {
    const native = nativeGuardState(process.cwd());
    if (!native.repo) return unknown("현재 폴더에서 git 저장소를 읽지 못함");
    const states = { "pre-commit": native.preCommit, "pre-push": native.prePush };
    // guard 는 읽기 실패도 MISSING 으로 보고한다. git 이 보는 위치에 훅이 있으면 "없음"으로 단정하지 않는다.
    for (const [name, state] of Object.entries(states)) {
      if (state === "MISSING" && !hookAbsent(native.repo, name)) return unknown(`${name} 훅을 읽지 못함`);
    }
    if (Object.values(states).every(state => state === "MISSING")) return "not installed";
    const mapping = loadEffectiveMapping(env);
    if (mapping.code === "CONFIG_UNREADABLE") return unknown("매핑 파일을 읽지 못함");
    const hooks = `pre-commit ${native.preCommit}, pre-push ${native.prePush}`;
    if (!mapping.ok) return `inactive (${hooks}, mapping ${mapping.code})`;
    const rule = originRuleState(native.repo, mapping.config);
    const detail = `(${hooks}, mapping OK, origin ${rule})`;
    if (!native.active) return `inactive ${detail}`;
    // 맞는 규칙이 없으면 guard 는 커밋을 경고만 하고 통과시키므로 active 로 표시하지 않는다.
    if (rule === "규칙 없음") return `${rule} ${detail} → 커밋 계정은 검사하지 않음(경고만), push 는 차단`;
    return rule === "규칙 있음" ? `active ${detail}` : `${rule} ${detail} ${doctorHint}`;
  } catch {
    return unknown("상태를 읽는 중 오류");
  }
}

// guard 의 resolveRule 로 origin 에 맞는 규칙 유무만 읽는다. 원격 주소와 규칙 값은 돌려주지 않는다.
function originRuleState(repo, config) {
  const url = git(repo, ["remote", "get-url", "origin"]);
  if (!url.ok) return "규칙 확인 못 함";
  const { rule, reason } = resolveRule(url.out, config);
  if (rule) return "규칙 있음";
  return reason === "NO_RULE" ? "규칙 없음" : "규칙 확인 못 함";
}

function hookAbsent(repo, name) {
  const located = git(repo, ["rev-parse", "--git-path", `hooks/${name}`]);
  if (!located.ok) return false;
  try {
    fs.statSync(path.resolve(repo, located.out));
    return false;
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR";
  }
}

function collectStatus(repoRoot, env) {
  const dirs = dirsFor(env);
  const git = gitState(repoRoot);
  const drift = instructionDrift(repoRoot);
  const mode = executionMode(repoRoot, env);
  const approval = approvalLevel(repoRoot, env);
  const run = runMode(repoRoot, env);
  const preset = harnessPreset(repoRoot, env);
  const hooks = hookReport(repoRoot, env);
  const config = safeConfig(env);
  const index = discoveryIndex(repoRoot);

  const runtimes = {
    claude: { dir: dirs.claude, detected: isDir(dirs.claude) },
    codex: { dir: dirs.codex, detected: isDir(dirs.codex) },
  };
  const roots = { claude: path.join(dirs.claude, "skills"), codex: path.join(dirs.agentSkills, "skills") };
  const coreEntries = coreIdsOf(index.discovery);
  const core = {};
  for (const runtime of ["claude", "codex"]) {
    const legacy = skillRootState(roots[runtime], repoRoot);
    const items = coreEntries.map(({ id }) => {
      const source = index.sourceOf(id);
      if (!source) return { id, state: "missing-source" };
      const state = legacy || linkState(path.join(roots[runtime], id), id, source, repoRoot);
      // Codex 정책 공백 Skill 은 미링크가 정상(의도된 제외). absent 일 때만 policy-gap 으로 본다.
      if (runtime === "codex" && state === "absent" && codexPolicyGap(source)) return { id, state: "policy-gap" };
      return { id, state };
    });
    core[runtime] = {
      root: roots[runtime],
      ready: items.filter(i => i.state === "ready").length,
      total: items.filter(i => i.state !== "policy-gap").length,
      policy_gap: items.filter(i => i.state === "policy-gap").length,
      items,
    };
  }

  const entrypoints = {
    [BIN]: entrypointState(repoRoot, path.join(dirs.localBin, BIN)),
    [ALIAS]: entrypointState(repoRoot, path.join(dirs.localBin, ALIAS)),
  };

  const checks = [];
  const add = (level, area, message) => checks.push({ level, area, message });

  if (!git.isRepo) add("WARN", "source", "git 저장소가 아님: 버전/상태 비교 불가");
  else if (git.dirty) add("WARN", "source", `작업 트리에 변경 ${git.dirtyFiles}개 (dirty)`);
  else add("OK", "source", `clean (${git.branch} @ ${git.head})`);

  if (drift.state === "clean") add("OK", "instructions", "생성물이 원본과 일치");
  else if (drift.state === "drift") add("WARN", "instructions", `생성물 drift: ${drift.files.join(", ")} → make instructions`);
  else add("WARN", "instructions", `drift 확인 불가 (${drift.state})`);

  if (!EXECUTION_MODES.includes(mode.value)) add("WARN", "policy", `알 수 없는 실행 모드: ${mode.value}`);
  else add("OK", "policy", `execution=${mode.value} (${mode.source})`);

  if (approval.invalid !== undefined) add("WARN", "policy", `알 수 없는 승인 레벨: ${approval.invalid} → ${approval.value} 로 취급`);
  else add("OK", "policy", `approval=${approval.value} (${approval.source})`);

  if (run.invalid !== undefined) add("WARN", "policy", `알 수 없는 진행 방식: ${run.invalid} → ${run.value} 로 취급`);
  else add("OK", "policy", `run_mode=${run.value} (${run.source})`);

  if (preset.invalid !== undefined) add("WARN", "policy", `알 수 없는 기본값 묶음: ${preset.invalid} → ${preset.value} 로 취급`);
  else add("OK", "policy", `preset=${preset.value} (${preset.source})`);

  if (config.error) add("FAIL", "config", config.error);
  else add("OK", "config", `update.policy=${config.values["update.policy"]} context.inject=${config.values["context.inject"]}`);
  for (const w of config.warnings ?? []) add("WARN", "config", w);
  if (!config.error && config.values["update.policy"] === "AUTO") {
    add("WARN", "policy", "update.policy=AUTO 는 저장만 됩니다: auto-run NOT IMPLEMENTED (CHECK로 동작)");
  }

  for (const [name, state] of Object.entries(entrypoints)) {
    if (state === "ready") add("OK", "entrypoint", `${name} 링크 정상`);
    else add("WARN", "entrypoint", `${name} 링크 ${state} → ${BIN} install --apply`);
  }

  for (const runtime of ["claude", "codex"]) {
    const h = hooks[runtime];
    if (h.configured === "ready" && h.enabled === "enabled") add("OK", "hooks", `${runtime} hook 구성 및 활성`);
    else if (h.configured === "conflict") add("FAIL", "hooks", `${runtime} hook 충돌 (사용자 설정 확인 필요)`);
    else add("WARN", "hooks", `${runtime} hook: configured=${h.configured}, enabled=${h.enabled}`);
    if (!runtimes[runtime].detected) add("WARN", "runtime", `${runtime} 디렉터리 없음: ${runtimes[runtime].dir}`);
  }

  if (index.discovery.errors.length > 0) {
    add("FAIL", "skills", `skill source 트리 오류 ${index.discovery.errors.length}건 (node scripts/lib/skill-discovery.mjs --check)`);
  }
  for (const runtime of ["claude", "codex"]) {
    const c = core[runtime];
    for (const item of c.items) {
      if (item.state === "ready" || item.state === "missing-source" || item.state === "policy-gap") continue;
      const level = ["stale-source", "dangling", "conflict", "legacy-dir-link"].includes(item.state) ? "FAIL" : "WARN";
      add(level, "skills", `${runtime} ${item.id}: ${item.state}`);
    }
    if (c.policy_gap > 0) add("OK", "skills", `${runtime} 명시 전용 Skill ${c.policy_gap}개 미노출 (agents/openai.yaml 정책 없음, 의도된 제외)`);
    const absent = c.items.filter(i => i.state === "absent").length;
    if (absent > 0) add("WARN", "skills", `${runtime} Core 미노출 ${absent}개 → ${BIN} install --apply`);
  }

  const summary = { OK: 0, WARN: 0, FAIL: 0 };
  for (const c of checks) summary[c.level] += 1;

  const repoHead = git.isRepo ? git.head : "no-git";
  const version = readVersion(repoRoot);
  const installed = {
    entrypoints: Object.fromEntries([BIN, ALIAS].map(name => {
      const info = linkRelation(path.join(dirs.localBin, name), repoRoot);
      return [name, { state: entrypoints[name], relation: info.relation, label: sourceLabel(info, repoRoot, repoHead) }];
    })),
    core_links: Object.fromEntries(["claude", "codex"].map(runtime => {
      const tally = { this: 0, other: 0, absent: 0, other_state: 0 };
      for (const item of core[runtime].items) {
        if (item.state === "missing-source" || item.state === "policy-gap") continue;
        const info = linkRelation(path.join(roots[runtime], item.id), repoRoot);
        if (info.relation === "this") tally.this += 1;
        else if (info.relation === "other") tally.other += 1;
        else if (info.relation === "absent") tally.absent += 1;
        else tally.other_state += 1;
      }
      return [runtime, tally];
    })),
    path_has_local_bin: pathHasDir(env, dirs.localBin),
  };
  const sourceSkillFiles = coreEntries.filter(e => e.present).length;
  const honesty = {
    settings: settingsHonesty(config.values ?? {}, hooks, entrypoints, repoHead, repoRoot, version, dirs.localBin),
    installed,
    discovery: {
      core_skill_files_in_source: `${sourceSkillFiles}/${coreEntries.length}`,
      native_discovery: "NOT_VERIFIED (requires runtime E2E)",
    },
    guards: {
      hooks_registered: hooks,
      git_identity_guard: gitIdentityGuardState(repoRoot, env),
    },
  };

  return {
    model_policy: modelPolicySummary(repoRoot, env),
    version: { version: readVersion(repoRoot), git: git.isRepo ? git.head : null, dirty: git.isRepo ? git.dirty : null },
    source: { path: repoRoot, branch: git.branch ?? null, head: git.head ?? null, dirty: git.dirty ?? null, dirty_files: git.dirtyFiles ?? null },
    instructions: drift,
    execution_mode: mode,
    approval_level: approval,
    run_mode: run,
    preset,
    runtimes,
    core_skills: core,
    hooks,
    entrypoints,
    config: config.error ? { error: config.error } : config.values,
    config_sources: config.error ? {} : config.sources,
    branch_policy: branchPolicyView(),
    honesty,
    auto_update: autoUpdateStatus({ env, channel: resolveUpdateChannel({ repoRoot, env }) }),
    checks,
    summary,
  };
}

function safeConfig(env) {
  try {
    const warnings = [];
    const stored = readConfigFile(configFilePath(env), warnings);
    const eff = effectiveConfig(stored);
    const values = {};
    for (const [k, v] of Object.entries(eff)) values[k] = v.value;
    return { values, warnings, sources: Object.fromEntries(Object.entries(eff).map(([k, v]) => [k, v.source])) };
  } catch (error) {
    if (error instanceof ConfigError) return { error: error.message, values: {} };
    throw error;
  }
}

function cmdStatus(repoRoot, env, args, { out }) {
  const json = args.includes("--json");
  if (args.some(a => a !== "--json")) {
    out(`usage: ${BIN} status [--json]`);
    return 2;
  }
  const s = collectStatus(repoRoot, env);
  if (json) {
    out(JSON.stringify(s, null, 2));
    return 0;
  }
  const coreLine = ["claude", "codex"].map(r => `${r} ${s.core_skills[r].ready}/${s.core_skills[r].total}`).join(" · ");
  const runtimeLine = ["claude", "codex"]
    .map(r => `${r}: ${s.runtimes[r].detected ? "detected" : "not detected"} (${s.runtimes[r].dir})`)
    .join("  ");
  const hookLine = ["claude", "codex"].map(r => `${r}: ${s.hooks[r].configured}/${s.hooks[r].enabled}`).join(" · ");
  const instr = s.instructions.state === "clean" ? "OK (generated files match sources)"
    : s.instructions.state === "drift" ? `WARN (${s.instructions.files.join(", ")})`
    : `WARN (${s.instructions.state})`;
  const cfg = s.config.error ? `FAIL (${s.config.error})`
    : `update.policy=${s.config["update.policy"]} · context.inject=${s.config["context.inject"]} · preload=${s.config["context.preload"].length}`;
  const h = s.honesty;
  const rel = info => info.relation;
  const lines = [
    `${BIN} status`,
    `  version       ${s.version.version} (git ${s.version.git ?? "no-git"}${s.version.dirty ? ", dirty" : ""})`,
    `  source        ${s.source.path}  branch=${s.source.branch ?? "-"}  dirty=${s.source.dirty === null ? "-" : s.source.dirty ? "yes" : "no"}`,
    `  instructions  ${instr}`,
    `  policy        execution=${s.execution_mode.value} (${s.execution_mode.source})`,
    `  policy        approval=${s.approval_level.value} (${s.approval_level.source})${s.approval_level.invalid !== undefined ? ` [알 수 없는 값 ${s.approval_level.invalid} → report]` : ""}`,
    `  policy        run_mode=${s.run_mode.value} (${s.run_mode.source})${s.run_mode.invalid !== undefined ? ` [알 수 없는 값 ${s.run_mode.invalid} → step]` : ""}`,
    `  policy        preset=${s.preset.value} (${s.preset.source})${s.preset.invalid !== undefined ? ` [알 수 없는 값 ${s.preset.invalid} → ${s.preset.value}]` : ""}`,
    `  runtimes      ${runtimeLine}`,
    `  core skills   ${coreLine} (ready/total)`,
    `  hooks         ${hookLine} (configured/enabled)`,
    `  entrypoints   ${BIN}=${s.entrypoints[BIN]} ${ALIAS}=${s.entrypoints[ALIAS]}`,
    `  config        ${cfg}`,
    ...configKeyLines(s),
    ...branchPolicyLines(s.branch_policy),
    `  model policy  ${modelPolicyLine(s.model_policy)}`,
    "  -- setting vs effective (저장된 값과 실제 동작은 다를 수 있음) --",
    // --json 의 honesty 값은 호환을 위해 그대로 두고, 사람이 읽는 줄은 실제 동작(auto_update.mode)을 보여 준다.
    `  update.policy    ${h.settings["update.policy"].setting} → ${autoUpdateModeText(s.auto_update.mode)}`,
    `  context.inject   ${h.settings["context.inject"].setting} → ${h.settings["context.inject"].effective}`,
    `  context.preload  ${JSON.stringify(h.settings["context.preload"].setting)} → ${h.settings["context.preload"].effective}`,
    "  -- 자동 갱신 (원격은 부르지 않음) --",
    ...autoUpdateStatusLines(s.auto_update),
    "  -- installed vs this source --",
    `  entrypoint ${BIN}    ${h.installed.entrypoints[BIN].label}`,
    `  entrypoint ${ALIAS}  ${h.installed.entrypoints[ALIAS].label}`,
    `  core links    claude this=${h.installed.core_links.claude.this} other=${h.installed.core_links.claude.other} absent=${h.installed.core_links.claude.absent} · codex this=${h.installed.core_links.codex.this} other=${h.installed.core_links.codex.other} absent=${h.installed.core_links.codex.absent}`,
    `  PATH          ${s.honesty.installed.path_has_local_bin ? "local bin is on PATH" : "local bin NOT on PATH (see bootstrap in docs/harness/cli.md)"}`,
    "  -- discovery and guards --",
    `  skill files   ${h.discovery.core_skill_files_in_source} Core present in this source`,
    `  discovery     ${h.discovery.native_discovery}`,
    `  hook entries  claude configured=${h.guards.hooks_registered.claude.configured} enabled=${h.guards.hooks_registered.claude.enabled} · codex configured=${h.guards.hooks_registered.codex.configured} enabled=${h.guards.hooks_registered.codex.enabled} (registration is not protection)`,
    `  git-identity  ${h.guards.git_identity_guard} [현재 폴더의 저장소 기준]`,
    `  checks        OK ${s.summary.OK} · WARN ${s.summary.WARN} · FAIL ${s.summary.FAIL}`,
    `  next          ${BIN} doctor  (details and fix hints)`,
  ];
  out(lines.join("\n"));
  return 0;
}

// ---------- doctor ----------

const FIX_HINTS = [
  [/stale-source/, "stale-source: 이동 전 옛 경로(skills/<id>)를 가리키는 링크입니다. 자동 재연결하지 않습니다. 해당 링크를 직접 제거한 뒤 `ohmyai install --apply`를 실행하세요."],
  [/dangling/, "dangling: 대상이 없는 깨진 링크입니다. 링크를 직접 제거한 뒤 `ohmyai install --apply`를 실행하세요 (출력의 'rm' 안내 참고)."],
  [/legacy-dir-link/, "legacy-dir-link: skills 디렉터리 자체가 repo 링크입니다. 링크를 직접 제거한 뒤 `ohmyai install --apply`로 Skill별 링크를 다시 만드세요."],
  [/conflict|exists-local|exists-symlink/, "conflict: 사용자 파일/디렉터리와 충돌합니다. 설치기는 기존 파일을 덮어쓰지 않습니다. 내용을 확인해 직접 옮기거나 유지하세요."],
  [/missing:/, "missing: 아직 설치되지 않았습니다. 필요하면 `ohmyai install --apply`를 실행하세요 (프로필 항목은 `make init-profile PROFILE=<name>`)."],
  [/incomplete/, "incomplete: 구성 요소가 덜 연결되었습니다. `ohmyai install --apply`를 다시 실행하세요."],
];

// RPL-511: 통합 브랜치·병합 방식의 실제 값과 출처(policy-file|default), 정책 파일 경로, 형식 경고.
export function branchPolicyView() {
  const bp = loadActiveBranchPolicy(DEFAULT_POLICY_PATH);
  return {
    integration: { default: [...bp.integration.default], repos: structuredClone(bp.integration.repos), source: bp.sources.integration },
    epics: { open: bp.epics.open, repos: structuredClone(bp.epics.repos) },
    merge_method: { value: bp.mergeMethod, source: bp.sources.mergeMethod },
    policy_path: bp.path,
    trust: bp.trust,
    warnings: bp.warnings,
  };
}

function branchPolicyLines(view) {
  const repos = Object.entries(view.integration.repos).map(([repo, list]) => `${repo}: ${list.join(",") || "닫힘"}`);
  const integration = [`default: ${view.integration.default.join(",")}`, ...repos].join(" · ");
  const epics = Object.entries(view.epics?.repos ?? {}).map(([repo, spec]) => {
    const confirm = Object.keys(spec.overrides);
    return `${repo}${confirm.length > 0 ? ` (통합 브랜치 병합에 Owner 확인: ${confirm.join(",")})` : ""}`;
  });
  return [
    `  integration   ${integration} (${view.integration.source})`,
    `  epic          ${view.epics?.open ? epics.join(" · ") || "등록 없음" : "닫힘(정책 없음 또는 오류)"}`,
    `  merge method  ${view.merge_method.value} (${view.merge_method.source})`,
    `  review policy ${view.policy_path} (기준: ${view.trust})`,
    ...view.warnings.map(w => `  WARN          ${w}`),
  ];
}

// RPL-511: ~/.config/oh-my-ai/config.json 키 3개의 값과 출처(file|default).
function configKeyLines(s) {
  if (s.config.error) return [];
  const keys = ["update.policy", "context.inject", "context.preload"];
  // 가장 긴 키 길이 + 2 칸을 정렬 폭으로 쓴다(키와 값 사이에 최소 두 칸).
  const width = Math.max(...keys.map(k => k.length)) + 2;
  return keys.map(key => {
    const v = s.config[key];
    const shown = Array.isArray(v) ? `${v.length}개` : v;
    return `  ${key.padEnd(width)}${shown} (${s.config_sources?.[key] ?? "default"})`;
  });
}

// RPL-350: 설정 4개의 현재 값과 출처. 알 수 없는 값은 취급된 값과 함께 경고로 붙인다.
function policyLines(repoRoot, env) {
  const rows = [
    ["HARNESS_PRESET", harnessPreset(repoRoot, env)],
    ["HARNESS_EXECUTION_MODE", executionMode(repoRoot, env)],
    ["HARNESS_APPROVAL_LEVEL", approvalLevel(repoRoot, env)],
    ["HARNESS_RUN_MODE", runMode(repoRoot, env)],
  ];
  return [
    ...rows.map(([key, r]) => `  ${key}=${r.value} (${r.source})${r.invalid !== undefined ? ` [알 수 없는 값 ${r.invalid} → ${r.value}]` : ""}`),
    ...branchPolicyLines(branchPolicyView()),
  ];
}

// RPL-214: 안전 훅이 실제로 동작을 보장하는지 진단한다. "등록됨"과 "보장됨"은 다르다.
// Claude·Codex 훅 래퍼(claude/settings.json, codex/hooks.json)는 LOCAL_BIN과 무관하게 $HOME/.local/bin/oh-my-ai 를 하드코딩해 부른다.
// 이 파일이 실행 가능할 때만 CLI를 부르고, 아니면 무음 no-op(exit 0)이다.
// 판정 기준은 LOCAL_BIN이 아니라 훅 래퍼가 실제로 호출하는 경로다. LOCAL_BIN에만 있는 CLI는 훅을 보호하지 못한다.
// 래퍼를 LOCAL_BIN을 따르게 고치지 않은 이유: 훅 명령은 정적 설정 파일이라 사용자 환경변수에 따라 동작이 달라지면 안 된다. 판정 쪽만 고친다.
export function safeHookGuarantee(repoRoot, env) {
  const dirs = dirsFor(env);
  const hookBin = path.join(env.HOME || os.homedir(), ".local", "bin");
  const cliPath = path.join(hookBin, ALIAS);
  const localBinMismatch = path.resolve(dirs.localBin) !== path.resolve(hookBin);
  const mismatchReason = localBinMismatch
    ? `LOCAL_BIN(${dirs.localBin})이 훅 래퍼 경로(${hookBin})와 다릅니다. 훅은 LOCAL_BIN을 보지 않으므로 LOCAL_BIN을 해제하거나 ${hookBin} 에 설치하세요`
    : null;
  // 훅 래퍼는 [ -x ] 로 판정하므로 링크 정상(ready)만으로는 부족하고 실행 비트까지 본다.
  const linkState = entrypointState(repoRoot, cliPath);
  const cliState = linkState === "ready" && !isExecutable(cliPath) ? "not-executable" : linkState;
  const cliReady = cliState === "ready";
  const hooks = hookReport(repoRoot, env);
  const claudeEvents = hookEvents(path.join(repoRoot, "claude", "settings.json"));
  const codexEvents = hookEvents(path.join(repoRoot, "codex", "hooks.json"));
  const claudeHooksReady = hooks.claude.configured === "ready" && hooks.claude.enabled === "enabled";
  const claudeGuarded = claudeEvents.includes("PreToolUse");
  const codexGuarded = codexEvents.includes("PreToolUse") && codexEvents.includes("Stop");
  return {
    cli: { path: cliPath, state: cliState, ready: cliReady },
    path_has_local_bin: pathHasDir(env, dirs.localBin),
    claude: {
      guaranteed: cliReady && claudeHooksReady && claudeGuarded && !localBinMismatch,
      reasons: [
        ...(cliReady ? [] : [`CLI(${ALIAS}) ${cliState}: 훅 래퍼가 무음 no-op으로 통과시킵니다`]),
        ...(mismatchReason ? [mismatchReason] : []),
        ...(claudeHooksReady ? [] : [`훅 상태 configured=${hooks.claude.configured}, enabled=${hooks.claude.enabled}`]),
        ...(claudeGuarded ? [] : ["PreToolUse 가드 이벤트가 정의되지 않았습니다"]),
      ],
    },
    codex: {
      guaranteed: codexGuarded && cliReady && !localBinMismatch,
      reasons: [
        ...(codexGuarded ? [] : [`codex/hooks.json 에 PreToolUse·Stop 가드가 없습니다 (정의된 이벤트: ${codexEvents.join(", ") || "none"})`]),
        ...(cliReady ? [] : [`CLI(${ALIAS}) ${cliState}: 훅 래퍼가 무음 no-op입니다`]),
        ...(mismatchReason ? [mismatchReason] : []),
      ],
    },
  };
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function hookEvents(file) {
  try {
    return Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).hooks ?? {});
  } catch {
    return [];
  }
}

function safeHookLines(g) {
  const label = (ok) => (ok ? "보장됨" : "미보장");
  const lines = [
    `  oh-my-ai CLI   ${g.cli.state} (${g.cli.path})`,
    `  PATH           ${g.path_has_local_bin ? "로컬 bin 포함" : "로컬 bin 미포함 (셸 PATH에 추가 필요, 훅 래퍼는 절대경로라 영향 없음)"}`,
    `  claude 안전 훅 ${label(g.claude.guaranteed)}`,
    ...(g.claude.guaranteed ? [] : g.claude.reasons.map(r => `    WARN ${r}`)),
    `  codex 안전 훅  ${label(g.codex.guaranteed)}`,
    ...(g.codex.guaranteed ? [] : g.codex.reasons.map(r => `    WARN ${r}`)),
  ];
  if (!g.cli.ready) lines.push("  => 안전 훅 미보장: 등록 여부와 무관하게 보호가 동작하지 않습니다. `ohmyai install --apply` 후 PATH를 확인하세요.");
  return lines;
}

// doctor 는 바로 끝나야 하는 점검이라 resolve(120초)보다 짧게 기다린다.
const DOCS_GIT_TIMEOUT_MS = 5000;

// 받아 둔 폴더 하나가 resolve 가 읽을 수 있는 상태인지 로컬 git 으로만 본다. 순서와 주소 비교는 resolve(processRepo)와 같다.
// 네트워크 명령은 부르지 않는다. 일부만 받은(partial) 클론이 조회 중 몰래 받지 않도록 lazy fetch 도 끈다.
function docsRepoState(repo, root) {
  const dir = path.join(root, repo.id);
  if (!fs.existsSync(dir)) return { state: "missing" };
  if (!fs.existsSync(path.join(dir, ".git"))) return { state: "notClone" };
  const run = args => docsGit(dir, args, { GIT_NO_LAZY_FETCH: "1" }, DOCS_GIT_TIMEOUT_MS);
  const unknown = r => r.error?.code === "ETIMEDOUT"
    ? { state: "unknown", timedOut: true, reason: `git 이 ${DOCS_GIT_TIMEOUT_MS / 1000}초 안에 끝나지 않음` }
    : ({ state: "unknown", reason: redactText(r.error?.message || r.stderr).split("\n").find(Boolean) || `git 종료 코드 ${r.status}` });
  const top = run(["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return unknown(top);
  if (fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(dir)) return { state: "notClone" };
  const origin = run(["remote", "get-url", "origin"]);
  if (origin.status === null) return unknown(origin);
  const actual = origin.status === 0 ? origin.stdout.trim() : "";
  if (!actual || normalizeRemote(actual) !== normalizeRemote(repo.remote)) return { state: "other", actual: actual ? sanitizeUrl(actual) : "없음" };
  const ref = run(["rev-parse", "--verify", "--quiet", `origin/${repo.branch}^{commit}`]);
  if (ref.status === null) return unknown(ref);
  return { state: ref.status === 0 ? "connected" : "partial" };
}

// RPL-608: 설치가 정상이어도 docs 클론이 없으면 knowledge 조회는 0건이다.
// 알리기만 한다. 받거나 지우지 않고, 문서 연결은 선택이라 종료 코드에도 넣지 않는다.
function docsRootLines(env) {
  try {
    const { root, guide } = docsRootReport(env);
    const config = env.OHMYAI_KNOWLEDGE_REPO_CONFIG;
    const repos = loadRepoConfig(config ? path.resolve(config) : undefined).map(r => ({ ...r }));
    // git 이 한 번 멈추면 나머지도 멈출 가능성이 커서 더 부르지 않는다(저장소 수만큼 기다리지 않게).
    let hung = false;
    for (const r of repos) {
      Object.assign(r, hung ? { state: "unknown", reason: "앞 저장소에서 git 이 멈춰 확인하지 않음" } : docsRepoState(r, root));
      hung ||= Boolean(r.timedOut);
    }
    const of = state => repos.filter(r => r.state === state);
    const found = of("connected").length;
    const state = found === 0 ? "연결 안 됨" : found < repos.length ? "일부만 연결됨" : "모두 연결됨";
    const counts = [["연결됨", "connected"], ["다른 저장소", "other"], ["받다가 끊김", "partial"], ["없음", "missing"]].map(([label, key]) => `${label} ${of(key).length}`);
    for (const [label, key] of [["git 클론 아님", "notClone"], ["확인 못 함", "unknown"]]) if (of(key).length) counts.push(`${label} ${of(key).length}`);
    const lines = [
      `  문서 저장소    ${state} (${found}/${repos.length}, 로컬만 확인. 최신 여부는 knowledge resolve 로 확인)`,
      `  상태별         ${counts.join(" · ")}`,
      `  찾는 위치      ${root}`,
    ];
    if (of("notClone").length) lines.push(`  WARN           폴더는 있으나 git 클론이 아님: ${of("notClone").map(r => r.id).join(", ")}`);
    for (const r of of("unknown")) lines.push(`  WARN           확인 못 함: ${r.id} (${r.reason})`);
    for (const r of of("other")) lines.push(`  WARN           다른 저장소: ${r.id} (기대: ${sanitizeUrl(r.remote)} / 실제: ${r.actual})`);
    if (of("other").length) {
      lines.push(
        "    이 폴더의 문서는 조회에서 빠진다. 폴더에 필요한 자료가 있는지 먼저 직접 확인한다.",
        "    주소만 잘못 적힌 것이면 origin 주소를 기대 주소로 고친다. 정말 다른 저장소면 폴더를 다른 곳으로 옮긴 뒤 doctor 를 다시 실행하면 받는 명령이 나온다.",
        "    맞는 저장소가 다른 곳에 있으면 그 상위 디렉터리를 환경 변수 OHMYAI_DOCS_ROOT 로 지정한다.",
      );
    }
    for (const r of of("partial")) lines.push(`  WARN           받다가 끊김: ${r.id} (origin/${r.branch} 없음)`);
    if (of("partial").length) {
      lines.push(
        "    같은 위치에 다시 clone 하면 already exists 로 실패한다. 네트워크가 되는 곳에서 ohmyai knowledge resolve 를 --offline 없이 실행하면 이 폴더에 이어서 받는다.",
        "    그래도 남으면 폴더에 필요한 자료가 있는지 직접 확인하고 다른 곳으로 옮긴 뒤 doctor 를 다시 실행한다.",
      );
    }
    // doctor 는 --root 를 받지 않으므로 resolve 와 함께 쓰는 안내에서 그 부분만 뺀다.
    if (guide) lines.push(...guide.replace("--root <dir> 또는 ", "").split("\n").map(l => `  ${l}`));
    return lines;
  } catch (e) {
    return [`  WARN           확인하지 못했다: ${redactText(e.message)}`];
  }
}

function cmdDoctor(repoRoot, env, args, { out, err }) {
  const strict = args.includes("--strict");
  if (args.some(a => a !== "--strict")) {
    out(`usage: ${BIN} doctor [--strict]`);
    return 2;
  }
  if (process.platform === "win32") {
    err("UNSUPPORTED: doctor delegates to setup.sh (bash). Use WSL on Windows.");
    return 1;
  }
  const setupArgs = strict ? ["--strict"] : [];
  const first = runSetup(repoRoot, env, ["--doctor", ...setupArgs]);
  const second = runSetup(repoRoot, env, ["--doctor-dev-main-flow"]);
  const text = `${first.stdout || ""}\n${second.stdout || ""}`;
  out((first.stdout || "").replace(/\n$/, ""));
  out((second.stdout || "").replace(/\n$/, ""));
  if (first.stderr) err(first.stderr.trim());
  if (second.stderr) err(second.stderr.trim());
  const hints = FIX_HINTS.filter(([re]) => re.test(text)).map(([, msg]) => msg);
  if (hints.length) {
    out("");
    out("=== how to fix ===");
    for (const h of hints) out(`- ${h}`);
  }
  const localBin = dirsFor(env).localBin;
  if (entrypointState(repoRoot, path.join(localBin, BIN)) === "absent"
    && entrypointState(repoRoot, path.join(localBin, ALIAS)) === "absent") {
    out("");
    out(bootstrapHint(localBin));
  }
  out("");
  out("=== policy (값 / 출처: env | profile | preset | default) ===");
  for (const line of policyLines(repoRoot, env)) out(line);
  // RPL-511: status와 같은 config.json 키 3개 줄을 재사용한다(새 형식 없음).
  const cfg = safeConfig(env);
  for (const line of configKeyLines({ config: cfg.error ? { error: cfg.error } : cfg.values, config_sources: cfg.sources ?? {} })) out(line);
  out("");
  out("=== 업데이트 채널 (로컬에 받아 둔 ref 기준, 최신 여부는 확인 안 함) ===");
  const channel = resolveUpdateChannel({ repoRoot, env });
  for (const line of updateChannelLines(channel)) out(line);
  out(autoUpdateResultLine({ env, headSha: channel.headSha }));
  const guarantee = safeHookGuarantee(repoRoot, env);
  out("");
  out("=== 안전 훅 보장 (등록 ≠ 보장) ===");
  for (const line of safeHookLines(guarantee)) out(line);
  out("");
  out("=== 지식 문서 연결 (설치됨 ≠ 문서에 닿음) ===");
  for (const line of docsRootLines(env)) out(line);
  // strict: CLI가 ready가 아니면(absent·dangling·conflict·not-executable) 훅 래퍼가 무음 no-op 이므로 실패.
  // codex 가드 부재는 경고만(기존 정책 유지).
  const cliNotReady = !guarantee.cli.ready;
  const failed = (first.status !== 0) || (second.status !== 0) || (strict && cliNotReady);
  out("");
  out(`doctor exit: setup --doctor=${first.status}, --doctor-dev-main-flow=${second.status}${strict ? " (strict)" : ""}${strict && cliNotReady ? ", safe-hook CLI not ready" : ""}`);
  return failed ? 1 : 0;
}

// ---------- install ----------

function cmdInstall(repoRoot, env, args, { out, err }) {
  const opts = { apply: false, profile: null, devMain: false, handoff: false, recordSync: false, spec: false, withIds: [] };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--profile") {
      opts.profile = args[i + 1] ?? "";
      i += 1;
    } else if (a === "--dev-main-flow") opts.devMain = true;
    else if (a === "--with-handoff") opts.handoff = true;
    else if (a === "--with-record-sync") opts.recordSync = true;
    else if (a === "--with-spec") opts.spec = true;
    else if (a === "--with") {
      const id = args[i + 1] ?? "";
      if (id === "" || id.startsWith("-")) {
        err("--with requires a skill id (library skills are opt-in)");
        return 2;
      }
      opts.withIds.push(id);
      i += 1;
    } else {
      err(`unknown argument: ${a}`);
      out(`usage: ${BIN} install [--profile <name>] [--dev-main-flow [--with-handoff] [--with-record-sync] [--with-spec]] [--with <skill-id>]... [--apply]`);
      return 2;
    }
  }
  if (opts.withIds.length > 0 && (opts.profile !== null || opts.devMain)) {
    err("--with applies to the shared install only (not --profile or --dev-main-flow)");
    return 2;
  }
  if (opts.profile !== null && (opts.profile === "" || !/^[A-Za-z0-9._-]+$/.test(opts.profile))) {
    err("--profile requires a name of letters, digits, '.', '_' or '-'");
    return 2;
  }
  if (opts.profile !== null && opts.devMain) {
    err("--profile and --dev-main-flow cannot be combined");
    return 2;
  }
  if (!opts.devMain && (opts.handoff || opts.recordSync || opts.spec)) {
    err("--with-* flags require --dev-main-flow");
    return 2;
  }
  if (process.platform === "win32") {
    err("UNSUPPORTED: install delegates to setup.sh (bash). Use WSL on Windows Native.");
    return 1;
  }

  if (opts.profile === null && !opts.devMain) {
    return cmdInstallShared(repoRoot, env, opts, { out, err });
  }

  let setupArgs;
  let label;
  if (opts.profile !== null) {
    setupArgs = ["--install-profile", "--profile", opts.profile];
    label = `profile ${opts.profile}`;
  } else {
    setupArgs = ["--install-dev-main-flow"];
    if (opts.handoff) setupArgs.push("--with-handoff");
    if (opts.recordSync) setupArgs.push("--with-record-sync");
    if (opts.spec) setupArgs.push("--with-spec");
    label = "dev-main-flow bundle";
  }
  if (!opts.apply) setupArgs.push("--dry-run");

  out(opts.apply
    ? `${BIN} install (${label}): --apply. 기존 사용자 파일은 덮어쓰지 않습니다 (setup.sh 정책).`
    : `${BIN} install (${label}): dry-run. 변경하려면 --apply를 붙이세요.`);
  const r = runSetup(repoRoot, env, setupArgs, { inherit: true });
  return r.status ?? 1;
}

// ---------- step aggregation (install / update) ----------

// setup.sh 한 단계를 실행해 결과를 모은다. 실패 = 종료 코드 != 0. FAIL: 줄은 실패 사유로 따로 모은다.
function runStep(label, repoRoot, env, setupArgs) {
  const r = runSetup(repoRoot, env, setupArgs);
  const status = r.status ?? 1;
  const stdout = (r.stdout || "").replace(/\n$/, "");
  const reasons = stdout.split("\n").filter(line => line.startsWith("FAIL:")).map(line => line.slice("FAIL:".length).trim());
  if (status !== 0 && reasons.length === 0) reasons.push(`setup.sh ${setupArgs[0]} exited ${status} (see output above)`);
  return { label, ok: status === 0, status, stdout, stderr: (r.stderr || "").trim(), reasons };
}

function printStep(out, err, step) {
  if (step.stdout) out(step.stdout);
  if (step.stderr) err(step.stderr);
}

// 실패가 하나라도 있으면 성공이라고 쓰지 않는다. 실패 단계와 사유를 모두 보여준다.
function reportPartial(err, steps) {
  const failed = steps.filter(s => !s.ok);
  err(`PARTIAL: ${failed.length} step(s) failed (not reported as success)`);
  for (const s of failed) {
    for (const reason of s.reasons) err(`  - [${s.label}] ${reason}`);
  }
}

// 필수(Core)인데 이 체크아웃에 원본이 없는 ID. 확인하지 못하면 null.
// update 는 빨리 감기 뒤에도 갱신 전 코드로 돌므로, setup.sh 처럼 새 프로세스로 지금 트리의 목록을 읽는다(판정은 coreIdsOf 하나).
function missingCoreIds(repoRoot) {
  const r = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "lib", "skill-discovery.mjs"), "--missing-core", "--root", repoRoot], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : null;
}

// install·update 의 마지막 줄과 종료 코드(판정표: docs/harness/cli.md). 이름 충돌은 core-links 단계 실패라 PARTIAL 이다.
// 원본 누락은 설치로 풀 수 없어 WARN 이고, 종료 코드는 setup.sh --install-shared 와 같이 0 을 유지한다.
function finishApply(repoRoot, { out, err }, name, detail, steps) {
  if (steps.some(s => !s.ok)) {
    reportPartial(err, steps);
    return 1;
  }
  const missing = missingCoreIds(repoRoot);
  if (missing === null) {
    out(`${name}: WARN (설치 단계는 끝났지만 필수 Skill 원본이 모두 있는지 확인하지 못함. 다음: ${BIN} doctor)`);
  } else if (missing.length > 0) {
    out(`${name}: WARN (설치 단계는 끝났지만 필수 Skill ${missing.length}개는 이 체크아웃에 원본이 없어 연결되지 않음: ${missing.join(", ")}. 다음: skills/ 폴더를 되돌리거나 체크아웃을 최신화한 뒤 ${BIN} install --apply)`);
  } else if (steps.some(s => /^Git pre-commit hook: incomplete/m.test(s.stdout ?? ""))) {
    out(`${name}: WARN (설치 단계는 끝났지만 커밋 전 훅이 연결되지 않음. 이유는 위의 warn: 줄. 다음: ${BIN} doctor --strict)`);
  } else {
    out(`${name}: OK (${detail})`);
  }
  return 0;
}

// install (shared 기본): install-shared 뒤 Core 링크 + --with 링크. 둘 다 끝까지 실행하고 결과를 합친다.
function cmdInstallShared(repoRoot, env, opts, { out, err }) {
  const index = discoveryIndex(repoRoot);
  for (const id of opts.withIds) {
    const matches = index.byName.get(id) ?? [];
    if (matches.length !== 1) {
      err(`--with ${id}: must name exactly one skill source (found ${matches.length})`);
      return 2;
    }
  }
  const dry = opts.apply ? [] : ["--dry-run"];
  out(opts.apply
    ? `${BIN} install (shared + Core): --apply. 기존 사용자 파일은 덮어쓰지 않습니다 (setup.sh 정책).`
    : `${BIN} install (shared + Core): dry-run. 변경하려면 --apply를 붙이세요.`);
  const steps = [
    runStep("shared", repoRoot, env, ["--install-shared", ...dry]),
    runStep("core-links", repoRoot, env, ["--install-core", ...opts.withIds.flatMap(id => ["--with", id]), ...dry]),
  ];
  for (const step of steps) printStep(out, err, step);
  const notInTree = coreIdsOf(index.discovery).filter(e => !e.present).map(e => e.id);
  if (notInTree.length > 0) out(`note: Core ids with no source in this tree (not linked): ${notInTree.join(", ")}`);
  if (!opts.apply) {
    if (steps.some(s => !s.ok)) {
      reportPartial(err, steps);
      return 1;
    }
    out(`${BIN} install: dry-run complete. planned links are listed above; nothing changed.`);
    return 0;
  }
  const extra = opts.withIds.length ? ` + --with ${opts.withIds.join(", ")}` : "";
  return finishApply(repoRoot, { out, err }, `${BIN} install`, `shared + Core links${extra}`, steps);
}

// ---------- update ----------

function classify(ahead, behind) {
  if (ahead === 0 && behind === 0) return "up-to-date";
  if (ahead === 0 && behind > 0) return "behind";
  if (ahead > 0 && behind === 0) return "ahead";
  return "diverged";
}

// RPL-612: --ref 가 없을 때 기준 ref. 현재 브랜치의 upstream 이 origin/<같은 이름> 이고
// 그 이름이 통합 브랜치(dev|main|master)일 때만 그 ref 를 쓴다. 나머지는 기존 기본값 origin/master 를 유지한다.
// 추측으로 dev·main 을 고르지 않는다. 반환 reason 은 사람이 읽는 근거 한 줄이다.
const UPSTREAM_FOLLOW_NAMES = Object.freeze(["dev", "main", "master"]);
function defaultUpdateRef(repoRoot, branch) {
  const fallback = `origin/${DEFAULT_BRANCH}`;
  if (!branch || branch === "HEAD" || branch === "unknown") {
    return { ref: fallback, followUpstream: false, reason: `detached HEAD 라 기본값 ${fallback} 사용` };
  }
  const up = git(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (!up.ok || !up.out) {
    return { ref: fallback, followUpstream: false, reason: `upstream 없음 → 기본값 ${fallback} 사용` };
  }
  if (!up.out.startsWith("origin/")) {
    return { ref: fallback, followUpstream: false, reason: `origin이 아닌 원격 upstream(${up.out}) → 기본값 ${fallback} 사용` };
  }
  const name = up.out.slice("origin/".length);
  if (name !== branch) {
    return { ref: fallback, followUpstream: false, reason: `upstream 이름이 다름(${branch} → ${up.out}) → 기본값 ${fallback} 사용` };
  }
  if (!UPSTREAM_FOLLOW_NAMES.includes(name)) {
    return { ref: fallback, followUpstream: false, reason: `기능 브랜치(${name})는 upstream을 따르지 않음 → 기본값 ${fallback} 사용(--apply 는 --ref 명시 없이 거부됨)` };
  }
  return { ref: up.out, followUpstream: true, reason: `현재 브랜치 ${branch}의 upstream ${up.out} 사용` };
}

function cmdUpdate(repoRoot, env, args, { out, err }) {
  let apply = false;
  let forceWorktrees = false;
  let ref = null;
  let refGiven = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--apply") apply = true;
    else if (args[i] === "--force-worktrees") forceWorktrees = true; // 사람 전용: 에이전트는 붙이지 않는다
    else if (args[i] === "--ref") {
      ref = args[i + 1] ?? "";
      refGiven = true;
      i += 1;
    } else {
      err(`unknown argument: ${args[i]}`);
      out(`usage: ${BIN} update [--ref <ref>] [--apply] [--force-worktrees]`);
      return 2;
    }
  }
  if (refGiven && (!ref || ref.startsWith("-"))) {
    err("--ref requires a git ref");
    return 2;
  }
  const g = gitState(repoRoot);
  if (!g.isRepo) {
    err("update requires a git checkout of oh-my-ai");
    return 1;
  }
  let basis;
  let refFromUpstream = false;
  if (refGiven) {
    basis = "--ref 명시값 사용";
  } else {
    const picked = defaultUpdateRef(repoRoot, g.branch);
    ref = picked.ref;
    refFromUpstream = picked.followUpstream;
    basis = picked.reason;
  }
  const config = safeConfig(env);
  const policy = config.values?.["update.policy"] ?? "CHECK";
  const remote = ref.includes("/") ? ref.split("/")[0] : "origin";
  // git 오류에는 주소가 섞여 나온다. 실행에 쓴 주소를 먼저 보고 원문을 낼지 정한다(RPL-608, 문서 조회와 같은 규칙).
  const remoteUrl = git(repoRoot, ["remote", "get-url", remote]);
  const reason = r => redactGitError(r.err, remoteUrl.ok ? remoteUrl.out : "", r.status) || "unknown error";
  const fetched = git(repoRoot, ["fetch", "--quiet", remote]);
  if (!fetched.ok) {
    err(`fetch failed for remote "${remote}": ${reason(fetched)} (no changes made)`);
    return 1;
  }
  // RPL-612 후속: 원격에서 기준 브랜치가 삭제돼도 로컬 추적 ref(옛 기록)는 남는다. 그것으로 "최신"이라 말하지 않도록
  // 원격 존재를 먼저 확인한다. 기준이 <remote>/<branch> 형태일 때만 본다(SHA·태그·사용자 refspec 은 그대로 둔다).
  // 전체 --prune 은 쓰지 않는다(사용자의 다른 원격 추적 ref 를 지우지 않는다).
  if (ref.startsWith(`${remote}/`) && ref.length > remote.length + 1) {
    const branch = ref.slice(remote.length + 1);
    const listed = git(repoRoot, ["ls-remote", "--heads", remote, `refs/heads/${branch}`]);
    if (!listed.ok) {
      err(`확인 불가: 원격 ${remote}의 브랜치 ${branch}를 확인하지 못했습니다: ${reason(listed)} (no changes made)`);
      return 1;
    }
    const present = listed.out.split("\n").some(line => line.trim().endsWith(`\trefs/heads/${branch}`));
    if (!present) {
      err(`확인 불가: 원격 ${remote}에 브랜치 ${branch}가 없습니다(삭제됐을 수 있음). 옛 로컬 기록으로 비교하지 않습니다 (no changes made)`);
      return 1;
    }
  }
  const verify = git(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!verify.ok) {
    err(`ref not found: ${ref}`);
    return 1;
  }
  const counts = git(repoRoot, ["rev-list", "--left-right", "--count", `HEAD...${ref}`]);
  const [ahead, behind] = counts.out.split(/\s+/).map(Number);
  const state = classify(ahead, behind);
  const dirty = g.dirty;
  // 기본 브랜치가 아니면 --ref 가 그 브랜치를 명시할 때만 갱신한다 (실수로 feature 브랜치를 옮기지 않도록).
  const refBranch = ref.replace(/^origin\//, "");
  const nonDefaultBranch = g.branch !== DEFAULT_BRANCH;
  // upstream 자동 선택은 이름이 같은 통합 브랜치(dev|main|master)만 허용하므로 자기 자신을 추적하는 경우다.
  const branchAllowed = !nonDefaultBranch || (refGiven && refBranch === g.branch) || refFromUpstream;
  const otherDirty = otherDirtyWorktrees(repoRoot);

  out(`${BIN} update check`);
  out(`  local   ${g.branch} @ ${g.head}`);
  out(`  ref     ${ref} (fetched from ${remote})`);
  out(`  basis   ${basis}`);
  out(`  ahead ${ahead} · behind ${behind} · dirty ${dirty ? `yes (${g.dirtyFiles} files)` : "no"} → ${state}`);
  out(`  policy  update.policy=${policy} (새 세션의 자동 갱신: ${autoUpdateModeText(autoUpdateStatus({ env, channel: resolveUpdateChannel({ repoRoot, env }) }).mode)})`);
  if (nonDefaultBranch && !refFromUpstream) out(`  branch  ${g.branch} is not ${DEFAULT_BRANCH}; --apply needs --ref origin/${g.branch}`);
  if (otherDirty.length) {
    out(`  worktrees  ${otherDirty.length} other worktree(s) have uncommitted changes; --apply refuses unless --force-worktrees`);
  }

  if (!apply) {
    if (state === "behind") out(`  next    ${BIN} update --apply  (clean fast-forward only)`);
    return 0;
  }

  if (process.platform === "win32") {
    err("UNSUPPORTED: --apply runs render (sh) and doctor (bash). Use WSL on Windows Native.");
    return 1;
  }
  if (dirty) {
    err("refuse: working tree is dirty; commit or stash your changes yourself, then retry");
    return 1;
  }
  if (!branchAllowed) {
    err(`refuse: on non-default branch "${g.branch}"; pass --ref origin/${g.branch} to update it explicitly`);
    return 1;
  }
  if (otherDirty.length > 0) {
    if (!forceWorktrees) {
      err("refuse: other worktrees of this repository have uncommitted changes (another Writer may be active):");
      for (const wt of otherDirty) err(`  - ${wt.path}  branch=${wt.branch ?? "detached"}  changed=${wt.dirtyFiles}`);
      err("wait for them to finish or commit there; --force-worktrees is for a human operator only");
      return 1;
    }
    out(`warning: --force-worktrees set; proceeding past ${otherDirty.length} dirty worktree(s) (human override)`);
  }
  if (state === "diverged") {
    err("refuse: local and ref have diverged; resolve manually (no merge or rebase is done automatically)");
    return 1;
  }
  if (state === "behind") {
    // git 은 기본으로 무시된(ignored) 사용자 파일을 말없이 덮어쓴다. 겹치면 옮기지 않고 실패하게 한다.
    const ff = moveTo(repoRoot, ref, () => git(repoRoot, ["merge", "--ff-only", "--no-overwrite-ignore", ref]), process.env);
    if (!ff.ok) {
      err(`fast-forward failed: ${reason(ff)} (nothing applied)`);
      return 1;
    }
    out(`fast-forwarded to ${ref}`);
  } else {
    out(`nothing to fast-forward (state: ${state}); refreshing render, shared install and Core links`);
  }

  // 단계별 결과를 모두 모은 뒤 판정한다: render → shared → Core 링크(새 Core Skill 포함) → doctor.
  // shared 를 빼면 새 관리 훅이 기존 설정에 병합되지 않은 채 OK 가 나온다(RPL-150). 순서는 cmdInstallShared 와 같다.
  const render = spawnSync("sh", [path.join(repoRoot, "scripts", "render-instructions.sh")], { cwd: repoRoot, encoding: "utf8" });
  const renderStep = {
    label: "render",
    ok: render.status === 0,
    reasons: render.status === 0 ? [] : [`render failed (run make instructions manually): ${(render.stderr || "").trim()}`],
  };
  if (renderStep.ok) out("instructions re-rendered");
  const shared = runStep("shared", repoRoot, env, ["--install-shared"]);
  printStep(out, err, shared);
  const core = runStep("core-links", repoRoot, env, ["--install-core"]);
  printStep(out, err, core);
  const doctor = runStep("doctor", repoRoot, env, ["--doctor"]);
  printStep(out, err, doctor);
  const moved = state === "behind" ? "fast-forwarded" : "no fast-forward needed";
  return finishApply(repoRoot, { out, err }, "update --apply", `${moved}, render, shared, Core links, doctor`, [renderStep, shared, core, doctor]);
}

// ---------- config ----------

function cmdConfig(env, args, { out, err }) {
  const [sub, key, ...rest] = args;
  const file = configFilePath(env);
  const usage = () => {
    out(`usage: ${BIN} config list [--json]`);
    out(`       ${BIN} config get <key>`);
    out(`       ${BIN} config set <key> <value>`);
    out(`keys: ${Object.keys(CONFIG_KEYS).join(", ")}`);
    return 2;
  };
  let stored;
  const warnings = [];
  try {
    stored = readConfigFile(file, warnings);
    for (const w of warnings) err(`warn: ${w}`);
  } catch (error) {
    if (error instanceof ConfigError) {
      err(`config error: ${error.message} (${file})`);
      return 1;
    }
    throw error;
  }
  const eff = effectiveConfig(stored);

  if (sub === "list" && args.length <= 2 && (args.length === 1 || args[1] === "--json")) {
    if (args[1] === "--json") {
      out(JSON.stringify(Object.fromEntries(Object.entries(eff).map(([k, v]) => [k, v.value])), null, 2));
    } else {
      out(`file: ${file}`);
      for (const [k, v] of Object.entries(eff)) out(`${k} = ${JSON.stringify(v.value)} (${v.source})`);
    }
    return 0;
  }
  if (sub === "get" && key && rest.length === 0) {
    if (!CONFIG_KEYS[key]) {
      err(`unknown config key: ${key}`);
      return usage();
    }
    out(JSON.stringify(eff[key]?.value ?? null));
    return 0;
  }
  if (sub === "set" && key && rest.length === 1) {
    if (!CONFIG_KEYS[key]) {
      err(`unknown config key: ${key}`);
      return usage();
    }
    let value;
    try {
      value = parseInput(key, rest[0]);
    } catch (error) {
      err(`invalid value: ${error.message}`);
      return 2;
    }
    const next = { ...stored, [key]: value };
    try {
      writeConfigFile(file, next);
    } catch (error) {
      err(`config write failed: ${error.message} (file ${file})`);
      return 1;
    }
    out(`${key} = ${JSON.stringify(value)} (saved to ${file})`);
    return 0;
  }
  return usage();
}

// ---------- skills ----------

function cmdSkills(repoRoot, env, args, { out, err }) {
  let tier = "all";
  let json = false;
  for (const a of args) {
    if (a === "--core") tier = "core";
    else if (a === "--library") tier = "library";
    else if (a === "--all") tier = "all";
    else if (a === "--json") json = true;
    else {
      err(`unknown argument: ${a}`);
      out(`usage: ${BIN} skills [--core|--library|--all] [--json]`);
      return 2;
    }
  }
  const index = discoveryIndex(repoRoot);
  if (index.discovery.errors.length > 0) {
    for (const e of index.discovery.errors) err(`error: ${e}`);
    err("skill source tree has errors; fix them first (node scripts/lib/skill-discovery.mjs --check)");
    return 1;
  }
  const dirs = dirsFor(env);
  const roots = { claude: path.join(dirs.claude, "skills"), codex: path.join(dirs.agentSkills, "skills") };
  const rows = [];
  const seen = new Set();
  for (const skill of index.discovery.skills) {
    const id = skill.name;
    seen.add(id);
    const meta = readSkillMeta(skill.skillFile);
    rows.push({
      id,
      tier: skill.tier,
      provenance: meta.source,
      source_path: skill.relPath,
      explicit_only: meta.explicitOnly,
      exposure: Object.fromEntries(["claude", "codex"].map(r => [
        r,
        linkState(path.join(roots[r], id), id, skill.dir, repoRoot),
      ])),
    });
  }
  for (const { id, present } of coreIdsOf(index.discovery)) {
    if (present || seen.has(id)) continue;
    rows.push({
      id,
      tier: "core",
      provenance: "unknown",
      source_path: null,
      explicit_only: false,
      exposure: { claude: "missing-source", codex: "missing-source" },
    });
  }
  rows.sort((a, b) => (a.tier === b.tier ? a.id.localeCompare(b.id) : a.tier === "core" ? -1 : 1));
  const shown = rows.filter(r => tier === "all" || r.tier === tier);

  if (json) {
    out(JSON.stringify(shown, null, 2));
    return 0;
  }
  out(`${BIN} skills (${tier}) — ${shown.length} shown`);
  out(`${"ID".padEnd(30)} ${"TIER".padEnd(8)} ${"SOURCE".padEnd(12)} ${"MODE".padEnd(10)} ${"CLAUDE".padEnd(16)} CODEX`);
  for (const r of shown) {
    out(`${r.id.padEnd(30)} ${r.tier.padEnd(8)} ${String(r.provenance).padEnd(12)} ${(r.explicit_only ? "explicit" : "auto").padEnd(10)} ${r.exposure.claude.padEnd(16)} ${r.exposure.codex}`);
  }
  out("Tier: skills/core/ > skills/library/ > metadata.tier > TRANSITIONAL_CORE_IDS (scripts/lib/skill-discovery.mjs). Exposure = link state in each runtime's skills dir.");
  return 0;
}

// ---------- models ----------

function modelPolicyScript(repoRoot) {
  const file = path.join(repoRoot, "scripts", MODEL_POLICY_SCRIPT);
  return fs.existsSync(file) ? file : null;
}

// status 한 줄용 요약. 스크립트 status 는 describeActivePolicy() JSON 을 항상 출력하고, 검증 실패면 exit 1 이다.
// 그래서 exit 코드가 아니라 JSON 내용으로 판단한다.
//  - policy_version: 활성 정책 버전 (정책이 로드된 경우에만 있음)
//  - status: 검증 결과 (VALID | POLICY_MISSING | POLICY_INVALID | POLICY_NOT_APPROVED). 승인 판정에 쓰지 않는다.
//  - policy_status: 파일 자체의 승인 상태 (ACTIVE | DRAFT*). 있으면 그대로 쓴다 (approval_source: reported).
//  - approved_by / approved_at: 스크립트가 준 값만 그대로 표시한다. 마스킹·노출 여부는 스크립트 몫이다
//    (기본 마스킹, --show-approver 시 전체).
//  - policy_status 가 없는 구버전 #227 이면 기존처럼 status 로 추론하고 approval_source: inferred 로 표시한다.
function modelPolicySummary(repoRoot, env) {
  const script = modelPolicyScript(repoRoot);
  if (!script) return { state: "not available" };
  // 파사드 요약은 항상 기본(마스킹) 출력만 쓴다. --show-approver 는 `models status` passthrough 로만 전달된다.
  const r = spawnSync(process.execPath, [script, "status"], {
    cwd: repoRoot,
    env: setupEnv(env),
    encoding: "utf8",
  });
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { state: "not configured", validation: "UNREADABLE" };
  }
  if (!parsed.policy_version) return { state: "not configured", validation: parsed.status ?? "unknown" };
  const validation = parsed.status ?? "unknown";
  const reported = typeof parsed.policy_status === "string" && parsed.policy_status.length > 0;
  const approval = reported
    ? parsed.policy_status
    : validation === "VALID" ? "ACTIVE" : validation === "POLICY_NOT_APPROVED" ? "NOT ACTIVE" : "unknown";
  return {
    state: "configured",
    version: parsed.policy_version,
    approval,
    approval_source: reported ? "reported" : "inferred",
    approved_by: parsed.approved_by ?? null,
    approved_at: parsed.approved_at ?? null,
    validation,
  };
}

function modelPolicyLine(summary) {
  if (summary.state === "configured") {
    const approval = summary.approval_source === "inferred" ? `${summary.approval} (inferred)` : summary.approval;
    const approver = summary.approved_by ? ` · approved_by ${summary.approved_by}` : "";
    return `${summary.version} · ${approval}${approver} · validation ${summary.validation}`;
  }
  if (summary.state === "not available") return "not available (requires #227)";
  return summary.validation === "POLICY_MISSING" || !summary.validation ? "not configured" : `not configured (${summary.validation})`;
}

function cmdModels(repoRoot, env, args, { out, err }) {
  const [sub, ...rest] = args;
  const spec = sub === undefined ? undefined : MODEL_SUBCOMMANDS[sub];
  if (!spec) {
    err(`usage: ${BIN} models <${Object.keys(MODEL_SUBCOMMANDS).join("|")}> [args]`);
    return 2;
  }
  const script = modelPolicyScript(repoRoot);
  if (!script) {
    if (spec.mutating) {
      err(MODEL_POLICY_ABSENT);
      return 2;
    }
    out(MODEL_POLICY_ABSENT);
    return 0;
  }
  if (spec.mutating && !rest.includes("--apply")) {
    err(`${BIN} models ${sub} changes the active policy: add --apply to run it`);
    return 2;
  }
  if (spec.needsFile && !rest.some(a => !a.startsWith("--"))) {
    err(`usage: ${BIN} models ${sub} <file>`);
    return 2;
  }
  // --show-approver 는 status 전용 passthrough 다 (승인자 전체 표시는 스크립트가 결정한다).
  if (rest.includes("--show-approver") && sub !== "status") {
    err(`${BIN} models ${sub} does not accept --show-approver (status only)`);
    return 2;
  }
  // --apply 는 이 파사드의 승인 게이트다. 스크립트는 값 없는 플래그를 usage 오류(exit 2)로 거부하므로 넘기지 않는다.
  const passthrough = rest.filter(a => a !== "--apply");
  // 정책 판단은 스크립트 몫이다. 나머지 인자는 가공 없이 그대로 넘긴다.
  const r = spawnSync(process.execPath, [script, sub, ...passthrough], {
    cwd: repoRoot,
    env: setupEnv(env),
    stdio: "inherit",
  });
  return r.status ?? 1;
}

// ---------- help ----------

function cmdHelp({ out }) {
  out(`usage: ${BIN} <command> [options]   (${ALIAS} is a compatibility alias of the same entry)`);
  out("");
  out("  version [--version]          VERSION + git SHA (+dirty)");
  out("  status [--json]              한 화면 요약 (읽기 전용)");
  out("  doctor [--strict]            setup.sh --doctor / --doctor-dev-main-flow 위임 + 수정 안내");
  out("  install [--profile N] [--dev-main-flow [--with-handoff] [--with-record-sync] [--with-spec]] [--with <id>]... [--apply]");
  out("                               기본 dry-run. --apply: shared + Core 링크(claude/codex). Library는 --with <id>로만 추가. 기존 파일 보존, 실패는 PARTIAL + exit 1");
  out("  update [--ref REF] [--apply] [--force-worktrees]  fetch 후 비교 (기본: 현재 브랜치 upstream이 dev/main/master면 그 ref, 아니면 origin/master). --apply: clean fast-forward → render → shared(훅 포함) → Core 링크 → doctor");
  out("  config list|get|set         ~/.config/oh-my-ai/config.json (update.policy, context.inject, context.preload)");
  out("  skills [--core|--library|--all] [--json]   Skill 목록, 출처, explicit-only, 노출 상태");
  out("  models status|validate|diff|check|default|apply|rollback   model policy (scripts/model-policy.mjs 위임, 없으면 not available). apply/rollback은 --apply 필요. status --show-approver: 승인자 전체 표시(passthrough)");
  out("  knowledge init|manifest|check <docs-repo> [--apply]   docs 레포 지식 구조(4칸·머리말·knowledge-manifest.json). init/manifest 기본 dry-run");
  out("  pr-finish --repo <o/r> --pr <n> --sha <40-hex> [--dry-run] [--json]   CI 완료를 기다린 뒤 검수 SHA에 고정해 rebase merge (--dry-run은 대기만)");
  out("  knowledge resolve [--topic \"text\"] [--repos a,b] [--sort relevance] [--include-draft] [--no-partial] [--types ...] [--offline] [--root <dir>] [--format json|text]   작업 주제의 현재 유효 docs 문서 선택 (ADR-0009)");
  out("  knowledge show <문서 id> [--repos a,b] [--types ...] [--offset N] [--include-draft] [--no-partial] [--offline] [--root <dir>] [--format json|text]   현재 판정된 문서 본문을 고정 커밋에서 읽는다. 긴 본문은 --offset 으로 이어 읽는다 (RPL-608)");
  out("  devai status [--json]        devai 공개 주소 3곳(웹·로그인 연결 서버·MCP) 응답 확인 (읽기 전용, GET만). 응답함은 로그인 성공이 아님. 종료 0=모두 응답, 1=아님, 2=잘못된 인자");
  out("  help                         이 도움말 (--help, -h 동일)");
  out("");
  out("내부 명령 (hook, context-checkpoint, work-start, jira-ticket, work-view)은 기존과 동일하게 동작합니다.");
  out("자세한 내용: docs/harness/cli.md");
  return 0;
}
