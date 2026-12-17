#!/usr/bin/env node
// RPL-544 A-1: 검수 영수증의 강도 증거 출처 회귀 테스트.
// 수동 플래그(--reviewer-effort-effective)는 자기 신고(self_reported)로 저장하고, runtime_observed 는 Codex 실행 결과 바인딩이 있을 때만 쓴다.
// STRICT 등급(high·gate)은 self_reported 를 관측 강도로 인정하지 않는다. ADVISORY 등급(low·standard)은 기존 동작을 유지한다.
// 임시 디렉터리만 쓴다. 실제 GitHub·실제 ~/.local 에는 접근하지 않는다.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "./review-receipt.mjs";
import { checkReceipt, effortFields, loadBranchPolicy, loadReviewPolicy, receiptShapeProblem, RECEIPT_REASON, DEFAULT_POLICY_PATH } from "./lib/review-receipt.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 7;
const SHA = "a".repeat(40);
const policy = loadReviewPolicy(DEFAULT_POLICY_PATH);
// 등급별 ADVISORY/STRICT 는 저장소 정책 파일(evidence_mode)을 그대로 쓴다(standard=ADVISORY, gate·high=STRICT).
const branchPolicy = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const opts = { branchPolicy };
const expect = { repo: REPO, pr: PR, sha: SHA };
const tmp = mkdtempSync(join(tmpdir(), "rpl544-effort-"));
let n = 0;

// (a) Claude 수동 플래그: 값은 기록하되 출처는 self_reported 다.
const cliClaude = ["record", "--repo", REPO, "--pr", String(PR), "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "gate",
  "--reviewer-provider", "claude", "--reviewer-model", "claude-opus-4", "--reviewer-effort", "high", "--round", "1",
  "--blocker", "0", "--major", "0", "--minor", "0", "--reviewer-id", "reviewer-a", "--writer-id", "writer-b"];
const selfClaim = parseCliArgs([...cliClaude, "--reviewer-effort-effective", "high"]);
assert.equal(selfClaim.reviewer_effort_effective, "high");
assert.equal(selfClaim.effort_evidence, "self_reported", "수동 플래그 값은 runtime_observed 가 아니라 self_reported 로 저장해야 한다");
n++; console.log("ok - RPL-544 (a): claude 수동 --reviewer-effort-effective 는 self_reported 로 기록된다");

// (b) STRICT(gate·high) 는 self_reported 를 거부하고, ADVISORY(standard) 는 기존처럼 통과한다.
const claudeReceipt = (grade, effortEvidence, extra = {}) => ({
  repo: REPO, pr: PR, head_sha: SHA, verdict: "MERGE_READY", grade,
  reviewer_provider: "claude", reviewer_model: "claude-opus-4",
  reviewer_effort: "high", reviewer_effort_requested: "high", reviewer_effort_effective: "high", effort_evidence: effortEvidence,
  round: 1, findings: { blocker: 0, major: 0, minor: 0 },
  reviewer_id: "reviewer-a", writer_id: "writer-b", recorded_at: new Date().toISOString(), ...extra,
});
for (const grade of ["gate", "high"]) {
  const r = checkReceipt(claudeReceipt(grade, "self_reported"), expect, policy, null, null, opts);
  assert.equal(r.ok, false, `${grade}: self_reported 는 관측 강도로 인정하지 않아 거부해야 한다`);
  assert.equal(r.reason, RECEIPT_REASON.evidence, `${grade}: 거부 사유는 EVIDENCE_INSUFFICIENT 여야 한다`);
}
// RPL-544 P2 기대값 변경: 자기 신고는 관측 강도로 쓰지 않으므로 standard 도 더는 자기 신고 값으로 통과하지 않는다.
// 병합 경로와 같은 요청 적격성 옵션으로 판정할 때만 통과한다(요청 강도 standard 가 정책에 맞는 경우). 옵션 없는 판정은 UNKNOWN 으로 거부한다.
const standardNoOpt = checkReceipt(claudeReceipt("standard", "self_reported"), expect, policy, null, null, opts);
assert.equal(standardNoOpt.ok, false, "요청 적격성 옵션 없이는 자기 신고 standard 도 관측 강도로 인정하지 않는다(RPL-544 P2)");
const standardSelf = checkReceipt(claudeReceipt("standard", "self_reported"), expect, policy, null, null, { ...opts, eligibilityEffort: "requested" });
assert.equal(standardSelf.ok, true, "standard 의 self_reported 는 요청 적격성(병합 경로)으로 통과해야 한다(RPL-544 P2 대조군)");
n++; console.log("ok - RPL-544 (b): gate·high 의 self_reported 는 EVIDENCE_INSUFFICIENT 로 거부, standard 는 요청 적격성으로만 통과(P2)");

