#!/usr/bin/env node
// RPL-511 (Owner 2026-12-10, Jira 코멘트 11409): 강도 미확인(UNKNOWN) 영수증의 ADVISORY/STRICT 판정 테스트.
// 로컬 판정 경로(checkReceipt)를 쓴다. 가짜 저장소 이름과 가짜 검수자만 쓰며 네트워크·실제 정책 값을 쓰지 않는다.
import assert from "node:assert/strict";
import { DEFAULT_POLICY_PATH, EVIDENCE_PATH, checkReceipt, evidenceModeFor, loadBranchPolicy, loadReviewPolicy } from "./lib/review-receipt.mjs";

const policy = loadReviewPolicy(DEFAULT_POLICY_PATH);
// 저장소 이름은 가짜다. 통합 브랜치 기본값(dev)이 적용되는 저장소여야 dev 대상이 통합 브랜치가 된다.
const REPO = "ranikun-labs/fake-repo";
const PR = 7;
const SHA = "d".repeat(40);
// 파일 쓰기 없이 정책 파일을 읽는다(테스트 전용 trust=file). 운영 경로는 base 브랜치 버전을 쓴다.
const bp = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });

// 강도 미확인 영수증(요청 강도만 있고 관측 강도는 UNKNOWN).
const unknownReceipt = (o = {}) => ({
  repo: REPO,
  pr: PR,
  head_sha: SHA,
  verdict: "MERGE_READY",
  grade: "standard",
  reviewer_provider: "claude",
  reviewer_model: "opus",
  reviewer_effort: "low",
  reviewer_effort_requested: "low",
  reviewer_effort_effective: "UNKNOWN",
  effort_evidence: "requested_only",
  round: 1,
  findings: { blocker: 0, major: 0, minor: 0 },
  reviewer_id: "fake-reviewer-a",
  writer_id: "fake-writer-b",
  recorded_at: "2026-12-10T00:00:00Z",
  ...o,
});
// 관측 강도가 있는 영수증.
const observedReceipt = (o = {}) => ({
  ...unknownReceipt(),
  reviewer_effort: "low",
  reviewer_effort_requested: "low",
  reviewer_effort_effective: "low",
  effort_evidence: "runtime_observed",
  ...o,
});

const check = (r, base = "dev") => checkReceipt(r, { repo: REPO, pr: PR, sha: SHA }, policy, null, null, { base, repo: REPO, branchPolicy: bp });

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("standard UNKNOWN + 통합 브랜치(dev) → ADVISORY로 허용, 라벨과 경고를 남긴다", () => {
  const r = check(unknownReceipt({ grade: "standard" }), "dev");
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, EVIDENCE_PATH.unknownAdvisory);
  assert.match(r.warning, /경고: standard 등급/);
});

t("low UNKNOWN + 통합 브랜치(dev) → 기존 허용 유지(RPL-495 회귀 가드)", () => {
  const r = check(unknownReceipt({ grade: "low", reviewer_model: "sonnet" }), "dev");
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, EVIDENCE_PATH.unknownAdvisory);
});

t("high UNKNOWN + dev → STRICT로 차단한다(강도 미확인)", () => {
  const r = check(unknownReceipt({ grade: "high", reviewer_model: "opus" }), "dev");
  assert.equal(r.ok, false);
  assert.match(r.message, /EVIDENCE_INSUFFICIENT|UNKNOWN/);
});

t("gate UNKNOWN + dev → STRICT로 차단한다", () => {
  const r = check(unknownReceipt({ grade: "gate", reviewer_model: "opus" }), "dev");
  assert.equal(r.ok, false);
});

t("standard UNKNOWN + main 대상 → 차단한다(승격 대상은 통합 브랜치가 아니다)", () => {
  const r = check(unknownReceipt({ grade: "standard" }), "main");
  assert.equal(r.ok, false);
});

t("standard UNKNOWN + base 를 모름 → 차단한다(fail-closed)", () => {
  // base 키 자체를 빼서 호출한다(check 의 기본값 dev 가 undefined 를 덮지 않도록).
  const r = checkReceipt(unknownReceipt({ grade: "standard" }), { repo: REPO, pr: PR, sha: SHA }, policy, null, null, { repo: REPO, branchPolicy: bp });
  assert.equal(r.ok, false);
});

t("관측 강도 미달(gate 등급을 opus low로 검수) → 차단한다", () => {
  const r = check(observedReceipt({ grade: "gate", reviewer_model: "opus", reviewer_effort: "low", reviewer_effort_requested: "low", reviewer_effort_effective: "low" }), "dev");
  assert.equal(r.ok, false);
});

t("자기 검수(검수자 id = Writer id) → 차단한다(ADVISORY여도 예외 없음)", () => {
  const r = check(unknownReceipt({ grade: "standard", reviewer_id: "same", writer_id: "same" }), "dev");
  assert.equal(r.ok, false);
  assert.match(r.message, /같아/);
});

// RPL-544 P2 기대값 변경: 이 픽스처는 바인딩(codex_runner_binding)이 없는 수동 runtime_observed 라 자기 신고(self_reported)다.
// 자기 신고는 관측 강도로 세지 않으므로 강도 미확인(UNKNOWN) ADVISORY 로 통과하고 경고를 남긴다. 관측 라벨은 붙지 않는다.
t("바인딩 없는 수동 runtime_observed 는 자기 신고라 관측 라벨을 붙이지 않고 ADVISORY 경고를 남긴다", () => {
  const r = check(observedReceipt({ grade: "standard" }), "dev");
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, EVIDENCE_PATH.unknownAdvisory);
  assert.notEqual(r.evidence, EVIDENCE_PATH.observed);
  assert.ok(r.warning, "ADVISORY 허용은 경고를 남겨야 한다");
});

t("정책 파일이 high 를 ADVISORY로 바꿔도 코드 상한 때문에 STRICT 다", () => {
  const fake = { evidenceMode: { default: "STRICT", grades: { high: "ADVISORY", standard: "ADVISORY" } } };
  assert.equal(evidenceModeFor(fake, "high"), "STRICT");
  assert.equal(evidenceModeFor(fake, "standard"), "ADVISORY");
  assert.equal(evidenceModeFor(fake, "gate"), "STRICT");
});

console.log(`advisory: ${n} checks passed`);
