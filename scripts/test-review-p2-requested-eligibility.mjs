#!/usr/bin/env node
// RPL-544 P2: 병합 경로의 강도 적격성 판정 반례 테스트.
// 관측 강도(effective)가 UNKNOWN 이라는 사실만으로는 차단하지 않고, 요청 강도가 정책에 맞을 때 적격으로 본다.
// 요청 강도가 없거나 정책 밖이면 차단한다(fail-closed). self_reported 는 관측값으로 쓰지 않는다.
// 임시 XDG_STATE_HOME·XDG_CONFIG_HOME 만 쓰며 실제 설정·GitHub 에는 접근하지 않는다(PR 사실은 주입한다).
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as RR from "./lib/review-receipt.mjs";
import { writeBoundReceipt, fixtureClaudeConfigDir } from "./lib/claude-binding-test-fixture.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 9;
const SHA = "a".repeat(40);
const SHA_B = "b".repeat(40);
const BASE = "3".repeat(40);

const stateHome = mkdtempSync(join(tmpdir(), "rpl544-p2-"));
const cfg = join(stateHome, "cfg");
mkdirSync(join(cfg, "oh-my-ai"), { recursive: true });
// 가짜 모델(fx-*)만 쓴다. medium 은 gate 까지, low 는 high 까지, xhigh 는 비활성.
const efforts = { low: true, medium: true, high: true, xhigh: false, max: false };
writeFileSync(join(cfg, "oh-my-ai", "model-policy.json"), JSON.stringify({
  schema_version: 1, policy_version: "rpl544-p2-v1", previous_version: null, status: "ACTIVE",
  approved_by: "owner-fixture", approved_at: "2026-12-17T00:00:00Z",
  models: [{ provider: "anthropic", family: "fx-opus", version: "5", id: "fx-opus-5", enabled: true, efforts, modes: { standard: true, fast: false } }],
  roles: {},
  review_grades: {
    high: [{ provider: "anthropic", model: "fx-opus-5", effort: "low" }],
    gate: [{ provider: "anthropic", model: "fx-opus-5", effort: "medium" }],
  },
}));
const env = { ...process.env, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: cfg, HOME: stateHome };
delete env.OH_MY_AI_STATE_ROOT;
delete env.OH_MY_AI_MODEL_POLICY;
const ROOT = RR.receiptRoot(env);
// RPL-401: Claude 영수증은 검수 실행 결합이 필요하다. 결합 fixture 는 임시 루트 아래에만 만든다(실제 ~/.claude 금지).
env.CLAUDE_CONFIG_DIR = fixtureClaudeConfigDir(ROOT);

const base = {
  repo: REPO, pr: PR, head_sha: SHA, verdict: "MERGE_READY", grade: "gate",
  reviewer_provider: "claude", reviewer_model: "fx-opus-5", round: 1,
  findings: { blocker: 0, major: 0, minor: 0 }, reviewer_id: "reviewer-a", writer_id: "writer-b",
  recorded_at: new Date().toISOString(),
};
// 관측 강도 없이 요청 강도만 있는 기록(실제 런타임 관측 아님).
const requestedOnly = (requested) => ({
  reviewer_effort: requested, reviewer_effort_requested: requested,
  reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only",
});
const facts = (sha, files) => ({
  state: "open", baseRepo: REPO, headRepo: REPO, baseRef: "master", baseSha: BASE,
  headRef: "feat", headSha: sha, mainTipSha: "d".repeat(40), mergeable: true,
  mergeableState: "clean", compareStatus: "ahead", files, prAuthor: "ai-writer",
});
// 기록(들)을 쓰고 병합 경로로 판정한다. history 는 먼저 쓰는 full 기록들이다.
const verifyWith = ({ history = [], latest, sha = SHA, files = ["docs/context/x.md"] }) => {
  rmSync(join(ROOT, "ranikun-labs"), { recursive: true, force: true });
  for (const h of history) writeBoundReceipt(h, { root: ROOT });
  writeBoundReceipt(latest, { root: ROOT });
  return RR.verifyReviewReceipt({
    repo: REPO, pr: PR, sha, env, root: ROOT, base: "master", baseSha: BASE,
    prFacts: () => facts(sha, files),
  });
};
const verify = (r, opts) => verifyWith({ latest: r, ...opts });

let n = 0;
const fails = [];
const t = (name, fn) => {
  try {
    fn();
    n++;
    console.log(`ok - ${name}`);
  } catch (e) {
    fails.push(name);
    console.log(`not ok - ${name}: ${String(e.message).split("\n")[0]}`);
  }
};

// ---- 목표 1·2: 관측 UNKNOWN + 요청 적격 → 허용, 요청 부적격·누락 → 차단 ----
t("P2 (a) gate Claude: 요청 medium 이 정책상 gate 적격이면 관측 UNKNOWN 이어도 허용한다(요청 적격 라벨)", () => {
  const r = verify({ ...base, ...requestedOnly("medium") });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, "requested-eligible");
});

