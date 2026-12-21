#!/usr/bin/env node
// RPL-366: 독립 검수 영수증 기록·검증 CLI.
//   node scripts/review-receipt.mjs record --repo <o/r> --pr <n> --sha <40hex> --verdict <V> --grade <low|standard|high|gate|expert>
//       --reviewer-provider <codex|claude> --reviewer-model <m> --reviewer-effort <e> --round <n> --blocker <n> --major <n> --minor <n>
//       --reviewer-id <id> --writer-id <id>   (--reviewer-provider 생략 시 claude)
//       [--reviewer-effort-effective <low|medium|high|xhigh|max>]   (RPL-460: 검수자가 적은 강도. RPL-544: effort_evidence=self_reported 로 저장되며 관측 강도로 쓰지 않는다(RPL-544 P2: 병합 적격은 요청 강도로 본다). 생략 시 UNKNOWN)
//       ※ CLI 는 관측을 스스로 증명하지 못한다. 호출자가 런타임에서 본 값을 넘기는 것이고, 넘긴 값의 진위는 여기서 확인하지 않는다.
//       [--codex-runner-result <json 파일>]   (RPL-401: Codex 검수 실행 결과. --reviewer-provider codex 일 때만. 결과의 reviewBinding(repo·pr·headSha·reviewerId)이 --repo·--pr·--sha·--reviewer-id 와 모두 같고 model·effort·threadId·turnId 가 맞을 때만 강도를 runtime_observed 로 기록한다. 아니면 UNKNOWN 유지. --reviewer-effort-effective 와 함께 쓸 수 없다)
//           ※ 신뢰 한계: 실행 결과 JSON 은 서명 없는 로컬 파일이다. 같은 권한의 사람이 직접 만들 수 있으므로 위조 방지가 아니다. 바인딩은 다른 PR·HEAD·검수자의 결과를 실수로 재사용하는 것만 막는다.
//       [--review-kind delta --base-sha <40hex> --delta-grade <g>]   (생략 시 full. delta 는 이전 full 영수증 위에서만 인정)
//   [RPL-511 외부 검수] --reviewer-provider external --external-reviewer <라벨 예: gpt> --owner-confirmation <Owner 확인 원문/참조>
//       --recorded-by <기록자 id 예: main> --verdict-text-file <판정 원문 파일> --writer-id <id> --grade <low|standard> ...
//       판정 원문 sha256 은 기록 무결성용이며 신원 인증이 아니다. 같은 PR·HEAD 에는 Owner 확인 1회면 충분하다.
//       모델·강도는 UNKNOWN 으로 기록된다(--reviewer-model·--reviewer-effort·--reviewer-effort-effective 는 쓸 수 없다). Owner 확인은 출처·수용 확인이지 모델·강도 관측이 아니다.
//   node scripts/review-receipt.mjs verify --repo <o/r> --pr <n> --sha <40hex>
//   [RPL-511] node scripts/review-receipt.mjs eligibility --repo <o/r> --pr <n> --sha <40hex> --grade <g> --base <PR base 브랜치> [--review-kind delta]
//       검수 전에 외부 검수가 인정될 수 있는지와 이유만 출력한다(쓰기 없음). 판정은 verify 와 같은 externalCoverProblem 을 쓴다.
// 종료 코드: verify 통과 0, 거부 1, 사용법 오류 2.
// 저장 위치: ${XDG_STATE_HOME:-~/.local/state}/oh-my-ai/review-receipts/ (OH_MY_AI_STATE_ROOT 로 덮어쓸 수 있다).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadActiveBranchPolicy, loadBranchPolicy, harnessSnapshot, loadReviewPolicyTrusted, externalEligibilityForPr, RECEIPT_REASON, ReceiptError, isValidRepo, checkReceipt, loadReviewPolicy, loadPrivateReviewGrades, buildCheckContext, receiptRoot, verifyReviewReceipt, writeReviewReceipt, DEFAULT_POLICY_PATH, REVIEWER_PROVIDERS, EXTERNAL_PROVIDER, RECEIPT_PROVIDERS, buildExternalSummary, canonicalSummary, sha256Hex, REVIEW_KINDS, GRADE_ORDER, EFFORT_UNKNOWN, recordModelFields, SOURCE_KINDS, loadPrHistory, receiptFilePath } from "./lib/review-receipt.mjs";
import { bindClaudeReviewer, claudeProjectsRoot, makeReviewerNonce, parseReviewerNonce } from "./lib/review-receipt-agent-binding.mjs";
import { replayReceipts, loadReplayEntries, formatReplay } from "./lib/review-receipt-replay.mjs";
import { EFFORT_LEVELS, reviewerDefaults } from "./lib/model-policy.mjs";
import { prBaseRef, prBaseSha, prHarnessDevSha } from "./lib/review-receipt-merge-guard.mjs";
import { receiptEffortFromRunnerResult } from "./lib/cross-runtime-codex-observe.mjs";
import { strictAliasProblem, gradeMismatchProblem, recordCoverProblem, maxGrade, deltaBaseProblem, deriveDeltaBase } from "./lib/review-receipt.mjs";

