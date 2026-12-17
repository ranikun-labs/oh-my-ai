#!/usr/bin/env node
// RPL-544 P1: 검수 기록 source(출처) 선택 필드 호환과 재평가(replay) 도구 분류 테스트.
// 병합 동작은 바꾸지 않는다. 재평가는 읽기 전용이며 P2 후보 규칙은 이 도구 안에서만 쓴다.
// 임시 XDG_STATE_HOME 만 쓰고, 실제 개인 모델 정책·GitHub 은 읽지 않는다(legacy 판정).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as RR from "./lib/review-receipt.mjs";
import { parseCliArgs, runRecord } from "./review-receipt.mjs";
import * as RP from "./lib/review-receipt-replay.mjs";

const { replayReceipts, classifyReplay } = RP;
// 미구현 상태에서도 항목별 FAIL 이 보이도록 이름 import 대신 namespace 로 읽는다.
const requestedEligibilityApplies = RP.requestedEligibilityApplies ?? (() => { throw new Error("requestedEligibilityApplies 미구현"); });

const REPO = "ranikun-labs/oh-my-ai";
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const policy = RR.loadReviewPolicy(RR.DEFAULT_POLICY_PATH);
const branchPolicy = RR.loadBranchPolicy(RR.DEFAULT_POLICY_PATH, { trust: "file" });

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n  ${e.message.split("\n").join("\n  ")}`);
  }
}

// gate 등급, 요청 강도 medium, 관측 강도 UNKNOWN 인 내부 검수 기록(현행 STRICT 에서 증거 부족으로 차단).
function gateUnknown(extra = {}) {
  return {
    repo: REPO, pr: 900, head_sha: SHA, verdict: "MERGE_READY", grade: "gate", reviewer_provider: "claude", review_kind: "full",
    reviewer_model: "claude-opus-4", reviewer_effort: "medium", reviewer_effort_requested: "medium",
    reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only",
    round: 1, findings: { blocker: 0, major: 0, minor: 0 }, reviewer_id: "reviewer-1", writer_id: "writer-1",
    recorded_at: "2026-12-17T00:00:00.000Z", ...extra,
  };
}
const run = (receipt, expect) => replayReceipts({ entries: [{ receipt, expect }], policy, privatePolicy: null, branchPolicy }).items[0];

// --- source 선택 필드(기록·읽기 호환) ---
test("source: 없으면 읽을 때 unspecified", () => {
  assert.deepEqual(RR.receiptSource(gateUnknown()), { kind: "unspecified", ref: null });
});
// R2 m-01: source 형식 검사는 기록 시점(sourceShapeProblem·writeReviewReceipt)에만 한다. 판정 형식 검사(receiptShapeProblem)는 source 를 보지 않는다.
test("source: 허용 kind 는 기록 형식 통과, 그 밖은 기록 형식 오류", () => {
  for (const kind of ["internal_agent", "external_relay", "ci_api", "unspecified"]) {
    assert.equal(RR.sourceShapeProblem({ kind, ref: "x" }), null, kind);
  }
  assert.equal(RR.sourceShapeProblem(undefined), null);
  assert.match(RR.sourceShapeProblem({ kind: "gpt" }) ?? "", /source/);
  assert.match(RR.sourceShapeProblem("internal_agent") ?? "", /source/);
});
test("source(R2 m-01): 판정 형식 검사는 잘못된 source 로 바뀌지 않는다", () => {
  assert.equal(RR.receiptShapeProblem(gateUnknown({ source: { kind: "gpt" } })), null);
  assert.equal(RR.receiptShapeProblem(gateUnknown({ source: "internal_agent" })), null);
  assert.deepEqual(RR.receiptSource(gateUnknown({ source: { kind: "gpt", ref: 3 } })), { kind: "unspecified", ref: null });
});
test("source(R2 m-01): source 없음·유효·형식 오류의 checkReceipt 판정이 같다(차단 기록·통과 기록 모두)", () => {
  const expect = { repo: REPO, pr: 900, sha: SHA };
  const lowOk = (extra) => gateUnknown({ grade: "low", reviewer_model: "sonnet", reviewer_effort: "low", reviewer_effort_requested: "low", ...extra });
  for (const make of [gateUnknown, lowOk]) {
    const base = RR.checkReceipt(make(), expect, policy, null, null, { branchPolicy });
    for (const source of [{ kind: "ci_api", ref: "run-1" }, { kind: "gpt" }, "internal_agent", null, 7]) {
      assert.deepEqual(RR.checkReceipt(make({ source }), expect, policy, null, null, { branchPolicy }), base, JSON.stringify(source));
    }
  }
});
test("source(R2 m-01): 기록 시점에는 잘못된 source 를 거부한다", () => {
  const stateHome = mkdtempSync(join(tmpdir(), "rpl544-src-"));
  try {
    assert.throws(() => RR.writeReviewReceipt(gateUnknown({ source: { kind: "gpt" } }), { root: stateHome }), /source/);
  } finally {
    rmSync(stateHome, { recursive: true, force: true });
  }
});
test("source: 판정(checkReceipt)은 source 를 쓰지 않는다(동작 불변)", () => {
  const a = RR.checkReceipt(gateUnknown(), { repo: REPO, pr: 900, sha: SHA }, policy, null, null, { branchPolicy });
  const b = RR.checkReceipt(gateUnknown({ source: { kind: "ci_api", ref: "run-1" } }), { repo: REPO, pr: 900, sha: SHA }, policy, null, null, { branchPolicy });
  assert.deepEqual(a, b);
});
test("source: CLI --source-kind·--source-ref 를 받아 기록한다", () => {
  const base = ["record", "--repo", REPO, "--pr", "901", "--sha", SHA, "--verdict", "MERGE_READY", "--grade", "low",
    "--reviewer-model", "sonnet", "--reviewer-effort", "low", "--round", "1", "--blocker", "0", "--major", "0", "--minor", "0",
    "--reviewer-id", "reviewer-1", "--writer-id", "writer-1"];
  const opts = parseCliArgs([...base, "--source-kind", "internal_agent", "--source-ref", "agent-xyz"]);
  assert.deepEqual(opts.source, { kind: "internal_agent", ref: "agent-xyz" });
  assert.equal(parseCliArgs(base).source, undefined);
  assert.throws(() => parseCliArgs([...base, "--source-kind", "gpt"]), /source-kind/);
  const stateHome = mkdtempSync(join(tmpdir(), "rpl544-state-"));
  try {
    const env = { ...process.env, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: join(stateHome, "none"), HOME: stateHome };
    delete env.OH_MY_AI_STATE_ROOT;
    const r = runRecord(opts, { env });
    const saved = JSON.parse(readFileSync(r.file, "utf8"));
    assert.deepEqual(saved.source, { kind: "internal_agent", ref: "agent-xyz" });
    const r2 = runRecord({ ...parseCliArgs(base), pr: 902 }, { env });
    assert.equal(JSON.parse(readFileSync(r2.file, "utf8")).source, undefined);
  } finally {
    rmSync(stateHome, { recursive: true, force: true });
  }
});

// --- 재평가(replay) 분류 ---
test("replay: effort UNKNOWN 만 다른 gate 기록 → (a) 이전 차단·신규 허용, 변경 의도 해당", () => {
  const it = run(gateUnknown());
  assert.equal(it.current.ok, false);
  assert.equal(it.current.reason, RR.RECEIPT_REASON.evidence);
  assert.equal(it.candidate.ok, true);
  assert.equal(it.category, "a");
  assert.equal(it.intended, true);
  assert.deepEqual(it.weakening, []);
});
test("replay: 요청 모델이 정책 밖이면 신규에서도 차단", () => {
  const it = run(gateUnknown({ reviewer_model: "unlisted-model" }));
  assert.equal(it.current.ok, false);
  assert.equal(it.candidate.ok, false);
  assert.equal(it.category, "same-block");
});
test("replay: 요청 강도가 등급 기준 미달이면 신규에서도 차단", () => {
  const it = run(gateUnknown({ reviewer_effort: "low", reviewer_effort_requested: "low" }));
  assert.equal(it.candidate.ok, false);
});
test("replay: 요청 강도를 판단할 수 없으면 자동 적격 처리하지 않는다", () => {
  const r = gateUnknown({ reviewer_effort: "UNKNOWN", reviewer_effort_requested: "UNKNOWN" });
  assert.equal(requestedEligibilityApplies(r), false);
  assert.equal(run(r).candidate.ok, false);
});
test("replay: writer=reviewer 는 양쪽 차단", () => {
  const it = run(gateUnknown({ reviewer_id: "writer-1" }));
  assert.equal(it.current.ok, false);
  assert.equal(it.candidate.ok, false);
  assert.equal(it.category, "same-block");
});
test("replay: HEAD 불일치는 양쪽 차단", () => {
  const it = run(gateUnknown(), { repo: REPO, pr: 900, sha: OTHER });
  assert.equal(it.current.reason, RR.RECEIPT_REASON.mismatch);
  assert.equal(it.candidate.ok, false);
  assert.equal(it.category, "same-block");
});
test("replay: MAJOR 1 은 양쪽 차단", () => {
  const it = run(gateUnknown({ findings: { blocker: 0, major: 1, minor: 0 } }));
  assert.equal(it.current.ok, false);
  assert.equal(it.candidate.ok, false);
});
test("replay: 외부 검수 기록은 후보 규칙 대상이 아니다", () => {
  const r = { ...gateUnknown(), reviewer_provider: "external" };
  assert.equal(requestedEligibilityApplies(r), false);
});

// --- R2 M-01: 요청 강도 적격성과 관측 증거 분리 ---
test("M-01: 후보 판정은 요청 적격성으로 표시하고 관측 강도는 UNKNOWN 그대로다", () => {
  const it = run(gateUnknown());
  assert.equal(it.candidate.ok, true);
  assert.equal(it.candidate.basis, "requested-eligibility");
  assert.equal(it.observedEffort, "UNKNOWN");
  // 관측 증거 라벨(observed·policy-proof)로 나오면 요청값을 관측값처럼 쓴 것이다.
  assert.ok(![RR.EVIDENCE_PATH.observed, RR.EVIDENCE_PATH.policyProof].includes(it.candidate.evidence), String(it.candidate.evidence));
});
// RPL-544 P2 기대값 변경: 바인딩 없는 수동 runtime_observed 는 자기 신고(self_reported)다. 관측으로 세지 않으므로 요청 적격성 경로를 탄다.
// 관측값(observedEffort)은 여전히 UNKNOWN 이어야 한다(자기 신고 값이 관측 값으로 섞이지 않는다).
test("M-01: 바인딩 없는 수동 runtime_observed 는 자기 신고라 관측으로 세지 않고 요청 적격성 경로를 탄다", () => {
  const r = gateUnknown({ reviewer_effort_effective: "medium", effort_evidence: "runtime_observed" });
  assert.equal(requestedEligibilityApplies(r), true);
  const it = run(r);
  assert.equal(it.candidate.basis, "requested-eligibility");
  assert.equal(it.observedEffort, "UNKNOWN");
  assert.notEqual(it.observedEffort, "medium");
});
test("M-01: 요청 적격성 옵션 없이 부른 checkReceipt(병합 경로)는 그대로 차단한다", () => {
  const r = RR.checkReceipt(gateUnknown(), { repo: REPO, pr: 900, sha: SHA }, policy, null, null, { branchPolicy });
  assert.equal(r.ok, false);
  assert.equal(r.reason, RR.RECEIPT_REASON.evidence);
});
// Delta 기준 full 에도 같은 계약을 쓴다. 기준 full 객체를 바꾸지 않는다.
function deltaCase(baseExtra = {}, deltaExtra = {}) {
  const base = gateUnknown({ head_sha: OTHER, ...baseExtra });
  const delta = gateUnknown({ review_kind: "delta", base_sha: OTHER, delta_grade: "gate", ...deltaExtra });
  const ctx = { fulls: [base], changedPaths: null, tailMatches: false, baseIsAncestor: true };
  return { base, delta, ctx };
}
const runCtx = (receipt, ctx) => replayReceipts({ entries: [{ receipt, ctx }], policy, privatePolicy: null, branchPolicy }).items[0];
test("M-01 Delta: 기준 full 도 관측 UNKNOWN 이면 요청 적격성으로 판정하고 기준 객체를 바꾸지 않는다", () => {
  const { base, delta, ctx } = deltaCase();
  const before = JSON.stringify(base);
  const it = runCtx(delta, ctx);
  assert.equal(it.current.ok, false);
  assert.equal(it.candidate.ok, true, JSON.stringify(it.candidate));
  assert.equal(it.candidate.basis, "requested-eligibility");
  assert.equal(JSON.stringify(base), before);
  assert.equal(JSON.stringify(ctx.fulls[0]), before);
});
test("M-01 Delta: 기준 full 의 요청 강도가 기준 미달이면 후보도 차단", () => {
  const { delta, ctx } = deltaCase({ reviewer_effort: "low", reviewer_effort_requested: "low" });
  assert.equal(runCtx(delta, ctx).candidate.ok, false);
});
test("M-01 Delta: 기준 full 이 자기 검수면 양쪽 차단", () => {
  const { delta, ctx } = deltaCase({ reviewer_id: "writer-1" });
  const it = runCtx(delta, ctx);
  assert.equal(it.current.ok, false);
  assert.equal(it.candidate.ok, false);
});
test("등급 하향 금지: PR 최대 등급 gate 인데 standard 로 기록하면 양쪽 차단", () => {
  const full = gateUnknown({ head_sha: OTHER });
  const low = gateUnknown({ grade: "standard" });
  const it = runCtx(low, { fulls: [full, low], changedPaths: null, tailMatches: true, baseIsAncestor: null });
  assert.equal(it.current.reason, RR.RECEIPT_REASON.insufficient);
  assert.equal(it.candidate.ok, false);
  assert.match(it.candidate.message ?? "", /등급/);
});
test("replay: 증거 부족 외 사유로 차단됐던 기록이 신규에서 허용되면 안전 경계 약화 의심(d)", () => {
  const c = classifyReplay(gateUnknown(), { ok: false, reason: RR.RECEIPT_REASON.mismatch }, { ok: true });
  assert.equal(c.category, "a");
  assert.equal(c.intended, false);
  assert.ok(c.weakening.length > 0);
});
test("replay: 이전 허용·신규 차단은 (b)", () => {
  const c = classifyReplay(gateUnknown(), { ok: true }, { ok: false, reason: RR.RECEIPT_REASON.rejected });
  assert.equal(c.category, "b");
});
test("replay: 옛 기록(강도 필드 1개)도 후보 규칙에서 형식 오류가 나지 않는다", () => {
  const r = gateUnknown();
  delete r.reviewer_effort_requested; delete r.reviewer_effort_effective; delete r.effort_evidence;
  const it = run(r);
  assert.equal(it.candidate.ok, true, JSON.stringify(it.candidate));
  assert.equal(it.category, "a");
});
test("replay: 입력 기록을 바꾸지 않는다(읽기 전용)", () => {
  const r = gateUnknown();
  const before = JSON.stringify(r);
  run(r);
  assert.equal(JSON.stringify(r), before);
});

if (failures > 0) {
  console.log(`\n${failures} FAIL`);
  process.exit(1);
}
console.log("\nALL PASS");
