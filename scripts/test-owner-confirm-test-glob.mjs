#!/usr/bin/env node
// RPL-540 D1: 일반 가드 테스트(scripts/test-*.mjs)만 Owner 확인 판정에서 뺀다. 회귀 기준 1~7(설계: proposal-dev-merge-protection.md).
// 보호 규칙 파일·신뢰 루트·검수 기록 테스트·가드 본체는 계속 Owner 확인이어야 한다. 이 파일은 파일 시스템·GitHub 에 접근하지 않는다(정책 파일만 읽는다).
import assert from "node:assert/strict";
import * as RR from "./lib/review-receipt.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const bp = RR.loadBranchPolicy(RR.DEFAULT_POLICY_PATH, { trust: "file" });
const policy = { ...RR.loadReviewPolicyTrusted(RR.DEFAULT_POLICY_PATH, { trust: "file" }), fresh: true };
const failures = [];
const check = (name, fn) => {
  try { fn(); console.log(`ok - ${name}`); } catch (e) { failures.push(name); console.log(`FAIL - ${name}: ${e.message}`); }
};
const clone = (o) => JSON.parse(JSON.stringify(o));
const withDelta = (patch) => {
  const p = clone(policy);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete p.delta[k];
    else p.delta[k] = v;
  }
  return p;
};

// 기준 1: 보호 규칙 파일 4개와 신뢰 루트 글롭은 계속 Owner 확인이다.
check("기준1: 보호 규칙 파일 4개는 계속 Owner 확인이다", () => {
  for (const f of [
    "scripts/fixtures/git-rules-section.snapshot.md",
    "scripts/ci/check-rules-snapshot-approval.mjs",
    ".github/workflows/rules-snapshot-owner-approval.yml",
    "scripts/test-git-rules-contract.mjs",
  ]) assert.equal(RR.isOwnerConfirmPath(f, policy), true, f);
});
check("기준1: 신뢰 루트 글롭(검수 기록 모듈·정책·ci·workflows·hooks)은 계속 Owner 확인이다", () => {
  for (const f of [
    "scripts/review-receipt.mjs",
    "scripts/lib/review-receipt.mjs",
    "scripts/lib/review-receipt-merge-guard.mjs",
    "config/review-policy.json",
    "scripts/ci/run-all-tests.mjs",
    ".github/workflows/baseline-all-tests.yml",
    "hooks/some-hook.mjs",
  ]) assert.equal(RR.isOwnerConfirmPath(f, policy), true, f);
});

// 기준 2: 검수 기록 테스트와 보호 규칙 계약 테스트는 계속 Owner 확인이다.
check("기준2: test-git-rules-contract.mjs 와 test-review-receipt*.mjs 는 계속 Owner 확인이다", () => {
  for (const f of ["scripts/test-git-rules-contract.mjs", "scripts/test-review-receipt.mjs", "scripts/test-review-receipt-external.mjs", "scripts/test-review-receipt-agent-binding.mjs"]) {
    assert.equal(RR.isOwnerConfirmPath(f, policy), true, f);
    assert.equal(RR.ownerTestGlobExcluded(f, policy.delta), false, f);
  }
});

// 기준 3: 일반 가드 테스트는 Owner 확인이 아니고, gate 검수 경계(boundary)로 남는다.
check("기준3: test-jira-ticket-duplicate-guard.mjs 는 Owner 확인이 아니고 boundary 다(FAIL→PASS)", () => {
  const f = "scripts/test-jira-ticket-duplicate-guard.mjs";
  assert.equal(RR.isOwnerConfirmPath(f, policy), false);
  assert.equal(RR.isBoundaryPath(f, policy.delta), true);
});

// 기준 4: 가드 본체·훅·push 가드는 계속 Owner 확인이다.
check("기준4: scripts/lib/*guard*.mjs 와 push-guard-hook.mjs 는 계속 Owner 확인이다", () => {
  for (const f of ["scripts/lib/jira-tracking-guard.mjs", "scripts/lib/review-receipt-merge-guard.mjs", "scripts/lib/approval-level-guard.mjs", "scripts/push-guard-hook.mjs", "scripts/lib/push-guard.mjs"]) {
    assert.equal(RR.isOwnerConfirmPath(f, policy), true, f);
  }
});

// 기준 5: '..' 이나 절대 경로는 테스트 글롭과 일치하지 않는다.
check("기준5: '..' 또는 절대 경로는 테스트 글롭 제외에 일치하지 않는다(FAIL→PASS)", () => {
  for (const f of ["../scripts/test-jira-ticket-duplicate-guard.mjs", "scripts/../scripts/test-jira-ticket-duplicate-guard.mjs", "/abs/scripts/test-jira-ticket-duplicate-guard.mjs", "/scripts/test-x.mjs"]) {
    assert.equal(RR.ownerTestGlobExcluded(f, policy.delta), false, f);
  }
});