const SHA_RE = /^[0-9a-f]{40}$/;
const USAGE = `사용법:
  node scripts/review-receipt.mjs record --repo <o/r> --pr <n> --sha <40hex> --verdict <V> --grade <low|standard|high|gate|expert> [--reviewer-provider <codex|claude>] --reviewer-model <m> --reviewer-effort <e> --round <n> --blocker <n> --major <n> --minor <n> --reviewer-id <id> --writer-id <id> [--reviewer-effort-effective <${EFFORT_LEVELS.join("|")}>] [--codex-runner-result <json 파일, codex 전용. 서명 없는 로컬 JSON이라 위조 방지가 아니며 PR·HEAD·검수자 재사용만 막는다>] [--review-kind delta [--base-sha <40hex>] --delta-grade <g>]   (delta 의 --base-sha 생략 시 이 PR의 최신 full 기록에서 자동 계산, 애매하면 거부)
  node scripts/review-receipt.mjs record --repo <o/r> --pr <n> --sha <40hex> --verdict <V> --grade <low|standard> --reviewer-provider external --external-reviewer <label> --owner-confirmation <text> --recorded-by <id> --verdict-text-file <path> --round <n> --blocker <n> --major <n> --minor <n> --writer-id <id>   (RPL-511 외부 검수)
  node scripts/review-receipt.mjs summary <record 와 같은 외부 검수 옵션, --owner-confirmation 제외> --summary-base <PR base 브랜치> --summary-note <NOTE 개수>   (구조화 요약과 해시만 출력)
  node scripts/review-receipt.mjs verify --repo <o/r> --pr <n> --sha <40hex>
  node scripts/review-receipt.mjs eligibility --repo <o/r> --pr <n> --sha <40hex> --grade <g> --base <PR base 브랜치> [--review-kind delta]   (쓰기 없음)
  node scripts/review-receipt.mjs replay [--dir <영수증 디렉터리>]   (RPL-544 P1: 저장 기록 재평가 분류만 출력, 쓰기·GitHub 호출 없음, 병합 판정 아님)
  record·summary 선택: [--source-kind <internal_agent|external_relay|ci_api|unspecified>] [--source-ref <참조>]   (출처 기록용 메타데이터, 증거 아님)`;

const VALUE_FLAGS = {
  "--repo": "repo", "--pr": "pr", "--sha": "sha", "--verdict": "verdict", "--grade": "grade",
  "--reviewer-model": "reviewer_model", "--reviewer-effort": "reviewer_effort", "--round": "round",
  "--blocker": "blocker", "--major": "major", "--minor": "minor",
  "--reviewer-id": "reviewer_id", "--writer-id": "writer_id", "--reviewer-provider": "reviewer_provider",
  "--review-kind": "review_kind", "--base-sha": "base_sha", "--delta-grade": "delta_grade",
  "--reviewer-effort-effective": "reviewer_effort_effective", "--codex-runner-result": "codex_runner_result",
  "--external-reviewer": "external_reviewer", "--owner-confirmation": "owner_confirmation",
  "--recorded-by": "recorded_by", "--verdict-text-file": "verdict_text_file",
  "--summary-base": "summary_base", "--summary-note": "summary_note", "--base": "base",
  "--source-kind": "source_kind", "--source-ref": "source_ref",
};

