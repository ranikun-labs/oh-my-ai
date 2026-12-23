#!/usr/bin/env node
// RPL-526 / RPL-401: 병합 경계의 판정 계약 테스트.
// 범위: Owner 확인 경로 분류(isOwnerConfirmPath), Owner 승인 판정(같은 HEAD의 신뢰 Owner APPROVED), PR 사실 대조(HEAD·Base 이름·Base SHA),
// 경로 허용 목록. 검수 영수증·외부 검수·gate 일반 경계 허용은 RPL-401 에서 제거됐다.
// 이 파일은 파일 시스템·GitHub 에 접근하지 않는다(정책 파일과 주입된 사실만 쓴다).
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_POLICY_PATH, isOwnerConfirmPath, loadBranchPolicy, loadDeltaPolicy, verifyMergeBoundary } from "./lib/merge-boundary.mjs";

const here = dirname(fileURLToPath(import.meta.url));
void here;
const REPO = "ranikun-labs/oh-my-ai";
const bp = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const policy = loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const failures = [];
const check = (name, fn) => {
  try { fn(); console.log(`ok - ${name}`); } catch (e) { failures.push(name); console.log(`FAIL - ${name}: ${e.message}`); }
};

// 1. Owner 확인 경로 분류(정책 키로 풀 수 없는 보호와 advisory 예외)
check("보호 규칙 파일·신뢰 루트(merge-boundary)는 Owner 확인 경로다", () => {
  assert.equal(isOwnerConfirmPath("scripts/lib/merge-boundary.mjs", policy), true);
  assert.equal(isOwnerConfirmPath("scripts/lib/merge-boundary-guard.mjs", policy), true);
  assert.equal(isOwnerConfirmPath("config/review-policy.json", policy), true);
  assert.equal(isOwnerConfirmPath("scripts/test-git-rules-contract.mjs", policy), true);
});
check("advisory 라우팅 훅은 Owner 확인 경로가 아니고, 실제 병합 가드 파일은 Owner 경로다", () => {
  assert.equal(isOwnerConfirmPath("scripts/prompt-routing-hook.mjs", policy), false);
  assert.equal(isOwnerConfirmPath("scripts/push-guard-hook.mjs", policy), true);
});
check("실제 강제 장치 5개는 Owner 보호 대상이다", () => {
  for (const f of ["scripts/lib/jira-tracking-guard.mjs", "scripts/lib/jira-create-field-guard.mjs", "scripts/jira-tracking-pre-push.mjs", "scripts/tech-hive-publish-check.mjs", ".claude/settings.local.json"]) {
    assert.equal(isOwnerConfirmPath(f, policy), true, f);
  }
});
check("F4 실행 엔진·승인 판단·Codex 실행기는 Owner 보호 대상이다(RPL-229)", () => {
  for (const f of ["scripts/lib/f4-auto-continue.mjs", "scripts/lib/f4-goal-approval.mjs", "scripts/lib/f4-execute-wiring.mjs", "scripts/lib/f4-source-observer.mjs", "scripts/lib/cross-runtime-codex-exec.mjs", "scripts/lib/cross-runtime-codex-runner.mjs", "scripts/f4-e2e-driver.mjs"]) {
    assert.equal(isOwnerConfirmPath(f, policy), true, f);
  }
});
check("분류되지 않은 새 강제 장치는 기본 보호된다(fail-closed)", () => {
  assert.equal(isOwnerConfirmPath("scripts/new-enforce-hook.mjs", policy), true);
  assert.equal(isOwnerConfirmPath("scripts/lib/new-deny-guard.mjs", policy), true);
});
check("검증된 advisory 예외 3개만 Owner 보호에서 빠진다", () => {
  for (const f of ["scripts/prompt-routing-hook.mjs", "scripts/prompt-preflight-hook.mjs", "scripts/lib/korean-report-guard.mjs"]) {
    assert.equal(isOwnerConfirmPath(f, policy), false, f);
  }
});
check("예외 항목 형식이 깨지면 예외를 무시해 보호가 유지된다", () => {
  const broken = { ...policy, delta: { ...policy.delta, owner_confirm_exceptions: [{ path: "scripts/prompt-routing-hook.mjs", class: "", basis: "x" }] } };
  assert.equal(isOwnerConfirmPath("scripts/prompt-routing-hook.mjs", broken), true);
});
check("owner_confirm_paths 에 빈 항목이 있으면 모든 파일을 Owner 확인 대상으로 본다", () => {
  const broken = { ...policy, delta: { ...policy.delta, owner_confirm_paths: ["docs/**", ""] } };
  assert.equal(isOwnerConfirmPath("docs/context/a.md", broken), true);
});
check("정책 구조가 깨지면 모든 파일을 Owner 확인 대상으로 본다", () => {
  assert.equal(isOwnerConfirmPath("docs/context/a.md", { delta: null }), true);
});

