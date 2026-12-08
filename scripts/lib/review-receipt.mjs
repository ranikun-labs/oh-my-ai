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
import { loadExecutionPolicy, resolveReviewGrade, REVIEW_GRADES } from "./model-policy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_POLICY_PATH = path.resolve(HERE, "..", "..", "config", "review-policy.json");
export const RECEIPT_DIRECTORY = "review-receipts";
export const REQUIRED_VERDICT = "MERGE_READY";
// RPL-395: 등급 서열(낮은 → 높은). 영수증 등급은 이 중 하나여야 하고, 검수자는 같은 등급 이상이어야 한다.
export const GRADE_ORDER = REVIEW_GRADES;
export const REVIEWER_PROVIDERS = Object.freeze(["codex", "claude"]);
// RPL-395 Delta: 영수증 종류. 없으면 full(하위 호환). delta 는 이전 full 영수증 위에서만 인정한다.
export const REVIEW_KINDS = Object.freeze(["full", "delta"]);
// delta 의 기준이 되는 full 영수증 판정. CHANGES_REQUIRED 도 허용한다(delta 가 그 지적을 닫는 경우).
const BASE_VERDICTS = ["MERGE_READY", "CHANGES_REQUIRED"];
// 영수증에 provider가 없는 기존 영수증은 Claude로 본다(하위 호환).
const DEFAULT_PROVIDER = "claude";
// legacy(DEC-077) 판정은 Claude 모델 이름 서열만 안다. HIGH·EXPERT 는 비공개 review_grades 없이는 인정하지 않는다.
const LEGACY_GRADES = ["low", "standard", "gate"];
const GIT_TIMEOUT_MS = 5000;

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
export function modelRank(policy, model) {
  if (typeof model !== "string") return -1;
  const lower = model.toLowerCase();
  return policy.legacy.model_order.findIndex((family) => new RegExp(`(^|[^a-z])${family}([^a-z]|$)`).test(lower));
}

export function effortRank(policy, effort) {
  if (typeof effort !== "string") return -1;
  return policy.effort_order.indexOf(effort.toLowerCase());
}

export function receiptRoot(env = process.env) {
  return path.join(resolveUserLocalStateRoot({ env }), RECEIPT_DIRECTORY);
}

export function receiptFilePath(root, repo, pr) {
  if (!isValidRepo(repo)) throw new ReceiptError(RECEIPT_REASON.invalid, "repo 형식이 맞지 않습니다");
  if (!Number.isInteger(pr) || pr < 1) throw new ReceiptError(RECEIPT_REASON.invalid, "pr 번호가 맞지 않습니다");
  const [owner, name] = repo.split("/");
  const file = path.resolve(root, owner, name, `pr-${pr}.json`);
  // 2중 방어: 정규식을 통과해도 결과 경로가 root 아래가 아니면 거부한다.
  if (!file.startsWith(path.resolve(root) + path.sep)) throw new ReceiptError(RECEIPT_REASON.invalid, "영수증 경로가 저장 루트를 벗어났습니다");
  return file;
}

// RPL-395 Delta: 같은 PR의 full 영수증 이력 파일. 최신 영수증(pr-N.json)이 delta 로 덮여도 이 파일은 남는다.
export function fullReceiptPath(root, repo, pr, sha) {
  if (!SHA_RE.test(sha)) throw new ReceiptError(RECEIPT_REASON.invalid, "full 영수증 이력 경로의 SHA 형식이 맞지 않습니다");
  return receiptFilePath(root, repo, pr).replace(/pr-(\d+)\.json$/, `pr-$1.full-${sha}.json`);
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
    if (typeof r.base_sha !== "string" || !SHA_RE.test(r.base_sha)) return "delta 영수증은 base_sha(40자리 소문자 hex)가 필요합니다";
    if (!GRADE_ORDER.includes(r.delta_grade)) return `delta 영수증은 delta_grade(${GRADE_ORDER.join("|")})가 필요합니다`;
  }
  if (typeof r.reviewer_model !== "string" || r.reviewer_model === "") return "reviewer_model 누락";
  if (typeof r.reviewer_effort !== "string" || r.reviewer_effort === "") return "reviewer_effort 누락";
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

