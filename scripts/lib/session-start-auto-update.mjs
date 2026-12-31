import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolveUpdateChannel, supportsUpdateChannel } from "./update-channel.mjs";
import { configFilePath, readConfigFile } from "./oh-my-ai-config.mjs";

/**
 * 로컬 세션 시작 시 oh-my-ai 체크아웃을 안전하게 최신화한다.
 *
 * 두 경로가 있다. 둘 다 opt-in(OH_MY_AI_AUTO_UPDATE=1)에서만 동작한다.
 *  - 브랜치 경로: 기본 브랜치를 체크아웃한 로컬 설치. 깨끗하고 로컬 커밋이 없을 때만 원격의 같은 브랜치로 fast-forward 한다.
 *  - detached 관리 체크아웃 경로(Cloud 개인 환경): HEAD가 분리(detached)된 체크아웃. 작업 트리가 깨끗하고
 *    하네스가 관리한다고 기록된 HEAD(managed-head, recordManagedHead 참고)와 현재 HEAD가 같고,
 *    HEAD가 갱신 기준 브랜치의 조상일 때만 갱신한다. 사람이 다른 SHA로 고정했거나 기록이 없으면 옮기지 않는다.
 *    기준은 사용자 설정 update.channel 이 정한다(dev→origin/dev, prod→준비된 origin/main). 미설정이면 기존 기준 origin/master 다.
 * 두 경로 모두 새로 시작한 세션에서만 옮긴다. 훅은 새 버전을 받기만 하고, 백그라운드(applyUpdate)가 임시 HOME 시험 → 전환 → 설치 → 확인을 한다. 실패하면 되돌린다.
 * 같은 사용자의 다른 Claude·Codex 세션이 있거나 알 수 없으면 두 경로 모두 미룬다.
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
const BACKUP_DIR = "auto-update-backup";
const STAGE_DIR = "auto-update-stage";
const STAGE_TIMEOUT_MS = 120 * 1000;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const APPLY_GIT_TIMEOUT_MS = 60 * 1000;
// 건너뛴 이유별 마지막 안내 시각(JSON). 갱신 판단에는 쓰지 않는다.
const SKIP_NOTICE_FILE = "auto-update-skip-notice";
const SKIP_NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;
// 안내용 git 호출 전체의 상한. SessionStart 훅 제한(5초)을 안내 때문에 넘기지 않게 한다.
const SKIP_NOTICE_BUDGET_MS = 1000;
// origin/HEAD 가 없어 기본 브랜치를 알 수 없을 때만 쓴다. 이 이름이 아니면 의도한 작업 브랜치로 보고 알리지 않는다.
const DEFAULT_BRANCH_NAMES = ["main", "master", "dev"];
const LOCK_STALE_MS = 30 * 60 * 1000;
const RUNNING_STALE_MS = 30 * 60 * 1000;
// 같은 대상 SHA 에서 이만큼 실패하면(최초 1회 + 바로 재시도 1회, 강제 종료 포함) 그 뒤 재시도는 6시간 제한을 따른다.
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
 *   targetBranch?: string, source?: string, listProcesses?: () => string|null, startApply?: (ctx: object) => boolean}} [options]
 *   `targetBranch` 는 채널 미설정일 때 detached 경로가 따라갈 원격 브랜치(기본 master). `source` 는 세션 시작 종류이며 "startup" 이 아니면 상태만 알린다.
 *   `listProcesses`·`startApply` 는 테스트가 프로세스 목록과 백그라운드 실행을 대체할 때만 넘긴다.
 * @returns {{applied: boolean, message: string}}
 */
export function runSessionStartAutoUpdate({
  env = process.env,
  now = Date.now(),
  gitTimeoutMs = AUTO_UPDATE_GIT_TIMEOUT_MS,
  canonicalOrigin = CANONICAL_ORIGIN,
  targetBranch = AUTO_UPDATE_TARGET_BRANCH,
  source,
  listProcesses = psList,
  startApply = spawnApply,
} = {}) {
  try {
    return attemptAutoUpdate({ env, now, timeoutMs: gitTimeoutMs, canonicalOrigin, targetBranch, source, listProcesses, startApply });
  } catch {
    return NONE;
  }
}

function attemptAutoUpdate({ env, now, timeoutMs, canonicalOrigin, targetBranch, source, listProcesses, startApply }) {
  const home = env.HOME || os.homedir();
  const policy = policyOf(env);
  if (env[AUTO_UPDATE_ENV] !== "1") {
    // 실행 스위치가 꺼져 있으면 자동은 안 된다. 정책을 AUTO 로 명시했다면 왜 안 되는지와 켜는 방법을 알린다.
    if (policy !== "AUTO") return NONE;
    return throttledNote(stateDirFor(env, home), "policy-env-off", "oh-my-ai 자동 갱신 꺼짐: update.policy=AUTO 이지만 실행 스위치 OH_MY_AI_AUTO_UPDATE=1 이 없음. 켜려면 셸 환경에 OH_MY_AI_AUTO_UPDATE=1 을 넣고 새 세션을 시작", now);
  }
  // 끔(OFF): 확인도 알림도 하지 않는다(기존 의미 유지).
  if (policy === "OFF") return NONE;
  if (CI_ENV_NAMES.some((name) => env[name])) return NONE;

  const stateDir = stateDirFor(env, home);
  if (!ensureWritableDir(stateDir)) return NONE;
  // 수동(CHECK, 명시한 경우만): 자동으로 옮기지 않고 직접 실행할 명령만 하루 1회 알린다.
  if (policy === "CHECK") return throttledNote(stateDir, "policy-check", "oh-my-ai 수동 모드(update.policy=CHECK): 자동으로 옮기지 않음. 확인·적용은 ohmyai update 로 직접 한다", now);

  const stampPath = path.join(stateDir, STAMP_FILE);
  const state = readState(stateDir);
  if (state?.install_status === "halted") return statusNote(state, now);
  const last = readStamp(stampPath);
  const throttled = last !== null && now - last >= 0 && now - last < AUTO_UPDATE_THROTTLE_MS;
  // 설치가 아직 확정되지 않았으면(실패·불명확·중단) 6시간 제한과 무관하게 재시도 경로로 간다. 반복 실패는 아래에서 따로 막는다.
  if (throttled && !installNeeded(state, now)) return statusNote(state, now);

  const target = resolveRepo(home, env, timeoutMs, canonicalOrigin);
  if (!target) return NONE;
  const repo = target.dir;
  const startup = source === "startup";
  if (startup && checkoutInterrupted(repo, env, timeoutMs, state, now)) return halt(stateDir, state, now);
  const branch = eligibleBranch(repo, env, timeoutMs);
  const detached = branch === "" && eligibleDetached(repo, env, timeoutMs);
  const skipped = () => note(skipNotice({ repo, env, timeoutMs, stateDir, state, now, startup }));
  if (!branch && !detached) return skipped();

  const before = git(repo, ["rev-parse", "HEAD"], env, timeoutMs);
  if (!before.ok) return NONE;
  // 관리 기록이 없는 분리 HEAD 는 사람이 고정했을 수 있어 옮기지 않는다. 채널을 정했으면 이유와 다음 명령을 한 줄로 알린다.
  if (detached && !managesHead(state, before.stdout)) return skipped();
  const channel = channelOf(repo, env);
  // 재개된 세션은 실행 중인 작업을 바꾸지 않는다. 이유는 하루 1회만 알린다(상태 파일은 건드리지 않는다).
  if (!startup) {
    const ref = `origin/${branch || (channel.branch ?? targetBranch)}`;
    const kept = `재개된 세션은 ${detached ? "분리된 HEAD" : "설치본"}(${before.stdout.slice(0, 7)})를 옮기지 않음`;
    // 원격은 보지 않는다. 이미 받아 둔 기준에 새 버전이 있을 때만 미뤘다고 말한다.
    const [id, text] = hasNewer(repo, before.stdout, ref, env, timeoutMs)
      ? ["resume-newer", `oh-my-ai 자동 갱신 미룸: ${kept}(받아 둔 ${ref} 에 새 버전이 있음). 다음 새 세션에서 갱신한다`]
      : ["resume", `oh-my-ai 새 버전 확인 안 함: ${kept}. 다음 새 세션에서 확인한다`];
    return note([statusNote(state, now).message, throttledNote(stateDir, id, text, now).message].filter(Boolean).join(". "));
  }

  const refused = (reason) => {
    // 브랜치 설치본은 막힌 이유를 6시간에 한 번만 알린다.
    if (branch && !throttled) writeStamp(stampPath, now);
    recordResult(stateDir, state, updateResult("channel_blocked", { now, from: before.stdout, to: before.stdout, channel: channel.channel, reason }));
  };
  if (channel.configError) {
    const problem = channelProblem({ repo, env, channel });
    refused(problem);
    return blocked(problem, state, now);
  }
  // 채널을 정했으면 설치본의 브랜치가 그 채널의 브랜치일 때만 갱신한다. 브랜치는 자동으로 바꾸지 않는다.
  if (branch && channel.channel && channel.branch !== branch) {
    const problem = `${channel.channel} 채널(${channel.ref})과 설치본의 브랜치(origin/${branch})가 다름. 브랜치는 자동으로 바꾸지 않는다`;
    refused(problem);
    return blocked(problem, state, now);
  }
  // 채널을 정했으면 그 설정이 사용자의 선택이다. 미설정이면 예전에 따라간 브랜치를 말없이 바꾸지 않는다.
  if (detached && !channel.channel && state.target_branch && state.target_branch !== targetBranch) {
    refused(`설치 채널(${state.target_branch})과 갱신 대상(${targetBranch})이 다름`);
    return note(`oh-my-ai 자동 갱신 안 함: 설치 채널(${state.target_branch})과 갱신 대상(${targetBranch})이 다르다. ${SET_CHANNEL}`);
  }

  // 지금 바꾸면 다른 세션이 읽는 지침·훅도 바뀐다. 미룸은 실패가 아니므로 시도 시각도 남기지 않는다.
  const sessions = otherSessions({ listProcesses });
  if (sessions.reason) {
    recordSkip(stateDir, "deferred", sessions.reason, now);
    return note(`oh-my-ai 자동 갱신 미룸: ${sessions.reason}. 다른 세션을 닫고 새로 시작하거나 ohmyai update 를 쓴다`);
  }
  return prepareUpdate({ repo, target, env, timeoutMs, chosen: channel.channel, branch, targetBranch: branch || (channel.branch ?? targetBranch), stateDir, stampPath, throttled, state, head: before.stdout, self: sessions.self, startApply, now });
}