// 기준 6: 새 키가 없거나 형식이 틀리면 제외를 적용하지 않는다 = 현재 dev 의 판정과 완전히 같다.
// 제외 대상이던 테스트 파일은 기존 판정(Owner 확인)을 유지하고, 그 밖의 파일(docs 등) 판정은 바뀌지 않는다.
const devLike = (f, p) => RR.isOwnerConfirmPath(f, p);
const noKey = withDelta({ owner_confirm_test_globs: undefined });
check("기준6: owner_confirm_test_globs 키가 없으면 가드 테스트는 기존대로 Owner 확인, docs 는 false 유지", () => {
  assert.equal(devLike("scripts/test-jira-ticket-duplicate-guard.mjs", noKey), true);
  assert.equal(devLike("docs/context/x.md", noKey), false);
  assert.equal(devLike("docs/context/x.md", noKey), devLike("docs/context/x.md", withDelta({ owner_confirm_test_globs: undefined, owner_confirm_paths: policy.delta.owner_confirm_paths })));
});
check("기준6: owner_confirm_test_globs 형식이 틀리면 제외가 없어 기존 판정과 같다(가드 테스트 true, docs false 유지)", () => {
  for (const bad of ["scripts/test-*.mjs", ["scripts/test-*.mjs", 3], ["scripts/test-*.mjs", ""]]) {
    const p = withDelta({ owner_confirm_test_globs: bad });
    assert.equal(devLike("scripts/test-jira-ticket-duplicate-guard.mjs", p), true, JSON.stringify(bad));
    assert.equal(devLike("docs/context/x.md", p), false, JSON.stringify(bad));
  }
});
check("기준6: 키가 빈 배열이면 제외가 없어 가드 테스트도 기존 글롭대로 Owner 확인이다", () => {
  assert.equal(RR.isOwnerConfirmPath("scripts/test-jira-ticket-duplicate-guard.mjs", withDelta({ owner_confirm_test_globs: [] })), true);
});

// 기준 7: 외부 gate 검수의 보호 경로 거부 결과는 그대로다.
const cover = (paths, grade = "gate") => RR.externalCoverProblem({ repo: REPO, base: "dev", policy, branchPolicy: bp, grade, prGrade: grade, changedPaths: paths });
check("기준7: 보호 규칙 테스트·신뢰 루트·가드 본체가 섞이면 외부 gate 검수는 Owner 보호 경로로 거부한다", () => {
  for (const paths of [["scripts/test-git-rules-contract.mjs"], ["config/review-policy.json"], ["scripts/lib/review-receipt-merge-guard.mjs"], ["scripts/push-guard-hook.mjs"], ["scripts/test-review-receipt.mjs"]]) {
    const r = cover(paths);
    assert.notEqual(r, null, paths.join(","));
    assert.match(r, /Owner 확인 경로/, paths.join(","));
  }
});
check("기준7: 일반 가드 테스트만 바뀐 gate 외부 검수는 Owner 보호 거부가 아니다", () => {
  const r = cover(["scripts/test-jira-ticket-duplicate-guard.mjs"]);
  assert.doesNotMatch(String(r), /Owner 확인 경로/);
});

// MAJOR-1: 테스트 파일이라도 보안 키워드(auth·permission·migration·secret)가 들어가면 제외되지 않고 Owner 확인이다.
check("MAJOR-1: 보안 키워드가 든 테스트 파일은 제외되지 않고 Owner 확인이다(FAIL→PASS)", () => {
  for (const f of ["scripts/test-oauth-lambda-deploy.mjs", "scripts/test-lambda-pilot-oauth.mjs", "scripts/test-pending-handoff-secret-provider-fixtures.mjs"]) {
    assert.equal(RR.isOwnerConfirmPath(f, policy), true, f);
  }
});
// MAJOR-2: 제외되는 모든 테스트 파일은 경계(boundary)에도 들어가 gate 독립 검수 대상으로 남는다.
check("MAJOR-2: 제외되는 -check·pre-push 테스트도 boundary 다(FAIL→PASS)", () => {
  for (const f of ["scripts/test-jira-tracking-pre-push.mjs", "scripts/test-pr-body-key-check.mjs", "scripts/test-rpl534-test-contract-check.mjs", "scripts/test-tech-hive-publish-check.mjs"]) {
    assert.equal(RR.isBoundaryPath(f, policy.delta), true, f);
  }
});
check("MAJOR-2: 제외된 테스트만 바뀐 standard 외부 검수는 경계 거부된다(FAIL→PASS)", () => {
  const r = RR.externalCoverProblem({ repo: REPO, base: "dev", policy, branchPolicy: bp, grade: "standard", prGrade: "standard", changedPaths: ["scripts/test-jira-tracking-pre-push.mjs"] });
  assert.notEqual(r, null);
  assert.match(r, /안전 경계/);
});

// 설계 기준 확인: 이 PR 의 변경 파일은 새 정책으로도 Owner 확인이다(자기 예외 금지).
check("자기 PR: review-receipt.mjs 와 review-policy.json 은 새 정책으로도 Owner 확인이다", () => {
  assert.equal(RR.isOwnerConfirmPath("scripts/lib/review-receipt.mjs", policy), true);
  assert.equal(RR.isOwnerConfirmPath("config/review-policy.json", policy), true);
});

// 정책 파일 자체 검사: 실제 정책 파일의 새 키 형식이 맞는지.
check("정책 파일에 owner_confirm_test_globs 가 scripts/test-*.mjs 를 담고 있다", () => {
  assert.deepEqual(policy.delta.owner_confirm_test_globs, ["scripts/test-*.mjs"]);
});

if (failures.length > 0) {
  throw new Error(`RPL-540 D1 test glob exclusion 실패 ${failures.length}건: ${failures.join(" | ")}`);
}
console.log("test-owner-confirm-test-glob: ok");
