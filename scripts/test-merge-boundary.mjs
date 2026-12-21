#!/usr/bin/env node
// RPL-401: 병합 경계 핵심 테스트. 검수 증명(영수증·nonce·binding·모델 강도)은 없고, 실제 경계만 본다.
// - ADVISORY(기본): 검수 결과가 없어도 일반 경로 PR 은 통과한다. Owner 확인 경로는 Owner APPROVED 가 필요하다.
// - REQUIRED: 같은 HEAD 에 PR 작성자와 다른 검수자의 APPROVED(최신 확정 리뷰 기준) 또는 허용된 App 의 success check-run 이 있어야 한다.
//   PR 코멘트는 검수 증거가 아니다.
// - 통합 브랜치·main 승격 거부·rebase 외 병합 방식 거부는 병합 가드(evaluateMergeBoundaryGuard)로 확인한다.
// 네트워크·GitHub 에 닿지 않는다. 모든 GitHub 사실은 주입한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_POLICY_PATH, loadBranchPolicy, loadDeltaPolicy, verifyMergeBoundary } from "./lib/merge-boundary.mjs";
import { evaluateMergeBoundaryGuard } from "./lib/merge-boundary-guard.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 7;
const HEAD = "a".repeat(40);
const OLD = "9".repeat(40);
const BASE_SHA = "b".repeat(40);
const AUTHOR = "ai-writer";
const policy = loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const file = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const DOC_FILES = ["docs/context/x.md"];
const PROTECTED = "scripts/lib/jira-tracking-guard.mjs";

const withReview = (mode, extra = {}) => ({
  ...file,
  reviewMode: { default: mode, repos: {}, checkApps: extra.checkApps ?? [] },
  ownerApproval: extra.logins ? { repos: { [REPO]: { logins: extra.logins } } } : file.ownerApproval,
});
const facts = (files = DOC_FILES, over = {}) => ({ headSha: HEAD, baseRef: "dev", baseSha: BASE_SHA, files, prAuthor: AUTHOR, ...over });
const verify = (o) => verifyMergeBoundary({ repo: REPO, pr: PR, sha: HEAD, base: "dev", baseSha: BASE_SHA, policy, cwd: "/nonexistent", ...o });
const review = (login, state, commit = HEAD) => ({ user: { login }, state, commit_id: commit });

let n = 0;
const ok = (name) => { n++; console.log(`ok - ${name}`); };

// 1. ADVISORY
{
  const bp = withReview("advisory");
  const r = verify({ branchPolicy: bp, facts: facts(), listReviews: () => { throw new Error("advisory 는 리뷰를 읽지 않아야 한다"); } });
  assert.equal(r.ok, true, r.message);
  ok("ADVISORY: 검수 없이 들어온 일반 경로 PR 은 통과한다(리뷰·App 조회도 하지 않는다)");
}