function hasNewer(repo, head, ref, env, timeoutMs) {
  const tip = git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/${ref}^{commit}`], env, timeoutMs);
  return tip.ok && tip.stdout !== head && git(repo, ["merge-base", "--is-ancestor", head, tip.stdout], env, timeoutMs).ok;
}

const SET_CHANNEL = "기준을 정하려면 ohmyai config set update.channel dev 또는 prod";

// 기존 설정 update.policy 를 읽는다(OFF|CHECK|AUTO). 파일에 명시한 값만 돌려주고, 없으면 null(지금 동작 유지). 읽지 못하면 ERR. 새 설정 키는 만들지 않는다.
function policyOf(env) {
  const home = env.HOME || os.homedir();
  try {
    return readConfigFile(configFilePath({ ...env, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME || path.join(home, ".config") }))["update.policy"] ?? null;
  } catch {
    return "ERR";
  }
}

// 같은 안내를 하루 1회만 남긴다(기존 skip-notice 기록을 재사용). 기록하지 못해도 안내는 돌려준다.
function throttledNote(stateDir, id, text, now) {
  const noticePath = path.join(stateDir, SKIP_NOTICE_FILE);
  let shown = {};
  try {
    shown = JSON.parse(fs.readFileSync(noticePath, "utf8")) ?? {};
  } catch {
    // 기록이 없거나 깨졌으면 처음 알리는 것으로 본다.
  }
  if (now - shown[id] >= 0 && now - shown[id] < SKIP_NOTICE_INTERVAL_MS) return NONE;
  try {
    fs.writeFileSync(noticePath, `${JSON.stringify({ ...shown, [id]: now })}\n`);
  } catch {
    // 기록하지 못하면 다음 세션에 다시 알릴 뿐 세션 시작은 막지 않는다.
  }
  return note(text);
}

// 마지막으로 건너뛰었거나(skipped) 미룬(deferred) 이유. 표시용이라 상태 파일이 아니라 안내 기록에 둔다.
// 프로세스 번호는 남기지 않는다. 기록하지 못해도 세션과 갱신은 그대로 간다.
function recordSkip(stateDir, result, reason, now) {
  try {
    const last_skip = { result, at: iso(now), reason: reason.replace(/\(PID [^)]*\)/, "") };
    fs.writeFileSync(path.join(stateDir, SKIP_NOTICE_FILE), `${JSON.stringify({ ...readSkipFile(stateDir), last_skip })}\n`);
  } catch {
    // 표시용 기록이다.
  }
}

function readSkipFile(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, SKIP_NOTICE_FILE), "utf8")) ?? {};
  } catch {
    return {};
  }
}

// 설정 위치는 이 모듈의 다른 경로와 같은 HOME 을 따른다.
function channelOf(repo, env) {
  const home = env.HOME || os.homedir();
  return resolveUpdateChannel({ repoRoot: repo, env: { ...env, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME || path.join(home, ".config") } });
}

// 채널 때문에 옮기거나 설치하면 안 되는 이유. 없으면 "". 확인하지 못한 것도 이유로 본다.
function channelProblem({ repo, env, channel: c }) {
  if (c.configError) return "설정 파일을 읽지 못해 채널을 알 수 없음(ohmyai config list 로 확인)";
  if (!c.channel) return "";
  if (c.state === "not-ready") return `PROD는 아직 준비되지 않음(${c.reason})`;
  if (c.state !== "ready") return `채널 기준을 확인하지 못함(${c.reason})`;
  const pair = `설치본 ${c.headSha?.slice(0, 7)}, ${c.ref} ${c.refSha.slice(0, 7)}`;
  if (c.installed === "mismatch") return `설치본이 ${c.channel} 채널의 이력에 없음(${pair}). 이전 버전이나 다른 채널로 자동으로 옮기지 않는다`;
  if (!["same", "behind"].includes(c.installed)) return `설치본이 ${c.channel} 채널의 이력에 있는지 확인하지 못함(${pair})`;
  // 채널 키를 모르는 버전은 설정 파일 전체를 거부한다. 옮길 버전과 실패하면 돌아올 버전 모두 알아야 한다.
  if (![c.refSha, c.headSha].every((sha) => supportsUpdateChannel({ repoRoot: repo, env, sha }) === true)) {
    return `update.channel 설정을 아는 버전인지 확인되지 않음(${pair}). 옮기면 사용자 설정이 무시될 수 있다`;
  }
  return "";
}

// 받은 뒤의 ref 와 지금 설정으로 다시 판정한다. chosen 은 받기 전에 읽은 채널이다.
function channelProblemNow({ repo, env, chosen }) {
  const channel = channelOf(repo, env);
  if (!channel.configError && channel.channel !== chosen) return "확인하는 동안 채널 설정이 바뀜. 다음 세션에 다시 본다";
  return channelProblem({ repo, env, channel });
}

function blocked(problem, state, now) {
  const { message } = statusNote(state, now);
  return note(`oh-my-ai 자동 갱신 안 함: ${problem}${message && `. ${message}`}`);
}

// 두 경로가 함께 쓰는 준비 단계. 정체성·관리 대상·시작 종류·다른 세션 확인이 끝난 뒤에만 부른다.
// branch 는 브랜치 설치본의 브랜치 이름이고, 분리된 HEAD 면 "" 다.
// 여기서는 새 버전을 받기만 한다. HEAD 는 백그라운드(applyUpdate)가 시험을 통과한 뒤에만 옮긴다.
function prepareUpdate({ repo, target, env, timeoutMs, chosen, branch, targetBranch, stateDir, stampPath, throttled, state, head, self, startApply, now }) {
  // 갱신·설치는 한 번에 하나만. 백그라운드로 넘어가지 않았을 때만 여기서 잠금을 푼다.
  const lock = acquireLock(stateDir, now);
  if (lock === "busy") return note("다른 세션이 oh-my-ai 설치·갱신 중이다. 최신 안전장치 적용 미확정");
  if (!lock) return NONE;
  let handedOff = false;
  try {
    // 잠금을 얻기 전에 다른 세션이 끝냈으면 그 결과를 따른다.
    const current = readState(stateDir);
    if (!sameState(current, state)) return statusNote(current, now);
    const file = readStateFile(stateDir);
    state = current;
    // 브랜치 설치본은 처음에는 기록이 없다. 분리된 HEAD 나 다른 브랜치에서 남긴 기록도 이 설치본의 것이 아니다.
    const fresh = Boolean(branch) && (!state || (state.install_branch !== branch && state.install_status !== "running"));
    if (fresh) state = { checkout_sha: head, installed_sha: null, install_status: "unknown" };
    // 이전 버전의 하네스가 코드만 옮기고 설치하지 않은 채 남긴 설치본이면 지금 버전을 설치한다.
    const codeOnly = fresh && codeOnlySha(file) !== null;
    // 새로 설치하기 전에는 결과만 덧붙인다. 관리 기록을 만들지 않는다.
    const recordHere = (result, reason) => file && writeState(stateDir, { ...file, last_update_result: keepCodeOnly(file, updateResult(result, { now, from: head, to: head, channel: chosen, reason })) });
    const crashed = state.install_status === "running";
    // 전환 뒤 끊긴 설치. 이미 시험을 통과한 버전이므로 설치만 다시 한다.
    const resume = crashed && targetOf(state) === head;
    if (resume && failedAttempts(state) >= MAX_IMMEDIATE_FAILURES) return halt(stateDir, state, now);
    // 복원 끝에서 끊겨 HEAD 만 이전 버전일 수 있다. 설정·링크까지 되돌아왔을 때만 실패 1회로 이어 간다.
    if (crashed && !resume && state.checkout_sha !== head && !matchesBackup(repo, env, stateDir, head)) return halt(stateDir, state, now);
    if (!throttled && !writeStamp(stampPath, now)) return NONE;

    let next = null;
    let follows = false;
    let unsetNote = "";
    // 원격을 본 결과([결과, 이유]). null 은 이번에 판정하지 못했다는 뜻이다. 기록에만 쓰고 갱신 판단에는 쓰지 않는다.
    let checked = null;
    // 이어서 하는 설치는 버전을 옮기지 않지만, 채널을 정했으면 옛 ref 로 판정하지 않게 그때도 받는다.
    if (!resume || chosen) {
      // 정체성을 확인한 주소(target.fetchUrl)로 대상 ref 하나만 받는다(브랜치 경로와 같은 이유).
      const ref = `refs/remotes/origin/${targetBranch}`;
      const fetched = git(repo, ["fetch", "--quiet", "--no-tags", target.fetchUrl, `+refs/heads/${targetBranch}:${ref}`], env, timeoutMs);
      const remote = fetched.ok ? git(repo, ["rev-parse", "--verify", "--quiet", ref], env, timeoutMs) : fetched;
      // HEAD가 원격 tip의 조상이어야만 옮긴다. 로컬 커밋이 있으면(분기) 옮기지 않는다.
      const ancestor = !resume && remote.ok ? git(repo, ["merge-base", "--is-ancestor", head, remote.stdout], env, timeoutMs) : null;
      follows = Boolean(ancestor?.ok);
      if (!remote.ok) checked = ["remote_unknown", FETCH_FAILED];
      else if (remote.stdout === head) checked = ["already_latest"];
      else if (ancestor && !follows) checked = notAncestor(ancestor, targetBranch, chosen || branch ? "" : SET_CHANNEL);
      if (follows) next = remote.stdout;
      else if (remote.ok && !chosen && !branch) unsetNote = `. 업데이트 채널 미설정: 설치본이 기존 기준 origin/${targetBranch} 의 이력에 없어 새 버전으로 옮기지 않는다. ${SET_CHANNEL}`;
    }
    // 막히면 지금 버전의 재설치도 하지 않는다.
    const problem = channelProblemNow({ repo, env, chosen });
    if (problem) {
      // 원격을 받지 못했으면 채널 판정도 옛 정보로 한 것이라 원격 확인 불가가 먼저다.
      recordHere(...(checked?.[0] === "remote_unknown" ? [checked[0], `${checked[1]}. ${problem}`] : ["channel_blocked", problem]));
      return blocked(problem, fresh ? null : state, now);
    }
    // 옮길 버전이 없어도 지금 버전의 설치가 확정되지 않았으면 그 설치만 다시 한다(네트워크 실패 포함).
    // 기록이 없는 브랜치 설치본은 옮길 버전이 있을 때만 설치한다(codeOnly 는 예외).
    const reinstall = fresh ? codeOnly : installNeeded(state, now);
    if (!next && targetOf(state) === head) next = head;
    if (!next || (next === head && !reinstall)) {
      if (checked) recordHere(...checked);
      const { message } = fresh ? NONE : statusNote(state, now);
      if (!message && !unsetNote && checked && checked[0] !== "already_latest") {
        const [result, reason] = checked;
        const command = result === "remote_unknown" ? `git fetch origin ${targetBranch}` : `git log --oneline origin/${targetBranch}..HEAD 로 로컬 커밋 확인`;
        return throttledNote(stateDir, result === "remote_unknown" ? "remote-unknown" : "local-commits", `oh-my-ai 자동 갱신 건너뜀: ${reason}. 설치 저장소에서 다음 명령: ${command}`, now);
      }
      return message || unsetNote ? note(`${message || "oh-my-ai 자동 갱신 안 함"}${unsetNote}`) : NONE;
    }

    const failures = next === targetOf(state) ? failedAttempts(state) : 0;
    if (throttled && failures >= MAX_IMMEDIATE_FAILURES) {
      const failed = { ...state, checkout_sha: head, install_status: "failed", previous_sha: null, prior: undefined, pending_check: undefined };
      // 이미 실패로 남아 있으면 새로 시도한 것처럼 시각을 바꾸지 않는다.
      if (crashed || state.last_update_result?.result !== "failed") {
        failed.last_update_result = updateResult("failed", { now, from: head, to: next, channel: chosen, reason: "같은 버전의 설치가 거듭 실패함. 마지막 시도 6시간 뒤 다시 시도한다" });
        writeState(stateDir, failed);
      }
      return statusNote(failed, now);
    }
    if (throttled && !writeStamp(stampPath, now)) return NONE;

    const logPath = path.join(stateDir, AUTO_UPDATE_INSTALL_LOG);
    const running = {
      checkout_sha: head,
      installed_sha: state.installed_sha ?? null,
      install_status: "running",
      target_sha: next,
      target_branch: follows ? targetBranch : state.target_branch ?? null,
      // 판정에 쓴 채널 설정(null = 미설정). 백그라운드가 옮기기 직전에 그대로인지 본다.
      channel: chosen,
      // 브랜치 설치본이면 그 브랜치. 분리된 HEAD 의 관리 기록과 구분한다(managesHead).
      install_branch: branch || undefined,
      previous_sha: resume ? state.previous_sha ?? head : head,
      steps: INSTALL_STEPS.join(" + "),
      started_at: iso(now),
      finished_at: null,
      exit_code: null,
      log_path: logPath,
      runtime_loaded: "unknown",
      // 시작할 때 센다. 강제 종료되면 결과를 남길 기회가 없기 때문이다.
      failed_attempts: failures + 1,
      // 미루게 되면 되돌릴 시작 전 상태.
      prior: fresh ? file ?? {} : { ...state, prior: undefined },
      // 버전을 옮기지 않는 재설치가 끝났을 때 남길 원격 확인 결과. last_update_result 는 끝날 때까지 비워 둔다.
      pending_check: checked,
    };
    if (!writeState(stateDir, running)) return NONE;
    try {
      handedOff = Boolean(startApply({ repo, env, token: lock, self }));
    } catch {
      handedOff = false;
    }
    const title = next === head ? `oh-my-ai 설치 재시도 (${head.slice(0, 7)})` : `oh-my-ai 갱신 준비 ${head.slice(0, 7)}→${next.slice(0, 7)}`;
    const basis = unsetNote || (next === head ? "" : `. 기준: origin/${targetBranch}(${chosen ? `채널 ${chosen}` : "채널 미설정"})`);
    if (!handedOff) {
      const last_update_result = updateResult("failed", { now, from: head, to: next, channel: chosen, reason: "설치를 시작하지 못함" });
      writeState(stateDir, { ...running, install_status: "failed", previous_sha: null, prior: undefined, pending_check: undefined, finished_at: iso(now), last_update_result });
      return note(`${title}; 설치 시작 실패(failed), 최신 안전장치 미적용 — 이후 세션에 재시도 (log: ${logPath}); session not blocked`);
    }
    return note(`${title}; ${running.steps} running in background (설치 진행 중, 최신 안전장치 적용 미확정. 시험을 통과하면 이 세션의 훅·Skill 도 새 버전이 된다; log: ${logPath}); session not blocked${basis}`);
  } finally {
    if (!handedOff) releaseLock(stateDir, lock);
  }
}

// 갱신 조건에 막혀 건너뛴 이유와 조치를 한 줄로 만든다. 알릴 것이 없으면 "". 체크아웃은 읽기만 한다.
// 파일 이름·경로·원격 주소는 넣지 않고 개수만 적는다. 상태를 확인하지 못하면 추측하지 않고 조용히 넘어간다.
function skipNotice({ repo, env, timeoutMs, stateDir, state, now, startup }) {
  const reasons = skipReasons(repo, env, timeoutMs, state);
  if (reasons.length === 0) return "";
  // 안내는 하루 1회지만 마지막 결과는 매번 남긴다. 재개된 세션은 결과를 바꾸지 않는다.
  if (startup) recordSkip(stateDir, "skipped", reasons.map(({ text, brief }) => brief ?? text).join(", "), now);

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
    // 1 = detached. 채널을 정하지 않은 사람 고정 HEAD는 원래 갱신 대상이 아니므로 알리지 않는다.
    if (head.status !== 1) return [];
    const oid = run(["rev-parse", "HEAD"]);
    if (!oid.ok) return [];
    if (!managesHead(state, oid.stdout)) {
      const channel = channelOf(repo, env);
      if (!channel.channel) return [];
      const sha = oid.stdout.slice(0, 7);
      reasons.push({ id: "unmanaged", text: `분리된 HEAD(${sha})는 하네스 관리 기록이 없어 자동 갱신 안 함. ${channel.channel} 기준으로 옮기려면 git switch --detach origin/${channel.branch} 후 make install-shared` });
      return reasons;
    }
  } else {
    const originHead = run(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    if (originHead.ok) {
      if (originHead.stdout !== `origin/${branch}`) {
        // 기본 브랜치가 아닌 작업 브랜치: 자동으로 바꾸지 않는다. 현재 SHA·뒤처진 정도(마지막으로 받은 기준 기준)·다음 명령을 알린다.
        const sha = run(["rev-parse", "--short=7", "HEAD"]);
        const channel = channelOf(repo, env);
        const target = channel.channel ? channel.branch : null;
        // 채널의 브랜치에 이미 있으면 틀린 것은 로컬에 적힌 원격 기본 브랜치다. 브랜치를 옮기라고 하지 않는다.
        if (target === branch) {
          reasons.push({ id: "origin-head-other", text: `로컬에 적힌 원격 기본 브랜치(${originHead.stdout})가 채널 브랜치 ${branch}와 다름. 다음 명령: git remote set-head origin -a (그래도 같으면 git remote set-head origin ${branch})` });
          return reasons;
        }
        const lag = target ? run(["rev-list", "--count", `HEAD..origin/${target}`]) : null;
        const behind = !target ? "채널 미설정" : lag?.ok ? `origin/${target}보다 ${lag.stdout}커밋 뒤(마지막으로 받은 기준 기준)` : `origin/${target} 뒤처진 정도 확인 못 함(기준을 아직 받지 않음)`;
        const next = target ? `git switch ${target}` : `ohmyai config set update.channel dev 또는 prod 로 기준을 정한 뒤 해당 브랜치로 옮긴다`;
        reasons.push({ id: "branch", brief: "기본 브랜치가 아닌 작업 브랜치에 있음", text: `기본 브랜치가 아닌 ${branch}에 있음(현재 ${sha.ok ? sha.stdout : "SHA 확인 못 함"}, ${behind}). 다음 명령: ${next}` });
        return reasons;
      }
    } else {
      // 1 = origin/HEAD 없음. 시간 초과 등 다른 실패는 원인을 단정하지 않는다.
      if (originHead.status !== 1) return [];
      // 기본 브랜치를 모르는 작업 브랜치도 조용히 넘기지 않는다(RPL-481). 이 경우 기준을 알 수 없어 옮기지 않는다.
      if (!DEFAULT_BRANCH_NAMES.includes(branch)) {
        reasons.push({ id: "branch-unknown", brief: "기본 브랜치 정보 없는 작업 브랜치에 있음", text: `기본 브랜치 정보 없는 작업 브랜치 ${branch}에 있음. 기준 브랜치로 옮기려면 git remote set-head origin -a 후 git switch <기준 브랜치>` });
        return reasons;
      }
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
    reasons.push({ id: "upstream", brief: "추적 브랜치가 원격의 같은 브랜치가 아님", text: `추적 브랜치가 원격의 같은 브랜치가 아님(git branch -u origin/${name} 실행)` });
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

/**
 * 백그라운드 본체(CLI `apply-update`): 임시 HOME 시험 → 다른 세션·잠금 재확인 → 백업 → 전환 → 설치 → 완전 설치 확인 → 실패 시 복원.
 * 실행 중 이 파일 자체가 새 버전으로 바뀌므로 필요한 코드는 시작할 때 모두 읽혀 있어야 한다(동적 import 금지).
 * `listProcesses`·`stage`·`install`·`complete` 는 테스트가 대체할 때만 넘긴다.
 * @returns {string} 기록한 설치 상태. 미뤘으면 "deferred", 잠금을 잃었거나 할 일이 없으면 ""
 */
export function applyUpdate({ env = process.env, repo, token, self, listProcesses = psList, stage = stageCheck, install = makeInstall, complete = installComplete }) {
  const stateDir = stateDirFor(env, env.HOME || os.homedir());
  let state = readState(stateDir);
  if (state?.install_status !== "running" || !state.target_sha || !ownsLock(stateDir, token)) return "";
  const { target_sha: target, previous_sha: previous, checkout_sha: start, log_path: logPath } = state;
  const branch = state.install_branch ?? "";
  const onSource = () => (branch ? eligibleBranch(repo, env, ms) === branch : eligibleDetached(repo, env, ms));
  const resume = start === target && state.prior?.install_status === "running";
  const ms = APPLY_GIT_TIMEOUT_MS;
  const headIs = (sha) => git(repo, ["rev-parse", "HEAD"], env, ms).stdout === sha;
  let failure = "설치 명령이 실패함";
  const settle = (status, patch = {}) => {
    log(logPath, `result: ${status}`);
    // 잠금을 잃었으면 상태도 새 주인의 것이다.
    if (!ownsLock(stateDir, token)) return "";
    const last_update_result = settledResult(state, status, { now: Date.now(), reason: status === "halted" ? `${failure}. ${HALTED_REASON}` : failure });
    writeState(stateDir, { ...state, install_status: status, previous_sha: null, prior: undefined, pending_check: undefined, finished_at: iso(Date.now()), ...patch, last_update_result });
    if (status !== "halted") fs.rmSync(path.join(stateDir, BACKUP_DIR), { recursive: true, force: true });
    releaseLock(stateDir, token);
    return status;
  };
  const defer = (reason) => {
    log(logPath, `deferred: ${reason}`);
    if (!ownsLock(stateDir, token)) return "";
    writeState(stateDir, state.prior);
    recordSkip(stateDir, "deferred", reason, Date.now());
    fs.rmSync(path.join(stateDir, STAMP_FILE), { force: true });
    releaseLock(stateDir, token);
    return "deferred";
  };

  if (start !== target) {
    const problem = stage({ repo, target, env, stateDir, logPath });
    if (problem) {
      log(logPath, `stage failed: ${problem}`);
      failure = `새 버전의 사전 시험 실패(${problem})`;
      return settle("failed");
    }
  }
  const sessions = otherSessions({ listProcesses, self });
  if (sessions.reason) return defer(sessions.reason);
  if (!headIs(start) || !onSource()) return defer("시험하는 동안 체크아웃이 바뀜");
  const channel = channelOf(repo, env);
  if (channel.configError || channel.channel !== (state.channel ?? null)) return defer("시험하는 동안 채널 설정이 바뀜");

  let backup = null;
  try {
    // 이어서 하는 설치는 첫 시도의 백업을 남겨 둔다(사람이 복구할 때 쓴다).
    if (!resume) backup = takeBackup(repo, env, stateDir, previous);
  } catch {
    failure = "설치 전 백업을 만들지 못함";
    return settle("failed");
  }
  if (!ownsLock(stateDir, token)) return "";

  let exitCode = 1;
  const moved = start === target || (switchTo(repo, target, env, branch) && headIs(target));
  if (moved) {
    state = { ...state, checkout_sha: target };
    writeState(stateDir, state);
    try {
      exitCode = install({ repo, env, steps: INSTALL_STEPS, logPath });
    } catch {
      exitCode = 1;
    }
  }
  if (moved && exitCode === 0) {
    const status = installResult(headIs(target) && workingTreeIdle(repo, env, ms), () => complete({ repo, env }));
    return settle(status, { exit_code: 0, failed_attempts: status === "unknown" ? state.failed_attempts : 0, ...(status === "succeeded" && { installed_sha: target }) });
  }
  if (!ownsLock(stateDir, token)) return "";
  // 끊긴 설치를 이어서 한 경우에는 설정이 언제 바뀌었는지 알 수 없어 되돌리지 않는다.
  if (resume) return settle(state.failed_attempts >= MAX_IMMEDIATE_FAILURES ? "halted" : "failed", { exit_code: exitCode });
  let restored = false;
  try {
    restored = restore({ repo, env, backup, previous, target, branch });
  } catch {
    restored = false;
  }
  const reason = moved ? undefined : "체크아웃 전환이 거부됨. 설치 저장소의 무시된(ignored) 파일이 새 버전의 파일과 겹치는지 확인한다";
  if (reason) {
    log(logPath, reason);
    failure = reason;
  }
  return settle(restored ? "failed" : "halted", { exit_code: moved ? exitCode : null, reason, ...(restored && { checkout_sha: previous }) });
}

// git 은 기본으로 무시된(ignored) 사용자 파일을 말없이 덮어쓴다. 겹치면 옮기지 않고 실패하게 한다.
// 브랜치 설치본은 앞으로는 fast-forward 만 한다. back(복원)일 때만 브랜치를 이전 커밋으로 되돌린다. 부르는 쪽이 HEAD 가
// 우리가 옮긴 버전 그대로임을 확인하므로 사용자의 커밋은 사라지지 않는다.
function switchTo(repo, sha, env, branch, { back = false } = {}) {
  const how = !branch ? ["checkout", "--detach"] : back ? ["checkout", "-B", branch] : ["merge", "--ff-only"];
  const move = () => git(repo, [...how, "--quiet", "--no-overwrite-ignore", sha], env, APPLY_GIT_TIMEOUT_MS);
  return moveTo(repo, sha, move, env, APPLY_GIT_TIMEOUT_MS).ok;
}

// 등록된 모든 훅이 실행하는 파일. git 은 파일을 지우고 다시 쓰므로, 옮기는 동안 훅이 이 파일을 온전히 읽지 못할 수 있다.
const HOOK_ENTRY = "scripts/oh-my-ai.mjs";

// 진입 파일을 먼저 한 번에(rename) 바꿔 두고 옮긴다. git 은 이미 새 버전인 파일을 다시 쓰지 않는다.
// 수동 갱신(ohmyai update --apply)도 쓴다. 뒤로 가는 이동(복원)도 있으므로 방향은 부르는 쪽이 정한다.
// move 는 rev 로 옮기는 git 명령을 실행하고 { ok } 를 돌려준다. HEAD 가 실제로 rev 가 됐을 때만 ok 다.
export function moveTo(repo, rev, move, env, timeoutMs) {
  const run = (args) => git(repo, args, env, timeoutMs);
  const commit = (name) => run(["rev-parse", "--verify", "--quiet", `${name}^{commit}`]).stdout;
  const [from, to] = [commit("HEAD"), commit(rev)];
  let undo = null;
  try {
    if (from && to) undo = placeEntry(repo, from, to, run, env, timeoutMs);
  } catch {
    undo = null;
  }
  if (!undo) return { ok: false, err: `${HOOK_ENTRY} has local changes or could not be prepared` };
  const result = move();
  const head = commit("HEAD");
  if (head === to) return result;
  if (head === from) undo();
  return result.ok ? { ok: false, err: `HEAD did not move to ${to}` } : result;
}

// 진입 파일을 from 에서 to 버전으로 바꾸고 되돌리는 함수를 준다. 사용자가 고친 흔적이 있으면 아무것도 바꾸지 않고 null 이다.
function placeEntry(repo, from, to, run, env, timeoutMs) {
  const file = path.join(repo, HOOK_ENTRY);
  const [old, next] = [from, to].map((commit) => /^(100\d{3}) blob ([0-9a-f]+)\t/.exec(run(["ls-tree", "--full-tree", commit, "--", HOOK_ENTRY]).stdout)?.slice(1));
  if (!old || !next) return null;
  if (old.join() === next.join()) return () => {};
  // 바이트 그대로 다룬다. 줄바꿈 등의 변환은 git 이 꺼내고 넣을 때와 같게 맡긴다.
  const raw = (args, input) => spawnSync("git", args, { cwd: repo, env: withoutGitRepo(env), input, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  const isBlob = (body, blob) => raw(["hash-object", `--path=${HOOK_ENTRY}`, "--stdin"], body).stdout?.toString().trim() === blob;
  const setIndex = ([mode, blob]) => run(["update-index", "--cacheinfo", `${mode},${blob},${HOOK_ENTRY}`]).ok;
  const indexIs = ([mode, blob]) => run(["ls-files", "--stage", "--", HOOK_ENTRY]).stdout.startsWith(`${mode} ${blob} 0\t`);
  // 지금 내용이 expected 일 때만 바꾼다.
  const swap = (expected, body, mode) => {
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, body, { flag: "wx" });
      fs.chmodSync(temp, mode);
      if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file).equals(expected)) return false;
      fs.renameSync(temp, file);
      return true;
    } catch {
      return false;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };

  const out = raw(["cat-file", "--filters", `${to}:${HOOK_ENTRY}`]);
  if (out.status !== 0 || !isBlob(out.stdout, next[1])) return null;
  const mode = (next[0] === "100755" ? 0o777 : 0o666) & ~process.umask();
  const before = { body: fs.readFileSync(file), mode: fs.lstatSync(file).mode & 0o777 };
  const status = run(["status", "--porcelain", "--", HOOK_ENTRY]);
  if (!status.ok || status.stdout !== "" || !indexIs(old) || !isBlob(before.body, old[1])) return null;
  if (!setIndex(next)) return null;
  if (!swap(before.body, out.stdout, mode)) {
    setIndex(old);
    return null;
  }
  return () => {
    swap(out.stdout, before.body, before.mode);
    if (indexIs(next)) setIndex(old);
  };
}

// 종료 코드 0 뒤의 판정. 설치 중 트리가 바뀌었으면 어느 트리에서 돌았는지 모르므로 unknown, 필수 Skill 등이 덜 연결됐으면 warn.
function installResult(verified, complete) {
  if (!verified) return "unknown";
  try {
    return complete() ? "succeeded" : "warn";
  } catch {
    return "warn";
  }
}

// 새 버전을 임시 사본·임시 HOME 에서 설치해 본다. 통과하면 "", 아니면 이유. 네트워크는 쓰지 않는다.
// git worktree 는 .git/hooks 를 원본과 공유하므로 쓰지 않는다. 실제 설정을 건드리지 않게 환경 변수는 아래 값만 넘긴다.
export function stageCheck({ repo, target, env, stateDir, logPath, timeoutMs = STAGE_TIMEOUT_MS }) {
  const root = path.join(stateDir, STAGE_DIR);
  const [copy, home, tmp] = ["repo", "home", "tmp"].map((name) => path.join(root, name));
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  try {
    fs.rmSync(root, { recursive: true, force: true });
    for (const dir of [home, tmp]) fs.mkdirSync(dir, { recursive: true });
    const stageEnv = { HOME: home, PATH: env.PATH ?? process.env.PATH, TMPDIR: tmp, ...(env.LANG && { LANG: env.LANG }) };
    const run = (argv, input) => runLogged(argv, { cwd: copy, env: stageEnv, logPath, timeoutMs: left(), input }) === 0;
    const hook = (event, extra) => run([process.execPath, path.join(home, ".local", "bin", "oh-my-ai"), "hook", "claude", event], JSON.stringify({ hook_event_name: event, cwd: copy, ...extra }));
    const registered = (file, runtime, event) => JSON.stringify(JSON.parse(fs.readFileSync(path.join(home, file), "utf8")).hooks?.[event] ?? "").includes(`hook ${runtime} ${event}`);
    const settings = path.join(".claude", "settings.json");

    log(logPath, `stage ${target}`);
    if (!git(root, ["clone", "--quiet", "--local", "--no-checkout", repo, copy], stageEnv, left()).ok) return "시험용 사본을 만들지 못함";
    // 얕은 원본은 --local 이 무시되고, 원격 추적 ref(origin/<branch>)에만 있는 새 커밋은 복제되지 않는다. 대상 SHA 를 원본에서 명시해 받는다(원본은 읽기만 한다).
    if (!git(copy, ["fetch", "--quiet", "--no-tags", repo, target], stageEnv, left()).ok) return "시험용 사본에서 새 버전을 받지 못함";
    if (!git(copy, ["checkout", "--detach", "--quiet", target], stageEnv, left()).ok) return "시험용 사본에서 새 버전을 꺼내지 못함";
    if (!run(["make", ...INSTALL_STEPS])) return "설치 실패";
    if (!workingTreeIdle(copy, stageEnv, left())) return "설치가 추적 파일을 바꿈";
    if (!installComplete({ repo: copy, env: stageEnv, timeoutMs: left() })) return "필수 Skill 또는 doctor --strict 실패";
    if (!registered(settings, "claude", "SessionStart") || !registered(settings, "claude", "PreToolUse")
      || !registered(path.join(".codex", "hooks.json"), "codex", "SessionStart")) return "관리 훅 등록 누락";
    if (!hook("SessionStart", { source: "startup" }) || !hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "true" } })) return "훅 실행 실패";
    // argv[1] 에 경로를 두면 그 모듈이 자신을 CLI 로 실행한 것으로 본다. 그래서 두 번째 인자로 넘긴다.
    if (!run([process.execPath, "--input-type=module", "-e", "(await import(process.argv[2])).loadRepoConfig()", "stage", path.join(copy, "scripts", "lib", "knowledge-resolve.mjs")])) return "문서 저장소 설정을 읽지 못함";
    return "";
  } catch {
    return "시험 실행 오류";
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

// 완전 설치: 필수 Skill 원본이 모두 있고(확인 실패도 불합격) doctor --strict 가 통과해야 한다.
function installComplete({ repo, env, timeoutMs = STAGE_TIMEOUT_MS }) {
  const options = { cwd: repo, env: withoutGitRepo(env), encoding: "utf8", timeout: timeoutMs };
  const missing = spawnSync(process.execPath, [path.join(repo, "scripts", "lib", "skill-discovery.mjs"), "--missing-core", "--root", repo], options);
  if (missing.status !== 0 || missing.stdout.trim() !== "") return false;
  return spawnSync("bash", [path.join(repo, "setup.sh"), "--doctor", "--strict"], options).status === 0;
}

function makeInstall({ repo, env, steps, logPath }) {
  log(logPath, `make ${steps.join(" ")} start`);
  const code = runLogged(["make", ...steps], { cwd: repo, env: withoutGitRepo(env), logPath, timeoutMs: INSTALL_TIMEOUT_MS });
  log(logPath, `make ${steps.join(" ")} exit=${code}`);
  return code;
}

// 출력은 파일로 바로 보낸다. 파이프로 받으면 시간 초과 뒤에도 손자 프로세스가 파이프를 놓을 때까지 기다리게 된다.
function runLogged(argv, { cwd, env, logPath, timeoutMs, input }) {
  const fd = fs.openSync(logPath, "a");
  try {
    const result = spawnSync(argv[0], argv.slice(1), { cwd, env, input, timeout: timeoutMs, stdio: [input === undefined ? "ignore" : "pipe", fd, fd] });
    return result.status ?? 1;
  } finally {
    fs.closeSync(fd);
  }
}

function log(logPath, message) {
  try {
    fs.appendFileSync(logPath, `[${iso(Date.now())}] ${message}\n`);
  } catch {
    // 로그를 못 남겨도 갱신·복원은 계속한다.
  }
}

// setup.sh 와 같은 기본값.
function installDirs(env) {
  const home = env.HOME || os.homedir();
  return {
    claude: env.CLAUDE_DIR || path.join(home, ".claude"),
    codex: env.CODEX_DIR || path.join(home, ".codex"),
    agents: env.AGENT_DIR || path.join(home, ".agents"),
    bin: env.LOCAL_BIN || path.join(home, ".local", "bin"),
  };
}

function fileState(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { kind: "none", body: "" };
  if (stat.isSymbolicLink()) return { kind: "link", body: fs.readlinkSync(file) };
  return { kind: "file", body: fs.readFileSync(file, "latin1"), mode: stat.mode & 0o777 };
}

const sameFile = (a, b) => a.kind === b.kind && a.body === b.body;

// 설치기가 링크를 만드는 폴더의 심링크 목록.
function listLinks(repo, env) {
  const { claude, codex, agents, bin } = installDirs(env);
  const dirs = [claude, path.join(claude, "skills"), codex, agents, path.join(agents, "skills"), bin, path.join(repo, ".git", "hooks")];
  return dirs.filter((dir) => fs.existsSync(dir)).flatMap((dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => path.join(dir, entry.name)));
}

// 백업 뒤 새로 생긴 링크 중 이 저장소를 가리키는 것.
function addedLinks(repo, env, before) {
  return listLinks(repo, env).filter((link) => !before.includes(link) && path.resolve(path.dirname(link), fs.readlinkSync(link)).startsWith(`${repo}${path.sep}`));
}

// 설정에 비밀값이 있을 수 있어 0700/0600 으로 두고 내용은 로그에 쓰지 않는다.
function takeBackup(repo, env, stateDir, previous) {
  const dir = path.join(stateDir, BACKUP_DIR);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { mode: 0o700 });
  const { claude, codex } = installDirs(env);
  const files = [
    { runtime: "claude", file: path.join(claude, "settings.json"), source: "claude/settings.json" },
    { runtime: "codex", file: path.join(codex, "hooks.json"), source: "codex/hooks.json" },
  ].map((item) => ({ ...item, before: fileState(item.file) }));
  for (const { runtime, before } of files) {
    if (before.kind === "file") fs.writeFileSync(path.join(dir, `${runtime}.json`), before.body, { encoding: "latin1", mode: 0o600 });
  }
  const links = listLinks(repo, env);
  fs.writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify({ previous_sha: previous, files: files.map(({ runtime, file, before }) => ({ runtime, file, kind: before.kind, ...(before.kind === "link" && { to: before.body }) })), links }, null, 2)}\n`, { mode: 0o600 });
  return { dir, files, links };
}

