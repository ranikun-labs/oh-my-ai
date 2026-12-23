import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CONTRACT_FIELDS = [
  "Summary", "Context", "Goal", "Source of Truth", "In Scope", "Out of Scope",
  "Acceptance Criteria", "Repository", "Base Branch", "Expected Branch Name",
  "Dependencies", "Verification", "Do Not Touch", "Definition of Done",
];
const BLOCKING_SENTINELS = new Set([
  "decision required", "repository required", "base branch required", "not verifiable",
]);

function baseReport() {
  return {
    search_attempted: false,
    search_result: "not_performed",
    duplicate_status: "not_checked",
    approval_status: "not_requested",
    create_attempted: false,
    create_call_count: 0,
    mutation_status: "0",
    automatic_retry: false,
    actual_issue_key: null,
    actual_issue_url: null,
    verification_status: "not_verifiable",
    allowed_next_step: "Review the Ticket Contract",
    preview_evidence: [],
    write_evidence: [],
  };
}

function normalizedText(value) {
  return typeof value === "string" ? value.trim() : "";
}

const UNVERIFIABLE_AREA = "Not Verifiable";
// Area는 선택 사실이다. 비었거나 공백이거나 미확인 표기면 같은 값으로 통일해 Description과 검색 지문이 같은 표기를 쓴다.
function normalizedArea(value) {
  const text = normalizedText(value);
  return text && text.toLowerCase() !== UNVERIFIABLE_AREA.toLowerCase() ? text : UNVERIFIABLE_AREA;
}

function isBlocking(value) {
  return BLOCKING_SENTINELS.has(normalizedText(value).toLowerCase());
}

export function isValidJiraTicketWorkflowText(value) {
  return normalizedText(value).length > 0 && !isBlocking(value);
}

export function isValidJiraTicketContract(contract) {
  return CONTRACT_FIELDS.every((field) => isValidJiraTicketWorkflowText(contract?.[field]));
}

function hasValidContract(contract) {
  return isValidJiraTicketContract(contract);
}

// RPL-569: 실제 Create Metadata 필드 목록에 priority 키가 없으면 Priority는 Create 화면에 없다(필수로 요구하지 않고 payload에 넣지 않는다).
// 필드 목록 자체가 없으면 판정할 근거가 없으므로 기존대로 '있음'으로 본다(다른 게이트가 차단한다).
// 활성 경로가 실제로 쓰는 메타데이터만 본다: §8.3은 task_83.create_metadata, Legacy는 create_metadata.
// G3 Target은 기존 계약(Priority 필수)을 유지하며 상위 create_metadata의 영향을 받지 않는다.
function priorityOnCreateScreen(metadata) {
  if (metadata?.target_create != null) return true;
  const live = metadata?.task_83 != null ? metadata.task_83.create_metadata : metadata?.create_metadata;
  const fields = live?.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return true;
  return Object.hasOwn(fields, "priority");
}

// RPL-569: §8.3·Legacy(묶음 포함)는 실제 Create 화면에 있는 공통 필드만 보낸다. 없는 필드는 Preview에 드러내고 요청에서 뺀다.
// G3 Target은 자체 계약을 쓰므로 해당 없다.
const SCREEN_DEPENDENT_FIELDS = ["assignee", "labels", "priority"];
function offScreenFields(metadata) {
  if (metadata?.target_create != null) return [];
  const live = metadata?.task_83 != null ? metadata.task_83.create_metadata : metadata?.create_metadata;
  if (!live?.fields) return [];
  return SCREEN_DEPENDENT_FIELDS.filter(id => !Object.hasOwn(live.fields, id));
}

/** 사용자가 값을 넣었지만 화면에 없어 Jira로 보내지 않는 필드. 최종 결과에 알린다. */
function unsentInputFields(metadata) {
  return offScreenFields(metadata).filter(id => id === "labels"
    ? canonicalLabels(metadata.labels).length > 0 : normalizedText(metadata[id]) !== "");
}

// RPL-569: hasDefaultValue=true인데 defaultValue 키가 비어 있으면 증거가 모순이다. 키가 없으면(실제 reporter 형태) 모순이 아니다.
function emptyDeclaredDefault(field) {
  if (field?.hasDefaultValue !== true || !Object.hasOwn(field, "defaultValue")) return false;
  const value = field.defaultValue;
  return value == null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);
}

// RPL-569: 실제 Atlassian 조회 응답에는 기본값 키가 아예 없을 수 있다. 그때만 "unknown"이고, true·false로 바꿔 읽지 않는다.
// 값이 이상하거나(문자열·null) 두 키가 서로 어긋나면 "conflict"로 두고 부르는 쪽이 막는다.
function defaultState(field) {
  const value = field?.defaultValue;
  const empty = value == null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);
  if (field?.hasDefaultValue === true) return emptyDeclaredDefault(field) ? "conflict" : "yes";
  if (field?.hasDefaultValue === false) return empty ? "no" : "conflict";
  return field && field.hasDefaultValue === undefined && value === undefined ? "unknown" : "conflict";
}

// RPL-569: 필수이고 기본값이 true인 필드는 Jira가 Create 때 채운다. 이 경로가 값을 보내지 않는 것만 모아 Preview·승인 해시에 드러낸다.
// hasDefaultValue가 boolean이 아닌 필드는 여기서 세지 않는다(호출 전 게이트가 차단한다).
function jiraFilledRequiredFields(liveFields, covered) {
  if (!liveFields || typeof liveFields !== "object" || Array.isArray(liveFields)) return [];
  return Object.entries(liveFields)
    .filter(([id, field]) => field?.required === true && field.hasDefaultValue === true && !covered.has(id))
    .map(([id]) => id).sort();
}

function missingCreateMetadata(contract, metadata) {
  // Area는 최소 Create 입력이 아니다(Governance v1.4 Foundation 기준). 값이 있으면 Description에 기록하고 없으면 Not Verifiable로 둔다.
  const required = [
    ["Project", metadata?.project], ["Issue Type", metadata?.issue_type], ["Summary", contract?.Summary],
    ["Assignee", metadata?.assignee], ...(priorityOnCreateScreen(metadata) ? [["Priority", metadata?.priority]] : []),
    ["Product", metadata?.product],
    ["Primary Repository", metadata?.repository],
  ];
  // RPL-198: 10초 카드는 선택이다. 주면 4줄이 모두 유효해야 하고, 일부만 있으면 Create 전에 멈춘다.
  if (metadata?.card != null) for (const key of CARD_KEYS) required.push([`Card.${key}`, metadata.card?.[key]]);
  return required.filter(([, value]) => !isValidJiraTicketWorkflowText(value)).map(([field]) => field);
}

// RPL-569: Legacy 기본 경로도 Search·Preview·Create 전에 실제 Jira Create Metadata 증거를 요구한다.
// 증거 없음·유형/ID 불일치·오래됨·필수 필드 미지원은 Search와 Create 호출 0으로 차단한다.
// G3 Target의 targetCreateError는 cutover·ledger 증거가 필요해 그대로 쓰지 못하고, 같은 판정 규칙(출처·유형 ID·시각·권한·필수 필드)을 따른다.
const LEGACY_METADATA_MAX_AGE_MS = 60 * 60 * 1000;
// 이 경로가 실제 값을 실어 보내는 Create 필드만 적는다. 그 밖의 필수 필드가 있으면 추측하지 않고 차단한다.
const LEGACY_COVERED_REQUIRED = new Set(["summary", "project", "issuetype", "description", "assignee", "priority", "labels"]);
// RPL-569: Product·Component는 재조회·등록 계약이 있는 경로만 보낸다. Legacy·묶음은 값을 받지 않고 맞는 경로를 안내한다.
const TARGET_ONLY_REQUIRED = new Set(["customfield_10108", "customfield_10109"]);
function targetRouteGuide(issueType) {
  const typeId = TARGET_ISSUE_TYPES.get(issueType);
  if (typeId === "10010") return "Task는 §8.3 경로(metadata.task_83)로 만든다";
  if (typeId === "10012") return "Bug는 발효된 §8.3-X 경로(metadata.task_83·bug_report)로 만든다. 이 경로에는 유형별 활성화 필요(Owner 결정)";
  return "유형별 활성화 필요(Owner 결정)";
}

export function liveCreateMetadataError(metadata, now = Date.now()) {
  // Epic은 E.1 Target 전용이다. 묶음도 이 검사를 거친다.
  if (isEpicIssueType(metadata?.issue_type)) return "Epic은 E.1 Target 경로로만 만든다 — Legacy·묶음 Create 차단";
  if (metadata?.create_fields != null)
    return `create_fields 입력은 Legacy·묶음에서 지원하지 않는다 — ${targetRouteGuide(metadata.issue_type)}, 차단`;
  const live = metadata?.create_metadata;
  if (!live || typeof live !== "object" || Array.isArray(live)) return "실제 Jira Create Metadata 증거 없음 — Search·Create 전 차단";
  if (live.source !== "live_jira_create_metadata") return "Create Metadata 출처가 실제 Jira 조회(live_jira_create_metadata)가 아님";
  const typeId = TARGET_ISSUE_TYPES.get(metadata?.issue_type);
  if (metadata?.project !== "RPL" || live.project !== "RPL") return "Create Metadata 프로젝트가 RPL이 아님";
  if (!typeId || live.issue_type !== metadata.issue_type || live.issue_type_id !== typeId)
    return "Issue Type 또는 Issue Type ID가 실제 Create Metadata와 불일치 — Preview 전 차단";
  const observed = Date.parse(live.observed_at);
  if (!Number.isFinite(observed) || observed > now || now - observed > LEGACY_METADATA_MAX_AGE_MS)
    return "Create Metadata 시각이 없거나 오래됨 — 다시 조회";
  if (live.can_create !== true) return "Create 권한 증거 없음";
  const fields = live.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return "Create Metadata 필드 목록 없음";
  // 이 경로가 보내는 Create 필드(summary·project·issuetype)는 실제 Metadata에 필수로 있어야 한다. 빈 fields({})는 증거가 아니다.
  for (const id of ["summary", "project", "issuetype"]) {
    if (fields[id]?.required !== true) return `Create 필드(${id})가 실제 Metadata에 필수로 없다 — 증거 불충분`;
  }
  // 유형 자체를 이 경로로 만들 수 없으면 기본값 문제보다 그 이유를 먼저 알린다.
  for (const id of TARGET_ONLY_REQUIRED) {
    if (fields[id]?.required === true && fields[id].hasDefaultValue !== true)
      return `필수 필드(${id})는 Legacy·묶음으로 보낼 수 없다 — ${targetRouteGuide(metadata.issue_type)}, 차단`;
  }
  for (const [id, field] of Object.entries(fields)) {
    if (field?.required !== true || LEGACY_COVERED_REQUIRED.has(id)) continue;
    if (typeof field.hasDefaultValue !== "boolean")
      return `필수 필드(${id})의 기본값 정보(hasDefaultValue)가 없거나 boolean이 아니다 — 추측하지 않고 차단`;
    // hasDefaultValue===false(기본값 없음)는 이 경로가 값을 채울 수 없으므로 차단하고 필드명을 알린다.
    if (field.hasDefaultValue === false)
      return `필수 필드(${id})는 기본값이 없어 이 경로가 값을 채울 수 없다 — 미지원, 차단`;
    if (emptyDeclaredDefault(field))
      return `필수 필드(${id})는 기본값이 있다고 하지만 defaultValue가 비어 있다 — 증거 모순, 차단`;
    // hasDefaultValue===true는 Jira가 Create 때 채운다. 어떤 필드인지는 Preview·승인 해시(jira_filled_fields)에 드러난다.
  }
  // 보내는 Priority는 실제 허용 옵션 목록(allowedValues)에 있어야 한다. Create 화면에 없으면 검사하지 않는다.
  if (priorityOnCreateScreen(metadata)) {
    const priority = fields.priority;
    if (!Array.isArray(priority?.allowedValues) || priority.allowedValues.length === 0)
      return "Priority 허용 옵션 증거 없음 — Preview 전 차단";
    if (!priority.allowedValues.some(option => option?.name === metadata.priority))
      return "Priority 값이 실제 허용 옵션과 불일치 — Preview 전 차단";
  }
  return null;
}

const CARD_KEYS = ["one_line", "when_done", "now", "owner_todo"];
const CARD_LABELS = { one_line: "💡 한 줄", when_done: "✨ 끝나면", now: "🚦 지금", owner_todo: "🙋 Owner 할 일" };

// 하위 작업(work-assignment: 기존 상위 이슈 밑에 만든다)은 상위 이슈 키가 있어야 한다.
const SUB_ISSUE_TYPES = new Set(["Sub-task", "Subtask", "하위 작업"]);
function isSubIssue(metadata) {
  return metadata?.sub_issue === true || SUB_ISSUE_TYPES.has(metadata?.issue_type);
}

function hasCapability(state, capability) {
  const record = state.capabilities?.[capability];
  return record?.available === true && record?.connection_verified === true;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value ?? null;
}