export function parseCliArgs(argv) {
  const cmd = argv[0];
  if (!["record", "verify", "summary", "eligibility"].includes(cmd)) throw new Error("첫 번째 인자는 record, summary, verify 또는 eligibility 여야 합니다");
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
  if ((cmd === "verify" || cmd === "eligibility") && (raw.source_kind !== undefined || raw.source_ref !== undefined)) {
    throw new Error("--source-kind·--source-ref 는 record·summary 에서만 쓸 수 있습니다");
  }
  if (cmd !== "eligibility" && raw.base !== undefined) throw new Error("--base 는 eligibility 에서만 쓸 수 있습니다");
  if (cmd === "eligibility") {
    if (!GRADE_ORDER.includes(raw.grade)) throw new Error(`--grade 는 ${GRADE_ORDER.join("|")} 중 하나여야 합니다`);
    if (typeof raw.base !== "string" || raw.base === "") throw new Error("eligibility 는 --base <PR base 브랜치> 가 필요합니다");
    const kind = raw.review_kind ?? "full";
    if (!REVIEW_KINDS.includes(kind)) throw new Error(`--review-kind 는 ${REVIEW_KINDS.join("|")} 중 하나여야 합니다`);
    if (raw.base_sha !== undefined || raw.delta_grade !== undefined || raw.reviewer_provider !== undefined) {
      throw new Error("eligibility 는 --base-sha·--delta-grade·--reviewer-provider 를 받지 않습니다(쓰기 없는 사전 확인이다)");
    }
    return { ...base, grade: raw.grade, base_branch: raw.base, review_kind: kind };
  }
  if (cmd === "verify") return base;
  // RPL-544 P1: 검수 출처는 선택 기록이다. 증거가 아니며 판정에 쓰지 않는다. --source-ref 만 주면 kind 는 unspecified.
  let sourceField;
  if (raw.source_kind !== undefined || raw.source_ref !== undefined) {
    const kind = raw.source_kind ?? "unspecified";
    if (!SOURCE_KINDS.includes(kind)) throw new Error(`--source-kind 는 ${SOURCE_KINDS.join("|")} 중 하나여야 합니다`);
    if (raw.source_ref !== undefined && raw.source_ref.trim() === "") throw new Error("--source-ref 는 비어 있으면 안 됩니다");
    sourceField = { kind, ref: raw.source_ref ?? null };
  }
  if (raw.reviewer_provider !== undefined && !RECEIPT_PROVIDERS.includes(raw.reviewer_provider)) {
    throw new Error(`--reviewer-provider 는 ${RECEIPT_PROVIDERS.join("|")} 중 하나여야 합니다`);
  }
  const isExternal = raw.reviewer_provider === EXTERNAL_PROVIDER;
  // summary 는 Owner 에게 보여 줄 구조화 요약과 해시만 출력한다(기록하지 않는다). 그래서 owner_confirmation 은 필수가 아니다.
  const EXTERNAL_ONLY = ["external_reviewer", "recorded_by", "verdict_text_file", "summary_base", "summary_note", ...(cmd === "summary" ? [] : ["owner_confirmation"])];
  if (!isExternal && [...EXTERNAL_ONLY, "owner_confirmation"].some((k) => raw[k] !== undefined)) {
    throw new Error("--external-reviewer·--owner-confirmation·--recorded-by·--verdict-text-file·--summary-base·--summary-note 은 --reviewer-provider external 일 때만 쓸 수 있습니다");
  }
  let externalFields = {};
  if (isExternal) {
    for (const k of EXTERNAL_ONLY) if (typeof raw[k] !== "string" || raw[k].trim() === "") throw new Error(`외부 검수 기록은 --${k.replaceAll("_", "-")} 가 필요합니다(비어 있으면 안 됩니다)`);
    // 모델·강도는 관측한 적이 없다. 지어내지 못하도록 외부 검수에서는 이 옵션을 받지 않는다.
    for (const k of ["reviewer_model", "reviewer_effort", "reviewer_effort_effective"]) {
      if (raw[k] !== undefined) throw new Error(`외부 검수 기록에는 --${k.replaceAll("_", "-")} 를 쓸 수 없습니다(모델·강도는 UNKNOWN 으로 기록됩니다)`);
    }
    if (raw.reviewer_id !== undefined) throw new Error("외부 검수 기록에는 --reviewer-id 를 쓸 수 없습니다(검수자 라벨은 --external-reviewer 로 줍니다)");
    // 허용 등급은 정책(external_review.allowed_grades)이 정한다. 기록은 허용하되 verify 와 record 직후 판정이 정책으로 거른다.
    if (typeof raw.writer_id !== "string" || raw.writer_id === "") throw new Error("외부 검수 기록은 --writer-id 가 필요합니다");
    let text;
    try { text = fs.readFileSync(raw.verdict_text_file, "utf8"); } catch (e) { throw new Error(`--verdict-text-file 을 읽지 못했습니다: ${e.code ?? e.message}`); }
    if (text.trim() === "") throw new Error("--verdict-text-file 이 비어 있습니다");
    // 원문은 형식 검사 없이 그대로 보존한다. 구조화 요약은 Main 이 원문에서 확인한 값(--summary-base, --summary-note, 그리고 --sha 등 기존 옵션)으로 채운다.
    if (!/^[0-9]+$/.test(raw.summary_note ?? "")) throw new Error("--summary-note 는 0 이상의 정수여야 합니다(원문에 NOTE 개수가 없으면 0 이 아니라 기록을 중단하고 UNKNOWN 으로 두세요)");
    externalFields = {
      external_reviewer: raw.external_reviewer, owner_confirmation: raw.owner_confirmation, recorded_by: raw.recorded_by,
      verdict_text: text, verdict_text_sha256: sha256Hex(text),
      summary_base: raw.summary_base, summary_note: Number(raw.summary_note),
    };
  }
  const counts = {};
  for (const k of ["blocker", "major", "minor"]) {
    if (!/^[0-9]+$/.test(raw[k] ?? "")) throw new Error(`--${k} 는 0 이상의 정수여야 합니다`);
    counts[k] = Number(raw[k]);
  }
  if (!/^[1-9][0-9]*$/.test(raw.round ?? "")) throw new Error("--round 는 1 이상의 정수여야 합니다");
  // RPL-460·RPL-544: --reviewer-effort-effective 는 검수자 자기 신고다. 줄 때만 effective 값이 되고 evidence 는 self_reported 가 된다(runtime_observed 아님).
  // 생략하면 effective=UNKNOWN, evidence=requested_only 이다(요청 강도는 검수 강도로 인정되지 않는다).
  if (raw.reviewer_effort_effective !== undefined && !EFFORT_LEVELS.includes(raw.reviewer_effort_effective)) {
    throw new Error(`--reviewer-effort-effective 는 ${EFFORT_LEVELS.join("|")} 중 하나여야 합니다`);
  }
  // RPL-401: Codex 검수 실행 결과에서 관측 강도를 가져온다. 조건이 안 맞으면 강도는 UNKNOWN 으로 남고 기록은 계속된다.
  let runnerBinding;
  let runnerEffort;
  let runnerObservation;
  if (raw.codex_runner_result !== undefined) {
    if (raw.reviewer_provider !== "codex") throw new Error("--codex-runner-result 는 --reviewer-provider codex 일 때만 쓸 수 있습니다");
    if (raw.reviewer_effort_effective !== undefined) throw new Error("--codex-runner-result 와 --reviewer-effort-effective 는 함께 쓸 수 없습니다(관측 출처는 하나만)");
    if (typeof raw.reviewer_model !== "string" || raw.reviewer_model === "") throw new Error("--codex-runner-result 에는 --reviewer-model 이 필요합니다");
    if (!EFFORT_LEVELS.includes(raw.reviewer_effort)) throw new Error(`--codex-runner-result 에는 --reviewer-effort <${EFFORT_LEVELS.join("|")}> 가 필요합니다`);
    let runnerJson;
    try { runnerJson = JSON.parse(fs.readFileSync(raw.codex_runner_result, "utf8")); } catch (e) { throw new Error(`--codex-runner-result 를 JSON 으로 읽지 못했습니다: ${e.code ?? e.message}`); }
    const obs = receiptEffortFromRunnerResult(runnerJson, { expectedModel: raw.reviewer_model, expectedEffort: raw.reviewer_effort,
      expectedRepo: raw.repo, expectedPr: Number(raw.pr), expectedSha: raw.sha, expectedReviewerId: raw.reviewer_id });
    // RPL-401 F1: 바인딩이 틀렸으면(형식 오류·값 불일치) 강도를 UNKNOWN 으로 낮추지 않고 사용법 오류로 멈춘다(저장 안 함).
    // 바인딩 자체가 없을 때(BINDING_MISSING)만 UNKNOWN 으로 기록한다.
    if (obs.code === "BINDING_MISMATCH" || obs.code === "BINDING_MALFORMED") {
      throw new Error(`--codex-runner-result 의 검수 바인딩이 맞지 않습니다(${obs.code}): repo·pr·sha·reviewer-id 를 확인하세요. 기록하지 않았습니다`);
    }
    runnerObservation = obs.ok ? { ok: true } : { ok: false, code: obs.code };
    if (obs.ok) {
      runnerBinding = { repo: obs.repo, pr: obs.pr, sha: obs.sha, reviewer_id: obs.reviewerId, thread_id: obs.threadId, turn_id: obs.turnId };
      runnerEffort = obs.effortEffective;
    }
  }
  const observedEffort = runnerObservation ? runnerEffort : raw.reviewer_effort_effective;
  // RPL-544 A-1: 출처를 나눈다. Codex 실행 결과(runner 관측)만 runtime_observed 다. 수동 플래그는 검수자 자기 신고(self_reported)다.
  const effort = isExternal || observedEffort === undefined
    ? { reviewer_effort_effective: EFFORT_UNKNOWN, effort_evidence: "requested_only" }
    : { reviewer_effort_effective: observedEffort, effort_evidence: runnerObservation ? "runtime_observed" : "self_reported" };
  const kind = raw.review_kind ?? "full";
  if (!REVIEW_KINDS.includes(kind)) throw new Error(`--review-kind 는 ${REVIEW_KINDS.join("|")} 중 하나여야 합니다`);
  const deltaFields = {};
  if (kind === "delta") {
    // RPL-556: --base-sha 는 생략할 수 있다. 생략하면 runRecord 가 이 PR의 기존 full 기록에서 자동 계산한다. 줄 때는 형식만 여기서 본다(규칙 검증은 저장 전 사전 거부).
    if (raw.base_sha !== undefined && !SHA_RE.test(raw.base_sha)) throw new Error("--base-sha 는 40자리 소문자 hex 전체 SHA여야 합니다");
    if (!GRADE_ORDER.includes(raw.delta_grade)) throw new Error(`delta 기록은 --delta-grade <${GRADE_ORDER.join("|")}>가 필요합니다`);
    if (raw.base_sha !== undefined) deltaFields.base_sha = raw.base_sha;
    deltaFields.delta_grade = raw.delta_grade;
  } else if (raw.base_sha !== undefined || raw.delta_grade !== undefined) {
    throw new Error("--base-sha·--delta-grade 는 --review-kind delta 일 때만 쓸 수 있습니다");
  }
  const result = {
    ...base,
    review_kind: kind,
    ...deltaFields,
    verdict: raw.verdict,
    grade: raw.grade,
    reviewer_provider: raw.reviewer_provider ?? "claude",
    reviewer_model: isExternal ? "UNKNOWN" : raw.reviewer_model,
    reviewer_effort: isExternal ? "UNKNOWN" : raw.reviewer_effort,
    ...effort,
    round: Number(raw.round),
    findings: counts,
    reviewer_id: isExternal ? raw.external_reviewer : (raw.reviewer_id ?? null),
    writer_id: raw.writer_id ?? null,
    ...(runnerBinding ? { codex_runner_binding: runnerBinding } : {}),
    ...(runnerObservation ? { codex_runner_observation: runnerObservation } : {}),
    ...(sourceField ? { source: sourceField } : {}),
  };
  if (isExternal) {
    // 구조화 요약과 그 해시를 만든다. Owner 확인은 이 해시를 가리켜야 한다(summary 명령으로 먼저 보여 주고 확인받는다).
    const probe = { ...result, repo: result.repo, pr: result.pr, head_sha: result.sha };
    const sm = buildExternalSummary(probe, { base: externalFields.summary_base, note: externalFields.summary_note });
    const hash = sha256Hex(canonicalSummary(sm));
    delete externalFields.summary_base; delete externalFields.summary_note;
    Object.assign(result, externalFields, { structured_summary: sm, structured_summary_sha256: hash });
    if (cmd === "record" && !result.owner_confirmation.includes(hash) && !result.owner_confirmation.includes(canonicalSummary(sm))) {
      throw new Error(`--owner-confirmation 이 구조화 요약 해시(${hash})를 가리키지 않습니다. 먼저 summary 명령으로 요약을 Owner 에게 보여 주고 확인받으세요`);
    }
  }
  return result;
}

