#!/usr/bin/env node
// RPL-366: 독립 검수 영수증 기록·검증 CLI.
//   node scripts/review-receipt.mjs record --repo <o/r> --pr <n> --sha <40hex> --verdict <V> --grade <low|standard|high|gate|expert>
//       --reviewer-provider <codex|claude> --reviewer-model <m> --reviewer-effort <e> --round <n> --blocker <n> --major <n> --minor <n>
//       --reviewer-id <id> --writer-id <id>   (--reviewer-provider 생략 시 claude)
//       [--review-kind delta --base-sha <40hex> --delta-grade <g>]   (생략 시 full. delta 는 이전 full 영수증 위에서만 인정)
//   node scripts/review-receipt.mjs verify --repo <o/r> --pr <n> --sha <40hex>
// 종료 코드: verify 통과 0, 거부 1, 사용법 오류 2.
// 저장 위치: ${XDG_STATE_HOME:-~/.local/state}/oh-my-ai/review-receipts/ (OH_MY_AI_STATE_ROOT 로 덮어쓸 수 있다).
import { fileURLToPath } from "node:url";
import { RECEIPT_REASON, ReceiptError, isValidRepo, checkReceipt, loadReviewPolicy, loadPrivateReviewGrades, loadDeltaContext, receiptRoot, verifyReviewReceipt, writeReviewReceipt, DEFAULT_POLICY_PATH, REVIEWER_PROVIDERS, REVIEW_KINDS, GRADE_ORDER } from "./lib/review-receipt.mjs";

const SHA_RE = /^[0-9a-f]{40}$/;
const USAGE = `사용법:
  node scripts/review-receipt.mjs record --repo <o/r> --pr <n> --sha <40hex> --verdict <V> --grade <low|standard|high|gate|expert> [--reviewer-provider <codex|claude>] --reviewer-model <m> --reviewer-effort <e> --round <n> --blocker <n> --major <n> --minor <n> --reviewer-id <id> --writer-id <id> [--review-kind delta --base-sha <40hex> --delta-grade <g>]
  node scripts/review-receipt.mjs verify --repo <o/r> --pr <n> --sha <40hex>`;

const VALUE_FLAGS = {
  "--repo": "repo", "--pr": "pr", "--sha": "sha", "--verdict": "verdict", "--grade": "grade",
  "--reviewer-model": "reviewer_model", "--reviewer-effort": "reviewer_effort", "--round": "round",
  "--blocker": "blocker", "--major": "major", "--minor": "minor",
  "--reviewer-id": "reviewer_id", "--writer-id": "writer_id", "--reviewer-provider": "reviewer_provider",
  "--review-kind": "review_kind", "--base-sha": "base_sha", "--delta-grade": "delta_grade",
};