// Jira labels are a set for this workflow: whitespace and duplicates have no
// semantic meaning, and order must not invalidate an otherwise current Preview.
function canonicalLabels(labels) {
  if (!Array.isArray(labels)) return [];
  return [...new Set(labels.filter((label) => typeof label === "string").map((label) => label.trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}


const TARGET_FIELDS = {
  product: "customfield_10108", component: "customfield_10109", concern: "customfield_10110",
};
const LEGACY_CLASSIFICATION_FIELDS = ["customfield_10042", "customfield_10043", "customfield_10044"];
const SUPPLEMENTAL_CREATE_FIELDS = new Set(["customfield_10015", "customfield_10045", "duedate"]);
const TARGET_ISSUE_TYPES = new Map([
  ["Task", "10010"], ["작업", "10010"], ["Epic", "10007"], ["에픽", "10007"],
  ["Feature", "10009"], ["기능", "10009"], ["Bug", "10012"], ["버그", "10012"],
  ["Research", "10013"],
]);

// Epic은 Target 계약으로만 만든다(Legacy Create 우회 금지). 시작일 customfield_10015는 기본값에 기대지 않고 항상 명시한다.
// 공백과 대소문자를 무시하고 비교한다(" Epic ", "EPIC"도 Epic이다). 새 분류기나 Metadata 조회는 만들지 않는다.
const EPIC_ISSUE_TYPES = new Set(["epic", "에픽"]);
const EPIC_START_DATE = "customfield_10015";
function isEpicIssueType(issueType) {
  return EPIC_ISSUE_TYPES.has(normalizedText(issueType).toLowerCase());
}

function validSupplementalValue(id, value) {
  if (id === "customfield_10045") return Array.isArray(value) && value.length > 0
    && value.every(v => normalizedText(v?.accountId))
    && new Set(value.map(v => v.accountId)).size === value.length;
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

// §8.3 일반 RPL Task 경로(Governance v1.4 §8.3). 발효 전이면 차단하고, 기존 §8.0·§8.1 동작은 건드리지 않는다.
// 발효 상태·Metadata·권한·승인 근거·요청 ID는 런타임이 실제 값으로 넘긴다. 여기서 추측해 채우지 않는다.
const TASK83_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const TASK83_AUTHORITY_KINDS = new Set(["registered_request", "standing_scope"]);
const TASK83_METADATA_MAX_AGE_MS = 60 * 60 * 1000;
const TASK83_FIELD_IDS = { product: "customfield_10108", component: "customfield_10109", concern: "customfield_10110" };
// 이 경로가 값을 채우는 필수 필드만 적는다. 그 밖의 필수 필드가 있으면 추측하지 않고 차단한다.
const TASK83_COVERED_REQUIRED = new Set(["summary", "project", "issuetype", "description", "assignee", "priority", "labels",
  TASK83_FIELD_IDS.product, TASK83_FIELD_IDS.component]);
// RPL-569: 담당자 필드는 입력받은 계정 id(task_83.assignee_account_id)만 보낸다. 이름에서 id를 만들지 않는다.
const TASK83_ASSIGNEE_FIELD = "customfield_10045";
const JIRA_ACCOUNT_ID = /^[A-Za-z0-9:_-]{16,128}$/;
const TASK83_LEGACY_FIELDS = ["customfield_10042", "customfield_10043", "customfield_10044"];

// RPL-225 §8.3-X: 이 경로가 만드는 유형과 유형 ID. 하위 작업은 정본 미발효라 넣지 않는다.
const TASK83_TYPE_IDS = { Task: "10010", Bug: "10012" };
const BUG_START_DATE = "customfield_10015";
const BUG_COVERED_REQUIRED = new Set([...TASK83_COVERED_REQUIRED].filter(id => id !== "assignee").concat(BUG_START_DATE));
const BUG_REPORT_KEYS = ["current_behavior", "expected_behavior", "reproduction"];
const BUG_REPORT_LABELS = { current_behavior: "현재 동작", expected_behavior: "기대 동작", reproduction: "재현 조건" };
// 칸만 채운 값은 빈 값으로 본다.
const BUG_REPORT_PLACEHOLDERS = new Set(["없음", "모름", "미정", "미확인", "확인 필요", "unknown", "tbd", "todo", "n/a", "na", "none", "-"]);
const START_DATE_BASIS_LABELS = { user_specified: "사용자 지정", request_date: "등록 요청일" };
const DOCS_TAXONOMY_PATH = "docs/governance/jira-field-taxonomy.md";
const FULL_SHA = /^[0-9a-f]{40}$/;

function isBug83(metadata) {
  return metadata?.issue_type === "Bug" && metadata?.task_83 != null;
}
function task83CoveredRequired(metadata) {
  return metadata?.issue_type === "Bug" ? BUG_COVERED_REQUIRED : TASK83_COVERED_REQUIRED;
}

/**
 * §8.3-X 버그 확장의 발효 확인. Task의 effective와 모양이 달라 서로 대신할 수 없다.
 * 문서의 발효 시각과 기록 PR의 main 병합 시각을 모두 지나야 발효로 본다(둘 사이에 만든 버그에 소급하지 않는다).
 * 확인하지 못하면 미발효다. 정지(suspended)를 놓치지 않도록 조회한 지 60분이 지난 근거도 받지 않는다.
 */
export function bugEffectiveError(effective, now = Date.now()) {
  if (!effective || typeof effective !== "object" || Array.isArray(effective) || effective.issue_type !== "Bug")
    return "§8.3 발효 근거는 RPL 일반 Task 한정 — Bug는 §8.3-X 확장의 발효 근거(effective.issue_type=Bug)가 따로 필요하다, 차단";
  if (effective.status !== "effective") return `§8.3-X 버그 확장 미발효(extension_status: ${String(effective.status ?? "null")}) — 차단`;
  if (!Array.isArray(effective.extension_types) || !effective.extension_types.includes("Bug")) return "extension_types에 Bug가 없음 — 차단";
  const time = value => typeof value === "string" ? Date.parse(value) : Number.NaN;
  const from = time(effective.effective_from);
  if (!Number.isFinite(from) || from > now) return "§8.3-X extension_effective_from 없음 또는 미래 — 차단";
  const record = effective.record_pr;
  if (!record || typeof record !== "object" || !Number.isInteger(record.number) || record.number < 1
    || record.number !== effective.activation_record_pr || record.merged !== true || record.base !== "main"
    || !FULL_SHA.test(record.merge_commit_sha ?? "")) return "§8.3-X 발효 기록 PR의 main 병합 근거 없음 — 미발효로 보고 차단";
  const recorded = time(record.merged_at);
  if (!Number.isFinite(recorded) || recorded > now) return "§8.3-X 발효 기록 PR 병합 시각 없음 또는 미래 — 차단";
  const ref = effective.source_ref;
  if (!ref || typeof ref !== "object" || !FULL_SHA.test(ref.docs_main_sha ?? "") || ref.path !== DOCS_TAXONOMY_PATH)
    return "§8.3-X 발효 source_ref(docs main 전체 SHA·파일 경로) 없음 — 차단";
  const observed = time(effective.observed_at);
  if (!Number.isFinite(observed) || observed > now || now - observed > TASK83_METADATA_MAX_AGE_MS)
    return "§8.3-X 발효 근거를 조회한 시각이 없거나 오래됨 — docs main을 다시 조회";
  return null;
}

export function task83EffectiveError(effective, now = Date.now()) {
  if (!effective || typeof effective !== "object" || Array.isArray(effective)) return "§8.3 발효 상태 없음 — 차단";
  if (effective.extension_types !== undefined || (effective.issue_type !== undefined && effective.issue_type !== "Task"))
    return "다른 유형의 확장 발효 근거로는 Task를 만들 수 없다 — 차단";
  if (effective.status !== "EFFECTIVE") return `§8.3 미발효(status: ${String(effective.status ?? "null")}) — 차단, 기존 §8.0·§8.1 동작 유지`;
  const from = typeof effective.effective_from === "string" ? Date.parse(effective.effective_from) : Number.NaN;
  if (!Number.isFinite(from) || from > now) return "§8.3 effective_from 없음 또는 미래 — 차단";
  // 발효 근거는 docs main 커밋 SHA와 파일 경로로 추적한다. 없으면 근거를 확인할 수 없으므로 차단한다.
  const ref = effective.source_ref;
  if (!ref || typeof ref !== "object" || !/^[0-9a-f]{7,40}$/.test(ref.docs_main_sha ?? "") || !normalizedText(ref.path))
    return "§8.3 발효 source_ref(docs main SHA·파일 경로) 없음 — 차단";
  return null;
}

function task83OptionPicked(meta, option) {
  return Boolean(option) && typeof option.id === "string" && /^\d+$/.test(option.id)
    && normalizedText(option.value) !== "" && Array.isArray(meta?.allowedValues)
    && meta.allowedValues.some(a => a.id === option.id && a.value === option.value);
}

// 담당자 필드 문제. 계정 id가 있으면 도구가 보내므로 기본값을 몰라도 된다. 없으면 기본값이 확인된 때만 Jira에 맡긴다.
function task83AssigneeError(field, accountId) {
  const id = TASK83_ASSIGNEE_FIELD;
  if (accountId !== undefined) {
    if (typeof accountId !== "string" || !JIRA_ACCOUNT_ID.test(accountId))
      return "task_83.assignee_account_id가 Jira 계정 id 형식이 아니다 — 이름을 넣지 말고 조회한 계정 id를 넣는다";
    if (!field) return `담당자 필드(${id})가 Create 화면에 없어 계정 id를 보낼 수 없다 — 차단`;
    if (field.schema?.type !== "array" || field.schema.items !== "user") return `담당자 필드(${id}) 타입이 사용자 목록이 아니다 — 차단`;
    return defaultState(field) === "conflict" ? `담당자 필드(${id})의 기본값 정보가 서로 어긋난다 — 차단` : null;
  }
  if (field?.required !== true || defaultState(field) === "yes") return null;
  return `담당자 필드(${id})는 필수인데 Jira가 채운다는 근거가 없다 — task_83.assignee_account_id에 조회한 Jira 계정 id를 넣는다. 추측하지 않고 차단`;
}

// reporter의 기본값을 모르면 조회한 로그인 계정 id(task_83.reporter_account_id)로 기대값을 확정한다.
// Create에는 보내지 않는다(보고자 변경 권한이 따로 필요할 수 있다). 저장된 계정이 같은지는 재조회로 확인한다.
const REPORTER_NOTE = "보고자: 로그인 계정으로 Jira가 채움, 생성 뒤 같은 계정인지 확인";
function reporterUnknown(id, field) {
  return id === "reporter" && field?.schema?.type === "user" && defaultState(field) === "unknown";
}
function task83ReporterError(field, accountId) {
  if (accountId !== undefined) return typeof accountId === "string" && JIRA_ACCOUNT_ID.test(accountId) ? null
    : "task_83.reporter_account_id가 Jira 계정 id 형식이 아니다 — 이름을 넣지 말고 조회한 로그인 계정 id를 넣는다";
  return field?.required === true && reporterUnknown("reporter", field)
    ? "보고자(reporter)의 기본값을 알 수 없다 — task_83.reporter_account_id에 조회한 로그인 계정 id를 넣는다. 추측하지 않고 차단" : null;
}

/** 기본값을 모르는 필드와 처리 방법. Preview·승인 해시·실행 기록에 같은 목록을 쓴다. */
function task83UnknownDefaults(t) {
  return Object.entries(t?.create_metadata?.fields ?? {})
    .filter(([id, field]) => (field?.required === true || id === TASK83_FIELD_IDS.concern) && defaultState(field) === "unknown")
    .map(([id]) => ({ field: id, ...(id === "reporter" ? { note: REPORTER_NOTE } : {}),
      handling: id === "reporter" ? "jira_fills_login_account_read_back_must_match" : id === TASK83_FIELD_IDS.concern && !t.selection?.concerns?.length ? "not_sent_read_back_must_be_empty" : "sent_explicitly" }))
    .sort((a, b) => (a.field < b.field ? -1 : 1));
}

// 버그에만 더 확인하는 값: 본문 3항목, 시작일, 담당자, 보고자. 기본값이 있어도 Jira에 맡기지 않는다.
function bugInputError(metadata, now) {
  const t = metadata.task_83, fields = t.create_metadata.fields;
  if (isSubIssue(metadata)) return "하위 작업 확장은 정본 미발효 — 하위 작업 버그는 이 경로로 만들지 않는다, 차단";
  const missing = BUG_REPORT_KEYS.filter(key => !isValidJiraTicketWorkflowText(metadata.bug_report?.[key])
    || BUG_REPORT_PLACEHOLDERS.has(normalizedText(metadata.bug_report[key]).toLowerCase()));
  if (missing.length) return `버그 본문 필수 항목 없음: ${missing.map(key => BUG_REPORT_LABELS[key]).join(", ")} — 사용자에게 묻는다. 승인으로 면제하지 않는다`;
  if (t.assignee_account_id === undefined)
    return "담당자 미지정 — 사용자가 지정한 사람의 조회된 계정 id(task_83.assignee_account_id)가 필요하다. 로그인 계정·보고자·최근 담당자로 채우지 않고 차단";
  // 정본에 담당자를 한 사람으로 정하는 정책이 없으므로 지금은 사용자 지정만 근거로 받는다.
  if (t.assignee_basis !== "user_specified") return "담당자 근거(task_83.assignee_basis=user_specified) 없음 — Owner에게 묻는다, 차단";
  const lookup = t.assignee_lookup;
  if (lookup?.source !== "live_jira_user_lookup" || !Array.isArray(lookup.account_ids) || lookup.account_ids.length !== 1
    || lookup.account_ids[0] !== t.assignee_account_id)
    return "담당자 계정을 Jira 조회로 하나로 확정한 근거(task_83.assignee_lookup)가 없다 — 차단";
  if (t.reporter_account_id === undefined)
    return "로그인 계정 id(task_83.reporter_account_id)를 조회하지 못했다 — 보고자를 대조할 수 없어 차단";
  const dateField = fields[BUG_START_DATE];
  if (!dateField || dateField.schema?.type !== "date" || defaultState(dateField) === "conflict")
    return `시작일 필드(${BUG_START_DATE})가 Create 화면에 없거나 정보가 어긋난다 — 차단`;
  const start = t.start_date;
  if (!start || !Object.hasOwn(START_DATE_BASIS_LABELS, start.basis ?? "") || !validSupplementalValue(BUG_START_DATE, start.value))
    return "시작일 값(YYYY-MM-DD) 또는 근거(user_specified·request_date) 없음 — 차단";
  if (start.basis === "request_date") {
    const recorded = recordedRequestDate(t.request_id, now);
    if (!recorded) return "등록 요청일을 요청 기록에서 확인할 수 없다 — 추측하지 않고 차단";
    if (recorded !== start.value) return "시작일이 요청 기록의 등록 요청일과 다르다 — 차단";
  }
  return null;
}

export function task83MetadataError(metadata, now = Date.now()) {
  const t = metadata?.task_83;
  if (!t || typeof t !== "object" || Array.isArray(t)) return "§8.3 설정 없음";
  if (metadata.project !== "RPL" || !Object.hasOwn(TASK83_TYPE_IDS, metadata.issue_type ?? ""))
    return "§8.3 경로는 RPL 일반 Task 한정(발효된 §8.3-X Bug 포함) — 다른 유형은 기존 계약";
  const bug = metadata.issue_type === "Bug", typeId = TASK83_TYPE_IDS[metadata.issue_type];
  const effective = bug ? bugEffectiveError(t.effective, now) : task83EffectiveError(t.effective, now);
  if (effective) return effective;
  if (!TASK83_AUTHORITY_KINDS.has(t.authority_kind) || !normalizedText(t.authority_ref)) return "등록 요청 또는 승인된 상시 범위 근거 없음";
  if (!TASK83_REQUEST_ID.test(t.request_id ?? "")) return "요청 ID 형식 불량 — 예약할 수 없어 차단";
  const live = t.create_metadata;
  if (!live || live.source !== "live_jira_create_metadata" || live.project !== "RPL" || live.issue_type !== metadata.issue_type
    || live.issue_type_id !== typeId) return `실제 Create Metadata(RPL ${metadata.issue_type} ${typeId}) 증거 없음`;
  const observed = Date.parse(live.observed_at);
  if (!Number.isFinite(observed) || observed > now || now - observed > TASK83_METADATA_MAX_AGE_MS)
    return "Create Metadata 시각이 없거나 오래됨 — 다시 조회";
  if (live.can_create !== true) return "Create 권한 증거 없음";
  const fields = live.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return "Create Metadata 필드 목록 없음";
  // Legacy 분류 필드(Product/Component/custom Labels)는 필수가 아니고 기본값도 없어야 한다.
  if (TASK83_LEGACY_FIELDS.some(id => fields[id] && (fields[id].required === true || defaultState(fields[id]) !== "no")))
    return "Legacy 분류 필드가 필수이거나 기본값이 있거나 기본값 여부를 알 수 없음 — §8.3과 충돌";
  // 직접 보내는 필드라도 기본값 정보가 어긋나면 조회 결과 자체를 믿을 수 없으므로 막는다. "모름"은 여기 걸리지 않는다.
  for (const [id, field] of Object.entries(fields)) {
    if (field?.required === true && defaultState(field) === "conflict")
      return `필수 필드(${id})의 기본값 정보가 잘못됐거나 서로 어긋난다(hasDefaultValue·defaultValue) — 다시 조회, 추측하지 않고 차단`;
  }
  const product = fields[TASK83_FIELD_IDS.product], component = fields[TASK83_FIELD_IDS.component];
  const concern = fields[TASK83_FIELD_IDS.concern];
  const optionField = f => Boolean(f) && ["no", "unknown"].includes(defaultState(f)) && f.schema?.type === "option";
  if (product?.required !== true || !optionField(product)) return "Product(10108) 필수 옵션 필드 증거 부족";
  if (component?.required !== true || !optionField(component)) return "Component(10109) 필수 옵션 필드 증거 부족";
  if (concern && (concern.required === true || !["no", "unknown"].includes(defaultState(concern))))
    return "Concern(10110)은 선택 필드이고 기본값이 없어야 한다";
  const bugProblem = bug ? bugInputError(metadata, now) : null;
  if (bugProblem) return bugProblem;
  const assigneeProblem = task83AssigneeError(fields[TASK83_ASSIGNEE_FIELD], t.assignee_account_id);
  if (assigneeProblem) return assigneeProblem;
  const reporterProblem = task83ReporterError(fields.reporter, t.reporter_account_id);
  if (reporterProblem) return reporterProblem;
  for (const [id, field] of Object.entries(fields)) {
    // RPL-569: 기본값이 true인 필수 필드는 Jira가 채운다. 기본값을 모르거나 없거나 어긋나면 추측하지 않고 차단한다(모르는 reporter는 위에서 계정 id로 확정했다).
    if (field?.required === true && !task83CoveredRequired(metadata).has(id) && id !== TASK83_ASSIGNEE_FIELD
      && defaultState(field) !== "yes" && !reporterUnknown(id, field))
      return `§8.3이 값을 채우지 않는 필수 필드(${id}) — 추측하지 않고 차단`;
  }
  const s = t.selection;
  if (!s || typeof s !== "object") return "Product·Component 선택 없음";
  if (!task83OptionPicked(product, s.product) || !task83OptionPicked(component, s.component))
    return "Product·Component 옵션 ID/값이 실제 Metadata와 불일치";
  // 설명란·중복 검색에 쓰는 Product와 저장될 옵션이 다르면 다른 제품으로 읽힌다. 대소문자·공백·-·_ 차이만 허용한다.
  const productKey = v => normalizedText(v).toLowerCase().replace(/[\s_-]+/g, "");
  if (productKey(metadata.product) !== productKey(s.product.value)) return "표시용 Product와 선택한 Product 옵션이 다르다 — 차단";
  const concerns = Array.isArray(s.concerns) ? s.concerns : null;
  if (!concerns || concerns.length > 3) return "Concern은 0~3개 배열이어야 한다";
  if (concerns.length && (!concern || !concerns.every(v => task83OptionPicked(concern, v))))
    return "Concern 옵션 ID/값이 실제 Metadata와 불일치";
  if (new Set(concerns.map(v => v.id)).size !== concerns.length) return "중복 Concern 옵션";
  return null;
}

function task83LedgerDir() {
  if (process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR) return process.env.OH_MY_AI_JIRA_TASK83_LEDGER_DIR;
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "oh-my-ai", "jira-task83-requests");
}

function requestConfirmedFile(requestId) {
  return join(task83LedgerDir(), createHash("sha256").update(requestId).digest("hex") + ".confirmed.json");
}

/** 요청 ID를 처음 확정한 날짜(Asia/Seoul)를 기록에서 읽는다. 기록이 없거나 이상하면 null이다. */
function recordedRequestDate(requestId, now = Date.now()) {
  try {
    const record = JSON.parse(readFileSync(requestConfirmedFile(requestId), "utf8"));
    const at = Date.parse(record.confirmed_at);
    if (record.request_id !== requestId || !Number.isFinite(at) || at > now) return null;
    return new Date(at + 9 * 60 * 60 * 1000).toISOString().slice(0, 10); // 한국은 서머타임이 없어 +09:00 고정이다.
  } catch {
    return null;
  }
}

/** 요청 ID의 확정 시각을 처음 한 번만 남긴다. 이미 있으면 그대로 두어 자정을 넘긴 재시도도 같은 날짜를 쓴다. */
function confirmBugRequest(requestId, now = Date.now()) {
  let temp = null;
  try {
    const dir = task83LedgerDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    temp = join(dir, `.${randomUUID()}.tmp`);
    writeFileSync(temp, JSON.stringify({ request_id: requestId, confirmed_at: new Date(now).toISOString() }) + "\n", { flag: "wx", mode: 0o600 });
    linkSync(temp, requestConfirmedFile(requestId)); // 내용이 다 쓰인 파일만 보이고, 이미 있으면 EEXIST로 남는다.
  } catch { /* 기록을 못 남겼으면 recordedRequestDate가 null이 되어 차단된다. */ } finally {
    if (temp) try { unlinkSync(temp); } catch { /* 임시 파일이 없으면 할 일이 없다. */ }
  }
}

/** 요청 날짜를 남기고, 사용자가 시작일을 주지 않았으면 등록 요청일로 채운다. 입력 객체는 바꾸지 않는다. */
function withBugStartDate(metadata) {
  const t = metadata.task_83;
  if (typeof t !== "object" || Array.isArray(t) || !TASK83_REQUEST_ID.test(t.request_id ?? "")) return metadata;
  confirmBugRequest(t.request_id);
  if (t.start_date !== undefined) return metadata;
  const value = recordedRequestDate(t.request_id);
  return value ? { ...metadata, task_83: { ...t, start_date: { value, basis: "request_date" } } } : metadata;
}

/** 요청 ID를 시도와 무관하게 한 번만 예약한다. 이미 있으면(EEXIST) Create를 다시 허가하지 않는다. */
function reserveTask83Request(requestId) {
  try {
    const dir = task83LedgerDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, createHash("sha256").update(requestId).digest("hex") + ".json");
    const fd = openSync(file, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify({ request_id: requestId, reserved_at: new Date().toISOString() }) + "\n");
    } finally {
      closeSync(fd);
    }
    return "reserved";
  } catch (error) {
    return error?.code === "EEXIST" ? "duplicate" : "ledger_error";
  }
}

// RPL-225 standing scope(정본 §8.3 확장 개정). 판정은 순수 함수다. 자동 승인 객체는 Search 단계 판정만 합성한다.
export const APPROVAL_LEVELS = new Set(["careful", "report", "delegate"]);
// 알 수 없는 값은 careful(건별 승인)이다. 실제 레벨 해석(설정과 입력의 더 엄격한 쪽)은 진입점이 한다.
export function normalizeApprovalLevel(value) {
  return APPROVAL_LEVELS.has(value) ? value : "careful";
}
const STANDING_REF = /^(DEC-\d+|RPL-\d+ comment \d+|RPL-\d+#comment-\d+)$/;
const STANDING_REQUIRED = ["requester", "scope", "revocation"];

// 구조화된 근거의 형식·필수 항목·철회 방법만 확인한다. 실제로 Owner가 지시했는지(진위)는 코드가 확인하지 못한다.
// 쓰기 제한 표지는 없음(undefined·null)과 false만 허용한다. 그 밖의 값(문자열 "true" 포함)은 제한으로 본다.
export function writeRestrictionSet(...values) {
  return values.some((v) => v !== undefined && v !== null && v !== false);
}
export function standingAuthorityError(authority, task83 = {}, issueType = "Task") {
  if (!authority || typeof authority !== "object" || Array.isArray(authority)) return "standing_scope 근거 없음";
  if (authority.kind !== "standing_scope") return "근거 kind가 standing_scope가 아님";
  for (const key of STANDING_REQUIRED) {
    if (typeof authority[key] !== "string" || authority[key].trim() === "") return `근거 필수 항목 없음: ${key}`;
  }
  if (authority.project !== "RPL" || authority.issue_type !== issueType || authority.action !== "create") {
    return `근거 범위는 RPL·${issueType}·create만 허용`;
  }
  if (typeof authority.authority_ref !== "string" || !STANDING_REF.test(authority.authority_ref)) {
    return "근거 authority_ref 형식 불량(DEC 번호 또는 Jira 코멘트 ID)";
  }
  if (task83.authority_kind !== "standing_scope" || task83.authority_ref !== authority.authority_ref) {
    return "§8.3 authority_kind·authority_ref가 근거와 다름";
  }
  return null;
}

/**
 * 건별 승인을 생략해도 되는지 판정한다. eligible이 아니면 기존 Preview → 건별 승인 경로를 그대로 쓴다.
 * requestIdAvailable은 "예약 가능(아직 미사용)"이다. 실제 예약은 승인 단계에서 원자적으로 한다(판정만으로 ID를 소모하지 않는다).
 * searchFlow는 "fresh"(시작 성공 뒤 처음 받은 검색 결과)일 때만 자동 승인을 허용한다.
 * revalidationProblem은 승인 직전 시작 단계 전체 재검증 결과(문제 문자열 또는 null)다.
 */
export function standingScopeDecision({
  issueType, issueTypeId, authority, approvalLevel, effective, duplicateVerdict, metadataValid, requestIdAvailable,
  targetMode = false, subIssue = false, task83AuthorityKind, task83AuthorityRef, writeRestricted = false,
  searchFlow = "stale", revalidationProblem = null, now = Date.now(),
} = {}) {
  const no = (reason) => ({ eligible: false, reason });
  if (targetMode) return no("G3 Target 모드에는 standing scope를 적용하지 않는다 — 건별 승인");
  // Task와 발효된 §8.3-X Bug만 대상이다. 발효·근거는 유형별로 따로 본다. Sub-task·Epic 등은 스키마 미구현이다.
  const bug = issueType === "Bug";
  if (issueType !== "Task" && !bug) return no("Task·Bug 외 유형은 standing scope 스키마 미구현 — 건별 승인");
  if (subIssue === true) return no("하위 작업(sub_issue) 스키마는 정본 미발효 — 건별 승인");
  if (issueTypeId !== TASK83_TYPE_IDS[issueType]) return no(`${issueType} 유형 ID(${TASK83_TYPE_IDS[issueType]}) 불일치 — 건별 승인`);
  if (!APPROVAL_LEVELS.has(approvalLevel) || approvalLevel === "careful") return no("승인 레벨이 careful이거나 알 수 없음 — 건별 승인");
  const effectiveProblem = bug ? bugEffectiveError(effective, now) : task83EffectiveError(effective, now);
  if (effectiveProblem) return no(effectiveProblem + " — 건별 승인");
  const authorityProblem = standingAuthorityError(authority, { authority_kind: task83AuthorityKind, authority_ref: task83AuthorityRef }, issueType);
  if (authorityProblem) return no(authorityProblem + " — 건별 승인");
  if (writeRestricted === true) return no("현재 요청의 쓰기 제한(READ-ONLY 등)이 상시 범위보다 우선 — 건별 승인");
  if (duplicateVerdict !== "none") return no(`중복 판정 ${String(duplicateVerdict)} — Create 0, 사람이 결정`);
  if (metadataValid !== true) return no("메타데이터 검증 실패 — 건별 승인");
  if (requestIdAvailable !== true) return no("요청 ID 사용 불가(이미 예약·사용) — 건별 승인");
  if (searchFlow !== "fresh") return no("시작 성공 뒤 첫 검색 결과가 아니다(재검색·이미 판정된 state) — 건별 승인");
  if (revalidationProblem) return no(`시작 단계 재검증 실패(${revalidationProblem}) — 건별 승인`);
  return { eligible: true, reason: (bug ? "Bug·§8.3-X" : "Task·§8.3") + " 발효 확인·구조화된 standing_scope 근거·중복 없음·메타데이터·시작 단계 재검증 통과" };
}

// 승인 직전 시작 단계 전체 검증. 시작 성공 표지는 state 안에 있어 변조를 못 막으므로 자동 승인 전에 다시 본다.
function startRevalidationError(state) {
  const m = state.metadata ?? {};
  if (!hasValidContract(state.contract)) return "계약 14필드 검증 실패";
  if (missingCreateMetadata(state.contract, m).length) return "필수 Metadata 누락";
  if (m.project !== "RPL") return "Project가 RPL이 아님";
  if (m.parent != null && !(typeof m.parent === "string" && /^RPL-[0-9]+$/.test(m.parent))) return "상위 이슈 키 형식 오류";
  if (isSubIssue(m) && m.parent == null) return "하위 작업 상위 키 없음";
  for (const capability of ["jira.search", "jira.create", "jira.read"]) {
    if (!hasCapability(state, capability)) return "Capability 없음: " + capability;
  }
  if (!validSiteOrigin(state.runtime_evidence?.jira_site_origin)) return "Site Origin 검증 실패";
  return null;
}

function task83RequestIdAvailable(requestId) {
  try {
    return !existsSync(join(task83LedgerDir(), createHash("sha256").update(requestId).digest("hex") + ".json"));
  } catch {
    return false;
  }
}

function task83CreateFields(t, bug = false) {
  const s = t.selection;
  return {
    [TASK83_FIELD_IDS.product]: { id: s.product.id },
    [TASK83_FIELD_IDS.component]: { id: s.component.id },
    ...(s.concerns.length ? { [TASK83_FIELD_IDS.concern]: s.concerns.map(v => ({ id: v.id })) } : {}),
    ...(t.assignee_account_id !== undefined ? { [TASK83_ASSIGNEE_FIELD]: [{ id: t.assignee_account_id }] } : {}),
    ...(bug ? { [BUG_START_DATE]: t.start_date.value } : {}),
  };
}

function targetCreateError(target, metadata) {
  if (!target || typeof target !== "object" || Array.isArray(target)) return "Target Create 설정 없음";
  if (target.mode !== "single_supervised") return "승인된 직렬·단일 Writer 모드 필요";
  const cutover = target.cutover, live = target.create_metadata, chosen = target.selection;
  if (!cutover || cutover.status !== "approved"
    || ![cutover.approval_ref, cutover.activation_ref, cutover.effective_from, cutover.effective_to,
      cutover.request_time, cutover.rollback_ref].every(normalizedText)) return "유형별 G3 Cutover 승인·기간·복구 증거 부족";
  const from = Date.parse(cutover.effective_from), to = Date.parse(cutover.effective_to);
  const requested = Date.parse(cutover.request_time), checked = Date.parse(live?.observed_at);
  const now = Date.now();
  // Never trust a caller-provided request_time as the actual current clock.
  // Late replays must not reuse a previously valid activation window.
  if (![from, to, requested, checked].every(Number.isFinite) || !(from <= now && now <= to)
    || Math.abs(now - requested) > 5 * 60 * 1000
    || checked > now || now - checked > 60 * 60 * 1000) return "G3 활성 기간 또는 최신 Jira Metadata 증거 불일치";
  if (!target.request_id || !normalizedText(target.ledger_ref)
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(target.request_id)) return "지속 저장 가능한 CreateRequestId 및 Ledger 필요";
  if (!["reader", "board", "automation", "rollback", "ledger"].every(k => target.readiness?.[k] === true))
    return "Reader/Board/Automation/Rollback/Ledger 사전 검증 미완료";
  const supportedTypeId = TARGET_ISSUE_TYPES.get(metadata?.issue_type);
  if (!supportedTypeId || metadata.project !== "RPL" || !live
    || live.source !== "live_jira_create_metadata" || live.project !== metadata.project
    || live.issue_type !== metadata.issue_type
    || live.issue_type_id !== supportedTypeId) return "Jira Issue Type·실제 Create Metadata 불일치";
  const fields = live.fields;
  const allowMissingLegacy = metadata.project === "RPL" && supportedTypeId === "10010"
    && live.issue_type === "Task" && live.issue_type_id === "10010";
  if (!fields || typeof fields !== "object" || Array.isArray(fields)
    || LEGACY_CLASSIFICATION_FIELDS.some(k => {
      if (!Object.hasOwn(fields, k)) return !allowMissingLegacy;
      return !fields[k] || fields[k].required !== false || fields[k].hasDefaultValue !== false
        || (fields[k].defaultValue != null
          && !(Array.isArray(fields[k].defaultValue) && fields[k].defaultValue.length === 0));
    }))
    return "Legacy 필수/기본값 해제 미검증";
  if (fields[TARGET_FIELDS.product]?.required !== true || fields[TARGET_FIELDS.component]?.required !== true
    || fields[TARGET_FIELDS.concern]?.required !== false) return "Target 필수/선택 계약 미검증";
  for (const [kind, id] of Object.entries(TARGET_FIELDS)) {
    const field = fields[id], schema = field.schema;
    if (field.hasDefaultValue !== false || field.defaultValue != null
      || (kind === "concern"
        ? schema?.type !== "array" || schema.items !== "option"
          || schema.custom !== "com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes"
        : schema?.type !== "option"
          || schema.custom !== "com.atlassian.jira.plugin.system.customfieldtypes:select"))
      return "Target 타입 또는 기본값 없음 미검증";
  }
  if (!chosen || !Array.isArray(chosen.concerns) || chosen.concerns.length > 3)
    return "Target Product·Component 또는 Concern 0~3개가 필요";
  for (const [kind, values] of [["product", [chosen.product]], ["component", [chosen.component]],
    ["concern", chosen.concerns]]) {
    const field = fields[TARGET_FIELDS[kind]];
    if (!Array.isArray(field.allowedValues)) return "실제 Target 허용 옵션 목록 미확인";
    if (values.some(v => !v || typeof v.id !== "string" || !/^\d+$/.test(v.id) || !normalizedText(v.value)
      || !field.allowedValues.some(a => a.id === v.id && a.value === v.value)))
      return "선택한 Target 옵션 ID/값이 Jira Metadata와 불일치";
  }
  if (new Set(chosen.concerns.map(v => v.id)).size !== chosen.concerns.length) return "중복 Concern 옵션";
  const extra = target.supplemental_fields ?? {};
  if (!extra || typeof extra !== "object" || Array.isArray(extra)
    || Object.keys(extra).some(k => !SUPPLEMENTAL_CREATE_FIELDS.has(k) || extra[k] == null))
    return "승인 외 보조 Create 필드 또는 누락 값";
  for (const id of SUPPLEMENTAL_CREATE_FIELDS) {
    const field = fields[id], schema = field?.schema;
    if (!field || typeof field.required !== "boolean" || typeof field.hasDefaultValue !== "boolean"
      || (id === "customfield_10045" ? schema?.type !== "array" || schema.items !== "user"
        : schema?.type !== "date")) return "보조 Create 필드 Metadata·타입 미검증";
    if ((field.hasDefaultValue && !validSupplementalValue(id, field.defaultValue))
      || (!field.hasDefaultValue && field.defaultValue != null))
      return "보조 Create 필드 기본값 증거 불일치";
    const value = extra[id];
    if (value === undefined) {
      if (field.required && !field.hasDefaultValue) return "필수 보조 Create 필드 값 누락";
      continue;
    }
    if (!validSupplementalValue(id, value)) return "보조 Create 필드 값·타입 불일치";
  }
  // m-01: Epic 시작일은 Jira 기본값이 있어도 계약에 명시해야 한다(기본값에 의존하지 않는다).
  if (isEpicIssueType(metadata?.issue_type) && !validSupplementalValue(EPIC_START_DATE, extra[EPIC_START_DATE]))
    return "Epic 시작일(customfield_10015) 명시 필요 — 기본값에 의존하지 않음";
  return null;
}

function targetCreateFields(snapshot, includeSupplemental = true) {
  const t = snapshot.target_create, selected = t.selection;
  return {
    [TARGET_FIELDS.product]: { id: selected.product.id },
    [TARGET_FIELDS.component]: { id: selected.component.id },
    ...(selected.concerns.length ? { [TARGET_FIELDS.concern]: selected.concerns.map(v => ({ id: v.id })) } : {}),
    ...(includeSupplemental ? t.supplemental_fields : {}),
  };
}

// Protocol state is transport data, not a new approval. Preserve the displayed
// Snapshot and verified capabilities at every Target boundary. The external
// adapter still authenticates approval, live metadata, and durable receipts.
function approvedTargetSnapshotError(state, revalidateLive = false) {
  const snapshot = state.approved_snapshot;
  if (!state.target_mode || !snapshot?.target_create || !state.preview_id
    || previewId(snapshot) !== state.preview_id) return "Approved Preview integrity mismatch";
  try {
    if (!state.search || previewId(previewPayload(state, state.search)) !== state.preview_id)
      return "Current Target state differs from approved Preview";
  } catch { return "Incomplete approved Target state"; }
  if (["await_read", "await_origin"].includes(state.stage)
    && (state.created_issue?.key !== state.report.actual_issue_key
      || state.created_issue?.url !== state.report.actual_issue_url
      || !issueUrlMatches(state.created_issue?.url, trustedSiteOrigin(snapshot.runtime_evidence),
        state.created_issue?.key))) return "Created Issue identity differs from Create evidence";
  if (!["jira.search", "jira.create", "jira.intent.persist", "jira.read", "jira.origin.persist"]
    .every(capability => hasCapability(state, capability))) return "Target capability no longer verified";
  if (revalidateLive && (targetCreateError(snapshot.target_create, snapshot)
    || targetCreateError(state.metadata?.target_create, state.metadata)))
    return "G3 activation or Metadata expired before Jira Create";
  return null;
}

function targetQuarantine(state, reason) {
  state.stage = "quarantined";
  return terminal(state, {
    mutation_status: "possibly_applied", verification_status: "not_verifiable",
    origin_status: "UNKNOWN_ORIGIN", read_authority: "none", write_authority: "frozen",
    allowed_next_step: reason + "; no automatic retry or legacy fallback",
  });
}

function previewPayload(state, search) {
  return canonicalize({
    contract: Object.fromEntries(CONTRACT_FIELDS.map((field) => [field, state.contract[field]])),
    project: state.metadata.project,
    issue_type: state.metadata.issue_type,
    assignee: state.metadata.assignee,
    // Create 화면에 없는 Priority는 Preview에서 null로 두고 '없음'을 표시한다(payload에도 넣지 않는다).
    priority: priorityOnCreateScreen(state.metadata) ? state.metadata.priority : null,
    ...(priorityOnCreateScreen(state.metadata) ? {} : { priority_on_create_screen: false }),
    // RPL-569: Jira가 Create 때 채우는 필수 필드(기본값 있음)를 Preview·승인 해시에 드러낸다. 없으면 키를 만들지 않아 기존 해시가 그대로다.
    ...(jiraFilledFieldIds(state).length ? { jira_filled_fields: jiraFilledFieldIds(state) } : {}),
    labels: canonicalLabels(state.metadata.labels),
    product: state.metadata.product,
    primary_repository: state.metadata.repository,
    area: state.metadata.area,
    branch: state.metadata.branch ?? null,
    pr: state.metadata.pr ?? null,
    current_head: state.metadata.current_head ?? null,
    // 카드는 승인된 Preview에 포함돼야 승인 뒤 바뀌지 않는다. 없으면 키 자체를 만들지 않아 기존 해시가 그대로다.
    ...(state.metadata.card != null ? { card: Object.fromEntries(CARD_KEYS.map((key) => [key, state.metadata.card[key]])) } : {}),
    // 부모 이슈는 승인된 Preview에 포함돼야 승인 뒤 바뀌지 않는다. 없으면 키 자체를 만들지 않는다.
    ...(state.metadata.parent != null ? { parent: state.metadata.parent } : {}),
    ...(state.target_mode ? { target_create: state.metadata.target_create } : {}),
    // §8.3 설정도 Preview에 넣어야 승인 뒤 Metadata·옵션·요청 ID가 바뀌지 않는다. 일반 경로면 키를 만들지 않아 기존 해시가 그대로다.
    ...(state.task83_mode ? { task_83: state.metadata.task_83 } : {}),
    // 버그 본문 3항목도 승인한 내용 그대로 보내도록 해시에 묶는다. Task면 키를 만들지 않는다.
    ...(isBug83(state.metadata) ? { bug_report: Object.fromEntries(BUG_REPORT_KEYS.map(key => [key, state.metadata.bug_report?.[key]])) } : {}),
    // RPL-569: 기본값 여부를 모르는 필드를 승인자에게 보인다. 없으면 키를 만들지 않아 기존 해시가 그대로다.
    ...(state.task83_mode && task83UnknownDefaults(state.metadata.task_83).length
      ? { default_unknown_fields: task83UnknownDefaults(state.metadata.task_83) } : {}),
    ...(offScreenFields(state.metadata).length ? { fields_not_on_create_screen: offScreenFields(state.metadata) } : {}),
    // RPL-569: Legacy Preview에 실제 Create Metadata(유형 ID·필수 필드·허용 옵션)를 넣어 사람이 보고 승인하게 하고, 승인 뒤 바뀌면 preview_id가 달라진다.
    ...(state.metadata.create_metadata != null && !state.target_mode && !state.task83_mode ? { create_metadata: state.metadata.create_metadata } : {}),
    duplicate_search: search,
    reuse_candidate: search.issue ?? null,
    runtime: state.runtime,
    capability_evidence: state.capabilities,
    runtime_evidence: state.runtime_evidence,
    // 시도(attempt)를 해시 재료에 넣어 preview_id가 시도마다 달라지게 한다. 같은 내용이어도 시도 A의 승인은 시도 B에 쓰이지 않는다.
    attempt_id: state.attempt_id ?? null,
    // RPL-225: 승인 레벨과 근거는 Preview 해시에 묶는다. 바뀌면 이전 승인은 무효다. 입력이 없으면 키를 만들지 않아 기존 해시가 그대로다.
    ...(state.approval_level !== undefined ? { approval_level: state.approval_level } : {}),
    ...(state.authority !== undefined ? { authority: state.authority } : {}),
  });
}

function jiraFilledFieldIds(state) {
  if (state.target_mode) return [];
  if (state.task83_mode) {
    const t = state.metadata.task_83;
    // 계정 id를 직접 보내는 담당자 필드는 Jira가 채우는 필드가 아니다.
    const covered = task83CoveredRequired(state.metadata);
    return jiraFilledRequiredFields(t?.create_metadata?.fields, t?.assignee_account_id === undefined
      ? covered : new Set([...covered, TASK83_ASSIGNEE_FIELD]));
  }
  return jiraFilledRequiredFields(state.metadata.create_metadata?.fields, LEGACY_COVERED_REQUIRED);
}

function previewId(payload) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

// 소비 원장 위치: 명시 환경변수 우선, 없으면 사용자 state 디렉터리. 시도(attempt)마다 파일 하나를 'wx'로 만든다.
function legacyConsumptionDir() {
  if (process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR) return process.env.OH_MY_AI_JIRA_PREVIEW_LEDGER_DIR;
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "oh-my-ai", "jira-preview-consumed");
}

/** Returns "claimed" once per (preview, attempt). Any reload of the same attempt sees "consumed". Fails closed on I/O errors. */
function claimLegacyConsumption(state, previewIdValue) {
  if (typeof state.attempt_id !== "string" || !state.attempt_id) return "missing_attempt";
  try {
    const dir = legacyConsumptionDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, createHash("sha256").update(`${previewIdValue}\n${state.attempt_id}`).digest("hex") + ".json");
    const fd = openSync(file, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify({ preview_id: previewIdValue, attempt_id: state.attempt_id, consumed_at: new Date().toISOString() }) + "\n");
    } finally {
      closeSync(fd);
    }
    return "claimed";
  } catch (error) {
    return error?.code === "EEXIST" ? "consumed" : "ledger_error";
  }
}