// delta 영수증 판정에 필요한 맥락: 기준 full 영수증(없으면 null)과 바뀐 파일 목록(알 수 없으면 null).
export function loadDeltaContext(receipt, { root, cwd }) {
  if (receipt?.review_kind !== "delta") return null;
  const ctx = { base: null, changedPaths: null };
  let file;
  try {
    file = fullReceiptPath(root, receipt.repo, receipt.pr, receipt.base_sha);
  } catch {
    return ctx;
  }
  ctx.base = readJsonRegularFile(file);
  if (ctx.base !== null) ctx.changedPaths = changedPathsBetween(cwd, receipt.base_sha, receipt.head_sha);
  return ctx;
}

// 검수자 한 명(provider·model·effort)이 주어진 등급을 판정할 수 있는지 본다. 판정 결과 { ok } 또는 { ok:false, reason, message }.
function reviewerCovers(tuple, grade, policy, privatePolicy) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  const provider = tuple.provider ?? DEFAULT_PROVIDER;
  const text = `${provider}/${tuple.model}@${tuple.effort}`;
  if (privatePolicy !== null) {
    // 비공개 허용 목록: 검수자 조합이 목록에 있어야 하고, 그 조합의 가장 높은 등급이 요구 등급 이상이어야 한다(하향 금지).
    const resolved = resolveReviewGrade(privatePolicy, { provider, model: tuple.model, effort: tuple.effort });
    if (resolved === null) return fail(RECEIPT_REASON.insufficient, `검수자 ${text}는 비공개 정책의 검수 등급 허용 목록에 없습니다(알 수 없는 모델 또는 강도)`);
    if (GRADE_ORDER.indexOf(resolved) < GRADE_ORDER.indexOf(grade)) {
      return fail(RECEIPT_REASON.insufficient, `${grade} 등급 검수로 인정되지 않습니다. 검수자 ${text}는 ${resolved} 등급까지만 허용됩니다`);
    }
    return { ok: true };
  }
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
  const effortNow = effortRank(policy, tuple.effort);
  if (effortNow < 0) return fail(RECEIPT_REASON.insufficient, `검수 강도를 등급 서열에서 찾지 못했습니다: ${tuple.effort}`);
  if (rule.min_effort !== null && effortNow < policy.effort_order.indexOf(rule.min_effort)) {
    return fail(RECEIPT_REASON.insufficient, `${grade} 등급은 강도 ${rule.min_effort} 이상이 필요합니다(검수 강도 ${tuple.effort})`);
  }
  return { ok: true };
}

