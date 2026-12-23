// 범용 후보: 시간 제한이 있는 하위 프로세스 1회 실행. 디자인 지식 없음.
// 프로세스 그룹 종료는 기존 cross-runtime 러너의 defaultKillTree를 그대로 쓴다. 그 파일의 runProcess는
// 공개되지 않은 내부 함수이고 Codex 전용 대화 처리가 섞여 있어 실행 부분만 여기 둔다.
import { spawn } from "node:child_process";
import { defaultKillTree } from "../lib/cross-runtime-codex-runner.mjs";

const MAX_OUTPUT = 64 * 1024 * 1024; // 읽은 이미지가 출력에 함께 실려 온다.
const active = new Set();

/** 중단 신호를 받았을 때 살아 있는 하위 프로세스 그룹을 모두 끝낸다. */
export async function killActiveProcesses() {
  await Promise.all([...active].map(kill => kill()));
}

export function runProcess(command, args, { cwd, env = process.env, input = "", timeoutMs }) {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let stdout = "", stderr = "", timedOut = false, overflow = false, settled = false, closing = false, closed = false;
    let timer, child, exitCode = null, signal = null, spawnError = null;
    const finish = treeConfirmed => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      active.delete(stop);
      resolve({ exitCode, signal, stdout, stderr, timedOut, overflow, spawnError, treeConfirmed, ms: Date.now() - startedAt });
    };
    const stop = async () => {
      if (closing) return;
      closing = true;
      let confirmed = false;
      try { confirmed = await defaultKillTree({ child, platform: process.platform, env, spawn }); } catch { /* 확인 실패로 남긴다 */ }
      // 출력 파이프가 닫힐 짧은 시간을 준다. 닫히지 않아도 멈추지 않는다.
      if (!closed) await new Promise(done => { child.once("close", done); setTimeout(done, 2000).unref(); });
      finish(confirmed);
    };
    try {
      child = spawn(command, args, { cwd, env, shell: false, stdio: "pipe", detached: process.platform !== "win32" });
    } catch (error) {
      spawnError = error.code || "SPAWN_FAILED";
      finish(true);
      return;
    }
    active.add(stop);
    child.on("error", error => { spawnError = error.code || "SPAWN_FAILED"; if (!child.pid) finish(true); });
    child.on("close", () => { closed = true; });
    child.on("exit", (code, sig) => { exitCode = code; signal = sig; clearTimeout(timer); void stop(); });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (stdout.length + chunk.length > MAX_OUTPUT) { overflow = true; void stop(); return; }
      stdout += chunk;
    });
    child.stderr.on("data", chunk => { if (stderr.length < 65536) stderr += chunk; });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    timer = setTimeout(() => { timedOut = true; void stop(); }, timeoutMs);
  });
}
