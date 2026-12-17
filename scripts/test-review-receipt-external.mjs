#!/usr/bin/env node
// RPL-511 (Owner 2026-12-11 P0): 외부 검수(GPT 등) + Owner 확인 영수증 테스트.
// 가짜 저장소·가짜 검수자만 쓰고 네트워크·실제 정책 값을 쓰지 않는다. CI 실패 차단은 기존 테스트(test-pr-finish.mjs)가 다루므로 여기서 중복하지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DEFAULT_POLICY_PATH, EVIDENCE_PATH, checkReceipt, loadBranchPolicy, loadReviewPolicy, sha256Hex, verifyReviewReceipt, writeReviewReceipt, receiptRoot, buildCheckContext, buildExternalSummary, canonicalSummary } from "./lib/review-receipt.mjs";
import { loadReviewPolicyTrusted, externalEligibilityForPr, harnessSnapshot, changedPathsBetween, readHarnessFileAt, RECEIPT_REASON } from "./lib/review-receipt.mjs";
import { parseCliArgs, runRecord, runVerify } from "./review-receipt.mjs";
import { evaluateMergeReceiptGuard } from "./lib/review-receipt-merge-guard.mjs";
import { writeBoundReceipt, fixtureClaudeConfigDir } from "./lib/claude-binding-test-fixture.mjs";

const policy = loadReviewPolicy(DEFAULT_POLICY_PATH);
const REPO = "ranikun-labs/fake-repo";
const PR = 9;
const SHA = "e".repeat(40);
const bp = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
// 외부 원문은 형식이 자유다(검사하지 않는다). 구조화 요약은 Main 이 원문에서 확인한 값으로 채운다.
const VERDICT = "GPT 검수 결과 (자유 형식): 이 변경은 병합해도 좋다고 판단한다. 큰 문제 없음.";