// 사람이 읽는 순서(RPL-198): 카드 -> 기계 머리말 -> 읽기용 본문 -> 14개 계약 필드(접기).
// 카드(snapshot.card)가 없으면 기존 모양(머리말 + 14개 필드)을 그대로 쓴다. 형식 정본은 docs/harness/communication-spec.md 4장.
function createDescription(snapshot) {
  const header = [
    `Product: ${snapshot.product}`, `Primary Repository: ${snapshot.primary_repository}`,
    `Area: ${normalizedArea(snapshot.area)}`,
    `Assignee: ${snapshot.assignee}`, `Priority: ${snapshot.priority ?? "Not on Create screen"}`,
    `Branch: ${normalizedText(snapshot.branch) || "Not Verifiable"}`,
    `PR: ${snapshot.pr ?? "Not created"}`, `Current HEAD: ${snapshot.current_head ?? "Not Verifiable"}`,
  ];
  // E.1 Target 요청 ID는 머리말에 기록한다(Canary RPL-129와 같은 형식). Legacy 분류 필드가 아니며, 중복 방지를 원자적으로 보장하지 않는다(예약은 Intent 원장이 한다).
  if (normalizedText(snapshot.target_create?.request_id)) header.push(`Request ID: ${snapshot.target_create.request_id}`);
  const fields = CONTRACT_FIELDS.map((field) => `## ${field}\n${snapshot.contract[field]}`);
  const bug = isBug83(snapshot) && snapshot.bug_report ? BUG_REPORT_KEYS.flatMap(key => [`### ${BUG_REPORT_LABELS[key]}`, snapshot.bug_report[key], ""]) : [];
  if (bug.length) header.push(`Start Date: ${snapshot.task_83.start_date.value} (${START_DATE_BASIS_LABELS[snapshot.task_83.start_date.basis]})`);
  if (snapshot.card == null) return [...header, "", ...bug, ...fields].join("\n");
  const card = CARD_KEYS.map((key) => `> **${CARD_LABELS[key]}** · ${snapshot.card[key]}`);
  const bullets = (text) => String(text).split("\n").map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim()).filter(Boolean);
  const body = [
    ...bug,
    "### 왜 하나", snapshot.contract.Context, "",
    "### 무엇을 하나", snapshot.contract.Goal, "", snapshot.contract["In Scope"], "",
    "### 끝났다고 보는 기준", ...bullets(snapshot.contract["Acceptance Criteria"]).map((line) => `- [ ] ${line}`), "",
    "### 관련 티켓", snapshot.contract.Dependencies,
  ];
  return [...card, "", ...header, "", ...body, "", "### 상세 배경", "<details><summary>티켓 계약 14개 필드</summary>", "", ...fields, "", "</details>"].join("\n");
}

