// RPL-506 A단계: knowledge_init 도구의 dry-run 핸들러. 쓰기 없음, writer 호출 없음, 네트워크 없음.
// 도구는 app.mjs에 등록하지 않는다(Owner 승인 전). 이 파일은 핸들러 함수만 제공한다.
// 입력 검사 → 주입된 snapshot 원천으로 planInitFromSnapshot → planToResponse → 출력 계약 검사.
// 설계: docs/architecture/knowledge-mcp-tools.md §5.2. 제안: RPL-506 코멘트 12081 §1·§4.2.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { manifestCheckFromSnapshot, planInitFromSnapshot } from "../../../scripts/lib/knowledge-init-plan.mjs";
import { planToResponse, validateInitInput } from "../../../scripts/lib/knowledge-init-contract.mjs";
import { MANIFEST_FILE, buildManifestFromSource, serializeManifest } from "../../../scripts/lib/knowledge-core.mjs";
import { schemaErrors } from "./json-schema-lite.mjs";

export const TOOL_NAME = "knowledge_init";
export const TOOL_SCHEMA_VERSION = 1;

const CONTRACT_PATH = fileURLToPath(new URL("../../../contracts/knowledge-init-plan.schema.json", import.meta.url));
let cachedContract = null;
export function loadInitContract() {
  if (cachedContract === null) cachedContract = JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
  return cachedContract;
}

/** 출력 계약 검사. 실패하면 호출자는 응답을 내보내지 않는다. 반환: 오류 배열(빈 배열이면 통과). */
export function outputErrors(output) {
  const contract = loadInitContract();
  return schemaErrors(output, contract.output, contract, "output");
}

/**
 * N1: 목록 파일(knowledge-manifest.json)을 생성본과 문자열로 비교한다(knowledge-core의 judgeSnapshot과 같은 기준).
 * 반환: missing | unchecked(구조 오류라 비교 안 함) | same | differs. 본문·문서 목록 밖의 변경은 보지 않는다.
 */
export function manifestFileState(source, structureErrors) {
  if (!source.exists(MANIFEST_FILE)) return "missing";
  if (structureErrors.length > 0) return "unchecked";
  const built = buildManifestFromSource(source);
  return serializeManifest(built.manifest) === source.readFile(MANIFEST_FILE) ? "same" : "differs";
}

/**
 * dry-run 실행. 반환: { ok: true, response } 또는 { ok: false, errors: [고정 코드] }.
 * loadSnapshot(repoId) → { snapshot, source_revision, source_kind? }: 호출자가 주입한다. 이 핸들러는 원천을 직접 열지 않는다.
 * allowedRepoIds: 허용 레포 id 배열. 이 밖의 id는 loadSnapshot 호출 전에 거부한다.
 */
export async function runKnowledgeInitDryRun(args, { allowedRepoIds, loadSnapshot }) {
  const inputErrors = validateInitInput(args, { allowedRepoIds });
  if (inputErrors.length > 0) return { ok: false, errors: inputErrors };
  if (typeof loadSnapshot !== "function") return { ok: false, errors: ["source: not_configured"] };

  let loaded;
  try {
    loaded = await loadSnapshot(args.repo);
  } catch {
    return { ok: false, errors: ["source: unavailable"] };
  }
  let response;
  try {
    const plan = planInitFromSnapshot(loaded.snapshot);
    // 구조 검사는 계획 오류가 없을 때만 한다. 계획 오류가 있으면 planToResponse가 structure_error로 낸다.
    const checked = plan.errors.length === 0 ? manifestCheckFromSnapshot(loaded.snapshot) : null;
    const manifest = checked && { ...checked, file: manifestFileState(loaded.snapshot.source, checked.errors) };
    response = planToResponse(plan, {
      repo: args.repo,
      sourceKind: loaded.source_kind ?? "git",
      sourceRevision: loaded.source_revision,
      manifest,
    });
  } catch {
    return { ok: false, errors: ["plan: failed"] };
  }
  if (outputErrors(response).length > 0) return { ok: false, errors: ["output: schema"] };
  return { ok: true, response };
}