const ext = (o = {}) => withText({
  repo: REPO, pr: PR, head_sha: SHA, verdict: "MERGE_READY", grade: "standard",
  reviewer_provider: "external", review_kind: "full",
  reviewer_model: "UNKNOWN", reviewer_effort: "UNKNOWN", reviewer_effort_requested: "UNKNOWN",
  reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only",
  round: 1, findings: { blocker: 0, major: 0, minor: 1 },
  reviewer_id: "gpt", writer_id: "fake-writer", external_reviewer: "gpt",
  recorded_by: "fake-main", verdict_text: VERDICT,
  recorded_at: "2026-12-11T00:00:00Z", ...o,
}, o);
// 원문을 직접 주지 않으면 최종 필드에서 만든 원문과 그 해시를 채운다.
function withText(r, o) {
  if (!("verdict_text_sha256" in o)) r.verdict_text_sha256 = sha256Hex(r.verdict_text);
  if (r.reviewer_provider === "external") {
    if (!("structured_summary" in o)) r.structured_summary = buildExternalSummary(r, { base: "dev", note: 0 });
    if (!("structured_summary_sha256" in o)) r.structured_summary_sha256 = sha256Hex(canonicalSummary(r.structured_summary));
    // Owner 확인은 요약 해시를 가리킨다(기본값). 직접 준 값은 그대로 둔다.
    if (!("owner_confirmation" in o)) r.owner_confirmation = `맞다 (요약 ${r.structured_summary_sha256})`;
  }
  return r;
}
// externalChanged: 병합 판정이 base 와 대조해 구한 PR 변경 파일. 기본은 경계 밖 문서 한 개.
const check = (r, base = "dev", sha = SHA, externalChanged = ["docs/context/x.md"]) => checkReceipt(r, { repo: REPO, pr: PR, sha }, policy, null, null, { base, repo: REPO, branchPolicy: bp, externalChanged });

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
t("3. external high·expert → 증거 부족으로 차단(gate 는 RPL-366: gate_repos 밖 저장소라 여기서도 거부, 아래 RPL-366 블록 참조)", () => {
  for (const g of ["high", "expert"]) {
    const r = check(ext({ grade: g }));
    assert.equal(r.ok, false, g);
    assert.match(r.message, /EVIDENCE_INSUFFICIENT/);
  }
  const gateOtherRepo = check(ext({ grade: "gate" }));
  assert.equal(gateOtherRepo.ok, false);
  assert.match(gateOtherRepo.message, /gate_repos/);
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
  const r = check(ext({ verdict_text: `${VERDICT} (수정됨)`, verdict_text_sha256: sha256Hex(VERDICT) }));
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
  const run = (b, r) => checkReceipt(r, { repo: REPO, pr: PR, sha: SHA }, policy, null, null, { base: "dev", repo: REPO, branchPolicy: b, externalChanged: ["docs/context/x.md"] });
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

// ---- MAJOR-1: 기록하는 사람이 등급을 정하지 못하게 PR 변경 파일을 직접 본다 ----
t("MAJOR-1. 경계 파일이 바뀐 PR 은 grade=standard 로 기록해도 거부(full), 변경 파일을 확인 못 해도 거부", () => {
  const r = check(ext(), "dev", SHA, ["scripts/lib/review-receipt.mjs", "docs/context/x.md"]);
  assert.equal(r.ok, false);
  assert.match(r.message, /안전 경계/);
  assert.equal(checkReceipt(ext(), { repo: REPO, pr: PR, sha: SHA }, policy, null, null, { base: "dev", repo: REPO, branchPolicy: bp }).ok, false, "externalChanged 없음");
  for (const bad of [null, [], ["/etc/passwd"], ["a/../b"]]) assert.equal(check(ext(), "dev", SHA, bad).ok, false, JSON.stringify(bad));
  assert.equal(check(ext(), "dev", SHA, ["docs/context/x.md"]).ok, true);
});

// ---- MAJOR-2: 원문은 자유 형식, 구조화 요약 + Owner 확인(요약 해시)이 영수증과 묶인다 ----
t("MAJOR-2-1. 원문 형식이 자유라도 구조화 요약·Owner 확인(요약 해시)이 맞으면 통과", () => {
  const r = check(ext());
  assert.equal(r.ok, true, r.message);
});
t("MAJOR-2-2. 필드를 바꾼 뒤 예전 Owner 확인을 재사용하면 거부(요약이 바뀌면 확인 무효)", () => {
  const orig = ext();
  // (a) 요약을 바꾸고 해시는 그대로: 해시 불일치
  const a = { ...orig, structured_summary: { ...orig.structured_summary, minor: 5 }, findings: { blocker: 0, major: 0, minor: 5 } };
  assert.match(check(a).message, /structured_summary_sha256/);
  // (b) 요약·해시를 다시 계산해도 예전 Owner 확인이 새 해시를 가리키지 않으면 거부
  const sm = { ...orig.structured_summary, minor: 5 };
  const b = { ...orig, structured_summary: sm, structured_summary_sha256: sha256Hex(canonicalSummary(sm)), findings: { blocker: 0, major: 0, minor: 5 } };
  assert.match(check(b).message, /Owner 확인/);
  // (c) Owner 확인이 요약 해시 없이 "맞다"뿐이면 거부
  assert.match(check(ext({ owner_confirmation: "맞다" })).message, /Owner 확인/);
  // (d) 정규화 요약 문자열을 직접 가리켜도 인정
  const o = ext(); o.owner_confirmation = `확인: ${canonicalSummary(o.structured_summary)}`;
  assert.equal(check(o).ok, true);
});
t("MAJOR-2-3. 다른 HEAD 의 판정 재사용·요약과 필드 불일치·PR base 불일치는 거부", () => {
  const prev = ext({ head_sha: "1".repeat(40) });
  // 예전 HEAD 의 요약·확인을 새 HEAD 영수증에 붙여 재사용
  const reuse = { ...ext(), structured_summary: prev.structured_summary, structured_summary_sha256: prev.structured_summary_sha256, owner_confirmation: prev.owner_confirmation };
  assert.match(check(reuse).message, /head|HEAD/);
  const wrong = (o, re) => { const r = check(ext(o)); assert.equal(r.ok, false, JSON.stringify(Object.keys(o))); assert.match(r.message, re); };
  const base = ext();
  for (const [k, v] of [["verdict", "CHANGES_REQUIRED"], ["grade", "gate"], ["pr", 77], ["blocker", 3]]) {
    const sm = { ...base.structured_summary, [k]: v };
    wrong({ structured_summary: sm, structured_summary_sha256: sha256Hex(canonicalSummary(sm)), owner_confirmation: `ok ${sha256Hex(canonicalSummary(sm))}` }, /다릅니다/);
  }
  const smMain = buildExternalSummary(base, { base: "main", note: 0 });
  wrong({ structured_summary: smMain, structured_summary_sha256: sha256Hex(canonicalSummary(smMain)), owner_confirmation: sha256Hex(canonicalSummary(smMain)) }, /PR base/);
});

// CLI 경로: record(외부 플래그) → verify. 기록·검증 파일 모두 임시 상태 루트에 둔다.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl511-ext-"));
const env = { ...process.env, OH_MY_AI_STATE_ROOT: tmp };
// RPL-401: 내부 Claude 영수증은 검수 실행 결합이 필요하다. 결합 fixture 는 임시 receipt root 아래에만 만든다(실제 ~/.claude 금지).
env.CLAUDE_CONFIG_DIR = fixtureClaudeConfigDir(receiptRoot(env));
const vfile = path.join(tmp, "verdict.txt");
fs.writeFileSync(vfile, VERDICT);
const SUMMARY_ARGS = ["--summary-base", "dev", "--summary-note", "0"];
const baseArgs = (extra = []) => ["--repo", REPO, "--pr", String(PR), "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "standard",
  "--reviewer-provider", "external", "--external-reviewer", "gpt", "--recorded-by", "fake-main",
  "--verdict-text-file", vfile, "--round", "1", "--blocker", "0", "--major", "0", "--minor", "1", "--writer-id", "fake-writer", ...SUMMARY_ARGS, ...extra];
// record 용: summary 명령으로 구한 요약 해시를 Owner 확인에 포함한다(extra 에 --owner-confirmation 이 있으면 그 값을 쓴다).
const argv = (extra = []) => {
  const args = baseArgs(extra);
  const hash = parseCliArgs(["summary", ...args]).structured_summary_sha256;
  return ["record", ...args, ...(extra.includes("--owner-confirmation") ? [] : ["--owner-confirmation", `맞다 ${hash}`])];
};
t("CLI: external record → 저장된 영수증에 원문·sha256·UNKNOWN 이 기록되고 판정이 통과한다", () => {
  const opts = parseCliArgs(argv());
  const rec = runRecord(opts, { env, policyPath: DEFAULT_POLICY_PATH });
  assert.ok(fs.existsSync(rec.file));
  const saved = JSON.parse(fs.readFileSync(rec.file, "utf8"));
  assert.equal(saved.reviewer_model, "UNKNOWN");
  assert.equal(saved.reviewer_effort_effective, "UNKNOWN");
  assert.equal(saved.verdict_text_sha256, sha256Hex(VERDICT));
  const judge = (r) => checkReceipt(r, { repo: REPO, pr: PR, sha: SHA }, policy, null, buildCheckContext(saved, { root: receiptRoot(env), cwd: tmp }), { base: "dev", repo: REPO, branchPolicy: bp, externalChanged: ["docs/context/x.md"] });
  const good = judge(saved);
  assert.equal(good.ok, true, good.message);
  assert.ok(good.warning);
  // 판정 원문 변조 후에는 거부한다(해시 불일치).
  assert.equal(judge({ ...saved, verdict_text: "조작" }).ok, false);
});
t("CLI: Owner 확인이 요약 해시를 가리키지 않으면 기록 단계에서 사용법 오류, 외부 검수의 --reviewer-id 도 거부, summary 는 기록 없이 요약·해시만 낸다", () => {
  assert.throws(() => parseCliArgs(argv(["--owner-confirmation", "맞다"])), /요약 해시/);
  assert.throws(() => parseCliArgs(argv(["--reviewer-id", "someone"])), /reviewer-id/);
  const sm = parseCliArgs(["summary", ...baseArgs()]);
  assert.equal(sm.structured_summary.head, SHA);
  assert.equal(sm.structured_summary_sha256, sha256Hex(canonicalSummary(sm.structured_summary)));
});
t("CLI: 외부 검수의 모델·강도 옵션, 누락된 필수 옵션, high 등급은 사용법 오류", () => {
  assert.throws(() => parseCliArgs(argv(["--reviewer-model", "opus"])), /쓸 수 없습니다/);
  assert.throws(() => parseCliArgs(argv(["--reviewer-effort-effective", "high"])), /쓸 수 없습니다/);
  const noOwner = argv(); noOwner.splice(noOwner.indexOf("--owner-confirmation"), 2);
  assert.throws(() => parseCliArgs(noOwner), /owner-confirmation/);
  const internal = ["record", "--repo", REPO, "--pr", "1", "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "low", "--reviewer-model", "opus", "--reviewer-effort", "low", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0", "--owner-confirmation", "x"];
  assert.throws(() => parseCliArgs(internal), /external 일 때만/);
});

// RPL-526 M-02: 병합 경로는 PR 사실(HEAD·Base·변경 파일·작성자)을 필수로 요구한다(계약 변경).
// 테스트 픽스처는 임시 저장소의 실제 diff 로 같은 사실을 만든다. 사실을 만들 수 없으면 null(fail-closed).
function localPrFacts(cwd, sha, baseSha, baseRef = "dev") {
  try {
    const out = execFileSync("git", ["-C", cwd, "diff", "--name-only", baseSha, sha], { encoding: "utf8" }).trim();
    return { headSha: sha, baseRef, baseSha, files: out ? out.split("\n") : [], prAuthor: "ai-writer" };
  } catch {
    return null;
  }
}

// ---- 외부 Delta(RPL-511 보완): 임시 git 저장소 A → B(docs/context) → C(경계 파일), 별도 가지 D ----
{
  const repoDir = path.join(tmp, "delta-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", repoDir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repoDir, rel)), { recursive: true }); fs.writeFileSync(path.join(repoDir, rel), text); git("add", "-A"); git("commit", "-q", "-m", rel); return git("rev-parse", "HEAD"); };
  git("init", "-q");
  // 신뢰 ref(origin/dev)에 정책 파일을 둔다(RPL-366 MAJOR-02: 경계 정책은 신뢰 ref 에서 읽는다).
  const R0 = commit("config/review-policy.json", fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  git("update-ref", "refs/remotes/origin/dev", R0); // PR base(dev) 의 원격 추적 ref
  const A = commit("docs/a.md", "a\n");
  const B = commit("docs/context/b.md", "b\n");
  const C = commit("scripts/lib/review-receipt.mjs", "// changed\n");
  // RPL-526 M-02: Owner 보호 판정이 경계 판정보다 먼저 적용되므로, 경계 판정만 검증하는 픽스처는 Owner 보호 대상이 아닌 경계 파일(instructions/**)을 쓴다.
  git("checkout", "-q", "-b", "bound", B);
  const E = commit("instructions/harness.md", "x\n");
  git("checkout", "-q", "-b", "other", A);
  const D = commit("docs/context/d.md", "d\n");
  const root = receiptRoot(env);
  let pr = 100;
  const full = (p, sha, o = {}) => writeBoundReceipt(ext({ pr: p, head_sha: sha, ...o }), { root });
  const delta = (p, sha, base, o = {}) => writeBoundReceipt(ext({ pr: p, head_sha: sha, review_kind: "delta", base_sha: base, delta_grade: "low", ...o }), { root });
  // 테스트는 작업 트리 정책을 명시한다(gate 규칙은 아직 신뢰 ref(origin/dev)에 없다). 신뢰 ref 경로는 아래 RPL-366-14 에서 따로 본다.
  const v = (p, sha) => verifyReviewReceipt({ repo: REPO, pr: p, sha, env, root, cwd: repoDir, base: "dev", baseSha: R0, policyTrust: "file", branchPolicy: bp, prFacts: () => localPrFacts(repoDir, sha, R0) });
  // RPL-526 M-02 대조군: PR 사실을 얻지 못하면 외부 검수 경로도 거부한다(fail-closed). 같은 영수증·같은 경로에서 사실만 없앤다.
  t("외부 검수 경로도 PR 사실이 없으면 거부한다(M-02 fail-closed 대조군)", () => {
    const p = ++pr; full(p, A); delta(p, B, A);
    const r = verifyReviewReceipt({ repo: REPO, pr: p, sha: B, env, root, cwd: repoDir, base: "dev", baseSha: R0, policyTrust: "file", branchPolicy: bp, prFacts: () => null });
    assert.equal(r.ok, false);
    assert.match(r.message, /PR 사실을 GitHub 에서 확인하지 못해/);
  });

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
    const r = checkReceipt(rcpt, { repo: REPO, pr: p, sha: B }, policy, null, ctx, { base: "dev", repo: REPO, branchPolicy: bp, externalChanged: ["docs/a.md", "docs/context/b.md"] });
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
  t("외부 Delta 5. 경계 파일이 바뀐 PR 은 delta 등급이 low 든 PR 등급이든 외부 검수로 인정하지 않는다", () => {
    for (const dg of ["low", "standard"]) {
      const p = ++pr; full(p, A); delta(p, E, A, { delta_grade: dg });
      const r = v(p, E); assert.equal(r.ok, false, dg); assert.match(r.message, /안전 경계/);
    }
  });
  // RPL-526 M-02: Owner 보호 대상(scripts/lib/review-receipt.mjs)이 바뀐 PR 은 경계 판정 이전에 Owner 확인 거부로 막힌다(fail-closed).
  t("외부 Delta 5b. Owner 보호 경로가 바뀐 PR 은 외부 검수로 인정하지 않는다(M-02)", () => {
    for (const dg of ["low", "standard"]) {
      const p = ++pr; full(p, A); delta(p, C, A, { delta_grade: dg });
      const r = v(p, C); assert.equal(r.ok, false, dg); assert.match(r.message, /Owner 확인 경로/);
    }
  });
  t("외부 Delta 6. high 등급 Delta·high PR 의 delta 는 거부(STRICT 유지)", () => {
    let p = ++pr; full(p, A, { grade: "high" }); delta(p, B, A, { grade: "high" });
    assert.equal(v(p, B).ok, false);
    p = ++pr; full(p, A); delta(p, B, A, { delta_grade: "high" });
    assert.equal(v(p, B).ok, false);
  });
  t("외부 Delta 7. 기준 외부 full 의 원문이 변조되면 거부", () => {
    const p = ++pr; full(p, A, { verdict_text: "다른 원문으로 바뀜", verdict_text_sha256: sha256Hex("원본") }); delta(p, B, A);
    assert.equal(v(p, B).ok, false);
  });
  t("MAJOR-1(저장소). 경계 파일이 바뀐 HEAD 는 grade=standard 로 기록해도 거부, 문서만 바뀐 HEAD 는 통과, base ref 를 모르면 거부", () => {
    let p = ++pr; full(p, E);
    const r = v(p, E); assert.equal(r.ok, false); assert.match(r.message, /안전 경계/);
    p = ++pr; full(p, B);
    assert.equal(v(p, B).ok, true);
    // R3: 사실은 실제 diff 로 주고, 거부가 사실 대조(PR HEAD·base 이름·Base SHA)가 아니라 원래 확인하려던 base 판정에서 나는지 본다.
    const nb = verifyReviewReceipt({ repo: REPO, pr: p, sha: B, env, root, cwd: repoDir, base: "nobase", baseSha: R0, branchPolicy: bp, prFacts: () => localPrFacts(repoDir, B, R0, "nobase") });
    assert.equal(nb.ok, false);
    assert.doesNotMatch(String(nb.message), /PR HEAD|PR base 이름|PR Base SHA|PR 사실/, "사실 대조가 아니라 base 판정에서 거부해야 한다");
    const nr = verifyReviewReceipt({ repo: REPO, pr: p, sha: B, env, root, cwd: tmp, base: "dev", baseSha: R0, branchPolicy: bp, prFacts: () => ({ headSha: B, baseRef: "dev", baseSha: R0, files: ["docs/a.md"], prAuthor: "ai-writer" }) });
    assert.equal(nr.ok, false, "git 저장소가 아니면 거부(fail-closed)");
    assert.doesNotMatch(String(nr.message), /PR HEAD|PR base 이름|PR Base SHA|PR 사실/, "사실 대조가 아니라 저장소 확인에서 거부해야 한다");
  });
  t("소급 등록. 이미 받은 외부 전체 검수(자유 형식 원문)를 이전 HEAD 에 full 로 기록한 뒤 Delta 를 연결하면 통과", () => {
    const p = ++pr;
    // 이전 전체 검수 원문(자유 형식)을 Main 이 구조화하고 Owner 가 요약 해시를 확인한 full 기록.
    full(p, A, { findings: { blocker: 0, major: 0, minor: 2 } });
    delta(p, B, A, { grade: "standard" });
    const r = v(p, B); assert.equal(r.ok, true, r.message);
    // Owner 확인이 요약 해시를 가리키지 않는 예전 기록은 UNKNOWN 이므로 소급 근거가 되지 않는다.
    const u = ++pr; full(u, A, { owner_confirmation: "Owner: 맞다(이전 전체 검수)" }); delta(u, B, A);
    const ur = v(u, B); assert.equal(ur.ok, false); assert.match(ur.message, /Owner 확인/);
    // 소급 등록 전(이전 HEAD 에 full 없음)이면 같은 Delta 도 거부된다.
    const q = ++pr; delta(q, B, A);
    assert.equal(v(q, B).ok, false);
  });
  t("외부 Delta 8. CLI: --review-kind delta 로 외부 기록이 가능하다", () => {
    const p = ++pr; full(p, A);
    const o = parseCliArgs(argv(["--pr", String(p), "--sha", B, "--review-kind", "delta", "--base-sha", A, "--delta-grade", "low"]));
    const rec = runRecord(o, { env, policyPath: DEFAULT_POLICY_PATH });
    assert.ok(fs.existsSync(rec.file));
    assert.equal(v(p, B).ok, true);
  });
}
// ---- RPL-366: gate 외부 검수. oh-my-ai(gate_repos)·dev 대상·경계 밖 파일일 때만 인정. 강도는 UNKNOWN 그대로 ----
const GREPO = "ranikun-labs/oh-my-ai";
const gate = (o = {}) => ext({ repo: GREPO, grade: "gate", ...o });
const gcheck = (r, { base = "dev", changed = ["docs/context/x.md"], b = bp, repo = GREPO, pol = policy } = {}) =>
  checkReceipt(r, { repo, pr: PR, sha: SHA }, pol, null, null, { base, repo, branchPolicy: b, externalChanged: changed });
