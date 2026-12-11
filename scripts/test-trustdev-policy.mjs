#!/usr/bin/env node
// RPL-264 trustdev (검수 M1·m1·m2): 신뢰 정책은 origin/master 를 기준으로 읽고, origin/dev 는 좁히기만 한다.
// - 통합 브랜치: 두 쪽의 교집합(dev 는 master 의 허용을 넓힐 수 없다).
// - 강도 모드(ADVISORY): 두 쪽 모두 ADVISORY 일 때만 ADVISORY(한쪽이라도 STRICT 면 STRICT).
// - origin/master 를 못 읽거나 형식이 깨지면 fail-safe(master 만), 신뢰 라벨은 failsafe 다.
// - origin/dev ref 나 파일이 없으면 master 값만 쓴다. dev 가 있는데 키가 없거나 읽기가 깨지면 fail-safe 다.
// 임시 git 저장소만 쓴다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY_PATH, OWNER_CONFIRM_BASE_MESSAGE, evidenceModeFor, isIntegrationBase, loadBranchPolicy, verifyReviewReceipt, writeReviewReceipt } from "./lib/review-receipt.mjs";
import { rebaseAutoBases } from "./lib/gh-merge-allow.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 430;
const SHA = "f".repeat(40);
const POLICY_REL = "config/review-policy.json";

const gitc = (cwd, args) => execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const policy = (integration, extra = {}) => JSON.stringify({ version: 2, integration_branches: integration, ...extra });
const OH = { [REPO]: ["master", "dev"] };
const cfg = (repos, extra) => ({ file: POLICY_REL, body: policy({ default: ["dev"], repos }, extra) });
const noKey = { file: POLICY_REL, body: JSON.stringify({ version: 2 }) };
const otherFile = { file: "other.txt", body: "no policy here\n" };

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

t("origin/dev 가 허용을 넓혀도 교집합은 master 의 허용이다(dev 는 넓히지 못한다)", () => {
  const bp = load({ "origin/dev": cfg({ [REPO]: ["master", "dev", "x"] }), "origin/master": cfg(OH) });
  assert.equal(bp.trust, "origin/master");
  assert.deepEqual(repos(bp), ["master", "dev"]);
  assert.equal(bp.sources.ref, "origin/master+origin/dev");
  assert.deepEqual(bp.warnings, []);
});

t("origin/dev 가 허용을 좁히면 교집합은 좁은 쪽이다", () => {
  const bp = load({ "origin/dev": cfg({ [REPO]: ["master"] }), "origin/master": cfg(OH) });
  assert.deepEqual(repos(bp), ["master"]);
});

t("FAIL→PASS: origin/dev 에만 있는 브랜치 x 와 standard ADVISORY 는 적용되지 않는다", () => {
  const devSpec = cfg({ [REPO]: ["master", "dev", "x"] }, { evidence_mode: { grades: { standard: "ADVISORY" } } });
  const bp = load({ "origin/dev": devSpec, "origin/master": cfg(OH) });
  assert.equal(isIntegrationBase(REPO, "x", bp), false, "dev 전용 브랜치 x 를 통합 브랜치로 넓히면 안 된다");
  assert.equal(isIntegrationBase(REPO, "dev", bp), true);
  assert.ok(!rebaseAutoBases({ loader: () => bp }).includes("x"), "자동 병합 목록에 x 가 있으면 안 된다");
  assert.equal(evidenceModeFor(bp, "standard"), "STRICT", "dev 의 ADVISORY 로 master 의 STRICT 를 낮추면 안 된다");
});

t("강도 모드: master 가 ADVISORY 여도 dev 가 STRICT 면 STRICT 다(엄격한 쪽)", () => {
  const bp = load({
    "origin/dev": cfg(OH, { evidence_mode: { grades: { low: "STRICT" } } }),
    "origin/master": cfg(OH, { evidence_mode: { grades: { standard: "ADVISORY" } } }),
  });
  assert.equal(evidenceModeFor(bp, "low"), "STRICT");
  assert.equal(evidenceModeFor(bp, "standard"), "STRICT", "master 만 ADVISORY 로 준 등급은 dev 가 빠져도 STRICT 여야 한다");
});

t("origin/dev ref 가 없으면 origin/master 값만 쓴다", () => {
  const bp = load({ "origin/dev": null, "origin/master": cfg(OH) });
  assert.equal(bp.trust, "origin/master");
  assert.deepEqual(repos(bp), ["master", "dev"]);
});

t("origin/dev 에 정책 파일이 없으면(ref 는 있음) origin/master 값만 쓴다", () => {
  const bp = load({ "origin/dev": otherFile, "origin/master": cfg(OH) });
  assert.equal(bp.trust, "origin/master");
  assert.deepEqual(repos(bp), ["master", "dev"]);
});

t("origin/dev 는 읽었는데 integration_branches 키가 없으면 master 로 넘기지 않고 fail-safe 와 경고를 쓴다(#430 m1)", () => {
  const bp = load({ "origin/dev": noKey, "origin/master": cfg(OH) });
  assert.equal(bp.sources.integration, "failsafe");
  assert.deepEqual(repos(bp), ["master"], "master 의 dev 허용을 가져오면 안 된다");
  assert.ok(bp.warnings.some((w) => /integration_branches 키가 없어/.test(w)));
});

t("origin/master 를 못 읽으면 fail-safe 이고 신뢰 라벨은 failsafe 다(검수 m2)", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": null });
  assert.equal(bp.sources.integration, "failsafe");
  assert.equal(bp.trust, "failsafe");
  assert.deepEqual(repos(bp), ["master"]);
  assert.ok(bp.warnings.length > 0);
});