t("P2 (b) 요청 강도 값이 정책 단계 밖(ultra)이면 gate 는 차단한다", () => {
  const r = verify({ ...base, ...requestedOnly("ultra") });
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, RR.RECEIPT_REASON.evidence);
});

t("P2 (b) 요청 강도 값이 정책 단계 밖(ultra)이면 low(ADVISORY 완화 등급)도 차단한다", () => {
  const r = verify({ ...base, grade: "low", ...requestedOnly("ultra") });
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, RR.RECEIPT_REASON.evidence);
});

// 사유 코드는 정책 조회 결과(미등록 → insufficient, 강도 단계 밖 → evidence)에 따라 다르므로 차단 여부만 본다.
// RPL-544 R2 M-01: 요청 적격 경로에서 정책에 없는 모델은 fail closed 한다. 관측 UNKNOWN 의 ADVISORY 완화(기존 RPL-511 (2))로 빠져나가지 않는다.
// 반례는 수정 전 FAIL(ok:true, 완화 경고로 통과), 수정 후 PASS(차단)를 기록한다.
t("P2 (b) 요청 모델이 정책에 없으면 요청 적격으로도 완화로도 통과하지 않는다(low, fail closed)", () => {
  const r = verify({ ...base, grade: "low", reviewer_model: "fx-unknown-9", ...requestedOnly("medium") });
  assert.equal(r.ok, false, `미등록 모델이 통과함: ${r.message}`);
  assert.notEqual(r.evidence, "requested-eligible", "미등록 모델은 요청 적격 라벨을 받지 않는다");
});

t("불변식: 요청 강도가 정책에서 꺼진 값(xhigh)이면 gate 는 차단한다", () => {
  const r = verify({ ...base, ...requestedOnly("xhigh") });
  assert.equal(r.ok, false);
});

// ---- 목표 3: self_reported 와 runtime_observed 를 분리한다(자기 신고는 관측값이 아니다) ----
t("P2 (c) self_reported 자기 신고 강도는 저등급에서도 관측 강도(effective)로 쓰지 않는다", () => {
  const r = { ...base, grade: "low", reviewer_effort: "medium", reviewer_effort_requested: "medium", reviewer_effort_effective: "high", effort_evidence: "self_reported" };
  assert.equal(RR.effortFields(r).effective, "UNKNOWN");
  assert.equal(RR.effortFields(r).evidence, "self_reported");
});

t("P2 (c) self_reported 가 있는 gate 영수증은 자기 신고 값이 아니라 요청 적격으로 판정하고 관측 라벨을 붙이지 않는다", () => {
  const r = verify({ ...base, reviewer_effort: "medium", reviewer_effort_requested: "medium", reviewer_effort_effective: "high", effort_evidence: "self_reported" });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, "requested-eligible");
});

// ---- 불변식: 그대로 차단되어야 하는 항목(FAIL 조건) ----
t("불변식: HEAD 불일치(기록 SHA ≠ 검사 SHA)는 차단한다", () => {
  const r = verify({ ...base, head_sha: SHA_B, ...requestedOnly("medium") }, { sha: SHA });
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, RR.RECEIPT_REASON.mismatch);
});

t("불변식: MERGE_READY 가 아니면 차단한다", () => {
  const r = verify({ ...base, verdict: "CHANGES_REQUIRED", ...requestedOnly("medium") });
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, RR.RECEIPT_REASON.rejected);
});

t("불변식: BLOCKER 가 남아 있으면 차단한다", () => {
  const r = verify({ ...base, findings: { blocker: 1, major: 0, minor: 0 }, ...requestedOnly("medium") });
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, RR.RECEIPT_REASON.rejected);
});

t("불변식: MAJOR 가 남아 있으면 차단한다", () => {
  const r = verify({ ...base, findings: { blocker: 0, major: 1, minor: 0 }, ...requestedOnly("medium") });
  assert.equal(r.ok, false);
  assert.equal(r.stopped_reason, RR.RECEIPT_REASON.rejected);
});

t("불변식: 검수자와 작성자가 같으면 차단한다", () => {
  // 사유 코드는 판정 순서(강도 판정 → 독립성)에 따라 달라지므로 차단 여부만 본다.
  const r = verify({ ...base, reviewer_id: "writer-b", ...requestedOnly("medium") });
  assert.equal(r.ok, false);
});

t("불변식: Delta 기준 full 이 요청 강도 부적격(xhigh)이면 delta 는 차단한다", () => {
  const full = { ...base, head_sha: SHA_B, ...requestedOnly("xhigh") };
  const delta = { ...base, review_kind: "delta", base_sha: SHA_B, delta_grade: "low", ...requestedOnly("medium") };
  const r = verifyWith({ history: [full], latest: delta });
  assert.equal(r.ok, false);
});

t("불변식: Delta 가 등급을 낮추는데 변경 파일을 확인하지 못하면 차단한다(등급 하향 금지)", () => {
  const full = { ...base, head_sha: SHA_B, ...requestedOnly("medium") };
  const delta = { ...base, review_kind: "delta", base_sha: SHA_B, delta_grade: "low", ...requestedOnly("medium") };
  const r = verifyWith({ history: [full], latest: delta });
  assert.equal(r.ok, false);
});