function searchRequest(contract, metadata) {
  const request = {
    project: "RPL", summary_keywords: contract.Summary, product: metadata.product,
    repository: metadata.repository, area: metadata.area, related_pr: metadata.pr ?? null,
    branch: metadata.branch ?? null, decision: metadata.decision ?? null,
    existing_issue_key: metadata.existing_issue_key ?? null, created_after: metadata.created_after ?? null,
    // 상위 이슈(parent)가 다르면 같은 제목이어도 다른 작업이므로 지문에도 넣는다.
    parent: metadata.parent ?? null,
    contract_fingerprint_candidate: `${contract.Summary}|${metadata.product}|${metadata.repository}|${normalizedArea(metadata.area)}|${metadata.parent ?? "no-parent"}`,
  };
  if (metadata.target_create) {
    request.create_preflight = buildJiraTicketCreateRequest({
      project: metadata.project, issue_type: metadata.issue_type, contract,
      assignee: metadata.assignee, priority: metadata.priority,
      labels: canonicalLabels(metadata.labels), product: metadata.product,
      primary_repository: metadata.repository, area: metadata.area,
      branch: metadata.branch ?? null, pr: metadata.pr ?? null,
      current_head: metadata.current_head ?? null, target_create: metadata.target_create,
    });
  }
  return request;
}