// 전환 전으로 되돌린다. HEAD·작업 트리·설정 조건이 하나라도 어긋나면 아무것도 바꾸지 않고 false(→ halted).
// 설정·링크를 먼저 되돌리고 체크아웃을 마지막에 옮긴다. 그 체크아웃이 거부되면 설정은 이전, HEAD 는 새 버전인 채로 false 다.
function restore({ repo, env, backup, previous, target, branch }) {
  const ms = APPLY_GIT_TIMEOUT_MS;
  const at = (sha) => git(repo, ["rev-parse", "HEAD"], env, ms).stdout === sha && workingTreeIdle(repo, env, ms);
  if (previous !== target && at(previous)) return true; // 전환 자체가 되지 않아 바뀐 것이 없다.
  if (!at(target)) return false;
  // 그 사이 사용자가 다른 브랜치로 옮겼으면 되돌리지 않는다.
  if (branch && eligibleBranch(repo, env, ms) !== branch) return false;
  const changed = backup.files.filter(({ file, before }) => !sameFile(fileState(file), before));
  // 지금 내용이 "백업 + 관리 훅 병합" 결과와 다르면 사람이 고친 것이다.
  if (!changed.every((item) => item.before.kind !== "link" && sameFile(fileState(item.file), mergedByInstaller(repo, env, backup.dir, item)))) return false;

  for (const { file, before } of changed) {
    if (before.kind === "none") {
      fs.unlinkSync(file);
      continue;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, before.body, { encoding: "latin1", mode: 0o600 });
    fs.chmodSync(tmp, before.mode);
    fs.renameSync(tmp, file);
  }
  for (const link of addedLinks(repo, env, backup.links)) fs.unlinkSync(link);
  if (previous === target) return true;
  return switchTo(repo, previous, env, branch, { back: true }) && at(previous);
}