// 정책 파일 한 벌을 임시로 만들어 외부 검수 블록만 바꾼다(hasKey=false 면 키 자체를 지운다).
const mkBp = (extReview, hasKey = true) => {
  const o = JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  if (hasKey) o.external_review = extReview; else delete o.external_review;
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rpl366-pol-")), "p.json");
  fs.writeFileSync(f, JSON.stringify(o));
  return loadBranchPolicy(f, { trust: "file" });
};

t("RPL-366-1. dev 대상 oh-my-ai gate 외부 full(MERGE_READY) → 통과, via external+gate(dev), 강도 UNKNOWN 유지, 경고 1회", () => {
  const r = gcheck(gate());
  assert.equal(r.ok, true, r.message);
  assert.equal(r.via, "external+gate(dev)");
  assert.equal(r.evidence, EVIDENCE_PATH.unknownAdvisory);
  assert.match(r.warning, /dev/);
  assert.equal(gate().reviewer_model, "UNKNOWN");
  assert.equal(gate().reviewer_effort_effective, "UNKNOWN");
});
t("RPL-366-1b. standard 외부 검수의 via 는 기존 값(external+ADVISORY+standard)을 유지한다", () => {
  const r = gcheck(ext({ repo: GREPO }));
  assert.equal(r.ok, true, r.message);
  assert.equal(r.via, "external+ADVISORY+standard");
});
t("RPL-366-2. base 가 master·main·null 이면 gate 외부 검수 거부", () => {
  for (const base of ["master", "main", null]) {
    const r = gcheck(gate(), { base });
    assert.equal(r.ok, false, String(base));
    assert.match(r.message, /base|Owner 확인/);
  }
});
t("RPL-366-3. gate_repos 에 없는 저장소는 거부. 목록이 없거나 형식이 틀리면 전부 거부(fail-closed)", () => {
  assert.equal(gcheck(ext({ grade: "gate" }), { repo: "ranikun-labs/fake-repo" }).ok, false);
  const base = ["low", "standard", "gate"];
  for (const extReview of [{ allowed_grades: base }, { allowed_grades: base, gate_repos: [] }, { allowed_grades: base, gate_repos: "ranikun-labs/oh-my-ai" },
    { allowed_grades: base, gate_repos: ["not a repo"] }, { allowed_grades: base, gate_repos: [123] }, { allowed_grades: base, gate_repos: null }]) {
    const r = gcheck(gate(), { b: mkBp(extReview) });
    assert.equal(r.ok, false, JSON.stringify(extReview));
    assert.match(r.message, /gate_repos/);
  }
  assert.equal(gcheck(gate(), { b: mkBp({ allowed_grades: base, gate_repos: [GREPO] }) }).ok, true);
});
t("RPL-366-4. Owner 확인 경로(보호 규칙 파일·경계 키워드·신뢰 루트·이름 변경 전 경로)가 바뀌면 gate 외부 검수 거부", () => {
  const bad = [
    ["scripts/fixtures/git-rules-section.snapshot.md"],
    ["scripts/test-git-rules-contract.mjs"],
    ["scripts/ci/check-rules-snapshot-approval.mjs"],
    [".github/workflows/rules-snapshot-owner-approval.yml"],
    ["hooks/session-start.mjs"],
    ["src/auth/login-note.md"],
    ["docs/context/x.md", "scripts/test-git-rules-contract.mjs"],
    ["docs/context/x.md", "scripts/fixtures/git-rules-section.snapshot.md"],
  ];
  for (const changed of bad) {
    const r = gcheck(gate(), { changed });
    assert.equal(r.ok, false, changed.join(","));
  }
  assert.equal(gcheck(gate(), { changed: ["docs/context/x.md", "docs/examples/y.md"] }).ok, true);
});
t("RPL-366-5. 정책에 gate 가 없거나 gate 외 등급이 없으면 거부. high 는 정책에 적어도 열리지 않는다", () => {
  assert.equal(gcheck(gate(), { b: mkBp({ allowed_grades: ["low", "standard"], gate_repos: [GREPO] }) }).ok, false);
  assert.equal(gcheck(gate(), { b: mkBp(undefined, false) }).ok, false);
  const wide = mkBp({ allowed_grades: ["low", "standard", "gate", "high", "expert"], gate_repos: [GREPO] });
  assert.equal(gcheck(gate({ grade: "high" }), { b: wide }).ok, false);
  assert.equal(gcheck(gate({ grade: "expert" }), { b: wide }).ok, false);
});
t("RPL-366-6. gate 등급의 기록 위조(검수 등급을 standard 로 낮춘 기록은 gate PR 에서 인정 안 됨, 검수자 독립성은 그대로)", () => {
  assert.equal(gcheck(gate({ writer_id: "gpt" })).ok, false);
  assert.equal(gcheck(gate({ recorded_by: "fake-writer" })).ok, false);
  assert.equal(gcheck(gate({ owner_confirmation: "맞다" })).ok, false);
  assert.equal(gcheck(gate({ findings: { blocker: 0, major: 1, minor: 0 } })).ok, false);
});

