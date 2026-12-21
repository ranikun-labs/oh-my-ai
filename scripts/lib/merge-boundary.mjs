// RPL-401: 병합 경계 판정 모듈. 검수 영수증(증명) 체계를 걷어낸 뒤 실제로 남는 경계만 둔다.
//
// 남는 경계(모든 판정은 GitHub 사실 또는 신뢰 기준(origin/dev)의 정책에서 읽는다):
//  - 통합 브랜치 대상만 병합한다. main·승격 이름은 거부한다(Owner 확인).
//  - 통합 브랜치 병합 방식은 rebase 다. 순수 동기화(main → 통합 브랜치)만 merge 를 허용한다.
//  - 병합 요청의 SHA 를 고정하고, 병합 직전 PR 의 HEAD·base 이름·base SHA 가 그 값과 같아야 한다.
//  - 경로 허용 목록(integration_path_guard)이 있는 저장소는 목록 밖 파일이 있으면 거부한다.
//  - Owner 확인 경로(보호 규칙·신뢰 루트·owner_confirm_paths)가 바뀌면 같은 HEAD 의 신뢰 Owner APPROVED 가 필요하다.
//  - 검수 모드(review.mode)가 required 인 저장소는 같은 HEAD 의 PR 검수 결과(리뷰 APPROVED 또는 코멘트 줄)가 필요하다.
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
// 신뢰 기준을 읽지 못했을 때의 기준(fail-closed). oh-my-ai 는 master 만 연다.
export const FAILSAFE_INTEGRATION_BASES = Object.freeze({
  default: Object.freeze(["dev"]),
  repos: Object.freeze({ "ranikun-labs/oh-my-ai": Object.freeze(["master"]) }),
});
export const FALLBACK_MERGE_METHOD = "rebase";
// 통합 브랜치 병합 방식은 코드 고정 계약이다. rebase 만 허용한다(정책 파일이 다른 값을 주면 rebase 로 둔다).
export const MERGE_METHODS = Object.freeze(["rebase"]);
// 검수 모드. advisory(기본): 검수는 권장이고 병합 가드가 검수 결과를 요구하지 않는다. required: 같은 HEAD 의 검수 결과가 있어야 한다.
export const REVIEW_MODES = Object.freeze(["advisory", "required"]);
export const FALLBACK_REVIEW_MODE = Object.freeze({ default: "advisory", repos: Object.freeze({}), checkApps: Object.freeze([]) });
export const REVIEW_REQUIRED_MESSAGE = "검수 모드 required 저장소는 같은 HEAD 에 PR 작성자와 다른 검수자의 APPROVED 또는 허용된 App 의 success check-run 이 있어야 병합합니다";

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
    const sha = execFileSync("git", ["-C", cwd, "show-ref", "--verify", "--hash", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() }).trim();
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
    top = fs.realpathSync(execFileSync("git", ["-C", path.dirname(policyPath), "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() }).trim());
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
    return execFileSync("git", ["-C", snap.top, "show", `${snap.sha}:${snap.rel}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() });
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
    // required_check_apps: 키가 없으면 빈 목록(기본). 있으면 배열이어야 하고, 항목은 { app_slug, app_id, check_name } 이어야 한다.
  // 하나라도 틀리면 전체를 거부해 호출자가 required + 빈 목록으로 올린다(임의의 check 를 인정하지 않는다).
  const checkApps = [];
  if (value.required_check_apps !== undefined) {
    if (!Array.isArray(value.required_check_apps)) return { error: "required_check_apps 는 배열이어야 합니다" };
    for (const a of value.required_check_apps) {
      const ok = a && typeof a === "object" && !Array.isArray(a)
        && typeof a.app_slug === "string" && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(a.app_slug)
        && Number.isSafeInteger(a.app_id) && a.app_id > 0
        && typeof a.check_name === "string" && a.check_name.trim() !== "";
      if (!ok) return { error: "required_check_apps 항목은 { app_slug, app_id(양의 정수), check_name } 이어야 합니다" };
      checkApps.push(Object.freeze({ app_slug: a.app_slug, app_id: a.app_id, check_name: a.check_name }));
    }
  }
  return { value: Object.freeze({ default: value.mode, repos: Object.freeze(repos), checkApps: Object.freeze(checkApps) }) };
}

// 정책 파일에서 통합 브랜치·병합 방식·경로 허용 목록·Owner 승인·검수 모드를 읽는다.
// trust: "base-ref" 는 origin/dev 의 버전(병합 판정용 신뢰 출처), "file" 은 작업 트리 파일(테스트·진단용).
export function loadBranchPolicy(policyPath = DEFAULT_POLICY_PATH, { trust = "file", snapshot } = {}) {
  const out = {
    integration: FALLBACK_INTEGRATION_BASES,
    mergeMethod: FALLBACK_MERGE_METHOD,
    pathGuard: Object.freeze({ repos: Object.freeze({}) }),
    ownerApproval: Object.freeze({ repos: Object.freeze({}) }),
    reviewMode: FALLBACK_REVIEW_MODE,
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
      out.reviewMode = Object.freeze({ default: "required", repos: Object.freeze({}), checkApps: Object.freeze([]) });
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
  // 정책에 명시한 저장소의 통합 브랜치는 경로 허용 목록이 반드시 있어야 한다(하네스 저장소는 기존 계약을 따른다).
  if (out.sources.integration === "policy-file") {
    const unguarded = Object.keys(out.integration.repos).filter((r) => r !== HARNESS_REPO && !out.pathGuard.repos[r]);
    if (unguarded.length > 0) {
      out.integration = FAILSAFE_INTEGRATION_BASES;
      out.sources.integration = "failsafe";
      out.warnings.push(`integration_path_guard: ${unguarded.join(", ")} 의 경로 허용 목록이 없어 통합 브랜치를 fail-safe 기준으로 줄입니다`);
    }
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
      out.reviewMode = Object.freeze({ default: "required", repos: Object.freeze({}), checkApps: Object.freeze([]) });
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
export function isIntegrationBase(repo, base, branchPolicy = null) {
  if (typeof repo !== "string" || typeof base !== "string") return false;
  if (isPromotionBranchName(base) && !baselineAllows(repo, base)) return false;
  const bp = branchPolicy ?? loadActiveBranchPolicy();
  const allowed = Object.hasOwn(bp.integration.repos, repo) ? bp.integration.repos[repo] : bp.integration.default;
  return allowed.includes(base);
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

// 파일 목록 텍스트("이름\t이전이름" 줄)를 PR 의 changed_files 개수와 대조한다. 이전 경로(rename)도 검사 목록에 넣는다.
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
export function buildPrMergeFacts({ detailBefore, detailAfter, mainTipSha, compareStatus, filesText }) {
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
    files,
  };
}

// GitHub 읽기 API 만 호출한다(PR 상세 → main 끝 → 비교 → 파일 목록 → PR 상세 재확인). 하나라도 실패하면 null.
export function prMergeFacts(repo, pr, cwd, processEnv = process.env) {
  const gh = (args) => execFileSync("gh", ["api", ...args], {
    cwd, env: processEnv, encoding: "utf8", timeout: GIT_TIMEOUT_MS * 3, stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    const before = JSON.parse(gh([`repos/${repo}/pulls/${pr}`]));
    const mainTipSha = gh([`repos/${repo}/git/ref/heads/main`, "--jq", ".object.sha"]).trim();
    const compareStatus = gh([`repos/${repo}/compare/${before.base.sha}...${before.head.sha}`, "--jq", ".status"]).trim();
    const filesText = gh([`repos/${repo}/pulls/${pr}/files`, "--paginate", "--jq", ".[] | [.filename, (.previous_filename // \"\")] | @tsv"]);
    const after = JSON.parse(gh([`repos/${repo}/pulls/${pr}`]));
    const facts = buildPrMergeFacts({ detailBefore: before, detailAfter: after, mainTipSha, compareStatus, filesText });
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

// 경로 허용 목록 판정. 목록이 없는 저장소는 null(검사 없음). 파일 목록이 없거나 비었으면 확인 불가(거부). 목록 밖 파일이 있으면 사유.
export function globMatches(glob, file) {
  return globToRe(glob).test(file);
}
export function pathGuardProblem(repo, files, branchPolicy) {
  const spec = branchPolicy?.pathGuard?.repos?.[repo];
  if (!spec) return null;
  if (!Array.isArray(files) || files.length === 0) return "변경 파일 목록을 확인하지 못해 경로 허용 목록을 판정할 수 없습니다(Owner 확인 대상)";
  const outside = files.filter((f) => !spec.allowGlobs.some((g) => globMatches(g, f)));
  return outside.length > 0 ? `허용 경로 밖 파일이 있어 Owner 확인 대상입니다(${outside.slice(0, 3).join(", ")})` : null;
}

// base..head 사이 바뀐 파일 목록. git 이 없거나 SHA 를 찾지 못하면 null(호출자는 fail-closed 로 처리한다).
export function changedPathsBetween(cwd, base, head) {
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) return null;
  try {
    const out = execFileSync("git", ["-c", "core.quotePath=false", "-c", "diff.relative=false", "diff", "--no-relative", "--no-renames", "--name-only", "-z", base, head], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv(),
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

// 통합 브랜치 병합 거부 문구(Owner 확인 대상). main 승격·비통합 브랜치 병합에 쓴다.
export const OWNER_CONFIRM_BASE_MESSAGE = "main 승격·비통합 브랜치 병합은 Owner 확인 대상(AI 병합 금지)";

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
    if (delta.boundary_path_keywords.some((k) => lower.includes(k))) return true;
  }
  return false;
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

// 페이지마다 목록을 읽는다(읽기 전용 GitHub API). 실패하면 throw 하고 호출자가 거부한다.
function listPaged(endpoint, cwd, env) {
  const rows = [];
  for (let page = 1; page <= 100; page++) {
    const sep = endpoint.includes("?") ? "&" : "?";
    const text = execFileSync("gh", ["api", `${endpoint}${sep}per_page=100&page=${page}`], {
      cwd, env, encoding: "utf8", timeout: GIT_TIMEOUT_MS * 3, stdio: ["ignore", "pipe", "ignore"],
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
// 검수 모드 required 의 유효한 검수 증거는 GitHub 서버 사실 두 가지뿐이다(PR 코멘트·작성자 기록은 증거가 아니다).
//  (a) PR 리뷰: 리뷰어별 최신 확정 리뷰(APPROVED·CHANGES_REQUESTED·DISMISSED)가 APPROVED 이고 commit_id 가 병합 HEAD 와 같으며,
//      리뷰어 login 이 PR 작성자 login 과 다르다. 같은 리뷰어가 나중에 CHANGES_REQUESTED 나 DISMISSED 를 남기면 그 리뷰어는 승인하지 않은 것이다.
//  (b) 허용 목록(review.required_check_apps, 항목 {app_slug, app_id, check_name})과 정확히 맞는 App check-run 이 같은 HEAD 에서 completed·success.
//      기본 목록은 비어 있으므로 기본 상태에서는 (b) 가 통과하지 않는다.
export function listCheckRuns(repo, sha, cwd, env = process.env) {
  const rows = [];
  for (let page = 1; page <= 100; page++) {
    const text = execFileSync("gh", ["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`], {
      cwd, env, encoding: "utf8", timeout: GIT_TIMEOUT_MS * 3, stdio: ["ignore", "pipe", "ignore"],
    });
    const body = JSON.parse(text);
    const batch = body?.check_runs;
    if (!Array.isArray(batch)) throw new Error("check-runs 응답 형식 오류");
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
  throw new Error("check-runs 페이지 상한 초과");
}

// 리뷰어별 최신 확정 리뷰만 본다(COMMENTED 는 승인·반려를 바꾸지 않으므로 무시한다). API 응답은 시간순이다.
export function latestDeterminateReviews(reviews) {
  const latest = new Map();
  for (const r of reviews) {
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r?.state)) continue;
    const login = typeof r?.user?.login === "string" ? r.user.login.toLowerCase() : null;
    if (!login) continue;
    latest.set(login, r);
  }
  return latest;
}