t("불변식: Owner 확인 경로가 바뀌었고 Owner 승인이 없으면 차단한다", () => {
  const r = verify({ ...base, ...requestedOnly("medium") }, { files: ["scripts/lib/review-receipt.mjs"] });
  assert.equal(r.ok, false);
});

// ---- RPL-544 P2 fail-closed: 실행 결과가 SUCCEEDED 가 아니면 요청 적격이어도 허용하지 않는다 ----
// 반례는 수정 전 FAIL(요청 적격으로 통과), 수정 후 PASS(차단)를 기록한다.
for (const code of ["NOT_SUCCEEDED", "PROCESS_TREE_UNCONFIRMED", "THREAD_ID_MISSING", "TURN_ID_MISSING", "EFFECTIVE_MISSING", "BINDING_MISSING", "MODEL_MISMATCH", "EFFORT_MISMATCH"]) {
  t(`P2 fail-closed: 실행 결과 ${code} 가 있으면 요청 적격이어도 gate 는 차단한다`, () => {
    const r = verify({ ...base, ...requestedOnly("medium"), codex_runner_observation: { ok: false, code } });
    assert.equal(r.ok, false, `${code} 인데 허용됨: ${r.message}`);
  });
}
t("P2 fail-closed: 실행 결과가 성공(ok:true)이고 바인딩이 맞으면 요청 적격 기록과 무관하게 판정을 막지 않는다(회귀)", () => {
  const r = verify({ ...base, ...requestedOnly("medium"), codex_runner_observation: { ok: true } });
  assert.equal(r.ok, true, r.message);
});

// ---- RPL-544 P2 + RPL-511: 통합 브랜치 대상 high·gate 의 요청 적격 통과는 ADVISORY 경고를 남긴다(병합은 막지 않는다) ----
t("P2 RPL-511 경고: 통합 브랜치(master) 대상 high 등급 요청 적격 통과는 경고를 남긴다", () => {
  const r = verify({ ...base, grade: "high", ...requestedOnly("low") });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, "requested-eligible");
  assert.match(r.warning ?? "", /경고/, "통합 브랜치 high 요청 적격 통과는 ADVISORY 경고를 남겨야 한다");
});

// ---- RPL-544 R2 MINOR 3: 원격 미러(skipReviewerPolicy)가 관측으로 인정한 강도와 evidence 라벨을 일치시킨다(판정 결과는 그대로) ----
// 바인딩 없는 runtime_observed 는 원격 미러에서 관측 강도로 쓰인다(A-1 이전 해석). 라벨도 observed 여야 하며 unknown-no-condition 이면 안 된다.
t("MINOR 3: 원격 미러가 관측으로 인정한 바인딩 없는 runtime_observed 의 evidence 라벨은 observed 다(판정은 통과 그대로)", () => {
  const rec = {
    ...base, grade: "gate", reviewer_model: "opus", reviewer_effort: "high", reviewer_effort_requested: "high",
    reviewer_effort_effective: "high", effort_evidence: "runtime_observed",
  };
  const r = RR.checkReceipt(rec, { repo: REPO, pr: PR, sha: SHA }, RR.loadReviewPolicy(RR.DEFAULT_POLICY_PATH), null, null, { skipReviewerPolicy: true });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.evidence, RR.EVIDENCE_PATH.observed);
});

// ---- RPL-544 R2 MINOR 1: 같은 정책·모델·관측 UNKNOWN 에서 요청 강도만 바꿔 HIGH·GATE 결과를 비교한다(역전 여부) ----
// 현재 정책: high 는 low 이상, gate 는 medium 이상. 역전(gate 통과 · high 차단)이 없어야 한다.
// 이 표는 현재 동작을 고정한다(동작 변경 없음). 비공개 review_grades 경로이며 legacy 기준은 HIGH 를 인정하지 않는다(비공개 정책 필요).
t("P2 등급 비교(MINOR 1): 같은 정책·모델·관측 UNKNOWN 에서 gate 가 통과하면 high 도 통과한다(역전 없음)", () => {
  const table = {};
  for (const eff of ["low", "medium"]) {
    const g = verify({ ...base, grade: "gate", ...requestedOnly(eff) });
    const h = verify({ ...base, grade: "high", ...requestedOnly(eff) });
    table[eff] = { gate: g.ok, high: h.ok };
    if (g.ok) assert.equal(h.ok, true, `역전: 요청 ${eff} 에서 gate 통과·high 차단 (${h.message})`);
  }
  assert.deepEqual(table, { low: { gate: false, high: true }, medium: { gate: true, high: true } });
});

if (fails.length > 0) {
  console.log(`FAIL ${fails.length}/${n + fails.length} RPL-544 P2 requested eligibility`);
  process.exit(1);
}
console.log(`PASS ${n}/${n} RPL-544 P2 requested eligibility`);