const MUTATION_RANK = { "0": 0, not_started: 0, possibly_applied: 1, applied: 2 };

/**
 * The single write path for the report. Once a Jira Issue Key is on record, its Key, URL,
 * mutation status and create-call count are append-only: any later result (rejection, timeout,
 * error) may add a status or evidence line, but it cannot erase or downgrade the Issue evidence.
 */
function commitReport(state, patch) {
  const report = state.report;
  const evidenced = Boolean(report.actual_issue_key);
  for (const [field, value] of Object.entries(patch)) {
    if (evidenced && (field === "actual_issue_key" || field === "actual_issue_url")) {
      if (value != null && value !== report[field])
        report.write_evidence.push(`Conflicting ${field} refused; recorded ${report[field]} kept`);
      continue;
    }
    if (evidenced && field === "mutation_status") {
      if ((MUTATION_RANK[value] ?? 0) >= (MUTATION_RANK[report.mutation_status] ?? 0)) report.mutation_status = value;
      continue;
    }
    if (evidenced && field === "create_call_count") {
      report.create_call_count = Math.max(report.create_call_count ?? 0, value ?? 0);
      continue;
    }
    report[field] = value;
  }
  return { state, report, required_action: null };
}

function terminal(state, patch) {
  return commitReport(state, patch);
}

/** Pure Core payload builder shared with offline previews; it grants no authorization. */
export function buildJiraTicketCreateRequest(snapshot) {
  const metadata = snapshot.target_create?.create_metadata;
  const usesTaskMetadata = snapshot.project === "RPL" && snapshot.issue_type === "Task"
    && metadata?.issue_type_id === "10010" && metadata.fields != null;
  const approvedTypeId = snapshot.target_create ? null : (snapshot.task_83 ?? snapshot).create_metadata?.issue_type_id;
  const offScreen = snapshot.fields_not_on_create_screen ?? [];
  const wrappers = Object.fromEntries(["assignee", "priority", "labels"]
    .filter(field => !(field === "priority" && snapshot.priority_on_create_screen === false))
    .filter(field => !offScreen.includes(field))
    // 버그 담당자는 조회한 계정 id 필드로만 보낸다. 이름은 Description에만 남긴다.
    .filter(field => !(field === "assignee" && isBug83(snapshot)))
    .filter(field => !usesTaskMetadata || Object.hasOwn(metadata.fields, field))
    .map(field => [field, snapshot[field]]));
  return {
    project: snapshot.project, issue_type: snapshot.issue_type, summary: snapshot.contract.Summary,
    description: createDescription(snapshot),
    ...wrappers,
    // 하위 작업은 상위 이슈 키를 실어야 상위 밑에 생긴다(work-assignment: 기존 상위 이슈 밑에 만든다).
    ...(snapshot.parent != null ? { parent: snapshot.parent } : {}),
    ...(snapshot.target_create ? { fields: targetCreateFields(snapshot) } : {}),
    ...(snapshot.task_83 ? { fields: task83CreateFields(snapshot.task_83, isBug83(snapshot)) } : {}),
    // RPL-569: 승인된 메타데이터의 유형 ID를 함께 보내 이름만으로 유형을 찾지 않게 한다. G3 Target은 어댑터가 자체 binding을 쓴다.
    ...(approvedTypeId ? { issue_type_id: approvedTypeId } : {}),
  };
}