// 2. REQUIRED
{
  const APP = { app_slug: "oh-my-ai-review", app_id: 4242, check_name: "oh-my-ai-review" };
  const bp = withReview("required", { checkApps: [APP] });
  const run = (over = {}) => verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listCheckRunsFn: () => [], ...over });

  let r = run();
  assert.equal(r.ok, false, "검수 증거가 없으면 거부");
  assert.match(r.message, /검수/);
  ok("REQUIRED: 검수 증거가 없으면 거부한다");

  r = run({ listReviews: () => [review(AUTHOR, "APPROVED")] });
  assert.equal(r.ok, false, "작성자 본인 APPROVED 는 거부");
  ok("REQUIRED: 작성자 본인의 APPROVED 는 거부한다");

  r = run({ listReviews: () => [review("other-reviewer", "APPROVED", OLD)] });
  assert.equal(r.ok, false, "다른 HEAD 의 APPROVED 는 거부");
  ok("REQUIRED: 다른 HEAD 에 대한 APPROVED 는 거부한다");

  r = run({ listReviews: () => [] });
  assert.equal(r.ok, false, "PR 코멘트 'Review: MERGE_READY' 는 증거가 아니므로 거부(코멘트는 리뷰 목록에 없다)");
  ok("REQUIRED: PR 코멘트에 'Review: MERGE_READY' 가 있어도 증거로 치지 않는다");

  r = run({ listReviews: () => [review("other-reviewer", "APPROVED")] });
  assert.equal(r.ok, true, r.message);
  ok("REQUIRED: 작성자와 다른 login 이 같은 HEAD 에 남긴 APPROVED 는 통과한다");

  r = run({ listReviews: () => [review("other-reviewer", "APPROVED"), review("other-reviewer", "CHANGES_REQUESTED")] });
  assert.equal(r.ok, false, "같은 리뷰어의 최신 리뷰가 CHANGES_REQUESTED 면 거부");
  ok("REQUIRED: 같은 리뷰어의 최신 확정 리뷰가 CHANGES_REQUESTED 면 거부한다");

  r = run({ listReviews: () => [review("other-reviewer", "APPROVED"), review("other-reviewer", "DISMISSED")] });
  assert.equal(r.ok, false, "승인 뒤 DISMISSED 도 승인 없음");
  ok("REQUIRED: 승인 뒤 DISMISSED 가 오면 거부한다");

  // App check 는 다섯 조건(slug·id·check 이름·HEAD SHA·completed+success)이 모두 맞아야 한다.
  const appRun = (over = {}) => ({ id: 1, app: { slug: "oh-my-ai-review", id: 4242 }, name: "oh-my-ai-review", status: "completed", conclusion: "success", head_sha: HEAD, ...over });
  const appRuns = (o) => run({ listCheckRunsFn: () => [appRun(o)] });
  r = appRuns({});
  assert.equal(r.ok, true, r.message);
  ok("REQUIRED: 다섯 조건이 모두 맞는 success check-run 은 통과한다");

  r = appRuns({ app: { slug: "some-other-app", id: 4242 } });
  assert.equal(r.ok, false, "목록에 없는 App slug 는 거부");
  ok("REQUIRED: 목록에 없는 App 의 check-run 은 거부한다");

  r = appRuns({ app: { slug: "oh-my-ai-review", id: 9999 } });
  assert.equal(r.ok, false, "같은 slug 라도 app.id 가 다르면 거부");
  ok("REQUIRED: 같은 slug 라도 app.id 가 다르면 거부한다");

  r = appRuns({ name: "other-check" });
  assert.equal(r.ok, false, "check 이름이 다르면 거부");
  ok("REQUIRED: check-run 이름이 check_name 과 다르면 거부한다");

  r = appRuns({ head_sha: OLD });
  assert.equal(r.ok, false, "다른 SHA 의 check-run 은 거부");
  ok("REQUIRED: 병합 HEAD 가 아닌 SHA 의 check-run 은 거부한다");

  r = appRuns({ conclusion: "neutral" });
  assert.equal(r.ok, false, "neutral 은 거부");
  ok("REQUIRED: conclusion=neutral 은 거부한다");

  r = appRuns({ conclusion: "skipped" });
  assert.equal(r.ok, false, "skipped 는 거부");
  ok("REQUIRED: conclusion=skipped 는 거부한다");

  r = appRuns({ conclusion: "action_required" });
  assert.equal(r.ok, false, "action_required 는 거부");
  ok("REQUIRED: conclusion=action_required 는 거부한다");

  r = appRuns({ status: "in_progress", conclusion: null });
  assert.equal(r.ok, false, "완료되지 않은 check 는 거부");
  ok("REQUIRED: status 가 completed 가 아니면 거부한다");

  r = run({ listCheckRunsFn: () => [appRun({ conclusion: "failure", id: 1 }), appRun({ id: 2 })] });
  assert.equal(r.ok, true, r.message);
  ok("REQUIRED: 같은 check 의 최신 run(id 최대)이 success 면 통과한다");

  r = run({ listCheckRunsFn: () => [appRun({ id: 1 }), appRun({ conclusion: "failure", id: 2 })] });
  assert.equal(r.ok, false, "최신 run 이 실패면 거부");
  ok("REQUIRED: 같은 check 의 최신 run 이 실패면 이전 success 로 통과하지 않는다");

  const noApps = withReview("required");
  r = verify({ branchPolicy: noApps, facts: facts(), listReviews: () => [], listCheckRunsFn: () => [appRun({})] });
  assert.equal(r.ok, false, "기본 빈 목록이면 App check-run 으로도 통과하지 않는다");
  ok("REQUIRED: 허용 목록이 비어 있으면(기본) success check-run 이 있어도 통과하지 않는다");

  // 형식이 틀린 허용 목록은 전체를 거부하고 빈 목록(required)으로 올린다(fail-closed).
  const badLists = [
    [{ app_slug: "oh-my-ai-review", app_id: 4242 }],
    ["oh-my-ai-review"],
    [{ app_slug: "oh-my-ai-review", app_id: "4242", check_name: "x" }],
    "notarray",
  ];
  const tmp = path.join(os.tmpdir(), `rpl401-policy-${process.pid}.json`);
  for (const bad of badLists) {
    const doc = JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
    doc.review = { mode: "required", repos: {}, required_check_apps: bad };
    fs.writeFileSync(tmp, JSON.stringify(doc));
    const loaded = loadBranchPolicy(tmp, { trust: "file" });
    assert.equal(loaded.reviewMode.checkApps.length, 0, "형식이 틀린 허용 목록은 아무 check 도 인정하지 않는다");
  }
  fs.unlinkSync(tmp);
  ok("REQUIRED: 허용 목록이 배열이 아니거나 항목 필드가 빠지고 타입이 틀리면 check 를 인정하지 않는다");

  r = verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listCheckRunsFn: () => { throw new Error("network"); } });
  assert.equal(r.ok, false, "check-run 을 읽지 못하면 거부(fail-closed)");
  ok("REQUIRED: check-run 을 읽지 못하면 거부한다(fail-closed)");


  r = run({ listReviews: () => { throw new Error("network"); } });
  assert.equal(r.ok, false, "리뷰를 읽지 못하면 거부(fail-closed)");
  ok("REQUIRED: 검수 결과를 읽지 못하면 거부한다(fail-closed)");
}

