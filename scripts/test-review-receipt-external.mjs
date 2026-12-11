#!/usr/bin/env node
// RPL-511 (Owner 2026-12-11 P0): 외부 검수(GPT 등) + Owner 확인 영수증 테스트.
// 가짜 저장소·가짜 검수자만 쓰고 네트워크·실제 정책 값을 쓰지 않는다. CI 실패 차단은 기존 테스트(test-pr-finish.mjs)가 다루므로 여기서 중복하지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_POLICY_PATH, EVIDENCE_PATH, checkReceipt, loadBranchPolicy, loadReviewPolicy, sha256Hex, verifyReviewReceipt } from "./lib/review-receipt.mjs";
import { parseCliArgs, runRecord } from "./review-receipt.mjs";

const policy = loadReviewPolicy(DEFAULT_POLICY_PATH);
const REPO = "ranikun-labs/fake-repo";
const PR = 9;
const SHA = "e".repeat(40);
const bp = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const VERDICT = "판정: MERGE_READY. BLOCKER 0, MAJOR 0.";

const ext = (o = {}) => ({
  repo: REPO, pr: PR, head_sha: SHA, verdict: "MERGE_READY", grade: "standard",
  reviewer_provider: "external", review_kind: "full",
  reviewer_model: "UNKNOWN", reviewer_effort: "UNKNOWN", reviewer_effort_requested: "UNKNOWN",
  reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only",
  round: 1, findings: { blocker: 0, major: 0, minor: 1 },
  reviewer_id: "gpt", writer_id: "fake-writer", external_reviewer: "gpt",
  owner_confirmation: "맞다", recorded_by: "fake-main",
  verdict_text: VERDICT, verdict_text_sha256: sha256Hex(VERDICT),
  recorded_at: "2026-12-11T00:00:00Z", ...o,
});
const check = (r, base = "dev", sha = SHA) => checkReceipt(r, { repo: REPO, pr: PR, sha }, policy, null, null, { base, repo: REPO, branchPolicy: bp });

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("1. external + Owner 확인 + 같은 HEAD, standard → 통과(ADVISORY, 경고 1회, 강도 UNKNOWN)", () => {
  const r = check(ext());
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, EVIDENCE_PATH.unknownAdvisory);
  assert.match(r.warning, /경고: standard/);
});
t("2. external low → 통과", () => {
  const r = check(ext({ grade: "low" }));
  assert.equal(r.ok, true, r.message);
});
t("3. external high·gate·expert → 증거 부족으로 차단", () => {
  for (const g of ["high", "gate", "expert"]) {
    const r = check(ext({ grade: g }));
    assert.equal(r.ok, false, g);
    assert.match(r.message, /EVIDENCE_INSUFFICIENT/);
  }
});
t("3b. external + main 승격·base 불명 → 차단(fail-closed)", () => {
  assert.equal(check(ext(), "main").ok, false);
  assert.equal(checkReceipt(ext(), { repo: REPO, pr: PR, sha: SHA }, policy, null, null, { repo: REPO, branchPolicy: bp }).ok, false);
});
t("4. Owner 확인이 없거나 비어 있으면 차단", () => {
  for (const v of [undefined, "", "   "]) {
    const r = ext(); if (v === undefined) delete r.owner_confirmation; else r.owner_confirmation = v;
    assert.equal(check(r).ok, false, JSON.stringify(v));
  }
});
t("5. HEAD 가 바뀌면(오래된 기록 재사용) 차단", () => {
  const r = check(ext(), "dev", "f".repeat(40));
  assert.equal(r.ok, false);
  assert.match(r.message, /HEAD 불일치/);
});
t("6. 검수자 == 작성자, 기록자 == 작성자 → 차단", () => {
  assert.equal(check(ext({ writer_id: "gpt" })).ok, false);
  assert.equal(check(ext({ recorded_by: "fake-writer" })).ok, false);
  assert.equal(check(ext({ external_reviewer: "other" })).ok, false);
});
t("7. 판정 원문이 변조돼 sha256 이 다르면 차단", () => {
  const r = check(ext({ verdict_text: `${VERDICT} (수정됨)` }));
  assert.equal(r.ok, false);
  assert.match(r.message, /sha256/);
});
t("8. BLOCKER·MAJOR > 0 또는 MERGE_READY 아님 → 차단", () => {
  assert.equal(check(ext({ findings: { blocker: 1, major: 0, minor: 0 } })).ok, false);
  assert.equal(check(ext({ findings: { blocker: 0, major: 1, minor: 0 } })).ok, false);
  assert.equal(check(ext({ verdict: "CHANGES_REQUIRED" })).ok, false);
});
t("정책: external_review 키가 없거나 깨지면 외부 검수 거부(fail-closed), 정책이 high 를 적어도 열리지 않는다", () => {
  const base = JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  const mk = (ext_) => {
    const o = { ...base }; delete o.external_review; if (ext_ !== undefined) o.external_review = ext_;
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpl511-pol-")), "p.json");
    fs.writeFileSync(f, JSON.stringify(o));
    return loadBranchPolicy(f, { trust: "file" });
  };
  const run = (b, r) => checkReceipt(r, { repo: REPO, pr: PR, sha: SHA }, policy, null, null, { base: "dev", repo: REPO, branchPolicy: b });
  assert.equal(run(mk(undefined), ext()).ok, false);
  assert.equal(run(mk({ allowed_grades: "low" }), ext()).ok, false);
  assert.equal(run(mk({ allowed_grades: ["low"] }), ext()).ok, false);
  const wide = mk({ allowed_grades: ["low", "standard", "high"] });
  assert.equal(run(wide, ext({ grade: "high" })).ok, false);
  assert.equal(run(wide, ext()).ok, true);
});
t("외부 영수증이 모델·강도를 관측한 것처럼 적으면 형식 오류로 차단", () => {
  assert.equal(check(ext({ reviewer_model: "opus" })).ok, false);
  assert.equal(check(ext({ reviewer_effort_effective: "high", effort_evidence: "runtime_observed" })).ok, false);
  assert.equal(check(ext({ review_kind: "delta", base_sha: "a".repeat(40), delta_grade: "low" })).ok, false);
});