// (c) Codex 실행 결과 바인딩이 맞는 관측은 runtime_observed 로 인정한다(러너 경로 대조군).
const runnerResult = { status: "SUCCEEDED", threadId: "thr-1", turnId: "turn-1", processTreeExitConfirmed: true,
  effective: { model: "prov-a-m1", effort: "high" },
  reviewBinding: { repo: REPO, pr: PR, headSha: SHA, reviewerId: "reviewer-a" } };
const runnerFile = join(tmp, "runner.json");
writeFileSync(runnerFile, JSON.stringify(runnerResult));
const cliCodex = ["record", "--repo", REPO, "--pr", String(PR), "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "gate",
  "--reviewer-provider", "codex", "--reviewer-model", "prov-a-m1", "--reviewer-effort", "high", "--round", "1",
  "--blocker", "0", "--major", "0", "--minor", "0", "--reviewer-id", "reviewer-a", "--writer-id", "writer-b"];
const bound = parseCliArgs([...cliCodex, "--codex-runner-result", runnerFile]);
assert.equal(bound.effort_evidence, "runtime_observed", "Codex 실행 결과 관측은 runtime_observed 로 남아야 한다");
assert.equal(bound.reviewer_effort_effective, "high");
const boundReceipt = { ...claudeReceipt("gate", "runtime_observed", { reviewer_provider: "codex", reviewer_model: "prov-a-m1", codex_runner_binding: bound.codex_runner_binding }) };
assert.equal(effortFields(boundReceipt).effective, "high", "바인딩이 맞는 runtime_observed 는 관측 강도로 인정해야 한다");
n++; console.log("ok - RPL-544 (c): Codex 실행 결과 바인딩이 맞으면 runtime_observed 로 관측 강도를 인정한다");

// (d) 기존 저장 형식(claude + runtime_observed + 바인딩 없음)은 읽을 때 self_reported 로 해석한다. 파일은 다시 쓰지 않는다.
const legacy = claudeReceipt("gate", "runtime_observed");
assert.equal(receiptShapeProblem(legacy), null, "기존 형식 레코드는 형식 오류 없이 읽혀야 한다");
assert.equal(effortFields(legacy).evidence, "self_reported", "기존 claude runtime_observed(바인딩 없음)는 self_reported 로 읽혀야 한다");
assert.equal(effortFields(legacy).effective, "UNKNOWN", "자기 신고 강도는 등급과 무관하게 관측 강도로 인정하지 않아야 한다(RPL-544 P2)");
const legacyGate = checkReceipt(legacy, expect, policy, null, null, opts);
assert.equal(legacyGate.ok, false, "기존 claude runtime_observed(바인딩 없음) gate 영수증은 거부되어야 한다");
assert.equal(legacyGate.reason, RECEIPT_REASON.evidence);
n++; console.log("ok - RPL-544 (d): 기존 claude runtime_observed(바인딩 없음) 레코드는 self_reported 로 해석되어 STRICT 에서 거부된다");

rmSync(tmp, { recursive: true, force: true });
console.log(`PASS ${n}/4 RPL-544 effort self-reported 회귀 테스트`);