// REQUIRED 의 App 증거 판정. 허용 목록 항목 하나와 check-run 하나가 모두 맞아야 한다.
//  (a) app.slug 와 app.id 가 항목과 같다  (b) name 이 check_name 과 정확히 같다  (c) head_sha 가 병합 HEAD 전체 SHA 와 같다
//  (d) status=completed 이고 conclusion=success 다(neutral·skipped·action_required 거부)  (e) 허용 목록 형식은 parseReviewMode 가 이미 검증했다.
// 같은 (app, check_name, sha) 의 run 이 여럿이면 id 가 가장 큰 최신 run 만 본다. 최신 run 이 success 가 아니면 거부한다.
// RPL-541 AI 검수(Advisory) 결과는 여기로 들어오지 않는다. 허용 목록에 명시한 App·check 이름만 인정한다.
export function appCheckPasses(runs, allowList, sha) {
  if (!Array.isArray(runs) || !Array.isArray(allowList) || allowList.length === 0) return false;
  return allowList.some((item) => {
    const matched = runs.filter((c) => c?.app?.slug === item.app_slug && c?.app?.id === item.app_id
      && c?.name === item.check_name && c?.head_sha === sha);
    if (matched.length === 0) return false;
    const latest = matched.reduce((a, b) => ((b?.id ?? 0) > (a?.id ?? 0) ? b : a));
    return latest.status === "completed" && latest.conclusion === "success";
  });
}

