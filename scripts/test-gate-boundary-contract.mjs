#!/usr/bin/env node
// RPL-526 B(Owner 결정 11610): GATE 일반 경계 허용의 판정 계약 테스트.
// 범위: oh-my-ai · base=dev · GATE 외부 검수 · 실제 Owner 보호 대상이 아닌 변경.
// 판정 책임 분리: ① 검수 등급 하한 ② 외부 검수 인정 범위 ③ Owner 보호 경로 ④ Owner 승인 여부 ⑤ 병합 실행 권한.
// Owner APPROVED 는 ④ 이며 ② 의 검수 증거를 대신하지 않는다. 이 파일은 파일 시스템·GitHub 에 접근하지 않는다(정책 파일만 읽는다).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_POLICY_PATH, externalCoverProblem, gateGeneralBoundaryApplies, isOwnerConfirmPath, loadBranchPolicy, loadReviewPolicyTrusted,
} from "./lib/review-receipt.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = "ranikun-labs/oh-my-ai";
const bp = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
// 테스트에서는 정책 신선도(fresh)만 고정한다. 판정 로직은 실제 정책 파일을 그대로 쓴다.
const policy = { ...loadReviewPolicyTrusted(DEFAULT_POLICY_PATH, { trust: "file" }), fresh: true };
const failures = [];
const check = (name, fn) => {
  try { fn(); console.log(`ok - ${name}`); } catch (e) { failures.push(name); console.log(`FAIL - ${name}: ${e.message}`); }
};
const cover = (o) => externalCoverProblem({ repo: REPO, base: "dev", policy, branchPolicy: bp, ...o });