// RPL-556: 저장된 영수증 최신 파일(pr-N.json)을 읽는다. 없으면 null, 깨졌으면 기록을 막는다(fail-closed).
function readLatestReceipt(root, repo, pr) {
  const file = receiptFilePath(root, repo, pr);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`기존 검수 기록을 읽지 못해 새로 기록하지 않았습니다: ${e.message}`);
  }
}

// RPL-556: 저장 전 사전 실패 판정. 인자·정책·기존 기록만으로 확실히 거부될 항목만 본다.
// bind 이전 단계에서 당연히 실패하는 항목(검수 실행 결합 없음, 바인딩 누락 등)은 여기 넣지 않는다. 그런 기록까지 막으면 정상 흐름이 깨진다.
// 범위: Claude 검수 기록(reviewer_provider 가 claude)의 nonce 형식 reviewer_id 에만 중복·PR/HEAD 검사를 건다.
//       Codex·external 과 nonce 가 아닌 reviewer_id 는 기존 동작을 그대로 둔다(같은 reviewer_id 가 여러 HEAD 에 쓰이는 기존 기록 호환).
// RPL-556 (D)(E): 병합 판정(checkReceipt)과 같은 함수로, 통과 판정이 될 기록 중 거부가 확실한 것만 막는다.
// MERGE_READY 가 아니거나 BLOCKER/MAJOR 가 있는 기록(지적 기록)은 감사용으로 그대로 저장한다.
function recordPolicyProblem(receipt, root, policy, privatePolicy) {
  if (receipt.verdict !== "MERGE_READY" || receipt.findings.blocker > 0 || receipt.findings.major > 0) return null;
  if (receipt.review_kind !== "delta") {
    // (D) full 기록은 이력 최대 등급보다 낮을 수 없다. 이력에 새 기록을 더한 최대 등급이 기록 등급과 같아야 한다.
    const fulls = loadPrHistory(root, receipt.repo, receipt.pr);
    const gradeProblem = gradeMismatchProblem(receipt.grade, [...fulls, { grade: receipt.grade }]);
    if (gradeProblem) return gradeProblem;
  }
  // (E) 검수자(모델·강도)가 등급의 허용 목록에 있어야 한다. delta 는 delta 등급으로 본다.
  const grade = receipt.review_kind === "delta" ? receipt.delta_grade : receipt.grade;
  return recordCoverProblem(receipt, grade, policy, privatePolicy);
}