// REQUIRED 는 "GitHub 코드 리뷰 필수"다. "AI 독립 검수 필수"가 아니다.
// 아래 GitHub APPROVED 는 PR 작성자가 아닌 사람이 같은 HEAD 를 승인했다는 사실일 뿐, AI 독립 검수를 실제로 했다는 증명이 아니다.
export function requiredReviewProblem({ repo, pr, sha, prAuthor, branchPolicy, cwd = process.cwd(), env = process.env, listReviews, listCheckRunsFn }) {
  if (reviewModeFor(branchPolicy, repo) !== "required") return null;
  const author = typeof prAuthor === "string" ? prAuthor.toLowerCase() : null;
  if (!author) return "PR 작성자를 GitHub 에서 확인하지 못해 독립 검수 주체를 판정할 수 없어 거부합니다(fail-closed)";
  let reviews;
  try {
    reviews = listReviews ? listReviews() : listPrReviews(repo, pr, cwd, env);
  } catch (e) {
    return `검수 결과(PR 리뷰)를 GitHub 에서 읽지 못해 거부합니다(fail-closed, 다시 실행): ${e.message}`;
  }
  if (!Array.isArray(reviews)) return "검수 결과(PR 리뷰) 응답 형식이 맞지 않아 거부합니다(fail-closed)";
  for (const [login, r] of latestDeterminateReviews(reviews)) {
    if (r.state === "APPROVED" && r.commit_id === sha && login !== author) return null;
  }
  let runs;
  try {
    runs = listCheckRunsFn ? listCheckRunsFn() : listCheckRuns(repo, sha, cwd, env);
  } catch (e) {
    return `검수 결과(check-run)를 GitHub 에서 읽지 못해 거부합니다(fail-closed, 다시 실행): ${e.message}`;
  }
  if (appCheckPasses(runs, branchPolicy?.reviewMode?.checkApps ?? [], sha)) return null;
  return `${REVIEW_REQUIRED_MESSAGE}. PR #${pr} HEAD ${sha.slice(0, 12)}에 PR 작성자와 다른 검수자의 APPROVED(같은 HEAD) 또는 허용된 App 의 success check-run 이 없습니다`;
}

