// RPL-401: 병합 경계 판정 모듈. 검수 영수증(증명) 체계를 걷어낸 뒤 실제로 남는 경계만 둔다.
//
// 남는 경계(모든 판정은 GitHub 사실 또는 신뢰 기준(origin/dev)의 정책에서 읽는다):
//  - 통합 브랜치와 등록된 에픽 브랜치 대상만 병합한다. main·승격 이름은 거부한다(Owner 확인).
//  - 에픽 대상은 검수 모드와 무관하게 같은 HEAD 의 검수 기록과 체크 통과가 필요하다. 에픽 → 통합 브랜치는 전체 변경으로 다시 판정한다(RPL-629).
//  - 통합 브랜치 병합 방식은 rebase 다. 순수 동기화(main → 통합 브랜치)만 merge 를 허용한다.
//  - 병합 요청의 SHA 를 고정하고, 병합 직전 PR 의 HEAD·base 이름·base SHA 가 그 값과 같아야 한다.
//  - 경로 허용 목록(integration_path_guard)이 있는 저장소는 목록 밖 파일이 있으면 거부한다.
//  - Owner 확인 경로(보호 규칙·신뢰 루트·owner_confirm_paths)가 바뀌면 같은 HEAD 의 신뢰 Owner APPROVED 가 필요하다.
//  - 검수 모드(review.mode)가 required 인 저장소는 같은 HEAD 의 AI 독립 검수 기록(PR 코멘트: Review·HEAD·Writer·Reviewer)이 필요하다.
//    이는 하네스 실행 정책 확인일 뿐 위조 방지·서버 강제가 아니다.
//    advisory 는 이 검사를 하지 않는다(검수는 권장).
//
// 증명이 아니다: 검수 영수증·nonce·모델·강도·외부 해시를 읽지 않는다. 코멘트 줄은 누구나 쓸 수 있으므로
// required 의 검수 결과는 "기록이 있는가"만 본다(작성자 신원·독립성은 확인하지 않는다).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// 보호 규칙 파일 목록과 Owner APPROVED 판정은 병합 승인 검사기가 정본이다(이 모듈을 가져와도 부작용은 없다).
import { PROTECTED_PATHS, evaluateApproval } from "../ci/check-rules-snapshot-approval.mjs";
import { EPIC_NAME_RE, EPIC_SYNC_SOURCE, PR_FILES_JQ, applyEpicContent, mainRefEndpoint, parseMainTip } from "./merge-boundary-reads.mjs";
// 우리 소유자 목록은 Jira 가드가 정본이다(목록을 두 곳에 두지 않는다).
import { isRanikunRepoSlug } from "./jira-tracking-guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_POLICY_PATH = path.resolve(HERE, "..", "..", "config", "review-policy.json");
const GIT_TIMEOUT_MS = 5000;
export const HARNESS_REPO = "ranikun-labs/oh-my-ai";
// 신뢰 기준 브랜치: 정책 파일은 이 브랜치의 버전을 기준으로 읽는다(PR head 의 수정본을 쓰지 않는다).
export const BASE_REF = "origin/dev";
// 조회는 완전한 이름으로 한다. 축약 이름은 동명 태그가 있으면 태그가 먼저 잡힌다.
export const BASE_REF_FULL = "refs/remotes/origin/dev";
const SHA_RE = /^[0-9a-f]{40}$/;
const BRANCH_NAME_RE = /^[A-Za-z0-9._\/-]+$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";

// 거부 사유 코드. pr-finish 의 stopped_reason 으로 그대로 쓴다.
export const BOUNDARY_REASON = Object.freeze({ refused: "boundary_refused", policy: "boundary_policy_invalid" });
export class BoundaryError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export const REPO_RE = REPO_NAME_RE;
export const isValidRepo = (repo) => typeof repo === "string" && REPO_NAME_RE.test(repo) && repo.split("/").every((part) => !/^\.+$/.test(part));

// 통합 브랜치 기준 표(코드 고정). 정책 파일 값이 깨지면 이 기준으로 돌아간다. main 은 통합 브랜치가 될 수 없다.
export const FALLBACK_INTEGRATION_BASES = Object.freeze({
  default: Object.freeze(["dev"]),
  repos: Object.freeze({ "ranikun-labs/oh-my-ai": Object.freeze(["master", "dev"]) }),
});
// 신뢰 기준을 읽지 못했을 때의 기준(fail-closed). oh-my-ai 는 통합 브랜치 dev 하나만 연다(RPL-612: 이전 master → dev).
// master 는 더 이상 정상 통합 대상이 아니므로 비상 기준에서도 열지 않는다. 여는 개수는 1개로 같다.
export const FAILSAFE_INTEGRATION_BASES = Object.freeze({
  default: Object.freeze(["dev"]),
  // RPL-629: platform-infra 는 경로 허용 목록 없이 열 수 없으므로 비상 기준에서는 닫는다(빈 목록 = 허용 브랜치 없음).
  repos: Object.freeze({ "ranikun-labs/oh-my-ai": Object.freeze(["dev"]), "ranikun-labs/platform-infra": Object.freeze([]) }),
});
// 경로 허용 목록이 반드시 있어야 하는 저장소(코드 고정). 목록을 읽지 못했으면 default(dev)로도 열지 않는다.
// 이 저장소의 통합 브랜치는 guarded_integration_branches 만 쓰고 integration_branches 의 값은 쓰지 않는다.
// 정책 파일은 갱신 전 설치본도 읽으므로, 소스 병합만으로 그쪽 판정이 바뀌지 않게 값을 나눠 둔다(합치는 시점은 workflow-preset-settings.md).
const PATH_GUARD_REQUIRED_REPOS = Object.freeze(["ranikun-labs/platform-infra"]);
// 에픽 예외가 있는 저장소(코드 고정). 에픽 정책을 읽지 못하면 예외를 알 수 없으므로 통합 브랜치 병합도 닫는다.
const EPIC_POLICY_REQUIRED_REPOS = Object.freeze(["ranikun-labs/platform-services", "ranikun-labs/harness-foundation-docs"]);
// 에픽 정책의 닫힌 상태. 키가 없거나 깨졌거나 비상 기준이면 이 값이다(에픽을 하나도 열지 않는다).
export const CLOSED_EPICS = Object.freeze({ open: false, repos: Object.freeze({}) });
export const EPIC_TO_INTEGRATION = Object.freeze(["owner_confirm"]);
export const FALLBACK_MERGE_METHOD = "rebase";
// 통합 브랜치 병합 방식은 코드 고정 계약이다. rebase 만 허용한다(정책 파일이 다른 값을 주면 rebase 로 둔다).
export const MERGE_METHODS = Object.freeze(["rebase"]);
// 검수 모드. advisory(기본): 검수는 권장이고 병합 가드가 검수 결과를 요구하지 않는다. required: 같은 HEAD 의 검수 결과가 있어야 한다.
export const REVIEW_MODES = Object.freeze(["advisory", "required"]);
export const FALLBACK_REVIEW_MODE = Object.freeze({ default: "advisory", repos: Object.freeze({}) });
// REQUIRED 는 "AI 독립 검수 필수"다(Writer·Reviewer 분리, 같은 HEAD 결과를 PR 에 최소 기록). 다른 사람의 GitHub 승인·App check 는 요구하지 않는다.
export const PROTECTED_REVIEW_MESSAGE = "보호 경로 PR은 저장소의 검수 모드와 무관하게 같은 HEAD 의 AI 독립 검수 기록(Review: MERGE_READY, Writer·Reviewer 분리, 신뢰 작성자)이 있어야 병합합니다";
export const EPIC_REVIEW_MESSAGE = "에픽 브랜치가 대상이거나 출발점인 PR은 저장소의 검수 모드와 무관하게 이 PR 의 같은 HEAD 에 AI 독립 검수 기록(Review: MERGE_READY, Writer·Reviewer 분리, 신뢰 작성자)이 있어야 병합합니다(하위 PR 의 기록은 쓰지 않습니다)";
export const REVIEW_REQUIRED_MESSAGE = "검수 모드 required 저장소는 같은 HEAD 의 AI 독립 검수 기록(Review: MERGE_READY, Writer·Reviewer 분리)이 있어야 병합합니다";

// 승격 대상 이름(main·master·release*·prod*·production*). 정책 파일은 이런 이름을 통합 브랜치로 추가할 수 없다.
// 예외: 기준 표(FALLBACK_INTEGRATION_BASES)에 그 저장소가 이미 들어 있는 이름만 허용한다(oh-my-ai 의 master).
const PROMOTION_NAME_RE = /^(main|master)$|^(release|prod)/i;
export function isPromotionBranchName(name) {
  return typeof name === "string" && PROMOTION_NAME_RE.test(name);
}
function baselineAllows(repo, name) {
  return typeof repo === "string" && Object.hasOwn(FALLBACK_INTEGRATION_BASES.repos, repo) && FALLBACK_INTEGRATION_BASES.repos[repo].includes(name);
}

// 정책 파일 시 GIT 환경: 호출자의 저장소 지정 변수를 빼고 치환 객체를 끈다(신뢰 기준을 실제 내용으로 읽기 위해).
const GIT_ISOLATION_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"];
const GIT_CONFIG_ENV_RE = /^GIT_CONFIG(_COUNT|_KEY_\d+|_VALUE_\d+|_PARAMETERS|_GLOBAL|_SYSTEM|_NOSYSTEM)?$/;
export function isolatedGitEnv(base = process.env) {
  const env = { ...base };
  for (const k of Object.keys(env)) {
    if (GIT_ISOLATION_VARS.includes(k) || GIT_CONFIG_ENV_RE.test(k)) delete env[k];
  }
  env.GIT_NO_REPLACE_OBJECTS = "1";
  return env;
}

