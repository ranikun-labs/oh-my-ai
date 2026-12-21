#!/usr/bin/env node
// RPL-541: AUTO 독립 검수 dry-run CLI.
// - 네트워크·API Key·실제 모델 호출을 하지 않는다. transport 는 가짜(dry-run-fake)만 주입한다.
// - 실제 Messages API 호출 경로는 만들지 않는다. transport 필드가 dry-run 이 아니거나 API Key 로 보이는 입력은 거부한다.
// - 결과는 검수 기록으로 남기지 않는다(RPL-401 에서 영수증 제거). 출력은 항상 dry_run: true, api_called: false, receipt_recorded: false.
// 사용: node scripts/auto-review-dry-run.mjs --input <JSON 파일 절대경로>
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  AUTO_REVIEW_ENV,
  PROTECTED_AUTO_PATHS,
  evaluateEvidenceAcceptance,
  guardAutoReview,
  isProtectedAutoPath,
  resolveAutoReviewMode,
  runAutoReview,
  validateDelegation,
} from "./lib/auto-review.mjs";

const DRY_TRANSPORT = "dry-run-fake";
const SECRET_KEY_NAME = /api[_-]?key|secret|token|password/i;

// 중첩 객체·배열까지 재귀로 비밀값 필드명을 찾는다. 반환: 첫 번째 경로 문자열(값은 반환하지 않는다) 또는 null.
function findSecretKeyPath(value, path = "$") {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findSecretKeyPath(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) {
      if (SECRET_KEY_NAME.test(k)) return `${path}.${k}`;
      const hit = findSecretKeyPath(value[k], `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

// 입력을 검사한다. 실제 호출 경로·비밀값으로 보이는 필드는 파싱 단계에서 거부한다.
function validateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("입력은 JSON 객체여야 한다");
  const secretPath = findSecretKeyPath(input);
  // 거부 메시지에는 필드 경로(키 이름)만 쓴다. 값은 어디에도 쓰지 않는다.
  if (secretPath) throw new Error(`비밀값으로 보이는 입력 필드 거부(${secretPath}): dry-run 은 비밀값을 받지 않는다`);
  if (input.transport !== undefined && input.transport !== DRY_TRANSPORT) {
    throw new Error(`실제 호출 경로 거부(transport=${String(input.transport)}): dry-run 은 ${DRY_TRANSPORT} 만 허용한다`);
  }
}

// dry-run 본체. env 는 호출자가 넘긴다(테스트는 가짜 env 를 쓴다). 이 함수는 env 에서 AUTO_REVIEW_ENV 만 읽는다.
export async function runDryRun(input, env = {}) {
  validateInput(input);
  const delegation = input.delegation ?? null;
  const headSha = input.headSha ?? null;
  const expectedHeadSha = input.expectedHeadSha ?? null;
  const changedPaths = Array.isArray(input.changedPaths) ? input.changedPaths : [];
  const budget = input.budget ?? {};
  const inFlightKeys = input.inFlightKeys === undefined ? [] : input.inFlightKeys;
  const dedupeKey = input.dedupeKey ?? `${delegation?.scope ?? "NONE"}:${input.pr ?? "NONE"}:${headSha ?? "NONE"}`;

  const modeRes = resolveAutoReviewMode({ [AUTO_REVIEW_ENV]: env?.[AUTO_REVIEW_ENV] }, delegation);
  const dv = validateDelegation(delegation);
  const protectedPaths = changedPaths.filter((p) => typeof p === "string" && isProtectedAutoPath(p));
  const costWithin = Number.isFinite(budget.used) && Number.isFinite(budget.limit) && budget.used < budget.limit;

  const guardInput = {
    mode: modeRes.value,
    delegation,
    headSha,
    expectedHeadSha,
    changedPaths,
    writerId: input.writerId,
    reviewerId: input.reviewerId,
    dedupeKey,
    inFlightKeys,
    budget,
  };
  const guard = guardAutoReview(guardInput);

  // 실행은 가드 통과 시에만 transport 를 부른다(runAutoReview 가 가드를 다시 본다). transport 는 가짜다.
  const calls = [];
  const fakeTransport = async (req) => {
    calls.push(req);
    return { model: DRY_TRANSPORT, observedModel: null, text: "" };
  };
  const result = await runAutoReview({ transport: fakeTransport, ...guardInput });

  const evidence = {
    observedModel: result.evidence?.observedModel ?? null,
    observedReasoning: null,
    headSha: result.status === "COMPLETED" ? headSha : null,
    writerId: input.writerId,
    reviewerId: input.reviewerId,
    // dry-run 은 예산·중복 방지의 영속 증거를 만들지 않는다(Adapter 책임). 그래서 항상 누락으로 둔다.
    budgetEvidence: false,
    dedupeEvidence: false,
  };
  const acceptance = evaluateEvidenceAcceptance(evidence, { riskGradeApproved: false });

  const stages = [
    { stage: "mode", pass: modeRes.value === "AUTO", detail: modeRes.reason },
    { stage: "delegation", pass: dv.ok, detail: dv.reason },
    { stage: "pre_run_guard", pass: guard.run, detail: guard.run ? "가드 통과" : guard.blocked },
    { stage: "protected_paths", pass: protectedPaths.length === 0, detail: protectedPaths.length === 0 ? "보호 경로 없음" : protectedPaths },
    { stage: "cost_cap", pass: costWithin, detail: { used: budget.used ?? null, limit: budget.limit ?? null } },
    { stage: "transport_dry_run", pass: result.status === "COMPLETED", detail: `status=${result.status}, 가짜 transport 호출 ${calls.length}회` },
    { stage: "evidence_acceptance", pass: acceptance.accepted, detail: acceptance.missing },
  ];

  return {
    dry_run: true,
    api_called: false,
    receipt_recorded: false,
    advisory: true,
    transport: DRY_TRANSPORT,
    pr: input.pr ?? null,
    head_sha: headSha,
    risk_grade: input.riskGrade ?? null,
    run_status: result.status,
    transport_calls: calls.length,
    stages,
    evidence_acceptance: { status: "ADVISORY_NOT_ACCEPTED", accepted: acceptance.accepted, missing: acceptance.missing },
    not_run: [
      "실제 Messages API 호출(외부 비용·API Key 승인 전)",
      "API Key 읽기(dry-run 은 읽지 않음)",
      "실제 모델 추론 강도 관측",
      "검수 영수증 기록(영수증·병합 가드 미변경)",
      "approved_risk_grade 승인(Owner Gate)",
      "예산·중복 방지 영속 증거(Adapter 책임)",
    ],
    protected_auto_paths: PROTECTED_AUTO_PATHS,
  };
}

async function main(argv) {
  const args = argv.slice(2);
  // 실제 API 호출 옵션은 존재하지 않는다. 알 수 없는 플래그는 모두 거부한다(--input 외 없음).
  if (args.some((a, i) => a.startsWith("--") && !(a === "--input" && i === 0))) {
    console.error("거부: 알 수 없는 옵션. 이 CLI는 --input <파일>만 받으며 실제 API 호출 경로가 없다.");
    return 2;
  }
  if (args.length !== 2 || args[0] !== "--input") {
    console.error("사용법: node scripts/auto-review-dry-run.mjs --input <JSON 파일 절대경로>");
    return 2;
  }
  let input;
  try {
    input = readFileSync(args[1], "utf8");
  } catch {
    console.error("입력 파일 읽기 실패");
    return 2;
  }
  // RPL-541 MINOR-2: JSON.parse 오류 원문에는 입력 일부가 섞일 수 있으므로 고정 문구만 출력한다.
  try {
    input = JSON.parse(input);
  } catch {
    console.error("입력 JSON 파싱 실패");
    return 2;
  }
  try {
    validateInput(input);
  } catch (e) {
    console.error(`입력 오류: ${String(e?.message ?? e).split("\n")[0]}`);
    return 2;
  }
  const out = await runDryRun(input, process.env);
  console.log(JSON.stringify(out, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv);
}
