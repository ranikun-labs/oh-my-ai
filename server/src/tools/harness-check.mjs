// 도구 harness_check (읽기 전용). 계약: contracts/harness-check.schema.json.
// 판정은 복사하지 않고 그대로 부른다:
//  - f1_structure: scripts/f1-report-advisory.mjs의 checkF1Report (구조 advisory, 사실 검증 아님)
//  - korean_report: scripts/lib/korean-report-guard.mjs의 isEnglishDominant·countScripts
// 본문은 저장하지 않고 로그에도 남기지 않는다. 처리 시간은 tech_hive_check와 같이 Worker로 제한한다.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { checkF1Report } from "../../../scripts/f1-report-advisory.mjs";
import { countScripts, isEnglishDominant } from "../../../scripts/lib/korean-report-guard.mjs";
import { schemaErrors } from "./json-schema-lite.mjs";
import { createTechHiveGate, TECH_HIVE_RESOURCE_LIMITS, ToolBusyError, ToolTimeoutError } from "./tech-hive-check.mjs";

export const TOOL_NAME = "harness_check";
export const TOOL_SCHEMA_VERSION = 1;
export const HARNESS_CHECK_TIMEOUT_MS = 2000;
export const HARNESS_CHECK_MAX_CONCURRENT = 2;
/** Worker 메모리 상한. tech_hive_check와 같은 값을 쓴다 (MINOR-1 반영). */
export const HARNESS_CHECK_RESOURCE_LIMITS = TECH_HIVE_RESOURCE_LIMITS;
export const MAX_FINDINGS = 50;
export const MAX_FINDING_CHARS = 200;
const WORKER_PATH = fileURLToPath(new URL("./harness-check-worker.mjs", import.meta.url));
const CONTRACT_PATH = fileURLToPath(new URL("../../../contracts/harness-check.schema.json", import.meta.url));
const defaultGate = createTechHiveGate(HARNESS_CHECK_MAX_CONCURRENT);

let cachedContract = null;
export function loadToolContract() {
  if (cachedContract === null) cachedContract = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
  return cachedContract;
}

/** 입력 검사. 반환: 오류 문자열 배열. 오류 메시지에 본문을 넣지 않는다. */
export function validateToolInput(args) {
  const contract = loadToolContract();
  return schemaErrors(args, contract.input, contract.input, "input");
}

/** 출력 검사. */
export function outputErrors(output) {
  const contract = loadToolContract();
  return schemaErrors(output, contract.output, contract.output, "output");
}

const clipFinding = text => String(text).slice(0, MAX_FINDING_CHARS);

/**
 * 순수 판정 (Worker 안에서 실행된다). args는 검사를 통과한 값이다.
 * findings는 판정 근거 문장이다. F1 오류 문장은 입력의 짧은 조각을 포함할 수 있어 200자로 자른다.
 */
export function evaluateCheck(args) {
  if (args.check === "f1_structure") {
    const result = checkF1Report(args.text, {});
    const findings = result.valid ? [] : result.errors.slice(0, MAX_FINDINGS).map(clipFinding);
    return {
      schema_version: 1, tool_schema_version: TOOL_SCHEMA_VERSION, check: "f1_structure",
      verdict: result.valid ? "PASS" : "FAIL", findings, advisory_only: true, metrics: null,
    };
  }
  const counts = countScripts(args.text);
  const english = isEnglishDominant(args.text);
  return {
    schema_version: 1, tool_schema_version: TOOL_SCHEMA_VERSION, check: "korean_report",
    verdict: english ? "FAIL" : "PASS",
    findings: english ? ["영어 위주 보고로 보인다. 설명 문장을 한국어로 다시 쓴다. 코드·로그 원문은 그대로 둔다."] : [],
    advisory_only: true,
    metrics: { hangul: counts.hangul, latin: counts.latin },
  };
}

/** Worker 생성 옵션. 메모리 상한을 항상 넘긴다 (테스트가 이 함수로 확인한다). */
export function harnessWorkerOptions(args, resourceLimits = HARNESS_CHECK_RESOURCE_LIMITS) {
  return { workerData: { args: { check: args.check, text: args.text } }, resourceLimits };
}

/**
 * Worker에서 판정한다. 시간을 넘기면 끊고 ToolTimeoutError, 동시 상한을 넘기면 ToolBusyError를 던진다.
 * 메시지는 고정 문구이며 본문을 넣지 않는다.
 */
export function runHarnessCheck(args, {
  timeoutMs = HARNESS_CHECK_TIMEOUT_MS,
  gate = defaultGate,
  workerPath = WORKER_PATH,
  resourceLimits = HARNESS_CHECK_RESOURCE_LIMITS,
} = {}) {
  return new Promise((resolve, reject) => {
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
      if (held) {
        held = false;
        gate.release();
      }
      if (worker) worker.terminate().catch(() => {});
      fn(value);
    };
    try {
      worker = new Worker(workerPath, harnessWorkerOptions(args, resourceLimits));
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

/** 사람이 읽을 한 줄 요약. 본문은 넣지 않는다. */
export function summaryLine(report) {
  const label = report.check === "f1_structure" ? "F1 구조 검사(advisory)" : "한국어 보고 검사(advisory)";
  return `${label}: ${report.verdict} · 지적 ${report.findings.length}건`;
}