function validSiteOrigin(origin) {
  try { return new URL(origin).origin === origin; } catch { return false; }
}

// RPL-568: 결과 URL과 맞춰 볼 Site Origin은 신뢰 출처(MCP 리소스)에서 얻은 값만 쓴다.
// 사람이 넣은 값(manual)이나 출처 누락은 결과 URL이 같은 origin이어도 확인 근거가 아니다.
export const TRUSTED_SITE_ORIGIN_SOURCE = "mcp_resource";
export function trustedSiteOrigin(runtimeEvidence) {
  return runtimeEvidence?.jira_site_origin_source === TRUSTED_SITE_ORIGIN_SOURCE ? runtimeEvidence.jira_site_origin : null;
}

function issueUrlMatches(url, siteOrigin, key) {
  try {
    const parsed = new URL(url);
    return parsed.origin === siteOrigin && parsed.pathname === `/browse/${key}`;
  } catch {
    return false;
  }
}

/** Runtime-neutral first stage. It emits a semantic action; it never invokes Jira. */
export function beginJiraTicketCreateWorkflow(input) {
  const state = {
    runtime: input.runtime,
    contract: input.contract,
    metadata: input.metadata,
    capabilities: input.capabilities ?? {},
    runtime_evidence: input.runtime_evidence ?? {},
    report: baseReport(),
    // 시도(attempt) 식별자. 저장본 재적재로 같은 시도가 되살아나는지 원장으로 가린다.
    attempt_id: randomUUID(),
  };
  // RPL-225: 승인 레벨과 standing scope 근거는 실행 환경이 주는 값만 쓴다(Preview 해시에 포함).
  if (input.approval_level !== undefined) state.approval_level = input.approval_level;
  if (input.authority !== undefined) state.authority = input.authority;
  // 쓰기 제한 표지는 시작 입력 최상위에서도 받는다(metadata·authority와 같은 규칙으로 판정한다).
  if (input.write_restricted !== undefined) state.write_restricted = input.write_restricted;
  if (input.read_only !== undefined) state.read_only = input.read_only;
  state.report.preview_evidence.push(`Runtime: ${state.runtime ?? "unknown"}`);
  state.target_mode = state.metadata?.target_create != null;
  // M-01: Epic에 Target 계약이 없으면 Search 전에 막는다. Legacy나 §8.3 Task 경로로 대신 진행하지 않는다.
  if (isEpicIssueType(state.metadata?.issue_type) && !state.target_mode) return terminal(state, {
    approval_status: "blocked", verification_status: "not_verifiable", target_create_status: "blocked",
    allowed_next_step: "Epic은 E.1 Target 경로로만 만든다. target_create 계약 없이는 Search·Create를 하지 않는다 (Legacy Create 우회 금지)",
  });
  if (state.target_mode) {
    const targetProblem = targetCreateError(state.metadata.target_create, state.metadata);
    if (targetProblem) return terminal(state, {
      approval_status: "blocked", verification_status: "not_verifiable",
      allowed_next_step: targetProblem, target_create_status: "blocked",
    });
    for (const capability of ["jira.intent.persist", "jira.read", "jira.origin.persist"]) {
      if (!hasCapability(state, capability)) return terminal(state, {
        approval_status: "blocked", allowed_next_step: "Missing verified capability: " + capability,
        target_create_status: "blocked",
      });
    }
  }
  // §8.3 일반 Task 경로: task_83 설정이 있을 때만 켜진다. 발효 전·Metadata 불일치는 검색·Create 전에 차단한다.
  if (state.metadata?.task_83 != null) {
    state.task83_mode = true;
    if (isBug83(state.metadata) && !state.target_mode) state.metadata = withBugStartDate(state.metadata);
    if (state.target_mode) return terminal(state, {
      approval_status: "blocked", target_create_status: "blocked", allowed_next_step: "§8.3 경로와 G3 Target 경로는 동시에 쓸 수 없다",
    });
    const task83Problem = task83MetadataError(state.metadata);
    if (task83Problem) return terminal(state, {
      approval_status: "blocked", verification_status: "not_verifiable", allowed_next_step: task83Problem,
    });
    for (const capability of ["jira.create", "jira.read"]) {
      if (!hasCapability(state, capability)) return terminal(state, {
        approval_status: "blocked", allowed_next_step: "Missing verified capability: " + capability,
      });
    }
  }
  if (state.metadata?.create_fields != null && (state.target_mode || state.task83_mode)) return terminal(state, {
    approval_status: "blocked", allowed_next_step: "create_fields 입력은 지원하지 않는다. G3 Target·§8.3은 각자의 selection을 쓴다",
  });
  const missing = missingCreateMetadata(state.contract, state.metadata);
  if (missing.length) return terminal(state, {
    missing_metadata: missing, approval_status: "blocked", verification_status: "NOT_VERIFIABLE", allowed_next_step: "누락 Metadata 보완",
  });
  if (!hasValidContract(state.contract)) return terminal(state, {
    approval_status: "blocked", allowed_next_step: "Resolve the Ticket Contract validation failures",
  });
  if (state.metadata.project !== "RPL") return terminal(state, {
    verification_status: "not_verifiable", allowed_next_step: "이 도구는 RPL 프로젝트 전용입니다. RPL 업무면 프로젝트를 확인하고, 다른 회사·조직 업무면 그쪽 티켓 도구를 쓰세요",
  });
  if (state.metadata.parent != null && !(typeof state.metadata.parent === "string" && /^RPL-[0-9]+$/.test(state.metadata.parent))) {
    return terminal(state, {
      verification_status: "not_verifiable", allowed_next_step: "상위 이슈 키를 RPL-<번호> 형식으로 확인 (추측 전달 금지)",
    });
  }
  if (isSubIssue(state.metadata) && state.metadata.parent == null) return terminal(state, {
    verification_status: "not_verifiable",
    allowed_next_step: "하위 작업은 상위 이슈 키(RPL-<번호>)가 필요하다. 상위 없이 최상위 이슈를 만들지 말고 Owner에게 상위 이슈를 확인",
  });
  // RPL-569: Legacy 경로도 Search 전에 실제 Create Metadata 증거를 확인한다(Search·Create 0).
  if (!state.target_mode && !state.task83_mode) {
    const legacyProblem = liveCreateMetadataError(state.metadata);
    if (legacyProblem) return terminal(state, {
      approval_status: "blocked", verification_status: "not_verifiable", allowed_next_step: legacyProblem,
    });
  }
  if (!hasCapability(state, "jira.search")) return terminal(state, {
    allowed_next_step: "Connect Jira MCP/Plugin or review the Ticket Contract manually",
  });
  state.report.search_attempted = true;
  state.search_expected = true;
  return { state, report: state.report, required_action: { type: "jira.search_required", request: searchRequest(state.contract, state.metadata) } };
}

/** Accepts a runtime-normalized result after exactly one Jira search tool call. */
export function applyJiraSearchResult(state, search) {
  // 이미 승인돼 Create 허가에 쓰였거나 승인 단계에 들어간 Preview는 검색 결과로 되살리지 않는다(중복 Create 방지).
  if (state.preview_status === "consumed" || state.approved_snapshot || state.stage) return terminal(state, {
    approval_status: "blocked", verification_status: "not_verifiable",
    allowed_next_step: "이미 Create 허가에 쓰였거나 승인 단계인 Preview는 다시 검색·발행하지 않는다. 새 작업 요청으로 새 Preview를 만든다",
  });
  if (state.target_mode) {
    const problem = targetCreateError(state.metadata?.target_create, state.metadata);
    if (problem) return terminal(state, {
      approval_status: "blocked", target_create_status: "blocked",
      allowed_next_step: "Target metadata changed after Search: " + problem,
    });
  }
  // 시작 성공 뒤 첫 검색 결과만 자동 승인 판정에 쓴다. 이후 결과(재검색·similar 뒤 재주입)는 자격을 잃는다.
  const firstSearchAfterStart = state.search_expected === true && state.search_consumed !== true;
  state.search_consumed = true;
  if (search?.tool_call_count !== 1) return terminal(state, {
    search_result: "unclear", duplicate_status: "unknown", allowed_next_step: "Resolve Jira search evidence before creating an Issue",
  });
  state.search = search;
  state.report.search_result = search.status ?? "unclear";
  state.report.preview_evidence.push(`Search result: ${search.status ?? "unknown"}`, `Search tool calls: ${search.tool_call_count}`);
  if (search.status === "exact_duplicate") {
    // 같은 제목이어도 상위 이슈가 같다는 근거(issue.parent)가 있어야 재사용 후보가 된다. 불일치·미확인은 사람이 결정한다.
    // parent 필드가 없으면 미확인이다. 미확인을 null(확인된 최상위)로 읽으면 최상위 요청이 잘못 exact가 된다.
    const candidateParentVerified = search.issue !== undefined && search.issue !== null && Object.hasOwn(search.issue, "parent") && search.issue.parent !== undefined;
    const sameParent = candidateParentVerified && (search.issue.parent ?? null) === (state.metadata?.parent ?? null);
    if (!sameParent) return terminal(state, {
      duplicate_status: "similar", approval_status: "decision_required", reuse_candidate: search.issue ?? null,
      allowed_next_step: "같은 제목이지만 상위 이슈가 다르거나 확인되지 않는다. Owner가 재사용 또는 새 Create를 결정한다",
    });
    return terminal(state, {
      duplicate_status: "exact", reuse_candidate: search.issue ?? null, allowed_next_step: "Reuse the existing Jira Issue",
    });
  }
  if (search.status === "similar") return terminal(state, {
    duplicate_status: "similar", approval_status: "decision_required", reuse_candidate: search.issue ?? null, allowed_next_step: "Ask a human whether to reuse or create a Jira Issue",
  });
  if (search.status === "failed") return terminal(state, {
    duplicate_status: "unknown", allowed_next_step: "Resolve Jira search evidence before creating an Issue",
  });
  if (search.status !== "none") return terminal(state, {
    search_result: "unclear", duplicate_status: "unknown", allowed_next_step: "Resolve Jira search evidence before creating an Issue",
  });
  state.report.duplicate_status = "none";
  state.preview = previewPayload(state, search);
  state.preview_id = previewId(state.preview);
  state.report.preview_id = state.preview_id;
  // 상시 범위로 건별 승인을 건너뛰어도 실행 기록에는 남긴다.
  if (state.preview.default_unknown_fields) state.report.preview_evidence.push(
    `Default unknown: ${state.preview.default_unknown_fields.map(f => `${f.field}=${f.handling}`).join(", ")}`);
  // 레거시 Preview 상태: published(사용자에게 보임) → consumed(Create 1회 허가에 사용됨). 재사용 금지.
  if (!state.target_mode) state.preview_status = "published";
  if (!hasCapability(state, "jira.create")) return terminal(state, {
    allowed_next_step: "Connect Jira Create capability before approving a Create Preview",
  });
  if (!validSiteOrigin(state.runtime_evidence.jira_site_origin)) return terminal(state, {
    allowed_next_step: "Verify the Jira Site Origin before approving a Create Preview",
  });
  // RPL-225: Target 모드에는 standing scope를 적용하지 않는다. Task·§8.3 발효·근거·중복 없음·메타데이터가 모두 맞을 때만 건별 승인을 합성한다.
  const decision = standingScopeDecision({
    issueType: state.metadata.issue_type, issueTypeId: state.metadata.task_83?.create_metadata?.issue_type_id,
    authority: state.authority, approvalLevel: state.approval_level === undefined ? undefined : normalizeApprovalLevel(state.approval_level),
    effective: state.metadata.task_83?.effective, duplicateVerdict: search.status,
    metadataValid: state.task83_mode === true && task83MetadataError(state.metadata) === null,
    requestIdAvailable: state.task83_mode === true && task83RequestIdAvailable(state.metadata.task_83?.request_id),
    targetMode: state.target_mode === true, subIssue: state.metadata.sub_issue === true,
    task83AuthorityKind: state.metadata.task_83?.authority_kind, task83AuthorityRef: state.metadata.task_83?.authority_ref,
    writeRestricted: writeRestrictionSet(
      state.metadata.write_restricted, state.metadata.read_only, state.write_restricted, state.read_only,
      state.authority?.write_restricted, state.authority?.read_only,
    ),
    searchFlow: firstSearchAfterStart ? "fresh" : "stale",
    revalidationProblem: startRevalidationError(state),
  });
  state.report.preview_evidence.push(`Approval route: ${decision.eligible ? "standing_scope" : "per_preview"} — ${decision.reason}`);
  if (decision.eligible && !state.target_mode) {
    // 합성 승인은 건별 승인과 같은 검사(Preview 해시·소비 원장·요청 ID 예약·Metadata 재확인)를 모두 거친다.
    state.report.approval_source = "standing_scope";
    state.report.authority_ref = state.authority.authority_ref;
    return approvePreview(state, { status: "approved", preview_id: state.preview_id, source: "standing_scope", authority_ref: state.authority.authority_ref });
  }
  return { state, report: state.report, required_action: { type: "preview_required", preview_id: state.preview_id, preview: state.preview } };
}

