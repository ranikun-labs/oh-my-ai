// 도구 tech_hive_check_draft (읽기 전용). 계약: contracts/tech-hive-check.schema.json.
// 판정 로직은 복사하지 않고 scripts/lib/tech-hive-publish-check.mjs의 checkPublishDraft를 그대로 부른다.
// 예외(Owner 승인, RPL-292): 이 도구만 초안과 원본 본문을 서버로 받는다. 로컬 실행이 안 되는 클라이언트용이다.
// 서버는 본문을 저장하지 않고, 로그에도 쓰지 않으며, 판정 결과만 돌려준다.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { schemaErrors } from "./json-schema-lite.mjs";

export const TOOL_NAME = "tech_hive_check_draft";
export const TOOL_SCHEMA_VERSION = 1;
/** 판정 한 번의 시간 제한 (ms). 병적 입력은 이 시간에 끊는다 (RPL-292). */
export const TECH_HIVE_TIMEOUT_MS = 2000;
/**
 * 동시에 살아 있는 Worker 수 상한 (RPL-292 2차). 서버 전체 예약 동시성 2와 맞춘다.
 * 근거: Lambda 1개 인스턴스 안에서 CPU 폭주를 막는다. 대기열은 두지 않는다 (넘치면 즉시 거부).
 */
export const TECH_HIVE_MAX_CONCURRENT = 2;
/**
 * Worker 메모리 상한 (MB). 정상 256KB 본문 테스트가 이 값에서 통과하는 것을 확인했다.
 * 한도를 넘으면 Worker만 죽고 "검사 실행 실패"로 처리된다 (서버 프로세스는 산다).
 * 이는 Node 문서상 동작이며, 이 환경에서 메모리 초과를 재현해 확인하지는 못했다.
 */
export const TECH_HIVE_RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 });
const WORKER_PATH = fileURLToPath(new URL("./tech-hive-check-worker.mjs", import.meta.url));

/** 시간 제한 초과. 메시지는 고정 문구다 (본문을 넣지 않는다). */
export class ToolTimeoutError extends Error {
  constructor() {
    super("검사 시간이 제한을 넘었습니다.");
    this.name = "ToolTimeoutError";
  }
}

/** 동시 실행 상한을 넘김. 대기하지 않고 즉시 거부한다. 메시지는 고정 문구다. */
export class ToolBusyError extends Error {
  constructor() {
    super("검사 요청이 많아 잠시 후 다시 시도해 주세요.");
    this.name = "ToolBusyError";
  }
}

/**
 * 슬롯 계수기. tryAcquire는 자리가 있으면 1을 잡고 true, 없으면 false를 돌려준다 (대기하지 않는다).
 * release는 호출자(runTechHiveCheck)가 슬롯마다 한 번만 부르도록 보장한다. 이중 반납을 막는 것은 호출자 몫이다.
 */
export function createTechHiveGate(max = TECH_HIVE_MAX_CONCURRENT) {
  if (!Number.isInteger(max) || max < 1) throw new RangeError("techHiveMaxConcurrent는 1 이상의 정수여야 합니다.");
  let active = 0;
  return {
    max,
    get active() { return active; },
    tryAcquire() {
      if (active >= max) return false;
      active += 1;
      return true;
    },
    release() {
      if (active > 0) active -= 1;
    },
  };
}
const defaultGate = createTechHiveGate(TECH_HIVE_MAX_CONCURRENT);

const CONTRACT_PATH = fileURLToPath(new URL("../../../contracts/tech-hive-check.schema.json", import.meta.url));
let cachedContract = null;
export function loadToolContract() {
  if (cachedContract === null) cachedContract = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
  return cachedContract;
}

/** 입력 검사. 반환: 오류 문자열 배열 (빈 배열이면 통과). 오류 메시지에 본문을 넣지 않는다. */
export function validateToolInput(args) {
  const contract = loadToolContract();
  return schemaErrors(args, contract.input, contract.input, "input");
}

/** 출력 검사. 판정 결과가 계약과 맞는지만 본다. */
export function outputErrors(output) {
  const contract = loadToolContract();
  return schemaErrors(output, contract.output, contract.output, "output");
}

/**
 * 도구 본체. args는 이미 validateToolInput을 통과했다고 가정한다 (호출자가 검사).
 * 판정은 Worker에서 돌린다. 시간을 넘기면 Worker를 끊고 ToolTimeoutError를 던진다 (RPL-292).
 * 본문을 로그·파일·캐시에 남기지 않는다. 이유: 이 도구는 본문을 서버로 받는 예외라서, 로그에 남기면 저장과 같아진다.
 * 반환은 checkPublishDraft 결과 그대로다 (draft·original 본문을 다시 담지 않는다).
 */
export function runTechHiveCheck(args, {
  timeoutMs = TECH_HIVE_TIMEOUT_MS,
  gate = defaultGate,
  resourceLimits = TECH_HIVE_RESOURCE_LIMITS,
  workerPath = WORKER_PATH, // 테스트 전용 주입점 (메모리 한도 초과 경로 검증). 운영 경로는 기본값을 쓴다.
} = {}) {
  return new Promise((resolve, reject) => {
    // 슬롯은 여기서 한 번 잡고, finish에서 한 번만 돌려준다 (RPL-292 2차). 대기열 없이 넘치면 즉시 거부한다.
    if (!gate.tryAcquire()) {
      reject(new ToolBusyError());
      return;
    }
    let held = true;
    let settled = false;
    let timer = null;
    let worker = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 슬롯 반납: 성공·오류·exit·시간 초과 어느 경로로 끝나도 여기서 정확히 한 번만 한다.
      if (held) {
        held = false;
        gate.release();
      }
      if (worker) worker.terminate().catch(() => {});
      fn(value);
    };
    try {
      worker = new Worker(workerPath, {
        workerData: { draft: args.draft, original: args.original },
        resourceLimits,
      });
    } catch {
      finish(reject, new Error("검사 실행 실패"));
      return;
    }
    timer = setTimeout(() => finish(reject, new ToolTimeoutError()), timeoutMs);
    worker.once("message", msg => (msg && msg.ok === true
      ? finish(resolve, msg.report)
      : finish(reject, new Error("검사 실행 실패"))));
    worker.once("error", () => finish(reject, new Error("검사 실행 실패")));
    worker.once("exit", () => finish(reject, new Error("검사 실행 실패")));
  });
}

/** 사람이 읽을 한 줄 요약 (content 텍스트). 본문은 넣지 않는다. */
export function summaryLine(report) {
  const base = `Tech Hive 게시 전 검사: ${report.verdict}`
    + ` · 실제 누락 ${report.missing.length}건 · 형식만 변경 ${report.format_changed.length}건`
    + ` · 렌더링 미확인 ${report.render_unverified.length}건`;
  return report.compared_against_original
    ? base
    : `${base} (승인 원본 비교 NOT_RUN: 기본 기준만 검사)`;
}
