import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * RPL-502: Cloud 세션을 시작할 때마다 승인된 모델 정책 설치를 백그라운드로 다시 시도한다.
 * 컨테이너를 만들 때는 비공개 저장소를 받지 못할 수 있어서, 그때 한 번만 시도하면 정책 없이 세션이 시작된다.
 *
 * 무엇을 설치할지는 여기서 정하지 않는다. cloud-setup-model-policy.sh 가 Owner 승인 SHA(RPL-475)를 확인한다.
 * 세션 훅은 프로세스를 띄우기만 하고 기다리지 않으며, 어떤 실패도 세션을 막지 않는다.
 * 결과는 상태 디렉터리의 로그에만 남는다(거부 코드 포함, 승인자는 스크립트가 가린다).
 */
export const MODEL_POLICY_LOG = "model-policy-install.log";
const LOG_MAX_BYTES = 256 * 1024;
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cloud-setup-model-policy.sh");

/**
 * @param {{env?: Record<string,string|undefined>, spawn?: typeof nodeSpawn}} [options] `spawn` 은 테스트용이다.
 * @returns {boolean} 백그라운드 설치를 띄웠으면 true
 */
export function startSessionModelPolicyInstall({ env = process.env, spawn = nodeSpawn } = {}) {
  if (env.CLAUDE_CODE_REMOTE !== "true" || !env.OH_MY_AI_POLICY_TRUSTED_SOURCE) return false;
  let fd = null;
  try {
    const stateDir = path.join(env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), ".local", "state"), "oh-my-ai");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const log = path.join(stateDir, MODEL_POLICY_LOG);
    // 이어 쓰되 한도를 넘으면 비운다. 동시에 도는 실행이 서로의 기록을 지우지 않게 매번 비우지는 않는다.
    if (fs.existsSync(log) && fs.statSync(log).size > LOG_MAX_BYTES) fs.truncateSync(log, 0);
    fd = fs.openSync(log, "a", 0o600);
    fs.writeSync(fd, `[model-policy] session start ${new Date().toISOString()}\n`);
    const child = spawn("bash", [SCRIPT], { env, detached: true, stdio: ["ignore", fd, fd] });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
