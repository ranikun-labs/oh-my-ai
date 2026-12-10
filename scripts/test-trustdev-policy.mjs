#!/usr/bin/env node
// RPL-264 trustdev: 하네스 신뢰 정책은 정본 통합 브랜치 origin/dev 에서 먼저 읽는다.
// origin/dev 가 없거나 파일을 못 읽으면 origin/master, 둘 다 실패하면 fail-safe(master 만)다.
// integration_branches 키가 없으면(읽기는 성공) fail-safe 다(#430 검수 m1). 임시 git 저장소만 쓴다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY_PATH, OWNER_CONFIRM_BASE_MESSAGE, loadBranchPolicy, verifyReviewReceipt, writeReviewReceipt } from "./lib/review-receipt.mjs";
import { rebaseAutoBases } from "./lib/gh-merge-allow.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 430;
const SHA = "f".repeat(40);
const POLICY_REL = "config/review-policy.json";

const gitc = (cwd, args) => execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const policyJson = (repos) => JSON.stringify({ version: 2, integration_branches: { default: ["dev"], repos } });
const OH = { [REPO]: ["master", "dev"] };
const OH_MASTER_ONLY = { [REPO]: ["master"] };

// 임시 저장소를 만든다. spec: { "origin/dev": { file, body } | null, ... }. null 이면 그 ref 를 만들지 않는다.
function makeRepo(spec) {
  const tmp = mkdtempSync(join(tmpdir(), "rpl264-trustdev-"));
  gitc(tmp, ["init", "-q"]);
  gitc(tmp, ["commit", "-q", "--allow-empty", "-m", "root"]);
  const root = gitc(tmp, ["rev-parse", "HEAD"]).trim();

  for (const [ref, s] of Object.entries(spec)) {
    if (s === null) continue;
    gitc(tmp, ["checkout", "-q", "--detach", root]);
    gitc(tmp, ["clean", "-fdq"]);
    mkdirSync(join(tmp, s.file, ".."), { recursive: true });
    writeFileSync(join(tmp, s.file), s.body);
    gitc(tmp, ["add", "-A"]);
    gitc(tmp, ["commit", "-q", "-m", `ref ${ref}`]);
    gitc(tmp, ["update-ref", `refs/remotes/${ref}`, "HEAD"]);
  }
  gitc(tmp, ["checkout", "-q", "--detach", root]);
  gitc(tmp, ["clean", "-fdq"]);
  mkdirSync(join(tmp, "config"), { recursive: true });
  return { tmp, policyPath: join(tmp, POLICY_REL) };
}
const cfg = (repos) => ({ file: POLICY_REL, body: policyJson(repos) });
const noKey = { file: POLICY_REL, body: JSON.stringify({ version: 2 }) };
const otherFile = { file: "other.txt", body: "no policy here\n" };

// 영수증 verify 픽스처(low, UNKNOWN). 통합 브랜치 판정만 결과를 바꾼다.
const stateHome = mkdtempSync(join(tmpdir(), "rpl264-trustdev-state-"));
const env = { ...process.env, XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: join(stateHome, "cfg"), HOME: stateHome };
delete env.OH_MY_AI_STATE_ROOT;
delete env.OH_MY_AI_MODEL_POLICY;
const ROOT = join(stateHome, "receipts");
const lowUnknown = () => ({
  repo: REPO, pr: PR, head_sha: SHA, verdict: "MERGE_READY", grade: "low", reviewer_provider: "claude", reviewer_model: "sonnet",
  reviewer_effort: "low", reviewer_effort_requested: "low", reviewer_effort_effective: "UNKNOWN", effort_evidence: "requested_only",
  round: 1, findings: { blocker: 0, major: 0, minor: 0 }, reviewer_id: "fake-reviewer-a", writer_id: "fake-writer-b", recorded_at: "2026-12-10T00:00:00Z",
});
const verifyAt = (base, branchPolicy) => {
  rmSync(ROOT, { recursive: true, force: true });
  writeReviewReceipt(lowUnknown(), { root: ROOT });
  return verifyReviewReceipt({ repo: REPO, pr: PR, sha: SHA, env, root: ROOT, policyPath: DEFAULT_POLICY_PATH, base, branchPolicy });
};

