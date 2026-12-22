// RPL-506 A단계: knowledge_init 계획 응답·브랜치명·입력 검사의 순수 함수.
// 파일 시스템·네트워크·child_process를 import 하지 않는다(테스트가 정적으로 확인한다). node:crypto는 결정적 해시 계산에만 쓴다.
// 설계: docs/architecture/knowledge-mcp-tools.md §5.2. 제안: RPL-506 코멘트 12081 §1·§2·§5.
// 이 모듈은 쓰지 않는다. 쓰기 순서는 knowledge-init-writer.mjs(주입된 client만 호출)가 맡는다.
import crypto from "node:crypto";

export const PLAN_VERSION = 1;
export const TOOL_SCHEMA_VERSION = 1;
export const SCHEMA_VERSION = 1;
// 확장 지점(source.kind). 지금은 "git"만 구현한다. 새 값은 계약 파일 enum과 함께 Owner 승인 후에만 추가한다.
export const SOURCE_KINDS = Object.freeze(["git"]);
export const ACTION_KINDS = Object.freeze(["create", "exists", "manual"]);
export const COVERAGE_STATES = Object.freeze(["ok", "manifest_missing", "drift", "structure_error", "unreachable"]);
export const BRANCH_PREFIX = "knowledge-init/";
export const BRANCH_MAX_LENGTH = 40;
export const INPUT_KEYS = Object.freeze(["repo"]);
// 상한(RPL-506 F4). 스키마의 maxItems는 계약 검사기(json-schema-lite)가 지원하지 않아 무시된다.
// 그래서 같은 값을 여기서 명시 검사한다. 넘으면 자르지 않고 거부한다. contract 테스트가 스키마 값과 같은지 묶는다.
export const ACTION_MAX_ITEMS = 500;
export const LIST_MAX_ITEMS = 50;
export const NOTE_MAX_LENGTH = 300;
// 기존 파일·총 바이트 상한은 knowledge-core에 없다. 신규 상한(제안): create 본문 합계 256 KiB. Owner 확인 필요.
export const CREATE_MAX_TOTAL_BYTES = 262144;
export const DRY_RUN_NOTE = "dry-run 계획이다. 쓰지 않았다. README는 생성만 하고 기존 README는 덮어쓰지 않는다.";

const REPO_RE = /^[a-z0-9][a-z0-9-]*$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const HASH_RE = /^[0-9a-f]{12,64}$/;
const BRANCH_RE = /^knowledge-init\/[a-z0-9-]+$/;
const MAX_PATH = 300;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MANIFEST_FILE_STATES = Object.freeze(["missing", "same", "differs", "unchecked"]);

const sha256Hex = text => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const byteLength = text => new TextEncoder().encode(text).length;

// 세그먼트 하나의 위험 규칙. 끝 점·끝 공백(Windows가 지워서 다른 파일이 됨), .git·.github(훅·워크플로 경계)는 거부한다.
const isSafeSegment = seg => {
  if (seg.length === 0 || seg === "." || seg === "..") return false;
  if (/[. ]$/.test(seg)) return false;
  const lower = seg.toLowerCase();
  return lower !== ".git" && lower !== ".github";
};

/**
 * 레포 안 상대 경로 검사(계획의 exists·manual·create 공통). 절대 경로·`..`·빈 세그먼트·역슬래시·NUL·제어 문자·
 * 드라이브 문자·끝 점/공백·.git·.github 세그먼트는 거부한다. "."(루트)과 끝의 "/"(폴더 표기)는 exists 항목에서만 쓴다.
 * 파일을 새로 만드는 create 경로는 isSafeCreatePath를 쓴다.
 */
export function isSafeRelPath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > MAX_PATH) return false;
  if (p === ".") return true;
  if (CONTROL_RE.test(p) || p.includes("\\")) return false;
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  const body = p.endsWith("/") ? p.slice(0, -1) : p;
  return body.split("/").every(isSafeSegment);
}

/** 새 파일 경로(create): isSafeRelPath이고, "."·끝 "/"(폴더 표기)는 파일이 아니므로 거부한다. */
export function isSafeCreatePath(p) {
  return isSafeRelPath(p) && p !== "." && !p.endsWith("/");
}

/**
 * 계획 본질 해시. kind·path·content_sha256을 path 오름차순 정규화 JSON으로 해시한다. note는 넣지 않는다(문구만 바꿔도 브랜치가 바뀌지 않게).
 * 같은 path(대소문자 무시)가 두 번 나오면 던진다(계획이 모호하다).
 */