// 디스크의 백업과 비교해 설정·링크가 previous 때와 같은지 본다. 확인할 수 없으면 false.
function matchesBackup(repo, env, stateDir, previous) {
  try {
    const dir = path.join(stateDir, BACKUP_DIR);
    const { previous_sha: sha, files, links } = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    return sha === previous && addedLinks(repo, env, links).length === 0 && files.every(({ runtime, file, kind, to }) =>
      sameFile(fileState(file), { kind, body: kind === "file" ? fs.readFileSync(path.join(dir, `${runtime}.json`), "latin1") : to ?? "" }));
  } catch {
    return false;
  }
}

// 설치기가 백업에서 만들었을 내용을 백업 폴더의 사본에서 다시 만든다.
function mergedByInstaller(repo, env, dir, { runtime, source, before }) {
  const copy = path.join(dir, `${runtime}.merged.json`);
  if (before.kind === "file") fs.writeFileSync(copy, before.body, { encoding: "latin1", mode: 0o600 });
  spawnSync(process.execPath, [path.join(repo, "scripts", "merge-runtime-hooks.mjs"), "--mode", "merge", "--runtime", runtime, "--source", path.join(repo, source), "--target", copy], { env, stdio: "ignore", timeout: APPLY_GIT_TIMEOUT_MS });
  return fileState(copy);
}