function recordPreflightProblem(receipt, opts, { root, policy, privatePolicy }) {
  // (A) STRICT 등급의 별칭 정규화 모델. 병합 검증(checkReceipt → strictAliasProblem)이 같은 이유로 거부한다. 근거: review-receipt.mjs runRecord 의 check 와 같은 함수.
  const alias = strictAliasProblem(receipt, {});
  if (alias) return alias;
  const policyProblem = recordPolicyProblem(receipt, root, policy, privatePolicy);
  if (policyProblem) return policyProblem;
  if ((opts.reviewer_provider ?? "claude") !== "claude") return null;
  const parsed = parseReviewerNonce(receipt.reviewer_id);
  if (parsed === null) return null;
  // (C) nonce 의 PR·HEAD 앞 12자·round 가 이 기록의 --pr·--sha·--round 와 같아야 한다. bindClaudeReviewer 가 같은 조건으로 거부한다(lib/review-receipt-agent-binding.mjs).
  if (parsed.pr !== receipt.pr || parsed.sha12 !== receipt.head_sha.slice(0, 12) || parsed.round !== receipt.round) {
    return "nonce 가 이 기록의 PR·HEAD·round 와 맞지 않습니다(--pr·--sha·--round 를 nonce 와 맞추거나 nonce 명령으로 다시 발급하세요)";
  }
  // (B) 같은 PR 에 같은 nonce 의 영수증이 이력(fulls) 또는 최신 파일에 이미 있으면 중복이다. 기존 파일은 지우거나 덮어쓰지 않는다.
  const latest = readLatestReceipt(root, receipt.repo, receipt.pr);
  const stored = [...loadPrHistory(root, receipt.repo, receipt.pr), ...(latest ? [latest] : [])];
  if (stored.some((r) => r.reviewer_id === receipt.reviewer_id)) {
    return "이 nonce 의 검수 기록이 이 PR 에 이미 있습니다. 기존 기록은 그대로 두고 새 nonce 를 발급(nonce 명령)해 검수를 다시 기록하세요";
  }
  return null;
}

export function runRecord(input, { env = process.env, now = () => new Date(), policyPath = DEFAULT_POLICY_PATH } = {}) {
  const root = receiptRoot(env);
  // RPL-556: delta 의 --base-sha 를 생략했으면 이 PR의 기존 full 기록에서 자동 계산한다(기존 기록은 읽기만 한다).
  const opts = input.review_kind === "delta" && input.base_sha === undefined
    ? { ...input, base_sha: deriveDeltaBase(loadPrHistory(root, input.repo, input.pr), { repo: input.repo, pr: input.pr, head_sha: input.sha }) }
    : input;
  const isExternal = opts.reviewer_provider === "external";
  // RPL-511: 별칭(opus 등)은 비공개 정책의 정식 ID 로 정규화해 저장하고, 입력 원문은 reviewer_model_requested 에 남긴다.
  const modelFields = isExternal ? null : recordModelFields(opts.reviewer_provider ?? "claude", opts.reviewer_model, loadPrivateReviewGrades(env));
  const receipt = {
    repo: opts.repo,
    pr: opts.pr,
    head_sha: opts.sha,
    verdict: opts.verdict,
    grade: opts.grade,
    reviewer_provider: opts.reviewer_provider,
    review_kind: opts.review_kind,
    ...(opts.review_kind === "delta" ? { base_sha: opts.base_sha, delta_grade: opts.delta_grade } : {}),
    reviewer_model: isExternal ? opts.reviewer_model : modelFields.reviewer_model,
    ...(isExternal ? {} : { reviewer_model_requested: opts.reviewer_model, reviewer_model_resolution: modelFields.resolution }),
    // reviewer_effort 는 호환용이며 요청 강도(requested)와 같다. 강도 판정은 effective 와 evidence 로 한다.
    reviewer_effort: opts.reviewer_effort,
    reviewer_effort_requested: opts.reviewer_effort,
    reviewer_effort_effective: opts.reviewer_effort_effective,
    effort_evidence: opts.effort_evidence,
    round: opts.round,
    findings: opts.findings,
    reviewer_id: opts.reviewer_id,
    writer_id: opts.writer_id,
    ...(opts.codex_runner_binding ? { codex_runner_binding: opts.codex_runner_binding } : {}),
    // RPL-544 P2: 실행 결과 관측 실패 코드(MODEL_MISMATCH 등)를 영수증에 남겨 병합 판정이 요청 적격으로 덮지 못하게 한다.
    ...(opts.codex_runner_observation ? { codex_runner_observation: opts.codex_runner_observation } : {}),
    ...(opts.reviewer_provider === "external"
      ? { external_reviewer: opts.external_reviewer, owner_confirmation: opts.owner_confirmation, recorded_by: opts.recorded_by, verdict_text: opts.verdict_text, verdict_text_sha256: opts.verdict_text_sha256, structured_summary: opts.structured_summary, structured_summary_sha256: opts.structured_summary_sha256 }
      : {}),
    ...(opts.source ? { source: opts.source } : {}),
    recorded_at: now().toISOString(),
  };
  // RPL-556: delta 기준(base_sha)은 verify 와 같은 규칙(deltaBaseProblem)으로 저장 전에 확인한다. 틀리면 저장하지 않는다(기존 기록은 건드리지 않는다).
  if (receipt.review_kind === "delta") {
    const baseProblem = deltaBaseProblem(receipt, loadPrHistory(root, receipt.repo, receipt.pr));
    if (baseProblem) throw new Error(`검수 기록을 저장하지 않았습니다(사전 거부): ${baseProblem.message}`);
  }
  // RPL-556: 거부가 확실한 기록은 저장하기 전에 실패한다. 저장 후 경고만 하면 거부된 파일이 남아 같은 nonce 재기록이 bind 를 영구히 막는다.
  if (!isExternal) {
    const preflight = recordPreflightProblem(receipt, opts, { root: receiptRoot(env), policy: loadReviewPolicy(policyPath), privatePolicy: loadPrivateReviewGrades(env) });
    if (preflight) throw new Error(`검수 기록을 저장하지 않았습니다(사전 거부): ${preflight}`);
  }
  const file = writeReviewReceipt(receipt, { root: receiptRoot(env) });
  // 저장은 기록일 뿐이다. 통과 여부는 같은 기준으로 바로 알려 준다(거부된 영수증도 감사용으로 남긴다).
  const ctx = buildCheckContext(receipt, { root: receiptRoot(env), cwd: process.cwd() });
  // RPL-544 P2: 기록 직후 사전 판정도 병합 경로와 같은 요청 적격성 기준을 쓴다(관측 UNKNOWN 만으로 거부하지 않는다).
  const check = checkReceipt(receipt, { repo: opts.repo, pr: opts.pr, sha: opts.sha }, loadReviewPolicy(policyPath), loadPrivateReviewGrades(env), ctx, { eligibilityEffort: "requested" });
  // 외부 영수증은 PR base 와 변경 파일을 알아야 판정할 수 있어 기록 시점에는 최종 판정을 내리지 않는다(verify 가 판정한다).
  if (receipt.reviewer_provider === "external") {
    return { file, ok: check.ok, message: "외부 검수 기록 저장. 병합 가능 여부는 verify(PR base·변경 파일 확인)가 판정합니다" };
  }
  return { file, ok: check.ok, message: check.ok ? "병합 검증 통과 가능" : `병합 검증 거부 예상: ${check.message}` };
}

