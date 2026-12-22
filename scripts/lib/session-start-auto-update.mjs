import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * 로컬 세션 시작 시 oh-my-ai 체크아웃을 안전하게 최신화한다.
 *
 * 두 경로가 있다. 둘 다 opt-in(OH_MY_AI_AUTO_UPDATE=1)에서만 동작한다.
 *  - 브랜치 경로(기존): 기본 브랜치를 체크아웃한 로컬 설치. `git fetch` + `git merge --ff-only @{u}`.
 *  - detached 관리 체크아웃 경로(Cloud 개인 환경): HEAD가 분리(detached)된 체크아웃. 작업 트리가 깨끗하고
 *    하네스가 관리한다고 기록된 HEAD(managed-head, recordManagedHead 참고)와 현재 HEAD가 같고, 작업 트리가 깨끗하며
 *    HEAD가 원격 master의 조상일 때만 `git checkout --detach origin/master`로 옮긴다(fast-forward와 같은 의미).
 *    사람이 다른 SHA로 고정했거나 기록이 없으면 옮기지 않는다.
 *    갱신 후에는 설치 명령을 백그라운드로 다시 실행한다(아래 runSetupInstall 참고).
 * 실패·타임아웃·오프라인은 모두 조용히 건너뛰고 세션을 막지 않는다.
 * 적용된 경우와, 켜 두었는데 체크아웃 상태 때문에 건너뛴 경우(skipNotice, 같은 이유는 하루 1회)에 한 줄 안내 메시지를 돌려준다.
 */
export const AUTO_UPDATE_ENV = "OH_MY_AI_AUTO_UPDATE";
export const AUTO_UPDATE_THROTTLE_MS = 6 * 60 * 60 * 1000;
export const AUTO_UPDATE_GIT_TIMEOUT_MS = 3000;
export const AUTO_UPDATE_TARGET_BRANCH = "master";
export const AUTO_UPDATE_INSTALL_LOG = "auto-update-install.log";

const STAMP_FILE = "auto-update-last-attempt";
// 상태 파일 한 개(JSON)가 체크아웃 SHA·설치 SHA·설치 상태를 구분해 담는다. 잠금은 동시 갱신·설치를 한 번에 하나로 막는다.
const STATE_FILE = "auto-update-state.json";
const LOCK_FILE = "auto-update.lock";
// 건너뛴 이유별 마지막 안내 시각(JSON). 갱신 판단에는 쓰지 않는다.
const SKIP_NOTICE_FILE = "auto-update-skip-notice";
const SKIP_NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;
// 안내용 git 호출 전체의 상한. SessionStart 훅 제한(5초)을 안내 때문에 넘기지 않게 한다.
const SKIP_NOTICE_BUDGET_MS = 1000;
// origin/HEAD 가 없어 기본 브랜치를 알 수 없을 때만 쓴다. 이 이름이 아니면 의도한 작업 브랜치로 보고 알리지 않는다.
const DEFAULT_BRANCH_NAMES = ["main", "master", "dev"];
const LOCK_STALE_MS = 30 * 60 * 1000;
const RUNNING_STALE_MS = 30 * 60 * 1000;
// 같은 SHA 에서 설치가 이만큼 실패하면(최초 1회 + 바로 재시도 1회) 그 뒤 재시도는 6시간 제한을 따른다.
const MAX_IMMEDIATE_FAILURES = 2;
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
 * `canonicalOrigin` 은 정식 원격 주소다. 기본값은 oh-my-ai 정식 저장소이며, 픽스처가 로컬 bare 저장소로 대체할 때만 바꾼다.
 * 세션 훅은 이 옵션을 넘기지 않는다.
 *
 * @param {{env?: Record<string,string|undefined>, now?: number, gitTimeoutMs?: number, canonicalOrigin?: string,
 *   targetBranch?: string, runInstall?: (ctx: {repo: string, env: Record<string,string|undefined>, steps: string[], logPath: string}) => string}} [options]
 *   `targetBranch` 는 detached 경로가 따라갈 원격 브랜치(기본 master). `runInstall` 은 테스트가 설치 실행을 대체할 때만 넘긴다.
 * @returns {{applied: boolean, message: string}}
 */
