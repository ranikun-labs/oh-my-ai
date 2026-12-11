#!/usr/bin/env node
// RPL-511 (Owner 2026-12-11 P0): 외부 검수(GPT 등) + Owner 확인 영수증 테스트.
// 가짜 저장소·가짜 검수자만 쓰고 네트워크·실제 정책 값을 쓰지 않는다. CI 실패 차단은 기존 테스트(test-pr-finish.mjs)가 다루므로 여기서 중복하지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DEFAULT_POLICY_PATH, EVIDENCE_PATH, checkReceipt, loadBranchPolicy, loadReviewPolicy, sha256Hex, verifyReviewReceipt, writeReviewReceipt, receiptRoot, buildCheckContext } from "./lib/review-receipt.mjs";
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

// ---- 외부 Delta(RPL-511 보완): 임시 git 저장소 A → B(docs/context) → C(경계 파일), 별도 가지 D ----
{
  const repoDir = path.join(tmp, "delta-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", repoDir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repoDir, rel)), { recursive: true }); fs.writeFileSync(path.join(repoDir, rel), text); git("add", "-A"); git("commit", "-q", "-m", rel); return git("rev-parse", "HEAD"); };
  git("init", "-q");
  const A = commit("docs/a.md", "a\n");
  const B = commit("docs/context/b.md", "b\n");
  const C = commit("scripts/lib/review-receipt.mjs", "// changed\n");
  git("checkout", "-q", "-b", "other", A);
  const D = commit("docs/context/d.md", "d\n");
  const root = receiptRoot(env);
  let pr = 100;
  const full = (p, sha, o = {}) => writeReviewReceipt(ext({ pr: p, head_sha: sha, ...o }), { root });
  const delta = (p, sha, base, o = {}) => writeReviewReceipt(ext({ pr: p, head_sha: sha, review_kind: "delta", base_sha: base, delta_grade: "low", ...o }), { root });
  const v = (p, sha) => verifyReviewReceipt({ repo: REPO, pr: p, sha, env, root, cwd: repoDir, base: "dev", branchPolicy: bp });

  t("외부 Delta 1. 이전 full(외부)이 있고 조상이며 경계 밖 변경이면 통과(경고 1회)", () => {
    const p = ++pr; full(p, A); delta(p, B, A);
    const r = v(p, B); assert.equal(r.ok, true, r.message); assert.ok(r.warning);
  });
  t("외부 Delta 1b. 이전 full 이 내부 영수증이어도 통과한다(외부 delta 는 내부 full 위에서 인정)", () => {
    const p = ++pr;
    full(p, A, { reviewer_provider: "claude", reviewer_model: "opus", reviewer_effort: "low", reviewer_effort_requested: "low", reviewer_id: "int-rev", external_reviewer: undefined, owner_confirmation: undefined, recorded_by: undefined, verdict_text: undefined, verdict_text_sha256: undefined, reviewer_effort_effective: "low", effort_evidence: "runtime_observed" });
    delta(p, B, A);
    // 환경의 비공개 모델 정책과 무관하게 공개 legacy 기준으로 판정한다(privatePolicy=null).
    const rcpt = JSON.parse(fs.readFileSync(path.join(root, "ranikun-labs", "fake-repo", `pr-${p}.json`), "utf8"));
    const ctx = buildCheckContext(rcpt, { root, cwd: repoDir });
    const r = checkReceipt(rcpt, { repo: REPO, pr: p, sha: B }, policy, null, ctx, { base: "dev", repo: REPO, branchPolicy: bp });
    assert.equal(r.ok, true, r.message);
  });
  t("외부 Delta 2. 이전 full 영수증이 없으면 거부", () => {
    const p = ++pr; delta(p, B, A);
    assert.equal(v(p, B).ok, false);
  });
  t("외부 Delta 3. 이전 HEAD 가 조상이 아니면 거부", () => {
    const p = ++pr; full(p, B); delta(p, D, B);
    const r = v(p, D); assert.equal(r.ok, false); assert.match(r.message, /조상/);
  });
  t("외부 Delta 4. 이전 영수증 또는 Delta 에 BLOCKER·MAJOR 가 있으면 거부", () => {
    let p = ++pr; full(p, A, { verdict: "CHANGES_REQUIRED", findings: { blocker: 1, major: 0, minor: 0 } }); delta(p, B, A);
    assert.equal(v(p, B).ok, false);
    p = ++pr; full(p, A); delta(p, B, A, { findings: { blocker: 0, major: 1, minor: 0 } });
    assert.equal(v(p, B).ok, false);
    p = ++pr; full(p, A, { findings: { blocker: 0, major: 1, minor: 0 } }); delta(p, B, A);
    assert.equal(v(p, B).ok, false);
  });
  t("외부 Delta 5. 경계 파일이 바뀌면 기존 규칙 유지(delta 등급을 낮출 수 없고, PR 등급이면 통과)", () => {
    let p = ++pr; full(p, A); delta(p, C, A, { delta_grade: "low" });
    assert.equal(v(p, C).ok, false);
    p = ++pr; full(p, A); delta(p, C, A, { delta_grade: "standard" });
    assert.equal(v(p, C).ok, true);
  });
  t("외부 Delta 6. high 등급 Delta·high PR 의 delta 는 거부(STRICT 유지)", () => {
    let p = ++pr; full(p, A, { grade: "high" }); delta(p, B, A, { grade: "high" });
    assert.equal(v(p, B).ok, false);
    p = ++pr; full(p, A); delta(p, B, A, { delta_grade: "high" });
    assert.equal(v(p, B).ok, false);
  });
  t("외부 Delta 7. 기준 외부 full 의 원문이 변조되면 거부", () => {
    const p = ++pr; full(p, A, { verdict_text: "조작" }); delta(p, B, A);
    assert.equal(v(p, B).ok, false);
  });
  t("외부 Delta 8. CLI: --review-kind delta 로 외부 기록이 가능하다", () => {
    const p = ++pr; full(p, A);
    const o = parseCliArgs(argv(["--pr", String(p), "--sha", B, "--review-kind", "delta", "--base-sha", A, "--delta-grade", "low"]));
    const rec = runRecord(o, { env, policyPath: DEFAULT_POLICY_PATH });
    assert.ok(fs.existsSync(rec.file));
    assert.equal(v(p, B).ok, true);
  });
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${n} passed`);