/**
 * 이전 버전의 설치 스크립트가 새 버전으로 옮긴 뒤 부르는 마지막 단계(CLI `finish-install`). 새 흐름(applyUpdate)은 부르지 않는다.
 * 상태가 다르거나 새 흐름의 상태(target_sha 있음)면 아무것도 바꾸지 않는다.
 * @returns {boolean} 설치가 성공으로 기록됐으면 true
 */
export function finishInstall({ env = process.env, sha, exitCode, verified = true, now = Date.now(), complete = installComplete } = {}) {
  try {
    const stateDir = stateDirFor(env, env.HOME || os.homedir());
    const state = readState(stateDir);
    if (!state || state.target_sha || state.checkout_sha !== sha || state.install_status !== "running") return false;
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const status = exitCode !== 0 ? "failed" : installResult(verified === true, () => complete({ repo, env }));
    const written = writeState(stateDir, {
      ...state,
      install_status: status,
      installed_sha: status === "succeeded" ? sha : state.installed_sha,
      finished_at: iso(now),
      exit_code: exitCode,
      failed_attempts: status === "failed" ? failedAttempts(state) + 1 : status === "unknown" ? failedAttempts(state) : 0,
      last_update_result: settledResult(state, status, { now, reason: "설치 명령이 실패함" }),
    });
    fs.rmSync(path.join(stateDir, LOCK_FILE), { force: true });
    return written && status === "succeeded";
  } catch {
    return false;
  }
}

