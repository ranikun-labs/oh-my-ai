// RPL-366: 독립 검수 영수증(review receipt) 기록·검증 모듈.
// 병합 직전에 "등급에 맞는 독립 검수를 같은 HEAD에서 받았다"는 기록이 있는지 확인한다.
//
// 한계(정직하게): 영수증은 사용자 로컬 파일이라 서명이 없다. 같은 머신의 AI가 위조할 수 있다.
// 보안 경계가 아니라 "깜빡 방지" 장치다. 기본 거부(fail-closed) 방향으로만 판정한다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveUserLocalStateRoot } from "./user-local-state.mjs";
import { loadExecutionPolicy, resolveReviewGrade, REVIEW_GRADES, EFFORT_LEVELS } from "./model-policy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_POLICY_PATH = path.resolve(HERE, "..", "..", "config", "review-policy.json");
export const RECEIPT_DIRECTORY = "review-receipts";
export const REQUIRED_VERDICT = "MERGE_READY";
// RPL-395: 등급 서열(낮은 → 높은). 영수증 등급은 이 중 하나여야 하고, 검수자는 같은 등급 이상이어야 한다.
export const GRADE_ORDER = REVIEW_GRADES;
export const REVIEWER_PROVIDERS = Object.freeze(["codex", "claude"]);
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
export const FALLBACK_EVIDENCE_MODE = Object.freeze({ default: "STRICT", grades: Object.freeze({ low: "ADVISORY" }) });
// 판정 세 갈래 라벨(결과 evidence 필드): observed(관측 강도로 판정), policy-proof(관측 강도 + 비공개 정책 대조),
// unknown-advisory(강도 미확인, ADVISORY 허용, 경고 1회), unknown-no-condition(강도 조건 없는 등급이라 UNKNOWN 무관).
export const EVIDENCE_PATH = Object.freeze({ observed: "observed", policyProof: "policy-proof", unknownAdvisory: "unknown-advisory", unknownNoCondition: "unknown-no-condition" });
export function advisoryVia(grade) {
  return grade === "low" ? UNKNOWN_ALLOW_LABEL : `ADVISORY+${grade}`;
}
export function advisoryWarning(grade) {
  return `경고: ${grade} 등급 영수증의 검수 강도를 확인하지 못해(UNKNOWN) ADVISORY 로 허용했습니다. 실행 강도를 런타임에서 확인해 기록하세요`;
}
// RPL-511: 통합 브랜치·병합 방식은 config/review-policy.json 의 조직 정책 값이다. 키가 없거나 형식이 틀리면 아래 기본값(코드)으로 돌아간다.
// 기본값은 정책 파일이 없을 때의 동작과 같다. 기본값도 안전 계약을 어기지 않는다(main 은 통합 브랜치가 될 수 없다).
// RPL-264: oh-my-ai 도 dev 를 통합 브랜치로 인정한다(master 유지, main 불가). 정책 파일이 없을 때의 기본값이다.
export const FALLBACK_INTEGRATION_BASES = Object.freeze({
  default: Object.freeze(["dev"]),
  repos: Object.freeze({ "ranikun-labs/oh-my-ai": Object.freeze(["master", "dev"]) }),
});
// RPL-264 fail-closed: 신뢰 기준(origin/master 의 정책)을 읽지 못하거나 형식이 깨졌을 때 쓰는 기준이다. dev 전환 전의 기준과 같다(oh-my-ai 는 master 만).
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
// RPL-264 trustdev 검수 M1: 신뢰 기준은 origin/master(앵커)이고, origin/dev 는 좁히기만 한다(loadTrustPolicy).
export const TRUST_ANCHOR_REF = "origin/master";
export const NARROW_REF = "origin/dev";
export const TRUST_REFS = Object.freeze([TRUST_ANCHOR_REF, NARROW_REF]);
// 이전 이름(호환). 새 코드는 TRUST_ANCHOR_REF 를 쓴다.
export const BASE_REF = TRUST_ANCHOR_REF;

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

