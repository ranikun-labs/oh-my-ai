import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * 로컬 세션 시작 시 oh-my-ai 체크아웃을 안전하게 최신화한다.
 *
 * 조건을 모두 만족할 때만 `git fetch` + `git merge --ff-only @{u}`를 실행한다.
 * 실패·타임아웃·오프라인은 모두 조용히 건너뛰고 세션을 막지 않는다.
 * 적용된 경우에만 한 줄 안내 메시지를 돌려준다.
 */
export const AUTO_UPDATE_ENV = "OH_MY_AI_AUTO_UPDATE";
export const AUTO_UPDATE_THROTTLE_MS = 6 * 60 * 60 * 1000;
export const AUTO_UPDATE_GIT_TIMEOUT_MS = 3000;

const STAMP_FILE = "auto-update-last-attempt";
const CI_ENV_NAMES = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "JENKINS_URL"];
const IN_PROGRESS_GIT_PATHS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
];
const INHERITED_GIT_REPO_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

const NONE = Object.freeze({ applied: false, message: "" });

/**
 * @param {{env?: Record<string,string|undefined>, now?: number, gitTimeoutMs?: number}} [options]
 * @returns {{applied: boolean, message: string}}
 */
export function runSessionStartAutoUpdate({
  env = process.env,
  now = Date.now(),
  gitTimeoutMs = AUTO_UPDATE_GIT_TIMEOUT_MS,
} = {}) {
  try {
    return attemptAutoUpdate(env, now, gitTimeoutMs);
  } catch {
    return NONE;
  }
}

function attemptAutoUpdate(env, now, timeoutMs) {
  if (env[AUTO_UPDATE_ENV] !== "1") return NONE;
  if (CI_ENV_NAMES.some((name) => env[name])) return NONE;

  const home = env.HOME || os.homedir();
  const stateDir = path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "oh-my-ai");
  if (!ensureWritableDir(stateDir)) return NONE;

  const stampPath = path.join(stateDir, STAMP_FILE);
  const last = readStamp(stampPath);
  if (last !== null) {
    const elapsed = now - last;
    if (elapsed >= 0 && elapsed < AUTO_UPDATE_THROTTLE_MS) return NONE;
  }

  const repo = resolveRepo(home, env, timeoutMs);
  if (!repo || !isEligible(repo, env, timeoutMs)) return NONE;

  // 시도 자체를 기록해 오프라인·실패 상태에서 매 세션 fetch하지 않게 한다.
  if (!writeStamp(stampPath, now)) return NONE;

  const before = git(repo, ["rev-parse", "HEAD"], env, timeoutMs);
  const fetched = git(repo, ["fetch", "--quiet", "--no-tags", "origin"], env, timeoutMs);
  if (!fetched.ok) return NONE;
  const merged = git(repo, ["merge", "--ff-only", "--quiet", "@{u}"], env, timeoutMs);
  if (!merged.ok) return NONE;
  const after = git(repo, ["rev-parse", "HEAD"], env, timeoutMs);
  if (!before.ok || !after.ok || before.stdout === after.stdout) return NONE;

  const from = before.stdout.slice(0, 7);
  const to = after.stdout.slice(0, 7);
  return {
    applied: true,
    message: `oh-my-ai updated ${from}→${to}; re-run make install-dev-main-flow if new skills were added`,
  };
}

function resolveRepo(home, env, timeoutMs) {
  const link = path.join(home, ".claude", "CLAUDE.md");
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    const repo = path.dirname(path.dirname(fs.realpathSync(link)));
    const top = git(repo, ["rev-parse", "--show-toplevel"], env, timeoutMs);
    if (!top.ok || fs.realpathSync(top.stdout) !== fs.realpathSync(repo)) return null;
    return fs.realpathSync(repo);
  } catch {
    return null;
  }
}

function isEligible(repo, env, timeoutMs) {
  // 기본 브랜치(origin/HEAD)에서, 그 브랜치의 origin 추적 상태로만 동작한다.
  const branch = git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"], env, timeoutMs);
  const originHead = git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], env, timeoutMs);
  if (!branch.ok || !originHead.ok) return false;
  if (originHead.stdout !== `origin/${branch.stdout}`) return false;

  const upstream = git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], env, timeoutMs);
  if (!upstream.ok || upstream.stdout !== `origin/${branch.stdout}`) return false;

  const status = git(repo, ["status", "--porcelain", "--untracked-files=normal"], env, timeoutMs);
  if (!status.ok || status.stdout !== "") return false;

  for (const name of IN_PROGRESS_GIT_PATHS) {
    const gitPath = git(repo, ["rev-parse", "--git-path", name], env, timeoutMs);
    if (!gitPath.ok || fs.existsSync(path.resolve(repo, gitPath.stdout))) return false;
  }
  return true;
}

function git(cwd, args, env, timeoutMs) {
  const childEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  if (!childEnv.GIT_SSH_COMMAND) childEnv.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  for (const name of INHERITED_GIT_REPO_ENV) delete childEnv[name];
  const result = spawnSync("git", args, {
    cwd,
    env: childEnv,
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: !result.error && result.status === 0, stdout: (result.stdout || "").trim() };
}

function ensureWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function readStamp(stampPath) {
  try {
    const value = Number(fs.readFileSync(stampPath, "utf8").trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function writeStamp(stampPath, now) {
  try {
    fs.writeFileSync(stampPath, `${now}\n`);
    return true;
  } catch {
    return false;
  }
}