// delta 전용 판정(RPL-395 Delta). PR 등급은 기준 full 영수증의 등급으로 고정한다(recorder 가 쓴 grade 는 믿지 않는다).
function deltaChecks(receipt, deltaCtx, policy, privatePolicy) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  // N3: 같은 SHA의 delta 는 기준 지적을 닫았다고 볼 수 없다(기준과 다른 HEAD여야 한다).
  if (receipt.base_sha === receipt.head_sha) {
    return fail(RECEIPT_REASON.rejected, "delta 기준 SHA가 검수 HEAD와 같습니다. 같은 SHA의 delta로는 지적을 닫을 수 없습니다. full 검수를 받으세요");
  }
  if (!deltaCtx || !deltaCtx.base) {
    return fail(RECEIPT_REASON.insufficient, `delta 검수의 기준 full 영수증(base_sha ${receipt.base_sha.slice(0, 12)})이 없습니다. 이 PR의 이전 SHA에 full 검수 영수증이 먼저 있어야 합니다`);
  }
  const base = deltaCtx.base;
  if (base.repo !== receipt.repo || base.pr !== receipt.pr || base.head_sha !== receipt.base_sha) {
    return fail(RECEIPT_REASON.mismatch, "기준 full 영수증이 이 PR 또는 base_sha와 맞지 않습니다");
  }
  if (receiptShapeProblem(base) !== null || (base.review_kind ?? "full") !== "full") {
    return fail(RECEIPT_REASON.invalid, "기준 영수증 형식이 맞지 않거나 full 영수증이 아닙니다");
  }
  if (!BASE_VERDICTS.includes(base.verdict)) {
    return fail(RECEIPT_REASON.rejected, `기준 full 영수증 판정이 ${BASE_VERDICTS.join("/")}가 아닙니다: ${base.verdict}`);
  }
  // N1: PR 등급은 기준 full 영수증의 등급이다. recorder 가 준 grade 가 다르면 거부한다(등급 낮춰 기록하는 우회 차단).
  if (receipt.grade !== base.grade) {
    return fail(RECEIPT_REASON.insufficient, `delta의 PR 등급(${receipt.grade})은 기준 full 영수증 등급(${base.grade})과 같아야 합니다`);
  }
  // 기준 full 영수증의 검수자도 현재 정책에서 그 등급을 판정할 수 있어야 한다.
  const baseCover = reviewerCovers(
    { provider: base.reviewer_provider, model: base.reviewer_model, effort: base.reviewer_effort },
    base.grade, policy, privatePolicy,
  );
  if (!baseCover.ok) return fail(RECEIPT_REASON.insufficient, `기준 full 영수증 검수자가 현재 정책을 통과하지 않습니다: ${baseCover.message}`);
  const prGrade = base.grade;
  const floorOk = (grade) => GRADE_ORDER.indexOf(grade) >= GRADE_ORDER.indexOf(prGrade);
  // N3: 기준에 미해결 지적(MERGE_READY 아님 또는 BLOCKER·MAJOR>0)이 있으면 delta 로 등급을 낮출 수 없다.
  const baseClean = base.verdict === "MERGE_READY" && base.findings.blocker === 0 && base.findings.major === 0;
  if (!baseClean && !floorOk(receipt.delta_grade)) {
    return fail(RECEIPT_REASON.insufficient, `기준 full 영수증에 미해결 지적(${base.verdict}, BLOCKER ${base.findings.blocker}·MAJOR ${base.findings.major})이 있어 delta 등급을 ${prGrade} 아래로 낮출 수 없습니다`);
  }
  if (!floorOk(receipt.delta_grade)) {
    if (deltaCtx.changedPaths === null) {
      return fail(RECEIPT_REASON.insufficient, "변경 파일을 확인할 수 없어(git 없음 또는 SHA 확인 실패) delta 등급을 PR 등급보다 낮출 수 없습니다(fail-closed). PR 전체 등급으로 검수하세요");
    }
    const hit = deltaCtx.changedPaths.filter((p) => isBoundaryPath(p, policy.delta));
    if (hit.length > 0) {
      return fail(RECEIPT_REASON.insufficient, `경계 경로가 바뀌어 delta 등급을 낮출 수 없습니다(${hit.slice(0, 3).join(", ")}). PR 전체 등급 ${prGrade}으로 검수하세요`);
    }
  }
  return { ok: true };
}