// 정책 파일에서 통합 브랜치·병합 방식을 읽는다. 파일이 없으면 기본값(경고 없음). 형식 오류는 경고를 붙이고 그 키만 기본값으로 둔다.
// 반환: { integration: {default, repos}, mergeMethod, sources: {integration, mergeMethod, evidenceMode} (policy-file|default|failsafe), evidenceMode, path, trust, warnings }.
// trust: "base-ref" 는 신뢰 기준(origin/master 를 기준으로 origin/dev 로 좁히는 값, 아래 loadTrustPolicy)을 읽는다. "file" 은 작업 트리 파일을 읽는다(테스트·진단용).
export function loadBranchPolicy(policyPath = DEFAULT_POLICY_PATH, { trust = "file" } = {}) {
  if (trust === "base-ref") return loadTrustPolicy(policyPath);
  const out = newPolicyOut(policyPath, "file");
  let text;
  try {
    text = fs.readFileSync(policyPath, "utf8");
  } catch (e) {
    // 작업 트리 파일이 없으면 기본값(경고 없음). 그 밖의 읽기 실패는 경고를 붙이고 기본값을 쓴다.
    if (e.code !== "ENOENT") out.warnings.push(`정책 파일을 읽지 못해 기본값을 씁니다: ${e.code ?? e.message}`);
    return out;
  }
  return parsePolicyText(text, out, "file");
}

function newPolicyOut(policyPath, trust) {
  return {
    integration: FALLBACK_INTEGRATION_BASES,
    mergeMethod: FALLBACK_MERGE_METHOD,
    sources: { integration: "default", mergeMethod: "default", evidenceMode: "default" },
    evidenceMode: FALLBACK_EVIDENCE_MODE,
    path: policyPath,
    trust: trust === "base-ref" ? BASE_REF : "file",
    warnings: [],
  };
}

// RPL-264 fail-closed: 신뢰 기준을 못 읽거나 형식이 깨지면 통합 브랜치 목록을 FAILSAFE(oh-my-ai 는 master 만)로 낮추고, 신뢰 라벨을 failsafe 로 표시한다(검수 m2).
function markFailSafe(out, trust) {
  if (trust !== "base-ref") return;
  out.integration = FAILSAFE_INTEGRATION_BASES;
  out.sources.integration = "failsafe";
  out.trust = "failsafe";
}

// 정책 본문(JSON 문자열)을 해석해 out 을 채운다. trust 가 base-ref 면 키 누락·형식 오류는 fail-safe 로 낮춘다.
function parsePolicyText(text, out, trust) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    markFailSafe(out, trust);
    out.warnings.push("정책 파일 JSON 형식이 깨져 기본값을 씁니다");
    return out;
  }
  if (raw?.integration_branches !== undefined) {
    const parsed = parseIntegrationBranches(raw.integration_branches);
    if (parsed.error) {
      markFailSafe(out, trust);
      out.warnings.push(`integration_branches: ${parsed.error} → 기본값 사용`);
    } else {
      out.integration = parsed.value;
      out.sources.integration = "policy-file";
    }
  } else if (trust === "base-ref") {
    // RPL-264 (#430 검수 m1): 신뢰 기준 파일에 integration_branches 키가 없으면 판정 기준을 정할 수 없다. 기본 표로 넓히지 않고 fail-safe 로 낮춘다.
    markFailSafe(out, trust);
    out.warnings.push("신뢰 기준 정책에 integration_branches 키가 없어 fail-safe 기준(master만)을 씁니다");
  }
  // 키가 없으면 기본값(경고 없음, 작업 트리 파일 읽기만 해당). 값이 있는데 rebase 가 아니면 경고하고 rebase 로 둔다(더 넓은 방식으로 넓히지 않는다).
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
  return out;
}