export function runSessionStartAutoUpdate({
  env = process.env,
  now = Date.now(),
  gitTimeoutMs = AUTO_UPDATE_GIT_TIMEOUT_MS,
  canonicalOrigin = CANONICAL_ORIGIN,
  targetBranch = AUTO_UPDATE_TARGET_BRANCH,
  runInstall = runSetupInstall,
} = {}) {
  try {
    return attemptAutoUpdate(env, now, gitTimeoutMs, canonicalOrigin, targetBranch, runInstall);
  } catch {
    return NONE;
  }
}

function attemptAutoUpdate(env, now, timeoutMs, canonicalOrigin, targetBranch, runInstall) {
  if (env[AUTO_UPDATE_ENV] !== "1") return NONE;
  if (CI_ENV_NAMES.some((name) => env[name])) return NONE;

  const home = env.HOME || os.homedir();
  const stateDir = stateDirFor(env, home);
  if (!ensureWritableDir(stateDir)) return NONE;

  const stampPath = path.join(stateDir, STAMP_FILE);
  const state = readState(stateDir);
  const last = readStamp(stampPath);
  const throttled = last !== null && now - last >= 0 && now - last < AUTO_UPDATE_THROTTLE_MS;
  // 설치가 아직 확정되지 않았으면(실패·불명확·중단) 6시간 제한과 무관하게 재시도 경로로 간다. 반복 실패는 아래에서 따로 막는다.
  if (throttled && !installNeeded(state, now)) return statusNote(state);

  const target = resolveRepo(home, env, timeoutMs, canonicalOrigin);
  if (!target) return NONE;
  const repo = target.dir;
  const branch = eligibleBranch(repo, env, timeoutMs);
  const detached = branch === "" && eligibleDetached(repo, env, timeoutMs);
  if (!branch && !detached) return note(skipNotice({ repo, env, timeoutMs, stateDir, state, now }));
  if (!branch && !detached) return NONE;

  // 사용자가 풀어야 하는 충돌처럼 같은 SHA 에서 계속 실패하는 설치를 세션마다 되풀이하지 않는다(RPL-481). 실패는 계속 알린다.
  if (detached && throttled && state?.install_status === "failed" && failedAttempts(state) >= MAX_IMMEDIATE_FAILURES) {
    const pinned = git(repo, ["rev-parse", "HEAD"], env, timeoutMs);
    return pinned.ok && pinned.stdout === state.checkout_sha ? statusNote(state) : NONE;
  }

  // 시도 자체를 기록해 오프라인·실패 상태에서 매 세션 fetch하지 않게 한다.
  if (!writeStamp(stampPath, now)) return NONE;

  if (detached) return updateDetached({ repo, target, env, timeoutMs, targetBranch, stateDir, runInstall, now });

  const before = git(repo, ["rev-parse", "HEAD"], env, timeoutMs);
  // 정체성을 확인한 바로 그 주소(target.fetchUrl)로 fetch한다. "origin" 이름으로 다시 풀면 확인한 값과 달라질 수 있다.
  // 받는 범위는 갱신 대상 브랜치 하나뿐이다. 와일드카드(+refs/heads/*)로 받으면 single-branch 설정을 무시하고
  // 다른 브랜치 추적 ref(origin/*)를 덮어쓰므로, 대상 ref 하나만 명시한다.
  const fetched = git(repo, ["fetch", "--quiet", "--no-tags", target.fetchUrl, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], env, timeoutMs);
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

// detached 관리 체크아웃 경로. 호출 전에 정체성(resolveRepo)과 stamp 확인이 끝나 있어야 한다.
// 관리 대상 판정: 상태 파일의 checkout_sha 가 현재 HEAD와 같아야 한다(setup 이 record-managed-head 로 기록). 기록이 없거나 다르면 아무것도 하지 않는다.
// 설치 성공은 설치 프로세스가 끝나 finishInstall 이 기록한 뒤에만 인정한다. 체크아웃 갱신은 설치 성공의 증거가 아니다.
function updateDetached({ repo, target, env, timeoutMs, targetBranch, stateDir, runInstall, now }) {
  const ref = `refs/remotes/origin/${targetBranch}`;
  const before = git(repo, ["rev-parse", "HEAD"], env, timeoutMs);
  const state = readState(stateDir);
  if (!before.ok || !state || state.checkout_sha !== before.stdout) return NONE;

  // 갱신·설치는 한 번에 하나만. 설치가 분리 프로세스로 넘어가지 않았을 때만 여기서 잠금을 푼다.
  const lock = acquireLock(stateDir, now);
  if (lock === "busy") return note("다른 세션이 oh-my-ai 설치·갱신 중이다. 최신 안전장치 적용 미확정");
  if (lock !== true) return NONE;
  let handedOff = false;
  try {
    if (!workingTreeIdle(repo, env, timeoutMs)) return NONE;
    let current = before.stdout;
    let moved = false;
    // 정체성을 확인한 주소(target.fetchUrl)로 대상 ref 하나만 받는다(브랜치 경로와 같은 이유).
    // 네트워크가 실패해도 설치 재시도는 로컬로 진행한다.
    const fetched = git(repo, ["fetch", "--quiet", "--no-tags", target.fetchUrl, `+refs/heads/${targetBranch}:${ref}`], env, timeoutMs);
    if (fetched.ok) {
      const remote = git(repo, ["rev-parse", "--verify", "--quiet", ref], env, timeoutMs);
      // HEAD가 원격 tip의 조상이어야만 옮긴다. 로컬 커밋이 있으면(분기) 여기서 멈춘다.
      const ancestor = remote.ok ? git(repo, ["merge-base", "--is-ancestor", before.stdout, remote.stdout], env, timeoutMs) : null;
      if (remote.ok && ancestor.ok && workingTreeIdle(repo, env, timeoutMs)) {
        const moveResult = git(repo, ["checkout", "--detach", "--quiet", remote.stdout], env, timeoutMs);
        const after = git(repo, ["rev-parse", "HEAD"], env, timeoutMs);
        if (moveResult.ok && after.ok && after.stdout !== before.stdout) {
          current = after.stdout;
          moved = true;
        }
      }
    }
    // HEAD가 그대로이고 설치도 확정돼 있으면 할 일이 없다. 설치가 실패·불명확했다면 HEAD가 최신이어도 다시 설치한다.
    if (!moved && !installNeeded(state, now)) return NONE;

    const steps = INSTALL_STEPS;
    const logPath = path.join(stateDir, AUTO_UPDATE_INSTALL_LOG);
    const outcome = startInstall({ repo, env, steps, logPath, stateDir, sha: current, previous: state, runInstall, now });
    handedOff = outcome.started;
    const head = moved
      ? `oh-my-ai updated ${before.stdout.slice(0, 7)}→${current.slice(0, 7)}`
      : `oh-my-ai 설치 재시도 (${current.slice(0, 7)})`;
    if (!outcome.started) {
      return { applied: moved, message: `${head}; 설치 시작 실패(failed), 최신 안전장치 미적용 — 이후 세션에 재시도 (log: ${logPath}); session not blocked` };
    }
    return { applied: moved, message: `${head}; ${outcome.note} (설치 진행 중, 최신 안전장치 적용 미확정; log: ${logPath}); session not blocked` };
  } finally {
    if (!handedOff) releaseLock(stateDir);
  }
}

// 갱신 조건에 막혀 건너뛴 이유와 조치를 한 줄로 만든다. 알릴 것이 없으면 "". 체크아웃은 읽기만 한다.
// 파일 이름·경로·원격 주소는 넣지 않고 개수만 적는다. 상태를 확인하지 못하면 추측하지 않고 조용히 넘어간다.
function skipNotice({ repo, env, timeoutMs, stateDir, state, now }) {
  const reasons = skipReasons(repo, env, timeoutMs, state);
  if (reasons.length === 0) return "";

  const noticePath = path.join(stateDir, SKIP_NOTICE_FILE);
  let shown = {};
  try {
    shown = JSON.parse(fs.readFileSync(noticePath, "utf8")) ?? {};
  } catch {
    // 기록이 없거나 깨졌으면 처음 알리는 것으로 본다.
  }
  const recentlyShown = ({ id }) => now - shown[id] >= 0 && now - shown[id] < SKIP_NOTICE_INTERVAL_MS;
  if (reasons.every(recentlyShown)) return "";
  try {
    fs.writeFileSync(noticePath, `${JSON.stringify({ ...shown, ...Object.fromEntries(reasons.map(({ id }) => [id, now])) })}\n`);
  } catch {
    // 기록하지 못하면 다음 세션에 다시 알릴 뿐, 세션 시작은 막지 않는다.
  }
  return `oh-my-ai 자동 갱신 건너뜀: ${reasons.map(({ text }) => text).join(", ")}. 설치 저장소에서 모두 해결해야 갱신을 다시 시도한다`;
}

function skipReasons(repo, env, timeoutMs, state) {
  const deadline = Date.now() + Math.min(timeoutMs, SKIP_NOTICE_BUDGET_MS);
  const run = (args) => git(repo, args, env, Math.max(1, deadline - Date.now()));

  const reasons = [];

  // 알릴 대상인지 먼저 가리고, 대상일 때만 작업 트리를 읽는다.
  const head = run(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = head.ok ? head.stdout : "";
  if (!branch) {
    // 1 = detached. 사람이 고정한 HEAD는 원래 갱신 대상이 아니므로 알리지 않는다.
    if (head.status !== 1 || !state) return [];
    const oid = run(["rev-parse", "HEAD"]);
    if (!oid.ok || state.checkout_sha !== oid.stdout) return [];
  } else {
    const originHead = run(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    if (originHead.ok) {
      if (originHead.stdout !== `origin/${branch}`) return [];
    } else {
      // 1 = origin/HEAD 없음. 시간 초과 등 다른 실패는 원인을 단정하지 않는다.
      if (originHead.status !== 1 || !DEFAULT_BRANCH_NAMES.includes(branch)) return [];
      reasons.push({ id: "origin-head", text: "원격 기본 브랜치 정보 없음(git remote set-head origin -a 실행 후 현재 브랜치가 그 기본 브랜치인지 확인)" });
    }
  }

  // 안내만을 위한 조회이므로 index 를 새로 쓰지 않고, 저장소 설정의 fsmonitor 도 쓰지 않는다.
  const status = run(["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"]);
  if (!status.ok) return [];
  const lines = status.stdout.split("\n");
  const header = (name) => lines.find((line) => line.startsWith(`# branch.${name} `))?.slice(`# branch.${name} `.length);
  // branch.ab 는 추적 ref 가 실제로 있을 때만 나온다.
  if (branch && (header("upstream") !== `origin/${branch}` || header("ab") === undefined)) {
    // 그대로 복사해 실행할 명령이므로 셸이 해석할 문자가 든 이름은 넣지 않는다.
    const name = /^[\w./-]+$/.test(branch) ? branch : "<현재 브랜치>";
    reasons.push({ id: "upstream", text: `추적 브랜치가 원격의 같은 브랜치가 아님(git branch -u origin/${name} 실행)` });
  }

  const entries = lines.filter((line) => line && !line.startsWith("# "));
  const untracked = entries.filter((line) => line.startsWith("? ")).length;
  const changed = entries.length - untracked;
  if (untracked > 0) reasons.push({ id: "untracked", text: `추적 안 된 항목 ${untracked}개(확인 후 저장소 밖으로 옮기기)` });
  if (changed > 0) reasons.push({ id: "changed", text: `커밋 안 된 변경 ${changed}개(확인 후 필요한 내용을 저장소 밖에 보관하고 되돌리기)` });

  const gitPaths = run(["rev-parse", ...IN_PROGRESS_GIT_PATHS.flatMap((name) => ["--git-path", name])]);
  if (gitPaths.ok && gitPaths.stdout.split("\n").some((gitPath) => fs.existsSync(path.resolve(repo, gitPath)))) {
    reasons.push({ id: "in-progress", text: "진행 중인 병합·리베이스 등이 있음(확인 후 필요한 내용을 저장소 밖에 보관하고 취소하기)" });
  }
  return reasons;
}

// 설치 대상. 기존 Makefile 타깃만 쓴다(make install-shared 는 instructions 재생성을 포함한다).
// install-dev-main-flow 는 넣지 않는다. install-shared 가 같은 Skill 을 Codex 에도 연결하며, 그 명령은 사용자 Skill 과
// 이름만 겹쳐도 실패로 끝나 설치 전체가 failed 로 남고 세션마다 재설치한다(RPL-481).
const INSTALL_STEPS = ["install-shared"];

// 상태를 "설치 진행 중(running)"으로 먼저 남기고 설치를 분리 프로세스로 넘긴다. 실행이 안 되면 failed 로 남긴다.
// previous 의 installed_sha 는 그대로 둔다(이전 정상 설치 기록 보존).
function startInstall({ repo, env, steps, logPath, stateDir, sha, previous, runInstall, now }) {
  const running = {
    checkout_sha: sha,
    installed_sha: previous.installed_sha ?? null,
    install_status: "running",
    steps: steps.join(" + "),
    started_at: iso(now),
    finished_at: null,
    exit_code: null,
    log_path: logPath,
    runtime_loaded: "unknown",
    failed_attempts: previous.checkout_sha === sha ? failedAttempts(previous) : 0,
  };
  if (!writeState(stateDir, running)) return { started: false, note: "" };
  let outcome = null;
  try {
    outcome = runInstall({ repo, env, steps, logPath, sha });
  } catch {
    outcome = null;
  }
  const started = Boolean(outcome && outcome.started);
  if (!started) writeState(stateDir, { ...running, install_status: "failed", failed_attempts: running.failed_attempts + 1, finished_at: iso(now), exit_code: null });
  return { started, note: started ? outcome.note : "" };
}

/**
 * 설치 프로세스가 끝났을 때 호출한다(설치 스크립트의 마지막 단계, CLI `finish-install`).
 * 종료 코드 0이고 검증(verified)도 통과했을 때만 succeeded 로 올리고 installed_sha 를 체크아웃 SHA로 맞춘다.
 * 종료 코드가 0이어도 검증이 실패했으면(설치 중 HEAD 변경·작업 트리 dirty) unknown 으로 둔다: 어느 트리에서 돌았는지 모르므로 성공이 아니다.
 * 실패하면 failed 로 두고 이전 installed_sha 를 그대로 둔다.
 * 체크아웃 SHA가 상태와 다르면(다른 갱신이 이미 덮어씀) 아무것도 바꾸지 않는다.
 * @returns {boolean} 설치가 성공으로 기록됐으면 true
 */
export function finishInstall({ env = process.env, sha, exitCode, verified = true, now = Date.now() } = {}) {
  try {
    const home = env.HOME || os.homedir();
    const stateDir = stateDirFor(env, home);
    const state = readState(stateDir);
    if (!state || state.checkout_sha !== sha || state.install_status !== "running") return false;
    const ok = exitCode === 0 && verified === true;
    const status = exitCode !== 0 ? "failed" : verified === true ? "succeeded" : "unknown";
    const written = writeState(stateDir, {
      ...state,
      install_status: status,
      installed_sha: ok ? sha : state.installed_sha,
      finished_at: iso(now),
      exit_code: exitCode,
      failed_attempts: status === "failed" ? failedAttempts(state) + 1 : ok ? 0 : failedAttempts(state),
    });
    releaseLock(stateDir);
    return written && ok;
  } catch {
    return false;
  }
}

/**
 * 하네스가 관리하는 detached 체크아웃의 현재 HEAD를 기록한다. setup 마지막 단계에서 한 번 실행한다.
 *   node scripts/lib/session-start-auto-update.mjs record-managed-head
 * 정식 원격(canonicalOrigin)이고 깨끗한 detached 체크아웃일 때만 쓴다. 그 밖에는 아무것도 쓰지 않는다.
 * 같은 SHA의 기존 기록은 보존하고, SHA가 다르면 설치 상태를 unknown 으로 둬서 다음 세션에 설치를 다시 확인하게 한다.
 * 옵트인(OH_MY_AI_AUTO_UPDATE)과 무관하다. HEAD는 옮기지 않는다.
 * @returns {boolean} 기록했으면 true
 */
export function recordManagedHead({
  env = process.env,
  gitTimeoutMs = AUTO_UPDATE_GIT_TIMEOUT_MS,
  canonicalOrigin = CANONICAL_ORIGIN,
} = {}) {
  try {
    const home = env.HOME || os.homedir();
    const target = resolveRepo(home, env, gitTimeoutMs, canonicalOrigin);
    if (!target) return false;
    if (!eligibleDetached(target.dir, env, gitTimeoutMs)) return false;
    const head = git(target.dir, ["rev-parse", "--verify", "--quiet", "HEAD"], env, gitTimeoutMs);
    if (!head.ok || !isSha(head.stdout)) return false;
    const stateDir = stateDirFor(env, home);
    if (!ensureWritableDir(stateDir)) return false;
    const previous = readState(stateDir);
    const keep = previous && previous.checkout_sha === head.stdout ? previous : null;
    return writeState(stateDir, keep ?? {
      checkout_sha: head.stdout,
      installed_sha: null,
      install_status: "unknown",
      steps: null,
      started_at: null,
      finished_at: null,
      exit_code: null,
      log_path: null,
      runtime_loaded: "unknown",
    });
  } catch {
    return false;
  }
}

// 설치를 분리된 백그라운드 프로세스로 실행한다. make 타깃을 순서대로 돌리고, 마지막에 finish-install 로 결과를 남긴다.
// SessionStart 훅 제한(5초) 안에는 설치가 끝나지 않으므로 결과는 세션 출력이 아니라 상태 파일과 로그에 남긴다.
// 각 make 단계 전후로 HEAD 가 sha 와 같고 작업 트리가 깨끗한지 확인한다. 어긋나면 설치가 다른 트리에서 돌았을 수 있으므로
// verified=0 으로 넘겨 finish-install 이 succeeded 대신 unknown 을 기록하게 한다(종료 코드가 0이어도 성공으로 남기지 않는다).
// 인자: $1 저장소, $2 로그, $3 체크아웃 SHA, $4 node, $5 이 모듈, 나머지 make 타깃.
// finish-install 인자: <sha> <make 종료 코드> <검증 통과 1|0>.
export function installScript() {
  return 'set +e; cd "$1" || exit 1; log="$2"; sha="$3"; node_bin="$4"; lib="$5"; shift 5; rc=0; ok=1; ' +
    'verify() { [ "$(git rev-parse HEAD 2>/dev/null)" = "$sha" ] && [ -z "$(git status --porcelain 2>/dev/null)" ]; }; ' +
    '{ for step in "$@"; do ' +
    'if ! verify; then echo "[$(date -u +%FT%TZ)] tree differs from $sha before make $step; unverified"; ok=0; break; fi; ' +
    'echo "[$(date -u +%FT%TZ)] make $step start"; make "$step"; r=$?; ' +
    'echo "[$(date -u +%FT%TZ)] make $step exit=$r"; if [ "$r" -ne 0 ]; then rc=$r; break; fi; ' +
    'if ! verify; then echo "[$(date -u +%FT%TZ)] tree differs from $sha after make $step; unverified"; ok=0; break; fi; ' +
    'done; } >>"$log" 2>&1; ' +
    '"$node_bin" "$lib" finish-install "$sha" "$rc" "$ok" >>"$log" 2>&1';
}

function runSetupInstall({ repo, env, steps, logPath, sha }) {
  const childEnv = { ...env };
  for (const name of INHERITED_GIT_REPO_ENV) delete childEnv[name];
  const lib = fileURLToPath(import.meta.url);
  const child = spawnDetached(["bash", "-c", installScript(), "oh-my-ai-auto-install", repo, logPath, sha, process.execPath, lib, ...steps], childEnv);
  if (!child) return { started: false, note: "" };
  return { started: true, note: `${steps.join(" + ")} running in background` };
}

function note(message) {
  return { applied: false, message };
}

// 설치가 확정되지 않았으면 true. running 은 아직 신선하면 다른 세션이 진행 중이므로 false(잠금이 막는다).
function installNeeded(state, now) {
  if (!state) return false;
  if (state.install_status === "running") return isStale(state.started_at, now);
  return !(state.install_status === "succeeded" && state.installed_sha === state.checkout_sha);
}

// 이 checkout_sha 에서 확정된 설치 실패 횟수. 횟수 필드가 없던 옛 상태 파일의 failed 는 1회로 본다.
function failedAttempts(state) {
  if (!state) return 0;
  if (Number.isInteger(state.failed_attempts) && state.failed_attempts >= 0) return state.failed_attempts;
  return state.install_status === "failed" ? 1 : 0;
}

function statusNote(state) {
  if (!state || (state.install_status === "succeeded" && state.installed_sha === state.checkout_sha)) return NONE;
  const label = state.install_status === "running"
    ? "설치 진행 중, 최신 안전장치 적용 미확정"
    : state.install_status === "failed"
      ? `설치 실패, 최신 안전장치 미적용 — 로그에서 원인을 해결하면 마지막 시도 6시간 뒤 다시 설치한다 (log: ${state.log_path})`
      : "설치 상태 불명확, 최신 안전장치 적용 미확정";
  return note(`oh-my-ai ${label}`);
}

function isStale(startedAt, now) {
  const started = Date.parse(startedAt);
  return !Number.isFinite(started) || Math.abs(now - started) > RUNNING_STALE_MS;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function stateDirFor(env, home) {
  return path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "oh-my-ai");
}

function isSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value);
}

// 상태 파일을 읽는다. 없거나 깨졌거나 checkout_sha 가 형식이 아니면 null(= 관리 대상 아님, 옮기지 않는다).
function readState(stateDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE), "utf8"));
    return value && isSha(value.checkout_sha) ? value : null;
  } catch {
    return null;
  }
}