export function computePlanHash(actions) {
  if (!Array.isArray(actions)) throw new TypeError("computePlanHash: actions must be an array");
  const rows = actions.map(a => {
    if (!ACTION_KINDS.includes(a?.kind)) throw new TypeError("computePlanHash: invalid action kind");
    if (!isSafeRelPath(a.path)) throw new TypeError("computePlanHash: unsafe path");
    return { kind: a.kind, path: a.path, content_sha256: a.content_sha256 ?? null };
  });
  rows.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  // 대소문자만 다른 경로도 같은 파일로 본다(대소문자 구분 없는 파일 시스템에서 덮어쓴다).
  const seen = new Set();
  for (const row of rows) {
    const key = row.path.toLowerCase().replace(/\/$/, "");
    if (seen.has(key)) throw new TypeError("computePlanHash: duplicate path");
    seen.add(key);
  }
  return sha256Hex(JSON.stringify(rows));
}

// 판정 코드(planInitFromSnapshot 문구)를 고정 코드로 바꾼다. 원문 메시지·경로는 응답에 넣지 않는다.
const mapError = msg => (typeof msg === "string" && msg.startsWith("not a directory") ? "root_not_directory" : "plan_error");
const mapWarning = () => "plan_warning";
// 매니페스트 구조 오류(중복 id, 목록 불일치 등)는 원문 대신 이 코드 하나로 낸다.
const MANIFEST_ERROR = "manifest_structure_error";

/**
 * planInitFromSnapshot 결과 → 응답 계약(knowledge-init-plan.schema.json)의 객체.
 * - create 항목의 content는 제거하고 content_sha256·content_bytes만 남긴다.
 * - exists·manual 항목에 content가 있으면 던진다(manual은 자동 작성하지 않는다는 규칙).
 * - source_revision은 40자 소문자 SHA만 받는다. 한 응답 안에서 SHA를 섞지 않는다.
 * - manifest: manifestCheckFromSnapshot 결과({errors, file}). 구조 오류가 하나라도 있으면 state structure_error, verified false.
 *   file: missing | same | differs | unchecked. same일 때만 state ok·verified true다.
 *   plan.errors가 있어 검사를 건너뛴 경우에만 null을 허용한다. 그 밖의 null은 던진다(근거 없는 검증 성공 금지).
 */