// RPL-264 trustdev 검수 M1: 신뢰 정책은 origin/master 를 기준으로 읽고, origin/dev 는 좁히기만 한다.
// dev 는 보호되지 않아 PR 이 정책을 넓힐 수 있으므로, dev 의 값으로 master 의 허용을 넓히지 않는다.
// 통합 브랜치는 두 쪽의 교집합, 강도 모드는 두 쪽 중 엄격한 값(ADVISORY 는 두 쪽 모두 ADVISORY 일 때만)이다.
// master 를 못 읽거나 형식이 깨지면 fail-safe(master 만)다. origin/dev 가 없거나 정책 파일이 없으면 master 값만 쓴다.
// origin/dev 가 있는데 읽기 자체가 실패하거나 키가 없으면 fail-safe 다(m1: 파일 없음과 다른 오류를 구분한다).
function loadTrustPolicy(policyPath) {
  const out = newPolicyOut(policyPath, "base-ref");
  let top;
  let rel;
  try {
    const dir = path.dirname(policyPath);
    top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS }).trim();
    rel = path.relative(top, policyPath).split(path.sep).join("/");
  } catch {
    markFailSafe(out, "base-ref");
    out.warnings.push("신뢰 기준 저장소를 찾지 못해 fail-safe 기준을 씁니다");
    return out;
  }
  let anchorText;
  try {
    anchorText = readTrustRef(top, TRUST_ANCHOR_REF, rel);
  } catch {
    markFailSafe(out, "base-ref");
    out.warnings.push(`신뢰 기준 ${TRUST_ANCHOR_REF} 를 읽지 못해 fail-safe 기준을 씁니다`);
    return out;
  }
  if (anchorText === null) {
    markFailSafe(out, "base-ref");
    out.warnings.push(`신뢰 기준 ${TRUST_ANCHOR_REF} 에 정책 파일이 없어 fail-safe 기준을 씁니다`);
    return out;
  }
  const anchor = parsePolicyText(anchorText, out, "base-ref");
  // master 는 읽혔지만 쓸 목록이 없다(키 누락·형식 오류). master 가 허용한 것이 없으므로 통합 브랜치를 전혀 열지 않는다.
  // FAILSAFE 상수로 바꾸면 master 에 없는 목록이 열리므로(검수 m3) 빈 목록으로 닫는다.
  if (anchor.sources.integration === "failsafe") return closeAll(anchor, "master 정책의 통합 브랜치 목록을 쓸 수 없어 통합 브랜치를 열지 않습니다");
  anchor.sources.ref = TRUST_ANCHOR_REF;

  let narrowText;
  try {
    narrowText = readTrustRef(top, NARROW_REF, rel);
  } catch {
    return capToFailSafe(anchor, `${NARROW_REF} 의 정책 파일을 읽지 못해 fail-safe 기준을 씁니다`);
  }
  // dev 가 없으면(ref 또는 파일 없음) master 값만 쓴다. 이 경우에도 master 는 dev 허용을 가질 때만 dev 를 연다.
  if (narrowText === null) return anchor;

  const narrow = parsePolicyText(narrowText, newPolicyOut(policyPath, "base-ref"), "base-ref");
  if (narrow.sources.integration === "failsafe") {
    return capToFailSafe(anchor, `${NARROW_REF}: ${narrow.warnings.join("; ")}`);
  }
  // 교집합은 항상 master 목록의 부분집합이다. 비어 있으면 그 범위는 통합 브랜치가 없다(자율 병합 불가)로 닫는다.
  const integration = intersectIntegration(anchor.integration, narrow.integration);
  anchor.integration = integration;
  if (hasEmptyList(integration)) {
    anchor.sources.integration = "failsafe";
    anchor.trust = "failsafe";
    anchor.warnings.push(`${TRUST_ANCHOR_REF} 과 ${NARROW_REF} 의 통합 브랜치 교집합에 빈 목록이 있어 그 범위는 통합 브랜치를 열지 않습니다`);
  } else {
    anchor.sources.integration = "policy-file";
  }
  anchor.evidenceMode = combineEvidence(anchor.evidenceMode, narrow.evidenceMode);
  if (anchor.sources.evidenceMode !== "default" || narrow.sources.evidenceMode !== "default") anchor.sources.evidenceMode = "policy-file";
  anchor.warnings.push(...narrow.warnings);
  anchor.sources.ref = `${TRUST_ANCHOR_REF}+${NARROW_REF}`;
  return anchor;
}