// 임시 파일에 쓰고 rename 한다. 중간에 끊겨도 기존 상태 파일이 깨지지 않는다.
function writeState(stateDir, state) {
  try {
    const file = path.join(stateDir, STATE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

// 잠금: wx(O_EXCL)로 만든다. 30분보다 오래된 잠금은 회수한다(중단된 설치가 영원히 막지 않게).
// 반환: true(획득), "busy"(다른 세션 진행 중), null(잠금 파일을 만들 수 없음).
function acquireLock(stateDir, now) {
  const lockPath = path.join(stateDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, `${now}\n`);
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") return null;
      let age;
      try {
        age = now - fs.statSync(lockPath).mtimeMs;
      } catch {
        continue;
      }
      if (age <= LOCK_STALE_MS) return "busy";
      try {
        fs.unlinkSync(lockPath);
      } catch {
        return "busy";
      }
    }
  }
  return "busy";
}

function releaseLock(stateDir) {
  try {
    fs.unlinkSync(path.join(stateDir, LOCK_FILE));
  } catch {
    // 이미 없으면 그대로 둔다.
  }
}

function spawnDetached(argv, env) {
  try {
    const child = nodeSpawn(argv[0], argv.slice(1), { env, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return child;
  } catch {
    return null;
  }
}

// 이 체크아웃이 oh-my-ai 자신인지 식별한다. ~/.claude/CLAUDE.md 링크는 임의 저장소를 가리킬 수 있으므로
// 링크 위치만으로는 대상을 정하지 않는다. 세 조건을 모두 만족해야 한다.
//   1) 링크 대상이 <repo>/claude/CLAUDE.md 이고, 그 저장소의 최상위가 <repo> 자신이다.
//   2) 저장소 루트 마커 파일이 모두 있다 (1차 조건: 파일 이름만 같은 저장소를 걸러낸다).
//   3) 실제로 fetch 할 주소(insteadOf 적용 후, 한 개뿐인 값)를 정규화한 값이 정식 원격과 같다 (2차 조건).
//      설정 파일에 보이는 주소가 아니라 fetch 주소로 판단해야 한다. 두 값이 다르면 보이는 것과 다른 저장소에서 받기 때문이다.
const IDENTITY_MARKERS = ["setup.sh", "scripts/oh-my-ai.mjs", "instructions/harness.md"];
const CANONICAL_ORIGIN = "https://github.com/ranikun-labs/oh-my-ai.git";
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

// 실제 fetch 주소를 한 번만 정한다. 결과 문자열 하나를 정체성 확인과 fetch 양쪽에 그대로 쓴다.
// - remote.origin.url 이 여러 개면 git fetch 가 어느 주소를 쓸지 모호하므로 거부한다 (git config --get 은 마지막 값만 보여준다).
// - insteadOf 치환은 `git remote get-url`이 적용한 결과를 쓴다.
// - 치환 결과가 다시 다른 insteadOf 규칙에 걸리는 체인은 fetch 주소를 확정할 수 없으므로 거부한다.
function resolveFetchUrl(repo, env, timeoutMs) {
  const all = git(repo, ["remote", "get-url", "--all", "origin"], env, timeoutMs);
  if (!all.ok) return null;
  const urls = all.stdout.split("\n").filter(Boolean);
  if (urls.length !== 1) return null;
  const [url] = urls;

  const rules = git(repo, ["config", "--get-regexp", "^url\\..+\\.insteadof$"], env, timeoutMs);
  if (!rules.ok && rules.status !== 1) return null; // 1 = 규칙 없음
  for (const line of rules.stdout.split("\n").filter(Boolean)) {
    const pattern = line.slice(line.indexOf(" ") + 1);
    if (pattern && url.startsWith(pattern)) return null;
  }
  return url;
}

function resolveRepo(home, env, timeoutMs, canonicalOrigin) {
  const link = path.join(home, ".claude", "CLAUDE.md");
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
    const target = fs.realpathSync(link);
    const repo = path.dirname(path.dirname(target));
    if (path.join(repo, "claude", "CLAUDE.md") !== target) return null;
    const top = git(repo, ["rev-parse", "--show-toplevel"], env, timeoutMs);
    if (!top.ok || fs.realpathSync(top.stdout) !== fs.realpathSync(repo)) return null;
    if (!IDENTITY_MARKERS.every((marker) => fs.existsSync(path.join(repo, marker)))) return null;
    const fetchUrl = resolveFetchUrl(repo, env, timeoutMs);
    if (!fetchUrl) return null;
    const identity = normalizeRemoteUrl(fetchUrl);
    if (!identity || identity !== normalizeRemoteUrl(canonicalOrigin)) return null;
    return { dir: fs.realpathSync(repo), fetchUrl };
  } catch {
    return null;
  }
}

// 갱신 가능하면 대상 브랜치 이름을, 아니면 "" 를 돌려준다.
function eligibleBranch(repo, env, timeoutMs) {
  // 기본 브랜치(origin/HEAD)에서, 그 브랜치의 origin 추적 상태로만 동작한다.
  const branch = git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"], env, timeoutMs);
  const originHead = git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], env, timeoutMs);
  if (!branch.ok || !originHead.ok) return "";
  if (originHead.stdout !== `origin/${branch.stdout}`) return "";

  const upstream = git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], env, timeoutMs);
  if (!upstream.ok || upstream.stdout !== `origin/${branch.stdout}`) return "";

  if (!workingTreeIdle(repo, env, timeoutMs)) return "";
  return branch.stdout;
}