// 1. 허용: oh-my-ai dev GATE 일반 경계 변경(경계 문서·스킬·계약)
check("GATE 일반 경계 변경은 oh-my-ai dev 에서 외부 검수로 허용된다", () => {
  assert.equal(cover({ grade: "gate", prGrade: "gate", changedPaths: ["skills/senior/SKILL.md", "contracts/harness-procedures.v1.json"] }), null);
});
// 2. LOW·STANDARD 의 기존 경계 거부는 그대로
check("LOW 는 같은 일반 경계 변경을 외부 검수로 인정하지 않는다", () => {
  assert.notEqual(cover({ grade: "low", prGrade: "low", changedPaths: ["skills/senior/SKILL.md"] }), null);
});
check("STANDARD 는 같은 일반 경계 변경을 외부 검수로 인정하지 않는다", () => {
  assert.notEqual(cover({ grade: "standard", prGrade: "standard", changedPaths: ["instructions/harness.md"] }), null);
});
// 3. 실제 신뢰 루트 거부 유지
check("GATE 라도 신뢰 루트(검수 기록 라이브러리)가 바뀌면 거부한다", () => {
  assert.notEqual(cover({ grade: "gate", prGrade: "gate", changedPaths: ["scripts/lib/review-receipt.mjs"] }), null);
});
check("GATE 라도 정책 파일(config/review-policy.json)이 바뀌면 거부한다", () => {
  assert.notEqual(cover({ grade: "gate", prGrade: "gate", changedPaths: ["config/review-policy.json"] }), null);
});
check("GATE 라도 보호 규칙 파일(스냅샷)이 바뀌면 거부한다", () => {
  assert.notEqual(cover({ grade: "gate", prGrade: "gate", changedPaths: ["scripts/fixtures/git-rules-section.snapshot.md"] }), null);
});
// 4. Owner APPROVED 는 검수 증거를 대신하지 않는다(외부 검수 판정 함수는 승인 입력을 받지 않는다)
check("외부 검수 판정 함수는 Owner 승인 입력을 받지 않는다(승인으로 증거 대체 불가)", () => {
  const src = readFileSync(resolve(here, "lib/review-receipt.mjs"), "utf8");
  const sig = src.match(/export function externalCoverProblem\(\{([^}]*)\}\)/);
  assert.ok(sig, "externalCoverProblem 서명을 찾아야 한다");
  assert.doesNotMatch(sig[1], /owner(Approved|Approval)/i);
});
check("Owner 보호 경로는 승인 인자를 넘겨도 외부 검수로 열리지 않는다", () => {
  assert.notEqual(cover({ grade: "gate", prGrade: "gate", changedPaths: ["config/review-policy.json"], ownerApproved: true }), null);
});
// 5. 다른 저장소·main·master 대상 기존 제한 유지
check("GATE 일반 경계 허용은 base 가 dev 가 아니면 적용되지 않는다", () => {
  assert.equal(gateGeneralBoundaryApplies(bp, REPO, "master", "gate", "gate"), false);
  assert.equal(gateGeneralBoundaryApplies(bp, REPO, "main", "gate", "gate"), false);
  assert.notEqual(cover({ grade: "gate", prGrade: "gate", base: "master", changedPaths: ["skills/senior/SKILL.md"] }), null);
});
check("GATE 일반 경계 허용은 다른 저장소에 적용되지 않는다", () => {
  assert.equal(gateGeneralBoundaryApplies(bp, "ranikun-labs/platform-infra", "dev", "gate", "gate"), false);
  assert.notEqual(cover({ repo: "ranikun-labs/platform-infra", grade: "gate", prGrade: "gate", changedPaths: ["skills/senior/SKILL.md"] }), null);
});
// 6. 등급 하향과 Delta 우회 거부: 허용은 검수 등급과 PR 등급이 모두 gate 일 때만이다
check("PR 은 gate 인데 검수 등급을 낮춰 기록하면(delta low) 일반 경계 허용을 받지 못한다", () => {
  assert.equal(gateGeneralBoundaryApplies(bp, REPO, "dev", "low", "gate"), false);
  assert.notEqual(cover({ grade: "low", prGrade: "gate", changedPaths: ["skills/senior/SKILL.md"] }), null);
});
// 7. 이전 정상 정책 호환성: owner_confirm_paths 키가 없는 구버전 정책은 경계 전체 거부 계약을 그대로 쓴다
check("owner_confirm_paths 가 없는 구버전 정책은 GATE 에서도 경계 파일을 허용하지 않는다", () => {
  const legacyDelta = { ...policy.delta };
  delete legacyDelta.owner_confirm_paths;
  const legacyPolicy = { ...policy, delta: legacyDelta };
  const legacyBp = { ...bp, externalReview: { ...bp.externalReview, gateGeneralBoundary: undefined } };
  assert.notEqual(externalCoverProblem({ repo: REPO, base: "dev", policy: legacyPolicy, branchPolicy: legacyBp, grade: "gate", prGrade: "gate", changedPaths: ["skills/senior/SKILL.md"] }), null);
});
check("구버전 정책에서 키가 없다는 이유만으로 문서 파일 경계 판정이 모든 파일을 막지 않는다", () => {
  const legacyDelta = { ...policy.delta };
  delete legacyDelta.owner_confirm_paths;
  assert.equal(isOwnerConfirmPath("docs/a.md", { delta: legacyDelta }), false);
});
// 8. 손상·미확인 정책 fail-closed
check("정책 구조가 깨지면 모든 파일을 Owner 확인 대상으로 본다", () => {
  assert.equal(isOwnerConfirmPath("docs/a.md", {}), true);
  assert.equal(isOwnerConfirmPath("docs/a.md", { delta: { boundary_path_keywords: [] } }), true);
});
check("허용 블록의 형식이 틀리면(base 가 dev 가 아님) 파서가 허용을 끄고 경고한다(fail-closed)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rpl526-gate-"));
  const tmp = join(dir, "review-policy.json");
  const raw = JSON.parse(readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  raw.external_review.gate_general_boundary = { repos: [REPO], base: "main" };
  writeFileSync(tmp, JSON.stringify(raw));
  const broken = loadBranchPolicy(tmp, { trust: "file" });
  assert.equal(broken.externalReview.gateGeneralBoundary, undefined);
  assert.ok(broken.warnings.some((w) => /gate_general_boundary/.test(w)), "경고가 있어야 한다");
  assert.equal(gateGeneralBoundaryApplies(broken, REPO, "dev", "gate", "gate"), false);
  rmSync(dir, { recursive: true, force: true });
});
// 9. #480 실제 변경 파일 전체 목록(gh api repos/ranikun-labs/oh-my-ai/pulls/480/files 로 확인한 14개)
const PR480 = [
  "Makefile",
  "contracts/harness-procedures.v1.json",
  "scripts/lib/routing-clauses.mjs",
  "scripts/lib/routing-status.mjs",
  "scripts/prompt-routing-hook.mjs",
  "scripts/test-agent-return-routing.mjs",
  "scripts/test-natural-routing-regression.mjs",
  "server/src/tools/harness-route.mjs",
  "server/test/harness-tools.test.mjs",
  "skills/research/SKILL.md",
  "skills/research/evals/cases.json",
  "skills/research/evals/check-routing.mjs",
  "skills/skill-index.json",
  "skills/tech-hive/evals/cases.json",
];
check("#480 실제 변경 파일 전체는 Owner 보호 경로에 걸리지 않는다(prompt-routing advisory 훅 포함)", () => {
  for (const f of PR480) assert.equal(isOwnerConfirmPath(f, policy), false, f);
});
check("#480 실제 변경 파일 전체는 GATE 외부 검수 적격성을 통과한다(oh-my-ai dev)", () => {
  assert.equal(cover({ grade: "gate", prGrade: "gate", changedPaths: PR480 }), null);
});
check("#480 실제 변경 파일도 LOW 로는 기존 경계 거부를 유지한다", () => {
  assert.notEqual(cover({ grade: "low", prGrade: "low", changedPaths: PR480 }), null);
});
check("advisory 라우팅 훅은 강제 훅 목록에 없고, 실제 병합 가드 파일은 Owner 경로다", () => {
  assert.equal(isOwnerConfirmPath("scripts/prompt-routing-hook.mjs", policy), false);
  assert.equal(isOwnerConfirmPath("scripts/lib/review-receipt-merge-guard.mjs", policy), true);
  assert.equal(isOwnerConfirmPath("scripts/push-guard-hook.mjs", policy), true);
});

if (failures.length > 0) {
  throw new Error(`RPL-526 gate boundary contract 실패 ${failures.length}건: ${failures.join(" | ")}`);
}
console.log("test-gate-boundary-contract: ok");