// 영수증 판정. 통과면 { ok: true }, 아니면 { ok: false, reason, message }.
// 순서: 형식 → 대상 일치(repo·PR·HEAD) → 판정·지적 → 검수자 등급 → delta 규칙 → 검수자 독립성.
// privatePolicy: 검증된 활성 비공개 정책(review_grades 있음)이면 그 허용 목록으로 판정한다. null이면 legacy(DEC-077) 판정.
// deltaCtx: delta 영수증일 때만 필요하다(loadDeltaContext). full 영수증이면 무시한다.
export function checkReceipt(receipt, expect, policy, privatePolicy = null, deltaCtx = null) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  const shape = receiptShapeProblem(receipt);
  if (shape) return fail(RECEIPT_REASON.invalid, `영수증 형식 오류: ${shape}`);
  if (receipt.repo !== expect.repo || receipt.pr !== expect.pr) {
    return fail(RECEIPT_REASON.mismatch, `영수증 대상 불일치: ${receipt.repo}#${receipt.pr} / 요청 ${expect.repo}#${expect.pr}`);
  }
  if (receipt.head_sha !== expect.sha) {
    return fail(RECEIPT_REASON.mismatch, `검수 HEAD 불일치: 영수증 ${receipt.head_sha} / 병합 요청 ${expect.sha}`);
  }
  if (receipt.verdict !== REQUIRED_VERDICT) {
    return fail(RECEIPT_REASON.rejected, `검수 판정이 ${REQUIRED_VERDICT}가 아닙니다: ${receipt.verdict}`);
  }
  if (receipt.findings.blocker > 0 || receipt.findings.major > 0) {
    return fail(RECEIPT_REASON.rejected, `BLOCKER ${receipt.findings.blocker}건, MAJOR ${receipt.findings.major}건이 남아 있습니다`);
  }
  const isDelta = receipt.review_kind === "delta";
  // delta 는 검수자가 delta 등급을 판정했는지 본다. PR 등급 자체는 기준 full 영수증이 증명한다.
  const grade = isDelta ? receipt.delta_grade : receipt.grade;
  const cover = reviewerCovers(
    { provider: receipt.reviewer_provider ?? DEFAULT_PROVIDER, model: receipt.reviewer_model, effort: receipt.reviewer_effort },
    grade, policy, privatePolicy,
  );
  if (!cover.ok) return cover;
  if (isDelta) {
    const d = deltaChecks(receipt, deltaCtx, policy, privatePolicy);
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
  return { ok: true };
}

// 병합 직전 검증의 단일 진입점. 파일 읽기와 로컬 git diff(delta 전용)만 쓰며 네트워크를 쓰지 않는다.
export function verifyReviewReceipt({ repo, pr, sha, env = process.env, policyPath = DEFAULT_POLICY_PATH, root, cwd = process.cwd() }) {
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
      return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: "영수증 경로가 일반 파일이 아닙니다" };
    }
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") {
      return { ok: false, stopped_reason: RECEIPT_REASON.missing, message: `검수 영수증이 없습니다(PR #${pr}, HEAD ${sha.slice(0, 12)}). 등급에 맞는 독립 검수를 받고 record 하세요` };
    }
    return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: `영수증을 읽지 못했습니다: ${e.code ?? e.message}` };
  }
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    return { ok: false, stopped_reason: RECEIPT_REASON.invalid, message: "영수증 JSON이 깨졌습니다" };
  }
  const deltaCtx = loadDeltaContext(receipt, { root: rootDir, cwd });
  const result = checkReceipt(receipt, { repo, pr, sha }, policy, loadPrivateReviewGrades(env), deltaCtx);
  if (!result.ok) return { ok: false, stopped_reason: result.reason, message: result.message };
  return { ok: true, receipt };
}

function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}

// 영수증 기록. 형식이 맞으면 원자적으로 쓴다(임시 파일 → rename). 판정 통과 여부는 저장과 무관하다.
// 최신 영수증(pr-N.json)은 항상 덮어쓴다. full 영수증은 SHA별 이력 파일에도 남겨, 뒤의 delta 가 기준을 지우지 못하게 한다.
export function writeReviewReceipt(receipt, { root }) {
  const shape = receiptShapeProblem(receipt);
  if (shape) throw new ReceiptError(RECEIPT_REASON.invalid, `영수증 형식 오류: ${shape}`);
  const file = receiptFilePath(root, receipt.repo, receipt.pr);
  writeJsonAtomic(file, receipt);
  if (receipt.review_kind !== "delta") {
    writeJsonAtomic(fullReceiptPath(root, receipt.repo, receipt.pr, receipt.head_sha), receipt);
  }
  return file;
}