// detached HEAD(브랜치 없음)이고 작업 트리가 깨끗하며 진행 중 작업이 없을 때만 true.
function eligibleDetached(repo, env, timeoutMs) {
  const branch = git(repo, ["symbolic-ref", "--quiet", "HEAD"], env, timeoutMs);
  // symbolic-ref 는 detached 상태에서 종료코드 1을 준다. 다른 실패는 판단 불가이므로 거부한다.
  if (branch.ok || branch.status !== 1) return false;
  return workingTreeIdle(repo, env, timeoutMs);
}

// 추적 파일·untracked 파일이 없고 merge/rebase/cherry-pick/revert/bisect 가 진행 중이 아니면 true.
function workingTreeIdle(repo, env, timeoutMs) {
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
  return { ok: !result.error && result.status === 0, status: result.status, stdout: (result.stdout || "").trim() };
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

// CLI 진입점(setup 과 설치 스크립트가 호출한다). import 로 불릴 때는 아무 일도 하지 않는다.
//   node scripts/lib/session-start-auto-update.mjs record-managed-head
//   node scripts/lib/session-start-auto-update.mjs finish-install <checkout-sha> <exit-code> <verified 1|0>
// verified 는 설치 스크립트가 단계 전후 HEAD·작업 트리 검증을 모두 통과했을 때만 "1" 이다. 생략하면 "0"(미검증)으로 본다.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, arg1, arg2, arg3] = process.argv.slice(2);
  if (command === "record-managed-head") {
    const ok = recordManagedHead({ env: process.env });
    console.log(ok
      ? "managed-head recorded (자동 갱신 대상으로 기록했다)"
      : "managed-head not recorded (정식 원격의 깨끗한 detached 체크아웃이 아니라서 아무것도 쓰지 않았다)");
  } else if (command === "finish-install") {
    const ok = finishInstall({ env: process.env, sha: arg1, exitCode: Number(arg2), verified: arg3 === "1" });
    console.log(ok ? "install succeeded (기록했다)" : "install not succeeded (실패·미검증·대상 아님, 기록했다)");
  } else {
    console.error("usage: node scripts/lib/session-start-auto-update.mjs record-managed-head | finish-install <sha> <code> <verified 1|0>");
    process.exitCode = 2;
  }
}
