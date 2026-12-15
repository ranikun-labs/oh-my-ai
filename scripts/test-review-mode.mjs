#!/usr/bin/env node
// RPL-511: 검수 실행 모드(INTERNAL | EXTERNAL | ADAPTIVE) 해석 테스트.
// 가짜 입력만 쓴다. 네트워크·외부 AI 호출·git 을 쓰지 않는다(변경 파일은 호출자가 넘긴다고 가정한다).
// 실제 정책 파일(config/review-policy.json)과 실제 경계 판정(isBoundaryPath)을 그대로 써서 외부 영수증 규칙과 같은 결과인지 본다.
import assert from "node:assert/strict";
import { DEFAULT_POLICY_PATH, loadReviewPolicy, loadBranchPolicy } from "./lib/review-receipt.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REVIEW_MODES, DEFAULT_REVIEW_MODE, REVIEW_MODE_ENV, resolveReviewMode, externalEligibility, decideReviewRoute, reviewModeStatusLine } from "./lib/review-mode.mjs";
import { externalEligibilityForPr, externalCoverProblem } from "./lib/review-receipt.mjs";
import { parseCliArgs, runEligibility } from "./review-receipt.mjs";

const policy = loadReviewPolicy(DEFAULT_POLICY_PATH);
// 정책 파일 값을 작업 트리에서 직접 읽는다(테스트 고정). 실제 판정은 신뢰 기준(origin/dev)을 쓴다.
const bp = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const REPO = "ranikun-labs/oh-my-ai";
const SAFE_FILES = ["docs/context/note.md"];

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL ${name}: ${e.message.split("\n")[0]}`);
  }
}
const eligible = (o = {}) => externalEligibility({ grade: "low", repo: REPO, base: "master", changedPaths: SAFE_FILES, policy, branchPolicy: bp, ...o });
const route = (o = {}) => decideReviewRoute({ mode: "INTERNAL", grade: "low", repo: REPO, base: "master", changedPaths: SAFE_FILES, signals: {}, policy, branchPolicy: bp, ...o });

// 1) 모드 값 해석
check("모드 값 집합은 INTERNAL·EXTERNAL·ADAPTIVE 세 개다", () => {
  assert.deepEqual([...REVIEW_MODES], ["INTERNAL", "EXTERNAL", "ADAPTIVE"]);
  assert.equal(REVIEW_MODE_ENV, "HARNESS_REVIEW_MODE");
});
check("기본값은 INTERNAL이다(환경 변수가 없을 때)", () => {
  assert.equal(DEFAULT_REVIEW_MODE, "INTERNAL");
  const r = resolveReviewMode({});
  assert.equal(r.value, "INTERNAL");
  assert.equal(r.source, "default");
  assert.deepEqual(r.warnings, []);
});
check("빈 문자열도 기본값 INTERNAL이다", () => {
  assert.equal(resolveReviewMode({ HARNESS_REVIEW_MODE: "" }).value, "INTERNAL");
  assert.equal(resolveReviewMode({ HARNESS_REVIEW_MODE: "" }).source, "default");
});
check("EXTERNAL 값을 해석한다", () => {
  const r = resolveReviewMode({ HARNESS_REVIEW_MODE: "EXTERNAL" });
  assert.equal(r.value, "EXTERNAL");
  assert.equal(r.source, "env");
});
check("ADAPTIVE 값을 해석한다(소문자·공백 허용)", () => {
  const r = resolveReviewMode({ HARNESS_REVIEW_MODE: " adaptive " });
  assert.equal(r.value, "ADAPTIVE");
  assert.equal(r.source, "env");
});
check("잘못된 값은 INTERNAL로 떨어지고 경고를 남긴다", () => {
  const r = resolveReviewMode({ HARNESS_REVIEW_MODE: "gpt-please" });
  assert.equal(r.value, "INTERNAL");
  assert.equal(r.source, "invalid");
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /gpt-please/);
});

// 2) 외부 검수 가능 여부(외부 영수증 규칙과 같은 조건)
check("low·통합 브랜치(master)·문서만 변경이면 외부 검수 가능하다", () => {
  const e = eligible();
  assert.equal(e.ok, true);
});
check("standard도 정책 허용 등급이면 외부 검수 가능하다", () => {
  assert.equal(eligible({ grade: "standard" }).ok, true);
});
// RPL-366: gate 외부 검수는 gate_repos 저장소 + base 가 정확히 dev 일 때만 가능하다(master 는 거부).
check("dev 대상의 정상 외부 gate 영수증은 허용한다", () => {
  const e = eligible({ grade: "gate", base: "dev" });
  assert.equal(e.ok, true, e.reason);
});
check("master 대상의 gate 외부 검수는 거부한다(사유는 dev 한정)", () => {
  const e = eligible({ grade: "gate", base: "master" });
  assert.equal(e.ok, false);
  assert.match(e.reason, /dev/);
});
check("high 등급은 외부 검수 불가다", () => {
  assert.equal(eligible({ grade: "high" }).ok, false);
});
check("경계 파일이 하나라도 있으면 외부 검수 불가다", () => {
  const e = eligible({ changedPaths: ["docs/context/note.md", "scripts/lib/review-receipt.mjs"] });
  assert.equal(e.ok, false);
  assert.match(e.reason, /경계/);
});
check("경계 키워드(secret·auth 등)가 든 파일도 경계다", () => {
  assert.equal(eligible({ changedPaths: ["docs/auth-notes.md"] }).ok, false);
});
check("변경 파일을 확인할 수 없으면(null) 외부 검수 불가다(fail-closed)", () => {
  assert.equal(eligible({ changedPaths: null }).ok, false);
  assert.equal(eligible({ changedPaths: [] }).ok, false);
});
check("변경 파일 경로가 모호하면(절대경로·..) 외부 검수 불가다", () => {
  assert.equal(eligible({ changedPaths: ["/etc/x.md"] }).ok, false);
  assert.equal(eligible({ changedPaths: ["docs/../scripts/x.md"] }).ok, false);
});
// RPL-511 검수 지적: delta 의 PR 등급(prGrade)도 검사한다(기존 externalCover 와 같은 규칙).
// PR 등급이 gate 인 delta 는 dev 대상일 때만 인정하고, master 대상이면 거부한다.
check("delta 검수 등급 low·PR 등급 gate 는 dev 대상일 때만 외부 검수 가능하다", () => {
  assert.equal(eligible({ grade: "low", prGrade: "gate", base: "dev" }).ok, true);
  const e = eligible({ grade: "low", prGrade: "gate", base: "master" });
  assert.equal(e.ok, false);
  assert.match(e.reason, /dev/);
});
check("PR 등급 standard·검수 등급 low는 외부 검수 가능하다", () => {
  assert.equal(eligible({ grade: "low", prGrade: "standard" }).ok, true);
});
check("decideReviewRoute도 PR 등급을 본다(EXTERNAL 요청을 강등)", () => {
  const r = route({ mode: "EXTERNAL", grade: "low", prGrade: "gate" });
  assert.equal(r.route, "INTERNAL");
  assert.equal(r.downgraded, true);
});
check("base가 승격 브랜치(main)거나 통합 브랜치가 아니면 외부 검수 불가다", () => {
  assert.equal(eligible({ base: "main" }).ok, false);
  assert.equal(eligible({ base: "feature/x" }).ok, false);
  assert.equal(eligible({ base: null }).ok, false);
});

// 3) 모드별 라우팅
check("INTERNAL은 신호와 무관하게 내부 검수다", () => {
  const r = route({ mode: "INTERNAL", signals: { usageLimited: true, reviewerConflict: true, repeatedFailures: 5 } });
  assert.equal(r.route, "INTERNAL");
  assert.equal(r.downgraded, false);
  assert.equal(r.auto_external_call, false);
});
check("EXTERNAL + low(가능)는 외부 검수다", () => {
  const r = route({ mode: "EXTERNAL", grade: "low" });
  assert.equal(r.route, "EXTERNAL");
  assert.equal(r.downgraded, false);
});
check("EXTERNAL + gate는 내부로 강등하고 강등 사유를 남긴다", () => {
  const r = route({ mode: "EXTERNAL", grade: "gate" });
  assert.equal(r.route, "INTERNAL");
  assert.equal(r.downgraded, true);
  assert.ok(r.reasons.some((s) => /강등/.test(s) && /gate/.test(s)), r.reasons.join(" | "));
});
check("EXTERNAL + 경계 파일이면 내부로 강등하고 경계 사유를 남긴다", () => {
  const r = route({ mode: "EXTERNAL", grade: "low", changedPaths: ["config/review-policy.json"] });
  assert.equal(r.route, "INTERNAL");
  assert.equal(r.downgraded, true);
  assert.ok(r.reasons.some((s) => /경계/.test(s)), r.reasons.join(" | "));
});
check("EXTERNAL + 통합 브랜치가 아니면(main) 내부로 강등한다", () => {
  const r = route({ mode: "EXTERNAL", grade: "standard", base: "main" });
  assert.equal(r.route, "INTERNAL");
  assert.equal(r.downgraded, true);
});

// 4) ADAPTIVE 추천 규칙(결정적 규칙, 외부 AI 호출 없음)
check("ADAPTIVE는 최종 경로를 정하지 않고(route null) 추천만 낸다", () => {
  const r = route({ mode: "ADAPTIVE" });
  assert.equal(r.route, null);
  assert.equal(r.owner_choice_required, true);
  assert.equal(r.auto_external_call, false);
  assert.ok(["INTERNAL", "EXTERNAL"].includes(r.recommendation));
});
check("ADAPTIVE + gate는 INTERNAL을 추천한다(외부 인정 불가)", () => {
  assert.equal(route({ mode: "ADAPTIVE", grade: "gate", signals: { reviewerConflict: true } }).recommendation, "INTERNAL");
});
check("ADAPTIVE + 가능 + 신호 없음은 INTERNAL을 추천한다(기존 경로 유지)", () => {
  assert.equal(route({ mode: "ADAPTIVE" }).recommendation, "INTERNAL");
});
check("ADAPTIVE + 가능 + 검수자 판단 충돌은 EXTERNAL을 추천한다", () => {
  const r = route({ mode: "ADAPTIVE", signals: { reviewerConflict: true } });
  assert.equal(r.recommendation, "EXTERNAL");
  assert.ok(r.reasons.some((s) => /충돌/.test(s)));
});
check("ADAPTIVE + 가능 + 사용 한도 도달은 EXTERNAL을 추천한다", () => {
  assert.equal(route({ mode: "ADAPTIVE", signals: { usageLimited: true } }).recommendation, "EXTERNAL");
});
check("ADAPTIVE + 가능 + 반복 실패 2회 이상은 EXTERNAL을 추천한다", () => {
  assert.equal(route({ mode: "ADAPTIVE", signals: { repeatedFailures: 2 } }).recommendation, "EXTERNAL");
  assert.equal(route({ mode: "ADAPTIVE", signals: { repeatedFailures: 1 } }).recommendation, "INTERNAL");
});
check("ADAPTIVE + 가능이어도 경계 파일이면 EXTERNAL을 추천하지 않는다", () => {
  const r = route({ mode: "ADAPTIVE", changedPaths: ["skills/agent-review/SKILL.md"], signals: { reviewerConflict: true } });
  assert.equal(r.recommendation, "INTERNAL");
});
check("신호 값이 이상하면(문자열·NaN) 신호 없음으로 본다", () => {
  const r = route({ mode: "ADAPTIVE", signals: { usageLimited: "yes", repeatedFailures: Number.NaN, reviewerConflict: "true" } });
  assert.equal(r.recommendation, "INTERNAL");
});

// 5) RPL-511 연결: 공용 판정 함수 단일화, 프로필 읽기, 상태 표시, eligibility CLI(쓰기 없음)
check("외부 적격성은 공용 externalCoverProblem 결과와 항상 같다", () => {
  for (const g of ["low", "standard", "gate"]) {
    for (const changedPaths of [SAFE_FILES, ["scripts/lib/review-receipt.mjs"], null]) {
      const shared = externalCoverProblem({ grade: g, prGrade: g, repo: REPO, base: "master", changedPaths, policy, branchPolicy: bp });
      assert.equal(eligible({ grade: g, changedPaths }).ok, shared === null);
    }
  }
});
check("프로필 파일의 HARNESS_REVIEW_MODE를 env가 없을 때 읽는다", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rpl511-profile-"));
  try {
    fs.mkdirSync(path.join(root, "profiles", "local", "me"), { recursive: true });
    fs.writeFileSync(path.join(root, "profiles", "local", "me", "PROFILE.md"), "HARNESS_REVIEW_MODE=ADAPTIVE\n");
    const r = resolveReviewMode({ HARNESS_PROFILE: "me" }, { repoRoot: root });
    assert.equal(r.value, "ADAPTIVE");
    assert.equal(r.source, "profile");
    assert.equal(resolveReviewMode({ HARNESS_PROFILE: "../x" }, { repoRoot: root }).source, "default");
    assert.equal(resolveReviewMode({ HARNESS_PROFILE: "me", HARNESS_REVIEW_MODE: "EXTERNAL" }, { repoRoot: root }).value, "EXTERNAL");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
check("상태 표시 줄은 현재 모드와 출처를 보여 준다(기본값 INTERNAL)", () => {
  assert.equal(reviewModeStatusLine({}), "검수 모드: INTERNAL (기본값)");
  assert.equal(reviewModeStatusLine({ HARNESS_REVIEW_MODE: "external" }), "검수 모드: EXTERNAL (HARNESS_REVIEW_MODE 환경 변수)");
});
check("eligibility 인자 파싱: --base 필수, 기록 전용 옵션은 거부, delta 허용", () => {
  const SHA = "a".repeat(40);
  const ok = parseCliArgs(["eligibility", "--repo", REPO, "--pr", "7", "--sha", SHA, "--grade", "low", "--base", "master"]);
  assert.equal(ok.cmd, "eligibility");
  assert.equal(ok.base_branch, "master");
  assert.equal(ok.review_kind, "full");
  assert.equal(parseCliArgs(["eligibility", "--repo", REPO, "--pr", "7", "--sha", SHA, "--grade", "low", "--base", "master", "--review-kind", "delta"]).review_kind, "delta");
  assert.throws(() => parseCliArgs(["eligibility", "--repo", REPO, "--pr", "7", "--sha", SHA, "--grade", "low"]), /--base/);
  assert.throws(() => parseCliArgs(["eligibility", "--repo", REPO, "--pr", "7", "--sha", SHA, "--grade", "nope", "--base", "master"]), /--grade/);
  assert.throws(() => parseCliArgs(["eligibility", "--repo", REPO, "--pr", "7", "--sha", SHA, "--grade", "low", "--base", "master", "--base-sha", SHA]), /--base-sha/);
  assert.throws(() => parseCliArgs(["verify", "--repo", REPO, "--pr", "7", "--sha", SHA, "--base", "master"]), /--base/);
});
check("eligibility 실행: 변경 파일을 못 얻으면(가짜 SHA) EXTERNAL 불가로 사유를 출력하고 INTERNAL은 가능", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rpl511-elig-"));
  try {
    const r = runEligibility({ repo: REPO, pr: 7, sha: "b".repeat(40), grade: "low", base_branch: "master", review_kind: "full" }, { env: { OH_MY_AI_STATE_ROOT: root }, cwd: root });
    assert.equal(r.ok, false);
    assert.match(r.lines.join("\n"), /INTERNAL: 가능/);
    assert.match(r.lines.join("\n"), /EXTERNAL: 불가/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
check("delta 적격성은 기존 full 이력이 없으면 거부한다(fail-closed)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rpl511-delta-"));
  try {
    const r = externalEligibilityForPr({ repo: REPO, pr: 7, sha: "c".repeat(40), base: "master", grade: "low", reviewKind: "delta", root, cwd: root, policy });
    assert.equal(r.ok, false);
    assert.match(r.reason, /full/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

if (failures > 0) {
  console.log(`\n${failures}개 실패`);
  process.exit(1);
}
console.log("\n모든 검수 모드 테스트 통과");