// 2. 병합 경계 판정(verifyMergeBoundary). 검수 모드는 advisory 기본이고, Owner 확인과 PR 사실 대조만 본다.
const SHA_H = "a".repeat(40);
const SHA_B = "b".repeat(40);
const PROTECTED_FILE = "scripts/lib/jira-tracking-guard.mjs";
const factsOf = (files, prAuthor = "ai-writer") => ({ headSha: SHA_H, baseRef: "dev", baseSha: SHA_B, files, prAuthor });
const bpWith = (logins) => ({ ...bp, ownerApproval: { repos: { [REPO]: { logins } } } });
// RPL-629: 가드가 통합 브랜치 대상에서도 체크를 읽으므로 체크 사실을 주입한다(기대값은 그대로).
const GREEN = { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] };
const verify = (o) => verifyMergeBoundary({
  repo: REPO, pr: 1, sha: SHA_H, cwd: tmpdir(), base: "dev", baseSha: SHA_B, policy, branchPolicy: bp, listChecks: () => GREEN, ...o,
});
const approved = [{ user: { login: "owner1" }, state: "APPROVED", commit_id: SHA_H }];

check("Owner 기능 꺼짐(logins 빈 목록) + 보호 파일 → 거부", () => {
  const r = verify({ branchPolicy: bpWith([]), facts: factsOf([PROTECTED_FILE]), listReviews: () => approved });
  assert.equal(r.ok, false);
  assert.match(r.message, /Owner 승인 병합이 꺼져/);
});
check("정책 owner_approval 형식이 빠져도 보호 파일은 거부된다", () => {
  const r = verify({ branchPolicy: { ...bp, ownerApproval: { repos: {} } }, facts: factsOf([PROTECTED_FILE]), listReviews: () => approved });
  assert.equal(r.ok, false);
  assert.match(r.message, /꺼져/);
});
check("보호 대상이 아닌 PR 은 기능이 꺼져 있어도 Owner 사유로 거부하지 않는다", () => {
  const r = verify({ branchPolicy: bpWith([]), facts: factsOf(["docs/context/x.md"]), listReviews: () => [] });
  assert.equal(r.ok, true, r.message);
});
check("PR 작성자가 null 이면 Owner 승인이 있어도 보호 파일을 거부한다", () => {
  const r = verify({ branchPolicy: bpWith(["owner1"]), facts: factsOf([PROTECTED_FILE], null), listReviews: () => approved });
  assert.equal(r.ok, false);
  assert.match(r.message, /PR 작성자/);
});
check("리뷰를 읽지 못하면(조회 실패) 보호 파일을 거부한다", () => {
  const r = verify({ branchPolicy: bpWith(["owner1"]), facts: factsOf([PROTECTED_FILE]), listReviews: () => { throw new Error("network"); } });
  assert.equal(r.ok, false);
  assert.match(r.message, /Owner APPROVED|읽지 못해/);
});
check("같은 HEAD 의 신뢰 Owner APPROVED 가 있으면 보호 파일도 통과한다", () => {
  const r = verify({ branchPolicy: bpWith(["owner1"]), facts: factsOf([PROTECTED_FILE]), listReviews: () => approved });
  assert.equal(r.ok, true, r.message);
});
check("Owner OFF 병합 경로도 HEAD 불일치를 거부한다", () => {
  const r = verify({ branchPolicy: bpWith([]), facts: { ...factsOf(["docs/context/x.md"]), headSha: "e".repeat(40) } });
  assert.equal(r.ok, false);
  assert.match(r.message, /PR HEAD 가 검사 대상/);
});
check("Owner OFF 병합 경로도 Base 이름 불일치를 거부한다", () => {
  const r = verify({ branchPolicy: bpWith([]), facts: { ...factsOf(["docs/context/x.md"]), baseRef: "master" } });
  assert.equal(r.ok, false);
  assert.match(r.message, /PR base 이름/);
});
check("Owner OFF 병합 경로도 Base SHA 불일치를 거부한다", () => {
  const r = verify({ branchPolicy: bpWith([]), facts: { ...factsOf(["docs/context/x.md"]), baseSha: "9".repeat(40) } });
  assert.equal(r.ok, false);
  assert.match(r.message, /PR Base SHA/);
});
check("병합 경로에서 base 가 없으면 거부한다", () => {
  const r = verify({ base: undefined, baseSha: undefined, branchPolicy: bpWith([]), facts: factsOf(["docs/context/x.md"]) });
  assert.equal(r.ok, false);
});
check("경로 허용 목록(integration_path_guard) 밖 파일이 있으면 거부한다", () => {
  const pathBp = { ...bp, pathGuard: { repos: { [REPO]: { allowGlobs: ["docs/**"] } } } };
  const r = verify({ branchPolicy: pathBp, facts: factsOf(["scripts/x.mjs"]) });
  assert.equal(r.ok, false);
  assert.match(r.message, /허용 경로 밖/);
});

if (failures.length > 0) {
  throw new Error(`병합 경계 계약 실패 ${failures.length}건: ${failures.join(" | ")}`);
}
console.log("test-gate-boundary-contract: ok");