/**
 * 하네스가 관리하는 detached 체크아웃의 현재 HEAD를 기록한다. setup 마지막 단계에서 한 번 실행한다.
 *   node scripts/lib/session-start-auto-update.mjs record-managed-head
 * 정식 원격(canonicalOrigin)이고 깨끗한 detached 체크아웃일 때만 쓴다. 그 밖에는 아무것도 쓰지 않는다.
 * 같은 SHA의 기존 기록은 보존하되, 사람이 해결하고 다시 설치한 것이므로 halted·warn 은 unknown 으로 푼다(halted 의 유일한 해제 방법).
 * SHA가 다르면 설치 상태를 unknown 으로 둬서 다음 세션에 설치를 다시 확인하게 한다.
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
    // 브랜치 설치본은 새로 기록하지 않는다. 멈춘(halted·warn) 기록을 사람이 해결하고 다시 설치했을 때만 풀어 준다.
    const branch = eligibleBranch(target.dir, env, gitTimeoutMs);
    if (!branch && !eligibleDetached(target.dir, env, gitTimeoutMs)) return false;
    const head = git(target.dir, ["rev-parse", "--verify", "--quiet", "HEAD"], env, gitTimeoutMs);
    if (!head.ok || !isSha(head.stdout)) return false;
    const stateDir = stateDirFor(env, home);
    if (!ensureWritableDir(stateDir)) return false;
    const previous = readState(stateDir);
    if (branch && !(previous?.install_branch === branch && ["halted", "warn"].includes(previous.install_status))) return false;
    const keep = previous && previous.checkout_sha === head.stdout && !["halted", "warn"].includes(previous.install_status) ? previous : null;
    return writeState(stateDir, keep ? { ...keep, install_branch: undefined } : {
      checkout_sha: head.stdout,
      installed_sha: null,
      install_status: "unknown",
      steps: null,
      started_at: null,
      finished_at: null,
      exit_code: null,
      log_path: null,
      runtime_loaded: "unknown",
      install_branch: branch || undefined,
    });
  } catch {
    return false;
  }
}

// SessionStart 훅 제한(5초) 안에는 끝나지 않으므로 분리 프로세스로 넘기고, 결과는 상태 파일과 로그에 남긴다.
function spawnApply({ repo, env, token, self }) {
  return spawnDetached([process.execPath, fileURLToPath(import.meta.url), "apply-update", repo, token, String(self)], withoutGitRepo(env));
}

function withoutGitRepo(env) {
  const childEnv = { ...env };
  for (const name of INHERITED_GIT_REPO_ENV) delete childEnv[name];
  return childEnv;
}

function psList() {
  const result = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,uid=,stat=,args="], { encoding: "utf8", timeout: 1000, maxBuffer: 16 * 1024 * 1024 });
  return !result.error && result.status === 0 ? result.stdout : null;
}

// Claude·Codex 실행 파일 또는 옛 실행 형태(node .../cli.js). 넓게 잡는다: 잘못 잡으면 미룰 뿐이지만 놓치면 그 세션의 파일이 바뀐다.
const AGENT_PROCESS = /(^|\/)(claude|codex)(\s|$)|claude-code\/cli\.js|@openai\/codex/;
// 셸은 세션이 아니다. `sh -c <스크립트>` 의 스크립트 안에 이름이 들어 있을 뿐이다. 셸이 띄운 세션은 자기 행으로 따로 나온다.
const SHELL_PROCESS = /^-?(\S*\/)?(sh|bash|zsh|dash|ash|ksh|fish)(\s|$)/;

// npm 으로 설치한 Codex 의 실행 껍데기(node .../@openai/codex/bin/codex.js). ps 에는 심링크 경로(node .../bin/codex)로 나올 수 있어 풀어 본다.
function isCodexLauncher(args) {
  const script = /^(?:\S*\/)?node\s+(\S+)/.exec(args)?.[1];
  if (!script) return false;
  try {
    return /\/@openai\/codex\//.test(path.isAbsolute(script) && fs.existsSync(script) ? fs.realpathSync(script) : script);
  } catch {
    return false;
  }
}

// 같은 사용자의 다른 Claude·Codex 세션이 있거나 알 수 없으면 reason 을 준다.
// 내 세션(self)은 부모를 따라 올라가 처음 만나는 하나다. 백그라운드에서는 훅이 찾은 값을 받는다.
function otherSessions({ listProcesses, self }) {
  const rows = new Map();
  for (const line of (listProcesses() ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match) rows.set(Number(match[1]), { ppid: Number(match[2]), uid: Number(match[3]), args: match[5], agent: !match[4].startsWith("Z") && !SHELL_PROCESS.test(match[5]) && AGENT_PROCESS.test(match[5]) });
  }
  if (rows.size === 0) return { reason: "실행 중인 세션을 확인하지 못함" };
  let own = self;
  for (let pid = process.pid, depth = 0; !own && rows.has(pid) && depth < 100; pid = rows.get(pid).ppid, depth += 1) {
    if (rows.get(pid).agent) own = pid;
  }
  if (!own) return { reason: "이 세션의 프로세스를 찾지 못함" };
  // 바로 위 부모가 내 Codex 를 띄운 껍데기면 같은 세션이다. 그 밖의 조상·Codex 는 다른 세션으로 센다.
  const parent = rows.get(own)?.ppid;
  const launcher = /(^|\/)codex(\s|$)/.test(rows.get(own)?.args ?? "") && isCodexLauncher(rows.get(parent)?.args ?? "") ? parent : null;
  const others = [...rows].filter(([pid, row]) => row.agent && pid !== own && pid !== launcher && row.uid === process.getuid()).map(([pid]) => pid);
  return others.length > 0 ? { reason: `다른 Claude·Codex 세션 ${others.length}개 실행 중(PID ${others.slice(0, 5).join(", ")})` } : { self: own };
}

// 전환 도중 끊겨 작업 트리가 섞였을 수 있으면 true. 어느 쪽 파일인지 알 수 없어 자동으로 고치지 않는다.
function checkoutInterrupted(repo, env, timeoutMs, state, now) {
  if (state?.install_status !== "running" || !isStale(state.started_at, now) || !state.target_sha || state.target_sha === state.previous_sha) return false;
  const run = (args) => git(repo, args, env, timeoutMs);
  const ref = run(["symbolic-ref", "--quiet", "HEAD"]);
  if (state.install_branch ? ref.stdout !== `refs/heads/${state.install_branch}` : ref.status !== 1) return false;
  if (![state.previous_sha, state.target_sha].includes(run(["rev-parse", "HEAD"]).stdout)) return false;
  const lock = run(["rev-parse", "--git-path", "index.lock"]);
  const status = run(["status", "--porcelain", "--untracked-files=normal"]);
  return (lock.ok && fs.existsSync(path.resolve(repo, lock.stdout))) || (status.ok && status.stdout !== "");
}

function halt(stateDir, state, now) {
  const last_update_result = updateResult("failed", { now, from: state.previous_sha, to: targetOf(state), channel: state.channel, reason: HALTED_REASON });
  const halted = { ...state, install_status: "halted", previous_sha: null, prior: undefined, pending_check: undefined, finished_at: iso(now), last_update_result };
  writeState(stateDir, halted);
  return statusNote(halted, now);
}

// 이 상태가 관리하는 HEAD 인지. 전환·복원 직후 끊기면 checkout_sha 를 못 고쳤을 수 있어 진행 중이던 두 버전도 인정한다.
function managesHead(state, head) {
  return Boolean(state) && !state.install_branch && (state.checkout_sha === head || (state.install_status === "running" && [state.target_sha, state.previous_sha].includes(head)));
}

// 마지막으로 시도한 버전. 필드가 없던 옛 상태 파일은 checkout_sha 가 시도한 버전이다.
function targetOf(state) {
  return state.target_sha ?? state.checkout_sha;
}

function note(message) {
  return { applied: false, message };
}

// 설치가 확정되지 않았으면 true. running 은 아직 신선하면 다른 세션이 진행 중이므로 false(잠금이 막는다).
function installNeeded(state, now) {
  if (!state) return false;
  if (state.install_status === "running") return isStale(state.started_at, now);
  // warn·halted 는 다시 설치해도 풀리지 않으므로 재설치 대상이 아니다.
  if (["warn", "halted"].includes(state.install_status)) return false;
  return !(state.install_status === "succeeded" && state.installed_sha === state.checkout_sha);
}

// 대상 SHA(targetOf)의 실패 횟수. 횟수 필드가 없던 옛 상태 파일의 failed 는 1회로 본다.
function failedAttempts(state) {
  if (!state) return 0;
  if (Number.isInteger(state.failed_attempts) && state.failed_attempts >= 0) return state.failed_attempts;
  return state.install_status === "failed" ? 1 : 0;
}

function statusNote(state, now) {
  if (!state || (state.install_status === "succeeded" && state.installed_sha === state.checkout_sha)) return NONE;
  if (state.install_status === "halted") {
    const backup = path.join(path.dirname(state.log_path ?? ""), BACKUP_DIR);
    return note(`oh-my-ai 자동 갱신 멈춤: 이전 버전 복원을 끝내지 못함. 자동으로 다시 시도하지 않는다. 할 일: 설치 저장소에서 git status 확인 → 필요한 변경 보관 → make install-shared (백업: ${backup}, 로그: ${state.log_path})`);
  }
  const label = state.install_status === "running" && !isStale(state.started_at, now)
    ? "설치 진행 중, 최신 안전장치 적용 미확정"
    : state.install_status === "failed"
      ? `설치 실패, 최신 안전장치 미적용${state.reason ? `(${state.reason})` : ""} — 로그에서 원인을 해결하면 마지막 시도 6시간 뒤 다시 설치한다 (log: ${state.log_path})`
      : state.install_status === "warn"
        ? `설치는 끝났지만 완전한 설치를 확인하지 못함(warn) — ohmyai doctor 로 빠진 항목을 해결한 뒤 make install-shared (log: ${state.log_path})`
        : "설치 상태 불명확, 최신 안전장치 적용 미확정";
  return note(`oh-my-ai ${label}`);
}

// ---- 마지막 갱신 결과(last_update_result). 표시용이다. 갱신·재시도·잠금 판단에는 쓰지 않는다. ----
const RESULT_TEXT = {
  updated: "새 버전으로 갱신됨",
  already_latest: "이미 최신",
  channel_blocked: "채널이 맞지 않아 갱신 안 함",
  remote_unknown: "원격을 확인하지 못함",
  failed: "갱신·설치 실패",
};
const FETCH_FAILED = "원격에서 새 버전 정보를 받지 못함(네트워크·접근 권한·원격 브랜치 확인)";
const HALTED_REASON = "이전 버전 복원을 끝내지 못해 자동 갱신을 멈춤";

function updateResult(result, { now, from, to, channel, reason, reinstalled = false }) {
  return { result, at: iso(now), from_sha: from ?? null, to_sha: to ?? null, channel: channel ?? null, reinstalled, reason: reason || null };
}

// 이전 버전의 하네스가 코드만 옮기고 설치하지 않은 버전. 없으면 null. 설치를 시작하면 checkout_sha 가 생기고 그때부터는 install_status 를 본다.
function codeOnlySha(file) {
  const last = file?.last_update_result;
  if (!last || isSha(file.checkout_sha)) return null;
  const sha = last.code_only_sha ?? (last.result === "updated" ? last.to_sha : null);
  return isSha(sha) ? sha : null;
}

// 막힘·원격 실패 같은 다른 결과가 "코드만 옮겨짐" 을 지우지 않게 이어 적는다.
function keepCodeOnly(file, result) {
  const sha = codeOnlySha(file);
  return sha ? { ...result, code_only_sha: sha } : result;
}

// 조상이 아니라고 확인된 것(1)과 확인하지 못한 것을 나눈다.
function notAncestor({ status }, branch, hint = "") {
  return status === 1
    ? ["channel_blocked", `설치본이 origin/${branch} 의 이력에 없음${hint && `. ${hint}`}`]
    : ["remote_unknown", `설치본이 origin/${branch} 의 이력에 있는지 확인하지 못함`];
}

// 끝난 설치의 결과. 판정할 수 없으면 undefined(필드를 남기지 않는다).
function settledResult(state, status, { now, reason }) {
  const to = targetOf(state);
  const from = state.previous_sha;
  const result = (name, why, reinstalled) => updateResult(name, { now, from, to, channel: state.channel, reason: why, reinstalled });
  if (["failed", "halted"].includes(status)) return result("failed", reason);
  if (status === "warn") return result("failed", "설치 명령은 끝났지만 완전한 설치를 확인하지 못함");
  if (status !== "succeeded" || !from) return undefined;
  if (from !== to) return result("updated");
  // 같은 버전을 다시 설치했을 뿐이다. 최신인지는 원격을 본 결과를 따른다.
  return state.pending_check ? result(state.pending_check[0], state.pending_check[1], true) : undefined;
}

function sameState(a, b) {
  const [x, y] = [a, b].map((state) => JSON.stringify({ ...state, last_update_result: undefined }));
  return x === y;
}

function readStateFile(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE), "utf8"));
  } catch (error) {
    return error.code === "ENOENT" ? {} : null;
  }
}

// 잠금 밖에서 결과만 덧붙인다. 다른 실행이 잠금을 쥐었거나(오래된 것도 뺏지 않는다) 상태를 바꿨으면 기록을 포기한다.
// 관리 기록(checkout_sha)이 없으면 결과만 든 파일을 둔다. readState 는 그런 파일을 null 로 읽으므로 관리 대상이 되지 않는다.
function recordResult(stateDir, state, last_update_result) {
  try {
    const token = randomUUID();
    fs.writeFileSync(path.join(stateDir, LOCK_FILE), `${token}\n`, { flag: "wx" });
    try {
      const current = readStateFile(stateDir);
      const untouched = state ? sameState(current, state) : current && Object.keys(current).every((key) => key === "last_update_result");
      if (untouched) writeState(stateDir, { ...current, last_update_result: keepCodeOnly(current, last_update_result) });
    } finally {
      releaseLock(stateDir, token);
    }
  } catch {
    // 결과를 남기지 못해도 세션과 갱신은 그대로 간다.
  }
}

/**
 * doctor 표시용 한 줄. 읽기만 하며 종료 코드에는 쓰지 않는다. 확정된 성공이 아니면 WARN 을 붙인다.
 * @param {{env?: Record<string, string|undefined>, headSha?: string|null, now?: number}} [options]
 */
