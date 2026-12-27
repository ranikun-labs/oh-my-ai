// 도구 harness_procedure (읽기 전용). 계약: contracts/harness-procedure.schema.json.
// 내용은 contracts/harness-procedures.v1.json(공개 요약)에서만 읽는다. 서버가 절차를 실행하지 않는다.
// runtime_support는 capabilities/runtime-capabilities.json에서 지원 상태와 제약만 골라 낸다.
// 제외: evidence_refs, source, last_verified_*, last_verified_by, notes, contract_source 등 식별·내부 정보.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { schemaErrors } from "./json-schema-lite.mjs";

export const TOOL_NAME = "harness_procedure";
export const TOOL_SCHEMA_VERSION = 1;
// 일상 질문용 절차. 다섯 절차 모두 steps 첫 줄이 같은 안전 확인이다(시험으로 고정). 이 도구는 질문을 받지 않으므로
// 고위험 여부를 판단할 수 없고, 그 첫 줄이 1차 방어다. harness_route의 표현 검사는 보조다.
export const EVERYDAY_PROCEDURES = Object.freeze([
  "easy_explain", "polish_korean", "method_check", "fact_check", "compare_options",
]);
export const PROCEDURES = Object.freeze([
  "f1_report", "korean_writing", "dev_main_flow", "senior_preflight", "f4_goal_closure_basic", "runtime_support",
  ...EVERYDAY_PROCEDURES,
]);
const MAX_RUNTIME_LINES = 100;
const MAX_LINE_CHARS = 300;

const CONTRACT_PATH = fileURLToPath(new URL("../../../contracts/harness-procedure.schema.json", import.meta.url));
const PROCEDURES_PATH = fileURLToPath(new URL("../../../contracts/harness-procedures.v1.json", import.meta.url));
const CAPABILITIES_PATH = fileURLToPath(new URL("../../../capabilities/runtime-capabilities.json", import.meta.url));

let cachedContract = null;
export function loadToolContract() {
  if (cachedContract === null) cachedContract = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
  return cachedContract;
}

/** 입력 검사. 반환: 오류 문자열 배열. */
export function validateToolInput(args) {
  const contract = loadToolContract();
  return schemaErrors(args, contract.input, contract.input, "input");
}

/** 출력 검사. */
export function outputErrors(output) {
  const contract = loadToolContract();
  return schemaErrors(output, contract.output, contract.output, "output");
}

export function loadProcedureSummaries(file = PROCEDURES_PATH) {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!parsed || typeof parsed.procedures !== "object") throw new Error("procedure summaries 형식 오류");
  return parsed;
}

export function loadPublicCapabilities(file = CAPABILITIES_PATH) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const clip = text => String(text).slice(0, MAX_LINE_CHARS);

/**
 * 공개 가능한 런타임 지원 줄만 만든다. 지원 여부(effective_status)와 제약(limitations)만 쓴다.
 * 입력 표가 없거나 읽지 못하면 UNKNOWN으로 답한다 (지원으로 간주하지 않는다).
 */
export function publicRuntimeSupport(capabilities) {
  if (!capabilities || typeof capabilities.runtimes !== "object") {
    return { checklist: ["런타임 지원 표를 확인하지 못했다 (UNKNOWN). 지원으로 간주하지 않는다."], limits: [] };
  }
  const checklist = [];
  const limits = [];
  for (const [key, runtime] of Object.entries(capabilities.runtimes)) {
    const id = clip(runtime?.runtime_id ?? key);
    for (const cap of Array.isArray(runtime?.capabilities) ? runtime.capabilities : []) {
      const capId = clip(cap?.capability_id ?? "unknown");
      checklist.push(clip(`${id} · ${capId}: ${cap?.effective_status ?? "unknown"}`));
      for (const limit of Array.isArray(cap?.limitations) ? cap.limitations : []) {
        if (typeof limit === "string" && limit !== "") limits.push(clip(`${id} · ${capId}: ${limit}`));
      }
    }
  }
  return {
    checklist: checklist.slice(0, MAX_RUNTIME_LINES),
    limits: limits.slice(0, MAX_RUNTIME_LINES),
  };
}

/** 도구 본체. args는 이미 validateToolInput을 통과했다고 가정한다. */
export function runHarnessProcedure(args, { procedures, capabilities } = {}) {
  const summaries = procedures ?? loadProcedureSummaries();
  const entry = summaries.procedures[args.procedure];
  if (!entry) throw new Error("절차 요약을 찾지 못했다");
  const output = {
    schema_version: 1,
    tool_schema_version: TOOL_SCHEMA_VERSION,
    procedure: args.procedure,
    title: entry.title,
    when_to_use: entry.when_to_use,
    steps: [...entry.steps],
    checklist: [...entry.checklist],
    limits: [...entry.limits],
    source_version: summaries.source_version,
  };
  if (args.procedure === "runtime_support") {
    let caps = capabilities;
    if (caps === undefined) {
      try { caps = loadPublicCapabilities(); } catch { caps = null; }
    }
    const support = publicRuntimeSupport(caps);
    output.checklist.push(...support.checklist);
    output.limits.push(...support.limits);
  }
  return output;
}
