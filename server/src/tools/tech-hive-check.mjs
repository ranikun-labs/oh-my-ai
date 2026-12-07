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
const WORKER_PATH = fileURLToPath(new URL("./tech-hive-check-worker.mjs", import.meta.url));

/** 시간 제한 초과. 메시지는 고정 문구다 (본문을 넣지 않는다). */
export class ToolTimeoutError extends Error {
  constructor() {
    super("검사 시간이 제한을 넘었습니다.");
    this.name = "ToolTimeoutError";
  }
}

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
export function runTechHiveCheck(args, { timeoutMs = TECH_HIVE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, { workerData: { draft: args.draft, original: args.original } });
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      fn(value);
    };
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
