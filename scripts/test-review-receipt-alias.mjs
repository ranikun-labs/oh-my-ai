#!/usr/bin/env node
// RPL-511 PR #474 R1 MAJOR-1·2·3 회귀 테스트.
// MAJOR-1: 비활성 모델의 대소문자 변형·날짜 접미사 변형은 ADVISORY 에서도 차단한다.
// MAJOR-2: 모호한 별칭(후보 2개 이상)은 미등록 경고로 통과시키지 않고 후보 전부로 판정한다.
// MAJOR-3: STRICT 등급(high·gate·expert)은 별칭·대소문자 변형 영수증을 인정하지 않는다.
// 각 반례는 수정 전 ok=true 였고, 수정 후 ok=false 여야 한다(FAIL→PASS). 정상 대조군은 정식 ID 정확 일치를 통과시킨다.
// 네트워크·실제 정책을 쓰지 않는다. 모델 이름과 키는 모두 가짜이며 임시 디렉터리에만 쓴다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as RR from "./lib/review-receipt.mjs";
import { runRecord } from "./review-receipt.mjs";
import { writeBoundReceipt, fixtureClaudeConfigDir } from "./lib/claude-binding-test-fixture.mjs";
import { makeReviewerNonce } from "./lib/review-receipt-agent-binding.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_SLUG = "ranikun-labs/oh-my-ai";
const REPO = REPO_SLUG;
// RPL-526: 병합 판정 픽스처용 Base SHA(모든 판정에서 같은 값을 쓴다).
const BASE_SHA = "4".repeat(40);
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
// RPL-401: Claude 영수증은 검수 실행 결합이 필요하다. 결합 fixture 는 이 임시 루트 아래에만 만든다(실제 ~/.claude 금지).
env.CLAUDE_CONFIG_DIR = fixtureClaudeConfigDir(root);