// 정확한 ref 의 SHA(없으면 null). show-ref --verify 는 축약·DWIM 해석을 하지 않는다.
export function exactRefSha(cwd, ref) {
  try {
    const sha = execFileSync("git", ["-C", cwd, "show-ref", "--verify", "--hash", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS), env: isolatedGitEnv() }).trim();
    return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

// 하네스 정책의 고정 스냅샷: 신뢰 ref SHA 를 한 번 정하고 그 SHA 에서 정책을 읽는다. 저장소 경로가 예상과 다르면 거부한다.
export function harnessSnapshot(policyPath = DEFAULT_POLICY_PATH) {
  let top;
  let expectedRoot;
  try {
    expectedRoot = fs.realpathSync(path.resolve(path.dirname(policyPath), ".."));
    top = fs.realpathSync(execFileSync("git", ["-C", path.dirname(policyPath), "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS), env: isolatedGitEnv() }).trim());
  } catch {
    throw new BoundaryError(BOUNDARY_REASON.policy, "하네스 저장소를 확인하지 못했습니다(fail-closed)");
  }
  if (top !== expectedRoot) throw new BoundaryError(BOUNDARY_REASON.policy, `하네스 저장소 경로가 예상과 다릅니다(${top} / ${expectedRoot}, fail-closed)`);
  const sha = exactRefSha(top, BASE_REF_FULL);
  if (!sha) throw new BoundaryError(BOUNDARY_REASON.policy, `${BASE_REF} 이 없습니다(fail-closed). 하네스를 업데이트하세요`);
  return { top, rel: path.relative(top, policyPath).split(path.sep).join("/"), sha };
}
// 고정 스냅샷의 파일 내용. 실패는 policy 거부다.
export function readHarnessFileAt(snap) {
  try {
    return execFileSync("git", ["-C", snap.top, "show", `${snap.sha}:${snap.rel}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS), env: isolatedGitEnv() });
  } catch {
    throw new BoundaryError(BOUNDARY_REASON.policy, `신뢰 기준(${BASE_REF})의 파일 ${snap.rel} 을 읽지 못했습니다(fail-closed)`);
  }
}

// glob → 정규식. ** 는 / 를 포함한 모든 문자, * 는 / 를 제외한 문자다.
const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const globToRe = (glob) => new RegExp(`^${glob.split("**").map((part) => part.split("*").map(escapeRe).join("[^/]*")).join(".*")}$`);

// integration_branches 형식: { "default": ["dev"], "repos": { "owner/repo": ["master"] } }. 실패하면 { error }.
function parseIntegrationBranches(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "객체여야 합니다" };
  const names = (list, where, repo) => {
    if (!Array.isArray(list) || list.length === 0) return `${where}은 비어 있지 않은 배열이어야 합니다`;
    for (const b of list) {
      if (typeof b !== "string" || !BRANCH_NAME_RE.test(b)) return `${where}에 올바르지 않은 브랜치 이름이 있습니다`;
      if (isPromotionBranchName(b) && !baselineAllows(repo, b)) return `${where}에 승격 대상 이름 ${b}는 통합 브랜치로 지정할 수 없습니다(Owner 확인 대상)`;
    }
    return null;
  };
  const d = names(value.default, "default", null);
  if (d) return { error: d };
  const repos = {};
  if (value.repos !== undefined) {
    if (!value.repos || typeof value.repos !== "object" || Array.isArray(value.repos)) return { error: "repos 는 객체여야 합니다" };
    for (const [repo, list] of Object.entries(value.repos)) {
      if (!REPO_NAME_RE.test(repo)) return { error: `repos 의 저장소 이름이 올바르지 않습니다: ${repo}` };
      const e = names(list, `repos.${repo}`, repo);
      if (e) return { error: e };
      repos[repo] = Object.freeze([...list]);
    }
  }
  return { value: Object.freeze({ default: Object.freeze([...value.default]), repos: Object.freeze(repos) }) };
}

// epic_branches.repos.<저장소>.overrides.<에픽 이름>: { to_integration: "owner_confirm", basis }. 등록한 저장소만 에픽을 연다.
// 이름 형식(EPIC_NAME_RE)은 코드 고정이다. 모르는 키·값이 하나라도 있으면 전체를 깨진 것으로 본다(예외가 조용히 빠지지 않게).
function parseEpicBranches(value) {
  const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  const onlyKeys = (v, keys) => Object.keys(v).every((k) => keys.includes(k));
  if (!isObj(value) || !isObj(value.repos) || !onlyKeys(value, ["repos"])) return { error: "repos 객체 하나만 있어야 합니다" };
  const repos = {};
  for (const [repo, spec] of Object.entries(value.repos)) {
    if (!REPO_NAME_RE.test(repo)) return { error: `repos 의 저장소 이름이 올바르지 않습니다: ${repo}` };
    if (!isObj(spec) || !onlyKeys(spec, ["overrides"])) return { error: `repos.${repo} 형식이 맞지 않습니다` };
    const overrides = {};
    if (spec.overrides !== undefined && !isObj(spec.overrides)) return { error: `repos.${repo}.overrides 는 객체여야 합니다` };
    for (const [name, o] of Object.entries(spec.overrides ?? {})) {
      if (!EPIC_NAME_RE.test(name)) return { error: `repos.${repo}.overrides 의 에픽 이름 형식이 맞지 않습니다: ${name}` };
      if (!isObj(o) || !onlyKeys(o, ["to_integration", "basis"]) || !EPIC_TO_INTEGRATION.includes(o.to_integration) || !isNonEmptyString(o.basis)) {
        return { error: `repos.${repo}.overrides.${name} 는 to_integration(${EPIC_TO_INTEGRATION.join("|")})과 basis 가 필요합니다` };
      }
      overrides[name] = Object.freeze({ toIntegration: o.to_integration, basis: o.basis });
    }
    repos[repo] = Object.freeze({ overrides: Object.freeze(overrides) });
  }
  return { value: Object.freeze({ open: true, repos: Object.freeze(repos) }) };
}

// guarded_integration_branches: { "repos": { "<경로 허용 목록 필수 저장소>": ["dev"] } }. 그 밖의 키·저장소가 있으면 깨진 것으로 본다.
function parseGuardedIntegration(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((k) => k !== "repos") || !value.repos) return { error: "repos 객체 하나만 있어야 합니다" };
  const parsed = parseIntegrationBranches({ default: FALLBACK_INTEGRATION_BASES.default, repos: value.repos });
  if (parsed.error) return parsed;
  const other = Object.keys(parsed.value.repos).filter((r) => !PATH_GUARD_REQUIRED_REPOS.includes(r));
  return other.length > 0 ? { error: `경로 허용 목록 필수 저장소만 둘 수 있습니다: ${other.join(", ")}` } : { value: parsed.value.repos };
}

// owner_approval.repos.<저장소>.logins: Owner GitHub 로그인 배열. 빈 배열이면 그 저장소의 Owner 승인 병합은 꺼져 있다(fail-closed).
function parseOwnerApproval(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "객체여야 합니다" };
  if (!value.repos || typeof value.repos !== "object" || Array.isArray(value.repos)) return { error: "repos 는 객체여야 합니다" };
  const repos = {};
  for (const [repo, spec] of Object.entries(value.repos)) {
    if (!REPO_NAME_RE.test(repo)) return { error: `repos 의 저장소 이름이 올바르지 않습니다: ${repo}` };
    const logins = spec?.logins;
    if (!Array.isArray(logins) || logins.some((l) => typeof l !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(l))) {
      return { error: `repos.${repo}.logins 는 GitHub 로그인 문자열 배열이어야 합니다` };
    }
    repos[repo] = Object.freeze({ logins: Object.freeze(logins.map((l) => l.toLowerCase())) });
  }
  return { value: Object.freeze({ repos: Object.freeze(repos) }) };
}

// RPL-401: 확인 창에서만 쓰는 선택 검사 목록. 정확한 이름·근거·적용 시작 시각(UTC)이 모두 있어야 한다. 하나라도 틀리면 전체를 버린다.
// 안전·승인·규칙·보안·권한·비밀값·마이그레이션 검사와 알려진 필수 체크는 정책으로 등록할 수 없다(코드 고정).
const OPTIONAL_CHECK_FORBIDDEN_NAMES = Object.freeze(["rules-snapshot-owner-approval", "rules-snapshot-owner-approval-pr", "validate-source"]);
const OPTIONAL_CHECK_FORBIDDEN_RE = /approval|rules|snapshot|secur|codeql|auth|permission|secret|migration|guard|gate/i;
const UTC_SECONDS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// UTC 초 단위 시각을 ms 로. 형식이 다르거나 없는 날짜면 null.
export function utcMs(value) {
  if (typeof value !== "string" || !UTC_SECONDS_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace("Z", ".000Z") ? ms : null;
}
function parseOptionalChecks(value) {
  const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  const onlyKeys = (v, keys) => Object.keys(v).every((k) => keys.includes(k));
  if (!isObj(value) || !isObj(value.repos) || !onlyKeys(value, ["repos"])) return { error: "repos 객체 하나만 있어야 합니다" };
  const repos = {};
  for (const [repo, list] of Object.entries(value.repos)) {
    if (!isValidRepo(repo) || !Array.isArray(list)) return { error: `repos.${repo} 는 올바른 저장소 이름의 배열이어야 합니다` };
    const seen = new Set();
    for (const e of list) {
      if (!isObj(e) || !onlyKeys(e, ["name", "basis", "applies_from"]) || !isNonEmptyString(e.name) || !isNonEmptyString(e.basis) || utcMs(e.applies_from) === null) {
        return { error: `repos.${repo} 항목에는 name, basis, applies_from(YYYY-MM-DDTHH:MM:SSZ)만 모두 있어야 합니다` };
      }
      if (e.name !== e.name.trim() || e.name.length > 100 || /[*?\p{Cc}\p{Cf}]/u.test(e.name)) return { error: `repos.${repo} 의 검사 이름은 100자 이하의 정확한 이름이어야 합니다(와일드카드 불가)` };
      if (OPTIONAL_CHECK_FORBIDDEN_NAMES.includes(e.name.toLowerCase()) || OPTIONAL_CHECK_FORBIDDEN_RE.test(e.name)) return { error: `repos.${repo} 에 선택 검사로 등록할 수 없는 이름이 있습니다: ${e.name}` };
      if (seen.has(e.name)) return { error: `repos.${repo} 에 같은 이름이 두 번 있습니다: ${e.name}` };
      seen.add(e.name);
    }
    repos[repo] = Object.freeze(list.map((e) => Object.freeze({ name: e.name, basis: e.basis, appliesFrom: e.applies_from })));
  }
  return { value: Object.freeze({ repos: Object.freeze(repos) }) };
}
const NO_OPTIONAL_CHECKS = Object.freeze({ repos: Object.freeze({}) });
export function optionalCheckEntries(branchPolicy, repo) {
  const repos = branchPolicy?.optionalChecks?.repos;
  return repos && Object.hasOwn(repos, repo) ? repos[repo] : [];
}

// integration_path_guard: 저장소별 통합 브랜치 병합의 변경 파일이 모두 allow_globs 안에 있어야 한다.
function parseIntegrationPathGuard(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "객체여야 합니다" };
  if (!value.repos || typeof value.repos !== "object" || Array.isArray(value.repos)) return { error: "repos 는 객체여야 합니다" };
  const repos = {};
  for (const [repo, spec] of Object.entries(value.repos)) {
    if (!REPO_NAME_RE.test(repo)) return { error: `repos 의 저장소 이름이 올바르지 않습니다: ${repo}` };
    if (!spec || typeof spec !== "object" || !Array.isArray(spec.allow_globs) || spec.allow_globs.length === 0 || spec.allow_globs.some((g) => typeof g !== "string" || g === "")) {
      return { error: `repos.${repo}.allow_globs 는 비어 있지 않은 문자열 배열이어야 합니다` };
    }
    repos[repo] = Object.freeze({ allowGlobs: Object.freeze([...spec.allow_globs]) });
  }
  return { value: Object.freeze({ repos: Object.freeze(repos) }) };
}

// review: { mode: "advisory"|"required", repos: { "owner/repo": "advisory"|"required" } }. 형식이 깨지면 호출자가 required 로 올린다(fail-closed).
function parseReviewMode(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "객체여야 합니다" };
  if (!REVIEW_MODES.includes(value.mode)) return { error: `mode 는 ${REVIEW_MODES.join("|")} 중 하나여야 합니다` };
  const repos = {};
  if (value.repos !== undefined) {
    if (!value.repos || typeof value.repos !== "object" || Array.isArray(value.repos)) return { error: "repos 는 객체여야 합니다" };
    for (const [repo, m] of Object.entries(value.repos)) {
      if (!REPO_NAME_RE.test(repo)) return { error: `repos 의 저장소 이름이 올바르지 않습니다: ${repo}` };
      if (!REVIEW_MODES.includes(m)) return { error: `repos.${repo} 는 ${REVIEW_MODES.join("|")} 중 하나여야 합니다` };
      repos[repo] = m;
    }
  }
  return { value: Object.freeze({ default: value.mode, repos: Object.freeze(repos) }) };
}

// 정책 파일에서 통합 브랜치·병합 방식·경로 허용 목록·Owner 승인·검수 모드를 읽는다.
// trust: "base-ref" 는 origin/dev 의 버전(병합 판정용 신뢰 출처), "file" 은 작업 트리 파일(테스트·진단용).
export function loadBranchPolicy(policyPath = DEFAULT_POLICY_PATH, { trust = "file", snapshot } = {}) {
  const out = {
    integration: FALLBACK_INTEGRATION_BASES,
    mergeMethod: FALLBACK_MERGE_METHOD,
    pathGuard: Object.freeze({ repos: Object.freeze({}) }),
    epics: CLOSED_EPICS,
    ownerApproval: Object.freeze({ repos: Object.freeze({}) }),
    reviewMode: FALLBACK_REVIEW_MODE,
    optionalChecks: NO_OPTIONAL_CHECKS,
    sources: { integration: "default", mergeMethod: "default", reviewMode: "default" },
    path: policyPath,
    trust: trust === "base-ref" ? BASE_REF : "file",
    warnings: [],
  };
  // 신뢰 기준을 못 읽으면 통합 브랜치는 fail-safe 기준으로, 검수 모드는 required 로 올린다(fail-closed).
  const failSafe = () => {
    if (trust === "base-ref") {
      out.integration = FAILSAFE_INTEGRATION_BASES;
      out.sources.integration = "failsafe";
      out.reviewMode = Object.freeze({ default: "required", repos: Object.freeze({}) });
      out.sources.reviewMode = "failsafe";
    }
  };
  let text;
  try {
    if (trust === "base-ref") {
      text = readHarnessFileAt(snapshot ?? harnessSnapshot(policyPath));
    } else {
      text = fs.readFileSync(policyPath, "utf8");
    }
  } catch (e) {
    if (trust !== "base-ref" && e.code === "ENOENT") return out;
    failSafe();
    out.warnings.push(trust === "base-ref" ? `${BASE_REF}의 정책 파일을 읽지 못해 기본값을 씁니다(신뢰 기준)` : `정책 파일을 읽지 못해 기본값을 씁니다: ${e.code ?? e.message}`);
    return out;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    failSafe();
    out.warnings.push("정책 파일 JSON 형식이 깨져 기본값을 씁니다");
    return out;
  }
  if (raw?.integration_branches !== undefined) {
    const parsed = parseIntegrationBranches(raw.integration_branches);
    if (parsed.error) {
      failSafe();
      out.warnings.push(`integration_branches: ${parsed.error} → 기본값 사용`);
    } else {
      out.integration = parsed.value;
      out.sources.integration = "policy-file";
    }
  }
  if (raw?.integration_path_guard !== undefined) {
    const pg = parseIntegrationPathGuard(raw.integration_path_guard);
    if (pg.error) {
      out.integration = FAILSAFE_INTEGRATION_BASES;
      out.sources.integration = "failsafe";
      out.warnings.push(`integration_path_guard: ${pg.error} → 통합 브랜치를 fail-safe 기준으로 줄입니다`);
    } else {
      out.pathGuard = pg.value;
    }
  }
  if (raw?.owner_approval !== undefined) {
    const oa = parseOwnerApproval(raw.owner_approval);
    if (oa.error) out.warnings.push(`owner_approval: ${oa.error} → Owner 승인 병합을 끕니다(fail-closed)`);
    else out.ownerApproval = oa.value;
  }
  if (raw?.owner_ask_optional_checks !== undefined) {
    const oc = parseOptionalChecks(raw.owner_ask_optional_checks);
    if (oc.error) out.warnings.push(`owner_ask_optional_checks: ${oc.error} → 선택 검사 예외를 모두 끕니다(fail-closed)`);
    else out.optionalChecks = oc.value;
  }
  // 정책에 명시한 저장소의 통합 브랜치는 경로 허용 목록이 반드시 있어야 한다(하네스 저장소는 기존 계약을 따른다).
  if (out.sources.integration === "policy-file") {
    const unguarded = Object.keys(out.integration.repos).filter((r) => r !== HARNESS_REPO && !out.pathGuard.repos[r]);
    if (unguarded.length > 0) {
      out.integration = FAILSAFE_INTEGRATION_BASES;
      out.sources.integration = "failsafe";
      out.warnings.push(`integration_path_guard: ${unguarded.join(", ")} 의 경로 허용 목록이 없어 통합 브랜치를 fail-safe 기준으로 줄입니다`);
    }
  }
  // RPL-629: 경로 허용 목록 필수 저장소의 통합 브랜치를 전용 키 값으로 바꾼다. 키가 없거나 깨졌거나 비상 기준이면 닫는다(빈 목록).
  const guarded = raw?.guarded_integration_branches === undefined ? { value: {} } : parseGuardedIntegration(raw.guarded_integration_branches);
  if (guarded.error) out.warnings.push(`guarded_integration_branches: ${guarded.error} → ${PATH_GUARD_REQUIRED_REPOS.join(", ")} 의 통합 브랜치를 닫습니다(fail-closed)`);
  const guardedRepos = out.sources.integration === "policy-file" ? guarded.value ?? {} : {};
  out.integration = Object.freeze({
    default: out.integration.default,
    repos: Object.freeze({ ...out.integration.repos, ...Object.fromEntries(PATH_GUARD_REQUIRED_REPOS.map((r) => [r, guardedRepos[r] ?? Object.freeze([])])) }),
  });
  // RPL-629: 에픽은 정책을 온전히 읽었을 때만 연다. 통합 브랜치 표가 정책 파일 값이 아니면(비상 기준·기본값) 닫힌 채로 둔다.
  if (raw?.epic_branches !== undefined) {
    const ep = parseEpicBranches(raw.epic_branches);
    if (ep.error) out.warnings.push(`epic_branches: ${ep.error} → 에픽 브랜치 병합을 모두 닫습니다(fail-closed)`);
    else if (out.sources.integration === "policy-file") out.epics = ep.value;
  }
  // 키가 없으면 기본값(경고 없음). 값이 있는데 rebase 가 아니면 경고하고 rebase 로 둔다(더 넓은 방식으로 넓히지 않는다).
  const declared = raw?.merge_methods;
  const v = declared && typeof declared === "object" && !Array.isArray(declared) ? declared.integration : (declared === undefined ? undefined : null);
  if (v !== undefined) {
    if (MERGE_METHODS.includes(v)) {
      out.mergeMethod = v;
      out.sources.mergeMethod = "policy-file";
    } else {
      out.warnings.push(`merge_methods.integration: ${JSON.stringify(v)}은(는) 허용되지 않습니다(허용: ${MERGE_METHODS.join("|")}) → ${FALLBACK_MERGE_METHOD} 사용`);
    }
  }
  // review: 키가 없으면 advisory(기본). 키가 있는데 깨졌으면 required 로 올린다(fail-closed).
  if (raw?.review !== undefined) {
    const rm = parseReviewMode(raw.review);
    if (rm.error) {
      out.reviewMode = Object.freeze({ default: "required", repos: Object.freeze({}) });
      out.sources.reviewMode = "failsafe";
      out.warnings.push(`review: ${rm.error} → 검수 모드 required 로 올립니다(fail-closed)`);
    } else {
      out.reviewMode = rm.value;
      out.sources.reviewMode = "policy-file";
    }
  }
  return out;
}

// 신뢰 기준(또는 작업 트리)에서 경계 판정에 쓰는 delta 키만 읽는다. 형식이 깨지면 throw 한다(fail-closed).
export function loadDeltaPolicy(policyPath = DEFAULT_POLICY_PATH, { trust = "base-ref", snapshot } = {}) {
  let text;
  if (trust === "file") {
    try {
      text = fs.readFileSync(policyPath, "utf8");
    } catch (e) {
      throw new BoundaryError(BOUNDARY_REASON.policy, `정책 파일을 읽지 못했습니다: ${e.message}`);
    }
  } else {
    text = readHarnessFileAt(snapshot ?? harnessSnapshot(policyPath));
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new BoundaryError(BOUNDARY_REASON.policy, `정책 파일을 읽지 못했습니다: ${e.message}`);
  }
  const delta = raw?.delta;
  if (!delta || typeof delta !== "object" || !Array.isArray(delta.boundary_paths) || !Array.isArray(delta.boundary_path_keywords)) {
    throw new BoundaryError(BOUNDARY_REASON.policy, "정책 파일의 delta 경계 키 형식이 맞지 않습니다");
  }
  return { delta };
}

// 통합 브랜치(저장소별 목록)인지. base 를 모르면 false, main 은 정책 값과 무관하게 false(기준 표에 없으면).
export function loadActiveBranchPolicy(policyPath = DEFAULT_POLICY_PATH) {
  return loadBranchPolicy(policyPath, { trust: policyPath === DEFAULT_POLICY_PATH ? "base-ref" : "file" });
}
// 통합 브랜치 기본값(default)은 우리 소유 저장소에만 쓴다. 상시 병합 승인은 우리 저장소에 대한 것이라 다른 소유자에게 적용하지 않는다(RPL-629).
const usesDefaultBases = (repo) => isValidRepo(repo) && isRanikunRepoSlug(repo);
export function isIntegrationBase(repo, base, branchPolicy = null) {
  if (typeof repo !== "string" || typeof base !== "string") return false;
  if (isPromotionBranchName(base) && !baselineAllows(repo, base)) return false;
  const bp = branchPolicy ?? loadActiveBranchPolicy();
  if (PATH_GUARD_REQUIRED_REPOS.includes(repo) && !bp.pathGuard?.repos?.[repo]) return false;
  const allowed = Object.hasOwn(bp.integration.repos, repo) ? bp.integration.repos[repo] : (usesDefaultBases(repo) ? bp.integration.default : []);
  return allowed.includes(base);
}

const epicRepoSpec = (repo, bp) => (bp?.epics?.open === true && Object.hasOwn(bp.epics.repos, repo) ? bp.epics.repos[repo] : null);
// 병합 대상 분류(RPL-629). kind: "integration" | "epic" | null. null 이면 message 에 거부 사유와 할 일을 담는다.
// 훅·pr-finish 가 모두 이 함수로 대상을 정한다.
export function classifyMergeBase(repo, base, branchPolicy = null) {
  const bp = branchPolicy ?? loadActiveBranchPolicy();
  if (isIntegrationBase(repo, base, bp)) return { kind: "integration", message: null };
  const refuse = (why) => ({ kind: null, message: `${OWNER_CONFIRM_BASE_MESSAGE}(base: ${base ?? "알 수 없음"}) — ${why}` });
  if (typeof repo !== "string" || typeof base !== "string") return refuse("대상 브랜치를 확인하지 못했습니다. PR 상태를 확인한 뒤 다시 실행하세요");
  if (!isValidRepo(repo)) return refuse("저장소 이름이 owner/repo 형식이 아닙니다");
  if (!usesDefaultBases(repo) && !Object.hasOwn(bp.integration.repos, repo) && !epicRepoSpec(repo, bp)) {
    return { kind: null, message: `등록되지 않은 외부 저장소라 AI가 병합하지 않습니다(base: ${base}). 그 저장소의 담당자가 병합 방식을 정합니다. PR 링크를 담당자에게 전달하세요` };
  }
  if (isPromotionBranchName(base)) return refuse("main 승격입니다. Owner 승인을 받은 승격 PR 로 Owner 가 처리합니다");
  if (/^epic\//i.test(base)) {
    if (bp?.epics?.open !== true) return refuse("에픽 정책을 읽지 못했거나 비상 기준이라 에픽을 닫았습니다. config/review-policy.json 의 epic_branches 와 정책 경고를 확인하세요");
    if (!epicRepoSpec(repo, bp)) return refuse("에픽을 쓰도록 등록되지 않은 저장소입니다. epic_branches 등록은 Owner 확인을 거친 정책 PR 로 합니다");
    if (!EPIC_NAME_RE.test(base)) return refuse("에픽 형식이 다릅니다. 이름은 epic/RPL-<번호>-<소문자 slug> 여야 합니다");
    return { kind: "epic", message: null };
  }
  return refuse("등록되지 않은 브랜치입니다. PR 대상을 통합 브랜치나 등록된 에픽으로 바꾸거나, integration_branches 등록을 Owner 확인을 거친 정책 PR 로 요청하세요");
}

// 에픽에서 나온 PR(epic → 통합 브랜치)의 판정 조건. 에픽이 아니면 null, 막아야 하면 { problem }.
function epicHeadRule(repo, headRef, bp) {
  if (typeof headRef !== "string" || !/^epic\//i.test(headRef)) return null;
  if (bp?.epics?.open !== true) return { problem: "에픽 정책을 읽지 못해 에픽 → 통합 브랜치 병합을 판정할 수 없습니다(fail-closed)" };
  const spec = epicRepoSpec(repo, bp);
  if (!spec) return { override: null };
  if (!EPIC_NAME_RE.test(headRef)) return { problem: `에픽 형식이 다릅니다(head: ${headRef}). 이름은 epic/RPL-<번호>-<소문자 slug> 여야 합니다` };
  return { override: Object.hasOwn(spec.overrides, headRef) ? spec.overrides[headRef] : null };
}

// 통합 브랜치 병합에 Owner 확인이 필요한 에픽 이름들. 훅과 pr-finish 는 이 목록으로 커밋 이력을 읽는다.
export function ownerConfirmEpics(repo, bp) {
  return Object.entries(epicRepoSpec(repo, bp)?.overrides ?? {}).filter(([, o]) => o.toIntegration === "owner_confirm").map(([name]) => name);
}

// 브랜치 이름뿐 아니라 커밋 이력과 변경 내용으로도 에픽 예외를 판정한다. 대상 에픽 자신과 이름으로 이미 잡힌 에픽은 뺀다.
// 파일 목록이 잘려 내용을 끝까지 확인하지 못했으면 들어 있는 것과 같게 다룬다(정상 PR 도 확인 창으로는 진행할 수 있다).
// 반환: { problem } | { held: 에픽 이름 | null, why }.
function epicHistoryRule(repo, base, headRef, facts, bp) {
  if (bp?.epics?.open !== true) {
    return EPIC_POLICY_REQUIRED_REPOS.includes(repo) ? { problem: "에픽 정책을 읽지 못해 Owner 확인이 필요한 에픽의 커밋인지 판정할 수 없습니다(fail-closed). config/review-policy.json 의 epic_branches 를 확인하세요" } : { held: null };
  }
  let held = null;
  let why = null;
  for (const epic of ownerConfirmEpics(repo, bp)) {
    if (epic === base || epic === headRef) continue;
    const h = facts.epicHistory?.[epic];
    if (h?.state === "missing") return { problem: `등록된 에픽 ${epic} 브랜치가 원격에 없어 그 커밋이 들어 있는지 판정할 수 없습니다. 에픽이 끝났으면 config/review-policy.json 의 epic_branches overrides 에서 이 항목을 정리하세요(Owner 확인을 거친 정책 PR). 실수로 지웠으면 브랜치를 복구하세요` };
    if (h?.state !== "read" || typeof h.contains !== "boolean" || typeof h.complete !== "boolean") return { problem: `에픽 ${epic} 의 커밋 이력을 GitHub 에서 읽지 못했습니다. 정책 거부가 아니므로 다시 실행하세요(fail-closed)` };
    if (held === null && (h.contains || !h.complete)) {
      held = epic;
      why = h.contains ? "의 작업이 들어 있습니다" : "의 작업이 들어 있는지 파일 목록이 잘려 끝까지 확인하지 못했습니다";
    }
  }
  return { held, why };
}

// 에픽 대상 merge commit 허용 조건: 통합 브랜치(dev)를 에픽으로 가져오는 동기화 PR 일 때만. 입력은 GitHub 읽기 사실이다.
//  (가) head 자체가 dev 이력 안에 있다(dev → epic PR), 또는
//  (나) head 가 병합 커밋이고 첫 부모는 에픽 이력, 둘째 부모는 dev 이력 안에 있다(충돌을 풀어 올린 동기화 PR).
export function epicSyncProblem(facts) {
  const s = facts?.epicSync;
  if (!s || typeof s !== "object") return "동기화 사실을 GitHub 에서 읽지 못함";
  const within = (v) => v === "behind" || v === "identical";
  if (within(s.headInSource)) return null;
  if (s.parentCount !== 2) return `head 의 마지막 커밋이 ${EPIC_SYNC_SOURCE} 를 병합한 커밋이 아님`;
  if (!within(s.firstInEpic)) return "병합 커밋의 첫 부모가 에픽 이력에 없음";
  if (!within(s.secondInSource)) return `병합 커밋의 둘째 부모가 ${EPIC_SYNC_SOURCE} 이력에 없음`;
  return null;
}

// 검수 모드(저장소별, 없으면 기본값).
export function reviewModeFor(branchPolicy, repo) {
  const rm = branchPolicy?.reviewMode ?? FALLBACK_REVIEW_MODE;
  return typeof repo === "string" && Object.hasOwn(rm.repos ?? {}, repo) ? rm.repos[repo] : (rm.default ?? "required");
}

// 경계 경로 판정. 보안·권한·DB·병합 가드·Owner 확인 경로면 true. 판정이 불확실하면 경계로 본다(fail-closed).
export function isBoundaryPath(file, delta) {
  const lower = file.toLowerCase();
  if (delta.boundary_path_keywords.some((k) => lower.includes(k))) return true;
  return delta.boundary_paths.some((glob) => globToRe(glob).test(file));
}

// RPL-526: 순수 동기화 PR 판정(main → 통합 브랜치, merge commit 허용 조건). 입력은 GitHub 읽기 API 사실뿐이다.
export const SYNC_HEAD_BRANCH = "main";
export const SYNC_MERGE_METHOD = "merge";
const SYNC_FILES_LIMIT = 3000; // GitHub pulls/files 상한. 이 이상이면 목록이 잘렸을 수 있어 확인 불가로 본다.
export function pureSyncVerdict({ repo, sha, base, facts, delta }) {
  const fail = (reason) => ({ ok: false, reason });
  if (!facts || typeof facts !== "object") return fail("PR 사실을 읽지 못함");
  if (!SHA_RE.test(sha ?? "")) return fail("요청 SHA 형식 오류");
  if (facts.state !== "open") return fail("PR이 열려 있지 않음");
  if (facts.baseRepo !== repo || facts.headRepo !== repo) return fail("같은 저장소 PR이 아님(포크 기원)");
  if (facts.headRef !== SYNC_HEAD_BRANCH) return fail(`head 브랜치가 ${SYNC_HEAD_BRANCH}가 아님`);
  if (facts.baseRef !== base || isPromotionBranchName(base)) return fail("base 가 확인된 통합 브랜치가 아님");
  if (facts.headSha !== sha) return fail("요청 SHA가 PR head와 다름");
  // PR 의 head 가 main 의 현재 끝이어야 한다. 그러면 PR 이 새로 만든 커밋이 없고, 가져오는 내용은 이미 main 에 들어간 것이다.
  // RPL-612: main 이 없는 저장소(null)에는 순수 동기화가 성립하지 않는다.
  if (!SHA_RE.test(facts.mainTipSha ?? "")) return fail("main 의 현재 끝을 확인하지 못함(main 브랜치 없음 포함)");
  if (facts.mainTipSha !== sha) return fail("PR head가 main의 현재 끝이 아님(main 이 바뀌었거나 다른 커밋)");
  if (facts.mergeable !== true || facts.mergeableState === "dirty") return fail("충돌 없음을 확인하지 못함");
  if (facts.compareStatus !== "ahead" && facts.compareStatus !== "diverged") return fail("가져올 main 커밋이 없거나 base 가 main 보다 앞섬");
  if (!Array.isArray(facts.files) || facts.files.length === 0 || facts.files.length >= SYNC_FILES_LIMIT) return fail("변경 파일 목록을 확인하지 못함(빈 목록 포함)");
  if (!delta || !Array.isArray(delta.boundary_paths)) return fail("경계 정책을 읽지 못함");
  // 순수 동기화도 Owner 확인 경로(보호 규칙·경계·신뢰 루트)가 없어야 한다(보수적으로 경계 파일도 막는다).
  const owner = facts.files.filter((f) => isOwnerConfirmPath(f, { delta }) || isBoundaryPath(f, delta));
  if (owner.length > 0) return fail(`Owner 확인 경로 포함(보호 규칙·경계·신뢰 루트): ${owner.slice(0, 3).join(", ")}`);
  return { ok: true, reason: "순수 동기화(main 현재 끝, 충돌 없음, Owner 확인 경로 없음)" };
}

// 파일 목록 텍스트("이름\t이전이름" 줄, 뒤에 다른 열이 더 있어도 된다)를 PR 의 changed_files 개수와 대조한다. 이전 경로(rename)도 검사 목록에 넣는다.
export function parsePrFileRecords(text, changedFilesCount) {
  if (typeof text !== "string" || !Number.isInteger(changedFilesCount) || changedFilesCount <= 0) return null;
  const lines = text.split("\n").filter((l) => l !== "");
  if (lines.length !== changedFilesCount) return null;
  const names = [];
  for (const line of lines) {
    const [file, prev = ""] = line.split("\t");
    if (!file) return null;
    names.push(file);
    if (prev) names.push(prev);
  }
  return names;
}

// 같은 PR 상세 응답 두 번(파일 목록 조회 전후)으로 Base 이름·Base SHA·HEAD 를 고정한다. 바뀌었으면 null(경쟁으로 본다).
export function buildPrMergeFacts({ detailBefore, detailAfter, mainTipSha, compareStatus, filesText, epicSync, epicHistory }) {
  const a = detailBefore;
  const b = detailAfter;
  if (!a || !b) return null;
  const same = a.state === b.state
    && a.base?.ref === b.base?.ref && a.base?.sha === b.base?.sha
    && a.head?.ref === b.head?.ref && a.head?.sha === b.head?.sha
    && a.mergeable === b.mergeable && a.mergeable_state === b.mergeable_state
    && a.changed_files === b.changed_files;
  if (!same) return null;
  const files = parsePrFileRecords(filesText, a.changed_files);
  if (!files) return null;
  return {
    state: a.state ?? null,
    baseRepo: a.base?.repo?.full_name ?? null,
    headRepo: a.head?.repo?.full_name ?? null,
    baseRef: a.base?.ref ?? null,
    baseSha: a.base?.sha ?? null,
    headRef: a.head?.ref ?? null,
    headSha: a.head?.sha ?? null,
    mergeable: a.mergeable ?? null,
    mergeableState: a.mergeable_state ?? null,
    mainTipSha: mainTipSha || null,
    compareStatus: compareStatus || null,
    prAuthor: a.user?.login ?? null,
    title: a.title ?? null,
    createdAt: a.created_at ?? null,
    files,
    epicSync: epicSync ?? null,
    epicHistory: applyEpicContent(epicHistory, filesText),
  };
}

// 훅의 동시 읽기와 같은 함수(자식 프로세스)로 에픽 사실을 읽는다. 실패하면 null 이고, 판정은 거부로 이어진다.
function epicFacts(repo, detail, epics, cwd, processEnv) {
  if (epics.length === 0 && !EPIC_NAME_RE.test(detail?.base?.ref ?? "")) return { epicSync: null, epicHistory: {} };
  try {
    const ms = budgetTimeout(PREFETCH_CAP_MS);
    return JSON.parse(execFileSync(process.execPath, [READS_CHILD, "--epic-facts", repo, detail.head.sha, detail.base.ref, detail.base.sha, String(Math.max(0, ms - 200)), epics.join(",")], {
      cwd, env: processEnv, encoding: "utf8", killSignal: "SIGKILL", timeout: ms, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024,
    }));
  } catch {
    return null;
  }
}

// GitHub 읽기 API 만 호출한다(PR 상세 → main 끝 → 비교 → 파일 목록 → PR 상세 재확인). 하나라도 실패하면 null.
// epics: ownerConfirmEpics 의 결과. 등록된 에픽이 있는데 넘기지 않으면 판정은 거부된다.
export function prMergeFacts(repo, pr, cwd, processEnv = process.env, { epics = [] } = {}) {
  const gh = (args) => execFileSync("gh", ["api", ...args], {
    cwd, env: processEnv, encoding: "utf8", killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS * 3), stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    const before = JSON.parse(gh([`repos/${repo}/pulls/${pr}`]));
    const mainTipSha = parseMainTip(gh([mainRefEndpoint(repo)]));
    const compareStatus = gh([`repos/${repo}/compare/${before.base.sha}...${before.head.sha}`, "--jq", ".status"]).trim();
    const filesText = gh([`repos/${repo}/pulls/${pr}/files`, "--paginate", "--jq", PR_FILES_JQ]);
    const epic = epicFacts(repo, before, epics, cwd, processEnv);
    const after = JSON.parse(gh([`repos/${repo}/pulls/${pr}`]));
    const facts = buildPrMergeFacts({ detailBefore: before, detailAfter: after, mainTipSha, compareStatus, filesText, epicSync: epic?.epicSync, epicHistory: epic?.epicHistory });
    if (facts) {
      facts.baseRepo = before.base?.repo?.full_name ?? null;
      facts.headRepo = before.head?.repo?.full_name ?? null;
      facts.mergeable = before.mergeable ?? null;
      facts.mergeableState = before.mergeable_state ?? null;
    }
    return facts;
  } catch {
    return null;
  }
}

// RPL-533 Delta N-3: 자식 프로세스(merge-boundary-reads.mjs)가 읽기를 동시에 수행한다. 필수 항목 실패·형식 이상이면 null(거부).
// 코멘트·체크는 실패하면 undefined 로 두어 호출자가 기존 읽기 경로에서 다시 읽는다(그때도 실패하면 fail-closed).
const READS_CHILD = fileURLToPath(new URL("./merge-boundary-reads.mjs", import.meta.url));
const PREFETCH_CAP_MS = 15000;
export function prefetchMergeFacts(repo, pr, sha, cwd, processEnv = process.env, { epics = [], optionalNames = [] } = {}) {
  let parsed;
  try {
    const ms = budgetTimeout(PREFETCH_CAP_MS);
    const out = execFileSync(process.execPath, [READS_CHILD, repo, String(pr), sha, String(Math.max(0, ms - 200)), epics.join(","), JSON.stringify(optionalNames)], {
      cwd, env: processEnv, encoding: "utf8", killSignal: "SIGKILL", timeout: ms, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024,
    });
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  if (!parsed || parsed.ok !== true) return null;
  // RPL-612: null(main 없음 확정)과 SHA 만 받는다. 값이 빠졌거나 깨졌으면 조회 실패로 본다.
  if (parsed.mainTipSha !== null && !SHA_RE.test(parsed.mainTipSha ?? "")) return null;
  const facts = buildPrMergeFacts({
    detailBefore: parsed.before, detailAfter: parsed.after, mainTipSha: parsed.mainTipSha, compareStatus: parsed.compareStatus, filesText: parsed.filesText, epicSync: parsed.epicSync, epicHistory: parsed.epicHistory,
  });
  if (!facts) return null;
  facts.baseRepo = parsed.before.base?.repo?.full_name ?? null;
  facts.headRepo = parsed.before.head?.repo?.full_name ?? null;
  facts.mergeable = parsed.before.mergeable ?? null;
  facts.mergeableState = parsed.before.mergeable_state ?? null;
  return {
    facts,
    comments: Array.isArray(parsed.comments) ? parsed.comments : undefined,
    checks: parsed.checks && typeof parsed.checks === "object" ? parsed.checks : undefined,
    optional: parsed.optional && typeof parsed.optional === "object" ? parsed.optional : null,
  };
}

// 경로 허용 목록 판정. 목록이 없는 저장소는 null(검사 없음). 파일 목록이 없거나 비었으면 확인 불가(거부). 목록 밖 파일이 있으면 사유.
export function globMatches(glob, file) {
  return globToRe(glob).test(file);
}
const pathsOutsideGuard = (spec, files) => files.filter((f) => !spec.allowGlobs.some((g) => globMatches(g, f)));
export function pathGuardProblem(repo, files, branchPolicy) {
  const spec = branchPolicy?.pathGuard?.repos?.[repo];
  if (!spec) return null;
  if (!Array.isArray(files) || files.length === 0) return "변경 파일 목록을 확인하지 못해 경로 허용 목록을 판정할 수 없습니다(Owner 확인 대상)";
  const outside = pathsOutsideGuard(spec, files);
  return outside.length > 0 ? `허용 경로 밖 파일이 있어 Owner 확인 대상입니다(${outside.slice(0, 3).join(", ")})` : null;
}

// base..head 사이 바뀐 파일 목록. git 이 없거나 SHA 를 찾지 못하면 null(호출자는 fail-closed 로 처리한다).
export function changedPathsBetween(cwd, base, head) {
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) return null;
  try {
    const out = execFileSync("git", ["-c", "core.quotePath=false", "-c", "diff.relative=false", "diff", "--no-relative", "--no-renames", "--name-only", "-z", base, head], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS), env: isolatedGitEnv(),
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

// 통합 브랜치 병합 거부 문구(Owner 확인 대상). main 승격·비통합 브랜치 병합에 쓴다.
export const OWNER_CONFIRM_BASE_MESSAGE = "main 승격·비통합 브랜치 병합은 Owner 확인 대상(AI 병합 금지)";
// RPL-533: Owner 승인 병합이 꺼진 저장소에서 보호 경로가 바뀐 PR 의 거부 사유 코드. 훅(merge-boundary-guard)만 이 코드를 보고
// 확인 카드(ask)로 바꾼다. pr-finish·CLI 는 문자열과 무관하게 거부로 남는다.
export const OWNER_CONFIRM_CODE = "owner_confirm_required";

// 보호 목록(자기 보호): 이 파일들은 정책 키와 무관하게 Owner 확인 대상이다. 신뢰 루트 테스트도 포함한다.
export const GATE_OWNER_TRUST_ROOTS = Object.freeze([
  "scripts/lib/merge-boundary*.mjs",
  "scripts/merge-boundary*.mjs",
  "config/review-policy.json",
  "scripts/ci/**",
  ".github/workflows/**",
  "hooks/**",
]);
export const GATE_OWNER_TRUST_TESTS = Object.freeze(["scripts/test-merge-boundary*.mjs"]);
const OWNER_TEST_GLOB_DENY = Object.freeze(["scripts/test-git-rules-contract.mjs", ...GATE_OWNER_TRUST_TESTS]);

// 일반 가드 테스트 제외(owner_confirm_test_globs)에서도 빼는 보호 테스트. '..'·절대 경로는 일치하지 않는다.
export function ownerTestGlobExcluded(file, delta) {
  if (typeof file !== "string" || file.startsWith("/") || file.split("/").includes("..")) return false;
  const globs = delta?.owner_confirm_test_globs;
  if (!Array.isArray(globs) || globs.length === 0 || !globs.every(isNonEmptyString)) return false;
  if (OWNER_TEST_GLOB_DENY.some((g) => globToRe(g).test(file))) return false;
  return globs.some((g) => globToRe(g).test(file));
}

// 검증된 advisory 예외만 인정한다. 항목이 깨졌으면 무시한다(더 엄격한 쪽).
function isOwnerExcepted(file, delta) {
  const list = delta.owner_confirm_exceptions;
  if (!Array.isArray(list)) return false;
  return list.some((e) => e && typeof e === "object" && isNonEmptyString(e.path) && isNonEmptyString(e.class) && isNonEmptyString(e.basis) && e.path === file);
}

// Owner 확인 경로 판정. 정책 구조가 깨졌으면 모든 파일을 Owner 확인 대상으로 본다(fail-closed).
export function isOwnerConfirmPath(file, policy) {
  const delta = policy?.delta;
  if (!delta || !Array.isArray(delta.boundary_paths) || !Array.isArray(delta.boundary_path_keywords)) return true;
  if (PROTECTED_PATHS.includes(file)) return true;
  if (GATE_OWNER_TRUST_ROOTS.some((g) => globToRe(g).test(file))) return true;
  if (GATE_OWNER_TRUST_TESTS.some((g) => globToRe(g).test(file))) return true;
  if (!Array.isArray(delta.owner_confirm_paths)) return isBoundaryPath(file, delta);
  if (!delta.owner_confirm_paths.every(isNonEmptyString)) return true;
  const testGlobExcluded = ownerTestGlobExcluded(file, delta);
  if (!isOwnerExcepted(file, delta)) {
    if (!testGlobExcluded && delta.owner_confirm_paths.some((g) => globToRe(g).test(file))) return true;
    const lower = file.toLowerCase();
    if (delta.boundary_path_keywords.some((k) => lower.includes(k))) return ownerNameException(file, delta) === null;
  }
  return false;
}

// RPL-674(DEC-223): 이름 단어 예외와 로그인·인증 코드의 dev AI 병합. 둘 다 정책에 등록한 것만 열고, 형식이 하나라도 틀리면 모두 닫는다.
const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const hasExactKeys = (v, keys) => isPlainObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const isStringList = (v) => Array.isArray(v) && v.length > 0 && v.every(isNonEmptyString);
// 절대 경로·상위 이동·빈 세그먼트·역슬래시·제어 문자가 있으면 글롭 판정을 믿지 않는다.
const isPlainPath = (f) => typeof f === "string" && !/[\\\p{C}]/u.test(f) && f.split("/").every((s) => s !== "" && s !== "." && s !== "..");
// 계약·정책·결정·보안·검증 장치로 보이는 이름은 안내서·시험 폴더에 있어도 예외를 주지 않는다.
// gate 는 제품 이름인 gateway 를 뺀다.
const GOVERNANCE_NAME_RE = /contract|polic|governance|(^|[^a-z])adr|decision|security|guard|gate(?!way)|boundary|merge|approval|rule|계약|정책|결정|보안|규칙|승인/;
const GUIDE_FILE_RE = /\.md$/;
const TEST_FILE_RE = /(\.(test|spec)\.[cm]?[jt]sx?|Tests?\.(java|kt))$/;
// 시험 예외에서 빼는 경로: migration 폴더, 이름에 secret 이 든 파일(비밀값 노출 방지 시험은 검증 장치다), 제품 코드(src/main), src/test 밖의 Java·Kotlin.
const isPlainTestPath = (lower) => !/migration[^/]*\/|secret|(^|\/)src\/main\//.test(lower) && (!/\.(java|kt)$/.test(lower) || /(^|\/)src\/test\//.test(lower));
const nameForMatch = (f) => String(f).normalize("NFC").toLowerCase();

// 이름 단어 예외의 종류("guide" | "test") 또는 null. 이름 단어 검사에만 쓴다(보호 규칙 파일·신뢰 루트·owner_confirm_paths 는 먼저 판정한다).
export function ownerNameException(file, delta) {
  const cfg = delta?.owner_confirm_name_exceptions;
  if (!hasExactKeys(cfg, ["guide_globs", "test_globs"]) || !isStringList(cfg.guide_globs) || !isStringList(cfg.test_globs)) return null;
  if (!isPlainPath(file)) return null;
  const lower = nameForMatch(file);
  if (GOVERNANCE_NAME_RE.test(lower) || delta.boundary_paths.some((g) => globMatches(g, file))) return null;
  if (GUIDE_FILE_RE.test(file) && cfg.guide_globs.some((g) => globMatches(g, file))) return "guide";
  if (TEST_FILE_RE.test(file) && isPlainTestPath(lower) && cfg.test_globs.some((g) => globMatches(g, file))) return "test";
  return null;
}
const usesTestException = (file, delta) => ownerNameException(file, delta) === "test" && delta.boundary_path_keywords.some((k) => file.toLowerCase().includes(k));
export const TEST_EXCEPTION_REVIEW_MESSAGE = "이름에 보호 단어가 든 시험 파일이 바뀐 PR은 저장소의 검수 모드와 무관하게 같은 HEAD 의 AI 독립 검수 기록(Review: MERGE_READY, Writer·Reviewer 분리, 신뢰 작성자)이 있어야 병합합니다";

const AUTH_DEV_BASE = "dev";
// 허용 목록 안에서도 막는 이름(추가 방어). 권한·마이그레이션·비밀값·결제·관리자·역할·인가(애매하면 Owner 확인), 법률 문구, 배포 설정, 규칙 파일.
const AUTH_DEV_DENY_RE = /permission|migration|secret|payment|billing|checkout|purchase|subscription|pricing|invoice|refund|charge|admin|role|credential|api[^a-z0-9]?key|private[^a-z0-9]?key|access[^a-z0-9]?control|(^|[^a-z])(acl|iam)s?([^a-z]|$)|legal|privacy|terms|notice|authori[sz]|authz|rbac|entitlement|privilege|grant|결제|관리자|권한|비밀|(^|\/)\.env|\.(pem|key|p12|pfx|jks|keystore|sql|tfvars)$|(^|\/)(wrangler\.[^/]*|_headers|agents\.md|claude\.md)$/;
// 코드·스타일 파일만 받는다. JSON·이미지·생성물과 *.config.*·*.d.ts 는 Owner 확인이다.
const AUTH_DEV_FILE_RE = /(?<!\.(config|d))\.([cm]?[jt]s|[jt]sx|css)$/;
// userAcl·apiKey·ACLProvider 처럼 이어 쓴 이름도 낱말로 나눠 본다.
const splitWords = (f) => nameForMatch(String(f).replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2"));
const authDevGlobsOk = (list) => isStringList(list) && list.every((g) => /^[A-Za-z0-9]/.test(g) && isPlainPath(g));
const authDevEntryOk = (e) => hasExactKeys(e, ["repo", "path_globs", "companion_globs", "dev_auto_publish", "basis"]) && isValidRepo(e.repo) && e.dev_auto_publish === false && isNonEmptyString(e.basis)
  && authDevGlobsOk(e.path_globs) && authDevGlobsOk(e.companion_globs);
function authDevEntry(repo, delta) {
  const list = delta?.auth_dev_merge;
  if (!Array.isArray(list) || !list.every(authDevEntryOk) || new Set(list.map((e) => e.repo)).size !== list.length) return null;
  return list.find((e) => e.repo === repo) ?? null;
}
// 인증 PR 의 체크 조건: 기존 기준(1개 이상, 모두 성공·건너뜀·중립)에 더해 실제 성공이 1개 이상이어야 한다. 훅과 pr-finish 가 같이 쓴다.
export function authDevChecksProblem(raw) {
  return checksProblem(raw) ?? (raw.check_runs.some((c) => c.conclusion === "success") ? null : "같은 HEAD 에 성공한 체크가 없어 거부합니다(건너뜀·중립뿐)");
}
// 기록 묶음의 Scope 값: 첫 Review 줄 바로 아래로 "키: 값" 줄이 끊기지 않고 이어지는 동안의 첫 Scope 줄. 빈 줄·코드 블록·설명 문장 뒤의 예시는 읽지 않는다.
function reviewScope(body) {
  const lines = String(body ?? "").split("\n").map((l) => l.trim());
  const start = lines.findIndex((l) => /^Review:/.test(l));
  for (let i = start; start >= 0 && i < lines.length && /^[A-Za-z]+:/.test(lines[i]); i++) {
    const m = /^Scope:\s*(.*)$/.exec(lines[i]);
    if (m) return m[1];
  }
  return null;
}
// 같은 HEAD 의 최신 신뢰 기록(requiredReviewProblem 이 고르는 기록과 같다)에 보안 검수 표시가 있는지 본다.
function hasSecurityScope(comments, sha) {
  const same = comments.filter((c) => TRUSTED_ASSOCIATIONS.has(c?.author_association) && parseReviewRecord(c?.body).HEAD === sha);
  return reviewScope(same.at(-1)?.body)?.toLowerCase() === "security";
}
// 등록 저장소의 로그인·인증 코드 PR 을 Owner 확인 없이 병합할 수 있는지. 반환: null(등록 안 됨) | { ok: true } | { ok: false, why }.
// 하나라도 확인하지 못하면 ok 가 아니며, 호출자는 기존 Owner 확인으로 처리한다.
function authDevMergeVerdict({ repo, pr, sha, base, branchPolicy, facts, delta, ownerPaths, cwd, env, listComments, readChecks }) {
  const entry = authDevEntry(repo, delta);
  if (!entry) return null;
  const no = (why) => ({ ok: false, why });
  if (base !== AUTH_DEV_BASE || (branchPolicy?.mergeMethod ?? FALLBACK_MERGE_METHOD) !== FALLBACK_MERGE_METHOD) return no("dev 대상 rebase 병합이 아닙니다");
  if (facts.state !== "open" || facts.baseRepo !== repo || facts.headRepo !== repo || !isNonEmptyString(facts.headRef) || isPromotionBranchName(facts.headRef)) return no("같은 저장소의 작업 브랜치에서 온 열린 PR 이 아닙니다");
  if (facts.files.length >= SYNC_FILES_LIMIT) return no("변경 파일 목록이 잘렸을 수 있습니다");
  const risky = facts.files.find((f) => {
    const lower = nameForMatch(f);
    return !isPlainPath(f) || AUTH_DEV_DENY_RE.test(lower) || AUTH_DEV_DENY_RE.test(splitWords(f)) || (GUIDE_FILE_RE.test(lower) && GOVERNANCE_NAME_RE.test(lower)) || delta.boundary_paths.some((g) => globMatches(g, f));
  });
  if (risky !== undefined) return no(`권한·비밀값·결제·관리자·법률 문구·배포 설정·규칙 파일로 보이는 변경이 섞여 있습니다(${risky})`);
  // 허용 방식: 모든 파일이 등록한 로그인 경로·일반 화면·시험 경로의 코드·스타일이거나 일반 안내서여야 한다.
  const allowed = [...entry.path_globs, ...entry.companion_globs];
  const outside = facts.files.find((f) => ownerNameException(f, delta) !== "guide" && !(AUTH_DEV_FILE_RE.test(f) && allowed.some((g) => globMatches(g, f))));
  if (outside !== undefined) return no(`등록된 경로 밖이거나 코드·스타일이 아닌 파일이 있습니다(${outside})`);
  // auth 단어를 뺀 판정에서도 걸리면 다른 보호 사유가 있는 파일이다.
  const withoutAuth = { delta: { ...delta, boundary_path_keywords: delta.boundary_path_keywords.filter((k) => k !== "auth") } };
  const other = ownerPaths.find((f) => isOwnerConfirmPath(f, withoutAuth) || !entry.path_globs.some((g) => globMatches(g, f)));
  if (other !== undefined) return no(`등록된 로그인·인증 경로 밖의 보호 파일이 있습니다(${other})`);
  let comments;
  try {
    comments = listComments ? listComments() : listPrComments(repo, pr, cwd, env);
  } catch {
    return no("검수 기록을 읽지 못했습니다");
  }
  const review = requiredReviewProblem({ repo, pr, sha, branchPolicy, listComments: () => comments, force: true });
  if (review) return no(review);
  if (!hasSecurityScope(comments, sha)) return no("같은 HEAD 의 최신 검수 기록에 보안 검수 표시가 없습니다. 보안 관점으로 독립 검수한 Reviewer 가 기록에 `Scope: security` 한 줄을 Reviewer 줄 바로 아래에 넣어 새 댓글로 남기세요");
  const checks = readChecks ? authDevChecksProblem(readChecks()) : null;
  return checks ? no(checks) : { ok: true };
}

// Owner 승인 병합이 저장소에서 켜져 있는지(정책의 owner_approval 로그인이 1명 이상). 기본은 꺼짐(fail-closed).
export function ownerApprovalEnabled(bp, repo) {
  return (bp?.ownerApproval?.repos?.[repo]?.logins?.length ?? 0) > 0;
}

// Owner 승인 판정. 보호 목록에 걸린 파일이 있을 때 같은 HEAD 의 신뢰 Owner APPROVED 가 있어야 통과한다.
export function ownerApprovalDecision({ ownerPaths, reviews, headSha, prAuthor, logins }) {
  if (!Array.isArray(reviews)) return "Owner 승인 리뷰를 GitHub 에서 읽지 못해 거부합니다(fail-closed, 다시 실행)";
  if (!Array.isArray(logins) || logins.length === 0) return "Owner 로그인 목록이 없어 Owner 승인을 판정할 수 없습니다(fail-closed)";
  if (!isNonEmptyString(prAuthor)) return "PR 작성자를 GitHub 에서 확인하지 못해 Owner 승인을 판정할 수 없어 거부합니다(fail-closed)";
  const r = evaluateApproval({ files: [{ filename: PROTECTED_PATHS[0] }], reviews, headSha, prAuthor, ownerLogins: logins, invalidOwners: [] });
  if (r.ok) return null;
  return `Owner 확인 경로(${ownerPaths.slice(0, 3).join(", ")})가 바뀌어 head ${String(headSha).slice(0, 12)}에 대한 Owner APPROVED 가 필요합니다. AI 는 승인을 만들거나 대신하지 않습니다.\n${r.message}`;
}

// RPL-533 #644 1a, RPL-401: 훅 프로세스 시작 기준 예산(3.8초). 모듈을 읽는 시간도 예산에 들어간다. 각 gh 호출의 timeout 은 남은 시간으로 자른다.
// 남은 시간이 거의 없으면 throw 한다. 호출자는 모두 거부(fail-closed)로 처리하므로 훅은 예산 안에 deny 를 낸다.
// RPL-533 Delta N-1: 예산은 훅 진입점(enableHookBudget 을 호출한 프로세스)에서만 켠다. 켜지 않은 프로세스(pr-finish, CLI)는 원래 timeout 을 그대로 쓴다.
export const HOOK_BUDGET_MS = 3800;
let hookDeadlineMs = null;
export function enableHookBudget() {
  hookDeadlineMs = HOOK_BUDGET_MS; // budgetTimeout 이 process.uptime()(프로세스 시작 뒤 경과 시간)과 비교한다.
}
export function budgetTimeout(ms) {
  if (hookDeadlineMs === null) return ms;
  const left = Math.floor(hookDeadlineMs - process.uptime() * 1000);
  if (left < 200) throw new Error("훅 시간 예산이 다 되어 GitHub 읽기를 중단합니다");
  return Math.min(ms, left);
}

// 페이지마다 목록을 읽는다(읽기 전용 GitHub API). 실패하면 throw 하고 호출자가 거부한다.
function listPaged(endpoint, cwd, env) {
  const rows = [];
  for (let page = 1; page <= 100; page++) {
    const sep = endpoint.includes("?") ? "&" : "?";
    const text = execFileSync("gh", ["api", `${endpoint}${sep}per_page=100&page=${page}`], {
      cwd, env, encoding: "utf8", killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS * 3), stdio: ["ignore", "pipe", "ignore"],
    });
    const batch = JSON.parse(text);
    if (!Array.isArray(batch)) throw new Error("응답 형식 오류");
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
  throw new Error("페이지 상한 초과");
}
export function listPrReviews(repo, pr, cwd, env = process.env) {
  return listPaged(`repos/${repo}/pulls/${pr}/reviews`, cwd, env);
}
// 검수 모드 required 의 판정: PR 코멘트에 적힌 검수 기록 중 같은 HEAD 의 최신 기록을 읽는다.
// 기록 형식(한 줄에 하나):
//   Review: MERGE_READY | CHANGES_REQUIRED | BLOCKED | NOT_RUN | SKIPPED
//   HEAD: <전체 SHA>
//   Writer: <Writer 식별자>
//   Reviewer: <Reviewer 식별자>
//   Scope: security (보안 검수일 때만. 등록 저장소의 로그인·인증 PR 에 필요하다, RPL-674)
//   Findings: ... / CI: ... / Knowledge: ...
// 통과 조건: 같은 HEAD 의 최신 기록이 Review=MERGE_READY, HEAD 가 병합 HEAD 와 같음, Writer·Reviewer 가 둘 다 비어 있지 않고 서로 다름.
// 이 판정은 하네스 실행 정책 확인일 뿐 위조 방지·서버 강제가 아니다. 다른 사람의 GitHub APPROVED·App check 는 조건이 아니며 여기서 보지 않는다.
// ADVISORY 에서는 이 검사를 하지 않는다. 실제 조직의 GitHub 승인·보호 규칙은 별도 정책으로 존중한다.
export function parseReviewRecord(body) {
  const fields = {};
  for (const raw of String(body ?? "").split("\n")) {
    const m = /^(Review|HEAD|Writer|Reviewer):\s*(.*)$/.exec(raw.trim());
    if (m && fields[m[1]] === undefined) fields[m[1]] = m[2].trim();
  }
  return fields;
}

export function listPrComments(repo, pr, cwd, env = process.env) {
  return listPaged(`repos/${repo}/issues/${pr}/comments`, cwd, env);
}

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
// 신뢰 작성자의 판정 댓글이 형식이 어긋나 조용히 무시되는 것을 막는 추가 탐지. 원본 판정이 통과일 때만 거부를 더하고, 거부를 통과로 바꾸지 않는다.
const REVIEW_VOCAB = ["MERGEREADY", "CHANGESREQUIRED", "CHANGESREQUESTED", "BLOCKED", "NOTRUN", "SKIPPED", "병합불가"];
const squashReview = (v) => v.normalize("NFKC").toUpperCase().replace(/[\s\p{Cf}_\\*`-]/gu, "");
const reviewVocab = (v) => REVIEW_VOCAB.filter((w) => squashReview(v).includes(w));
// 장식(목록·제목·굵게·표·전각)을 벗기고 Review·판정·verdict 값과 HEAD 값을 모은다. 인용(>) 줄은 뺀다.
function looseReviewLines(body) {
  const judges = [];
  const heads = [];
  for (const raw of String(body ?? "").normalize("NFKC").replace(/\p{Cf}/gu, "").split(/[\r\n]+/)) {
    const line = raw.replace(/[*`~\\]/g, "").replace(/^[^\p{L}>]+/u, "").replace(/[\s|]+$/, "");
    const m = /^(?:(review|판정|verdict)|head(?:\s*sha)?)[\s_]*[:|][\s|_]*(.*)$/iu.exec(line);
    if (m) (m[1] ? judges : heads).push(m[2]);
  }
  return { judges, heads };
}
// 유일한 완화: 비어 있지 않은 줄이 짧은 SHA 의 HEAD 줄 하나뿐인 댓글은 검수 기록이 아니다. 그 밖에는 기존대로 거부한다.
const isBareShortHead = (body) => /^\s*HEAD:[ \t]*[0-9a-f]{7,39}\s*$/.test(String(body ?? ""));
// 최신 엄격 기록(원본 판정이 통과로 본 것)부터 뒤의 신뢰 댓글을 본다. 새 엄격 기록이 오면 그 앞은 보지 않으므로 해제된다.
function ambiguousReviewProblem(comments, sha) {
  const trusted = comments.filter((c) => TRUSTED_ASSOCIATIONS.has(c?.author_association));
  const start = trusted.findLastIndex((c) => parseReviewRecord(c?.body).HEAD === sha);
  for (const [i, c] of trusted.slice(start).entries()) {
    const { judges, heads } = looseReviewLines(c.body);
    const vocab = new Set(judges.flatMap(reviewVocab));
    let why = null;
    if (i === 0) {
      if ([...vocab].some((w) => w !== "MERGEREADY")) why = "통과 기록 안에 다른 판정이 함께 있음";
    } else if (vocab.size > 0 && !String(c.body).startsWith("<!-- auto-review-advisory")) {
      const tokens = heads.flatMap((h) => h.toLowerCase().match(/(?<![0-9a-z])[0-9a-f]{7,40}(?![0-9a-z])/g) ?? []);
      // 40자가 아닌 숫자만인 토큰(날짜 등)은 옛 SHA 의 근거로 세지 않는다.
      const old = tokens.some((t) => t.length === 40 || /[a-f]/.test(t)) && !tokens.some((t) => sha.startsWith(t));
      const example = tokens.length === 0 && heads.length > 0 && heads.every((h) => /^<[^>]*>$/.test(h.trim()))
        && judges.every((j) => j.includes("|") && j.split("|").every((p) => REVIEW_VOCAB.includes(squashReview(p))));
      if (!old && !example) why = "통과 기록 뒤에 형식이 어긋난 판정이 있음";
    }
    if (why) return `해석할 수 없는 검수 판정 댓글이 있어 거부합니다(${why})${c.html_url ? `: ${c.html_url}` : ""}. 푸는 법: 이 HEAD 의 판정을 새 댓글에 정해진 형식(Review·HEAD 전체 SHA·Writer·Reviewer, 한 줄에 하나)으로 다시 남깁니다`;
  }
  return null;
}

export function requiredReviewProblem({ repo, pr, sha, branchPolicy, cwd = process.cwd(), env = process.env, listComments, force = false, forceMessage = PROTECTED_REVIEW_MESSAGE }) {
  const msg = force && reviewModeFor(branchPolicy, repo) !== "required" ? forceMessage : REVIEW_REQUIRED_MESSAGE;
  if (!force && reviewModeFor(branchPolicy, repo) !== "required") return null;
  let comments;
  try {
    comments = listComments ? listComments() : listPrComments(repo, pr, cwd, env);
  } catch (e) {
    return `검수 기록(PR 코멘트)을 GitHub 에서 읽지 못해 거부합니다(fail-closed, 다시 실행): ${e.message}`;
  }
  if (!Array.isArray(comments)) return "검수 기록(PR 코멘트) 응답 형식이 맞지 않아 거부합니다(fail-closed)";
  comments = comments.filter((c) => !isBareShortHead(c?.body));
  // 신뢰 작성자: GitHub 응답의 author_association 이 OWNER·MEMBER·COLLABORATOR 인 코멘트만 검수 기록으로 센다.
  // 외부인(NONE·CONTRIBUTOR 등)과 값 없음은 무시한다. 같은 계정이 검수 없이 쓴 기록은 막지 못한다(하네스 실행 정책 확인이지 위조 방지가 아니다).
  // 코멘트는 시간 순서대로 본다. 같은 HEAD 의 전체 SHA 기록과 짧은 SHA 부정 기록 중 나중에 온 것이 이긴다(RPL-533 Delta N-5).
  let latest = null;
  let latestIdx = -1;
  let shortStaleIdx = -1;
  comments.forEach((c, idx) => {
    if (!TRUSTED_ASSOCIATIONS.has(c?.author_association)) return;
    const rec = parseReviewRecord(c?.body);
    if (rec.HEAD === sha) { latest = rec; latestIdx = idx; return; }
    // 짧은 SHA(7자 이상 접두)로 쓴 신뢰 기록이 MERGE_READY 가 아니면 최신 판정을 가리는 것으로 보고 거부한다(전체 SHA 기록이 나중에 오면 해제).
    if (typeof rec.HEAD === "string" && rec.HEAD.length >= 7 && rec.HEAD.length < 40 && sha.startsWith(rec.HEAD) && rec.Review !== "MERGE_READY") shortStaleIdx = idx;
  });
  if (shortStaleIdx > latestIdx) return `${msg}. 짧은 SHA 로 쓴 신뢰 검수 기록이 MERGE_READY 가 아니어서 거부합니다(전체 SHA 기록만 인정)`;
  const head = `PR #${pr} HEAD ${sha.slice(0, 12)}`;
  if (!latest) return `${msg}. ${head}에 같은 HEAD의 검수 기록이 없습니다`;
  if (latest.Review !== "MERGE_READY") return `${msg}. ${head}의 최신 검수 기록이 MERGE_READY 가 아닙니다(${latest.Review ?? "없음"})`;
  if (!latest.Writer || !latest.Reviewer) return `${msg}. ${head}의 검수 기록에 Writer 또는 Reviewer 가 없습니다`;
  if (latest.Writer.toLowerCase() === latest.Reviewer.toLowerCase()) return `${msg}. ${head}의 Writer 와 Reviewer 가 같습니다`;
  const ambiguous = ambiguousReviewProblem(comments, sha);
  return ambiguous ? `${msg}. ${head}: ${ambiguous}` : null;
}

// RPL-533 B: PR 의 파일 목록(patch 포함). 검사 workflow 내용 확인에만 쓴다. 실패는 호출자가 fail-closed 로 처리한다.
export function listPrFiles(repo, pr, cwd, env = process.env) {
  return listPaged(`repos/${repo}/pulls/${pr}/files`, cwd, env);
}
// RPL-533 A: 같은 HEAD 의 체크 런(읽기 전용 GitHub API). 100개까지 읽는다(잘리면 checksProblem 이 거부한다).
export function listCheckRuns(repo, sha, cwd, env = process.env) {
  const text = execFileSync("gh", ["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`], {
    cwd, env, encoding: "utf8", killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS * 3), stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(text);
}
const CHECK_OK_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
// 같은 HEAD 의 체크가 1개 이상 있고 모두 completed 이며 성공·건너뜀·중립이어야 통과. 읽기 실패·잘림·없음은 거부.
// allowEmpty: 통합 브랜치 대상 일반 PR 만 쓴다. 체크가 0개인 저장소의 기존 동작을 유지하고, 있는 체크의 실패·미완료는 거부한다.
export function checksProblem(raw, { allowEmpty = false } = {}) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.check_runs) || !Number.isInteger(raw.total_count)) return "체크 결과를 읽지 못해 거부합니다(fail-closed)";
  if (raw.total_count !== raw.check_runs.length) return "체크 목록이 잘렸거나 개수가 맞지 않아 거부합니다(fail-closed)";
  if (raw.check_runs.length === 0) return allowEmpty ? null : "같은 HEAD 의 체크가 없어 거부합니다";
  const bad = raw.check_runs.filter((c) => c?.status !== "completed" || !CHECK_OK_CONCLUSIONS.has(c?.conclusion));
  if (bad.length > 0) return `체크가 모두 성공·건너뜀·중립으로 끝나지 않았습니다(${bad.slice(0, 3).map((c) => String(c?.name ?? "?")).join(", ")})`;
  return null;
}

// RPL-401: 정책 파일이 신뢰 기준(origin/dev)에서 마지막으로 바뀐 커밋의 시각(ms). 못 읽으면 null.
// rebase 병합은 커밋 시각이 병합 시각이 되고, --first-parent 는 merge commit 으로 들어온 변경도 들어온 시점으로 센다.
// 얕은 복제에서는 경계 커밋의 시각이 나올 수 있는데, 실제보다 늦은 값이라 더 엄격해질 뿐이다.
export function policyLandedAtMs(snap) {
  if (!snap) return null;
  try {
    const text = execFileSync("git", ["-C", snap.top, "log", "-1", "--first-parent", "--format=%ct", snap.sha, "--", snap.rel], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], killSignal: "SIGKILL", timeout: budgetTimeout(GIT_TIMEOUT_MS), env: isolatedGitEnv() }).trim();
    return /^\d+$/.test(text) ? Number(text) * 1000 : null;
  } catch {
    return null;
  }
}

// RPL-401: 등록된 선택 검사의 취소만 남았을 때 Owner 확인 창을 열어도 되는지 본다. askGate 만 부른다.
// AI 자동 병합·pr-finish·CLI 는 checksProblem 만 쓰므로 이 예외가 닿지 않는다. 확인하지 못한 것은 모두 거부다.
// 반환: { ok: true, unpassed: [{ name, basis }], skipped: [이름], requiredCount } 또는 { ok: false, message }.
const REQUIRED_RULE_TYPES_NOT_LISTED = new Set(["workflows", "code_scanning", "code_quality"]); // 체크 이름을 주지 않는 필수 검사 규칙
export function optionalCheckVerdict({ raw, optional, entries, base, createdAt, landedAtMs, nowMs = Date.now() }) {
  const no = (message) => ({ ok: false, message });
  const complete = (r) => Array.isArray(r?.check_runs) && Number.isInteger(r.total_count) && r.total_count === r.check_runs.length && r.check_runs.every((c) => c && typeof c === "object" && isNonEmptyString(c.name));
  if (!complete(raw) || raw.check_runs.length === 0) return no("체크 목록을 끝까지 확인하지 못했습니다");
  const byActions = (c) => c.app?.slug === "github-actions";
  const passed = (c) => c.status === "completed" && CHECK_OK_CONCLUSIONS.has(c.conclusion);
  const cancelled = (c) => c.status === "completed" && c.conclusion === "cancelled";
  const notPassed = raw.check_runs.filter((c) => !passed(c));
  const used = entries.filter((e) => notPassed.some((c) => c.name === e.name));
  const usedNames = new Set(used.map((e) => e.name));
  if (notPassed.length === 0 || notPassed.some((c) => !cancelled(c) || !usedNames.has(c.name))) return no("등록된 선택 검사의 취소가 아닌 미통과 체크가 있습니다");

  // 소급 금지: PR 은 적용 시작 시각과 정책이 dev 에 들어온 시각보다 모두 뒤에 만들어졌어야 한다.
  const created = utcMs(createdAt);
  if (created === null || created > nowMs) return no("PR 생성 시각을 확인하지 못했습니다");
  if (!Number.isFinite(landedAtMs) || landedAtMs > nowMs) return no("정책이 적용된 시각을 확인하지 못했습니다");
  for (const e of used) {
    const from = utcMs(e.appliesFrom);
    if (from === null || from > nowMs) return no("선택 검사 예외의 적용 시작 시각 전이거나 시각을 확인하지 못했습니다");
    if (created <= from || created <= landedAtMs) return no("예외가 적용되기 전에 만든 PR 입니다(소급 적용 안 함)");
  }

  // 서버 규칙의 필수 체크: 같은 HEAD 에 모두 있고 success 여야 한다. 등록된 이름이 필수면 예외가 아니다.
  const rules = optional?.rules;
  if (!optional || optional.baseRef !== base || !Array.isArray(rules) || rules.length === 0 || rules.length >= 100 || rules.some((r) => !isNonEmptyString(r?.type))) return no("서버의 필수 체크 목록을 확인하지 못했습니다");
  if (rules.some((r) => REQUIRED_RULE_TYPES_NOT_LISTED.has(r.type))) return no("이름을 알 수 없는 서버 필수 검사가 있습니다");
  const lists = rules.filter((r) => r.type === "required_status_checks").map((r) => r.parameters?.required_status_checks);
  if (lists.some((l) => !Array.isArray(l))) return no("서버의 필수 체크 목록 형식이 올바르지 않습니다");
  const required = lists.flat();
  if (required.length === 0) return no("서버의 필수 체크가 없어 예외를 쓰지 않습니다");
  if (required.some((r) => !isNonEmptyString(r?.context) || (r.integration_id !== undefined && r.integration_id !== null && !Number.isInteger(r.integration_id)))) return no("서버의 필수 체크 목록 형식이 올바르지 않습니다");
  const lower = (v) => v.toLowerCase();
  if (required.some((r) => used.some((e) => lower(e.name) === lower(r.context)))) return no("취소된 검사가 서버의 필수 체크입니다");
  for (const r of required) {
    const runs = raw.check_runs.filter((c) => c.name === r.context && (!Number.isInteger(r.integration_id) || c.app?.id === r.integration_id));
    if (runs.length === 0 || runs.some((c) => c.status !== "completed" || c.conclusion !== "success")) return no(`서버의 필수 체크가 성공하지 않았습니다(${r.context})`);
  }

  // 이전 시도까지: 기본 조회는 최신 시도만 주므로, 재실행 뒤 취소로 가려진 실패를 여기서 막는다.
  const attempts = optional.attempts;
  if (!complete(attempts)) return no("취소된 검사의 이전 시도를 확인하지 못했습니다");
  const ids = new Set(attempts.check_runs.map((c) => c.id));
  if (notPassed.some((c) => !Number.isInteger(c.id) || !ids.has(c.id))) return no("취소된 검사의 이전 시도를 확인하지 못했습니다");
  const history = [...raw.check_runs, ...attempts.check_runs].filter((c) => usedNames.has(c.name));
  if (history.some((c) => !byActions(c) || !(passed(c) || cancelled(c)))) return no("취소된 검사의 이전 시도에 실패·미완료가 있거나 GitHub Actions 실행이 아닙니다");

  return {
    ok: true,
    unpassed: used.map((e) => ({ name: e.name, basis: e.basis })),
    skipped: [...new Set(raw.check_runs.filter((c) => c.conclusion === "skipped").map((c) => c.name))],
    requiredCount: new Set(required.map((r) => r.context)).size,
  };
}

// 병합 경계 판정 한 번. 통과면 { ok: true, mergeMethod }(로그인·인증 PR 예외로 통과했으면 authDevMerge: true), 거부면 { ok: false, stopped_reason, message }.
// checksByCaller: 호출자가 체크 완료를 직접 기다리고 확인할 때만 켠다(pr-finish). 기본은 여기서 체크를 본다.
// 호출자(훅·pr-finish)는 facts 를 병합 직전에 한 번 읽어 넘긴다. facts 가 null 이면 거부한다(fail-closed).
export function verifyMergeBoundary({ repo, pr, sha, base, baseSha, branchPolicy, facts, policy, cwd = process.cwd(), env = process.env, listReviews, listComments, listChecks, checksByCaller = false }) {
  const refused = (message) => ({ ok: false, stopped_reason: BOUNDARY_REASON.refused, message });
  try {
    if (!isValidRepo(repo)) return refused("저장소 이름이 올바르지 않습니다");
    if (!SHA_RE.test(sha ?? "")) return refused("검사 대상 SHA 가 40자리 hex 가 아닙니다");
    const target = classifyMergeBase(repo, base, branchPolicy);
    if (target.kind === null) return refused(target.message);
    if (!facts || typeof facts !== "object") return refused("PR 사실을 GitHub 에서 확인하지 못해 거부합니다(fail-closed)");
    if (facts.headSha !== sha) return refused("PR HEAD 가 검사 대상 SHA 와 다릅니다");
    if (facts.baseRef !== base) return refused("PR base 이름이 검사 대상과 다릅니다");
    if (typeof baseSha !== "string" || facts.baseSha !== baseSha) return refused("PR Base SHA 가 검사 대상 Base SHA 와 다르거나 확인되지 않았습니다");
    // 정책은 저장소 이름으로 찾으므로 GitHub 이 준 이름과 정확히 같아야 한다.
    if (typeof facts.baseRepo === "string" && facts.baseRepo !== repo) return refused(`저장소 이름이 GitHub 의 실제 이름(${facts.baseRepo})과 다릅니다`);
    const toEpic = target.kind === "epic";
    const headRule = epicHeadRule(repo, facts.headRef, branchPolicy);
    const history = epicHistoryRule(repo, base, facts.headRef, facts, branchPolicy);
    const fromEpic = headRule !== null || Boolean(history.held);
    if (toEpic || fromEpic) {
      if (toEpic && headRule) return refused("에픽끼리의 병합은 허용하지 않습니다. 에픽은 통합 브랜치로만 합칩니다");
      if (headRule?.problem) return refused(headRule.problem);
      if (facts.headRepo !== repo) return refused("포크 PR 이거나 head 저장소를 확인하지 못해 에픽 병합을 거부합니다");
      if (!Array.isArray(facts.files) || facts.files.length === 0 || facts.files.length >= SYNC_FILES_LIMIT) return refused("PR 전체 변경 파일 목록을 확인하지 못했거나 목록이 잘렸을 수 있어 거부합니다(fail-closed)");
    }
    if (history.problem) return refused(history.problem);
    if (toEpic && history.held) return refused(`Owner 확인이 필요한 에픽(${history.held})${history.why}. 다른 에픽으로 병합할 수 없습니다`);
    if (toEpic && !facts.epicSync) return refused("dev 동기화 PR 인지 GitHub 에서 읽지 못해 병합 방식을 정할 수 없습니다. 정책 거부가 아니므로 다시 실행하세요(fail-closed)");
    const epicReview = toEpic || fromEpic;
    // confirmReason 은 확인 창에, message 는 거부 문구에 쓴다.
    const ownerConfirm = (message, ownerPaths, confirmReason = message) => ({
      ok: false, stopped_reason: BOUNDARY_REASON.refused, code: OWNER_CONFIRM_CODE, message, confirmReason, ownerPaths, facts,
      reviewMessage: epicReview ? EPIC_REVIEW_MESSAGE : PROTECTED_REVIEW_MESSAGE,
    });
    const pathProblem = pathGuardProblem(repo, facts.files, branchPolicy);
    if (pathProblem) {
      // 목록 밖 파일을 확인한 경우만 확인 창으로 넘긴다. 파일 목록을 못 읽었으면 사유 코드 없이 거부한다.
      if (!Array.isArray(facts.files) || facts.files.length === 0) return refused(pathProblem);
    }
    const pol = policy ?? loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "base-ref" });
    // Owner 확인 경로가 바뀐 PR 은 Owner 승인 병합이 켜진 저장소에서만, 같은 HEAD 의 신뢰 Owner APPROVED 가 있어야 한다.
    // 검수 기록(같은 HEAD MERGE_READY)만으로 보호 경로를 통과시키지 않는다(RPL-533: 같은 계정의 기록은 위조 가능하므로 허가 근거가 아니다).
    // RPL-629: 대상이 에픽이면 보호 경로 판정을 에픽 → 통합 브랜치 PR 로 미룬다. 그때 누적된 전체 파일로 다시 판정한다.
    const ownerPaths = toEpic ? [] : facts.files.filter((f) => isOwnerConfirmPath(f, pol));
    if (pathProblem) {
      // 확인 창에는 허용 경로 밖 파일과 함께 바뀐 다른 보호 파일도 보여 준다.
      return ownerConfirm(pathProblem, [...new Set([...ownerPaths, ...pathsOutsideGuard(branchPolicy.pathGuard.repos[repo], facts.files)])]);
    }
    if (history.held) {
      const basis = epicRepoSpec(repo, branchPolicy).overrides[history.held].basis;
      return ownerConfirm(`이 PR 에는 통합 브랜치 병합에 Owner 확인이 필요한 에픽(${history.held})${history.why}(근거: ${basis})`, ownerPaths);
    }
    if (headRule?.override?.toIntegration === "owner_confirm") {
      return ownerConfirm(`이 에픽(${facts.headRef})은 통합 브랜치 병합에 Owner 확인이 필요합니다(근거: ${headRule.override.basis})`, ownerPaths);
    }
    const readChecks = () => {
      try {
        return listChecks ? listChecks() : listCheckRuns(repo, sha, cwd, env);
      } catch {
        return null;
      }
    };
    // RPL-674: 등록 저장소의 로그인·인증 코드 PR 은 보안 검수·체크 조건을 모두 채우면 Owner 확인 없이 병합한다. 아니면 아래 기존 처리로 간다.
    const auth = ownerPaths.length > 0 ? authDevMergeVerdict({ repo, pr, sha, base, branchPolicy, facts, delta: pol.delta, ownerPaths, cwd, env, listComments, readChecks: checksByCaller ? null : readChecks }) : null;
    if (auth?.ok) return { ok: true, stopped_reason: null, message: null, mergeMethod: FALLBACK_MERGE_METHOD, authDevMerge: true };
    if (ownerPaths.length > 0) {
      const authNote = auth ? `. 로그인·인증 PR 의 AI 병합 조건도 맞지 않습니다: ${auth.why}` : "";
      const ownerMessage = `Owner 확인 경로(${ownerPaths.slice(0, 3).join(", ")})가 바뀌었지만 이 저장소의 Owner 승인 병합이 꺼져 있거나 정책 형식이 맞지 않아 AI 병합을 거부합니다. Owner 가 직접 처리하세요(fail-closed)${authNote}`;
      if (!ownerApprovalEnabled(branchPolicy, repo)) {
        // 거부 문구는 그대로 두고, 훅이 확인 카드로 바꿀 수 있도록 사유 코드와 사실만 덧붙인다.
        return ownerConfirm(ownerMessage, ownerPaths, `보호 대상 파일이 바뀌었습니다${authNote}`);
      }
      let reviews = null;
      try {
        reviews = listReviews ? listReviews() : listPrReviews(repo, pr, cwd, env);
      } catch {
        reviews = null;
      }
      const problem = ownerApprovalDecision({ ownerPaths, reviews, headSha: sha, prAuthor: facts.prAuthor ?? null, logins: branchPolicy.ownerApproval.repos[repo].logins });
      if (problem) return refused(problem);
    }
    const testException = facts.files.some((f) => usesTestException(f, pol.delta));
    const reviewProblem = requiredReviewProblem({ repo, pr, sha, branchPolicy, cwd, env, listComments, force: epicReview || testException, forceMessage: epicReview ? EPIC_REVIEW_MESSAGE : TEST_EXCEPTION_REVIEW_MESSAGE });
    if (reviewProblem) return refused(reviewProblem);
    if (!checksByCaller) {
      const checks = checksProblem(readChecks(), { allowEmpty: !epicReview });
      if (checks) return refused(checks);
    }
    // 에픽 동기화 PR 은 rebase 하면 dev 커밋이 에픽에 새 SHA 로 복제되므로 merge commit 을 쓴다.
    const mergeMethod = toEpic && epicSyncProblem(facts) === null ? SYNC_MERGE_METHOD : (branchPolicy?.mergeMethod ?? FALLBACK_MERGE_METHOD);
    return { ok: true, stopped_reason: null, message: null, mergeMethod };
  } catch (e) {
    return refused(`병합 경계 판정 중 오류(fail-closed): ${e.message}`);
  }
}