export function autoUpdateResultLine({ env = process.env, headSha = null, now = Date.now() } = {}) {
  const line = (text) => `  자동 갱신 결과 ${text}`;
  const short = (sha) => (isSha(sha) ? sha.slice(0, 12) : "없음");
  const file = readStateFile(stateDirFor(env, env.HOME || os.homedir()));
  if (!file || typeof file !== "object") return line("WARN 상태 파일을 읽지 못함");
  const managed = isSha(file.checkout_sha);
  const status = managed ? file.install_status : null;
  const installed = managed ? ` · 설치 SHA ${short(file.installed_sha)}` : "";
  const last = file.last_update_result;
  if (!Object.hasOwn(RESULT_TEXT, last?.result ?? "")) {
    if (!managed) return line("기록 없음(아직 확인한 적 없음)");
    if (status === "running") return line(isStale(file.started_at, now) ? `WARN 설치가 중간에 끊김${installed}` : `진행 중, 결과 아직 없음${installed}`);
    return line(`${status === "succeeded" ? "" : "WARN "}판정 기록 없음(설치 상태 ${status})${installed}`);
  }
  const good = ["updated", "already_latest"].includes(last.result);
  const codeOnly = codeOnlySha(file) !== null;
  const unsettled = good && (codeOnly || (managed && !(status === "succeeded" && file.installed_sha === file.checkout_sha)));
  const moved = good && headSha && last.to_sha !== headSha;
  const what = `${RESULT_TEXT[last.result]}${last.reinstalled ? "(같은 버전을 다시 설치함)" : ""}${last.result === "updated" ? ` ${short(last.from_sha)}→${short(last.to_sha)}` : ""}`;
  const reason = last.reason ? ` · ${good ? "참고" : "원인"}: ${String(last.reason).replace(/\s+/g, " ").slice(0, 300)}` : "";
  const extra = `${unsettled ? ` · 설치가 확정되지 않음(${codeOnly ? "코드만 옮겨짐" : `상태 ${status}`})` : ""}${moved ? ` · 그 뒤 설치본이 바뀜(현재 ${short(headSha)})` : ""}`;
  return line(`${good && !unsettled && !moved ? "" : "WARN "}${what} · ${last.at}${installed}${reason}${extra}`);
}