// 기록 후 판정. 수정 전 버그는 이 판정이 ok=true 로 나왔다.
function verdict(name, overrides, base = "dev") {
  rmSync(root, { recursive: true, force: true });
  const r = {
    repo: "ranikun-labs/oh-my-ai", pr: 7, head_sha: "a".repeat(40), verdict: "MERGE_READY", grade: "standard", review_kind: "full",
    reviewer_provider: "claude", reviewer_model: "x", reviewer_effort: "high", reviewer_effort_requested: "high",
    reviewer_effort_effective: "high", effort_evidence: "runtime_observed", round: 1,
    findings: { blocker: 0, major: 0, minor: 0 }, reviewer_id: "r", writer_id: "w", recorded_at: new Date().toISOString(), ...overrides,
  };
  writeBoundReceipt(r, { root });
  // RPL-526: 병합 판정은 PR 사실을 대조한다. 같은 base 의 고정 사실(문서만 변경)을 주입한다.
  const prFacts = () => ({ headSha: r.head_sha, baseRef: base, baseSha: BASE_SHA, files: ["docs/context/x.md"], prAuthor: "ai-writer" });
  return RR.verifyReviewReceipt({ repo: r.repo, pr: 7, sha: r.head_sha, env, root, base, baseSha: BASE_SHA, prFacts, branchPolicy: bp, cwd: REPO_ROOT });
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

// MAJOR-01: 앞뒤 공백이 섞인 비활성 모델 이름은 unmatched 로 빠져 ADVISORY 를 통과하면 안 된다.
check("MAJOR-01 앞뒤 공백이 섞인 비활성 모델(' FX-HAIKU-9')은 차단한다(수정 전 unmatched 통과)", () => {
  const a = RR.resolveModelAlias(pol, "anthropic", " FX-HAIKU-9");
  assert.equal(a.blocked, true, JSON.stringify(a));
  // 형식 검사가 기록 단계에서 던지거나, 기록이 통과해도 판정에서 거부해야 한다(둘 다 차단).
  let blockedByShape = false;
  try { blockedByShape = verdict("Q", { reviewer_model: " FX-HAIKU-9" }).ok === false; } catch (e) { blockedByShape = /공백|제어 문자/.test(e.message); }
  assert.equal(blockedByShape, true);
});

// MAJOR-03 E2E: 실제 runRecord 로 별칭 정규화된 STRICT(gate) 기준 full 을 만든 뒤 Delta 를 검증한다.
// 수정 전에는 기준 full 의 정규화를 보지 않아 Delta 가 통과했다(FAIL→PASS).
check("MAJOR-03 E2E: 별칭 정규화된 gate 기준 full 위의 Delta 는 거부한다(수정 전 통과)", () => {
  rmSync(root, { recursive: true, force: true });
  const repoDir = mkdtempSync(join(T, "delta-"));
  const git = (...args) => execFileSync("git", ["-C", repoDir, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  const commit = (rel, text) => { mkdirSync(join(repoDir, rel, ".."), { recursive: true }); writeFileSync(join(repoDir, rel), text); git("add", "-A"); git("commit", "-q", "-m", rel); return git("rev-parse", "HEAD"); };
  const A = commit("docs/a.md", "a\n");
  const B = commit("docs/b.md", "b\n");
  const common = { repo: REPO_SLUG, pr: 7, verdict: "MERGE_READY", reviewer_provider: "claude", reviewer_effort: "high", reviewer_effort_effective: "high",
    effort_evidence: "runtime_observed", round: 1, findings: { blocker: 0, major: 0, minor: 0 }, writer_id: "writer-b" };
  // RPL-556: 별칭 STRICT 기록은 record 단계에서 거부되므로, 이미 저장된 기준 영수증(별칭 정규화 형태)은 기록 경로를 거치지 않고 같은 형식으로 만든다.
  writeBoundReceipt({ repo: REPO_SLUG, pr: 7, head_sha: A, verdict: "MERGE_READY", grade: "gate", review_kind: "full", reviewer_provider: "claude",
    reviewer_model: "fx-opus-5", reviewer_model_requested: "opus", reviewer_model_resolution: "ALIAS", reviewer_effort: "high", reviewer_effort_requested: "high",
    reviewer_effort_effective: "high", effort_evidence: "runtime_observed", round: 1, findings: { blocker: 0, major: 0, minor: 0 }, reviewer_id: "reviewer-a",
    writer_id: "writer-b", recorded_at: new Date().toISOString() }, { root });
  const hist = RR.loadPrHistory(root, REPO_SLUG, 7);
  assert.equal(hist.length, 1, "기준 full 이 기록되어야 한다");
  assert.equal(hist[0].reviewer_model_resolution, "ALIAS", "기준 full 은 별칭 정규화 영수증이어야 한다");
  runRecord({ ...common, sha: B, grade: "gate", reviewer_model: "fx-opus-5", reviewer_id: "reviewer-d", review_kind: "delta", base_sha: A, delta_grade: "low" }, { env });
  const prFacts = () => ({ headSha: B, baseRef: "dev", baseSha: BASE_SHA, files: ["docs/b.md"], prAuthor: "ai-writer" });
  const v = RR.verifyReviewReceipt({ repo: REPO_SLUG, pr: 7, sha: B, env, root, cwd: repoDir, base: "dev", baseSha: BASE_SHA, prFacts, branchPolicy: bp });
  assert.equal(v.ok, false, `별칭 정규화 기준 full 위의 Delta 는 거부해야 한다: ${v.message}`);
  assert.match(v.message, /기준 full|별칭|STRICT/);
});

// RPL-556: 기록 생성 전 사전 실패. 거부가 확실한 기록은 파일을 쓰지 않고 실패해야 하고, 같은 nonce 의 중복 기록은 막아야 한다.
const P556 = 7;
const A556 = "e".repeat(40);
const B556 = "f".repeat(40);
const common556 = { repo: REPO_SLUG, pr: P556, verdict: "MERGE_READY", reviewer_provider: "claude", reviewer_effort: "medium", reviewer_effort_effective: "medium",
  effort_evidence: "runtime_observed", round: 1, findings: { blocker: 0, major: 0, minor: 0 }, writer_id: "writer-b" };
const fresh556 = () => rmSync(root, { recursive: true, force: true });
const anyRecordStored556 = () => existsSync(RR.receiptFilePath(root, REPO_SLUG, P556)) || RR.loadPrHistory(root, REPO_SLUG, P556).length > 0;

check("RPL-556 (1) 별칭 모델 STRICT(gate) 기록은 파일을 만들지 않고 실패한다(수정 전 저장 후 경고만 남김)", () => {
  fresh556();
  assert.throws(() => runRecord({ ...common556, sha: A556, grade: "gate", reviewer_model: "opus", reviewer_id: "reviewer-a", review_kind: "full" }, { env }), /별칭/);
  assert.equal(anyRecordStored556(), false, "거부된 기록이 저장되면 안 된다");
});

check("RPL-556 (2) 같은 nonce 의 두 번째 기록은 실패하고 첫 파일과 이력은 그대로다(수정 전 영수증 2건)", () => {
  fresh556();
  const nonce = makeReviewerNonce({ pr: P556, sha: A556, round: 1 });
  const first = { ...common556, sha: A556, grade: "standard", reviewer_model: "fx-opus-5", reviewer_id: nonce, review_kind: "full" };
  const r1 = runRecord(first, { env });
  const before = readFileSync(r1.file, "utf8");
  const histBefore = RR.loadPrHistory(root, REPO_SLUG, P556).length;
  assert.equal(histBefore, 1);
  assert.throws(() => runRecord({ ...first, reviewer_model: "fx-opus-5" }, { env }), /새 nonce/);
  assert.equal(readFileSync(r1.file, "utf8"), before, "기존 최신 파일은 덮어쓰면 안 된다");
  assert.equal(RR.loadPrHistory(root, REPO_SLUG, P556).length, histBefore, "이력에 두 번째 항목이 생기면 안 된다");
});

check("RPL-556 (3) 정상 nonce 기록(PR·HEAD·round 일치, 정식 모델)은 여전히 저장된다", () => {
  fresh556();
  const nonce = makeReviewerNonce({ pr: P556, sha: A556, round: 1 });
  const r = runRecord({ ...common556, sha: A556, grade: "standard", reviewer_model: "fx-opus-5", reviewer_id: nonce, review_kind: "full" }, { env });
  assert.equal(existsSync(r.file), true);
  assert.equal(RR.loadPrHistory(root, REPO_SLUG, P556).length, 1);
});

check("RPL-556 (4) nonce 의 PR·HEAD·round 가 --pr·--sha·--round 와 다르면 실패하고 기록하지 않는다", () => {
  fresh556();
  const base = { ...common556, grade: "standard", reviewer_model: "fx-opus-5", review_kind: "full" };
  assert.throws(() => runRecord({ ...base, sha: A556, reviewer_id: makeReviewerNonce({ pr: 8, sha: A556, round: 1 }) }, { env }), /nonce/);
  assert.throws(() => runRecord({ ...base, sha: A556, reviewer_id: makeReviewerNonce({ pr: P556, sha: B556, round: 1 }) }, { env }), /nonce/);
  assert.throws(() => runRecord({ ...base, sha: A556, reviewer_id: makeReviewerNonce({ pr: P556, sha: A556, round: 2 }) }, { env }), /nonce/);
  assert.equal(anyRecordStored556(), false, "불일치 nonce 기록이 저장되면 안 된다");
});

rmSync(T, { recursive: true, force: true });
for (const line of results) console.log(line);
if (process.exitCode) {
  console.log("test-review-receipt-alias: FAILED");
} else {
  console.log(`test-review-receipt-alias: ok (${results.length} tests)`);
}