export function planToResponse(plan, { repo, sourceKind, sourceRevision, manifest = null }) {
  if (!REPO_RE.test(repo ?? "")) throw new TypeError("planToResponse: invalid repo id");
  if (!SOURCE_KINDS.includes(sourceKind)) throw new TypeError("planToResponse: unsupported source kind");
  if (!SHA40_RE.test(sourceRevision ?? "")) throw new TypeError("planToResponse: source_revision must be 40 lowercase hex");
  if (!plan || !Array.isArray(plan.actions)) throw new TypeError("planToResponse: plan.actions missing");

  if (plan.actions.length > ACTION_MAX_ITEMS) throw new TypeError("planToResponse: limit actions");
  const actions = plan.actions.map(a => {
    if (!ACTION_KINDS.includes(a?.kind)) throw new TypeError("planToResponse: invalid action kind");
    if (!(a.kind === "create" ? isSafeCreatePath(a.path) : isSafeRelPath(a.path))) throw new TypeError("planToResponse: unsafe path");
    if (typeof a.note !== "string" || a.note.length > NOTE_MAX_LENGTH) throw new TypeError("planToResponse: note must be a string within limit");
    if (a.kind === "create") {
      if (typeof a.content !== "string") throw new TypeError("planToResponse: create action needs content");
      return { kind: a.kind, path: a.path, note: a.note, content_sha256: sha256Hex(a.content), content_bytes: byteLength(a.content) };
    }
    if (a.content !== undefined) throw new TypeError("planToResponse: only create may carry content");
    return { kind: a.kind, path: a.path, note: a.note };
  });

  const createBytes = actions.reduce((sum, a) => sum + (a.content_bytes ?? 0), 0);
  if (createBytes > CREATE_MAX_TOTAL_BYTES) throw new TypeError("planToResponse: limit bytes");
  const planHash = computePlanHash(actions);
  // F1: 매니페스트 구조 오류(중복 id 등)는 plan.errors가 아니라 manifest 검사 결과에만 나온다.
  // manifest가 없으면(검사 안 함) 검증 성공을 만들지 않는다. plan.errors가 있어 검사를 건너뛴 경우만 null을 허용한다.
  const planErrors = plan.errors ?? [];
  const checked = manifest !== null && manifest !== undefined;
  if (!checked && planErrors.length === 0) throw new TypeError("planToResponse: manifest check result required");
  if (checked && !Array.isArray(manifest.errors)) throw new TypeError("planToResponse: manifest.errors must be an array");
  if (checked && !MANIFEST_FILE_STATES.includes(manifest.file)) throw new TypeError("planToResponse: manifest.file invalid");
  const manifestErrors = checked ? manifest.errors : [];
  const errors = [...new Set([
    ...planErrors.map(mapError),
    ...(manifestErrors.length > 0 ? [MANIFEST_ERROR] : []),
  ])];
  if (errors.length > LIST_MAX_ITEMS) throw new TypeError("planToResponse: limit errors");
  const warnings = (plan.warnings ?? []).map(mapWarning);
  if (warnings.length > LIST_MAX_ITEMS) throw new TypeError("planToResponse: limit warnings");
  const count = kind => actions.filter(a => a.kind === kind).length;
  // N1: verified는 구조 검사와 원본(목록 파일) 비교를 모두 끝낸 "same"일 때만 true다.
  // 목록 파일이 없으면 manifest_missing, 다르면 drift, 구조 검사를 못 했으면 structure_error.
  let state = "structure_error";
  if (errors.length === 0 && checked) {
    if (manifest.file === "same") state = "ok";
    else if (manifest.file === "missing") state = "manifest_missing";
    else if (manifest.file === "differs") state = "drift";
  }

  return {
    schema_version: SCHEMA_VERSION,
    tool_schema_version: TOOL_SCHEMA_VERSION,
    plan_version: PLAN_VERSION,
    repo,
    source: { kind: sourceKind },
    source_revision: sourceRevision,
    plan_hash: planHash,
    actions,
    counts: { create: count("create"), exists: count("exists"), manual: count("manual") },
    errors,
    warnings,
    // manifest_sha: 이 PR은 knowledge-manifest.json 파일 내용의 해시를 확인하지 않는다. 근거 없이 채우지 않고 null로 둔다.
    // 확인 범위: 구조 검사 + 목록 파일과 생성본의 문자열 비교(drift). 문서 본문·가져온 커밋 외부 변경은 보지 않는다.
    coverage: { state, manifest_sha: null, verified: state === "ok" },
    note: DRY_RUN_NOTE,
  };
}

/**
 * 브랜치명: knowledge-init/<source_revision 앞 7자>-<plan_hash 앞 12자>. 35자(상한 40자).
 * 같은 입력이면 같은 이름이다. 형식·길이를 벗어나면 던진다.
 */
export function initBranchName(sourceRevision, planHash) {
  if (!SHA40_RE.test(sourceRevision ?? "")) throw new TypeError("initBranchName: source_revision must be 40 lowercase hex");
  if (!HASH_RE.test(planHash ?? "")) throw new TypeError("initBranchName: plan_hash must be 12-64 lowercase hex");
  const name = `${BRANCH_PREFIX}${sourceRevision.slice(0, 7)}-${planHash.slice(0, 12)}`;
  if (name.length > BRANCH_MAX_LENGTH || !BRANCH_RE.test(name)) throw new TypeError("initBranchName: invalid branch name");
  return name;
}

/**
 * 입력 검사. 반환: 오류 코드 배열(빈 배열이면 통과). 입력 값은 오류 문구에 넣지 않는다.
 * repo 하나만 받는다. base·ref·branch·path·root·offline 같은 추가 키는 모두 거부한다.
 * allowedRepoIds 밖의 repo는 GitHub 호출 전에 거부한다.
 */
export function validateInitInput(input, { allowedRepoIds }) {
  const errors = [];
  if (!Array.isArray(allowedRepoIds)) return ["input.allowlist: invalid"];
  if (input === null || typeof input !== "object" || Array.isArray(input)) return ["input: object_required"];
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.includes(key)) errors.push("input.unknown_field");
  }
  if (!Object.prototype.hasOwnProperty.call(input, "repo")) {
    errors.push("input.repo: required");
  } else if (typeof input.repo !== "string") {
    errors.push("input.repo: type");
  } else if (input.repo.length === 0 || input.repo.length > 64 || !REPO_RE.test(input.repo)) {
    errors.push("input.repo: pattern");
  } else if (!allowedRepoIds.includes(input.repo)) {
    errors.push("input.repo: not_allowed");
  }
  return [...new Set(errors)];
}
