#!/usr/bin/env node
// RPL-264 (#428 이어서): dev 통합 브랜치 판정을 한 정책 소스로 맞추는 테스트.
// - 통합 브랜치 목록: 신뢰 기준(origin/dev) 정책의 integration_branches. 읽기 실패 시 master 만(fail-closed).
// - main(승격)은 어떤 설정으로도 통합 브랜치가 아니다.
// 네트워크·실제 원격·실제 git 원격에 닿지 않는다. 정책은 테스트용 임시 파일 또는 작업 트리 파일(trust=file)만 읽는다.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_POLICY_PATH,
  FAILSAFE_INTEGRATION_BASES,
  FALLBACK_INTEGRATION_BASES,
  OWNER_CONFIRM_BASE_MESSAGE,
  loadBranchPolicy,
  verifyReviewReceipt,
  writeReviewReceipt,
} from "./lib/review-receipt.mjs";
import { PROTECTED_BRANCHES } from "./lib/push-guard.mjs";
import { writeBoundReceipt, fixtureClaudeConfigDir } from "./lib/claude-binding-test-fixture.mjs";
import { rebaseAutoBases } from "./lib/gh-merge-allow.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 428;
const SHA = "e".repeat(40);
const stateHome = mkdtempSync(join(tmpdir(), "rpl264-policy-"));
const env = { ...process.env, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: join(stateHome, "cfg"), HOME: stateHome };
delete env.OH_MY_AI_STATE_ROOT;
delete env.OH_MY_AI_MODEL_POLICY;
const ROOT = join(stateHome, "receipts");
// RPL-401: Claude 영수증은 검수 실행 결합이 필요하다. 결합 fixture 는 임시 루트 아래에만 만든다(실제 ~/.claude 금지).
env.CLAUDE_CONFIG_DIR = fixtureClaudeConfigDir(ROOT);

// 통합 브랜치 판정 대상: UNKNOWN 강도 low 영수증(RPL-495 완화 경로). 통합 브랜치 판정만 바뀌면 허용 여부가 바뀐다.
const lowUnknown = () => ({
  repo: REPO,
  pr: PR,
  head_sha: SHA,
  verdict: "MERGE_READY",
  grade: "low",
  reviewer_provider: "claude",
  reviewer_model: "sonnet",
  reviewer_effort: "low",
  reviewer_effort_requested: "low",
  reviewer_effort_effective: "UNKNOWN",
  effort_evidence: "requested_only",
  round: 1,
  findings: { blocker: 0, major: 0, minor: 0 },
  reviewer_id: "fake-reviewer-a",
  writer_id: "fake-writer-b",
  recorded_at: "2026-12-10T00:00:00Z",
});
const verifyAt = (base, branchPolicy) => {
  // 영수증 파일은 테스트마다 새로 쓴다(이력 디렉터리 충돌 방지).
  rmSync(ROOT, { recursive: true, force: true });
  writeBoundReceipt(lowUnknown(), { root: ROOT });
  // RPL-526: 병합 판정은 PR 사실(HEAD·Base 이름·Base SHA)을 대조한다. 같은 base 의 고정 사실을 주입한다(기대값·단언은 그대로).
  const baseSha = "4".repeat(40);
  const prFacts = () => ({ headSha: SHA, baseRef: base, baseSha, files: ["docs/context/x.md"], prAuthor: "ai-writer" });
  return verifyReviewReceipt({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, policyPath: DEFAULT_POLICY_PATH, base, baseSha, prFacts, branchPolicy });
};

// 작업 트리 정책(trust=file): 이 브랜치가 바꾼 정책 파일을 그대로 읽는다.
const workTreePolicy = () => loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
// 신뢰 기준 읽기가 실패하는 경우: 존재하지 않는 경로를 base-ref 로 읽으면 git 이 실패하고 fail-closed 기준이 된다.
const brokenTrustPolicy = () => loadBranchPolicy(join(stateHome, "no-such-dir", "config", "review-policy.json"), { trust: "base-ref" });

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("영수증 verify: oh-my-ai 의 dev 대상 UNKNOWN 영수증은 허용한다(RPL-264 FAIL→PASS: 이전에는 master 만 허용)", () => {
  const r = verifyAt("dev", workTreePolicy());
  assert.equal(r.ok, true, r.message);
});

