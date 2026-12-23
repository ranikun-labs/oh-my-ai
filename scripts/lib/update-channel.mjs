// 설치 채널(DEV·PROD) 판정. 읽기 전용이다: 파일·ref 를 바꾸지 않고 네트워크도 쓰지 않는다(로컬에 받아 둔 ref 만 본다).
// 채널은 사용자 설정 update.channel 로만 정한다. 브랜치 이름으로 추측하지 않는다(고정 checkout 에는 브랜치가 없다).
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { ConfigError, configFilePath, readConfigFile } from "./oh-my-ai-config.mjs";

export const UPDATE_CHANNEL_BRANCHES = Object.freeze({ dev: "dev", prod: "main" });
// prod 준비 여부는 커밋 번호가 아니라 origin/main 에 이 파일이 들어 있는지로 본다. 파일을 옮기면 이 값도 바꾼다.
export const CHANNEL_MARKER = "scripts/lib/update-channel.mjs";
const GIT_TIMEOUT_MS = 3000;
const INHERITED_GIT_REPO_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

function gitIn(repoRoot, env) {
  // 일부만 받은(partial) 클론이 확인 중 몰래 받지 않도록 lazy fetch 를 끈다.
  const childEnv = { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const name of INHERITED_GIT_REPO_ENV) delete childEnv[name];
  return args => {
    const r = spawnSync("git", ["-C", repoRoot, ...args], { env: childEnv, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    return { status: r.error ? null : r.status, out: (r.stdout || "").trim() };
  };
}

function readChannel(env) {
  try {
    return { channel: readConfigFile(configFilePath(env))["update.channel"] ?? null, configError: null };
  } catch (error) {
    if (error instanceof ConfigError) return { channel: null, configError: error.message };
    throw error;
  }
}

/**
 * 갱신은 state 가 "ready" 이고 installed 가 "same" 또는 "behind" 일 때만 허용한다. ready 여도 mismatch·unknown 이면 옮기지 않는다.
 *  - unset: 채널 미설정. 설정 파일이 깨진 경우도 같으며 이때 configError 가 있다.
 *  - ready: 기준 ref 를 확인했다(prod 는 그 ref 에 채널 기능이 들어 있음까지).
 *  - not-ready: prod 인데 origin/main 에 채널 기능이 아직 없다.
 *  - unknown: 확인하지 못했다(reason). 준비됨으로 보지 않는다.
 * installed 는 설치본(HEAD)과 기준 ref 의 관계다: same | behind(ref 이력 안) | mismatch(ref 이력에 없음) | unknown.
 *
 * @param {{repoRoot: string, env?: Record<string, string|undefined>}} options
 * @returns {{channel: "dev"|"prod"|null, state: "unset"|"ready"|"not-ready"|"unknown", branch: string|null, ref: string|null,
 *   refSha: string|null, headSha: string|null, installed: "same"|"behind"|"mismatch"|"unknown", reason: string|null, configError: string|null}}
 */
export function resolveUpdateChannel({ repoRoot, env = process.env }) {
  const { channel, configError } = readChannel(env);
  const branch = channel ? UPDATE_CHANNEL_BRANCHES[channel] : null;
  const base = {
    channel, state: channel ? "unknown" : "unset", branch, ref: branch && `origin/${branch}`,
    refSha: null, headSha: null, installed: "unknown", reason: null, configError,
  };
  const git = gitIn(repoRoot, env);
  // 압축본처럼 git 저장소가 아닌 설치본이 다른 저장소 안에 있으면 바깥 저장소의 SHA 를 읽게 되므로 최상위인지 확인한다.
  const top = git(["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || !sameDir(top.out, repoRoot)) {
    return { ...base, reason: "설치본이 git 저장소가 아니거나 git 을 실행하지 못함" };
  }
  const head = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.status === 0) base.headSha = head.out;
  if (!channel) return base;

  const ref = git(["rev-parse", "--verify", "--quiet", `refs/remotes/${base.ref}^{commit}`]);
  if (ref.status !== 0) return { ...base, reason: `로컬에 ${base.ref} 가 없거나 읽지 못함` };
  base.refSha = ref.out;
  base.installed = compareInstalled(git, base.headSha, base.refSha);
  if (channel === "prod") {
    const supported = hasMarker(git, base.refSha);
    if (supported === null) return { ...base, reason: `${base.ref} 의 내용을 읽지 못함` };
    if (!supported) return { ...base, state: "not-ready", reason: `${base.ref} 에 채널 기능이 아직 없음` };
  }
  return { ...base, state: "ready" };
}

/**
 * 그 커밋의 하네스가 update.channel 설정을 아는지 본다. 모르는 버전은 이 키가 든 설정 파일 전체를 거부한다.
 * @returns {boolean|null} null 은 확인하지 못함
 */
export function supportsUpdateChannel({ repoRoot, env = process.env, sha }) {
  return hasMarker(gitIn(repoRoot, env), sha);
}

function hasMarker(git, sha) {
  const marker = git(["ls-tree", "--full-tree", "--name-only", sha, "--", CHANNEL_MARKER]);
  return marker.status === 0 ? marker.out === CHANNEL_MARKER : null;
}

function sameDir(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

function compareInstalled(git, headSha, refSha) {
  if (!headSha) return "unknown";
  if (headSha === refSha) return "same";
  const r = git(["merge-base", "--is-ancestor", headSha, refSha]);
  if (r.status === 0) return "behind";
  // 이력을 일부만 받은(shallow) 클론에서는 "조상이 아님"이 잘린 이력 때문일 수 있어 불일치로 단정하지 않는다.
  if (r.status === 1 && git(["rev-parse", "--is-shallow-repository"]).out === "false") return "mismatch";
  return "unknown";
}

const short = sha => (sha ? sha.slice(0, 12) : "확인 못 함");
const INSTALLED_TEXT = { same: "기준과 같음", behind: "기준 이력 안에 있음(기준보다 이전 버전)" };

// doctor 표시용. 알리기만 하고 종료 코드에는 쓰지 않는다.
export function updateChannelLines(c) {
  const lines = [
    `  채널           ${c.channel ?? "미설정"}`,
    `  설치 SHA       ${short(c.headSha)}`,
    `  기준           ${c.ref ? `${c.ref} ${short(c.refSha)}` : "없음 (채널을 정하면 표시)"}`,
  ];
  const warn = text => lines.push(`  WARN           ${text}`);
  if (c.configError) warn(`설정 파일을 읽지 못해 채널을 미설정으로 봄: ${c.configError}`);
  if (c.state === "not-ready") warn(`PROD는 아직 준비되지 않음: ${c.reason}. 설치·갱신 대상으로 쓰지 않는다`);
  else if (c.reason) warn(`확인 못 함: ${c.reason}`);
  else if (c.state === "ready") {
    if (c.installed === "mismatch") warn(`채널과 설치본이 다름: 설치 ${short(c.headSha)} 는 ${c.ref} ${short(c.refSha)} 의 이력에 없음`);
    else if (c.installed === "unknown") warn(`확인 못 함: 설치본이 ${c.ref} 이력에 있는지 알 수 없음(이력을 일부만 받은 클론일 수 있음)`);
    else lines.push(`  상태           ${INSTALLED_TEXT[c.installed]}`);
  }
  return lines;
}
