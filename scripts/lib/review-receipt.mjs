// RPL-366: 독립 검수 영수증(review receipt) 기록·검증 모듈.
// 병합 직전에 "등급에 맞는 독립 검수를 같은 HEAD에서 받았다"는 기록이 있는지 확인한다.
//
// 한계(정직하게): 영수증은 사용자 로컬 파일이라 서명이 없다. 같은 머신의 AI가 위조할 수 있다.
// 보안 경계가 아니라 "깜빡 방지" 장치다. 기본 거부(fail-closed) 방향으로만 판정한다.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveUserLocalStateRoot } from "./user-local-state.mjs";
import { agentBindingProblem, claudeProjectsRoot } from "./review-receipt-agent-binding.mjs";
import { loadExecutionPolicy, resolveReviewGrade, REVIEW_GRADES, EFFORT_LEVELS } from "./model-policy.mjs";
// RPL-366: 보호 규칙 파일 목록은 병합 Owner 승인 검사기가 정본이다. 이 모듈을 가져와도 부작용은 없다(main 가드만 실행).
import { PROTECTED_PATHS, evaluateApproval } from "../ci/check-rules-snapshot-approval.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_POLICY_PATH = path.resolve(HERE, "..", "..", "config", "review-policy.json");
export const RECEIPT_DIRECTORY = "review-receipts";
export const REQUIRED_VERDICT = "MERGE_READY";
// RPL-395: 등급 서열(낮은 → 높은). 영수증 등급은 이 중 하나여야 하고, 검수자는 같은 등급 이상이어야 한다.
export const GRADE_ORDER = REVIEW_GRADES;
export const REVIEWER_PROVIDERS = Object.freeze(["codex", "claude"]);
// RPL-511 (Owner 2026-12-11 P0): 외부 검수(예: GPT) 판정을 Owner 확인과 함께 기록하는 출처. 내부 provider 목록(REVIEWER_PROVIDERS)과 분리한다.
// 외부 검수를 허용할 등급은 config/review-policy.json 의 external_review.allowed_grades 가 정한다(병합 판정은 base-ref 에서 읽는다). 키가 없거나 깨지면 외부 검수는 거부한다(fail-closed).
// 정책이 high·gate·expert 를 적어도 코드 상한(ADVISORY_CEILING)을 넘지 못한다. 모델·강도는 관측한 적이 없으므로 항상 UNKNOWN 이다.
// verdict_text_sha256 은 "기록 무결성"(기록 뒤 원문이 바뀌지 않았는지)용이지 신원 인증이 아니다. 판정자가 누구인지는 owner_confirmation 이 근거이며 서명이 아니다.
export const EXTERNAL_PROVIDER = "external";
export const RECEIPT_PROVIDERS = Object.freeze([...REVIEWER_PROVIDERS, EXTERNAL_PROVIDER]);
export const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const nonEmptyString = (v) => typeof v === "string" && v.trim() !== "";
// RPL-421: 영수증 provider(claude|codex)와 비공개 정책 review_grades 의 provider(anthropic|openai)는 이름 체계가 다르다.
// 이 매핑은 비공개 정책 조회 직전(reviewerCovers)에만 쓴다. 목록에 없는 provider 는 null 이 되어 거부된다.
const RECEIPT_TO_POLICY_PROVIDER = Object.freeze({ claude: "anthropic", codex: "openai" });
export function policyProviderOf(receiptProvider) {
  return Object.prototype.hasOwnProperty.call(RECEIPT_TO_POLICY_PROVIDER, receiptProvider) ? RECEIPT_TO_POLICY_PROVIDER[receiptProvider] : null;
}
// RPL-395 Delta: 영수증 종류. 없으면 full(하위 호환). delta 는 이전 full 영수증 위에서만 인정한다.
export const REVIEW_KINDS = Object.freeze(["full", "delta"]);
// delta 의 기준이 되는 full 영수증 판정. CHANGES_REQUIRED 도 허용한다(delta 가 그 지적을 닫는 경우).
const BASE_VERDICTS = ["MERGE_READY", "CHANGES_REQUIRED"];
// 영수증에 provider가 없는 기존 영수증은 Claude로 본다(하위 호환).
const DEFAULT_PROVIDER = "claude";
// legacy(DEC-077) 판정은 Claude 모델 이름 서열만 안다. HIGH·EXPERT 는 비공개 review_grades 없이는 인정하지 않는다.
const LEGACY_GRADES = ["low", "standard", "gate"];
const GIT_TIMEOUT_MS = 5000;
// RPL-460: 강도 증거. 요청한 강도(reviewer_effort_requested)와 런타임이 실제로 확인한 강도(reviewer_effort_effective)를 나눠 쓴다.
// effective 가 UNKNOWN 이면 어떤 강도로도 간주하지 않는다. effective 값은 evidence 가 runtime_observed 일 때만 인정한다.
// 주의: CLI 는 관측을 스스로 증명하지 못한다(호출자가 --reviewer-effort-effective 로 관측값을 넘길 뿐이다).
export const EFFORT_UNKNOWN = "UNKNOWN";
// RPL-495: 저장소별 통합 브랜치로 가는 low 등급 PR 만 강도 미확인(UNKNOWN) 영수증을 허용한다(Owner 결정 2026-12-09: dev 만 완화).
// 목록에 없는 저장소는 dev 만 허용한다. oh-my-ai 는 dev 가 없어 master 만 허용한다. 다른 저장소의 master(승격)는 허용하지 않는다.
// gate 등급·main 승격·repo 를 모르는 경우는 거부한다. 고정 HEAD MERGE_READY·필수 체크·rebase·SHA 고정은 그대로 요구한다.
export const UNKNOWN_ALLOW_LABEL = "dev+low";
// RPL-511 (Owner 2026-12-10, Jira 코멘트 11409): 등급별 강도 증거 모드. ADVISORY 는 강도 미확인(UNKNOWN)을 경고와 함께 허용한다.
// STRICT 는 강도 미확인을 차단한다. 기본은 STRICT 이고, low 만 기존 RPL-495 동작을 유지하려고 ADVISORY 다.
// ADVISORY 는 독립 검수 생략이 아니다. 고정 HEAD MERGE_READY·요청 모델·강도 정책·필수 CI·rebase·SHA 고정은 그대로 요구한다.
export const EVIDENCE_MODES = Object.freeze(["ADVISORY", "STRICT"]);
// 코드 상한: ADVISORY 를 줄 수 있는 등급. 정책 파일이 high·gate 를 ADVISORY 로 바꿔도 무시한다(정책으로 넓히지 못하게 한다).
export const ADVISORY_CEILING = Object.freeze(["low", "standard"]);
// RPL-366: 외부 검수로 인정할 수 있는 등급 상한. gate 는 gateExternalProblem 의 조건(저장소 목록·dev 한정·경계 밖 파일)을 모두 맞춰야 인정한다.
export const EXTERNAL_GRADE_CEILING = Object.freeze(["low", "standard", "gate"]);
// RPL-366: gate 외부 검수를 인정하는 base 브랜치(정확히 이 이름만). main·master 는 gate 외부 검수로 열지 않는다.
export const GATE_EXTERNAL_BASE = "dev";
export const GATE_EXTERNAL_VIA = "external+gate(dev)";
export const GATE_EXTERNAL_WARNING = "경고: gate 등급 외부 검수는 dev 대상 PR 에서만 인정합니다. 검수 강도는 확인하지 못해(UNKNOWN) 근거로 쓰지 않았습니다";
// RPL-366: gate 외부 검수에서 Owner 확인 경로로 남기는 신뢰 루트(보수적 기본값). Owner 결정이 나면 이 상수만 바꾼다.
export const GATE_OWNER_TRUST_ROOTS = Object.freeze([
  "scripts/review-receipt*.mjs",
  "scripts/lib/review-receipt*.mjs",
  "config/review-policy.json",
  "scripts/ci/**",
  ".github/workflows/**",
  "hooks/**",
]);
// RPL-540 D1: 검수 기록 테스트는 신뢰 루트 테스트다. 정책 키로 풀 수 없는 코드 고정 목록이며 항상 Owner 확인이다.
// (이전에는 이 파일들이 Owner 확인 글롭에 없어 Owner 확인 대상이 아니었다. 이 변경에서 보호를 명시한다.)
export const GATE_OWNER_TRUST_TESTS = Object.freeze(["scripts/test-review-receipt*.mjs"]);
// RPL-540 D1: 일반 가드 테스트 제외(owner_confirm_test_globs)에서도 빼는 보호 테스트 목록(코드 고정).
const OWNER_TEST_GLOB_DENY = Object.freeze(["scripts/test-git-rules-contract.mjs", ...GATE_OWNER_TRUST_TESTS]);
export const FALLBACK_EVIDENCE_MODE = Object.freeze({ default: "STRICT", grades: Object.freeze({ low: "ADVISORY" }) });
// 판정 세 갈래 라벨(결과 evidence 필드): observed(관측 강도로 판정), policy-proof(관측 강도 + 비공개 정책 대조),
// unknown-advisory(강도 미확인, ADVISORY 허용, 경고 1회), unknown-no-condition(강도 조건 없는 등급이라 UNKNOWN 무관).
// RPL-544 P2: requestedEligible = 관측 강도는 UNKNOWN 이지만 요청 모델·강도가 정책에 맞아 적격으로 판정했다(관측 증거 아님).
export const EVIDENCE_PATH = Object.freeze({ observed: "observed", policyProof: "policy-proof", unknownAdvisory: "unknown-advisory", unknownNoCondition: "unknown-no-condition", requestedEligible: "requested-eligible" });
export function advisoryVia(grade) {
  return grade === "low" ? UNKNOWN_ALLOW_LABEL : `ADVISORY+${grade}`;
}
// RPL-544 P2 + RPL-511: 통합 브랜치 대상 high·gate·expert 가 요청 강도 적격으로만 통과했을 때의 경고(병합은 막지 않는다).
export const REQUESTED_INTEGRATION_WARNING = "경고: 요청 강도로만 적격을 확인했습니다(실행 강도 UNKNOWN). 통합 브랜치 대상 high·gate 는 실행 강도를 런타임에서 확인해 기록하세요";
export function advisoryWarning(grade) {
  return `경고: ${grade} 등급 영수증의 검수 강도를 확인하지 못해(UNKNOWN) ADVISORY 로 허용했습니다. 실행 강도를 런타임에서 확인해 기록하세요`;
}
// RPL-511: 비공개 정책에 없는 검수 모델(미등록·식별 불가)을 ADVISORY 로 허용할 때의 경고.
export function unregisteredWarning(grade, provider, model) {
  return `경고: ${grade} 등급 영수증의 검수 모델 ${provider}/${model} 을(를) 비공개 정책에서 찾지 못해 ADVISORY 로 허용했습니다(RPL-511). 모델 이름을 정식 ID 로 기록하세요`;
}
// RPL-511: 통합 브랜치·병합 방식은 config/review-policy.json 의 조직 정책 값이다. 키가 없거나 형식이 틀리면 아래 기본값(코드)으로 돌아간다.
// 기본값은 정책 파일이 없을 때의 동작과 같다. 기본값도 안전 계약을 어기지 않는다(main 은 통합 브랜치가 될 수 없다).
// RPL-264: oh-my-ai 도 dev 를 통합 브랜치로 인정한다(master 유지, main 불가). 정책 파일이 없을 때의 기본값이다.
export const FALLBACK_INTEGRATION_BASES = Object.freeze({
  default: Object.freeze(["dev"]),
  repos: Object.freeze({ "ranikun-labs/oh-my-ai": Object.freeze(["master", "dev"]) }),
});
// RPL-264 fail-closed: 신뢰 기준(origin/dev 의 정책)을 읽지 못하거나 형식이 깨졌을 때 쓰는 기준이다. dev 전환 전의 기준과 같다(oh-my-ai 는 master 만).
export const FAILSAFE_INTEGRATION_BASES = Object.freeze({
  default: Object.freeze(["dev"]),
  repos: Object.freeze({ "ranikun-labs/oh-my-ai": Object.freeze(["master"]) }),
});
export const FALLBACK_MERGE_METHOD = "rebase";
// 통합 브랜치 병합 방식은 코드 고정 계약(S)이다. rebase 만 허용한다(RPL-495 Owner: 커밋 단위 이력 보존).
// 정책 파일이 squash·merge 나 오타를 주면 더 넓은 권한이 되지 않도록 경고하고 rebase 로 처리한다.
export const MERGE_METHODS = Object.freeze(["rebase"]);
// 승격 대상 이름(main·master·release*·prod*·production*). 정책 파일은 이런 이름을 통합 브랜치로 추가할 수 없다.
// 예외: 기준 표(FALLBACK_INTEGRATION_BASES)에 그 저장소가 이미 들어 있는 이름만 허용한다(oh-my-ai 의 master, 기존 계약).
const PROMOTION_NAME_RE = /^(main|master)$|^(release|prod)/i;
export function isPromotionBranchName(name) {
  return typeof name === "string" && PROMOTION_NAME_RE.test(name);
}
// 기준 표가 그 저장소에 그 이름을 이미 허용하는지(코드 고정 계약). 정책 파일로는 늘릴 수 없다.
function baselineAllows(repo, name) {
  return typeof repo === "string" && Object.hasOwn(FALLBACK_INTEGRATION_BASES.repos, repo) && FALLBACK_INTEGRATION_BASES.repos[repo].includes(name);
}
const BRANCH_NAME_RE = /^[A-Za-z0-9._\/-]+$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// 신뢰 기준 브랜치: 정책 파일은 이 브랜치의 버전을 기준으로 읽는다(PR head 의 수정본을 쓰지 않는다).
export const BASE_REF = "origin/dev";
// RPL-366 M01 후속: 조회는 완전한 이름으로 한다. 축약 이름(origin/dev)은 동명 태그가 있으면 태그가 먼저 잡힌다.
export const BASE_REF_FULL = "refs/remotes/origin/dev";
// 정확한 ref 의 SHA(없으면 null). show-ref --verify 는 축약·DWIM 해석을 하지 않는다(태그 이름으로 대체되지 않는다).
export function exactRefSha(cwd, ref) {
  try {
    const sha = execFileSync("git", ["-C", cwd, "show-ref", "--verify", "--hash", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() }).trim();
    return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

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

// RPL-526: integration_path_guard. 저장소별로 통합 브랜치 병합의 변경 파일이 모두 allow_globs 안에 있어야 한다(목록 밖 파일 = Owner 확인).
// 목록에 없는 저장소는 기존 계약 그대로다. 형식이 깨지면 호출자가 통합 브랜치를 fail-safe 기준으로 줄인다.
// RPL-526 B: owner_approval.repos.<저장소>.logins 는 Owner GitHub 로그인 배열이다. 빈 배열이면 그 저장소는 Owner 승인 병합이 꺼져 있다.
// 형식이 틀리면 error 를 돌려주고 호출자는 Owner 승인 병합을 끈다(fail-closed).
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

// 정책 파일에서 통합 브랜치·병합 방식을 읽는다. 파일이 없으면 기본값(경고 없음). 형식 오류는 경고를 붙이고 그 키만 기본값으로 둔다.
// 반환: { integration: {default, repos}, mergeMethod, sources: {integration, mergeMethod} (policy-file|default), path, warnings }.
// trust: "base-ref" 는 origin/dev 의 버전을 읽는다(병합 판정용 신뢰 출처). "file" 은 작업 트리 파일을 읽는다(테스트·진단용).
export function loadBranchPolicy(policyPath = DEFAULT_POLICY_PATH, { trust = "file", snapshot } = {}) {
  const out = {
    integration: FALLBACK_INTEGRATION_BASES,
    mergeMethod: FALLBACK_MERGE_METHOD,
    pathGuard: Object.freeze({ repos: Object.freeze({}) }),
    // RPL-526 B: 저장소별 Owner 승인 로그인. 기본은 비어 있음(꺼짐). 활성화는 정책 파일에서만 한다.
    ownerApproval: Object.freeze({ repos: Object.freeze({}) }),
    sources: { integration: "default", mergeMethod: "default", evidenceMode: "default" },
    evidenceMode: FALLBACK_EVIDENCE_MODE,
    // RPL-511: 외부 검수 허용 등급. 기본은 빈 목록(거부). 정책 파일이 명시해야 열린다.
    externalReview: Object.freeze({ allowedGrades: Object.freeze([]) }),
    path: policyPath,
    trust: trust === "base-ref" ? BASE_REF : "file",
    warnings: [],
  };
  // RPL-264: 신뢰 기준을 못 읽으면 통합 브랜치 목록을 fail-closed 기준으로 낮춘다(dev 를 열지 않는다).
  const failSafe = () => {
    if (trust === "base-ref") {
      out.integration = FAILSAFE_INTEGRATION_BASES;
      out.sources.integration = "failsafe";
    }
  };
  let text;
  try {
    if (trust === "base-ref") {
      // RPL-366 R3 B: 같은 하네스 스냅샷(고정 SHA)에서 읽는다. 저장소 경로·ref 확인·환경 격리는 harnessSnapshot 이 한다.
      text = readHarnessFileAt(snapshot ?? harnessSnapshot(policyPath));
    } else {
      text = fs.readFileSync(policyPath, "utf8");
    }
  } catch (e) {
    // 작업 트리 파일이 없으면 기본값(경고 없음). 신뢰 기준을 못 읽으면 기본값으로 두고 경고한다(fail-closed: 기준 표보다 넓히지 않는다).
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
    }
    else {
      out.integration = parsed.value;
      out.sources.integration = "policy-file";
    }
  }
  // RPL-526: 경로 허용 목록이 깨졌으면 통합 브랜치를 fail-safe 기준으로 줄인다(trust 와 무관하게 넓히지 않는다).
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
  // RPL-526 R2(M-01): 정책에 명시한 저장소의 통합 브랜치는 경로 허용 목록이 반드시 있어야 한다. 없으면 fail-closed 로 통합 브랜치를 줄인다.
  // 목록이 없는 저장소가 열려 있는 상태를 만들지 않는다(oh-my-ai 는 하네스 저장소라 목록 없이도 기존 계약을 따른다).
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
  // RPL-511: evidence_mode 는 등급별 ADVISORY/STRICT 다. 값이 틀리면 그 키만 기본값(STRICT, low 는 ADVISORY)으로 둔다.
  // 코드 상한(ADVISORY_CEILING) 밖의 등급을 ADVISORY 로 주면 무시하고 경고한다(정책으로 넓히지 않는다).
  if (raw?.evidence_mode !== undefined) {
    const em = raw.evidence_mode;
    if (!em || typeof em !== "object" || Array.isArray(em) || !em.grades || typeof em.grades !== "object" || Array.isArray(em.grades)) {
      out.warnings.push("evidence_mode 는 {grades:{등급:ADVISORY|STRICT}} 객체여야 합니다 → 기본값 사용");
    } else {
      const grades = { ...FALLBACK_EVIDENCE_MODE.grades };
      let ok = true;
      for (const [g, m] of Object.entries(em.grades)) {
        if (!EVIDENCE_MODES.includes(m) || !GRADE_ORDER.includes(g)) {
          out.warnings.push(`evidence_mode.grades.${g}: ${JSON.stringify(m)}은(는) 허용되지 않습니다 → STRICT 사용`);
          grades[g] = "STRICT";
          ok = false;
        } else if (m === "ADVISORY" && !ADVISORY_CEILING.includes(g)) {
          out.warnings.push(`evidence_mode.grades.${g}: ADVISORY는 ${g} 등급에 줄 수 없습니다(상한: ${ADVISORY_CEILING.join("|")}) → STRICT 사용`);
          grades[g] = "STRICT";
          ok = false;
        } else {
          grades[g] = m;
        }
      }
      out.evidenceMode = Object.freeze({ default: "STRICT", grades: Object.freeze(grades) });
      out.sources.evidenceMode = ok ? "policy-file" : "policy-file-partial";
    }
  }
  // RPL-511: external_review.allowed_grades. 등급 이름 배열만 받고 ADVISORY 상한 밖 등급은 버린다. 형식이 틀리면 전부 거부(빈 목록).
  // RPL-366: gate 외부 검수는 gate_repos(저장소 이름 배열)에 있는 저장소에서만 연다. 형식이 틀리면 빈 목록(fail-closed).
  if (raw?.external_review !== undefined) {
    const ag = raw.external_review?.allowed_grades;
    const gr = raw.external_review?.gate_repos;
    if (!Array.isArray(ag) || ag.some((g) => typeof g !== "string" || !GRADE_ORDER.includes(g))) {
      out.warnings.push("external_review.allowed_grades 는 등급 이름 배열이어야 합니다 → 외부 검수 거부");
    } else {
      const kept = ag.filter((g) => EXTERNAL_GRADE_CEILING.includes(g));
      if (kept.length !== ag.length) out.warnings.push(`external_review.allowed_grades: ${EXTERNAL_GRADE_CEILING.join("|")} 밖의 등급은 무시합니다`);
      const repos = gr === undefined ? [] : Array.isArray(gr) && gr.every((r) => typeof r === "string" && isValidRepo(r)) ? gr : [];
      if (gr !== undefined && (!Array.isArray(gr) || repos.length !== gr.length)) out.warnings.push("external_review.gate_repos 는 owner/repo 이름 배열이어야 합니다 → gate 외부 검수 거부");
      out.externalReview = Object.freeze({ allowedGrades: Object.freeze(kept), gateRepos: Object.freeze(repos) });
    }
  }
  // RPL-526 B(Owner 결정 11610): GATE 외부 검수의 일반 경계 파일 허용. 계약이 발효된 신뢰 정책(owner_confirm_paths 가 있는 정책)에서만 켠다.
  // 키가 없는 구버전 정책은 이 블록을 무시해 기존 경계 거부 계약을 그대로 쓴다. 형식이 틀리면 끈다(fail-closed).
  const gg = raw?.external_review?.gate_general_boundary;
  if (gg !== undefined) {
    if (!Array.isArray(raw?.delta?.owner_confirm_paths)) {
      out.warnings.push("external_review.gate_general_boundary 는 owner_confirm_paths 가 있는 정책에서만 켜집니다(fail-closed, 일반 경계 허용 꺼짐)");
    } else if (raw.delta.owner_confirm_paths.length === 0 || !raw.delta.owner_confirm_paths.every(isNonEmptyString)) {
      // RPL-526 R3(m-02): 빈 배열·문자열이 아닌 항목은 Owner 확인 경로 목록이 깨진 것이다. 일반 경계 허용을 끈다(키가 없는 구 정책은 위 계약을 그대로 쓴다).
      out.warnings.push("external_review.gate_general_boundary: owner_confirm_paths 가 비었거나 형식이 틀려 일반 경계 허용을 끕니다(fail-closed)");
    } else if (Array.isArray(gg?.repos) && gg.repos.every((r) => typeof r === "string" && isValidRepo(r)) && gg.base === GATE_EXTERNAL_BASE) {
      out.externalReview = Object.freeze({ ...out.externalReview, gateGeneralBoundary: Object.freeze({ repos: Object.freeze([...gg.repos]), base: gg.base }) });
    } else {
      out.warnings.push("external_review.gate_general_boundary 형식이 틀려 일반 경계 허용을 끕니다(fail-closed)");
    }
  }
  return out;
}

// RPL-526 B: GATE 일반 경계 허용이 이 판정에 적용되는지. 검수 등급과 PR 등급이 모두 gate, 저장소·base 가 정책 목록과 정확히 같을 때만 참이다.
// 등급 하향(low/standard 로 기록)·Delta 우회는 grade 가 gate 가 아니므로 이 허용을 받지 못한다.
export function gateGeneralBoundaryApplies(bp, repo, base, grade, prGrade) {
  const g = bp?.externalReview?.gateGeneralBoundary;
  return Boolean(g) && grade === "gate" && prGrade === "gate" && g.repos.includes(repo) && base === g.base;
}

// 등급의 강도 증거 모드. 값이 없으면 STRICT 다. 상한 밖 등급은 항상 STRICT 다.
export function evidenceModeFor(branchPolicy, grade) {
  const em = branchPolicy?.evidenceMode ?? FALLBACK_EVIDENCE_MODE;
  const m = Object.hasOwn(em.grades ?? {}, grade) ? em.grades[grade] : (em.default ?? "STRICT");
  return m === "ADVISORY" && ADVISORY_CEILING.includes(grade) ? "ADVISORY" : "STRICT";
}

// 통합 브랜치(저장소별 목록)인지. base 를 모르면(null·undefined) false 다. main 은 정책 값과 무관하게 false 다.
// branchPolicy 를 주지 않으면 기본 정책 파일을 읽는다.
// 승격 대상 이름은 기준 표가 그 저장소에 허용한 경우(oh-my-ai 의 master)에만 통과한다. 정책 값으로는 열리지 않는다.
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
// RPL-511: 강도 미확인(UNKNOWN) 허용은 등급이 ADVISORY 이고 base 가 통합 브랜치일 때만 참이다. 정책은 base 브랜치 버전을 쓴다(호출자가 넘긴 값이 없으면).
// RPL-526: UNKNOWN 완화는 Owner 결정(RPL-495, dev 한정)대로 dev 와 oh-my-ai 의 master 에서만 연다. 통합 브랜치 목록에 새 저장소가 들어와도 그 브랜치(예: platform-infra develop)로 넓어지지 않는다.
export function unknownEffortAllowedFor(repo, base, grade, branchPolicy = null) {
  const bp = branchPolicy ?? loadActiveBranchPolicy();
  const relaxedBase = base === "dev" || (repo === "ranikun-labs/oh-my-ai" && base === "master");
  return evidenceModeFor(bp, grade) === "ADVISORY" && relaxedBase && isIntegrationBase(repo, base, bp);
}

// RPL-526: 순수 동기화 PR 판정(main → 통합 브랜치, merge commit 허용 조건). 판정 입력은 GitHub 읽기 API 사실뿐이다(PR 제목·라벨은 보지 않는다).
// 하나라도 확인되지 않으면 ok=false 이고, 호출자는 일반 PR 계약(rebase·검수)을 그대로 적용한다. 검수 영수증 요구는 이 판정과 무관하게 유지된다.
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
  // 충돌 없음. 계산 전(null)이나 dirty 는 확인 불가로 거부한다.
  if (facts.mergeable !== true || facts.mergeableState === "dirty") return fail("충돌 없음을 확인하지 못함");
  // 실제로 가져올 main 커밋이 있어야 한다(identical·behind 는 동기화가 아니다).
  if (facts.compareStatus !== "ahead" && facts.compareStatus !== "diverged") return fail("가져올 main 커밋이 없거나 base 가 main 보다 앞섬");
  if (!Array.isArray(facts.files) || facts.files.length === 0 || facts.files.length >= SYNC_FILES_LIMIT) return fail("변경 파일 목록을 확인하지 못함(빈 목록 포함)");
  if (!delta || !Array.isArray(delta.boundary_paths)) return fail("경계 정책을 읽지 못함");
  // RPL-526 R2(M-03): 기존 Owner 확인 경로(보호 규칙 파일·경계 경로·신뢰 루트)를 그대로 쓴다. 새 목록을 만들지 않는다.
  // RPL-526 B: 순수 동기화는 Owner 승인 경로가 아니므로 보수적으로 경계 파일도 함께 막는다(M-03 계약 유지).
  const owner = facts.files.filter((f) => isOwnerConfirmPath(f, { delta }) || isBoundaryPath(f, delta));
  if (owner.length > 0) return fail(`Owner 확인 경로 포함(보호 규칙·경계·신뢰 루트): ${owner.slice(0, 3).join(", ")}`);
  return { ok: true, reason: "순수 동기화(main 현재 끝, 충돌 없음, Owner 확인 경로 없음)" };
}