t("영수증 verify: main 대상은 정책이 무엇이든 거부한다(Owner 확인 대상)", () => {
  const r = verifyAt("main", workTreePolicy());
  assert.equal(r.ok, false);
  assert.match(r.message, new RegExp(OWNER_CONFIRM_BASE_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

t("영수증 verify: master 대상은 기존대로 허용한다(회귀 가드)", () => {
  const r = verifyAt("master", workTreePolicy());
  assert.equal(r.ok, true, r.message);
});

t("정책 로드 실패(신뢰 기준 읽기 실패): dev 대상 영수증을 거부한다(fail-closed)", () => {
  const bp = brokenTrustPolicy();
  assert.ok(bp.warnings.length > 0, "읽기 실패는 경고로 남아야 한다");
  assert.deepEqual(bp.integration.repos[REPO], ["master"]);
  const r = verifyAt("dev", bp);
  assert.equal(r.ok, false, "정책을 못 읽으면 dev 를 열지 않는다");
});

t("fail-closed 기준 표는 oh-my-ai 에 master 만 두고, 정상 기본 표는 dev 를 더한다", () => {
  assert.deepEqual([...FAILSAFE_INTEGRATION_BASES.repos[REPO]], ["master"]);
  assert.deepEqual([...FALLBACK_INTEGRATION_BASES.repos[REPO]], ["master", "dev"]);
});

t("gh 자동 병합 대상: 정책이 dev 를 주면 dev 가 rebase 자동 허용 목록에 들어가고 main 은 빠진다", () => {
  const loader = () => ({ warnings: [], integration: { default: ["dev"], repos: { [REPO]: ["master", "dev"] } } });
  assert.deepEqual(rebaseAutoBases({ loader }), ["master", "dev"]);
  // 정책 목록에 main 이 있어도(검증 전 입력을 가정) 자동 허용 목록에서 제외한다.
  const sneaky = () => ({ warnings: [], integration: { default: ["dev"], repos: { [REPO]: ["master", "dev", "main"] } } });
  assert.deepEqual(rebaseAutoBases({ loader: sneaky }), ["master", "dev"]);
});

t("gh 자동 병합 대상: 정책을 읽지 못하면 master 만 허용한다(fail-closed)", () => {
  assert.deepEqual(rebaseAutoBases({ loader: () => { throw new Error("읽기 실패"); } }), ["master"]);
  assert.deepEqual(rebaseAutoBases({ loader: () => ({ warnings: ["정책 파일 JSON 형식이 깨져 기본값을 씁니다"], integration: FALLBACK_INTEGRATION_BASES }) }), ["master"]);
});

t("push 보호: 정책의 통합 브랜치(master·dev)는 모두 직접 push 보호 대상이다(판정 소스 일치)", () => {
  for (const b of [...FALLBACK_INTEGRATION_BASES.repos[REPO], ...FALLBACK_INTEGRATION_BASES.default]) {
    assert.equal(PROTECTED_BRANCHES.has(b), true, `${b} 가 보호 대상이 아니다`);
  }
  assert.equal(PROTECTED_BRANCHES.has("main"), true);
});

t("워크플로: f4 native 테스트 워크플로 pull_request 트리거에 dev·main 이 있고 master 는 유지된다", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const text = readFileSync(path.join(here, "..", ".github/workflows/f4-native-runtime-node22.yml"), "utf8");
  const pr = text.slice(text.indexOf("  pull_request:"));
  assert.match(pr, /- master\n\s+- dev\n\s+- main/);
});

rmSync(stateHome, { recursive: true, force: true });
console.log(`devmain-integration-policy: ${n} checks passed`);