// RPL-366 F-03: 병합 검사(verify)와 검수 전 확인(eligibility)이 같은 PR 정보를 쓰도록 한 곳에서 조회한다.
// base 이름·base SHA 는 API 값이고, harnessDevSha 는 하네스 저장소 dev 의 API 값이다. 조회에 실패하면 null 이다(호출자가 거부한다).
export function prPolicyInputs(repo, pr, cwd, env) {
  return {
    base: prBaseRef(repo, pr, cwd, env),
    baseSha: prBaseSha(repo, pr, cwd, env),
    harnessDevSha: prHarnessDevSha(cwd, env) ?? null,
  };
}

// RPL-511: 검수 전 적격성 확인. 기록·쓰기 없이 INTERNAL 가능 여부와 EXTERNAL 인정 여부·사유를 돌려준다.
export function runEligibility(opts, { env = process.env, policyPath = DEFAULT_POLICY_PATH, cwd = process.cwd() } = {}) {
  // RPL-366 R2: base 이름과 SHA 는 API 값을 쓴다(CLI 입력 base_branch 는 쓰지 않는다). 못 얻으면 거부한다.
  const { base: apiBase, baseSha: apiBaseSha, harnessDevSha: apiHarnessDevSha } = prPolicyInputs(opts.repo, opts.pr, cwd, env);
  // INTERNAL 은 외부 검수와 무관하게 항상 가능하다. 외부 판정을 못 내리면 EXTERNAL 만 불가로 적는다.
  const head = `검수 전 확인(쓰기 없음): PR #${opts.pr} HEAD ${opts.sha.slice(0, 12)} · 등급 ${opts.grade}(${opts.review_kind})`;
  const internalLine = "INTERNAL: 가능(기본 내부 독립 검수)";
  if (!apiBase || !apiBaseSha) {
    return { ok: false, lines: [head, internalLine, "EXTERNAL: 불가 - PR base 를 GitHub API 에서 확인하지 못했습니다(fail-closed). EXTERNAL 을 골라도 INTERNAL 로 강등됩니다"] };
  }
  // RPL-366 R3 A·B: 병합 검사(verify)와 같은 하네스 스냅샷·같은 dev SHA 확인으로 판정한다.
  const harnessDevSha = apiHarnessDevSha ?? undefined;
  let policy;
  let branchPolicy;
  try {
    const snap = harnessSnapshot(policyPath);
    policy = loadReviewPolicyTrusted(policyPath, { snapshot: snap, harnessDevSha });
    branchPolicy = loadBranchPolicy(policyPath, { trust: "base-ref", snapshot: snap });
  } catch (e) {
    return { ok: false, lines: [head, internalLine, `EXTERNAL: 불가 - 하네스 신뢰 정책을 읽지 못했습니다(fail-closed): ${e.message}`] };
  }
  const r = externalEligibilityForPr({
    repo: opts.repo, pr: opts.pr, sha: opts.sha, base: apiBase, baseSha: apiBaseSha, grade: opts.grade, reviewKind: opts.review_kind,
    root: receiptRoot(env), cwd, policy, branchPolicy,
  });
  const lines = [
    `검수 전 확인(쓰기 없음): PR #${opts.pr} HEAD ${opts.sha.slice(0, 12)} · 등급 ${opts.grade}(${opts.review_kind}) · base ${apiBase}(API)`,
    "INTERNAL: 가능(기본 내부 독립 검수)",
    r.ok
      ? `EXTERNAL: 가능 - ${r.reason}(PR 등급 ${r.prGrade})`
      : `EXTERNAL: 불가 - ${r.reason}. EXTERNAL 을 골라도 INTERNAL 로 강등됩니다`,
  ];
  if (opts.review_kind === "delta") lines.push("delta 는 기준 full 판정과 기준 SHA 조상 관계를 verify 가 추가로 확인합니다(이 확인은 판정하지 않음)");
  return { ok: r.ok, lines };
}