// git 에서 신뢰 ref 의 정책 파일을 읽는다. ref 가 없거나 그 ref 에 파일이 없으면 null(없음), 그 밖의 git 오류는 throw 한다.
function readTrustRef(top, ref, rel) {
  try {
    execFileSync("git", ["-C", top, "rev-parse", "--verify", "-q", `${ref}^{commit}`], { stdio: ["ignore", "ignore", "ignore"], timeout: GIT_TIMEOUT_MS });
  } catch {
    return null;
  }
  const listed = execFileSync("git", ["-C", top, "ls-tree", "--name-only", ref, "--", rel], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS }).trim();
  if (listed === "") return null;
  return execFileSync("git", ["-C", top, "show", `${ref}:${rel}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS });
}

// 통합 브랜치를 전혀 열지 않는 목록(검수 m3): 빈 default, 빈 저장소 항목 없음. 신뢰 기준을 쓸 수 없을 때 master 보다 넓어지지 않게 쓴다.
const NO_INTEGRATION = Object.freeze({ default: Object.freeze([]), repos: Object.freeze({}) });

// 두 통합 브랜치 목록의 교집합. 항상 객체를 돌려준다(빈 목록 가능). 저장소 항목이 한쪽에 없으면 그쪽 default 를 쓴다.
// 결과의 각 목록은 a 의 같은 목록의 부분집합이다(좁히기만 한다).
function intersectIntegration(a, b) {
  const inter = (x, y) => x.filter((v) => y.includes(v));
  const def = inter(a.default, b.default);
  const repos = {};
  for (const repo of new Set([...Object.keys(a.repos), ...Object.keys(b.repos)])) {
    repos[repo] = Object.freeze(inter(a.repos[repo] ?? a.default, b.repos[repo] ?? b.default));
  }
  return Object.freeze({ default: Object.freeze(def), repos: Object.freeze(repos) });
}

function hasEmptyList(integration) {
  return integration.default.length === 0 || Object.values(integration.repos).some((l) => l.length === 0);
}

// 신뢰 기준 master 가 읽혔을 때의 fail-safe: master 목록과 FAILSAFE 상수의 교집합만 남긴다(master 보다 넓어지지 않는다).
function capToFailSafe(anchor, warning) {
  anchor.integration = intersectIntegration(anchor.integration, FAILSAFE_INTEGRATION_BASES);
  anchor.sources.integration = "failsafe";
  anchor.trust = "failsafe";
  anchor.warnings.push(warning);
  return anchor;
}

// master 가 읽혔지만 쓸 목록이 없을 때: 통합 브랜치를 전혀 열지 않는다.
function closeAll(anchor, warning) {
  anchor.integration = NO_INTEGRATION;
  anchor.sources.integration = "failsafe";
  anchor.trust = "failsafe";
  anchor.warnings.push(warning);
  return anchor;
}

// 강도 모드 교집합: 등급별로 두 쪽 중 하나라도 STRICT 면 STRICT, 둘 다 ADVISORY 일 때만 ADVISORY 다(좁히기만 한다).
function combineEvidence(a, b) {
  const grades = {};
  for (const g of GRADE_ORDER) {
    const ma = a.grades[g] ?? "STRICT";
    const mb = b.grades[g] ?? "STRICT";
    grades[g] = ma === "ADVISORY" && mb === "ADVISORY" ? "ADVISORY" : "STRICT";
  }
  return Object.freeze({ default: "STRICT", grades: Object.freeze(grades) });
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
export function unknownEffortAllowedFor(repo, base, grade, branchPolicy = null) {
  const bp = branchPolicy ?? loadActiveBranchPolicy();
  return evidenceModeFor(bp, grade) === "ADVISORY" && isIntegrationBase(repo, base, bp);
}
// RPL-495 후속: 통합 브랜치가 아닌 base(main 승격 포함)로 가는 병합은 영수증이 있어도 AI가 하지 않는다.
export const OWNER_CONFIRM_BASE_MESSAGE = "main 승격·비통합 브랜치 병합은 Owner 확인 대상(AI 병합 금지)";
export const EFFORT_EVIDENCE = Object.freeze(["runtime_observed", "requested_only"]);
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

export function loadReviewPolicy(policyPath = DEFAULT_POLICY_PATH) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(policyPath, "utf8"));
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
export function loadPrivateReviewGrades(env = process.env) {
  const loaded = loadExecutionPolicy(env);
  if (loaded.status !== "VALID" || loaded.policy?.review_grades === undefined) return null;
  return loaded.policy;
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
export function effortFields(r) {
  const requested = r.reviewer_effort_requested ?? r.reviewer_effort;
  const evidence = r.effort_evidence ?? "requested_only";
  const declared = r.reviewer_effort_effective ?? EFFORT_UNKNOWN;
  return { requested, effective: evidence === "runtime_observed" ? declared : EFFORT_UNKNOWN, evidence };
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

// 저장 형식 검사. 문제가 있으면 사유 문자열, 없으면 null.
export function receiptShapeProblem(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return "객체가 아닙니다";
  if (!isValidRepo(r.repo)) return "repo 누락 또는 형식 오류";
  if (!Number.isInteger(r.pr) || r.pr < 1) return "pr 누락 또는 형식 오류";
  if (typeof r.head_sha !== "string" || !SHA_RE.test(r.head_sha)) return "head_sha는 40자리 소문자 hex여야 합니다";
  if (typeof r.verdict !== "string") return "verdict 누락";
  if (!GRADE_ORDER.includes(r.grade)) return `grade는 ${GRADE_ORDER.join("|")} 중 하나여야 합니다`;
  if (r.reviewer_provider !== undefined && !REVIEWER_PROVIDERS.includes(r.reviewer_provider)) return `reviewer_provider는 ${REVIEWER_PROVIDERS.join("|")} 중 하나여야 합니다`;
  if (r.review_kind !== undefined && !REVIEW_KINDS.includes(r.review_kind)) return `review_kind는 ${REVIEW_KINDS.join("|")} 중 하나여야 합니다`;
  if (r.review_kind === "delta") {
    if (typeof r.base_sha !== "string" || !SHA_RE.test(r.base_sha)) return "delta 검수 기록은 base_sha(40자리 소문자 hex)가 필요합니다";
    if (!GRADE_ORDER.includes(r.delta_grade)) return `delta 검수 기록은 delta_grade(${GRADE_ORDER.join("|")})가 필요합니다`;
  }
  if (typeof r.reviewer_model !== "string" || r.reviewer_model === "") return "reviewer_model 누락";
  if (typeof r.reviewer_effort !== "string" || r.reviewer_effort === "") return "reviewer_effort 누락";
  // RPL-460: 강도 증거 필드는 셋이 함께 있거나 셋 다 없어야 한다(옛 영수증은 셋 다 없음).
  if (EFFORT_EVIDENCE_KEYS.some((k) => r[k] !== undefined)) {
    if (r.reviewer_effort_requested !== r.reviewer_effort) return "reviewer_effort_requested는 reviewer_effort(호환 필드)와 같아야 합니다";
    const effortOk = r.reviewer_effort_effective === EFFORT_UNKNOWN || (typeof r.reviewer_effort_effective === "string" && EFFORT_LEVELS.includes(r.reviewer_effort_effective));
    if (!effortOk) return `reviewer_effort_effective는 ${EFFORT_LEVELS.join("|")} 또는 ${EFFORT_UNKNOWN} 이어야 합니다`;
    if (!EFFORT_EVIDENCE.includes(r.effort_evidence)) return `effort_evidence는 ${EFFORT_EVIDENCE.join("|")} 중 하나여야 합니다`;
    // UNKNOWN 은 요청만 있다는 뜻이고, 관측 강도는 runtime_observed 와 짝이어야 한다.
    if ((r.reviewer_effort_effective === EFFORT_UNKNOWN) !== (r.effort_evidence === "requested_only")) {
      return "effort_evidence와 reviewer_effort_effective가 맞지 않습니다(UNKNOWN은 requested_only, 관측 강도는 runtime_observed)";
    }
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
    const out = execFileSync("git", ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", base, head], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS,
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
  return { fulls, changedPaths, tailMatches };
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
    if (!model || model.enabled !== true || !model.efforts || typeof model.efforts !== "object") {
      return blocked(`검수자 ${provider}/${tuple.model}는 비공개 정책에서 켜진 모델로 확인되지 않아 강도를 판정하지 못했습니다(UNKNOWN)`);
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
    if (unknownEffort) return effortIndependentCover(tuple, grade, policy, privatePolicy, relaxed);
    const named = `${provider}(${policyProvider})/${tuple.model}@${tuple.effort}`;
    // 비공개 허용 목록: 검수자 조합이 목록에 있어야 하고, 그 조합의 가장 높은 등급이 요구 등급 이상이어야 한다(하향 금지).
    const resolved = resolveReviewGrade(privatePolicy, { provider: policyProvider, model: tuple.model, effort: tuple.effort });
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

// delta 전용 판정(RPL-395 Delta). PR 등급은 full 이력의 최대 등급이며, delta 는 그 이력의 최신 full 위에서만 인정한다.
function deltaChecks(receipt, ctx, policy, privatePolicy, prGrade, opts = {}) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  // N3: 같은 SHA 의 delta 는 기준 지적을 닫았다고 볼 수 없다.
  if (receipt.base_sha === receipt.head_sha) {
    return fail(RECEIPT_REASON.rejected, "delta 기준 SHA가 검수 HEAD와 같습니다. 같은 SHA의 delta로는 지적을 닫을 수 없습니다. full 검수를 받으세요");
  }
  if (!ctx.fulls.some((f) => f.head_sha === receipt.base_sha)) {
    return fail(RECEIPT_REASON.insufficient, `delta 검수의 기준 full 검수 기록(base_sha ${receipt.base_sha.slice(0, 12)})이 없습니다. 이 PR의 이전 SHA에 full 검수 기록이 먼저 있어야 합니다`);
  }
  // D1(b): 기준은 반드시 이 PR의 최신 full 이다. 과거의 깨끗한 full 을 골라 뒤의 지적·상향 기록을 건너뛸 수 없다.
  const base = ctx.fulls[ctx.fulls.length - 1];
  if (base.head_sha !== receipt.base_sha) {
    return fail(RECEIPT_REASON.insufficient, `기준 full 검수 기록은 이 PR의 최신 full이어야 합니다(최신 ${base.head_sha.slice(0, 12)}, 지정 ${receipt.base_sha.slice(0, 12)})`);
  }
  if (base.repo !== receipt.repo || base.pr !== receipt.pr) {
    return fail(RECEIPT_REASON.mismatch, "기준 full 검수 기록이 이 PR과 맞지 않습니다");
  }
  if (!BASE_VERDICTS.includes(base.verdict)) {
    return fail(RECEIPT_REASON.rejected, `기준 full 검수 기록 판정이 ${BASE_VERDICTS.join("/")}가 아닙니다: ${base.verdict}`);
  }
  // D1(c): 최신 full 의 등급도 PR 최대 등급이어야 한다(등급을 내려 기록한 full 은 기준이 될 수 없다).
  if (base.grade !== prGrade) {
    return fail(RECEIPT_REASON.insufficient, `기준 full 검수 기록 등급 ${base.grade}이 PR 최대 등급 ${prGrade}보다 낮습니다`);
  }
  const cover = reviewerCovers(
    { provider: base.reviewer_provider, model: base.reviewer_model, effort: effortFields(base).effective },
    base.grade, policy, privatePolicy, opts,
  );
  if (!cover.ok) return fail(cover.reason, `기준 full 검수 기록 검수자가 현재 정책을 통과하지 않습니다: ${cover.message}`);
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

// 영수증 판정. 통과면 { ok: true }, 아니면 { ok: false, reason, message }.
// 순서: 형식 → 대상 일치(repo·PR·HEAD) → 판정·지적 → 검수자 등급 → delta 규칙 → 검수자 독립성.
// privatePolicy: 검증된 활성 비공개 정책(review_grades 있음)이면 그 허용 목록으로 판정한다. null이면 legacy(DEC-077) 판정.
// ctx: buildCheckContext 결과(PR full 이력과 delta 의 변경 파일). 없으면 영수증 자신만 이력으로 본다.
// opts.skipReviewerPolicy: true 이면 검수자 등급 판정만 생략한다(서버 측 검증). 나머지 규칙은 모두 그대로 적용한다.
export function checkReceipt(receipt, expect, policy, privatePolicy = null, ctx = null, opts = {}) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  const shape = receiptShapeProblem(receipt);
  if (shape) return fail(RECEIPT_REASON.invalid, `검수 기록 형식 오류: ${shape}`);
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
  const prGrade = maxGrade(fulls);
  if (receipt.grade !== prGrade) {
    return fail(RECEIPT_REASON.insufficient, `검수 기록 등급 ${receipt.grade}이 이 PR의 최대 등급 ${prGrade}과 다릅니다(등급 하향 기록 금지, 기준 full 검수 기록 등급 ${prGrade})`);
  }
  // delta 는 검수자가 delta 등급을 판정했는지 본다. PR 등급 자체는 full 이력이 증명한다.
  const grade = isDelta ? receipt.delta_grade : receipt.grade;
  const cover = reviewerCovers(
    { provider: receipt.reviewer_provider ?? DEFAULT_PROVIDER, model: receipt.reviewer_model, effort: effortFields(receipt).effective },
    grade, policy, privatePolicy, opts,
  );
  if (!cover.ok) return cover;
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
  // via: UNKNOWN 이 완화(dev+low)로 통과했을 때만 붙는다. 판정 출력의 허용 사유 줄에 쓴다.
  // RPL-511 세 갈래 라벨: 강도 미확인 허용(unknown-advisory, 경고 1회), 관측 강도 + 비공개 정책 대조(policy-proof), 관측 강도(observed).
  // 강도 조건이 없는 등급의 UNKNOWN 통과는 unknown-no-condition 이다.
  if (cover.via) return { ok: true, via: cover.via, evidence: EVIDENCE_PATH.unknownAdvisory, warning: advisoryWarning(grade) };
  const observed = receipt.effort_evidence === "runtime_observed";
  const evidence = !observed
    ? EVIDENCE_PATH.unknownNoCondition
    : privatePolicy !== null && privatePolicy !== undefined ? EVIDENCE_PATH.policyProof : EVIDENCE_PATH.observed;
  return { ok: true, evidence };
}

// 병합 직전 검증의 단일 진입점. 파일 읽기와 로컬 git diff(delta 전용)만 쓰며 네트워크를 쓰지 않는다.
export function verifyReviewReceipt({ repo, pr, sha, env = process.env, policyPath = DEFAULT_POLICY_PATH, root, cwd = process.cwd(), base: baseRef, resolveBase, branchPolicy }) {
  // RPL-511: 통합 브랜치·병합 방식은 정책 파일에서 읽는다(호출자가 넘기면 그 값을 쓴다).
  const bp = branchPolicy ?? loadActiveBranchPolicy(policyPath);
  let policy;
  try {
    policy = loadReviewPolicy(policyPath);
  } catch (e) {
    return { ok: false, stopped_reason: e.reason ?? RECEIPT_REASON.policy, message: e.message };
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
  const result = checkReceipt(receipt, { repo, pr, sha }, policy, loadPrivateReviewGrades(env), ctx, { base, repo, branchPolicy: bp });
  if (!result.ok) return { ok: false, stopped_reason: result.reason, message: result.message };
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