// RPL-526 R2(M-02): 파일 목록 텍스트("이름\t이전이름" 줄)를 PR 의 changed_files 개수와 대조한다. 이전 경로(rename)도 검사 목록에 넣는다.
// 개수가 다르거나 빈 목록·빈 이름이면 null(확인 불가 → 호출자는 거부한다).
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

// RPL-526 R2(M-04): 같은 PR 상세 응답 하나에서 Base 이름·Base SHA·HEAD 를 고정한다. 파일 목록 조회 전후 상세가 다르면 null(경쟁으로 본다).
export function buildPrMergeFacts({ detailBefore, detailAfter, mainTipSha, compareStatus, filesText }) {
  const a = detailBefore;
  const b = detailAfter;
  if (!a || !b) return null;
  // RPL-526 R3(#482 M-04): 파일 목록 조회 전후로 PR 상태가 바뀌었으면(Base·HEAD·상태·병합 가능성·변경 파일 수) 사실을 버린다.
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

// RPL-526 R2: GitHub 읽기 API 만 호출한다(PR 상세 → main 끝 → 비교 → 파일 목록 → PR 상세 재확인). 하나라도 실패하면 null.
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

// RPL-526 R2(M-01): 경로 허용 목록 판정. 훅·pr-finish·CLI 가 모두 verifyReviewReceipt 를 거치므로 이 한 함수를 같이 쓴다.
// 목록이 없는 저장소는 null(검사 없음). 파일 목록이 없거나 비었으면 확인 불가(거부). 목록 밖 파일이 하나라도 있으면 사유 문자열.
export function pathGuardProblem(repo, files, branchPolicy) {
  const spec = branchPolicy?.pathGuard?.repos?.[repo];
  if (!spec) return null;
  if (!Array.isArray(files) || files.length === 0) return "변경 파일 목록을 확인하지 못해 경로 허용 목록을 판정할 수 없습니다(Owner 확인 대상)";
  const outside = files.filter((f) => !spec.allowGlobs.some((g) => globMatches(g, f)));
  return outside.length > 0 ? `허용 경로 밖 파일이 있어 Owner 확인 대상입니다(${outside.slice(0, 3).join(", ")})` : null;
}

const HARNESS_REPO = "ranikun-labs/oh-my-ai";

// RPL-526: integration_path_guard 의 allow_globs 판정에 쓰는 glob 매칭(정책 파일의 glob 문법과 같다).
export function globMatches(glob, file) {
  return globToRe(glob).test(file);
}
// RPL-495 후속: 통합 브랜치가 아닌 base(main 승격 포함)로 가는 병합은 영수증이 있어도 AI가 하지 않는다.
export const OWNER_CONFIRM_BASE_MESSAGE = "main 승격·비통합 브랜치 병합은 Owner 확인 대상(AI 병합 금지)";
// RPL-544: runtime_observed 는 Codex 실행 결과 바인딩이 있는 runner 관측만 쓴다. self_reported 는 수동 플래그(검수자 자기 신고)다.
export const EFFORT_EVIDENCE = Object.freeze(["runtime_observed", "self_reported", "requested_only"]);
const EFFORT_EVIDENCE_KEYS = ["reviewer_effort_requested", "reviewer_effort_effective", "effort_evidence"];
// 거부 사유(RECEIPT_REASON.evidence)는 검수 실패(rejected)와 구분된다. 메시지도 EVIDENCE_INSUFFICIENT 로 표시한다.
const EVIDENCE_TAG = "증거 부족(EVIDENCE_INSUFFICIENT)";

// owner/repo 각 부분은 . 또는 .. 등 점만으로 된 이름이면 안 된다(경로 이탈 방지). CLI·훅·저장 경로가 모두 이 기준을 쓴다.
export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const isValidRepo = (repo) => typeof repo === "string" && REPO_RE.test(repo) && repo.split("/").every((part) => !/^\.+$/.test(part));
const SHA_RE = /^[0-9a-f]{40}$/;
const FINDING_FIELDS = ["blocker", "major", "minor"];

// 거부 사유 코드 → pr-finish stopped_reason 으로 그대로 쓴다.
export const RECEIPT_REASON = {
  missing: "review_receipt_missing",
  invalid: "review_receipt_invalid",
  mismatch: "review_receipt_mismatch",
  rejected: "review_receipt_rejected",
  insufficient: "review_receipt_insufficient",
  // RPL-460: 강도를 런타임에서 확인하지 못했는데 그 강도가 필요한 등급이다(EVIDENCE_INSUFFICIENT).
  evidence: "review_receipt_evidence_insufficient",
  policy: "review_receipt_policy_invalid",
};

export class ReceiptError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

// 작업 트리 파일 정책(진단·테스트 전용). 외부 허용 판정의 "최신 여부"는 명시 확인 대상이 아니므로 fresh 를 true 로 둔다.
// 병합 경로(verify 기본값)는 이 함수를 쓰지 않는다. 쓰려면 policyTrust "file" 을 명시해야 한다.
export function loadReviewPolicy(policyPath = DEFAULT_POLICY_PATH) {
  let text;
  try {
    text = fs.readFileSync(policyPath, "utf8");
  } catch (e) {
    throw new ReceiptError(RECEIPT_REASON.policy, `검수 등급 정책 파일을 읽지 못했습니다: ${e.message}`);
  }
  return Object.assign(parseReviewPolicyText(text), { fresh: true, snapshotSha: null });
}

// RPL-366 R3 C: 하네스 저장소를 읽는 git 호출은 호출자 환경의 저장소 지정 변수를 모두 뺀 env 로 실행한다.
const GIT_ISOLATION_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"];
// RPL-366 F-01: 치환(replace) 객체를 끄면 ref SHA 가 가리키는 실제 내용(정책 파일·변경 파일·조상 관계)을 읽는다.
// RPL-366 F-01 재지적: 상속된 GIT_CONFIG_* 설정(개수·키·값·파라미터·전역·시스템 설정 파일)도 신뢰 경로에서 뺀다.
const GIT_CONFIG_ENV_RE = /^GIT_CONFIG(_COUNT|_KEY_\d+|_VALUE_\d+|_PARAMETERS|_GLOBAL|_SYSTEM|_NOSYSTEM)?$/;
export function isolatedGitEnv(base = process.env) {
  const env = { ...base };
  for (const k of Object.keys(env)) {
    if (GIT_ISOLATION_VARS.includes(k) || GIT_CONFIG_ENV_RE.test(k)) delete env[k];
  }
  env.GIT_NO_REPLACE_OBJECTS = "1";
  return env;
}

// RPL-366 R3 A·B: 하네스 정책의 고정 스냅샷. 하네스 저장소(policyPath 의 상위 2단계)의 신뢰 ref SHA 를 한 번만 정하고,
// 등급표·브랜치 정책을 같은 SHA 에서 읽는다. 저장소 경로가 예상과 다르면 거부한다(C).
export function harnessSnapshot(policyPath = DEFAULT_POLICY_PATH) {
  let top;
  let expectedRoot;
  try {
    expectedRoot = fs.realpathSync(path.resolve(path.dirname(policyPath), ".."));
    top = fs.realpathSync(execFileSync("git", ["-C", path.dirname(policyPath), "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() }).trim());
  } catch {
    throw new ReceiptError(RECEIPT_REASON.policy, "하네스 저장소를 확인하지 못했습니다(fail-closed)");
  }
  if (top !== expectedRoot) throw new ReceiptError(RECEIPT_REASON.policy, `하네스 저장소 경로가 예상과 다릅니다(${top} / ${expectedRoot}, fail-closed)`);
  const sha = exactRefSha(top, BASE_REF_FULL);
  if (!sha) throw new ReceiptError(RECEIPT_REASON.policy, `${BASE_REF} 이 없습니다(fail-closed). 하네스를 업데이트하세요`);
  return { top, rel: path.relative(top, policyPath).split(path.sep).join("/"), sha };
}
// 고정 스냅샷의 파일 내용. 실패는 policy 거부다.
export function readHarnessFileAt(snap) {
  try {
    return execFileSync("git", ["-C", snap.top, "show", `${snap.sha}:${snap.rel}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() });
  } catch {
    throw new ReceiptError(RECEIPT_REASON.policy, `신뢰 기준(${BASE_REF})의 파일 ${snap.rel} 을 읽지 못했습니다(fail-closed)`);
  }
}

// RPL-366 R2·R3: 하네스 정책(등급표·허용 등급·경계)은 설치된 하네스 저장소의 신뢰 ref 에서 읽는다(loadBranchPolicy 와 같은 출처).
// 대상 프로젝트의 파일·ref 는 쓰지 않는다. 신뢰 ref 가 없거나 읽지 못하면 거부(fail-closed, 작업 트리 fallback 없음).
// fresh: harnessDevSha(하네스 저장소의 실제 dev SHA, API 값)가 스냅샷 SHA 와 같을 때만 true. 외부 허용 판정은 fresh 가 아니면 거부한다.
// trust "file" 은 진단·테스트에서 작업 트리 파일을 명시할 때만 쓴다(fresh true).
export function loadReviewPolicyTrusted(policyPath = DEFAULT_POLICY_PATH, { trust = "base-ref", snapshot, harnessDevSha } = {}) {
  if (trust === "file") return loadReviewPolicy(policyPath);
  const snap = snapshot ?? harnessSnapshot(policyPath);
  const raw = parseReviewPolicyText(readHarnessFileAt(snap));
  return Object.assign(raw, { fresh: typeof harnessDevSha === "string" && harnessDevSha === snap.sha, snapshotSha: snap.sha });
}

function parseReviewPolicyText(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ReceiptError(RECEIPT_REASON.policy, `검수 등급 정책 파일을 읽지 못했습니다: ${e.message}`);
  }
  const legacy = raw?.legacy;
  const ok =
    raw?.version === 2 &&
    Array.isArray(raw.effort_order) && raw.effort_order.length > 0 &&
    raw.grades && typeof raw.grades === "object" &&
    GRADE_ORDER.every((g) => raw.grades[g] && typeof raw.grades[g] === "object") &&
    legacy && typeof legacy === "object" &&
    Array.isArray(legacy.model_order) && legacy.model_order.length > 0 &&
    legacy.grades && typeof legacy.grades === "object" &&
    LEGACY_GRADES.every((g) => legacy.grades[g] && typeof legacy.grades[g] === "object") &&
    raw.delta && typeof raw.delta === "object" &&
    Array.isArray(raw.delta.boundary_paths) && Array.isArray(raw.delta.boundary_path_keywords);
  if (!ok) throw new ReceiptError(RECEIPT_REASON.policy, "검수 등급 정책 파일 형식이 맞지 않습니다");
  return raw;
}

// 비공개 모델 정책(review_grades)을 읽는다. 활성(ACTIVE)·검증 통과·review_grades 존재일 때만 돌려주고, 아니면 null(legacy 판정).
// RPL-511: 파일이 없으면(POLICY_MISSING) legacy 로 둔다. 파일은 있는데 손상·파싱 실패·읽기 오류(POLICY_INVALID)면 throw 한다(fail-closed).
// 손상 파일을 legacy 로 넘기면 판정 기준이 조용히 낮아지므로, 정책 문제는 관측 UNKNOWN 과 구분해 차단한다.
export function loadPrivateReviewGrades(env = process.env) {
  const loaded = loadExecutionPolicy(env);
  if (loaded.status === "POLICY_INVALID") {
    throw new ReceiptError(RECEIPT_REASON.policy, "비공개 모델 정책 파일이 손상되었거나 읽을 수 없어 검수 판정을 차단합니다(fail-closed)");
  }
  if (loaded.status !== "VALID" || loaded.policy?.review_grades === undefined) return null;
  return loaded.policy;
}

// RPL-511: 비공개 정책 모델 목록에서 모델 이름(별칭 "opus" 또는 정식 ID)을 정식 ID로 찾는다.
// - exact: 정식 ID 와 같다(정규화 불필요).
// - alias: 한 토큰 별칭이 같은 provider 의 정식 ID 하나에만 대응한다. 그 ID 로 정규화한다.
// - ambiguous: 대응이 2개 이상이다. unmatched: 대응이 없다. 두 경우 모두 추측하지 않는다(UNKNOWN 근거).
// 후보에는 enabled:false 모델도 넣는다. 별칭이 금지 모델과 겹치면 blocked=true 로 돌려 우회를 막는다.
// 정규화는 "요청 모델 식별"이다. 실행 모델을 관측한 증거가 아니다.
export function resolveModelAlias(privatePolicy, policyProvider, model) {
  const models = Array.isArray(privatePolicy?.models) ? privatePolicy.models.filter((m) => m && typeof m === "object" && typeof m.id === "string" && m.provider === policyProvider) : [];
  const name = typeof model === "string" ? model : "";
  // 정식 ID 와 글자까지 같으면 exact 다(STRICT 등급은 이것만 인정한다).
  const exact = models.find((m) => m.id === name);
  if (exact) return { status: "exact", id: exact.id, blocked: exact.enabled !== true, candidates: [exact.id] };
  // RPL-511 MAJOR-01: 비교용 키는 앞뒤 공백을 자르고, 공백·_ . : / - 를 모두 - 하나로 접어 대소문자를 무시한다.
  // 그래야 " FX-HAIKU-9"·"fx haiku 9"·"FX_HAIKU_9" 가 비활성 정식 ID 의 변형으로 잡혀 차단된다(unmatched 로 빠지지 않는다).
  const key = name.trim().toLowerCase().replace(/[\s_.:/-]+/g, "-");
  // 후보 수집 (RPL-511 MAJOR-1·2): 정규화 키가 같은 정식 ID, 구분자로 나눈 한 토큰 별칭(계열 포함), 정식 ID 뒤에 구분자로 덧붙은 변형(예: 날짜 접미사).
  const hits = new Map();
  const weak = new Set();
  for (const m of models) {
    const id = m.id.trim().toLowerCase().replace(/[\s_.:/-]+/g, "-");
    const family = String(m.family ?? "").trim().toLowerCase().replace(/[\s_.:/-]+/g, "-");
    if (key === "") break;
    if (id === key) { hits.set(m.id, m); continue; }
    if (/^[a-z0-9]+$/.test(key) && (family === key || id.split("-").includes(key))) { hits.set(m.id, m); continue; }
    if (key.length > id.length && key.startsWith(`${id}-`)) { hits.set(m.id, m); weak.add(m.id); }
  }
  if (hits.size === 0) return { status: "unmatched", id: null, blocked: false, candidates: [] };
  const ids = [...hits.keys()];
  // 후보 중 하나라도 비활성이면 차단한다(닮은 이름 포함, fail-closed).
  const blocked = [...hits.values()].some((m) => m.enabled !== true);
  if (ids.length === 1 && !weak.has(ids[0])) return { status: "alias", id: ids[0], blocked, candidates: ids };
  return { status: "ambiguous", id: null, blocked, candidates: ids };
}

// RPL-511: 기록 시 모델 필드. 별칭이 정식 ID 하나로 정해질 때만 정규화하고, 아니면 입력값을 그대로 두고 UNKNOWN 근거를 남긴다.
// 이 값은 요청 식별일 뿐이다. 실행 모델 관측 필드(effective 강도 등)는 건드리지 않는다.
export function recordModelFields(provider, model, privatePolicy) {
  const policyProvider = policyProviderOf(provider);
  if (privatePolicy === null || policyProvider === null) {
    return { reviewer_model: model, resolution: privatePolicy === null ? "NO_POLICY" : "UNKNOWN_PROVIDER" };
  }
  const a = resolveModelAlias(privatePolicy, policyProvider, model);
  if (a.status === "alias") return { reviewer_model: a.id, resolution: "ALIAS" };
  if (a.status === "exact") return { reviewer_model: model, resolution: "EXACT" };
  if (a.status === "ambiguous") return { reviewer_model: model, resolution: "UNKNOWN_AMBIGUOUS" };
  return { reviewer_model: model, resolution: "UNKNOWN_UNMATCHED" };
}

// RPL-511: 정책에 그 provider 의 정식 모델 ID 가 등록되어 있는지.
function isRegisteredModel(privatePolicy, policyProvider, id) {
  const models = Array.isArray(privatePolicy?.models) ? privatePolicy.models : [];
  return models.some((m) => m && m.provider === policyProvider && m.id === id);
}

// 모델 이름(예: "opus", "claude-opus-4")에서 계열을 찾아 서열 번호를 돌려준다. 못 찾으면 -1. legacy 판정 전용.
// RPL-471: 계열 단어는 구분자(공백 - _ . : /)로 나눈 토큰이 정확히 일치할 때만 본다(부분 문자열 금지).
// 공식 형태만 인정한다: 이름이 계열 단어 하나("opus")이거나, 첫 토큰이 claude 이고 계열 토큰이 정확히 하나("claude-opus-4").
// 임의 접두어 + 계열 단어("fake-opus"), 계열 단어 둘 이상(모호)은 -1 로 차단한다(fail-closed).
export function modelRank(policy, model) {
  if (typeof model !== "string") return -1;
  const tokens = model.toLowerCase().split(/[\s\-_.:/]+/).filter((t) => t !== "");
  const families = policy.legacy.model_order;
  const hits = families.filter((f) => tokens.includes(f));
  if (hits.length !== 1) return -1;
  if (!(tokens.length === 1 || tokens[0] === "claude")) return -1;
  return families.indexOf(hits[0]);
}

export function effortRank(policy, effort) {
  if (typeof effort !== "string") return -1;
  return policy.effort_order.indexOf(effort.toLowerCase());
}

// RPL-460: 영수증의 강도 세 값. 옛 영수증(필드 1개: reviewer_effort)은 requested=reviewer_effort, effective=UNKNOWN, evidence=requested_only 로 읽는다.
// 관측 강도(effective 값)는 evidence 가 runtime_observed 일 때만 인정한다. 그 밖에는 UNKNOWN 으로 낮춘다(fail-closed).
// RPL-544 읽기 호환(저장 파일은 다시 쓰지 않는다): 바인딩 없는 runtime_observed 는 수동 플래그로 들어온 옛 기록이므로 self_reported 로 읽는다.
//   RPL-544 P2: self_reported 는 검수자 자기 신고이므로 관측 강도(effective)로 쓰지 않는다. 등급과 무관하게 UNKNOWN 이다.
export function effortEvidenceOf(r) {
  const evidence = r.effort_evidence ?? "requested_only";
  if (evidence === "runtime_observed" && r.codex_runner_binding === undefined) return "self_reported";
  return evidence;
}
export function effortFields(r) {
  const requested = r.reviewer_effort_requested ?? r.reviewer_effort;
  const evidence = effortEvidenceOf(r);
  const declared = r.reviewer_effort_effective ?? EFFORT_UNKNOWN;
  return { requested, effective: evidence === "runtime_observed" && runnerBindingMatches(r) ? declared : EFFORT_UNKNOWN, evidence };
}

// RPL-544 R2 M-01: 재평가(replay) 전용 "요청 적격성" 판정. 관측 강도가 UNKNOWN 인 내부 기록에서, 요청 강도가 정해진 단계 값일 때만 참이다.
// 이 경로는 요청한 모델·강도가 등급 정책에 맞는지만 본다. 관측 증거가 아니며 기록의 effective·evidence 필드를 바꾸지 않는다.
// checkReceipt 는 opts.eligibilityEffort === "requested" 일 때만 이 값을 쓴다. RPL-544 P2 이후 병합 경로(verifyReviewReceipt)도 이 옵션을 넘긴다. 서버 판정(skipReviewerPolicy)은 넘기지 않는다.
export function requestedEligibilityApplies(r) {
  if (!r || typeof r !== "object" || r.reviewer_provider === EXTERNAL_PROVIDER) return false;
  // RPL-544 P2 fail-closed: Codex 실행 결과가 있는데 성공(SUCCEEDED·바인딩 일치·모델·강도 일치)이 아니면 요청 적격으로 덮지 않는다.
  // 실행 결과 자체가 실패·불완전·불일치라는 증거이므로, 요청값이 적격이어도 자동 허용하지 않는다. 결과가 아예 없는 수동 기록만 요청 적격 경로를 쓴다.
  if (r.codex_runner_observation && r.codex_runner_observation.ok !== true) return false;
  const ef = effortFields(r);
  return ef.effective === EFFORT_UNKNOWN && typeof ef.requested === "string" && EFFORT_LEVELS.includes(ef.requested);
}
// RPL-544 P2 판정 튜플. 병합 경로(eligibilityEffort "requested")에서 관측 강도가 UNKNOWN 이면 요청 강도로 적격을 본다.
// requestedMode 는 "요청 적격으로 판정했다"는 표시다. 관측 강도 필드는 바꾸지 않는다(관측으로 위장하지 않는다).
// 요청 강도가 정책 단계 밖이면 requestedMode 가 false 로 남고, reviewerCovers 가 차단한다.
// RPL-544 P2: 원격 미러(skipReviewerPolicy)의 관측 강도는 A-1 이전 해석을 그대로 쓴다(서버 판정 결과를 바꾸지 않는다, D5 범위).
// 바인딩 없는 runtime_observed 를 관측으로 본다. 병합 경로(eligibilityEffort)의 self_reported 규칙과 분리된다.
function remoteObservedEffort(r) {
  const declared = r.reviewer_effort_effective ?? EFFORT_UNKNOWN;
  return (r.effort_evidence ?? "requested_only") === "runtime_observed" && runnerBindingMatches(r) ? declared : EFFORT_UNKNOWN;
}
// RPL-544 P2 fail-closed: 자기 신고 강도(값이 있는 self_reported)가 요청 강도보다 낮으면 낮은 쪽으로 판정한다.
// 자기 신고는 관측으로 쓰지 않으며, 요청 강도를 올리는 근거로도 쓰지 않는다(낮은 쪽만 반영).
function lowerEffort(requested, selfReported) {
  const ri = EFFORT_LEVELS.indexOf(requested);
  const si = EFFORT_LEVELS.indexOf(selfReported);
  return si >= 0 && si < ri ? selfReported : requested;
}
function coverTuple(r, opts = {}) {
  const fields = effortFields(r);
  const requestedMode = opts.eligibilityEffort === "requested" && requestedEligibilityApplies(r);
  const observed = opts.skipReviewerPolicy === true ? remoteObservedEffort(r) : fields.effective;
  const declared = r.reviewer_effort_effective;
  const selfValue = effortEvidenceOf(r) === "self_reported" && typeof declared === "string" && EFFORT_LEVELS.includes(declared) ? declared : null;
  const effort = requestedMode ? (selfValue ? lowerEffort(fields.requested, selfValue) : fields.requested) : observed;
  return {
    provider: r.reviewer_provider ?? DEFAULT_PROVIDER,
    model: r.reviewer_model,
    effort,
    requested: fields.requested,
    requestedMode,
  };
}

// RPL-401: Codex 실행 결과에서 온 관측 강도는 그 결과가 가리킨 검수(repo·PR·HEAD·검수자)와 영수증이 같을 때만 인정한다.
// 바인딩이 있는데 어긋나거나 깨졌으면 UNKNOWN 으로 낮춘다(fail-closed). 바인딩이 없는 수동 관측 기록은 기존 동작을 유지한다.
function runnerBindingMatches(r) {
  const b = r.codex_runner_binding;
  if (b === undefined) return true;
  if (!b || typeof b !== "object" || Array.isArray(b)) return false;
  return b.repo === r.repo && b.pr === r.pr && b.sha === r.head_sha && b.reviewer_id === r.reviewer_id;
}

// RPL-401 병합 경로: Codex 영수증은 Codex 실행 결과가 있어야 한다(바인딩 존재 + 일치 + 성공 관측).
// 바인딩이 없는 영수증(--codex-runner-result 없이 기록)은 병합 경로에서 거부한다. checkReceipt 의 판정은 그대로다.
function codexRunBindingProblem(r) {
  if (r.codex_runner_binding === undefined) return "codex_runner_binding 이 없습니다(--codex-runner-result 로 기록해야 합니다)";
  if (!runnerBindingMatches(r)) return "Codex 실행 결과의 바인딩이 영수증(repo·PR·HEAD·검수자)과 다릅니다";
  if (!r.codex_runner_observation || r.codex_runner_observation.ok !== true) return "Codex 실행 결과가 성공(ok)이 아닙니다";
  return null;
}

// 정책이 아는 강도 전체. 판정 근거가 되는 강도 목록을 빠뜨리지 않도록 정책 서열과 모델 강도 목록을 합친다.
// 서버 측 정책은 형식 검사가 얕으므로(isPolicyShape) 배열이 아니면 빈 목록으로 둔다. 그래도 EFFORT_LEVELS 는 항상 들어간다.
const knownEffortLevels = (policy) => [...new Set([...EFFORT_LEVELS, ...(Array.isArray(policy?.effort_order) ? policy.effort_order : [])])];

export function receiptRoot(env = process.env) {
  return path.join(resolveUserLocalStateRoot({ env }), RECEIPT_DIRECTORY);
}

export function receiptFilePath(root, repo, pr) {
  if (!isValidRepo(repo)) throw new ReceiptError(RECEIPT_REASON.invalid, "repo 형식이 맞지 않습니다");
  if (!Number.isInteger(pr) || pr < 1) throw new ReceiptError(RECEIPT_REASON.invalid, "pr 번호가 맞지 않습니다");
  const [owner, name] = repo.split("/");
  const file = path.resolve(root, owner, name, `pr-${pr}.json`);
  // 2중 방어: 정규식을 통과해도 결과 경로가 root 아래가 아니면 거부한다.
  if (!file.startsWith(path.resolve(root) + path.sep)) throw new ReceiptError(RECEIPT_REASON.invalid, "검수 기록 경로가 저장 루트를 벗어났습니다");
  return file;
}

// RPL-395 Delta(D1): 같은 PR의 full 영수증 이력 디렉터리(append-only). 최신 영수증(pr-N.json)과 별도로 모든 full 을 남긴다.
export function fullsDirPath(root, repo, pr) {
  return receiptFilePath(root, repo, pr).replace(/pr-(\d+)\.json$/, "pr-$1.fulls");
}

const isCount = (v) => Number.isInteger(v) && v >= 0;

// RPL-544 P1: 검수 출처(source) 선택 필드. 내부 Agent·외부 전달·CI/API 검수를 같은 기록 형식으로 남기기 위한 메타데이터다.
// 주의: 출처 문자열은 증거가 아니다. 기록자가 적은 값일 뿐이며, 판정(checkReceipt·verifyReviewReceipt)은 아직 source 를 쓰지 않는다.
// 없으면 읽을 때 unspecified 로 본다(기존 기록 호환). 값이 있을 때만 kind 가 허용 목록인지 형식 검사한다.
export const SOURCE_KINDS = Object.freeze(["internal_agent", "external_relay", "ci_api", "unspecified"]);
export function receiptSource(r) {
  const s = r?.source;
  if (!s || typeof s !== "object" || Array.isArray(s)) return { kind: "unspecified", ref: null };
  return { kind: SOURCE_KINDS.includes(s.kind) ? s.kind : "unspecified", ref: typeof s.ref === "string" && s.ref !== "" ? s.ref : null };
}
// R2 m-01: 기록 시점(writeReviewReceipt·CLI)에만 쓰는 형식 검사다. 판정 형식 검사(receiptShapeProblem)는 source 를 보지 않는다.
// 그래서 source 가 없거나 잘못돼도 기존 영수증의 핵심 판정은 바뀌지 않는다(읽을 때는 receiptSource 가 unspecified 로 다룬다).
export function sourceShapeProblem(s) {
  if (s === undefined) return null;
  if (!s || typeof s !== "object" || Array.isArray(s)) return "source는 {kind, ref} 객체여야 합니다";
  if (!SOURCE_KINDS.includes(s.kind)) return `source.kind는 ${SOURCE_KINDS.join("|")} 중 하나여야 합니다`;
  if (s.ref !== undefined && s.ref !== null && typeof s.ref !== "string") return "source.ref는 문자열이어야 합니다";
  return null;
}

// 저장 형식 검사. 문제가 있으면 사유 문자열, 없으면 null.
export function receiptShapeProblem(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return "객체가 아닙니다";
  if (!isValidRepo(r.repo)) return "repo 누락 또는 형식 오류";
  if (!Number.isInteger(r.pr) || r.pr < 1) return "pr 누락 또는 형식 오류";
  if (typeof r.head_sha !== "string" || !SHA_RE.test(r.head_sha)) return "head_sha는 40자리 소문자 hex여야 합니다";
  if (typeof r.verdict !== "string") return "verdict 누락";
  if (!GRADE_ORDER.includes(r.grade)) return `grade는 ${GRADE_ORDER.join("|")} 중 하나여야 합니다`;
  if (r.reviewer_provider !== undefined && !RECEIPT_PROVIDERS.includes(r.reviewer_provider)) return `reviewer_provider는 ${RECEIPT_PROVIDERS.join("|")} 중 하나여야 합니다`;
  if (r.review_kind !== undefined && !REVIEW_KINDS.includes(r.review_kind)) return `review_kind는 ${REVIEW_KINDS.join("|")} 중 하나여야 합니다`;
  if (r.review_kind === "delta") {
    if (typeof r.base_sha !== "string" || !SHA_RE.test(r.base_sha)) return "delta 검수 기록은 base_sha(40자리 소문자 hex)가 필요합니다";
    if (!GRADE_ORDER.includes(r.delta_grade)) return `delta 검수 기록은 delta_grade(${GRADE_ORDER.join("|")})가 필요합니다`;
  }
  if (typeof r.reviewer_model !== "string" || r.reviewer_model === "") return "reviewer_model 누락";
  // RPL-511: 요청 원문(별칭 포함)은 있으면 문자열이어야 한다. 판정은 reviewer_model 로 한다.
  if (r.reviewer_model_requested !== undefined && (typeof r.reviewer_model_requested !== "string" || r.reviewer_model_requested === "")) return "reviewer_model_requested 형식 오류";
  // RPL-511 MAJOR-01: 모델 이름의 앞뒤 공백·제어 문자는 판정에 쓰지 않고 형식 오류로 거부한다(fail-closed).
  for (const v of [r.reviewer_model, r.reviewer_model_requested]) {
    if (typeof v === "string" && (/^\s|\s$/.test(v) || /[\u0000-\u001f\u007f]/.test(v))) return "검수 모델 이름에 앞뒤 공백이나 제어 문자가 있습니다";
  }
  if (typeof r.reviewer_effort !== "string" || r.reviewer_effort === "") return "reviewer_effort 누락";
  // RPL-460: 강도 증거 필드는 셋이 함께 있거나 셋 다 없어야 한다(옛 영수증은 셋 다 없음).
  if (EFFORT_EVIDENCE_KEYS.some((k) => r[k] !== undefined)) {
    if (r.reviewer_effort_requested !== r.reviewer_effort) return "reviewer_effort_requested는 reviewer_effort(호환 필드)와 같아야 합니다";
    const effortOk = r.reviewer_effort_effective === EFFORT_UNKNOWN || (typeof r.reviewer_effort_effective === "string" && EFFORT_LEVELS.includes(r.reviewer_effort_effective));
    if (!effortOk) return `reviewer_effort_effective는 ${EFFORT_LEVELS.join("|")} 또는 ${EFFORT_UNKNOWN} 이어야 합니다`;
    if (!EFFORT_EVIDENCE.includes(r.effort_evidence)) return `effort_evidence는 ${EFFORT_EVIDENCE.join("|")} 중 하나여야 합니다`;
    // UNKNOWN 은 requested_only 와 짝이고, 값이 있는 강도는 runtime_observed(runner 관측) 또는 self_reported(수동 자기 신고)와 짝이어야 한다.
    const hasValue = r.effort_evidence === "runtime_observed" || r.effort_evidence === "self_reported";
    if ((r.reviewer_effort_effective === EFFORT_UNKNOWN) === hasValue) {
      return "effort_evidence와 reviewer_effort_effective가 맞지 않습니다(UNKNOWN은 requested_only, 관측 강도는 runtime_observed 또는 self_reported)";
    }
  }
  if (r.reviewer_provider === EXTERNAL_PROVIDER) {
    // RPL-511: 외부 검수는 모델·강도를 관측하지 않았으므로 UNKNOWN 만 허용한다(지어낸 값 금지). full 과 delta 모두 가능하다(delta 규칙은 deltaChecks 가 그대로 적용).
    if (r.reviewer_model !== EFFORT_UNKNOWN || r.reviewer_effort !== EFFORT_UNKNOWN) return "외부 검수 기록의 모델·강도는 UNKNOWN 이어야 합니다";
    if (r.reviewer_effort_effective !== EFFORT_UNKNOWN || r.effort_evidence !== "requested_only") return "외부 검수 기록의 관측 강도는 UNKNOWN(requested_only)이어야 합니다";
    for (const k of ["external_reviewer", "owner_confirmation", "recorded_by", "verdict_text"]) {
      if (!nonEmptyString(r[k])) return `외부 검수 기록에 ${k} 가 없습니다`;
    }
    if (typeof r.verdict_text_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.verdict_text_sha256)) return "verdict_text_sha256 은 64자리 소문자 hex 여야 합니다";
    if (!r.structured_summary || typeof r.structured_summary !== "object") return "외부 검수 기록에 structured_summary 가 없습니다";
    if (typeof r.structured_summary_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.structured_summary_sha256)) return "structured_summary_sha256 은 64자리 소문자 hex 여야 합니다";
  }
  if (!Number.isInteger(r.round) || r.round < 1) return "round는 1 이상의 정수여야 합니다";
  if (!r.findings || typeof r.findings !== "object") return "findings 누락";
  for (const k of FINDING_FIELDS) if (!isCount(r.findings[k])) return `findings.${k}는 0 이상의 정수여야 합니다`;
  if (typeof r.recorded_at !== "string" || Number.isNaN(Date.parse(r.recorded_at))) return "recorded_at 형식 오류";
  return null;
}

// glob → 정규식. ** 는 / 를 포함한 모든 문자, * 는 / 를 제외한 문자다.
const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const globToRe = (glob) => new RegExp(`^${glob.split("**").map((part) => part.split("*").map(escapeRe).join("[^/]*")).join(".*")}$`);

// 경계 경로 판정(RPL-395 Delta). 보안·권한·DB·병합 가드·Owner 확인 경로면 true. 판정이 불확실하면 경계로 본다(fail-closed).
export function isBoundaryPath(file, delta) {
  const lower = file.toLowerCase();
  if (delta.boundary_path_keywords.some((k) => lower.includes(k))) return true;
  return delta.boundary_paths.some((glob) => globToRe(glob).test(file));
}

// 저위험 허용 목록(RPL-395 D2, fail-closed): 허용 목록에 맞고 경계가 아닌 파일만 저위험이다. 목록 밖의 파일은 전부 경계로 본다.
export function isLowRiskPath(file, delta) {
  return delta.low_risk_paths.some((glob) => globToRe(glob).test(file)) && !isBoundaryPath(file, delta);
}

// base..head 사이 바뀐 파일 목록. git 이 없거나 SHA를 찾지 못하면 null(호출자는 fail-closed 로 처리한다).
export function changedPathsBetween(cwd, base, head) {
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) return null;
  try {
    // N4: -z 로 NUL 구분 + quotePath=false 로 non-ASCII 경로를 있는 그대로 받는다(인용된 경로가 경계 glob 을 빠져나가지 않게).
    // RPL-366 F-01 재지적: diff.relative 설정과 상관없이 항상 저장소 루트 기준 전체 경로를 받는다(하위 디렉터리에서 조회해도 경계 파일이 빠지지 않게).
    const out = execFileSync("git", ["-c", "core.quotePath=false", "-c", "diff.relative=false", "diff", "--no-relative", "--no-renames", "--name-only", "-z", base, head], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv(),
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

function readJsonRegularFile(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const RANK = (g) => GRADE_ORDER.indexOf(g);
export function maxGrade(receipts) {
  return receipts.reduce((m, r) => (RANK(r.grade) > RANK(m) ? r.grade : m), receipts.length ? receipts[0].grade : null);
}

// RPL-556: full 기록의 등급은 이 PR 이력의 최대 등급과 같아야 한다(하향 금지). 병합 판정(checkReceipt)과 기록 전 사전 검증(recordPreflightProblem)이 같은 함수를 쓴다. 일치하면 null.
export function gradeMismatchProblem(grade, fulls) {
  const prGrade = maxGrade(fulls);
  if (grade === prGrade) return null;
  return `검수 기록 등급 ${grade}이 이 PR의 최대 등급 ${prGrade}과 다릅니다(등급 하향 기록 금지, 기준 full 검수 기록 등급 ${prGrade})`;
}

// RPL-556: 기록 전 검수자 허용 판정. 병합 판정(checkReceipt)과 같은 reviewerCovers 를 같은 요청 강도 옵션으로 부른다. 통과하면 null, 거부하면 사유 문구다.
export function recordCoverProblem(receipt, grade, policy, privatePolicy) {
  const cover = reviewerCovers(coverTuple(receipt, { eligibilityEffort: "requested" }), grade, policy, privatePolicy, { eligibilityEffort: "requested" });
  if (cover.ok) return null;
  // 관측 증거 부족(EVIDENCE: 실행 결과 불일치·미관측)은 기존 계약대로 감사용 기록으로 남기고 병합 판정이 거부한다(RPL-544 P2).
  // 저장 전에 막는 것은 허용 목록·등급 위반(INSUFFICIENT)뿐이다.
  return cover.reason === RECEIPT_REASON.insufficient ? cover.message : null;
}

function readJsonStrict(file) {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) throw new ReceiptError(RECEIPT_REASON.invalid, `검수 기록 이력 파일이 일반 파일이 아닙니다: ${path.basename(file)}`);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new ReceiptError(RECEIPT_REASON.invalid, `검수 기록 이력 JSON이 깨졌습니다: ${path.basename(file)}`);
  }
}

// PR의 full 영수증 이력을 추가 순서대로 읽는다. 깨진 항목이 있으면 전체를 거부한다(fail-closed).
export function loadPrHistory(root, repo, pr) {
  const dir = fullsDirPath(root, repo, pr);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw new ReceiptError(RECEIPT_REASON.invalid, `검수 기록 이력을 읽지 못했습니다: ${e.code ?? e.message}`);
  }
  return names.filter((n) => /^\d{8}-.*\.json$/.test(n)).sort().map((name) => {
    const r = readJsonStrict(path.join(dir, name));
    const shape = receiptShapeProblem(r);
    if (shape || r.review_kind === "delta") throw new ReceiptError(RECEIPT_REASON.invalid, `검수 기록 이력 항목이 맞지 않습니다(${name}): ${shape ?? "delta는 이력에 들어갈 수 없습니다"}`);
    return r;
  });
}

// 검증 맥락: 이 PR의 full 이력(최신 pr-N.json 이 full 이면 포함) 과, delta 일 때 기준 SHA 이후 바뀐 파일 목록.
export function buildCheckContext(receipt, { root, cwd }) {
  const fulls = loadPrHistory(root, receipt.repo, receipt.pr);
  const shapeOk = receiptShapeProblem(receipt) === null;
  // N2: full 영수증은 이력의 마지막 항목과 같아야 한다(이력 먼저 기록 → 최신 파일 기록 순서가 깨졌으면 거부).
  const last = fulls[fulls.length - 1];
  const tailMatches = last !== undefined && JSON.stringify(last) === JSON.stringify(receipt);
  let changedPaths = null;
  if (shapeOk && receipt.review_kind === "delta") {
    const latest = fulls[fulls.length - 1];
    if (latest && latest.head_sha === receipt.base_sha) changedPaths = changedPathsBetween(cwd, receipt.base_sha, receipt.head_sha);
  }
  // RPL-511: 외부 delta 는 기준 SHA 가 검수 HEAD 의 조상이어야 한다. true/false/null(확인 불가=거부).
  let baseIsAncestor = null;
  if (shapeOk && receipt.review_kind === "delta") baseIsAncestor = isAncestor(cwd, receipt.base_sha, receipt.head_sha);
  return { fulls, changedPaths, tailMatches, baseIsAncestor };
}
export function isAncestor(cwd, base, head) {
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) return null;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", base, head], { cwd, stdio: "ignore", timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() });
    return true;
  } catch (e) {
    return e.status === 1 ? false : null;
  }
}

// 검수자 한 명(provider·model·effort)이 주어진 등급을 판정할 수 있는지 본다. 판정 결과 { ok } 또는 { ok:false, reason, message }.
// opts.skipReviewerPolicy === true 면 검수자 등급 판정을 생략한다(서버 측 검증 전용: 비공개 review_grades 를 읽을 수 없다).
// 관측 강도(effective 값)가 있는 영수증의 판정은 옵션 없음일 때 기존 판정과 같다. UNKNOWN 만 RPL-460 규칙을 따른다.
// RPL-460: 강도가 UNKNOWN 인 검수자(effective 미확인)는 어떤 강도로도 간주하지 않는다. 강도와 무관하게 그 등급을 낼 수 있을 때만 통과한다.
// 비공개 정책: 이 모델에서 켜진(efforts[level] === true) 모든 강도가 이 등급 이상으로 허용되어야 한다(하나라도 빠지면 차단).
// 모델이 없거나 disabled 이거나 켜진 강도가 0개면 차단한다.
// legacy 정책: 그 등급에 강도 조건(min_effort)이 없어야 하고, UNKNOWN 은 relaxed(dev+low, RPL-495)일 때만 통과한다. HIGH·EXPERT 는 legacy 규칙이 없으므로 통과시키지 않는다.
// relaxed(RPL-495): 허용 저장소·브랜치 대상이면 "최하위 강도까지 보장" 판정을 생략하고, 켜진 강도 중 가장 높은 강도로만 판정한다.
// 모델 허용 여부·켜진 강도 1개 이상·모델 등급 상한(요구 등급 이상)·HIGH/EXPERT 의 비공개 정책 요구는 그대로 본다.
// lowWithoutBase: 서버 측 판정(base 를 모름)에서만 true. 옛 RPL-460 규칙대로 강도 조건 없는 low 만 UNKNOWN 을 통과시킨다.
export function effortIndependentCover(tuple, grade, policy, privatePolicy, relaxed = false, lowWithoutBase = false) {
  const blocked = (message) => ({ ok: false, reason: RECEIPT_REASON.evidence, message: `${EVIDENCE_TAG}: ${message}` });
  const provider = tuple.provider ?? DEFAULT_PROVIDER;
  if (privatePolicy !== null) {
    const policyProvider = policyProviderOf(provider);
    if (policyProvider === null) return blocked(`알 수 없는 검수자 provider ${provider}라 강도를 확인하지 못했습니다(UNKNOWN)`);
    // RPL-460 보완: 검사 대상은 이 모델에서 켜진 강도뿐이다. 꺼진 강도는 실행될 수 없으므로 판정에서 뺀다(완화가 아니라 실행 불가 단계 제외).
    // 모델이 없거나 disabled 이거나 켜진 강도가 0개이면 판정할 근거가 없으므로 차단한다(fail-closed).
    const models = Array.isArray(privatePolicy.models) ? privatePolicy.models : [];
    const model = models.find((m) => m && m.provider === policyProvider && m.id === tuple.model);
    // RPL-511: 미등록·식별 불가 모델은 ADVISORY 완화(통합 브랜치 low·standard)에서만 경고로 통과한다. 그 밖은 차단한다.
    if (!model && relaxed) return { ok: true, via: `${advisoryVia(grade)} · 모델 미등록`, warning: unregisteredWarning(grade, provider, tuple.model) };
    if (!model || model.enabled !== true || !model.efforts || typeof model.efforts !== "object") {
      return blocked(`검수자 ${provider}/${tuple.model}는 비공개 정책에서 켜진 모델로 확인되지 않아 강도를 판정하지 못했습니다(UNKNOWN)`);
    }
    // RPL-511: 요청 강도가 이 모델에서 꺼져 있으면(efforts[level] === false) 실행될 수 없는 강도이므로 완화와 무관하게 차단한다.
    if (typeof tuple.requested === "string" && model.efforts[tuple.requested] === false) {
      return blocked(`검수자 ${provider}/${tuple.model}는 요청 강도 ${tuple.requested}가 비공개 정책에서 비활성이라 차단합니다`);
    }
    const onLevels = knownEffortLevels(policy).filter((level) => model.efforts[level] === true);
    if (relaxed && onLevels.length > 0) {
      // RPL-495 MAJOR-1: 완화(강도 미확인)여도 모델의 등급 상한은 넘지 못한다. 켜진 강도 중 가장 높은 강도로 판정해
      // 그 등급이 요구 등급 이상일 때만 통과한다. 낮은 강도 쪽은 확인하지 않는 것이 완화의 내용이다.
      const top = onLevels.reduce((a, b) => (effortRank(policy, b) > effortRank(policy, a) ? b : a));
      const resolvedTop = effortRank(policy, top) < 0 ? null : resolveReviewGrade(privatePolicy, { provider: policyProvider, model: tuple.model, effort: top });
      if (resolvedTop === null || GRADE_ORDER.indexOf(resolvedTop) < GRADE_ORDER.indexOf(grade)) {
        return blocked(`검수자 ${provider}/${tuple.model}는 비공개 정책에서 ${grade} 등급까지 허용되지 않아 강도 미확인(UNKNOWN) 영수증으로도 통과시키지 않습니다`);
      }
      return { ok: true, via: advisoryVia(grade) };
    }
    if (onLevels.length === 0) {
      return blocked(`검수자 ${provider}/${tuple.model}는 비공개 정책에서 켜진 강도가 없어 강도를 판정하지 못했습니다(UNKNOWN)`);
    }
    const weakest = onLevels.find((level) => {
      const resolved = resolveReviewGrade(privatePolicy, { provider: policyProvider, model: tuple.model, effort: level });
      return resolved === null || GRADE_ORDER.indexOf(resolved) < GRADE_ORDER.indexOf(grade);
    });
    if (weakest !== undefined) {
      return blocked(`검수 강도를 확인하지 못했습니다(UNKNOWN). 검수자 ${provider}/${tuple.model}는 강도 ${weakest}에서 ${grade} 등급이 보장되지 않아 통과시키지 않습니다. 실행 강도를 런타임에서 확인해 기록하세요`);
    }
    return { ok: true };
  }
  if (!LEGACY_GRADES.includes(grade)) return blocked(`${grade} 등급은 검수 강도를 확인하지 못하면(UNKNOWN) 인정되지 않습니다`);
  if (relaxed) return { ok: true, via: advisoryVia(grade) };
  const rule = policy?.legacy?.grades?.[grade];
  if (!rule || typeof rule !== "object") return blocked(`${grade} 등급의 강도 조건을 정책에서 찾지 못해 강도를 확인할 수 없습니다(UNKNOWN)`);
  const minEffort = rule.min_effort;
  if (minEffort !== null) {
    return blocked(`${grade} 등급은 강도 ${minEffort} 이상이 필요하지만 검수 강도를 확인하지 못했습니다(UNKNOWN). 런타임에서 확인한 강도를 기록하세요`);
  }
  if (lowWithoutBase) return { ok: true };
  // RPL-495: 로컬 판정에서 base 를 모르거나 dev+low 가 아니면 UNKNOWN 을 통과시키지 않는다(main 승격 포함).
  return blocked("검수 강도를 확인하지 못했습니다(UNKNOWN). UNKNOWN 은 통합 브랜치(dev, oh-my-ai는 master)로 가는 low 등급에서만 허용됩니다(RPL-495)");
}

// 서버(skipReviewerPolicy)가 관측 강도 영수증을 공개 legacy 기준으로 대조하는 등급. high·expert 는 legacy 규칙이 없어 기존 동작(통과)을 유지한다.
const SERVER_LEGACY_CHECK_GRADES = Object.freeze(["standard", "gate"]);

function reviewerCovers(tuple, grade, policy, privatePolicy, opts = {}) {
  const unknownEffort = tuple.effort === EFFORT_UNKNOWN;
  // RPL-544 P2 fail-closed: 병합 경로에서 관측 강도가 UNKNOWN 인데 요청 강도가 정책 단계가 아니면(누락·오타 포함) 적격으로 보지 않는다.
  // 이 경우 ADVISORY 완화(effortIndependentCover)로 넘기지 않는다.
  if (opts.eligibilityEffort === "requested" && unknownEffort) {
    return { ok: false, reason: RECEIPT_REASON.evidence, message: `${EVIDENCE_TAG}: 요청 강도(${tuple.requested ?? "없음"})가 정책의 강도 단계가 아니라 적격성을 판정하지 못했습니다(fail-closed)` };
  }
  const relaxed = unknownEffortAllowedFor(opts.repo, opts.base, grade, opts.branchPolicy ?? null);
  // 서버 측(skipReviewerPolicy): 모델·강도 등급 판정은 생략하되, 강도 미확인 영수증은 강도 무관 등급에서만 통과시킨다(비공개 정책 없이도 판정 가능).
  // 서버는 base 를 받지 않으므로 RPL-460 규칙(강도 조건 없는 low 통과)을 그대로 쓴다. 로컬 판정의 dev+low 완화와 별개다.
  // RPL-401 D2 (Main 판단): 서버는 비공개 정책 원문이 없다. 관측 강도가 적힌 standard·gate 는 공개 legacy 기준(모델 서열·최소 강도)으로
  // 대조하고, 그 밖의 관측 영수증은 기존대로 통과시킨다. legacy 로 판정할 수 없으면(서열 밖 모델, codex) 거부한다(fail-closed).
  if (opts.skipReviewerPolicy === true) {
    if (unknownEffort) return effortIndependentCover(tuple, grade, policy, null, false, true);
    if (!SERVER_LEGACY_CHECK_GRADES.includes(grade)) return { ok: true };
  }
  const fail = (reason, message) => ({ ok: false, reason, message });
  const provider = tuple.provider ?? DEFAULT_PROVIDER;
  if (privatePolicy !== null) {
    // RPL-421: 영수증 provider 를 정책 provider 로 바꿔 조회한다. 매핑이 없으면(알 수 없는 provider) 허용하지 않는다.
    const policyProvider = policyProviderOf(provider);
    if (policyProvider === null) return fail(RECEIPT_REASON.insufficient, `알 수 없는 검수자 provider ${provider}입니다(claude|codex만 판정)`);
    // RPL-511 MAJOR-1: 비활성(금지) 모델과 그 변형(대소문자·날짜 접미사 등)은 완화와 무관하게 먼저 차단한다.
    const alias = resolveModelAlias(privatePolicy, policyProvider, tuple.model);
    if (alias.blocked) {
      return fail(unknownEffort ? RECEIPT_REASON.evidence : RECEIPT_REASON.insufficient, `검수자 모델 ${tuple.model}는 비공개 정책의 비활성(금지) 모델이거나 그와 닮은 이름이라 판정하지 않습니다`);
    }
    // RPL-511 MAJOR-3: STRICT 등급(high·gate·expert)은 별칭·대소문자 변형을 정식 ID로 바꿔 인정하지 않는다. 정식 ID 와 글자까지 같을 때만 판정한다.
    if (evidenceModeFor(opts.branchPolicy ?? null, grade) !== "ADVISORY" && alias.status !== "exact") {
      // 기존 계약 유지: 요청 적격 경로(관측 UNKNOWN 이지만 unknownEffort 는 false)에서는 insufficient 로 둔다(RPL-421 provider 조합 반례).
      return fail(unknownEffort ? RECEIPT_REASON.evidence : RECEIPT_REASON.insufficient, `${grade} 등급(STRICT)은 정식 모델 ID와 정확히 같은 이름만 인정합니다(입력 ${tuple.model})`);
    }
    // RPL-511 MAJOR-2: 모호한 별칭은 후보 전부로 판정한다. 하나라도 통과하지 못하면 거부한다(추측으로 고르지 않는다).
    if (alias.status === "ambiguous") {
      let via;
      for (const id of alias.candidates) {
        const r = reviewerCovers({ ...tuple, model: id }, grade, policy, privatePolicy, opts);
        if (!r.ok) return r;
        via = via ?? r.via;
      }
      return via ? { ok: true, via } : { ok: true };
    }
    const canonical = { ...tuple, model: alias.id ?? tuple.model };
    if (unknownEffort) return effortIndependentCover(canonical, grade, policy, privatePolicy, relaxed);
    // RPL-511: 미등록·식별 불가 모델은 ADVISORY 완화에서만 경고로 통과한다. 후보가 0개(unmatched)일 때만 여기에 온다.
    // RPL-544 R2 M-01: 요청 적격 경로(requestedMode)에서 정책에 없는 모델은 fail closed 한다.
    // 관측 UNKNOWN 의 ADVISORY 완화(아래 relaxed 분기)로 되돌리지 않는다. 요청 적격을 쓸 수 없으면 완화로도 통과하지 않는다.
    if (tuple.requestedMode && !isRegisteredModel(privatePolicy, policyProvider, canonical.model)) {
      return fail(RECEIPT_REASON.insufficient, `요청 검수자 모델 ${canonical.model}는 비공개 정책에 없어 요청 강도로도 판정하지 않습니다(fail closed)`);
    }
    if (relaxed && !isRegisteredModel(privatePolicy, policyProvider, canonical.model)) {
      return { ok: true, via: `${advisoryVia(grade)} · 모델 미등록`, warning: unregisteredWarning(grade, provider, canonical.model) };
    }
    const named = `${provider}(${policyProvider})/${canonical.model}@${tuple.effort}`;
    // 비공개 허용 목록: 검수자 조합이 목록에 있어야 하고, 그 조합의 가장 높은 등급이 요구 등급 이상이어야 한다(하향 금지).
    const resolved = resolveReviewGrade(privatePolicy, { provider: policyProvider, model: canonical.model, effort: tuple.effort });
    if (resolved === null) return fail(RECEIPT_REASON.insufficient, `검수자 ${named}는 비공개 정책의 검수 등급 허용 목록에 없습니다(알 수 없는 모델 또는 강도)`);
    if (GRADE_ORDER.indexOf(resolved) < GRADE_ORDER.indexOf(grade)) {
      return fail(RECEIPT_REASON.insufficient, `${grade} 등급 검수로 인정되지 않습니다. 검수자 ${named}는 ${resolved} 등급까지만 허용됩니다`);
    }
    return { ok: true };
  }
  // 강도 미확인(UNKNOWN)이 HIGH·EXPERT 에 걸리면 증거 부족으로 먼저 막는다(정책이 없어도 강도를 확인하지 못한 것이 원인이다).
  if (unknownEffort && !LEGACY_GRADES.includes(grade)) return effortIndependentCover(tuple, grade, policy, null, relaxed);
  if (!LEGACY_GRADES.includes(grade)) {
    return fail(RECEIPT_REASON.insufficient, `HIGH/EXPERT 등급은 비공개 review_grades가 필요합니다(검수 등급 ${grade})`);
  }
  if (provider !== DEFAULT_PROVIDER) {
    return fail(RECEIPT_REASON.insufficient, `${provider} 검수는 비공개 review_grades가 필요합니다(legacy 기준은 Claude 검수만 판정)`);
  }
  const rule = policy.legacy.grades[grade];
  const modelRankNow = modelRank(policy, tuple.model);
  const minModelRank = policy.legacy.model_order.indexOf(rule.min_model);
  if (modelRankNow < 0) return fail(RECEIPT_REASON.insufficient, `검수 모델을 등급 서열에서 찾지 못했습니다: ${tuple.model}`);
  if (modelRankNow < minModelRank) return fail(RECEIPT_REASON.insufficient, `${grade} 등급은 ${rule.min_model} 이상이 필요합니다(검수 모델 ${tuple.model})`);
  if (unknownEffort) return effortIndependentCover(tuple, grade, policy, null, relaxed);
  const effortNow = effortRank(policy, tuple.effort);
  if (effortNow < 0) return fail(RECEIPT_REASON.insufficient, `검수 강도를 등급 서열에서 찾지 못했습니다: ${tuple.effort}`);
  if (rule.min_effort !== null && effortNow < policy.effort_order.indexOf(rule.min_effort)) {
    return fail(RECEIPT_REASON.insufficient, `${grade} 등급은 강도 ${rule.min_effort} 이상이 필요합니다(검수 강도 ${tuple.effort})`);
  }
  return { ok: true };
}

// RPL-366 MAJOR-03: 검수자·작성자 독립성 검사(현재 영수증과 기준 full 에 같이 쓴다). 문제가 없으면 null.
function independenceProblem(r) {
  if (typeof r.reviewer_id !== "string" || r.reviewer_id === "") return "reviewer_id가 없어 독립 검수인지 확인할 수 없습니다";
  if (typeof r.writer_id !== "string" || r.writer_id === "") return "writer_id가 없어 독립 검수인지 확인할 수 없습니다";
  if (r.reviewer_id === r.writer_id) return "검수자와 작성자가 같아 독립 검수로 인정하지 않습니다";
  if (r.reviewer_provider === EXTERNAL_PROVIDER) {
    if (r.external_reviewer !== r.reviewer_id) return "외부 검수자 라벨(external_reviewer)이 reviewer_id 와 달라 인정하지 않습니다";
    if (r.recorded_by === r.writer_id || r.external_reviewer === r.writer_id) return "외부 검수의 기록자 또는 검수자가 작성자와 같아 독립 검수로 인정하지 않습니다";
  }
  return null;
}

// RPL-556: delta 기준(base_sha) 규칙의 단일 원본. verify(deltaChecks)와 기록 사전 거부(record)가 함께 쓴다.
// fulls 는 이 PR의 full 이력(추가 순서)이다. 문제가 없으면 null, 있으면 { reason, message }.
export function deltaBaseProblem(receipt, fulls) {
  const fail = (reason, message) => ({ reason, message });
  // N3: 같은 SHA 의 delta 는 기준 지적을 닫았다고 볼 수 없다.
  if (receipt.base_sha === receipt.head_sha) {
    return fail(RECEIPT_REASON.rejected, "delta 기준 SHA가 검수 HEAD와 같습니다. 같은 SHA의 delta로는 지적을 닫을 수 없습니다. full 검수를 받으세요");
  }
  if (!fulls.some((f) => f.head_sha === receipt.base_sha)) {
    return fail(RECEIPT_REASON.insufficient, `delta 검수의 기준 full 검수 기록(base_sha ${receipt.base_sha.slice(0, 12)})이 없습니다. 이 PR의 이전 SHA에 full 검수 기록이 먼저 있어야 합니다`);
  }
  // D1(b): 기준은 반드시 이 PR의 최신 full 이다. 과거의 깨끗한 full 을 골라 뒤의 지적·상향 기록을 건너뛸 수 없다.
  const base = fulls[fulls.length - 1];
  if (base.head_sha !== receipt.base_sha) {
    return fail(RECEIPT_REASON.insufficient, `기준 full 검수 기록은 이 PR의 최신 full이어야 합니다(최신 ${base.head_sha.slice(0, 12)}, 지정 ${receipt.base_sha.slice(0, 12)})`);
  }
  if (base.repo !== receipt.repo || base.pr !== receipt.pr) {
    return fail(RECEIPT_REASON.mismatch, "기준 full 검수 기록이 이 PR과 맞지 않습니다");
  }
  if (!BASE_VERDICTS.includes(base.verdict)) {
    return fail(RECEIPT_REASON.rejected, `기준 full 검수 기록 판정이 ${BASE_VERDICTS.join("/")}가 아닙니다: ${base.verdict}`);
  }
  return null;
}

// RPL-556: 자동 계산. --base-sha 를 생략한 delta 의 기준을 이 PR의 기존 full 기록에서만 정한다(읽기만 한다).
// 후보는 최신 full 과 최신 MERGE_READY full 두 개뿐이다. 두 HEAD 가 다르면 애매하므로 자동으로 고르지 않는다(fail-closed).
// 최종 값은 deltaBaseProblem 으로 확인하므로 verify 가 거부할 값을 계산해 저장하지 않는다.
export function deriveDeltaBase(fulls, receipt) {
  const fail = (message) => { throw new Error(message); };
  if (fulls.length === 0) fail("기준 full 검수 기록이 없어 delta 기준(--base-sha)을 자동으로 정할 수 없습니다. 이전 full 검수 HEAD를 --base-sha 로 명시하세요");
  const last = fulls[fulls.length - 1];
  if (last.head_sha === receipt.head_sha) fail(`최신 full 검수 HEAD(${last.head_sha.slice(0, 12)})가 이번 SHA와 같아 delta 기준이 될 수 없습니다. --base-sha 를 명시하세요`);
  const mergeReady = [...fulls].reverse().find((f) => f.verdict === "MERGE_READY");
  const candidates = [...new Set([last.head_sha, ...(mergeReady ? [mergeReady.head_sha] : [])])].filter((h) => h !== receipt.head_sha);
  if (candidates.length !== 1) {
    fail(`delta 기준 SHA 후보가 ${candidates.length}개라 자동으로 정하지 않았습니다(최신 full ${last.head_sha.slice(0, 12)}, 최신 MERGE_READY ${mergeReady?.head_sha.slice(0, 12) ?? "없음"}). --base-sha 로 명시하세요`);
  }
  const problem = deltaBaseProblem({ ...receipt, base_sha: last.head_sha }, fulls);
  if (problem) fail(`자동 계산한 기준이 검수 규칙에 맞지 않습니다(${problem.message}). --base-sha 로 명시하세요`);
  return last.head_sha;
}

// delta 전용 판정(RPL-395 Delta). PR 등급은 full 이력의 최대 등급이며, delta 는 그 이력의 최신 full 위에서만 인정한다.
function deltaChecks(receipt, ctx, policy, privatePolicy, prGrade, opts = {}) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  const baseProblem = deltaBaseProblem(receipt, ctx.fulls);
  if (baseProblem) return fail(baseProblem.reason, baseProblem.message);
  const base = ctx.fulls[ctx.fulls.length - 1];
  // D1(c): 최신 full 의 등급도 PR 최대 등급이어야 한다(등급을 내려 기록한 full 은 기준이 될 수 없다).
  if (base.grade !== prGrade) {
    return fail(RECEIPT_REASON.insufficient, `기준 full 검수 기록 등급 ${base.grade}이 PR 최대 등급 ${prGrade}보다 낮습니다`);
  }
  // RPL-511: 기준 full 이 외부 영수증이면 외부 규칙(정책 허용 등급·원문 해시)으로 판정한다. 내부 기준은 기존 그대로다.
  if (base.reviewer_provider === EXTERNAL_PROVIDER && sha256Hex(base.verdict_text ?? "") !== base.verdict_text_sha256) {
    return fail(RECEIPT_REASON.rejected, "기준 외부 검수 판정 원문의 sha256 이 기록과 달라 변조로 보고 거부합니다");
  }
  if (base.reviewer_provider === EXTERNAL_PROVIDER) {
    const tp = externalSummaryProblem(base, { base: opts.base });
    if (tp) return fail(RECEIPT_REASON.rejected, `기준 외부 검수 ${tp}`);
    if (!ownerReferencesSummary(base)) return fail(RECEIPT_REASON.rejected, "기준 외부 검수의 Owner 확인이 구조화 요약 해시를 가리키지 않습니다");
  }
  // RPL-511 MAJOR-03: 기준 full 이 STRICT 등급에서 별칭으로 정규화됐으면 Delta 도 인정하지 않는다(현재 영수증과 같은 기준).
  // RPL-366 MAJOR-03: 기준 full 도 현재 영수증과 같은 형식·독립성 검사를 받는다(reviewer_id·writer_id·외부 기록자 포함).
  const baseShape = receiptShapeProblem(base);
  if (baseShape) return fail(RECEIPT_REASON.invalid, `기준 full 검수 기록 형식 오류: ${baseShape}`);
  const baseIndependent = independenceProblem(base);
  if (baseIndependent) return fail(RECEIPT_REASON.rejected, `기준 full 검수 기록: ${baseIndependent}`);
  const baseStrict = strictAliasProblem(base, opts);
  if (baseStrict) return fail(RECEIPT_REASON.rejected, `기준 full 검수 기록: ${baseStrict}`);
  const cover = base.reviewer_provider === EXTERNAL_PROVIDER
    ? externalCover(base, base.grade, opts, policy)
    : reviewerCovers(coverTuple(base, opts), base.grade, policy, privatePolicy, opts);
  if (!cover.ok) return fail(cover.reason, `기준 full 검수 기록 검수자가 현재 정책을 통과하지 않습니다: ${cover.message}`);
  // RPL-366 MAJOR-03: 외부 full 이 기준이거나 Delta 가 외부면(내부든 외부든) 기준 SHA 가 검수 HEAD 의 조상이어야 한다.
  if (receipt.reviewer_provider === EXTERNAL_PROVIDER || base.reviewer_provider === EXTERNAL_PROVIDER) {
    if (ctx.baseIsAncestor !== true) {
      return fail(RECEIPT_REASON.insufficient, "외부 검수가 낀 delta 의 기준 SHA 가 검수 HEAD 의 조상임을 확인하지 못했습니다(조상 아님 또는 git 확인 불가, fail-closed)");
    }
  }
  if (receipt.reviewer_provider === EXTERNAL_PROVIDER) {
    // RPL-511: 외부 delta 는 기준 full 에 미해결 BLOCKER·MAJOR·비MERGE_READY 가 없어야 한다(CHANGES_REQUIRED 기준을 외부 delta 로 닫을 수 없다).
    if (base.verdict !== REQUIRED_VERDICT || base.findings.blocker > 0 || base.findings.major > 0) {
      return fail(RECEIPT_REASON.rejected, "외부 delta 는 미해결 BLOCKER·MAJOR 가 없는 MERGE_READY 기준 full 위에서만 인정합니다");
    }
  }
  const floorOk = (grade) => RANK(grade) >= RANK(prGrade);
  // N3: 기준에 미해결 지적(MERGE_READY 아님 또는 BLOCKER·MAJOR>0)이 있으면 delta 로 등급을 낮출 수 없다.
  const baseClean = base.verdict === "MERGE_READY" && base.findings.blocker === 0 && base.findings.major === 0;
  if (!baseClean && !floorOk(receipt.delta_grade)) {
    return fail(RECEIPT_REASON.insufficient, `기준 full 검수 기록에 미해결 지적(${base.verdict}, BLOCKER ${base.findings.blocker}·MAJOR ${base.findings.major})이 있어 delta 등급을 ${prGrade} 아래로 낮출 수 없습니다`);
  }
  if (!floorOk(receipt.delta_grade)) {
    // D2: 낮추려면 바뀐 모든 파일이 저위험 허용 목록에 있어야 한다. 확인 못 하면 낮추지 않는다(fail-closed).
    if (ctx.changedPaths === null || ctx.changedPaths === undefined) {
      return fail(RECEIPT_REASON.insufficient, "변경 파일을 확인할 수 없어(git 없음 또는 SHA 확인 실패) delta 등급을 PR 등급보다 낮출 수 없습니다(fail-closed). PR 전체 등급으로 검수하세요");
    }
    const outside = ctx.changedPaths.filter((p) => !isLowRiskPath(p, policy.delta));
    if (outside.length > 0) {
      return fail(RECEIPT_REASON.insufficient, `경계 경로 또는 저위험 허용 목록 밖의 파일이 바뀌어 delta 등급을 낮출 수 없습니다(${outside.slice(0, 3).join(", ")}). PR 전체 등급 ${prGrade}으로 검수하세요`);
    }
  }
  return { ok: true };
}

// RPL-511 (검수 지적 MAJOR-2): 외부 원문 형식과 하네스 내부 구조화 기록을 분리한다.
// - 원문(verdict_text)은 형식 검사를 하지 않는다. 외부 GPT 결과를 그대로 보존하고 sha256 만 대조한다(기록 무결성용이며 검수자 신원 증명이 아니다).
// - Main 이 원문에서 확인한 값으로 구조화 요약(structured_summary: repo·PR·base·head·등급·판정·BLOCKER/MAJOR/MINOR/NOTE, delta 는 이전 HEAD)을 채운다.
//   원문에 없는 값(SHA·모델·강도 등)을 만들어 넣지 않는다(Main 절차). 필요한 값이 원문에도 Owner 확인에도 없으면 UNKNOWN 이므로 기록하지 않고 병합 근거로 쓰지 않는다.
// - owner_confirmation 은 이 요약의 해시(structured_summary_sha256) 또는 정규화 문자열을 가리켜야 한다. 요약 필드를 바꾸면 해시가 달라져 Owner 확인이 무효가 된다.
//   다른 HEAD 의 판정 재사용은 요약의 head 가 영수증 대상 HEAD 와 같아야 한다는 검사와 이 해시 검사로 막는다. 해시는 기록 무결성용이고 신원 인증이 아니다.
export const SUMMARY_KEYS = Object.freeze(["repo", "pr", "base", "head", "grade", "verdict", "blocker", "major", "minor", "note", "prev_head"]);
// 정규화 문자열: 고정 키 순서 `key=value;`. prev_head 는 delta 일 때만 값이 있고 full 은 `-`.
export function canonicalSummary(sm) {
  return SUMMARY_KEYS.map((k) => `${k}=${sm?.[k] ?? "-"}`).join(";");
}
export function buildExternalSummary(r, { base, note }) {
  return {
    repo: r.repo, pr: r.pr, base, head: r.head_sha, grade: r.grade, verdict: r.verdict,
    blocker: r.findings.blocker, major: r.findings.major, minor: r.findings.minor, note,
    prev_head: r.review_kind === "delta" ? r.base_sha : null,
  };
}
// 요약 구조·일관성·해시 검사. 문제가 없으면 null. opts.base 가 있으면(병합 판정) PR base 브랜치와도 대조한다.
export function externalSummaryProblem(r, { base } = {}) {
  const sm = r?.structured_summary;
  if (!sm || typeof sm !== "object" || Array.isArray(sm)) return "구조화 요약(structured_summary)이 없습니다";
  if (!/^[0-9a-f]{64}$/.test(r.structured_summary_sha256 ?? "")) return "structured_summary_sha256 은 64자리 소문자 hex 여야 합니다";
  if (sha256Hex(canonicalSummary(sm)) !== r.structured_summary_sha256) return "구조화 요약이 바뀌어 structured_summary_sha256 과 맞지 않습니다(요약을 바꾸면 Owner 확인이 무효입니다)";
  if (typeof sm.base !== "string" || sm.base === "") return "구조화 요약에 base 가 없습니다";
  if (!Number.isInteger(sm.note) || sm.note < 0) return "구조화 요약의 note 는 0 이상의 정수여야 합니다";
  const want = buildExternalSummary(r, { base: sm.base, note: sm.note });
  for (const k of SUMMARY_KEYS) {
    if ((sm[k] ?? null) !== (want[k] ?? null)) return `구조화 요약의 ${k}(${sm[k] ?? "-"})가 영수증 값(${want[k] ?? "-"})과 다릅니다(다른 HEAD·대상의 판정 재사용 금지)`;
  }
  if (base !== undefined && sm.base !== base) return `구조화 요약의 base(${sm.base})가 PR base(${base})와 다릅니다`;
  return null;
}
// owner_confirmation 이 요약 해시(또는 정규화 문자열)를 가리키는지.
export function ownerReferencesSummary(r) {
  const c = r?.owner_confirmation;
  return typeof c === "string" && typeof r.structured_summary_sha256 === "string"
    && (c.includes(r.structured_summary_sha256) || c.includes(canonicalSummary(r.structured_summary)));
}

// RPL-511 (검수 지적 MAJOR-1): 외부 영수증의 등급 값은 기록하는 사람이 정한다. 그래서 PR 의 실제 변경 파일(merge-base(origin/<base>)..head)을 직접 본다.
// 경계 파일이 하나라도 있거나 변경 파일을 확인할 수 없으면 외부 영수증은 인정하지 않는다(fail-closed). 서버의 requiredFloorGrade 와 같은 경계 판정(isBoundaryPath)이다.
// RPL-366 MAJOR-02: 기준은 GitHub API 가 주는 실제 PR base SHA(apiBaseSha)다. 로컬 추적 ref 가 그 SHA 와 다르면(오래된 ref) 거부한다(null).
// 로컬에 그 커밋 객체가 없어도 거부한다. 이름이 맞는 ref 가 있어도 최신인지는 별도 조건으로 본다.
export function externalChangedPaths(cwd, base, head, apiBaseSha) {
  if (typeof base !== "string" || !BRANCH_NAME_RE.test(base) || !SHA_RE.test(head ?? "") || !SHA_RE.test(apiBaseSha ?? "")) return null;
  try {
    const localRef = exactRefSha(cwd, `refs/remotes/origin/${base}`);
    if (!localRef || localRef !== apiBaseSha) return null;
    execFileSync("git", ["cat-file", "-e", `${apiBaseSha}^{commit}`], { cwd, stdio: ["ignore", "ignore", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() });
    const mb = execFileSync("git", ["merge-base", apiBaseSha, head], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() }).trim();
    return changedPathsBetween(cwd, mb, head);
  } catch {
    return null;
  }
}

// RPL-511: 외부 검수 영수증의 등급·증거 판정. low·standard(ADVISORY, 통합 브랜치)에서만 통과한다. 강도는 항상 UNKNOWN 이므로 경고 1회를 남긴다.
// high·gate·expert 와 main 승격·base 불명은 증거 부족으로 막는다(내부 검수 영수증과 같은 fail-closed). Owner 확인은 출처·수용 확인이지 모델·강도 관측이 아니다.
// RPL-511 단일 원본: 외부 검수 인정 조건. 영수증 판정(externalCover)과 검수 전 적격성 판정(review-mode·eligibility CLI)이 모두 이 함수만 쓴다.
// 인정이면 null, 거부면 사람이 읽는 사유 문자열을 돌려준다. 확인 순서: 변경 파일 → 안전 경계 파일 → 허용 등급 → 통합 브랜치·ADVISORY.
// grade 는 검수 등급(delta 면 delta_grade), prGrade 는 PR 전체 등급이다. full 이면 둘이 같다.
// delta 는 prGrade 도 허용 목록 안이어야 한다(high PR 의 외부 delta 를 low 로 낮춰 통과시키지 않는다).
// RPL-526 B: 외부 검수 인정 경계(경계 파일·Owner 확인 경로)는 기존 계약 그대로 둔다. Owner 의 GitHub APPROVED 는 병합 단계의 Owner 확인만 대신하고,
// 외부 검수 증거 요구(검수 기록·고정 HEAD·CI)를 줄이지 않는다. 그래서 이 함수에는 Owner 승인 입력이 없다.
// pathsReason: 변경 파일을 못 구한 이유(저장소 밖 실행·base 최신화 필요 등, 환경 오류)를 구체적으로 말하기 위한 값이다. 정책 거부 판정은 바꾸지 않는다.
export function externalCoverProblem({ grade, prGrade = grade, repo, base, changedPaths, policy, branchPolicy = null, pathsReason = null }) {
  // RPL-366 R3 A: 외부 허용 판정은 하네스 정책이 실제 dev 최신과 같을 때만 한다. 다르거나 확인하지 못하면 거부한다(내부 검수는 영향 없음).
  if (policy?.fresh !== true) {
    return "외부 검수 허용 정책이 하네스 저장소의 최신 dev 와 같은지 확인하지 못해 거부합니다(fail-closed). 하네스를 업데이트한 뒤 다시 검사하세요";
  }
  // MAJOR-1: 변경 파일을 직접 확인한다. 확인 못 하면(null·빈 목록·모호한 경로) 거부한다. 사유(pathsReason)가 있으면 그 구체적 사유를 쓴다(환경 오류 구분).
  const paths = changedPaths;
  if (!Array.isArray(paths) || paths.length === 0 || paths.some((f) => typeof f !== "string" || f === "" || f.startsWith("/") || f.split("/").includes(".."))) {
    return pathsReason ?? "외부 검수는 PR 의 변경 파일을 확인할 수 있을 때만 인정됩니다(변경 파일 확인 불가, base 불명 또는 서버 판정, fail-closed)";
  }
  const bp = branchPolicy ?? loadActiveBranchPolicy();
  // RPL-366 MAJOR-01: Owner 확인 경로(보호 규칙 파일·신뢰 루트)는 모든 등급의 외부 검수 공통 경로에서 막는다.
  const owner = paths.filter((f) => isOwnerConfirmPath(f, policy));
  // MAJOR-1: 경계 파일이 있으면 거부한다(full·delta 공통). 예외는 GATE 일반 경계 허용(Owner 결정 11610)뿐이다.
  // LOW·STANDARD 의 경계 거부는 그대로다. RPL-540: 보호 경로는 경계이기도 하므로 메시지에 Owner 확인 경로를 함께 적는다(거부 결과는 그대로).
  const boundary = paths.filter((f) => isBoundaryPath(f, policy.delta));
  if (boundary.length > 0 && !gateGeneralBoundaryApplies(bp, repo, base, grade, prGrade)) {
    const ownerNote = owner.length > 0 ? ` 또한 Owner 확인 경로(보호 규칙 파일·신뢰 루트, ${owner.slice(0, 3).join(", ")})가 포함되어 있습니다.` : "";
    return `안전 경계 파일이 바뀐 PR 은 외부 검수로 인정하지 않습니다(${boundary.slice(0, 3).join(", ")}).${ownerNote} 관측 가능한 독립 검수가 필요합니다`;
  }
  if (owner.length > 0) {
    return `외부 검수는 Owner 확인 경로(보호 규칙 파일·신뢰 루트)가 바뀐 PR 에서 인정하지 않습니다(${owner.slice(0, 3).join(", ")}). 관측 가능한 독립 검수가 필요합니다`;
  }
  // RPL-366: gate(검수 등급 또는 PR 등급)은 별도 조건(gateExternalProblem)으로만 판정한다. 기존 low·standard 경로는 그대로다.
  if (grade === "gate" || prGrade === "gate") return gateExternalProblem({ grade, prGrade, repo, base, paths, policy, bp });
  const allowed = bp?.externalReview?.allowedGrades ?? [];
  if (!allowed.includes(grade) || !allowed.includes(prGrade)) {
    return `외부 검수는 정책(external_review.allowed_grades: ${allowed.join("·") || "없음"})이 허용한 등급에서만 인정됩니다(검수 등급 ${grade}). 관측 가능한 독립 검수가 필요합니다`;
  }
  if (!unknownEffortAllowedFor(repo, base, grade, bp)) {
    return "외부 검수는 통합 브랜치로 가는 ADVISORY 등급(low·standard)에서만 인정됩니다(base 를 모르거나 STRICT 이면 거부)";
  }
  return null;
}

// RPL-366: gate 외부 검수 인정 조건. 모두 충족해야 인정한다(하나라도 빠지면 거부, fail-closed). 강도는 여전히 UNKNOWN 이며 근거가 아니다.
// (a) 정책 allowed_grades 에 gate·검수 등급·PR 등급이 모두 있다. (b) repo 가 gate_repos 에 있다. (c) base 가 정확히 dev 이고 통합 브랜치다.
// (d) 변경 파일이 Owner 확인 경로(PROTECTED_PATHS, 경계 파일·키워드, 신뢰 루트)에 하나도 없다. 호출 전에 경계 파일 검사는 끝나 있다(externalCoverProblem).
// RPL-366: Owner 확인 경로 = 보호 규칙 파일(PROTECTED_PATHS) + 경계 경로·키워드 + 신뢰 루트(GATE_OWNER_TRUST_ROOTS).
// RPL-526 B: Owner 확인 경로 = 보호 규칙 파일 + 코드 기본 신뢰 루트 + 정책의 owner_confirm_paths + 보안·권한·DB 키워드.
// 정책 형식이 없으면 fail-closed(모든 파일을 Owner 확인 대상으로 본다). 경계 파일(instructions·skills·contracts 등)은 여기에 없다.
export function isOwnerConfirmPath(file, policy) {
  const delta = policy?.delta;
  // 정책 구조가 깨졌으면(delta·경계·키워드 누락) 모든 파일을 Owner 확인 대상으로 본다(fail-closed).
  if (!delta || !Array.isArray(delta.boundary_paths) || !Array.isArray(delta.boundary_path_keywords)) return true;
  if (PROTECTED_PATHS.includes(file)) return true;
  if (GATE_OWNER_TRUST_ROOTS.some((g) => globToRe(g).test(file))) return true;
  if (GATE_OWNER_TRUST_TESTS.some((g) => globToRe(g).test(file))) return true;
  // owner_confirm_paths 가 없는 구버전 정책은 그 버전의 계약(경계 전체 = 기존 Owner 확인 경로)으로 판정한다. 키가 없다고 경계를 허용하지 않는다.
  if (!Array.isArray(delta.owner_confirm_paths)) return isBoundaryPath(file, delta);
  // m-02: 목록 항목은 비어 있지 않은 문자열이어야 한다. 하나라도 깨졌으면 보호 누락을 막으려고 모든 파일을 Owner 확인 대상으로 본다.
  if (!delta.owner_confirm_paths.every(isNonEmptyString)) return true;
  // RPL-540 D1: 일반 가드 테스트(owner_confirm_test_globs)는 owner 글롭 판정에서만 뺀다. 보안 키워드 판정은 테스트 파일에도 그대로 적용한다(MAJOR-1).
  // 키가 없거나 형식이 틀리면 ownerTestGlobExcluded 가 false 를 돌려 제외가 적용되지 않는다 = 현재 dev 의 판정과 같다(다른 파일 판정은 바뀌지 않는다).
  const testGlobExcluded = ownerTestGlobExcluded(file, delta);
  // 예외 목록은 "완화"만 하므로 형식이 깨지면 무시한다(무시 = 더 엄격한 쪽). 예외는 owner 글롭·키워드만 풀고 보호 규칙·신뢰 루트는 풀지 않는다.
  if (!isOwnerExcepted(file, delta)) {
    if (!testGlobExcluded && delta.owner_confirm_paths.some((g) => globToRe(g).test(file))) return true;
    const lower = file.toLowerCase();
    if (delta.boundary_path_keywords.some((k) => lower.includes(k))) return true;
  }
  return false;
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim() !== "";
}

// RPL-540 D1: 일반 가드 테스트 제외 판정. '..'·절대 경로는 일치하지 않는다(우회 경로 차단). 보호 테스트 목록은 정책 글롭보다 우선한다.
export function ownerTestGlobExcluded(file, delta) {
  if (typeof file !== "string" || file.startsWith("/") || file.split("/").includes("..")) return false;
  const globs = delta?.owner_confirm_test_globs;
  if (!Array.isArray(globs) || globs.length === 0 || !globs.every(isNonEmptyString)) return false;
  if (OWNER_TEST_GLOB_DENY.some((g) => globToRe(g).test(file))) return false;
  return globs.some((g) => globToRe(g).test(file));
}

// 검증된 advisory 예외만 인정한다. 항목이 하나라도 형식이 깨졌으면 그 항목은 무시한다(예외가 줄어드는 방향 = fail-closed).
function isOwnerExcepted(file, delta) {
  const list = delta.owner_confirm_exceptions;
  if (!Array.isArray(list)) return false;
  return list.some((e) => e && typeof e === "object" && isNonEmptyString(e.path) && isNonEmptyString(e.class) && isNonEmptyString(e.basis) && e.path === file);
}

function gateExternalProblem({ grade, prGrade, repo, base, paths, policy, bp }) {
  const allowed = bp?.externalReview?.allowedGrades ?? [];
  const gateRepos = bp?.externalReview?.gateRepos ?? [];
  if (![grade, prGrade, "gate"].every((g) => allowed.includes(g))) {
    return `gate 외부 검수는 정책(external_review.allowed_grades)에 gate 가 있을 때만 인정됩니다(허용: ${allowed.join("·") || "없음"})`;
  }
  if (!gateRepos.includes(repo)) {
    return `gate 외부 검수는 정책 gate_repos 에 등록된 저장소에서만 인정됩니다(저장소: ${repo ?? "알 수 없음"})`;
  }
  if (base !== GATE_EXTERNAL_BASE || !isIntegrationBase(repo, base, bp)) {
    return `gate 외부 검수는 base 가 정확히 ${GATE_EXTERNAL_BASE} 인 PR 에서만 인정됩니다(base: ${base ?? "알 수 없음"}, main·master 거부)`;
  }
  const owner = paths.filter((f) => isOwnerConfirmPath(f, policy));
  if (owner.length > 0) {
    return `gate 외부 검수는 Owner 확인 경로(보호 규칙·경계·신뢰 루트)가 바뀐 PR 에서 인정하지 않습니다(${owner.slice(0, 3).join(", ")}). 관측 가능한 독립 검수가 필요합니다`;
  }
  return null;
}

function externalCover(receipt, grade, opts = {}, policy = null) {
  const problem = externalCoverProblem({
    grade, prGrade: receipt.grade, repo: opts.repo, base: opts.base, changedPaths: opts.externalChanged, policy, branchPolicy: opts.branchPolicy ?? null,
    pathsReason: opts.externalReason ?? null,
  });
  if (problem) return { ok: false, reason: RECEIPT_REASON.evidence, message: `${EVIDENCE_TAG}: ${problem}` };
  if (grade === "gate" || receipt.grade === "gate") return { ok: true, via: GATE_EXTERNAL_VIA, warning: GATE_EXTERNAL_WARNING };
  return { ok: true, via: `external+${advisoryVia(grade)}` };
}

// RPL-526 B(환경 오류와 정책 거부 구분): 외부 검수의 변경 파일을 못 구한 이유를 사람이 조치할 수 있는 말로 돌려준다.
// 정책 거부가 아니라 환경·조회 문제다. 예: 저장소 밖 실행, 로컬 origin/<base> 가 PR base 와 다름(base 최신화 필요), git 객체 없음.
export function externalPathsReason(cwd, base, head, apiBaseSha) {
  if (typeof base !== "string" || !BRANCH_NAME_RE.test(base)) return "base 브랜치 이름을 확인하지 못해 변경 파일을 판정할 수 없습니다(환경 확인 필요)";
  if (!SHA_RE.test(apiBaseSha ?? "")) return "PR base SHA 를 GitHub 에서 확인하지 못해 변경 파일을 판정할 수 없습니다(조회 실패, 다시 실행)";
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, stdio: ["ignore", "ignore", "ignore"], timeout: GIT_TIMEOUT_MS, env: isolatedGitEnv() });
  } catch {
    return `저장소 밖에서 실행했습니다(cwd: ${cwd}). 대상 저장소 작업 트리 안에서 다시 실행하세요(환경 오류)`;
  }
  const localRef = exactRefSha(cwd, `refs/remotes/origin/${base}`);
  if (!localRef) return `로컬 origin/${base} 기준이 없습니다. git fetch 후 다시 실행하세요(환경 오류)`;
  if (localRef !== apiBaseSha) return `base 최신화 필요: 로컬 origin/${base}(${localRef.slice(0, 12)})가 PR base(${apiBaseSha.slice(0, 12)})와 다릅니다(origin/${base} 가 앞섰을 수 있음). git fetch 후 다시 실행하세요`;
  return "변경 파일을 git 에서 확인하지 못했습니다(base 커밋 객체·merge-base 조회 실패, fail-closed)";
}

// RPL-526 B: Owner 승인 기반 병합이 저장소에서 켜져 있는지(정책의 owner_approval 로그인이 1명 이상). 기본은 꺼짐(fail-closed).
export function ownerApprovalEnabled(bp, repo) {
  return (bp?.ownerApproval?.repos?.[repo]?.logins?.length ?? 0) > 0;
}

// RPL-526 B: Owner 승인 판정. 보호 목록에 걸린 파일이 있을 때 같은 HEAD 의 신뢰 Owner APPROVED 가 있어야 통과한다.
// 판정 로직은 check-rules-snapshot-approval 의 evaluateApproval 을 그대로 쓴다(최신 확정 리뷰, 본인 승인 제외, commit_id 일치).
// evaluateApproval 은 보호 규칙 파일이 하나라도 있어야 판정하므로 PROTECTED_PATHS[0] 한 개를 넣는다(검사 대상은 ownerPaths 로 이미 정해졌다).
export function ownerApprovalDecision({ ownerPaths, reviews, headSha, prAuthor, logins }) {
  if (!Array.isArray(reviews)) return "Owner 승인 리뷰를 GitHub 에서 읽지 못해 거부합니다(fail-closed, 다시 실행)";
  if (!Array.isArray(logins) || logins.length === 0) return "Owner 로그인 목록이 없어 Owner 승인을 판정할 수 없습니다(fail-closed)";
  // 작성자를 모르면 본인 승인 제외를 적용할 수 없으므로 거부한다(evaluateApproval 을 고치지 않고 호출 측에서 막는다).
  if (!isNonEmptyString(prAuthor)) return "PR 작성자를 GitHub 에서 확인하지 못해 Owner 승인을 판정할 수 없어 거부합니다(fail-closed)";
  const r = evaluateApproval({ files: [{ filename: PROTECTED_PATHS[0] }], reviews, headSha, prAuthor, ownerLogins: logins, invalidOwners: [] });
  if (r.ok) return null;
  return `Owner 확인 경로(${ownerPaths.slice(0, 3).join(", ")})가 바뀌어 head ${String(headSha).slice(0, 12)}에 대한 Owner APPROVED 가 필요합니다. AI 는 승인을 만들거나 대신하지 않습니다.\n${r.message}`;
}

// RPL-526 B: 이 PR 의 리뷰 목록을 페이지마다 읽는다(읽기 전용 GitHub API). 실패하면 throw 하고 호출자가 거부한다.
export function listPrReviews(repo, pr, cwd, env = process.env) {
  const rows = [];
  for (let page = 1; page <= 100; page++) {
    const text = execFileSync("gh", ["api", `repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`], {
      cwd, env, encoding: "utf8", timeout: GIT_TIMEOUT_MS * 3, stdio: ["ignore", "pipe", "ignore"],
    });
    const batch = JSON.parse(text);
    if (!Array.isArray(batch)) throw new Error("reviews 응답 형식 오류");
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
  throw new Error("reviews 페이지 상한 초과");
}

// RPL-511: 검수 전 외부 검수 적격성(쓰기 없음). 영수증을 만들지 않고, 같은 externalCoverProblem 으로 판정만 한다.
// full: PR 등급 = 기존 full 이력과 이번 등급의 최대. delta: PR 등급 = 기존 full 이력 최대(이력이 없으면 거부, delta 는 full 위에서만 인정).
// 주의: delta 의 기준 full 판정(MERGE_READY·조상 관계)은 verify 가 추가로 본다. 여기서는 판정하지 않는다.
export function externalEligibilityForPr({ repo, pr, sha, base, baseSha, grade, reviewKind = "full", root, cwd = process.cwd(), policy, branchPolicy = null }) {
  if (!GRADE_ORDER.includes(grade)) return { ok: false, reason: `검수 등급 ${grade} 을(를) 알 수 없습니다`, prGrade: null };
  const fulls = loadPrHistory(root, repo, pr);
  if (reviewKind === "delta" && fulls.length === 0) {
    return { ok: false, reason: "기준 full 검수 기록이 없어 delta 외부 검수를 판정할 수 없습니다(fail-closed)", prGrade: null };
  }
  const prGrade = maxGrade([...fulls, { grade }]);
  const changedPaths = externalChangedPaths(cwd, base, sha, baseSha);
  const pathsReason = Array.isArray(changedPaths) ? null : externalPathsReason(cwd, base, sha, baseSha);
  const problem = externalCoverProblem({ grade: reviewKind === "delta" ? grade : prGrade, prGrade, repo, base, changedPaths, policy, branchPolicy, pathsReason });
  return problem ? { ok: false, reason: problem, prGrade } : { ok: true, reason: "외부 검수 인정 조건 충족", prGrade };
}

// 영수증 판정. 통과면 { ok: true }, 아니면 { ok: false, reason, message }.
// 순서: 형식 → 대상 일치(repo·PR·HEAD) → 판정·지적 → 검수자 등급 → delta 규칙 → 검수자 독립성.
// privatePolicy: 검증된 활성 비공개 정책(review_grades 있음)이면 그 허용 목록으로 판정한다. null이면 legacy(DEC-077) 판정.
// ctx: buildCheckContext 결과(PR full 이력과 delta 의 변경 파일). 없으면 영수증 자신만 이력으로 본다.
// opts.skipReviewerPolicy: true 이면 검수자 등급 판정만 생략한다(서버 측 검증). 나머지 규칙은 모두 그대로 적용한다.
// RPL-511 MAJOR-03: STRICT 등급(high·gate·expert)의 별칭 정규화 영수증은 인정하지 않는다. 외부 검수·ADVISORY 는 대상이 아니다.
// 현재 영수증과 Delta 의 기준 full 영수증 모두에 같은 기준을 쓴다. 문제가 없으면 null.
export function strictAliasProblem(receipt, opts = {}) {
  if (receipt.reviewer_provider === EXTERNAL_PROVIDER) return null;
  if (evidenceModeFor(opts.branchPolicy ?? null, receipt.grade) === "ADVISORY") return null;
  const normalized = receipt.reviewer_model_resolution === "ALIAS"
    || (receipt.reviewer_model_requested !== undefined && receipt.reviewer_model_requested !== receipt.reviewer_model);
  if (!normalized) return null;
  return `${receipt.grade} 등급(STRICT) 영수증의 검수 모델이 별칭으로 정규화되어 있어 인정하지 않습니다(요청 ${receipt.reviewer_model_requested} → 기록 ${receipt.reviewer_model}). 정식 모델 ID로 다시 기록하세요`;
}

export function checkReceipt(receipt, expect, policy, privatePolicy = null, ctx = null, opts = {}) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  const shape = receiptShapeProblem(receipt);
  if (shape) return fail(RECEIPT_REASON.invalid, `검수 기록 형식 오류: ${shape}`);
  // RPL-401 F1: 저장된 Codex 바인딩이 영수증과 어긋나면 등급과 무관하게 거부한다(강도 UNKNOWN 으로 낮추는 것으로는 막히지 않는다).
  if (receipt.codex_runner_binding !== undefined && !runnerBindingMatches(receipt)) {
    return fail(RECEIPT_REASON.mismatch, "Codex 실행 결과의 바인딩(repo·pr·sha·reviewer_id)이 이 검수 기록과 다릅니다. 다른 검수 결과가 섞였으므로 거부합니다");
  }
  if (receipt.repo !== expect.repo || receipt.pr !== expect.pr) {
    return fail(RECEIPT_REASON.mismatch, `검수 기록 대상 불일치: ${receipt.repo}#${receipt.pr} / 요청 ${expect.repo}#${expect.pr}`);
  }
  if (receipt.head_sha !== expect.sha) {
    return fail(RECEIPT_REASON.mismatch, `검수 HEAD 불일치: 검수 기록 ${receipt.head_sha} / 병합 요청 ${expect.sha}`);
  }
  // RPL-495 후속: base 가 주어졌는데 통합 브랜치가 아니면(main·그 밖·알 수 없음=null) 영수증과 무관하게 거부한다. fail-closed.
  if (opts.base !== undefined && !isIntegrationBase(opts.repo ?? expect.repo, opts.base, opts.branchPolicy ?? null)) {
    return fail(RECEIPT_REASON.insufficient, `${OWNER_CONFIRM_BASE_MESSAGE}(base: ${opts.base ?? "알 수 없음"})`);
  }
  if (receipt.review_kind !== "delta" && ctx && ctx.tailMatches === false) {
    return fail(RECEIPT_REASON.invalid, "검수 기록이 이 PR 이력의 마지막 full 항목과 다릅니다(기록 순서 불일치 또는 이력 누락). 다시 기록하세요");
  }
  // RPL-511 MAJOR-3: STRICT 등급의 별칭 정규화 영수증 거부(현재 영수증·Delta 기준 full 공통 판정).
  const strictProblem = strictAliasProblem(receipt, opts);
  if (strictProblem) return fail(RECEIPT_REASON.rejected, strictProblem);
  if (receipt.verdict !== REQUIRED_VERDICT) {
    return fail(RECEIPT_REASON.rejected, `검수 판정이 ${REQUIRED_VERDICT}가 아닙니다: ${receipt.verdict}`);
  }
  if (receipt.findings.blocker > 0 || receipt.findings.major > 0) {
    // RPL-460: 검수 실패(지적)와 증거 부족(강도 미확인)을 메시지에서 구분한다.
    return fail(RECEIPT_REASON.rejected, `검수 실패(BLOCKER/MAJOR): BLOCKER ${receipt.findings.blocker}건, MAJOR ${receipt.findings.major}건이 남아 있습니다`);
  }
  const isDelta = receipt.review_kind === "delta";
  // D1(c): 이 PR의 full 이력 최대 등급이 영수증 등급과 같아야 한다. 같은 SHA 재기록·하향 기록은 여기서 막힌다.
  const fulls = ctx ? ctx.fulls : [receipt];
  if (fulls.length === 0) return fail(RECEIPT_REASON.insufficient, "기준 full 검수 기록이 없습니다. 이 PR의 full 검수 기록이 먼저 있어야 합니다");
  const gradeProblem = gradeMismatchProblem(receipt.grade, fulls);
  if (gradeProblem) return fail(RECEIPT_REASON.insufficient, gradeProblem);
  const prGrade = maxGrade(fulls);
  // delta 는 검수자가 delta 등급을 판정했는지 본다. PR 등급 자체는 full 이력이 증명한다.
  const grade = isDelta ? receipt.delta_grade : receipt.grade;
  const external = receipt.reviewer_provider === EXTERNAL_PROVIDER;
  const cover = external
    ? externalCover(receipt, grade, opts, policy)
    : reviewerCovers(coverTuple(receipt, opts), grade, policy, privatePolicy, opts);
  if (!cover.ok) return cover;
  if (isDelta && !ctx) return fail(RECEIPT_REASON.insufficient, "delta 검수는 PR 이력 맥락(ctx) 없이 판정할 수 없습니다(fail-closed)");
  if (isDelta) {
    const d = deltaChecks(receipt, ctx, policy, privatePolicy, prGrade, opts);
    if (!d.ok) return d;
  }
  if (typeof receipt.reviewer_id !== "string" || receipt.reviewer_id === "") {
    return fail(RECEIPT_REASON.rejected, "reviewer_id가 없어 독립 검수인지 확인할 수 없습니다");
  }
  if (typeof receipt.writer_id !== "string" || receipt.writer_id === "") {
    return fail(RECEIPT_REASON.rejected, "writer_id가 없어 독립 검수인지 확인할 수 없습니다");
  }
  if (receipt.reviewer_id === receipt.writer_id) {
    return fail(RECEIPT_REASON.rejected, "검수자와 작성자가 같아 독립 검수로 인정하지 않습니다");
  }
  if (external) {
    // RPL-511: 외부 검수는 기록자(recorded_by)도 작성자와 달라야 한다. 검수자 라벨은 reviewer_id 와 같아야 한다(두 필드로 우회 금지).
    if (receipt.external_reviewer !== receipt.reviewer_id) return fail(RECEIPT_REASON.rejected, "외부 검수자 라벨(external_reviewer)이 reviewer_id 와 달라 인정하지 않습니다");
    if (receipt.recorded_by === receipt.writer_id || receipt.external_reviewer === receipt.writer_id) {
      return fail(RECEIPT_REASON.rejected, "외부 검수의 기록자 또는 검수자가 작성자와 같아 독립 검수로 인정하지 않습니다");
    }
    if (sha256Hex(receipt.verdict_text) !== receipt.verdict_text_sha256) {
      return fail(RECEIPT_REASON.rejected, "외부 검수 판정 원문의 sha256 이 기록과 달라 변조로 보고 거부합니다");
    }
    const textProblem = externalSummaryProblem(receipt, { base: opts.base });
    if (textProblem) return fail(RECEIPT_REASON.rejected, `외부 검수 ${textProblem}`);
    if (!ownerReferencesSummary(receipt)) return fail(RECEIPT_REASON.rejected, "외부 검수의 Owner 확인(owner_confirmation)이 구조화 요약 해시를 가리키지 않습니다");
  }
  // via: UNKNOWN 이 완화(dev+low)로 통과했을 때만 붙는다. 판정 출력의 허용 사유 줄에 쓴다.
  // RPL-511 세 갈래 라벨: 강도 미확인 허용(unknown-advisory, 경고 1회), 관측 강도 + 비공개 정책 대조(policy-proof), 관측 강도(observed).
  // 강도 조건이 없는 등급의 UNKNOWN 통과는 unknown-no-condition 이다.
  if (cover.via) return { ok: true, via: cover.via, evidence: EVIDENCE_PATH.unknownAdvisory, warning: cover.warning ?? advisoryWarning(grade) };
  // RPL-401 F2: 라벨은 저장 필드가 아니라 실제로 인정한 강도(effortFields, 바인딩·출처 검사 통과 값)로 정한다.
  // RPL-544 P2: 요청 강도로 적격을 본 판정은 관측(observed)이라고 쓰지 않는다. 관측 강도는 여전히 UNKNOWN 이다.
  if (!external && coverTuple(receipt, opts).requestedMode) {
    // RPL-544 P2 + RPL-511: 요청 강도로만 통과한 판정(관측 UNKNOWN)은 통합 브랜치 대상이면 ADVISORY 경고를 남긴다(병합은 막지 않는다).
    // 등급을 가리지 않는다: 실행 강도를 확인하지 못한 채 통과하는 모든 등급이 같은 경고를 받아야 한다.
    return opts.base !== undefined
      ? { ok: true, evidence: EVIDENCE_PATH.requestedEligible, warning: REQUESTED_INTEGRATION_WARNING }
      : { ok: true, evidence: EVIDENCE_PATH.requestedEligible };
  }
  // RPL-544 R2 MINOR 3: 라벨은 판정이 실제로 쓴 관측 강도와 같은 해석을 따른다(원격 미러는 remoteObservedEffort). 판정 결과는 바꾸지 않는다.
  const observedValue = opts.skipReviewerPolicy === true ? remoteObservedEffort(receipt) : effortFields(receipt).effective;
  const observed = observedValue !== EFFORT_UNKNOWN;
  const evidence = !observed
    ? EVIDENCE_PATH.unknownNoCondition
    : privatePolicy !== null && privatePolicy !== undefined ? EVIDENCE_PATH.policyProof : EVIDENCE_PATH.observed;
  return { ok: true, evidence };
}

// 병합 직전 검증의 단일 진입점. 파일 읽기와 로컬 git diff(delta 전용)를 쓴다. 경로 허용 목록이 있는 저장소만 PR 사실을 GitHub 읽기 API 로 확인한다(RPL-526 R2).
export function verifyReviewReceipt({ repo, pr, sha, env = process.env, policyPath = DEFAULT_POLICY_PATH, policyTrust, policySnapshot, harnessDevSha, root, cwd = process.cwd(), base: baseRef, baseSha, resolveBase, branchPolicy, prFacts, ownerReviews, mergeIntent = false }) {
  // RPL-366 R3 B: 정책 출처는 하네스 고정 스냅샷 하나다. 브랜치 정책과 경계·등급 정책이 같은 SHA 에서 읽힌다.
  const trust = policyTrust ?? (policyPath === DEFAULT_POLICY_PATH ? "base-ref" : "file");
  let snap = policySnapshot ?? null;
  let policy;
  let bp;
  try {
    if (trust === "base-ref") snap = snap ?? harnessSnapshot(policyPath);
    // RPL-511: 통합 브랜치·병합 방식은 정책 파일에서 읽는다(호출자가 넘기면 그 값을 쓴다).
    bp = branchPolicy ?? (trust === "base-ref" ? loadBranchPolicy(policyPath, { trust: "base-ref", snapshot: snap }) : loadBranchPolicy(policyPath, { trust: "file" }));
    policy = loadReviewPolicyTrusted(policyPath, { trust, snapshot: snap ?? undefined, harnessDevSha });
  } catch (e) {
    return { ok: false, stopped_reason: e.reason ?? RECEIPT_REASON.policy, message: e.message };
  }
  // RPL-526 R2(M-01·M-04): 경로 허용 목록이 있는 저장소의 병합은 같은 PR 사실(한 번 고정)로 HEAD·Base·경로를 먼저 확인한다.
  // 훅·pr-finish·CLI 가 모두 이 함수를 거치므로 판정이 같다. 사실을 못 얻으면 거부한다(fail-closed).
  // RPL-526 B: 경로 허용 목록 저장소이거나 Owner 승인 병합이 켜진 저장소는 같은 PR 사실(한 번 고정)로 판정한다.
  // RPL-526 M-02(A): "보호 대상인가"(판정)와 "Owner 승인 기능이 켜졌는가"(설정)를 분리한다.
  // 병합 경로(base 가 있는 호출: 훅·pr-finish·CLI·STRICT 내부 경로)는 기능 설정과 무관하게 보호 판정을 한다.
  const ownerOn = ownerApprovalEnabled(bp, repo);
  const pathGuarded = bp?.pathGuard?.repos?.[repo] !== undefined;
  const mergePath = typeof baseRef === "string";
  // RPL-526 R3(M-02 필수 2): 병합 판정(mergeIntent)은 base 이름이 없으면 거부한다.
  // 차이: 진단용 verify(CLI 조회, 병합 아님)는 base 없이 호출해도 기존처럼 영수증 판정까지 간다. 병합 호출자(훅·pr-finish)는 반드시 mergeIntent 를 준다.
  if (mergeIntent && !mergePath) return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: "병합 판정에는 base 브랜치 이름이 필요합니다(fail-closed, 진단 조회와 다름)" };
  if (pathGuarded || ownerOn || mergePath) {
    const facts = prFacts ? prFacts() : prMergeFacts(repo, pr, cwd, env);
    if (!facts) return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: "PR 사실을 GitHub 에서 확인하지 못해 거부합니다(fail-closed)" };
    // RPL-526 R3(M-02 필수 1): PR 사실을 읽은 모든 경로에서 HEAD·Base 이름·Base SHA 를 대조한다. Owner 기능 ON/OFF 와 무관하다.
    // 이전에는 Owner 기능이 꺼진 병합 경로에서 사실만 읽고 대조하지 않았다.
    if (facts.headSha !== sha) return { ok: false, stopped_reason: RECEIPT_REASON.mismatch, message: "PR HEAD 가 검사 대상 SHA 와 다릅니다" };
    if (typeof baseRef === "string" && facts.baseRef !== baseRef) return { ok: false, stopped_reason: RECEIPT_REASON.mismatch, message: "PR base 이름이 검사 대상과 다릅니다" };
    // RPL-526 R3(#482 M-04): 호출자가 넘긴 Base SHA 와 PR 사실의 Base SHA 가 같아야 한다. 경로마다(훅·pr-finish·CLI) 같은 계약이다.
    if (typeof baseSha !== "string" || facts.baseSha !== baseSha) return { ok: false, stopped_reason: RECEIPT_REASON.mismatch, message: "PR Base SHA 가 검사 대상 Base SHA 와 다르거나 확인되지 않았습니다" };
    if (pathGuarded) {
      const problem = pathGuardProblem(repo, facts.files, bp);
      if (problem) return { ok: false, stopped_reason: RECEIPT_REASON.rejected, message: problem };
    }
    // RPL-526 B/M-02: Owner 확인 경로가 바뀐 PR 은 Owner 승인 기능이 켜진 저장소에서만 AI 가 병합할 수 있다.
    // 기능이 꺼졌거나 정책 형식이 깨졌으면(logins 없음) 거부해 Owner 가 직접 처리하게 한다(fail-closed).
    const ownerPaths = facts.files.filter((f) => isOwnerConfirmPath(f, policy));
    if (ownerPaths.length > 0) {
      if (!ownerOn) {
        return { ok: false, stopped_reason: RECEIPT_REASON.rejected, message: `Owner 확인 경로(${ownerPaths.slice(0, 3).join(", ")})가 바뀌었지만 이 저장소의 Owner 승인 병합이 꺼져 있거나 정책 형식이 맞지 않아 AI 병합을 거부합니다. Owner 가 직접 처리하세요(fail-closed)` };
      }
      let reviews = null;
      try {
        reviews = ownerReviews ? ownerReviews() : listPrReviews(repo, pr, cwd, env);
      } catch {
        reviews = null;
      }
      const problem = ownerApprovalDecision({ ownerPaths, reviews, headSha: sha, prAuthor: facts.prAuthor ?? null, logins: bp.ownerApproval.repos[repo].logins });
      if (problem) return { ok: false, stopped_reason: RECEIPT_REASON.rejected, message: problem };
    }
  }
  let file;
  let rootDir;
  try {
    rootDir = root ?? receiptRoot(env);
    file = receiptFilePath(rootDir, repo, pr);
  } catch (e) {
    return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: e.message };
  }
  let text;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: "검수 기록 경로가 일반 파일이 아닙니다" };
    }
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") {
      return { ok: false, stopped_reason: RECEIPT_REASON.missing, message: `검수 기록이 없습니다(PR #${pr}, HEAD ${sha.slice(0, 12)}). 등급에 맞는 독립 검수를 받고 record 하세요` };
    }
    return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: `검수 기록을 읽지 못했습니다: ${e.code ?? e.message}` };
  }
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: "검수 기록 JSON이 깨졌습니다" };
  }
  let ctx;
  try {
    ctx = buildCheckContext(receipt, { root: rootDir, cwd });
  } catch (e) {
    return { ok: false, stopped_reason: e.reason ?? RECEIPT_REASON.invalid, message: e.message };
  }
  // PR base: 호출자가 주지 않으면 resolveBase 로 한 번만 조회한다. 조회 실패는 null 이고, null 이면 통합 브랜치가 아니므로 거부한다(fail-closed).
  // base 를 아예 모르는 호출(CLI verify 등)은 base 검사를 하지 않는다. UNKNOWN 완화만 base 가 있어야 열린다.
  let base = baseRef;
  if (base === undefined && typeof resolveBase === "function") {
    base = resolveBase() ?? null;
  }
  // 외부 영수증(이 PR 의 어떤 full 이든)이 판정 근거에 들어가면 PR 변경 파일을 base 와 대조해 경계 여부를 직접 본다.
  const usesExternal = receipt.reviewer_provider === EXTERNAL_PROVIDER || ctx.fulls.some((f) => f.reviewer_provider === EXTERNAL_PROVIDER);
  const externalChanged = usesExternal && typeof base === "string" ? externalChangedPaths(cwd, base, receipt.head_sha, baseSha) : undefined;
  // RPL-526 B: 변경 파일을 못 구한 이유(환경·base 최신화 필요 등)를 사람이 조치할 수 있게 돌려준다.
  const externalReason = usesExternal && typeof base === "string" && !Array.isArray(externalChanged) ? externalPathsReason(cwd, base, receipt.head_sha, baseSha) : null;
  let privatePolicy;
  try {
    privatePolicy = loadPrivateReviewGrades(env);
  } catch (e) {
    return { ok: false, stopped_reason: e.reason ?? RECEIPT_REASON.policy, message: e.message };
  }
  // RPL-544 P2: 병합 경로는 관측 강도 UNKNOWN 만으로 차단하지 않고 요청 강도로 적격을 판정한다(훅·pr-finish·CLI 공통).
  const result = checkReceipt(receipt, { repo, pr, sha }, policy, privatePolicy, ctx, { base, repo, branchPolicy: bp, externalChanged, externalReason, eligibilityEffort: "requested" });
  if (!result.ok) return { ok: false, stopped_reason: result.reason, message: result.message };
  // RPL-401: Claude 검수 영수증(reviewer_provider 생략 또는 claude)은 검수 실행(agentId)에 결합되어야 한다.
  // Codex 영수증은 Codex 실행 결과(바인딩 + 성공 관측)가 있어야 한다. 외부(external) 영수증은 기존 규칙을 그대로 쓴다.
  // 대상은 현재 영수증과, delta 면 기준 full(이력의 마지막 항목)이다. 결합 없음은 날짜와 무관하게 거부한다(fail-closed).
  const bindTargets = [receipt];
  if (receipt.review_kind === "delta" && ctx.fulls.length > 0) bindTargets.push(ctx.fulls[ctx.fulls.length - 1]);
  for (const target of bindTargets) {
    const provider = target.reviewer_provider ?? DEFAULT_PROVIDER;
    if (provider === "codex") {
      const codexProblem = codexRunBindingProblem(target);
      if (codexProblem) return { ok: false, stopped_reason: RECEIPT_REASON.rejected, message: `Codex 실행 결합 없음: ${codexProblem}` };
      continue;
    }
    if (provider !== DEFAULT_PROVIDER) continue;
    const bindProblem = agentBindingProblem(target, { root: rootDir, projectsRoot: claudeProjectsRoot(env) });
    if (bindProblem) return { ok: false, stopped_reason: RECEIPT_REASON.rejected, message: `검수자 실행 ID 결합 확인 실패: ${bindProblem}` };
  }
  // RPL-495: UNKNOWN 이 허용 사유로 통과했으면 판정 출력에 그 사유를 명시한다(요청값을 실제 강도로 기록하지 않는다).
  // RPL-511: 판정 라벨(evidence)과 경고(warning, 한 번만 출력)를 함께 돌려준다.
  const out = { ok: true, receipt, evidence: result.evidence };
  if (result.via) out.note = `UNKNOWN 허용 사유: ${result.via}(RPL-495)`;
  if (result.warning) out.warning = result.warning;
  return out;
}

