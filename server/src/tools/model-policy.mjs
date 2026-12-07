// 도구 model_policy (읽기 전용). 계약: docs/architecture/remote-harness-model-policy-contract.md §5.
// 판정 로직은 복사하지 않고 scripts/lib/model-policy.mjs의 export 함수를 그대로 부른다.
// 서버는 클라이언트가 보낸 정책·경로·환경변수를 받지 않는다. 정책 파일은 서버 쪽 로컬 경로에서 읽는다.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  readPolicyFile, resolveExecutionPolicyPath, resolveModelSelection, selectDefault,
} from "../../../scripts/lib/model-policy.mjs";
import { schemaErrors } from "./json-schema-lite.mjs";

export const TOOL_NAME = "model_policy";
export const TOOL_SCHEMA_VERSION = 1;

const CONTRACT_PATH = fileURLToPath(new URL("../../../contracts/model-policy.schema.json", import.meta.url));
let cachedContract = null;
export function loadToolContract() {
  if (cachedContract === null) cachedContract = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
  return cachedContract;
}

/** 입력 검사. 반환: 오류 문자열 배열 (빈 배열이면 통과). */
export function validateToolInput(args) {
  const contract = loadToolContract();
  return schemaErrors(args, contract.input, contract.input, "input");
}

// ---------- 판정 ----------
// 정책 파일 읽기. 없음·무효는 함수 인자로 넘기지 않고 lib 함수가 쓰는 코드와 같은 형태로 돌려준다.
function loadPolicy(env) {
  const target = resolveExecutionPolicyPath(env);
  const read = readPolicyFile(target.path);
  if (read.status === "POLICY_MISSING") return { policy: undefined };
  if (read.status !== "VALID") return { invalid: read.errors };
  return { policy: read.policy };
}

/**
 * 도구 본체. args는 이미 validateToolInput을 통과했다고 가정한다 (호출자가 검사).
 * runtimeCapabilities: 서버가 가진 표. 클라이언트 입력으로 받지 않는다 (계약 C-B1).
 */
export function runModelPolicy(args, { env = process.env, runtimeCapabilities } = {}) {
  const loaded = loadPolicy(env);
  let decision;
  if (loaded.invalid !== undefined) {
    decision = { status: "DENY", code: "POLICY_INVALID", reasons: loaded.invalid };
  } else if (args.operation === "default") {
    decision = selectDefault({ policy: loaded.policy, role: args.role, runtime: args.runtime, risk: args.risk });
  } else {
    decision = resolveModelSelection({
      policy: loaded.policy,
      role: args.role,
      requested: args.requested,
      runtimeCapabilities,
      substitute: args.substitute,
    });
  }
  return toToolOutput(decision, args, loaded.policy?.policy_version ?? null);
}

/** lib 결과 → 계약 §5.3 structuredContent. */
export function toToolOutput(decision, args, fallbackPolicyVersion) {
  const status = decision.status;
  // lib은 ALLOW일 때 code "ALLOW"를 쓰지만 계약 code enum에는 없다. 그래서 null로 낸다 (계약과 다른 점, 보고 참고).
  const code = decision.code === "ALLOW" ? null : (decision.code ?? null);
  let selection = null;
  if (status === "SELECTED") selection = decision.selection ?? null;
  else if (status === "ALLOW") selection = decision.resolved ?? null;
  return {
    schema_version: 1,
    tool_schema_version: TOOL_SCHEMA_VERSION,
    policy_version: decision.policy_version ?? fallbackPolicyVersion,
    source: "server",
    decision: { status, code, reasons: decision.reasons ?? [] },
    role: args.role,
    runtime: args.runtime,
    risk: args.risk,
    rule: decision.rule ?? null,
    selection,
    substituted_for: decision.substituted_for ?? null,
    local_fallback: null,
  };
}

export function outputErrors(output) {
  const contract = loadToolContract();
  return schemaErrors(output, contract.output, contract.output, "output");
}