const repos = (bp) => bp.integration.repos[REPO];
const cleanup = [];
const load = (spec) => {
  const r = makeRepo(spec);
  cleanup.push(r.tmp);
  return loadBranchPolicy(r.policyPath, { trust: "base-ref" });
};

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("origin/dev 와 origin/master 가 모두 있으면 dev 를 먼저 읽는다(FAIL→PASS: 이전에는 master 만 읽었다)", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": cfg(OH_MASTER_ONLY) });
  assert.equal(bp.trust, "origin/dev");
  assert.deepEqual(repos(bp), ["master", "dev"]);
  assert.deepEqual(bp.warnings, []);
});

t("origin/dev ref 가 없으면 origin/master 로 간다", () => {
  const bp = load({ "origin/dev": null, "origin/master": cfg(OH_MASTER_ONLY) });
  assert.equal(bp.trust, "origin/master");
  assert.deepEqual(repos(bp), ["master"]);
});

t("origin/dev 에 정책 파일이 없으면(읽기 실패) origin/master 로 간다", () => {
  const bp = load({ "origin/dev": otherFile, "origin/master": cfg(OH_MASTER_ONLY) });
  assert.equal(bp.trust, "origin/master");
  assert.deepEqual(repos(bp), ["master"]);
});

t("origin/dev 는 읽었는데 integration_branches 키가 없으면 master 로 넘기지 않고 fail-safe 와 경고를 쓴다(#430 m1)", () => {
  const bp = load({ "origin/dev": noKey, "origin/master": cfg(OH) });
  assert.equal(bp.trust, "origin/dev");
  assert.equal(bp.sources.integration, "failsafe");
  assert.deepEqual(repos(bp), ["master"], "master 의 dev 허용을 가져오면 안 된다");
  assert.ok(bp.warnings.some((w) => /integration_branches 키가 없어/.test(w)));
});

t("두 신뢰 ref 가 모두 없으면 fail-safe(master 만)와 경고를 쓴다", () => {
  const bp = load({ "origin/dev": null, "origin/master": null });
  assert.equal(bp.sources.integration, "failsafe");
  assert.deepEqual(repos(bp), ["master"]);
  assert.ok(bp.warnings.length > 0);
});

t("영수증 verify: origin/dev 정책을 따르면 dev 대상 UNKNOWN 영수증을 허용한다(FAIL→PASS)", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": cfg(OH_MASTER_ONLY) });
  const r = verifyAt("dev", bp);
  assert.equal(r.ok, true, r.message);
});

t("영수증 verify: 정책에 dev 가 없으면(master 만 읽힌 경우) dev 대상은 거부한다", () => {
  const bp = load({ "origin/dev": null, "origin/master": cfg(OH_MASTER_ONLY) });
  assert.equal(verifyAt("dev", bp).ok, false);
});

t("영수증 verify: integration 키 누락(fail-safe)이면 dev 대상은 거부한다(fail-closed)", () => {
  const bp = load({ "origin/dev": noKey, "origin/master": cfg(OH) });
  const r = verifyAt("dev", bp);
  assert.equal(r.ok, false);
});

t("영수증 verify: main 대상은 dev 정책이 있어도 거부한다(Owner 확인 대상)", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": cfg(OH_MASTER_ONLY) });
  const r = verifyAt("main", bp);
  assert.equal(r.ok, false);
  assert.ok(r.message.includes(OWNER_CONFIRM_BASE_MESSAGE));
});

t("gh 자동 병합 목록도 같은 신뢰 정책(dev 우선)에서 읽는다", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": cfg(OH_MASTER_ONLY) });
  assert.deepEqual(rebaseAutoBases({ loader: () => bp }), ["master", "dev"]);
  const failed = load({ "origin/dev": null, "origin/master": null });
  assert.deepEqual(rebaseAutoBases({ loader: () => failed }), ["master"]);
});

for (const d of cleanup) rmSync(d, { recursive: true, force: true });
rmSync(stateHome, { recursive: true, force: true });
console.log(`trustdev-policy: ${n} checks passed`);