/** Public approval entry. Any approval object that claims standing scope is refused; standing approval is minted only by the Search-stage decision. */
export function applyJiraPreviewApproval(state, approval) {
  if (approval && typeof approval === "object" && (approval.authority !== undefined || approval.source !== undefined || approval.authority_ref !== undefined)) {
    return terminal(state, {
      approval_status: "blocked", verification_status: "not_verifiable",
      allowed_next_step: "승인 객체에 standing_scope 근거를 넣지 않는다. 근거는 start 입력으로만 주고, 판정은 시스템이 한다. 건별 Preview 승인을 받는다",
    });
  }
  return approvePreview(state, approval);
}

/** Approval is valid only for the exact canonical Preview emitted above. */
function approvePreview(state, approval) {
  if (state.target_mode && targetCreateError(state.metadata?.target_create, state.metadata))
    return terminal(state, { approval_status: "blocked", target_create_status: "blocked",
      allowed_next_step: "Revalidate live Target metadata before Preview approval" });
  // §8.3: Create 직전에 실제 Metadata·발효·권한을 다시 확인한다(승인 시점과 Create 사이의 변경 차단).
  if (state.task83_mode) {
    const task83Problem = task83MetadataError(state.metadata);
    if (task83Problem) return terminal(state, { approval_status: "blocked", verification_status: "not_verifiable",
      allowed_next_step: task83Problem + " (Create 직전 재확인 실패)" });
  }
  if ((state.target_mode || state.task83_mode) && state.stage) return terminal(state, {
    approval_status: "blocked", allowed_next_step: "Duplicate Target approval stage; no additional Create allowed",
  });
  const currentSnapshot = state.search ? previewPayload(state, state.search) : null;
  const currentPreviewId = currentSnapshot ? previewId(currentSnapshot) : null;
  // state.preview is untrusted protocol state after it leaves the renderer.
  // It proves that the displayed Preview is still current, but never supplies
  // data for the Jira mutation request.
  const storedPreviewId = state.preview ? previewId(state.preview) : null;
  if (!state.target_mode && state.preview_status === "consumed") return terminal(state, {
    approval_status: "blocked", verification_status: "not_verifiable",
    allowed_next_step: "이미 Create에 사용된 Preview는 재사용하지 않는다. 새 Preview를 만들어 다시 승인",
  });
  if (!state.target_mode && state.preview_status !== "published") return terminal(state, {
    approval_status: "stale_or_missing", verification_status: "not_verifiable",
    allowed_next_step: "발행되지 않은 Preview는 승인할 수 없다. Preview를 먼저 보여준다",
  });
  if (approval?.status === "pending") return terminal(state, {
    approval_status: "pending", allowed_next_step: "Obtain explicit approval for this Create Preview",
  });
  if (approval?.status === "rejected") return terminal(state, {
    approval_status: "rejected", allowed_next_step: "Keep the preview without creating a Jira Issue",
  });
  if (approval?.status !== "approved" || !approval.preview_id || approval.preview_id !== state.preview_id || approval.preview_id !== currentPreviewId || storedPreviewId !== currentPreviewId) {
    return terminal(state, {
      approval_status: "stale_or_missing", verification_status: "not_verifiable", allowed_next_step: "현재 Preview를 다시 승인",
    });
  }
  // RPL-569: Legacy도 승인 시점에 Create Metadata를 다시 확인한다(시간 경과로 증거가 만료되면 Create를 허가하지 않는다).
  // 증거 내용이 바뀐 경우는 위 preview_id 비교에서 이미 걸린다.
  if (!state.target_mode && !state.task83_mode) {
    const legacyProblem = liveCreateMetadataError(state.metadata);
    if (legacyProblem) return terminal(state, { approval_status: "blocked", verification_status: "not_verifiable",
      allowed_next_step: legacyProblem + " (Create 직전 재확인 실패)" });
  }
  // 레거시 경로: 소비 표지는 상태 JSON 안에만 두면 저장본 재적재로 되돌아간다. 소비 기록을 상태 밖 원장에 원자적으로 남긴다.
  if (!state.target_mode) {
    const claim = claimLegacyConsumption(state, state.preview_id);
    if (claim !== "claimed") return terminal(state, {
      approval_status: "blocked", verification_status: "not_verifiable",
      allowed_next_step: claim === "consumed"
        ? "이미 Create 허가에 쓰인 Preview다(소비 원장 기록). 저장본을 다시 불러와 재승인하지 않는다. 새 작업 요청으로 새 Preview를 만든다"
        : "소비 원장을 확인할 수 없어 Create를 허가하지 않는다(fail-closed). 원장 경로와 권한을 확인한다",
    });
  }
  // §8.3: 요청 ID를 Create 전에 예약한다. 중복이면 Create를 허가하지 않는다.
  if (state.task83_mode) {
    const reserved = reserveTask83Request(state.metadata.task_83.request_id);
    if (reserved !== "reserved") return terminal(state, {
      approval_status: "blocked", verification_status: "not_verifiable",
      allowed_next_step: reserved === "duplicate"
        ? "같은 요청 ID가 이미 예약·사용됐다. Create를 다시 호출하지 않는다(중복 차단)"
        : "요청 ID 예약 원장을 쓸 수 없어 Create를 허가하지 않는다(fail-closed)",
    });
  }
  state.report.approval_status = "approved";
  // Snapshot through the JSON protocol boundary before emitting the mutation.
  // The Create request and later result verification share this exact snapshot;
  // neither rereads mutable state.preview, state.contract, or state.metadata.
  state.approved_snapshot = JSON.parse(JSON.stringify(currentSnapshot));
  const unsent = unsentInputFields(state.metadata);
  if (unsent.length) state.report.fields_not_sent = unsent;
  if (state.task83_mode) state.stage = "task83_await_create";
  if (isBug83(state.metadata)) {
    const { start_date: start, assignee_account_id: assignee, reporter_account_id: reporter } = state.approved_snapshot.task_83;
    state.report.bug_fields = {
      start_date: { value: start.value, basis: START_DATE_BASIS_LABELS[start.basis] },
      assignee: { account_id: assignee, basis: "사용자 지정" },
      reporter: { expected_account_id: reporter, note: REPORTER_NOTE },
    };
  }
  if (state.target_mode) {
    state.stage = "await_intent";
    const target = state.approved_snapshot.target_create;
    return { state, report: state.report, required_action: {
      type: "jira.intent_persist_required", preview_id: state.preview_id,
      request: { create_request_id: target.request_id, ledger_ref: target.ledger_ref,
        activation_ref: target.cutover.activation_ref, status: "pending",
        approved_preview_id: state.preview_id, issue_type: state.approved_snapshot.issue_type,
        fields: targetCreateFields(state.approved_snapshot),
        create_request: buildJiraTicketCreateRequest(state.approved_snapshot) },
    } };
  }
  state.preview_status = "consumed";
  return { state, report: state.report, required_action: { type: "jira.create_required", request: buildJiraTicketCreateRequest(state.approved_snapshot), preview_id: state.preview_id } };
}

/** RPL-569: Create 400의 원인을 필드별로 분류한다. 진단용이며 변경 0의 증거로 쓰지 않는다. 응답 원문은 남기지 않는다. */
function classifyCreateFailure(created) {
  if (created?.http_status !== 400 || created.key) return null;
  const errors = created.field_errors && typeof created.field_errors === "object" && !Array.isArray(created.field_errors)
    ? Object.entries(created.field_errors).filter(([id]) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(id)) : [];
  const fields = Object.fromEntries(errors.map(([id, message]) => [id,
    /cannot be set|appropriate screen|설정할 수 없/i.test(message) ? "field_not_on_screen"
      : /required|필수/i.test(message) ? "required_field_missing" : "invalid_field_value"]));
  return { http_status: 400, categories: errors.length ? [...new Set(Object.values(fields))].sort() : ["unclassified"], fields };
}

/** Only an explicit pre-call rejection (no Jira tool invoked) may record zero writes; any other throw stays ambiguous. */
function createCallFailure(error) {
  if (error?.tool_call_count === 0 && error?.mutation_status === "not_started")
    return { kind: "rejected_before_call", tool_call_count: 0, mutation_status: "not_started" };
  if (error?.http_status === 400)
    return { kind: "http_error", http_status: 400, field_errors: error.field_errors, tool_call_count: 1 };
  return { kind: "timeout", tool_call_count: 1 };
}

function hasPriorCreateCallEvidence(report) {
  return (report.create_call_count ?? 0) !== 0 || report.actual_issue_key != null
    || report.write_evidence.some((line) => /^Create tool calls: [1-9]/.test(line));
}

// Zero writes is only claimed when the connector proved "not_started" with
// tool_call_count 0 and no earlier Create call is on record. Anything else is
// treated as a call that may have happened.
function normalizeCreateOutcome(report, created) {
  if (created?.kind !== "rejected_before_call") return created;
  const proven = created.tool_call_count === 0 && created.mutation_status === "not_started"
    && !hasPriorCreateCallEvidence(report);
  return proven ? created : { kind: "timeout", tool_call_count: 1 };
}

/** Validates a runtime-normalized Create result without constructing a Jira URL or Key. */
export function applyJiraCreateResult(state, rawCreated) {
  // An Issue is already on record: a second Create result is a late conflict. It is recorded as
  // evidence and cannot replace the Key/URL. Target mode stops in quarantine rather than continuing.
  if (state.report.actual_issue_key) {
    state.report.write_evidence.push(`Late conflicting Create result recorded (${rawCreated?.kind ?? "unknown"}); recorded Issue kept`);
    if (state.task83_mode) return task83Quarantine(state, "Late Create result after an Issue was recorded");
    if (state.target_mode && state.stage !== "completed") return targetQuarantine(state, "Late Create result after an Issue was recorded");
    return terminal(state, {});
  }
  // Read prior evidence before anything below writes to the report.
  const created = normalizeCreateOutcome(state.report, rawCreated);
  state.report.create_attempted = true;
  const targetExpected = Boolean(state?.approved_snapshot?.target_create || state?.metadata?.target_create || state?.preview?.target_create);
  const task83 = state.task83_mode === true;
  if (created.kind === "rejected_before_call") {
    if (task83 && (state.stage !== "task83_await_create" || task83SnapshotError(state)))
      return task83Quarantine(state, "Rejected §8.3 Create outside the approved Create stage");
    // Only a proven pre-call rejection may end here, and only at the stage where Create was allowed.
    if (targetExpected && state.target_mode !== true)
      return targetQuarantine(state, "Target classification stage flag tampered");
    if (state.target_mode && (state.stage !== "await_create" || approvedTargetSnapshotError(state)))
      return targetQuarantine(state, "Rejected Create outside the approved Create stage");
    state.report.create_call_count = 0;
    state.report.write_evidence.push("Create tool calls: 0 (rejected before the Jira call)");
    return terminal(state, {
      mutation_status: "0", verification_status: "not_verifiable", automatic_retry: false,
      allowed_next_step: "Jira Create was not called; obtain a fresh approved Preview before any retry",
    });
  }
  const failure = classifyCreateFailure(created);
  if (failure) {
    created.tool_call_count ??= 1; // 400은 호출이 있었다는 뜻이므로 0회로 적지 않는다.
    state.report.create_failure = failure;
    state.report.write_evidence.push(`Create rejected by Jira (400): ${failure.categories.join(", ")}`);
  }
  // A Jira Create result may already represent a real mutation. Until both GET
  // and durable Origin registration pass it is never safe to report 0 writes.
  commitReport(state, {
    ...(targetExpected || task83 ? { mutation_status: "possibly_applied" } : {}),
    create_call_count: created?.tool_call_count ?? 0,
    actual_issue_key: created?.key ?? null,
    actual_issue_url: created?.url ?? null,
  });
  state.report.write_evidence.push(`Create tool calls: ${created?.tool_call_count ?? 0}`);
  if (created?.key) state.report.write_evidence.push(`Returned Issue Key: ${created.key}`);
  if (created?.url) state.report.write_evidence.push(`Returned Issue URL: ${created.url}`);
  const keyValid = /^RPL-[1-9][0-9]*$/.test(created?.key ?? "");
  const verified = created?.kind === "created" && created?.tool_call_count === 1 && keyValid
    && created.project === "RPL" && created.summary === state.approved_snapshot?.contract?.Summary
    && issueUrlMatches(created.url, trustedSiteOrigin(targetExpected
      ? state.approved_snapshot?.runtime_evidence
      : state.runtime_evidence), created.key);
  if (targetExpected && state.target_mode !== true)
    return targetQuarantine(state, "Target classification stage flag tampered");
  if (task83) {
    if (state.stage !== "task83_await_create" || task83SnapshotError(state))
      return task83Quarantine(state, "Create result outside the approved §8.3 Create stage");
    if (!verified) return task83Quarantine(state, "§8.3 Create Issue identity not verified");
    state.created_issue = { key: created.key, url: created.url };
    state.stage = "task83_await_read";
    return { state, report: state.report, required_action: {
      type: "jira.read_required", request: { key: created.key, view: "full", fields: ["issuetype", ...Object.values(TASK83_FIELD_IDS), ...task83ExtraReadFields(state.approved_snapshot)] },
    } };
  }
  if (state.target_mode) {
    if (state.stage !== "await_create" || approvedTargetSnapshotError(state))
      return targetQuarantine(state, "Create result outside approved Intent or immutable Preview stage");
    if (!verified) return targetQuarantine(state, "Target Create identity not verified");
    state.created_issue = { key: created.key, url: created.url };
    state.stage = "await_read";
    return { state, report: state.report, required_action: {
      type: "jira.read_required", request: { key: created.key,
        fields: ["issuetype", ...Object.values(TARGET_FIELDS), ...(isEpicIssueType(state.approved_snapshot.issue_type) ? [EPIC_START_DATE] : [])] },
    } };
  }
  if (!verified) return terminal(state, {
    mutation_status: "possibly_applied", verification_status: "not_verifiable",
    allowed_next_step: "Re-search Jira with the same contract evidence; automatic retry is false",
  });
  return terminal(state, {
    mutation_status: "applied", verification_status: "verified", allowed_next_step: "Report the verified Jira Issue and stop",
  });
}