// 3. Owner 확인 경로는 ADVISORY 여도 Owner APPROVED 가 필요하다
{
  const bp = withReview("advisory", { logins: ["owner1"] });
  const r = verify({ branchPolicy: bp, facts: facts([PROTECTED]), listReviews: () => [] });
  assert.equal(r.ok, false);
  assert.match(r.message, /Owner APPROVED/);
  ok("ADVISORY 라도 Owner 확인 경로는 같은 HEAD 의 Owner APPROVED 가 없으면 거부한다");

  const approved = verify({ branchPolicy: bp, facts: facts([PROTECTED]), listReviews: () => [review("owner1", "APPROVED")] });
  assert.equal(approved.ok, true, approved.message);
  ok("ADVISORY 에서 같은 HEAD 의 Owner APPROVED 가 있으면 Owner 확인 경로도 통과한다");

  const off = verify({ branchPolicy: withReview("advisory"), facts: facts([PROTECTED]), listReviews: () => [] });
  assert.equal(off.ok, false);
  assert.match(off.message, /꺼져/);
  ok("Owner 승인 병합이 꺼진 저장소에서 Owner 확인 경로는 AI 가 병합하지 않는다");
}

// 4. 병합 가드: main 승격 거부, rebase 가 아닌 병합 방식 거부, 일반 rebase 허용
{
  const bp = withReview("advisory");
  const hook = (method) => ({
    tool_name: "Bash",
    cwd: "/nonexistent",
    tool_input: { command: `gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=${method} -f sha=${HEAD}` },
  });
  const guard = (method, deps) => evaluateMergeBoundaryGuard(hook(method), {}, { branchPolicy: bp, delta: policy.delta, resolveBaseSha: () => BASE_SHA, ...deps });

  const main = guard("rebase", { resolveBase: () => "main", prFacts: () => facts() });
  assert.ok(main, "main 승격은 차단 결과여야 한다");
  assert.equal(main.hookSpecificOutput.permissionDecision, "deny");
  assert.match(main.hookSpecificOutput.permissionDecisionReason, /Owner 확인 대상/);
  ok("main 승격 병합은 가드가 거부한다(Owner 확인 대상)");

  const mergeMethod = guard("merge", { resolveBase: () => "dev", prFacts: () => facts() });
  assert.ok(mergeMethod, "rebase 가 아닌 병합 방식은 차단 결과여야 한다(순수 동기화가 아니므로)");
  assert.equal(mergeMethod.hookSpecificOutput.permissionDecision, "deny");
  ok("rebase 가 아닌 병합 방식(merge)은 순수 동기화가 아니면 거부한다");

  const rebaseOk = guard("rebase", { resolveBase: () => "dev", prFacts: () => facts() });
  assert.equal(rebaseOk, null, JSON.stringify(rebaseOk));
  ok("통합 브랜치 dev 대상 rebase 병합 + 같은 HEAD 사실은 ADVISORY 에서 통과한다");
}

console.log(`test-merge-boundary: ${n} checks passed`);
