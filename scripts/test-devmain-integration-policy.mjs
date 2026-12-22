#!/usr/bin/env node
// RPL-264 (#428 이어서): dev 통합 브랜치 판정을 한 정책 소스로 맞추는 테스트.
// - 통합 브랜치 목록: 신뢰 기준(origin/dev) 정책의 integration_branches. 정책을 못 읽거나 깨졌으면 비상 기준 dev 만(fail-closed, RPL-612).
// - main(승격)은 어떤 설정으로도 통합 브랜치가 아니다.
// RPL-401: 검수 영수증 판정은 제거됐다. 병합 경계(verifyMergeBoundary)만 본다.
// 네트워크·실제 원격에 닿지 않는다. 정책은 작업 트리 파일(trust=file) 또는 신뢰 기준 읽기 실패 경로만 쓴다.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_POLICY_PATH,
  FAILSAFE_INTEGRATION_BASES,
  FALLBACK_INTEGRATION_BASES,
  OWNER_CONFIRM_BASE_MESSAGE,
  REVIEW_REQUIRED_MESSAGE,
  loadBranchPolicy,
  loadDeltaPolicy,
  verifyMergeBoundary,
} from "./lib/merge-boundary.mjs";
import { PROTECTED_BRANCHES } from "./lib/push-guard.mjs";
import { rebaseAutoBases } from "./lib/gh-merge-allow.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 428;
const SHA = "e".repeat(40);
const stateHome = mkdtempSync(join(tmpdir(), "rpl264-policy-"));

// 통합 브랜치 판정: 검수 모드 advisory(기본)에서 병합 경계만 본다. 일반 경로 파일이라 Owner 확인 경로는 없다.
// listComments 는 주입한다(기본값은 GitHub 호출). 기본 빈 목록이면 검수 기록이 없다.
const verifyAt = (base, branchPolicy, listComments = () => []) => {
  const baseSha = "4".repeat(40);
  const facts = { headSha: SHA, baseRef: base, baseSha, files: ["docs/context/x.md"], prAuthor: "ai-writer" };
  return verifyMergeBoundary({
    repo: REPO, pr: PR, sha: SHA, base, baseSha, branchPolicy, facts, listComments,
    listChecks: () => ({ total_count: 0, check_runs: [] }), // RPL-629: 체크 사실도 주입한다(기본값은 GitHub 호출)
    policy: loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" }),
  });
};

// 통합 브랜치 목록 때문에 막힌 것인지(Owner 확인 대상 base 메시지). 검수 기록 등 다른 게이트 거부와 구분한다.
const baseRefused = (r) => !r.ok && typeof r.message === "string" && r.message.includes(OWNER_CONFIRM_BASE_MESSAGE);

// 작업 트리 정책(trust=file): 이 브랜치가 바꾼 정책 파일을 그대로 읽는다.
const workTreePolicy = () => loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
// 신뢰 기준 읽기가 실패하는 경우: 존재하지 않는 경로를 base-ref 로 읽으면 git 이 실패하고 fail-closed 기준이 된다.
const brokenTrustPolicy = () => loadBranchPolicy(join(stateHome, "no-such-dir", "config", "review-policy.json"), { trust: "base-ref" });

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("병합 경계: oh-my-ai 의 dev 대상은 통합 브랜치라 허용한다(RPL-264 FAIL→PASS: 이전에는 master 만 허용)", () => {
  const r = verifyAt("dev", workTreePolicy());
  assert.equal(r.ok, true, r.message);
});