function task83SnapshotError(state) {
  const snapshot = state.approved_snapshot;
  if (!state.task83_mode || !snapshot?.task_83 || !state.preview_id || previewId(snapshot) !== state.preview_id)
    return "승인된 §8.3 Preview 무결성 불일치";
  return null;
}

/** §8.3: 결과가 불명확하면 possibly_applied로 두고 자동 재시도·재생성을 막는다. Legacy로 되돌리지 않는다. */
function task83Quarantine(state, reason) {
  state.stage = "task83_quarantined";
  const mayHaveWritten = state.report.create_attempted === true || (state.report.create_call_count ?? 0) > 0
    || Boolean(state.report.actual_issue_key);
  return terminal(state, {
    mutation_status: mayHaveWritten ? "possibly_applied" : "0", verification_status: "not_verifiable",
    automatic_retry: false, task_83_status: "quarantined",
    allowed_next_step: `${reason}; 자동 재시도·재생성 금지, Owner가 기존 Issue를 확인한다 (Legacy 대체 없음)`,
  });
}

/** 승인된 계정 id와 저장값을 비교할 사용자 필드. */
function task83ExtraReadFields(snapshot) {
  return [
    ...(snapshot.task_83.assignee_account_id !== undefined ? [TASK83_ASSIGNEE_FIELD] : []),
    ...(snapshot.task_83.reporter_account_id !== undefined ? ["reporter"] : []),
    ...(isBug83(snapshot) ? [BUG_START_DATE] : []),
  ];
}

/** §8.3: Create 뒤 반환 키로 재조회해 실제 저장된 Product·Component·Concern 옵션 ID를 확인한다. */
export function applyTask83ReadResult(state, result) {
  if (!state.task83_mode || state.stage !== "task83_await_read" || !state.created_issue?.key || task83SnapshotError(state))
    return task83Quarantine(state, "Unexpected or incomplete §8.3 post-Create read");
  const t = state.approved_snapshot.task_83, s = t.selection, f = result?.fields;
  const expectedConcern = s.concerns.map(v => v.id).sort();
  const concern = f?.[TASK83_FIELD_IDS.concern];
  const concernPresent = Boolean(f) && Object.hasOwn(f, TASK83_FIELD_IDS.concern);
  const concernShape = concern === null || (Array.isArray(concern)
    && concern.every(v => typeof v?.id === "string" && /^\d+$/.test(v.id)));
  const actualConcern = Array.isArray(concern) ? concern.map(v => v.id).sort() : [];
  const extra = task83ExtraReadFields(state.approved_snapshot);
  const savedAssignee = f?.[TASK83_ASSIGNEE_FIELD];
  const assigneeGood = !extra.includes(TASK83_ASSIGNEE_FIELD)
    || (Array.isArray(savedAssignee) && savedAssignee.length === 1 && savedAssignee[0]?.accountId === t.assignee_account_id);
  const reporterGood = !extra.includes("reporter") || f?.reporter?.accountId === t.reporter_account_id;
  const good = result?.tool_call_count === 1 && result?.key === state.created_issue.key
    && assigneeGood && reporterGood
    && (!extra.includes(BUG_START_DATE) || f?.[BUG_START_DATE] === t.start_date.value)
    && result?.issue_type_id === TASK83_TYPE_IDS[state.approved_snapshot.issue_type] && concernPresent && concernShape
    && f?.[TASK83_FIELD_IDS.product]?.id === s.product.id && f?.[TASK83_FIELD_IDS.component]?.id === s.component.id
    && JSON.stringify(expectedConcern) === JSON.stringify(actualConcern);
  if (!good) return task83Quarantine(state, "§8.3 재조회 Issue·옵션 ID·담당자·보고자(버그는 시작일 포함) 불일치 또는 응답 없음");
  state.stage = "task83_completed";
  return terminal(state, {
    mutation_status: "applied", verification_status: "verified", automatic_retry: false,
    task_83_status: "created_and_read_back", task_83_request_id: t.request_id,
    allowed_next_step: "재조회로 확인한 Jira Issue를 보고하고 멈춘다",
  });
}

/** Target mode: a durable, matching pre-Create Intent is mandatory. */
export function applyJiraIntentResult(state, result) {
  if (!state.target_mode || state.stage !== "await_intent" || !state.approved_snapshot?.target_create) return terminal(state, {
    approval_status: "blocked", allowed_next_step: "Unexpected Intent result; Create forbidden",
  });
  const snapshotProblem = approvedTargetSnapshotError(state, true);
  if (snapshotProblem) {
    state.stage = "intent_blocked";
    return terminal(state, { target_create_status: "intent_blocked", allowed_next_step: snapshotProblem });
  }
  const t = state.approved_snapshot.target_create;
  if (result?.status !== "persisted" || result?.durable !== true || result?.tool_call_count !== 1
    || result?.create_request_id !== t.request_id || result?.ledger_ref !== t.ledger_ref
    || result?.approved_preview_id !== state.preview_id
    || result?.activation_ref !== t.cutover.activation_ref
    || result?.created_new !== true || result?.prior_issue_key != null) {
    state.stage = "intent_blocked";
    return terminal(state, { target_create_status: "intent_blocked",
      allowed_next_step: "Durable pre-Create Intent not verified; Create forbidden" });
  }
  state.stage = "await_create";
  return { state, report: state.report, required_action: {
    type: "jira.create_required", preview_id: state.preview_id,
    request: buildJiraTicketCreateRequest(state.approved_snapshot),
  } };
}

/** Compare the actual Jira GET with the exact approved option snapshot. */
export function applyJiraReadResult(state, result) {
  // §8.3 상태는 target_mode가 아니므로 이 분기가 없으면 CLI read_result가 정상 Task를 격리한다.
  // 단일 분기점: runner와 CLI(handleJiraTicketRuntimeInput)가 모두 이 함수를 거친다.
  if (state.task83_mode === true) return applyTask83ReadResult(state, result);
  if (!state.target_mode || state.stage !== "await_read" || !state.created_issue?.key
    || approvedTargetSnapshotError(state))
    return targetQuarantine(state, "Unexpected or incomplete post-Create read or Preview mismatch");
  const t = state.approved_snapshot.target_create;
  const expected = t.selection, f = result?.fields;
  const expectedConcern = expected.concerns.map(v => v.id).sort();
  const concern = f?.[TARGET_FIELDS.concern];
  const concernPresent = f && Object.hasOwn(f, TARGET_FIELDS.concern);
  const concernShape = concern === null || (Array.isArray(concern)
    && concern.every(v => typeof v?.id === "string" && /^\d+$/.test(v.id)));
  const actualConcern = Array.isArray(concern) ? concern.map(v => v?.id).sort() : [];
  const good = result?.tool_call_count === 1 && result?.key === state.created_issue.key
    && concernPresent && concernShape
    && result?.issue_type_id === t.create_metadata.issue_type_id
    && f?.[TARGET_FIELDS.product]?.id === expected.product.id
    && f?.[TARGET_FIELDS.component]?.id === expected.component.id
    && JSON.stringify(expectedConcern) === JSON.stringify(actualConcern)
    // m-01: Epic은 시작일도 실제 저장값과 대조한다. 읽지 않았거나 다르면 격리한다.
    && (!isEpicIssueType(state.approved_snapshot.issue_type) || f?.[EPIC_START_DATE] === t.supplemental_fields?.[EPIC_START_DATE]);
  if (!good) return targetQuarantine(state, "Target Create Jira GET or option mismatch");
  state.stage = "await_origin";
  return { state, report: state.report, required_action: {
    type: "jira.origin_persist_required",
    request: { issue_key: state.created_issue.key, create_request_id: t.request_id,
      ledger_ref: t.ledger_ref, create_activation_ref: t.cutover.activation_ref,
      cutover_approval_ref: t.cutover.approval_ref, origin: "target_create",
      phase: "create_ready", read_authority: "target", write_authority: "target",
      verified_fields: { ...targetCreateFields(state.approved_snapshot, false),
        [TARGET_FIELDS.concern]: expectedConcern.map(id => ({ id })),
        ...(isEpicIssueType(state.approved_snapshot.issue_type) ? { [EPIC_START_DATE]: t.supplemental_fields[EPIC_START_DATE] } : {}) },
      legacy_snapshot_ref: "not_applicable" },
  } };
}

/** Report successful Target Create only after durable per-Issue Origin registration. */
export function applyJiraOriginResult(state, result) {
  if (!state.target_mode || state.stage !== "await_origin" || !state.created_issue?.key
    || approvedTargetSnapshotError(state))
    return targetQuarantine(state, "Unexpected or incomplete Origin confirmation or Preview mismatch");
  const t = state.approved_snapshot.target_create;
  if (result?.tool_call_count !== 1 || result?.status !== "persisted" || result?.durable !== true
    || result?.issue_key !== state.created_issue.key || result?.create_request_id !== t.request_id
    || result?.ledger_ref !== t.ledger_ref || result?.phase !== "create_ready"
    || result?.cutover_approval_ref !== t.cutover.approval_ref
    || result?.create_activation_ref !== t.cutover.activation_ref
    || result?.origin !== "target_create"
    || result?.read_authority !== "target" || result?.write_authority !== "target")
    return targetQuarantine(state, "Durable Target Origin registration failed");
  state.stage = "completed";
  return terminal(state, { mutation_status: "applied", verification_status: "verified",
    target_create_status: "create_ready", origin_status: "target_create",
    read_authority: "target", write_authority: "target",
    allowed_next_step: "Report the verified Target Issue and stop" });
}

/** Fixture convenience only; production uses the three stages through oh-my-ai jira-ticket. */
export async function runJiraTicketCreateWorkflow({ adapter, contract, metadata, approval }) {
  let step = beginJiraTicketCreateWorkflow({ runtime: adapter?.runtime, contract, metadata, capabilities: adapter?.capabilities, runtime_evidence: adapter?.runtime_evidence });
  if (step.required_action?.type !== "jira.search_required") return step.report;
  let search;
  try { search = await adapter.search(step.required_action.request); } catch { search = { status: "failed", tool_call_count: 1 }; }
  step = applyJiraSearchResult(step.state, search);
  if (step.required_action?.type !== "preview_required") return step.report;
  const normalizedApproval = approval?.current === true
    ? { status: "approved", preview_id: step.state.preview_id }
    : approval === "pending" ? { status: "pending" }
      : approval === "rejected" ? { status: "rejected" }
        : approval;
  step = applyJiraPreviewApproval(step.state, normalizedApproval);
  if (step.required_action?.type === "jira.intent_persist_required") {
    let intent;
    try { intent = await adapter.persistIntent(step.required_action.request); } catch { intent = null; }
    step = applyJiraIntentResult(step.state, intent);
  }
  if (step.required_action?.type !== "jira.create_required") return step.report;
  let created;
  try { created = await adapter.create(step.required_action.request); } catch (error) { created = createCallFailure(error); }
  step = applyJiraCreateResult(step.state, created);
  if (step.required_action?.type === "jira.read_required") {
    let read;
    try { read = await adapter.read(step.required_action.request); } catch { read = null; }
    step = applyJiraReadResult(step.state, read);
  }
  if (step.required_action?.type === "jira.origin_persist_required") {
    let origin;
    try { origin = await adapter.persistOrigin(step.required_action.request); } catch { origin = null; }
    step = applyJiraOriginResult(step.state, origin);
  }
  return step.report;
}

export { BLOCKING_SENTINELS, CONTRACT_FIELDS, canonicalLabels, claimLegacyConsumption, createDescription, hasCapability, hasValidContract, isSubIssue, issueUrlMatches, missingCreateMetadata, previewId, previewPayload, searchRequest, unsentInputFields, classifyCreateFailure, validSiteOrigin };