// 병합 경계 판정 한 번. 통과면 { ok: true }, 거부면 { ok: false, stopped_reason, message }.
// 호출자(훅·pr-finish)는 facts 를 병합 직전에 한 번 읽어 넘긴다. facts 가 null 이면 거부한다(fail-closed).
export function verifyMergeBoundary({ repo, pr, sha, base, baseSha, branchPolicy, facts, policy, cwd = process.cwd(), env = process.env, listReviews, listCheckRunsFn }) {
  const refused = (message) => ({ ok: false, stopped_reason: BOUNDARY_REASON.refused, message });
  try {
    if (!isValidRepo(repo)) return refused("저장소 이름이 올바르지 않습니다");
    if (!SHA_RE.test(sha ?? "")) return refused("검사 대상 SHA 가 40자리 hex 가 아닙니다");
    if (!isIntegrationBase(repo, base, branchPolicy)) return refused(`${OWNER_CONFIRM_BASE_MESSAGE}(base: ${base ?? "알 수 없음"})`);
    if (!facts || typeof facts !== "object") return refused("PR 사실을 GitHub 에서 확인하지 못해 거부합니다(fail-closed)");
    if (facts.headSha !== sha) return refused("PR HEAD 가 검사 대상 SHA 와 다릅니다");
    if (facts.baseRef !== base) return refused("PR base 이름이 검사 대상과 다릅니다");
    if (typeof baseSha !== "string" || facts.baseSha !== baseSha) return refused("PR Base SHA 가 검사 대상 Base SHA 와 다르거나 확인되지 않았습니다");
    const pathProblem = pathGuardProblem(repo, facts.files, branchPolicy);
    if (pathProblem) return refused(pathProblem);
    const pol = policy ?? loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "base-ref" });
    // Owner 확인 경로가 바뀐 PR 은 Owner 승인 병합이 켜진 저장소에서만, 같은 HEAD 의 신뢰 Owner APPROVED 가 있어야 한다.
    const ownerPaths = facts.files.filter((f) => isOwnerConfirmPath(f, pol));
    if (ownerPaths.length > 0) {
      if (!ownerApprovalEnabled(branchPolicy, repo)) {
        return refused(`Owner 확인 경로(${ownerPaths.slice(0, 3).join(", ")})가 바뀌었지만 이 저장소의 Owner 승인 병합이 꺼져 있거나 정책 형식이 맞지 않아 AI 병합을 거부합니다. Owner 가 직접 처리하세요(fail-closed)`);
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
    const reviewProblem = requiredReviewProblem({ repo, pr, sha, prAuthor: facts.prAuthor ?? null, branchPolicy, cwd, env, listReviews, listCheckRunsFn });
    if (reviewProblem) return refused(reviewProblem);
    return { ok: true, stopped_reason: null, message: null };
  } catch (e) {
    return refused(`병합 경계 판정 중 오류(fail-closed): ${e.message}`);
  }
}