// 임시 git 저장소: origin/dev = R0, A(docs), B(docs/context), C(경계 파일), 기준 SHA 조상 관계를 만든다.
const grepoDir = path.join(tmp, "gate-repo");
fs.mkdirSync(grepoDir, { recursive: true });
const ggit = (...a) => execFileSync("git", ["-C", grepoDir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gcommit = (rel, text) => { fs.mkdirSync(path.dirname(path.join(grepoDir, rel)), { recursive: true }); fs.writeFileSync(path.join(grepoDir, rel), text); ggit("add", "-A"); ggit("commit", "-q", "-m", rel); return ggit("rev-parse", "HEAD"); };
ggit("init", "-q");
const GR0 = gcommit("config/review-policy.json", fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
ggit("update-ref", "refs/remotes/origin/dev", GR0);
const GA = gcommit("docs/a.md", "a\n");
const GB = gcommit("docs/context/b.md", "b\n");
const GC = gcommit("scripts/lib/review-receipt.mjs", "// changed\n");
const gRoot = receiptRoot(env);
let gpr = 600;
const gfull = (p, sha, o = {}) => writeBoundReceipt(gate({ pr: p, head_sha: sha, ...o }), { root: gRoot });
const gdelta = (p, sha, base, o = {}) => writeBoundReceipt(gate({ pr: p, head_sha: sha, review_kind: "delta", base_sha: base, delta_grade: "low", ...o }), { root: gRoot });
const gverify = (p, sha, base = "dev", baseSha = GR0) => verifyReviewReceipt({ repo: GREPO, pr: p, sha, env, root: gRoot, cwd: grepoDir, base, baseSha, policyTrust: "file", branchPolicy: bp, prFacts: () => localPrFacts(grepoDir, sha, baseSha, base) });

t("RPL-366-7. gate 외부 Delta: 기준 gate full 이 MERGE_READY 이고 조상이며 경계 밖이면 통과, 경계 파일이면 거부", () => {
  let p = ++gpr; gfull(p, GA); gdelta(p, GB, GA);
  const ok = gverify(p, GB);
  assert.equal(ok.ok, true, ok.message);
  assert.match(ok.note, /external\+gate\(dev\)/);
  p = ++gpr; gfull(p, GA); gdelta(p, GC, GA);
  const bad = gverify(p, GC);
  assert.equal(bad.ok, false);
  assert.match(bad.message, /안전 경계|Owner 확인/);
});
t("RPL-366-8. gate 외부 Delta: 기준 full 에 BLOCKER·MAJOR 가 남아 있거나 base 가 master 면 거부", () => {
  let p = ++gpr; gfull(p, GA, { verdict: "CHANGES_REQUIRED", findings: { blocker: 1, major: 0, minor: 0 } }); gdelta(p, GB, GA);
  assert.equal(gverify(p, GB).ok, false);
  p = ++gpr; gfull(p, GA); gdelta(p, GB, GA);
  assert.equal(gverify(p, GB, "master").ok, false);
});

// 병합 가드 통합: 같은 저장소·영수증으로 evaluateMergeReceiptGuard 를 호출한다. 정책은 파일 값(file)으로 읽고, base 는 deps 로 준다.
const guardCmd = (p, sha, method = "rebase") => `gh api -X PUT repos/${GREPO}/pulls/${p}/merge${method === null ? "" : ` -f merge_method=${method}`} -f sha=${sha}`;
// RPL-526 M-02: 병합 가드는 PR 사실을 필수로 읽는다. 테스트는 같은 임시 저장소의 실제 diff 로 사실을 준다.
const guard = (command, base) => evaluateMergeReceiptGuard({ tool_name: "Bash", tool_input: { command }, cwd: grepoDir }, env, { resolveBase: () => base, resolveBaseSha: () => GR0, prFacts: (tg) => localPrFacts(grepoDir, tg.sha, GR0, base), policyPath: DEFAULT_POLICY_PATH, policyTrust: "file" });
t("RPL-366-9. 가드 통합: dev·rebase·정확한 SHA 의 gate 외부 영수증은 통과, merge_method 생략·base main 은 거부", () => {
  const p = ++gpr; gfull(p, GA);
  assert.equal(guard(guardCmd(p, GA), "dev"), null);
  const omitted = guard(guardCmd(p, GA, null), "dev");
  assert.equal(omitted?.hookSpecificOutput?.permissionDecision, "deny");
  const onMain = guard(guardCmd(p, GA), "main");
  assert.equal(onMain?.hookSpecificOutput?.permissionDecision, "deny");
  const onMaster = guard(guardCmd(p, GA), "master");
  assert.equal(onMaster?.hookSpecificOutput?.permissionDecision, "deny");
});

// ---- RPL-366 R1 보완: MAJOR-01(등급 하향 우회), MAJOR-02(오래된 ref·API base SHA), MAJOR-03(혼합 Delta 기준 검사) ----
t("RPL-366-10 (MAJOR-01 FAIL→PASS). standard 외부 full 이 보호 규칙 파일·신뢰 루트를 바꾸면 거부(이전에는 통과하던 경로)", () => {
  for (const changed of [["scripts/test-git-rules-contract.mjs"], ["scripts/fixtures/git-rules-section.snapshot.md"], ["hooks/session-start.mjs"], ["docs/context/x.md", "scripts/test-git-rules-contract.mjs"]]) {
    const r = check(ext(), "dev", SHA, changed);
    assert.equal(r.ok, false, changed.join(","));
    assert.match(r.message, /Owner 확인 경로/);
  }
  // 보호 경로가 없는 standard 외부 검수는 그대로 통과한다(low·standard 허용 동작 유지).
  assert.equal(check(ext(), "dev", SHA, ["docs/context/x.md"]).ok, true);
});
t("RPL-366-10b (MAJOR-01 하향). gate PR 의 최대 등급 기록이 있는데 standard 로 낮춰 기록하고 보호 파일을 바꾸면 거부", () => {
  const ctx = { fulls: [gate()], tailMatches: true, changedPaths: null, baseIsAncestor: null };
  const r = checkReceipt(ext({ repo: GREPO }), { repo: GREPO, pr: PR, sha: SHA }, policy, null, ctx, { base: "dev", repo: GREPO, branchPolicy: bp, externalChanged: ["scripts/test-git-rules-contract.mjs"] });
  assert.equal(r.ok, false);
  assert.match(r.message, /등급|Owner 확인 경로/);
});
t("RPL-366-11 (MAJOR-02 FAIL→PASS). API base SHA 와 로컬 추적 ref 가 다르면(오래된 ref) 거부, 같으면 통과", () => {
  const p = ++gpr; gfull(p, GA);
  const stale = gverify(p, GA, "dev", GB); // 로컬 ref 는 GR0, API base 는 GB → 불일치
  assert.equal(stale.ok, false);
  // RPL-526 B(승인된 환경 오류 사유 구분): 거부 자체(ok=false)는 그대로이고, 사유 문구만 "base 최신화 필요"로 구체화됐다.
  // 기존 불변조건(오래된 base 는 외부 검수 근거로 쓰지 않는다)은 유지한다.
  assert.match(stale.message, /변경 파일을 확인할 수 있을 때만|base 최신화 필요/);
  const missing = gverify(p, GA, "dev", "f".repeat(40)); // 로컬에 없는 객체
  assert.equal(missing.ok, false);
  assert.equal(gverify(p, GA, "dev", GR0).ok, true);
});
t("RPL-366-12 (MAJOR-03). 외부 full 기준의 내부 Delta 가 조상 관계가 아니면 거부", () => {
  const p = ++gpr;
  writeBoundReceipt(ext({ repo: GREPO, pr: p, head_sha: GB, grade: "standard" }), { root: gRoot });
  writeBoundReceipt(ext({
    repo: GREPO, pr: p, head_sha: GA, grade: "standard", review_kind: "delta", base_sha: GB, delta_grade: "standard",
    reviewer_provider: "claude", reviewer_model: "opus", reviewer_effort: "low", reviewer_effort_requested: "low", reviewer_id: "int-rev",
    external_reviewer: undefined, owner_confirmation: undefined, recorded_by: undefined, verdict_text: undefined, verdict_text_sha256: undefined,
    reviewer_effort_effective: "low", effort_evidence: "runtime_observed",
  }), { root: gRoot });
  const r = gverify(p, GA);
  assert.equal(r.ok, false);
  assert.match(r.message, /조상/);
});
t("RPL-366-13 (MAJOR-03). 독립성 위반 full(검수자 = 작성자) 다음의 정상 Delta 는 거부", () => {
  const p = ++gpr;
  gfull(p, GA, { reviewer_id: "fake-writer", external_reviewer: "fake-writer" });
  gdelta(p, GB, GA);
  const r = gverify(p, GB);
  assert.equal(r.ok, false);
  assert.match(r.message, /독립/);
});

// ---- RPL-366 R2: 정책 로더 위치. 하네스 정책은 하네스 신뢰 ref 에서 읽고, 대상 저장소의 파일·ref 는 쓰지 않는다 ----
const root = receiptRoot(env);
let pr = 800;
const mkRepo = (name, { withRef, withConfig }) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  g("init", "-q");
  if (withConfig) { fs.mkdirSync(path.join(dir, "config"), { recursive: true }); fs.writeFileSync(path.join(dir, "config", "review-policy.json"), fs.readFileSync(DEFAULT_POLICY_PATH, "utf8")); }
  fs.writeFileSync(path.join(dir, "README.md"), "r\n");
  g("add", "-A"); g("commit", "-q", "-m", "base");
  const base0 = g("rev-parse", "HEAD");
  if (withRef) g("update-ref", "refs/remotes/origin/dev", base0);
  fs.writeFileSync(path.join(dir, "docs-note.md"), "n\n");
  g("add", "-A"); g("commit", "-q", "-m", "head");
  return { dir, base0, head: g("rev-parse", "HEAD") };
};
t("RPL-366-14 (D-M01). 정책 파일이 없는 대상 저장소(origin/dev 는 있음)에서도 내부 검수 영수증은 통과한다", () => {
  const r = mkRepo("no-config-internal", { withRef: true, withConfig: false });
  const p = ++pr;
  writeBoundReceipt(ext({ pr: p, head_sha: r.head, grade: "standard", reviewer_provider: "claude", reviewer_model: "opus", reviewer_effort: "low", reviewer_effort_requested: "low", reviewer_id: "int-rev", external_reviewer: undefined, owner_confirmation: undefined, recorded_by: undefined, verdict_text: undefined, verdict_text_sha256: undefined, reviewer_effort_effective: "low", effort_evidence: "runtime_observed" }), { root });
  const out = verifyReviewReceipt({ repo: REPO, pr: p, sha: r.head, env, root, cwd: r.dir, base: "dev", baseSha: r.base0, branchPolicy: bp, prFacts: () => localPrFacts(r.dir, r.head, r.base0) });
  assert.equal(out.ok, true, out.message);
});
t("RPL-366-15 (D-m02). 대상 저장소 정책이 허용·경계 예외를 줘도 하네스 정책이 거부하면 거부한다(대상 정책 무시)", () => {
  const snap = harnessSnapshot();
  const fresh = { harnessDevSha: snap.sha };
  const r = mkRepo("no-config-eligibility", { withRef: true, withConfig: false });
  const gitIn = (...a) => execFileSync("git", ["-C", r.dir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  // 대상 저장소 정책: high 허용, 경계 예외 없음. 하네스 정책은 high 를 허용하지 않고 보호 경로를 막는다.
  fs.mkdirSync(path.join(r.dir, "config"), { recursive: true });
  fs.writeFileSync(path.join(r.dir, "config", "review-policy.json"), JSON.stringify({ external_review: { allowed_grades: ["low", "standard", "gate", "high"], gate_repos: [REPO] }, delta: { boundary_paths: [], boundary_path_keywords: [] } }));
  const pol = loadReviewPolicyTrusted(undefined, fresh);
  const high = externalEligibilityForPr({ repo: REPO, pr: 9, sha: r.head, base: "dev", baseSha: r.base0, grade: "high", reviewKind: "full", root, cwd: r.dir, policy: pol, branchPolicy: bp });
  assert.equal(high.ok, false, "하네스 정책이 high 를 허용하지 않으면 대상 저장소 정책과 무관하게 거부");
  // 보호 경로: 대상 정책은 경계를 비웠어도 하네스 경계 기준으로 거부한다.
  fs.mkdirSync(path.join(r.dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(r.dir, "scripts", "test-git-rules-contract.mjs"), "// protected\n");
  gitIn("add", "scripts/test-git-rules-contract.mjs"); gitIn("commit", "-q", "-m", "protected");
  const head2 = gitIn("rev-parse", "HEAD");
  const prot = externalEligibilityForPr({ repo: REPO, pr: 9, sha: head2, base: "dev", baseSha: r.base0, grade: "low", reviewKind: "full", root, cwd: r.dir, policy: pol, branchPolicy: bp });
  assert.equal(prot.ok, false, prot.reason);
  const low = externalEligibilityForPr({ repo: REPO, pr: 9, sha: r.head, base: "dev", baseSha: r.base0, grade: "low", reviewKind: "full", root, cwd: r.dir, policy: pol, branchPolicy: bp });
  assert.equal(low.ok, true, low.reason);
});
t("RPL-366-17 (A). 로컬 신뢰 SHA 가 API dev SHA 와 다르거나 조회에 실패하면 외부 검수를 거부하고, 같으면 통과한다", () => {
  const snap = harnessSnapshot();
  const r = mkRepo("fresh-ext", { withRef: true, withConfig: false });
  const p = ++pr;
  writeBoundReceipt(ext({ pr: p, head_sha: r.head }), { root });
  const args = { repo: REPO, pr: p, sha: r.head, env, root, cwd: r.dir, base: "dev", baseSha: r.base0, branchPolicy: bp, prFacts: () => localPrFacts(r.dir, r.head, r.base0) };
  const stale = verifyReviewReceipt({ ...args, harnessDevSha: "0".repeat(40) });
  assert.equal(stale.ok, false);
  assert.match(stale.message, /최신 dev/);
  const unknown = verifyReviewReceipt({ ...args });
  assert.equal(unknown.ok, false, "API dev SHA 를 확인하지 못하면 거부");
  const fresh = verifyReviewReceipt({ ...args, harnessDevSha: snap.sha });
  assert.equal(fresh.ok, true, fresh.message);
});
t("RPL-366-18 (C). GIT_DIR·GIT_WORK_TREE 가 다른 저장소를 가리켜도 하네스 정책은 하네스 스냅샷에서 읽는다", () => {
  const decoy = mkRepo("decoy-env", { withRef: false, withConfig: true });
  const snap = harnessSnapshot();
  const saved = { d: process.env.GIT_DIR, w: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = path.join(decoy.dir, ".git");
  process.env.GIT_WORK_TREE = decoy.dir;
  try {
    const pol = loadReviewPolicyTrusted(undefined, { harnessDevSha: snap.sha });
    assert.equal(pol.snapshotSha, snap.sha);
    assert.equal(harnessSnapshot().sha, snap.sha);
  } finally {
    if (saved.d === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved.d;
    if (saved.w === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = saved.w;
  }
});
t("RPL-366-16 (M-02). 신뢰 ref 가 없거나 파일을 읽지 못하면 거부한다(작업 트리 fallback 없음)", () => {
  const noRef = mkRepo("no-ref", { withRef: false, withConfig: true });
  assert.throws(() => loadReviewPolicyTrusted(path.join(noRef.dir, "config", "review-policy.json")), (e) => e.reason === RECEIPT_REASON.policy);
  const noFile = mkRepo("ref-no-file", { withRef: true, withConfig: false });
  assert.throws(() => loadReviewPolicyTrusted(path.join(noFile.dir, "config", "review-policy.json")), (e) => e.reason === RECEIPT_REASON.policy);
  // 진단 경로는 작업 트리 파일을 명시할 때만 읽는다.
  assert.equal(loadReviewPolicyTrusted(DEFAULT_POLICY_PATH, { trust: "file" }).version, 2);
});

t("RPL-366-19 (F-01). git replace 로 치환된 커밋·blob 이 있어도 변경 파일과 정책 내용은 ref 가 가리키는 실제 내용을 따른다", () => {
  const rr = path.join(tmp, "replace-repo");
  fs.mkdirSync(rr, { recursive: true });
  const rg = (...a) => execFileSync("git", ["-C", rr, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(rr, rel)), { recursive: true }); fs.writeFileSync(path.join(rr, rel), text); };
  rg("init", "-q", "-b", "dev");
  put("config/review-policy.json", "{\"orig\":true}\n");
  put("docs/a.md", "a\n");
  rg("add", "-A"); rg("commit", "-q", "-m", "base");
  const B = rg("rev-parse", "HEAD");
  put("src/x.js", "x\n");
  rg("add", "-A"); rg("commit", "-q", "-m", "head");
  const H = rg("rev-parse", "HEAD");
  // 치환용 커밋: 같은 부모(B)에서 경계 파일(scripts/ci)만 바꾼다.
  rg("checkout", "-q", "--detach", B);
  put("scripts/ci/x.mjs", "// decoy\n");
  rg("add", "-A"); rg("commit", "-q", "-m", "decoy");
  const D = rg("rev-parse", "HEAD");
  rg("checkout", "-q", "--detach", H);
  rg("replace", H, D);
  // 정책 blob 도 다른 내용으로 치환한다.
  const decoyFile = path.join(tmp, "replace-decoy.json");
  fs.writeFileSync(decoyFile, "{\"decoy\":true}\n");
  const decoyBlob = rg("hash-object", "-w", decoyFile);
  const P = rg("rev-parse", `${H}:config/review-policy.json`);
  rg("replace", P, decoyBlob);
  assert.deepEqual(changedPathsBetween(rr, B, H), ["src/x.js"], "치환된 커밋이 아니라 ref 의 실제 변경 파일을 봐야 한다");
  assert.equal(readHarnessFileAt({ top: rr, rel: "config/review-policy.json", sha: H }), "{\"orig\":true}\n", "치환된 blob 이 아니라 실제 정책 내용을 읽어야 한다");
});

t("RPL-366-20 (F-03). CLI verify 는 API base 이름·SHA·하네스 dev SHA 를 확인하지 못하면 거부한다(fail-closed)", () => {
  const opts = { repo: GREPO, pr: 600, sha: SHA };
  const missing = runVerify(opts, { env, inputs: () => ({ base: "dev", baseSha: GR0, harnessDevSha: null }) });
  assert.equal(missing.ok, false);
  assert.equal(missing.stopped_reason, RECEIPT_REASON.policy);
  const noBase = runVerify(opts, { env, inputs: () => ({ base: null, baseSha: null, harnessDevSha: GR0 }) });
  assert.equal(noBase.ok, false);
  assert.equal(noBase.stopped_reason, RECEIPT_REASON.policy);
});

t("RPL-366-21 (F-01 재지적). 상속된 GIT_CONFIG 상대 경로 설정과 하위 디렉터리 조회에서도 변경 파일은 저장소 루트 기준 전체 경로다", () => {
  const sr = path.join(tmp, "relpath-repo");
  fs.mkdirSync(path.join(sr, "sub"), { recursive: true });
  const sg = (...a) => execFileSync("git", ["-C", sr, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  sg("init", "-q", "-b", "dev");
  fs.writeFileSync(path.join(sr, "sub", "keep.txt"), "k\n");
  sg("add", "-A"); sg("commit", "-q", "-m", "base");
  const B = sg("rev-parse", "HEAD");
  fs.mkdirSync(path.join(sr, "scripts", "ci"), { recursive: true });
  fs.writeFileSync(path.join(sr, "scripts", "ci", "x.mjs"), "// boundary\n");
  fs.writeFileSync(path.join(sr, "sub", "a.js"), "a\n");
  sg("add", "-A"); sg("commit", "-q", "-m", "head");
  const H = sg("rev-parse", "HEAD");
  const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  // 상속된 설정: diff.relative=true 면 하위 디렉터리 기준 상대 경로가 되어 상위 경계 파일이 목록에서 빠진다.
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "diff.relative";
  process.env.GIT_CONFIG_VALUE_0 = "true";
  try {
    const got = changedPathsBetween(path.join(sr, "sub"), B, H);
    assert.deepEqual([...got].sort(), ["scripts/ci/x.mjs", "sub/a.js"], "변경 파일은 저장소 루트 기준 전체 경로여야 한다");
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${n} passed`);