t("두 신뢰 ref 가 모두 없으면 fail-safe(master 만)이고 라벨은 failsafe 다", () => {
  const bp = load({ "origin/dev": null, "origin/master": null });
  assert.equal(bp.sources.integration, "failsafe");
  assert.equal(bp.trust, "failsafe");
  assert.deepEqual(repos(bp), ["master"]);
});

t("교집합이 비면 통합 브랜치를 열지 않는다(빈 목록, fail-safe 라벨)", () => {
  const bp = load({ "origin/dev": cfg({ [REPO]: ["x"] }), "origin/master": cfg(OH) });
  assert.equal(bp.sources.integration, "failsafe");
  assert.equal(bp.trust, "failsafe");
  assert.deepEqual(repos(bp), []);
});

// m3: 결과(FAILSAFE·빈 교집합 포함)는 항상 신뢰 기준(origin/master) 정책의 부분집합이어야 한다.
// 부분집합 검사: 결과의 각 목록이 master 정책의 같은 목록(저장소 항목이 없으면 default)에 들어 있어야 한다.
const CUSTOM = (def, repoMap) => ({ file: POLICY_REL, body: policy({ default: def, repos: repoMap }) });
const subsetOfMaster = (bp, masterDef, masterRepos) => {
  const inside = (list, allowed) => list.every((b) => allowed.includes(b));
  if (!inside(bp.integration.default, masterDef)) return false;
  for (const [repo, list] of Object.entries(bp.integration.repos)) {
    if (!inside(list, masterRepos[repo] ?? masterDef)) return false;
  }
  return true;
};

t("m3 FAIL→PASS: 빈 교집합 결과가 master 정책보다 넓지 않다(예전 FAILSAFE 는 master 에 없는 master 를 열었다)", () => {
  const master = { default: ["stage"], repos: { [REPO]: ["stage"] } };
  const bp = load({ "origin/dev": CUSTOM(["dev"], { [REPO]: ["x"] }), "origin/master": CUSTOM(master.default, master.repos) });
  assert.ok(subsetOfMaster(bp, master.default, master.repos), `master 정책보다 넓다: ${JSON.stringify(bp.integration)}`);
});

t("m3 FAIL→PASS: dev 키 누락 fail-safe 도 master 정책보다 넓지 않다", () => {
  const master = { default: ["stage"], repos: { [REPO]: ["stage"] } };
  const bp = load({ "origin/dev": noKey, "origin/master": CUSTOM(master.default, master.repos) });
  assert.ok(subsetOfMaster(bp, master.default, master.repos), `master 정책보다 넓다: ${JSON.stringify(bp.integration)}`);
});

t("m3 FAIL→PASS: master 가 있는데 목록이 깨졌으면 아무 통합 브랜치도 열지 않는다", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": noKey });
  assert.equal(bp.sources.integration, "failsafe");
  assert.deepEqual(bp.integration.default, []);
  assert.equal(Object.keys(bp.integration.repos).length, 0, "목록 없음: 저장소 항목도 열리지 않는다");
});

t("m3 FAIL→PASS: 기본 목록이 빈 교집합이면 목록 밖 저장소도 열리지 않는다", () => {
  const master = { default: ["stage"], repos: {} };
  const bp = load({ "origin/dev": CUSTOM(["dev"], {}), "origin/master": CUSTOM(master.default, master.repos) });
  assert.ok(subsetOfMaster(bp, master.default, master.repos), `master 정책보다 넓다: ${JSON.stringify(bp.integration)}`);
  assert.equal(isIntegrationBase("ranikun-labs/other", "dev", bp), false);
});

t("영수증 verify: 교집합에 dev 가 남으면 dev 대상 UNKNOWN 영수증을 허용한다", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": cfg(OH) });
  const r = verifyAt("dev", bp);
  assert.equal(r.ok, true, r.message);
});

t("영수증 verify: master 가 dev 를 주지 않으면(교집합에 dev 없음) dev 대상은 거부한다", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": cfg({ [REPO]: ["master"] }) });
  assert.equal(verifyAt("dev", bp).ok, false);
});

t("영수증 verify: integration 키 누락(fail-safe)이면 dev 대상은 거부한다(fail-closed)", () => {
  const bp = load({ "origin/dev": noKey, "origin/master": cfg(OH) });
  assert.equal(verifyAt("dev", bp).ok, false);
});

t("영수증 verify: main 대상은 정책이 있어도 거부한다(Owner 확인 대상)", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": cfg(OH) });
  const r = verifyAt("main", bp);
  assert.equal(r.ok, false);
  assert.ok(r.message.includes(OWNER_CONFIRM_BASE_MESSAGE));
});

t("gh 자동 병합 목록은 교집합에서 읽고, 신뢰 실패면 master 만 남는다", () => {
  const bp = load({ "origin/dev": cfg(OH), "origin/master": cfg(OH) });
  assert.deepEqual(rebaseAutoBases({ loader: () => bp }), ["master", "dev"]);
  const failed = load({ "origin/dev": null, "origin/master": null });
  assert.deepEqual(rebaseAutoBases({ loader: () => failed }), ["master"]);
});

for (const d of cleanup) rmSync(d, { recursive: true, force: true });
rmSync(stateHome, { recursive: true, force: true });
console.log(`trustdev-policy: ${n} checks passed`);
