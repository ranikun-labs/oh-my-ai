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

// 이 체크아웃이 oh-my-ai 자신인지 식별한다. ~/.claude/CLAUDE.md 링크는 임의 저장소를 가리킬 수 있으므로
// 링크 위치만으로는 대상을 정하지 않는다. 세 조건을 모두 만족해야 한다.
//   1) 링크 대상이 <repo>/claude/CLAUDE.md 이고, 그 저장소의 최상위가 <repo> 자신이다.
//   2) 저장소 루트 마커 파일이 모두 있다 (1차 조건: 파일 이름만 같은 저장소를 걸러낸다).
//   3) origin 원격 주소를 정규화한 값이 CANONICAL_REMOTE 와 같다 (2차 조건: 마커가 우연히 같은 포크·복제본을 걸러낸다).
const IDENTITY_MARKERS = ["setup.sh", "scripts/oh-my-ai.mjs", "instructions/harness.md"];
export const CANONICAL_REMOTE = "github.com/ranikun-labs/oh-my-ai";

/**
 * 원격 주소를 `host/owner/repo` 형태로 정규화한다.
 * 스킴, 사용자 정보(토큰 포함), 포트, 끝의 `/`와 `.git`을 제거한다. scp 형식(git@host:owner/repo)도 같은 형태로 본다.
 * GitHub 소유자·저장소 이름은 대소문자를 구분하지 않으므로 소문자로 맞춘다. 해석할 수 없으면 빈 문자열.
 */
export function normalizeRemoteUrl(raw) {
  let value = String(raw ?? "").trim();
  if (!value) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    value = value.replace(/^[^/]*@/, "");
    value = value.replace(/^([^/:]+):\d+(?=\/)/, "$1");
  } else {
    // scp 형식: [user@]host:path
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(value);
    if (!scp) return "";
    value = `${scp[1]}/${scp[2]}`;
  }
  return value.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
}

function hasCanonicalOrigin(repo, env, timeoutMs) {
  // 치환(insteadOf)을 거치지 않은 설정값을 본다. 실제 fetch 주소가 아니라 이 체크아웃이 표시하는 원격 주소로 판단한다.
  const origin = git(repo, ["config", "--get", "remote.origin.url"], env, timeoutMs);
  return origin.ok && normalizeRemoteUrl(origin.stdout) === CANONICAL_REMOTE;
}

function resolveRepo(home, env, timeoutMs) {
  const link = path.join(home, ".claude", "CLAUDE.md");
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    const target = fs.realpathSync(link);
    const repo = path.dirname(path.dirname(target));
    if (path.join(repo, "claude", "CLAUDE.md") !== target) return null;
    const top = git(repo, ["rev-parse", "--show-toplevel"], env, timeoutMs);
    if (!top.ok || fs.realpathSync(top.stdout) !== fs.realpathSync(repo)) return null;
    if (!IDENTITY_MARKERS.every((marker) => fs.existsSync(path.join(repo, marker)))) return null;
    if (!hasCanonicalOrigin(repo, env, timeoutMs)) return null;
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