// CLI 경로: record(외부 플래그) → verify. 기록·검증 파일 모두 임시 상태 루트에 둔다.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl511-ext-"));
const env = { ...process.env, OH_MY_AI_STATE_ROOT: tmp };
const vfile = path.join(tmp, "verdict.txt");
fs.writeFileSync(vfile, VERDICT);
const argv = (extra = []) => ["record", "--repo", REPO, "--pr", String(PR), "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "standard",
  "--reviewer-provider", "external", "--external-reviewer", "gpt", "--owner-confirmation", "맞다", "--recorded-by", "fake-main",
  "--verdict-text-file", vfile, "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0", "--writer-id", "fake-writer", ...extra];
t("CLI: external record → 저장된 영수증에 원문·sha256·UNKNOWN 이 기록되고 verify 가 통과한다", () => {
  const opts = parseCliArgs(argv());
  const rec = runRecord(opts, { env, policyPath: DEFAULT_POLICY_PATH });
  assert.ok(fs.existsSync(rec.file));
  const saved = JSON.parse(fs.readFileSync(rec.file, "utf8"));
  assert.equal(saved.reviewer_model, "UNKNOWN");
  assert.equal(saved.reviewer_effort_effective, "UNKNOWN");
  assert.equal(saved.verdict_text_sha256, sha256Hex(VERDICT));
  const v = verifyReviewReceipt({ repo: REPO, pr: PR, sha: SHA, env, base: "dev", branchPolicy: bp, cwd: tmp });
  assert.equal(v.ok, true, v.message);
  assert.ok(v.warning);
  // 판정 원문 변조 후 verify 는 거부한다(파일 직접 수정).
  saved.verdict_text = "조작"; fs.writeFileSync(rec.file, JSON.stringify(saved));
  const bad = verifyReviewReceipt({ repo: REPO, pr: PR, sha: SHA, env, base: "dev", branchPolicy: bp, cwd: tmp });
  assert.equal(bad.ok, false);
});
t("CLI: 외부 검수의 모델·강도 옵션, 누락된 필수 옵션, high 등급은 사용법 오류", () => {
  assert.throws(() => parseCliArgs(argv(["--reviewer-model", "opus"])), /쓸 수 없습니다/);
  assert.throws(() => parseCliArgs(argv(["--reviewer-effort-effective", "high"])), /쓸 수 없습니다/);
  // high 는 기록은 되지만(감사용) 병합 검증은 거부 예상으로 알려 준다. 허용 등급은 정책이 정한다.
  const hi = runRecord(parseCliArgs(argv(["--grade", "high"])), { env, policyPath: DEFAULT_POLICY_PATH });
  assert.equal(hi.ok, false);
  const noOwner = argv(); noOwner.splice(noOwner.indexOf("--owner-confirmation"), 2);
  assert.throws(() => parseCliArgs(noOwner), /owner-confirmation/);
  const internal = ["record", "--repo", REPO, "--pr", "1", "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "low", "--reviewer-model", "opus", "--reviewer-effort", "low", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0", "--owner-confirmation", "x"];
  assert.throws(() => parseCliArgs(internal), /external 일 때만/);
});
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${n} passed`);
