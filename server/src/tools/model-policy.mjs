// 도구 model_policy (읽기 전용). 계약: docs/architecture/remote-harness-model-policy-contract.md §5.
// 판정 로직은 복사하지 않고 scripts/lib/model-policy.mjs의 export 함수를 그대로 부른다.
// 서버는 클라이언트가 보낸 정책·경로·환경변수를 받지 않는다. 정책 파일은 서버 쪽 로컬 경로에서 읽는다.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  readPolicyFile, resolveExecutionPolicyPath, resolveModelSelection, selectDefault,
} from "../../../scripts/lib/model-policy.mjs";

export const TOOL_NAME = "model_policy";
export const TOOL_SCHEMA_VERSION = 1;

const CONTRACT_PATH = fileURLToPath(new URL("../../../contracts/model-policy.schema.json", import.meta.url));
let cachedContract = null;
export function loadToolContract() {
  if (cachedContract === null) cachedContract = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
  return cachedContract;
}

// ---------- 최소 JSON Schema 검사기 (계약 파일이 쓰는 부분집합만) ----------
// 오류 메시지에는 입력 값을 넣지 않는다 (경로와 규칙 이름만).
const jsType = value => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
};

function resolveRef(ref, root) {
  if (!ref.startsWith("#/")) throw new Error(`unsupported $ref: ${ref}`);
  return ref.slice(2).split("/").reduce((node, key) => node[key], root);
}

function check(value, schema, root, where, errors) {
  if (schema.$ref !== undefined) return check(value, resolveRef(schema.$ref, root), root, where, errors);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = jsType(value);
    const ok = types.some(t => t === actual || (t === "number" && actual === "number"));
    if (!ok) { errors.push(`${where}: type`); return; }
  }
  if (schema.const !== undefined && value !== schema.const) errors.push(`${where}: const`);
  if (schema.enum !== undefined && !schema.enum.includes(value)) errors.push(`${where}: enum`);
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${where}: minLength`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${where}: maxLength`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${where}: pattern`);
  }
  if (schema.anyOf !== undefined) {
    const hits = schema.anyOf.filter(s => collect(value, s, root, where).length === 0).length;
    if (hits === 0) errors.push(`${where}: anyOf`);
  }
  if (jsType(value) === "object") {
    const props = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push(`${where}.${key}: required`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!Object.prototype.hasOwnProperty.call(props, key)) errors.push(`${where}.${key}: additional`);
    }
    for (const [key, sub] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) check(value[key], sub, root, `${where}.${key}`, errors);
    }
    if (schema.if !== undefined && collect(value, schema.if, root, where).length === 0) {
      if (schema.then !== undefined) check(value, schema.then, root, where, errors);
    }
  }
}

function collect(value, schema, root, where) {
  const errors = [];
  check(value, schema, root, where, errors);
  return errors;
}

/** 입력 검사. 반환: 오류 문자열 배열 (빈 배열이면 통과). */
export function validateToolInput(args) {
  const contract = loadToolContract();
  return collect(args, contract.input, contract.input, "input");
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
  return collect(output, contract.output, contract.output, "output");
}