function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}

// 영수증 기록. 형식이 맞으면 원자적으로 쓴다(임시 파일 → rename). 판정 통과 여부는 저장과 무관하다.
// 최신 영수증(pr-N.json)은 덮어쓴다. full 영수증은 이력 디렉터리에 추가만 한다(같은 SHA 재기록도 덮어쓰지 않는다, D1).
export function writeReviewReceipt(receipt, { root }) {
  const shape = receiptShapeProblem(receipt);
  if (shape) throw new ReceiptError(RECEIPT_REASON.invalid, `검수 기록 형식 오류: ${shape}`);
  const sourceProblem = sourceShapeProblem(receipt.source);
  if (sourceProblem) throw new ReceiptError(RECEIPT_REASON.invalid, `검수 기록 형식 오류: ${sourceProblem}`);
  const file = receiptFilePath(root, receipt.repo, receipt.pr);
  // N2: full 은 이력에 먼저 추가하고 최신 파일을 나중에 쓴다. 중간에 끊겨도 최신이 이력보다 앞서지 않는다.
  if (receipt.review_kind !== "delta") appendFullReceipt(root, receipt);
  writeJsonAtomic(file, receipt);
  return file;
}

function appendFullReceipt(root, receipt) {
  const dir = fullsDirPath(root, receipt.repo, receipt.pr);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 20; attempt++) {
    const names = fs.readdirSync(dir).filter((n) => /^\d{8}-/.test(n));
    const next = names.reduce((m, n) => Math.max(m, Number(n.slice(0, 8))), 0) + 1;
    const file = path.join(dir, `${String(next).padStart(8, "0")}-${receipt.head_sha}.json`);
    try {
      fs.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      return file;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  throw new ReceiptError(RECEIPT_REASON.invalid, "검수 기록 이력 파일 이름을 정하지 못했습니다");
}