t("병합 경계: main 대상은 정책이 무엇이든 거부한다(Owner 확인 대상)", () => {
  const r = verifyAt("main", workTreePolicy());
  assert.equal(r.ok, false);
  assert.match(r.message, new RegExp(OWNER_CONFIRM_BASE_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

t("병합 경계: master 대상은 기존대로 허용한다(회귀 가드)", () => {
  const r = verifyAt("master", workTreePolicy());
  assert.equal(r.ok, true, r.message);
});

// RPL-612: 비상 기준의 통합 브랜치는 master 하나에서 dev 하나로 바뀌었다(여는 개수는 그대로 1개).
t("RPL-612 정책 로드 실패(신뢰 기준 읽기 실패): dev 대상은 허용, master·main 대상은 거부한다", () => {
  const bp = brokenTrustPolicy();
  assert.ok(bp.warnings.length > 0, "읽기 실패는 경고로 남아야 한다");
  assert.deepEqual(bp.integration.repos[REPO], ["dev"]);
  assert.equal(bp.reviewMode.default, "required", "신뢰 기준을 못 읽으면 검수 모드도 required 로 올린다");
  // 판정 축은 "통합 브랜치 여부"다. required 검수 기록이 없어 막히는 것은 기준 통과 뒤의 다른 게이트이므로 구분한다.
  const dev = verifyAt("dev", bp);
  assert.equal(baseRefused(dev), false, "dev 는 비상 기준의 통합 브랜치로 통과해야 한다");
  const master = verifyAt("master", bp);
  assert.equal(baseRefused(master), true, "비상 기준은 master 를 더 이상 열지 않는다");
  const main = verifyAt("main", bp);
  assert.equal(baseRefused(main), true, "main 은 비상 기준에서도 통합 브랜치가 아니다");
});

t("RPL-612 비상 기준에서 dev 는 기준 통과 후 검수 기록 부재로 최종 거부된다(기준만 열었지 병합을 열지 않음)", () => {
  const bp = brokenTrustPolicy();
  const r = verifyAt("dev", bp, () => []);
  assert.equal(r.ok, false);
  assert.equal(baseRefused(r), false, "기준은 통과해야 한다");
  assert.ok(r.message.includes(REVIEW_REQUIRED_MESSAGE), `검수 기록 거부여야 한다: ${r.message}`);
  // 같은 HEAD 의 검수 기록이 있으면 dev 대상은 통과한다.
  const record = { body: `Review: MERGE_READY\nHEAD: ${SHA}\nWriter: ai-writer\nReviewer: ai-reviewer` };
  const ok = verifyAt("dev", bp, () => [{ ...record, author_association: "OWNER" }]);
  assert.equal(ok.ok, true, ok.message);
  // 내용이 같아도 신뢰 작성자가 아니면 검수 기록으로 세지 않는다(RPL-533).
  for (const untrusted of [record, { ...record, author_association: "NONE" }]) {
    const refused = verifyAt("dev", bp, () => [untrusted]);
    assert.equal(refused.ok, false, `author_association=${untrusted.author_association} 기록으로 병합이 열렸다`);
    assert.ok(refused.message.includes(REVIEW_REQUIRED_MESSAGE), `검수 기록 거부여야 한다: ${refused.message}`);
  }
});

t("RPL-612 실제로 깨진 정책을 신뢰 기준에서 읽으면 비상 표로 간다(읽기 실패 경로가 아니라 파싱 실패 경로)", () => {
  const repo = mkdtempSync(join(stateHome, "broken-"));
  const git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(repo, "config"), { recursive: true });
  writeFileSync(join(repo, "config", "review-policy.json"), "{ 깨진 JSON");
  git("add", "-A");
  git("commit", "-q", "-m", "broken policy");
  const sha = git("rev-parse", "HEAD");
  const bp = loadBranchPolicy(join(repo, "config", "review-policy.json"), {
    trust: "base-ref",
    snapshot: { top: repo, rel: "config/review-policy.json", sha },
  });
  assert.ok(bp.warnings.some((w) => w.includes("JSON")), `파싱 실패 경고가 있어야 한다: ${bp.warnings.join(" | ")}`);
  assert.equal(bp.sources.integration, "failsafe");
  assert.deepEqual(bp.integration.repos[REPO], ["dev"]);
  assert.equal(baseRefused(verifyAt("master", bp)), true);
  assert.equal(baseRefused(verifyAt("dev", bp)), false);
});

t("RPL-612 정책 경고가 있는 비상 기준: dev 만 열고 master·main 은 거부한다", () => {
  const warned = { ...workTreePolicy(), warnings: ["integration_branches: 값이 깨짐 → 기본값 사용"], integration: FAILSAFE_INTEGRATION_BASES };
  assert.equal(baseRefused(verifyAt("dev", warned)), false);
  assert.equal(baseRefused(verifyAt("master", warned)), true);
  assert.equal(baseRefused(verifyAt("main", warned)), true);
});

t("RPL-612 fail-closed 기준 표는 oh-my-ai 에 dev 만 두고, 정상 기본 표는 master·dev 를 유지한다", () => {
  assert.deepEqual([...FAILSAFE_INTEGRATION_BASES.repos[REPO]], ["dev"]);
  assert.deepEqual([...FALLBACK_INTEGRATION_BASES.repos[REPO]], ["master", "dev"]);
  // 다른 저장소(목록에 없음)는 비상 기준에서 default(dev) 그대로다. 이 변경으로 넓어지지 않는다.
  assert.deepEqual([...FAILSAFE_INTEGRATION_BASES.default], ["dev"]);
  assert.equal(Object.hasOwn(FAILSAFE_INTEGRATION_BASES.repos, "other/repo"), false);
  const other = brokenTrustPolicy();
  assert.deepEqual([...other.integration.default], ["dev"]);
  assert.equal(Object.hasOwn(other.integration.repos, "other/repo"), false);
});

t("gh 자동 병합 대상: 정책이 dev 를 주면 dev 가 rebase 자동 허용 목록에 들어가고 main 은 빠진다", () => {
  const loader = () => ({ warnings: [], integration: { default: ["dev"], repos: { [REPO]: ["master", "dev"] } } });
  assert.deepEqual(rebaseAutoBases({ loader }), ["master", "dev"]);
  const sneaky = () => ({ warnings: [], integration: { default: ["dev"], repos: { [REPO]: ["master", "dev", "main"] } } });
  assert.deepEqual(rebaseAutoBases({ loader: sneaky }), ["master", "dev"]);
});

t("RPL-612 gh 자동 병합 대상: 정책을 읽지 못하거나 경고가 있으면 dev 만 허용한다(master 는 열지 않는다)", () => {
  assert.deepEqual(rebaseAutoBases({ loader: () => { throw new Error("읽기 실패"); } }), ["dev"]);
  assert.deepEqual(rebaseAutoBases({ loader: () => ({ warnings: ["정책 파일 JSON 형식이 깨져 기본값을 씁니다"], integration: FALLBACK_INTEGRATION_BASES }) }), ["dev"]);
});

t("RPL-612 정상 정책(master·dev)에서는 자동 병합 대상이 바뀌지 않는다(회귀 가드)", () => {
  const ok = () => ({ warnings: [], integration: { default: ["dev"], repos: { [REPO]: ["master", "dev"] } } });
  assert.deepEqual(rebaseAutoBases({ loader: ok }), ["master", "dev"]);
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