// RPL-366 F-03: 병합 직전 검사와 같은 입력(API base 이름·SHA, 하네스 dev SHA)으로 판정한다. 하나라도 못 얻으면 거부한다(fail-closed).
export function runVerify(opts, { env = process.env, policyPath = DEFAULT_POLICY_PATH, cwd = process.cwd(), inputs = prPolicyInputs } = {}) {
  const pi = inputs(opts.repo, opts.pr, cwd, env);
  if (!pi.base || !pi.baseSha || !pi.harnessDevSha) {
    return { ok: false, stopped_reason: RECEIPT_REASON.policy, message: "PR base 또는 하네스 dev SHA 를 GitHub API 에서 확인하지 못해 거부합니다(fail-closed)" };
  }
  return verifyReviewReceipt({ repo: opts.repo, pr: opts.pr, sha: opts.sha, env, cwd, policyPath, base: pi.base, baseSha: pi.baseSha, harnessDevSha: pi.harnessDevSha });
}

// RPL-544 P1: 저장된 검수 기록을 현행 판정과 P2 후보 규칙으로 다시 평가해 분류만 출력한다(읽기 전용).
// 파일 쓰기·GitHub 호출 없음. 병합 경로(verify·병합 가드·pr-finish)와 연결하지 않는다.
export function runReplay(argv, { env = process.env } = {}) {
  let dir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir" && i + 1 < argv.length) dir = argv[++i];
    else throw new Error(`replay 는 --dir <영수증 디렉터리> 만 받습니다: ${argv[i]}`);
  }
  const target = dir ?? path.join(receiptRoot(env), "ranikun-labs", "oh-my-ai");
  const entries = loadReplayEntries(target);
  const result = replayReceipts({
    entries,
    policy: loadReviewPolicy(DEFAULT_POLICY_PATH),
    privatePolicy: loadPrivateReviewGrades(env),
    branchPolicy: loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" }),
  });
  return formatReplay(result, target);
}

