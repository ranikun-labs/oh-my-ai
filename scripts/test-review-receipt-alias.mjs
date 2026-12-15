#!/usr/bin/env node
// RPL-511 PR #474 R1 MAJOR-1·2·3 회귀 테스트.
// MAJOR-1: 비활성 모델의 대소문자 변형·날짜 접미사 변형은 ADVISORY 에서도 차단한다.
// MAJOR-2: 모호한 별칭(후보 2개 이상)은 미등록 경고로 통과시키지 않고 후보 전부로 판정한다.
// MAJOR-3: STRICT 등급(high·gate·expert)은 별칭·대소문자 변형 영수증을 인정하지 않는다.
// 각 반례는 수정 전 ok=true 였고, 수정 후 ok=false 여야 한다(FAIL→PASS). 정상 대조군은 정식 ID 정확 일치를 통과시킨다.
// 네트워크·실제 정책을 쓰지 않는다. 모델 이름과 키는 모두 가짜이며 임시 디렉터리에만 쓴다.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as RR from "./lib/review-receipt.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const T = mkdtempSync(join(tmpdir(), "rpl511-alias-"));
const eff = { low: true, medium: true, high: true, xhigh: false, max: false };
const m = (id, family, enabled = true) => ({ provider: "anthropic", family, version: "1", id, enabled, efforts: eff, modes: { standard: true, fast: false } });
const models = [m("fx-opus-5", "fx-opus"), m("fx-sonnet-1", "fx-sonnet"), m("fx-sonnet-2", "fx-sonnet"), m("fx-haiku-9", "fx-haiku", false)];
const pol = {
  schema_version: 1, policy_version: "p", previous_version: null, status: "ACTIVE", approved_by: "o", approved_at: "2026-12-08T00:00:00Z", models, roles: {},
  review_grades: {
    low: [{ provider: "anthropic", model: "fx-sonnet-1", effort: "high" }, { provider: "anthropic", model: "fx-sonnet-2", effort: "high" }, { provider: "anthropic", model: "fx-opus-5", effort: "low" }],
    standard: [{ provider: "anthropic", model: "fx-opus-5", effort: "medium" }],
    gate: [{ provider: "anthropic", model: "fx-opus-5", effort: "high" }],
  },
};
const cfg = join(T, "cfg");
mkdirSync(join(cfg, "oh-my-ai"), { recursive: true });
writeFileSync(join(cfg, "oh-my-ai", "model-policy.json"), JSON.stringify(pol));
const env = { ...process.env, XDG_CONFIG_HOME: cfg, OH_MY_AI_STATE_ROOT: join(T, "state") };
delete env.OH_MY_AI_MODEL_POLICY;
const bp = RR.loadBranchPolicy(join(REPO_ROOT, "config/review-policy.json"), { trust: "file" });
const root = RR.receiptRoot(env);

// 기록 후 판정. 수정 전 버그는 이 판정이 ok=true 로 나왔다.
function verdict(name, overrides, base = "dev") {
  rmSync(root, { recursive: true, force: true });
  const r = {
    repo: "ranikun-labs/oh-my-ai", pr: 7, head_sha: "a".repeat(40), verdict: "MERGE_READY", grade: "standard", review_kind: "full",
    reviewer_provider: "claude", reviewer_model: "x", reviewer_effort: "high", reviewer_effort_requested: "high",
    reviewer_effort_effective: "high", effort_evidence: "runtime_observed", round: 1,
    findings: { blocker: 0, major: 0, minor: 0 }, reviewer_id: "r", writer_id: "w", recorded_at: new Date().toISOString(), ...overrides,
  };
  RR.writeReviewReceipt(r, { root });
  return RR.verifyReviewReceipt({ repo: r.repo, pr: 7, sha: r.head_sha, env, root, base, branchPolicy: bp, cwd: REPO_ROOT });
}

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(`ok - ${name}`); } catch (e) { results.push(`not ok - ${name}: ${e.message}`); process.exitCode = 1; }
};

// MAJOR-1: 비활성 모델의 변형 표기는 ADVISORY 에서도 차단된다.
check("MAJOR-1 비활성 모델 정식 ID(fx-haiku-9)는 standard 에서 차단", () => {
  assert.equal(verdict("E", { reviewer_model: "fx-haiku-9" }).ok, false);
});
check("MAJOR-1 대소문자 변형(FX-HAIKU-9)은 standard 에서 차단(수정 전 통과)", () => {
  assert.equal(verdict("F", { reviewer_model: "FX-HAIKU-9" }).ok, false);
});
check("MAJOR-1 날짜 접미사 변형(fx-haiku-9-20251001)은 standard 에서 차단(수정 전 통과)", () => {
  assert.equal(verdict("G", { reviewer_model: "fx-haiku-9-20251001" }).ok, false);
});
check("MAJOR-1 대소문자 변형 + 강도 UNKNOWN 도 차단(수정 전 통과)", () => {
  assert.equal(verdict("H", { reviewer_model: "FX-HAIKU-9", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only" }).ok, false);
});

// MAJOR-2: 모호한 별칭은 후보 전부로 판정한다. 후보 중 standard 를 낼 수 없는 모델이 있으면 거부한다.
check("MAJOR-2 모호한 별칭 sonnet 은 관측 강도 high 로 standard 통과하지 않는다(수정 전 통과)", () => {
  assert.equal(verdict("B", { reviewer_model: "sonnet" }).ok, false);
});
check("MAJOR-2 모호한 별칭 sonnet 은 강도 UNKNOWN 으로도 standard 통과하지 않는다(수정 전 통과)", () => {
  assert.equal(verdict("D", { reviewer_model: "sonnet", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only" }).ok, false);
});

// MAJOR-3: STRICT 등급은 별칭·대소문자 변형을 정식 ID 로 바꿔 통과시키지 않는다.
check("MAJOR-3 gate 등급에서 별칭 opus 는 통과하지 않는다(수정 전 통과)", () => {
  assert.equal(verdict("I", { reviewer_model: "opus", grade: "gate" }).ok, false);
});
check("MAJOR-3 high 등급에서 대소문자 변형 FX-OPUS-5 는 기록 단계에서 정규화되어도 verify 가 거부한다", () => {
  const v = verdict("P", { reviewer_model: "FX-OPUS-5", grade: "high" });
  assert.equal(v.ok, false);
});

// 대조군: 정식 ID 를 정확히 쓰면 ADVISORY standard 에서 통과한다(수정이 정상 경로를 막지 않는지 확인).
check("대조군 정식 ID fx-opus-5 는 standard(medium 강도)에서 통과한다", () => {
  const v = verdict("C", { reviewer_model: "fx-opus-5", reviewer_effort: "medium", reviewer_effort_requested: "medium", reviewer_effort_effective: "medium" });
  assert.equal(v.ok, true, v.message);
});

rmSync(T, { recursive: true, force: true });
for (const line of results) console.log(line);
if (process.exitCode) {
  console.log("test-review-receipt-alias: FAILED");
} else {
  console.log(`test-review-receipt-alias: ok (${results.length} tests)`);
}