/**
 * status 표시용. 읽기만 하고 원격을 부르지 않는다. 경로·사용자 이름·프로세스 번호는 넣지 않는다.
 * @param {{env?: Record<string, string|undefined>, channel: ReturnType<typeof resolveUpdateChannel>}} options
 *   channel 은 로컬에 받아 둔 ref 로 판정한 값이다. 대상 SHA 를 모르면 null 이고 target_note 가 "확인 안 됨" 이다.
 */
export function autoUpdateStatus({ env = process.env, channel, now = Date.now() }) {
  const stateDir = stateDirFor(env, env.HOME || os.homedir());
  const file = readStateFile(stateDir);
  const managed = isSha(file?.checkout_sha);
  const result = Object.hasOwn(RESULT_TEXT, file?.last_update_result?.result ?? "") ? file.last_update_result : null;
  const skip = readSkipFile(stateDir).last_skip;
  const skippedLater = ["skipped", "deferred"].includes(skip?.result) && !(Date.parse(result?.at) > Date.parse(skip.at));
  const last = skippedLater ? skip : result;
  const outcome = !last ? null
    : skippedLater ? skip.result
      : ["updated", "already_latest"].includes(last.result) ? "success"
        : last.result === "channel_blocked" ? "skipped" : "failed";
  const stamp = readStamp(path.join(stateDir, STAMP_FILE));
  const confirmed = managed && file.install_status === "succeeded" && isSha(file.installed_sha) && file.installed_sha === channel.headSha;
  const running = managed && file.install_status === "running" && !isStale(file.started_at, now);
  return {
    installed_sha: managed && isSha(file.installed_sha) ? file.installed_sha : null,
    checkout_sha: channel.headSha,
    install_status: managed ? file.install_status : null,
    target_sha: channel.refSha,
    target_note: channel.refSha ? "로컬에 받아 둔 기준(최신 여부는 확인 안 함)" : "확인 안 됨",
    channel: channel.channel,
    mode: updateMode(env, managed && file.install_status === "halted"),
    last_checked_at: stamp !== null ? iso(stamp) : result?.at ?? null,
    last_result: last && { outcome, result: last.result, at: last.at, reason: last.reason ?? null },
    // 지금 체크아웃된 버전이 설치까지 확인됐는지: confirmed | running | unconfirmed
    install_state: running ? "running" : confirmed ? "confirmed" : "unconfirmed",
  };
}

// 자동·수동·끔과, 실제로 자동으로 도는지. 판정 순서는 attemptAutoUpdate 와 같다.
function updateMode(env, halted) {
  const policy = policyOf(env);
  const on = env[AUTO_UPDATE_ENV] === "1";
  const mode = (value, reason = null) => ({ value, active: value === "auto" && !reason, reason });
  if (policy === "ERR") return mode("unknown", "설정 파일을 읽지 못함");
  if (policy === "OFF") return mode("off");
  if (policy === "CHECK" || (policy === null && !on)) return mode("manual");
  if (!on) return mode("auto", `실행 스위치 ${AUTO_UPDATE_ENV}=1 이 없음`);
  if (CI_ENV_NAMES.some((name) => env[name])) return mode("auto", "CI 환경에서는 실행하지 않음");
  return mode("auto", halted ? HALTED_REASON : null);
}

const MODE_TEXT = { auto: "자동", manual: "수동", off: "끔", unknown: "확인 안 됨" };
const OUTCOME_TEXT = { success: "성공", failed: "실패", skipped: "건너뜀", deferred: "미룸" };

export function autoUpdateModeText({ value, active, reason }) {
  return `${MODE_TEXT[value]} · 자동 실행 ${active ? "동작함" : `동작 안 함${reason ? `(${reason})` : ""}`}`;
}

export function autoUpdateStatusLines(s) {
  const short = (sha) => sha?.slice(0, 12) ?? "확인 안 됨";
  const last = s.last_result;
  const install = { running: "설치 진행 중", unconfirmed: "설치 미확정" }[s.install_state];
  const what = last && [OUTCOME_TEXT[last.outcome], RESULT_TEXT[last.result], last.outcome === "success" && install, last.at, last.reason].filter(Boolean).join(" · ");
  return [
    `  설치 SHA         ${short(s.installed_sha)} (체크아웃 ${short(s.checkout_sha)})${install ? ` · ${install}` : ""}`,
    `  대상 SHA         ${short(s.target_sha)}${s.target_sha ? ` (${s.target_note})` : ""}`,
    `  채널             ${s.channel ?? "미설정"}`,
    `  방식             ${autoUpdateModeText(s.mode)}`,
    `  마지막 확인      ${s.last_checked_at ?? "기록 없음"}`,
    `  마지막 결과      ${what ?? "기록 없음"}`,
  ];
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

// 잠금: wx(O_EXCL)로 만들고 주인 표시(token)를 쓴다. 30분보다 오래된 잠금은 회수한다(중단된 설치가 영원히 막지 않게).
// 반환: token(획득), "busy"(다른 세션 진행 중), null(잠금 파일을 만들 수 없음).
function acquireLock(stateDir, now) {
  const lockPath = path.join(stateDir, LOCK_FILE);
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, `${token}\n`, { flag: "wx" });
      return token;
    } catch (error) {
      if (error.code !== "EEXIST") return null;
      // 확인과 삭제 사이에 다른 세션이 새로 잡은 잠금을 지우지 않게, 옮긴 뒤 옮긴 파일의 시각을 다시 본다.
      const moved = `${lockPath}.${token}`;
      const expired = (file) => now - fs.statSync(file).mtimeMs > LOCK_STALE_MS;
      try {
        if (!expired(lockPath)) return "busy";
        fs.renameSync(lockPath, moved);
        if (!expired(moved)) {
          fs.linkSync(moved, lockPath);
          return "busy";
        }
      } catch {
        // 다른 세션이 먼저 회수했다. 한 번만 다시 시도한다.
      } finally {
        fs.rmSync(moved, { force: true });
      }
    }
  }
  return "busy";
}

function ownsLock(stateDir, token) {
  try {
    return fs.readFileSync(path.join(stateDir, LOCK_FILE), "utf8").trim() === token;
  } catch {
    return false;
  }
}

function releaseLock(stateDir, token) {
  if (ownsLock(stateDir, token)) fs.rmSync(path.join(stateDir, LOCK_FILE), { force: true });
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

// 설치된 CLI 링크 또는 기존 Claude 지침 링크로 체크아웃 후보를 찾는다.
// 두 링크가 서로 다른 체크아웃을 가리키면 자동 갱신하지 않는다.
// 링크 위치만으로는 대상을 정하지 않는다. 세 조건을 모두 만족해야 한다.
//   1) CLI·Claude 링크가 각각 설치 계약의 경로를 가리키고, Git 최상위가 그 체크아웃 자신이다.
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
  try {
    const candidates = [];
    for (const [link, suffix] of [
      [path.join(home, ".local", "bin", "oh-my-ai"), path.join("scripts", "oh-my-ai.mjs")],
      [path.join(home, ".claude", "CLAUDE.md"), path.join("claude", "CLAUDE.md")],
    ]) {
      let stat;
      try { stat = fs.lstatSync(link); } catch (error) {
        if (error.code === "ENOENT") continue;
        return null;
      }
      if (!stat.isSymbolicLink()) continue;
      const target = fs.realpathSync(link);
      const repo = path.dirname(path.dirname(target));
      if (path.join(repo, suffix) !== target) return null;
      candidates.push(repo);
    }
    if (!candidates.length || candidates.some((repo) => repo !== candidates[0])) return null;
    const repo = candidates[0];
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

// CLI 진입점. import 로 불릴 때는 아무 일도 하지 않는다.
//   record-managed-head                                          setup 마지막 단계
//   apply-update <repo> <lock-token> <session-pid>               세션 시작 훅이 백그라운드로 실행
//   finish-install <checkout-sha> <exit-code> <verified 1|0>     이전 버전의 설치 스크립트만 호출. verified 생략은 미검증이다.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, arg1, arg2, arg3] = process.argv.slice(2);
  if (command === "record-managed-head") {
    const ok = recordManagedHead({ env: process.env });
    console.log(ok
      ? "managed-head recorded (자동 갱신 대상으로 기록했다)"
      : "managed-head not recorded (정식 원격의 깨끗한 detached 체크아웃이 아니라서 아무것도 쓰지 않았다)");
  } else if (command === "apply-update") {
    applyUpdate({ repo: arg1, token: arg2, self: Number(arg3) });
  } else if (command === "finish-install") {
    const ok = finishInstall({ env: process.env, sha: arg1, exitCode: Number(arg2), verified: arg3 === "1" });
    console.log(ok ? "install succeeded (기록했다)" : "install not succeeded (실패·불완전·미검증·대상 아님, 기록했다)");
  } else {
    console.error("usage: node scripts/lib/session-start-auto-update.mjs record-managed-head | apply-update <repo> <token> <pid> | finish-install <sha> <code> <verified 1|0>");
    process.exitCode = 2;
  }
}