export function parseCliArgs(argv) {
  const cmd = argv[0];
  if (cmd !== "record" && cmd !== "verify") throw new Error("첫 번째 인자는 record 또는 verify 여야 합니다");
  const raw = {};
  for (let i = 1; i < argv.length; i++) {
    const key = VALUE_FLAGS[argv[i]];
    if (!key) throw new Error(`알 수 없는 옵션: ${argv[i]}`);
    if (i + 1 >= argv.length) throw new Error(`${argv[i]} 값이 필요합니다`);
    raw[key] = argv[++i];
  }
  if (!isValidRepo(raw.repo)) throw new Error("--repo <owner/repo> 가 필요합니다");
  if (!/^[1-9][0-9]*$/.test(raw.pr ?? "")) throw new Error("--pr <번호> 는 양의 정수여야 합니다");
  if (!SHA_RE.test(raw.sha ?? "")) throw new Error("--sha 는 40자리 소문자 hex 전체 SHA여야 합니다");
  const base = { cmd, repo: raw.repo, pr: Number(raw.pr), sha: raw.sha };
  if (cmd === "verify") return base;
  if (raw.reviewer_provider !== undefined && !REVIEWER_PROVIDERS.includes(raw.reviewer_provider)) {
    throw new Error(`--reviewer-provider 는 ${REVIEWER_PROVIDERS.join("|")} 중 하나여야 합니다`);
  }
  const counts = {};
  for (const k of ["blocker", "major", "minor"]) {
    if (!/^[0-9]+$/.test(raw[k] ?? "")) throw new Error(`--${k} 는 0 이상의 정수여야 합니다`);
    counts[k] = Number(raw[k]);
  }
  if (!/^[1-9][0-9]*$/.test(raw.round ?? "")) throw new Error("--round 는 1 이상의 정수여야 합니다");
  const kind = raw.review_kind ?? "full";
  if (!REVIEW_KINDS.includes(kind)) throw new Error(`--review-kind 는 ${REVIEW_KINDS.join("|")} 중 하나여야 합니다`);
  const deltaFields = {};
  if (kind === "delta") {
    if (!SHA_RE.test(raw.base_sha ?? "")) throw new Error("delta 기록은 --base-sha <40자리 SHA>(이전 full 영수증의 SHA)가 필요합니다");
    if (!GRADE_ORDER.includes(raw.delta_grade)) throw new Error(`delta 기록은 --delta-grade <${GRADE_ORDER.join("|")}>가 필요합니다`);
    deltaFields.base_sha = raw.base_sha;
    deltaFields.delta_grade = raw.delta_grade;
  } else if (raw.base_sha !== undefined || raw.delta_grade !== undefined) {
    throw new Error("--base-sha·--delta-grade 는 --review-kind delta 일 때만 쓸 수 있습니다");
  }
  return {
    ...base,
    review_kind: kind,
    ...deltaFields,
    verdict: raw.verdict,
    grade: raw.grade,
    reviewer_provider: raw.reviewer_provider ?? "claude",
    reviewer_model: raw.reviewer_model,
    reviewer_effort: raw.reviewer_effort,
    round: Number(raw.round),
    findings: counts,
    reviewer_id: raw.reviewer_id ?? null,
    writer_id: raw.writer_id ?? null,
  };
}

export function runRecord(opts, { env = process.env, now = () => new Date(), policyPath = DEFAULT_POLICY_PATH } = {}) {
  const receipt = {
    repo: opts.repo,
    pr: opts.pr,
    head_sha: opts.sha,
    verdict: opts.verdict,
    grade: opts.grade,
    reviewer_provider: opts.reviewer_provider,
    review_kind: opts.review_kind,
    ...(opts.review_kind === "delta" ? { base_sha: opts.base_sha, delta_grade: opts.delta_grade } : {}),
    reviewer_model: opts.reviewer_model,
    reviewer_effort: opts.reviewer_effort,
    round: opts.round,
    findings: opts.findings,
    reviewer_id: opts.reviewer_id,
    writer_id: opts.writer_id,
    recorded_at: now().toISOString(),
  };
  const file = writeReviewReceipt(receipt, { root: receiptRoot(env) });
  // 저장은 기록일 뿐이다. 통과 여부는 같은 기준으로 바로 알려 준다(거부된 영수증도 감사용으로 남긴다).
  const deltaCtx = loadDeltaContext(receipt, { root: receiptRoot(env), cwd: process.cwd() });
  const check = checkReceipt(receipt, { repo: opts.repo, pr: opts.pr, sha: opts.sha }, loadReviewPolicy(policyPath), loadPrivateReviewGrades(env), deltaCtx);
  return { file, ok: check.ok, message: check.ok ? "병합 검증 통과 가능" : `병합 검증 거부 예상: ${check.message}` };
}

export function runVerify(opts, { env = process.env, policyPath = DEFAULT_POLICY_PATH } = {}) {
  return verifyReviewReceipt({ repo: opts.repo, pr: opts.pr, sha: opts.sha, env, policyPath });
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }
  try {
    if (opts.cmd === "record") {
      const r = runRecord(opts);
      console.log(`기록 완료: ${r.file}\n${r.message}`);
      process.exit(0);
    }
    const r = runVerify(opts);
    if (r.ok) {
      console.log(`검수 영수증 확인 통과: PR #${opts.pr} HEAD ${opts.sha.slice(0, 12)}`);
      process.exit(0);
    }
    console.log(`검수 영수증 거부: ${r.stopped_reason} - ${r.message}`);
    process.exit(1);
  } catch (e) {
    const reason = e instanceof ReceiptError ? e.reason : RECEIPT_REASON.invalid;
    console.error(`${reason}: ${e.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