// RPL-401: nonce 발급과 bind 는 기록 형식(parseCliArgs)과 별개의 작은 하위 명령이다.
function parseFlagPairs(argv, allowed) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!allowed.includes(argv[i])) throw new Error(`알 수 없는 옵션: ${argv[i]}`);
    if (i + 1 >= argv.length) throw new Error(`${argv[i]} 값이 필요합니다`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

function checkPrSha(f) {
  if (!isValidRepo(f.repo)) throw new Error("--repo <owner/repo> 가 필요합니다");
  if (!/^[1-9][0-9]*$/.test(f.pr ?? "")) throw new Error("--pr <번호> 는 양의 정수여야 합니다");
  if (!SHA_RE.test(f.sha ?? "")) throw new Error("--sha 는 40자리 소문자 hex 전체 SHA여야 합니다");
}

// nonce: 요청별 고유 값을 출력만 한다(기록하지 않는다). Main 이 독립 검수 Agent 디스패치 전에 쓴다.
// RPL-556: --grade 를 주면 둘째 줄부터 확정 등급의 허용 검수자와 그대로 쓸 record 명령 템플릿을 덧붙인다. --grade 가 없으면 출력은 nonce 한 줄 그대로다.
function runNonceCli(argv, env = process.env) {
  const f = parseFlagPairs(argv, ["--repo", "--pr", "--sha", "--round", "--grade"]);
  checkPrSha(f);
  if (!/^[1-9][0-9]*$/.test(f.round ?? "")) throw new Error("--round 는 1 이상의 정수여야 합니다");
  const nonce = makeReviewerNonce({ pr: Number(f.pr), sha: f.sha, round: Number(f.round) });
  const extra = f.grade === undefined ? [] : gradeTemplateLines(f, nonce, env);
  console.log([nonce, ...extra].join("\n"));
}

// RPL-556: 확정 등급 = max(이력 최대 등급, 요청 등급). 기록 등급이 이력보다 낮으면 사전 거부되므로 템플릿도 이 값으로 채운다.
// 강도는 요청 강도(정책 허용 목록의 값)만 넣고, 관측 강도(--reviewer-effort-effective)는 넣지 않는다.
function gradeTemplateLines(f, nonce, env) {
  if (!GRADE_ORDER.includes(f.grade)) throw new Error(`--grade 는 ${GRADE_ORDER.join("|")} 중 하나여야 합니다`);
  const fulls = loadPrHistory(receiptRoot(env), f.repo, Number(f.pr));
  const confirmed = maxGrade([...fulls, { grade: f.grade }]);
  const privatePolicy = loadPrivateReviewGrades(env);
  const tuples = privatePolicy ? reviewerDefaults(privatePolicy, confirmed) : [];
  const receiptProviderOf = { anthropic: "claude", openai: "codex" };
  const allowed = tuples.filter((t) => receiptProviderOf[t.provider] !== undefined);
  const lines = [`확정 등급: ${confirmed}(요청 ${f.grade}, 이력 최대 ${fulls.length > 0 ? maxGrade(fulls) : "없음"}). 기록 등급은 이 값과 같아야 합니다`];
  if (allowed.length === 0) {
    lines.push(`허용 검수자 없음: ${confirmed} 등급에 등록된 검수자가 없습니다(비공개 정책이 없거나 이 등급 목록이 비어 있음). 정책을 먼저 확인하세요`);
    return lines;
  }
  for (const t of allowed) lines.push(`허용 검수자(${confirmed}): ${receiptProviderOf[t.provider]} ${t.model}@${t.effort}`);
  for (const t of allowed) {
    const provider = receiptProviderOf[t.provider];
    lines.push(`record 명령(${provider} ${t.model}@${t.effort}):`);
    lines.push(`node scripts/review-receipt.mjs record --repo ${f.repo} --pr ${f.pr} --sha ${f.sha} --verdict <판정> --grade ${confirmed} --reviewer-provider ${provider} --reviewer-model ${t.model} --reviewer-effort ${t.effort} --round ${f.round} --blocker <BLOCKER 수> --major <MAJOR 수> --minor <MINOR 수> --reviewer-id ${nonce} --writer-id <Writer ID>`);
  }
  return lines;
}

// bind: Main 이 검수 Agent 결과로 받은 agentId 를 영수증 1건에 묶는다. 영수증 파일 자체는 바꾸지 않는다.
function runBindCli(argv, env) {
  const f = parseFlagPairs(argv, ["--repo", "--pr", "--sha", "--nonce", "--agent-id"]);
  checkPrSha(f);
  if (parseReviewerNonce(f.nonce) === null) throw new Error("--nonce 형식이 맞지 않습니다");
  if (typeof f["agent-id"] !== "string" || f["agent-id"] === "") throw new Error("--agent-id 가 필요합니다(검수 Agent 결과의 agentId)");
  const root = receiptRoot(env);
  const pr = Number(f.pr);
  const candidates = loadPrHistory(root, f.repo, pr);
  const latest = receiptFilePath(root, f.repo, pr);
  if (fs.existsSync(latest)) candidates.push(JSON.parse(fs.readFileSync(latest, "utf8")));
  const matches = candidates.filter((r) => r.reviewer_id === f.nonce);
  const distinct = new Set(matches.map((r) => JSON.stringify(r)));
  if (distinct.size !== 1) throw new Error(`nonce 에 해당하는 영수증이 ${distinct.size}건입니다(정확히 1건이어야 합니다). record 를 먼저 실행했는지 확인하세요`);
  const out = bindClaudeReviewer({ root, projectsRoot: claudeProjectsRoot(env), repo: f.repo, pr, sha: f.sha, nonce: f.nonce, agentId: f["agent-id"], receipt: matches[0] });
  console.log(`검수 실행 결합 기록 완료: PR #${pr} HEAD ${f.sha.slice(0, 12)} agent=${out.agentId}\n이 결과는 결합 기록일 뿐 병합 허가가 아닙니다.`);
}

async function main() {
  if (process.argv[2] === "nonce" || process.argv[2] === "bind") {
    try {
      if (process.argv[2] === "nonce") runNonceCli(process.argv.slice(3));
      else runBindCli(process.argv.slice(3), process.env);
      process.exit(0);
    } catch (e) {
      console.error(`${process.argv[2]} 실패: ${e.message}`);
      process.exit(2);
    }
  }
  if (process.argv[2] === "replay") {
    try {
      console.log(runReplay(process.argv.slice(3)));
      process.exit(0);
    } catch (e) {
      console.error(`replay 실패: ${e.message}`);
      process.exit(2);
    }
  }
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }
  try {
    if (opts.cmd === "summary") {
      console.log(`${canonicalSummary(opts.structured_summary)}\nstructured_summary_sha256=${opts.structured_summary_sha256}\n이 요약을 Owner 에게 보여 주고, 확인 문구에 위 해시를 포함해 --owner-confirmation 으로 record 하세요`);
      process.exit(0);
    }
    if (opts.cmd === "record") {
      const r = runRecord(opts);
      console.log(`기록 완료: ${r.file}\n${r.message}`);
      // RPL-401: Claude 검수 기록은 Main 의 bind(검수 실행 결합)가 끝나야 병합 가드를 통과한다.
      if (parseReviewerNonce(opts.reviewer_id) !== null && (opts.reviewer_provider ?? "claude") === "claude") {
        console.log("Main bind 전: 이 기록만으로는 병합 불가 예상입니다(검수 실행 결합 필요).");
      }
      if (opts.codex_runner_observation && !opts.codex_runner_observation.ok) {
        console.log(`Codex 실행 결과 미채택(강도 UNKNOWN 유지): ${opts.codex_runner_observation.code}`);
      }
      process.exit(0);
    }
    if (opts.cmd === "eligibility") {
      console.log(runEligibility(opts).lines.join("\n"));
      // RPL-526 m-03: 검토 전 확인 결과도 병합 허가가 아니다.
      console.log("이 결과는 검수 기록 유효성 확인 예상일 뿐, 병합 허가가 아닙니다.");
      process.exit(0);
    }
    const r = runVerify(opts);
    if (r.ok) {
      console.log(`검수 기록 확인 통과: PR #${opts.pr} HEAD ${opts.sha.slice(0, 12)}`);
      // RPL-526 m-03: 이 결과는 검수 기록 유효성 확인일 뿐 병합 허가가 아니다(병합 조건은 병합 가드가 판정한다).
      console.log("이 결과는 검수 기록 유효성 확인일 뿐, 병합 허가가 아닙니다.");
      // RPL-511: 강도 미확인 허용(ADVISORY)이면 경고를 한 번만 출력한다.
      if (r.warning) console.log(r.warning);
      process.exit(0);
    }
    console.log(`검수 기록 거부: ${r.stopped_reason} - ${r.message}`);
    process.exit(1);
  } catch (e) {
    const reason = e instanceof ReceiptError ? e.reason : RECEIPT_REASON.invalid;
    console.error(`${reason}: ${e.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
