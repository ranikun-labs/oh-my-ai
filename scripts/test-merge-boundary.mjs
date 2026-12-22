#!/usr/bin/env node
// RPL-401: 병합 경계 핵심 테스트. 검수 증명(영수증·nonce·binding·모델 강도·App check·허용 목록)은 없고, 실제 경계만 본다.
// - ADVISORY(기본): 검수 기록이 없어도 일반 경로 PR 은 통과한다. 검수 기록을 읽지 않는다.
// - REQUIRED: AI 독립 검수 필수. 같은 HEAD 의 검수 기록(PR 코멘트: Review: MERGE_READY, HEAD 일치, Writer·Reviewer 가 비어 있지 않고 서로 다름).
//   하네스 실행 정책 확인일 뿐 위조 방지·서버 강제가 아니다. 다른 사람의 GitHub APPROVED·App check 는 요구하지 않는다.
// - Owner 확인 경로는 모드와 무관하게 같은 HEAD 의 Owner APPROVED 가 필요하다.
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
  reviewMode: { default: mode, repos: {} },
  ownerApproval: extra.logins ? { repos: { [REPO]: { logins: extra.logins } } } : file.ownerApproval,
});
const facts = (files = DOC_FILES, over = {}) => ({ headSha: HEAD, baseRef: "dev", baseSha: BASE_SHA, files, prAuthor: AUTHOR, ...over });
const verify = (o) => verifyMergeBoundary({ repo: REPO, pr: PR, sha: HEAD, base: "dev", baseSha: BASE_SHA, policy, cwd: "/nonexistent", ...o });
const review = (login, state, commit = HEAD) => ({ user: { login }, state, commit_id: commit });
// 검수 기록 코멘트 본문. 값을 null 로 주면 그 줄을 뺀다.
const record = (over = {}) => {
  const f = { Review: "MERGE_READY", HEAD, Writer: "ai-writer-1", Reviewer: "ai-reviewer-1", ...over };
  const lines = [
    f.Review === null ? null : `Review: ${f.Review}`,
    f.HEAD === null ? null : `HEAD: ${f.HEAD}`,
    f.Writer === null ? null : `Writer: ${f.Writer}`,
    f.Reviewer === null ? null : `Reviewer: ${f.Reviewer}`,
    "Findings: BLOCKER 0 / MAJOR 0 / MINOR 0 — 핵심 없음",
    "CI: run 1 success",
    "Knowledge: 없음",
  ];
  return { body: lines.filter((l) => l !== null).join("\n"), author_association: "MEMBER" };
};
const comment = (body) => ({ body, author_association: "MEMBER" });

let n = 0;
const ok = (name) => { n++; console.log(`ok - ${name}`); };

// 1. ADVISORY: 검수 기록을 읽지도, 요구하지도 않는다
{
  const bp = withReview("advisory");
  const r = verify({
    branchPolicy: bp, facts: facts(),
    listReviews: () => [],
    listComments: () => { throw new Error("advisory 는 검수 기록을 읽지 않아야 한다"); },
  });
  assert.equal(r.ok, true, r.message);
  ok("ADVISORY: 검수 기록이 없어도 일반 경로 PR 은 통과한다(검수 기록을 읽지도 않는다)");
}

// 2. REQUIRED: 같은 HEAD 의 검수 기록 네 조건
{
  const bp = withReview("required");
  const run = (comments, over = {}) => verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listComments: () => comments, ...over });

  let r = run([]);
  assert.equal(r.ok, false);
  assert.match(r.message, /검수 기록이 없습니다/);
  ok("REQUIRED: 검수 기록이 없으면 거부한다");

  r = run([comment("일반 대화 코멘트입니다")]);
  assert.equal(r.ok, false);
  ok("REQUIRED: 검수 형식이 아닌 코멘트만 있으면 거부한다");

  r = run([record({ HEAD: OLD })]);
  assert.equal(r.ok, false);
  assert.match(r.message, /같은 HEAD/);
  ok("REQUIRED: 다른 HEAD 의 검수 기록은 거부한다");

  r = run([record({ Review: "CHANGES_REQUIRED" })]);
  assert.equal(r.ok, false);
  assert.match(r.message, /MERGE_READY 가 아닙니다/);
  ok("REQUIRED: Review 가 CHANGES_REQUIRED 면 거부한다");

  r = run([record({ Review: "NOT_RUN" })]);
  assert.equal(r.ok, false);
  ok("REQUIRED: Review 가 NOT_RUN 이면 거부한다");

  r = run([record({ Review: "BLOCKED" })]);
  assert.equal(r.ok, false);
  ok("REQUIRED: Review 가 BLOCKED 면 거부한다");

  r = run([record({ Review: "SKIPPED" })]);
  assert.equal(r.ok, false);
  ok("REQUIRED: Review 가 SKIPPED 면 거부한다");

  r = run([record({ Writer: "ai-same", Reviewer: "AI-SAME" })]);
  assert.equal(r.ok, false);
  assert.match(r.message, /Writer 와 Reviewer 가 같습니다/);
  ok("REQUIRED: Writer 와 Reviewer 가 같으면(대소문자 무시) 거부한다");

  r = run([record({ Writer: null })]);
  assert.equal(r.ok, false);
  assert.match(r.message, /Writer 또는 Reviewer 가 없습니다/);
  ok("REQUIRED: Writer 줄이 없으면 거부한다");

  r = run([record({ Reviewer: null })]);
  assert.equal(r.ok, false);
  ok("REQUIRED: Reviewer 줄이 없으면 거부한다");

  r = run([record({ Writer: "  ", Reviewer: "ai-reviewer-1" })]);
  assert.equal(r.ok, false);
  ok("REQUIRED: Writer 가 공백만 있으면 거부한다");

  r = run([record()]);
  assert.equal(r.ok, true, r.message);
  ok("REQUIRED: 네 조건(MERGE_READY, 같은 HEAD, Writer·Reviewer 비어 있지 않고 서로 다름)을 모두 충족하면 통과한다");

  r = run([record(), record({ Review: "CHANGES_REQUIRED" })]);
  assert.equal(r.ok, false);
  ok("REQUIRED: 같은 HEAD 의 최신 검수 기록이 CHANGES_REQUIRED 면 이전 MERGE_READY 로 통과하지 않는다");

  r = run([record({ Review: "CHANGES_REQUIRED" }), record()]);
  assert.equal(r.ok, true, r.message);
  ok("REQUIRED: 같은 HEAD 의 최신 검수 기록이 MERGE_READY 면 통과한다");

  r = run([record(), record({ HEAD: OLD, Review: "CHANGES_REQUIRED" })]);
  assert.equal(r.ok, true, r.message);
  ok("REQUIRED: 다른 HEAD 의 나중 기록은 같은 HEAD 판정에 영향을 주지 않는다");

  r = verify({ branchPolicy: bp, facts: facts(), listReviews: () => [review("other-reviewer", "APPROVED")], listComments: () => [] });
  assert.equal(r.ok, false);
  ok("REQUIRED: 다른 사람의 GitHub APPROVED 만 있고 검수 기록이 없으면 거부한다(APPROVED 는 AI 검수 증명이 아니다)");

  r = run(null);
  assert.equal(r.ok, false);
  ok("REQUIRED: 코멘트 응답 형식이 맞지 않으면 거부한다(fail-closed)");

  r = verify({ branchPolicy: bp, facts: facts(), listReviews: () => [], listComments: () => { throw new Error("network"); } });
  assert.equal(r.ok, false);
  assert.match(r.message, /fail-closed/);
  ok("REQUIRED: 검수 기록을 읽지 못하면 거부한다(fail-closed)");

  // 작성자 기록(facts.prAuthor)과 무관하게 기록 네 조건만 본다. Writer 가 PR 작성자여도 Reviewer 가 다르면 통과한다.
  r = run([record({ Writer: AUTHOR })]);
  assert.equal(r.ok, true, r.message);
  ok("REQUIRED: 기록의 Writer 가 PR 작성자여도 Reviewer 가 다르면 네 조건을 충족한다(실행 정책 확인 범위)");
}

// 3. Owner 확인 경로는 모드와 무관하게 같은 HEAD 의 Owner APPROVED 가 필요하다
{
  const bp = withReview("advisory", { logins: ["owner1"] });
  const r = verify({ branchPolicy: bp, facts: facts([PROTECTED]), listReviews: () => [] });
  assert.equal(r.ok, false);
  assert.match(r.message, /Owner APPROVED/);
  ok("ADVISORY 라도 Owner 확인 경로는 같은 HEAD 의 Owner APPROVED 가 없으면 거부한다");

  const approved = verify({ branchPolicy: bp, facts: facts([PROTECTED]), listReviews: () => [review("owner1", "APPROVED")] });
  assert.equal(approved.ok, true, approved.message);
  ok("ADVISORY 에서 같은 HEAD 의 Owner APPROVED 가 있으면 Owner 확인 경로도 통과한다");

  const reqNoOwner = verify({ branchPolicy: withReview("required", { logins: ["owner1"] }), facts: facts([PROTECTED]), listReviews: () => [], listComments: () => [record()] });
  assert.equal(reqNoOwner.ok, false);
  assert.match(reqNoOwner.message, /Owner APPROVED/);
  ok("REQUIRED 에서도 검수 기록이 있어도 Owner 확인 경로는 Owner APPROVED 없이 거부한다");

  const off = verify({ branchPolicy: withReview("advisory"), facts: facts([PROTECTED]), listReviews: () => [] });
  assert.equal(off.ok, false);
  assert.match(off.message, /꺼져/);
  ok("Owner 승인 병합이 꺼진 저장소에서 Owner 확인 경로는 AI 가 병합하지 않는다");
}

// 4. 설정 형식이 깨지면 required 로 올린다(fail-closed). 허용 목록 키는 더 이상 없다.
{
  const tmp = path.join(os.tmpdir(), `rpl401-policy-${process.pid}.json`);
  const doc = JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  doc.review = { mode: "bogus", repos: {} };
  fs.writeFileSync(tmp, JSON.stringify(doc));
  const loaded = loadBranchPolicy(tmp, { trust: "file" });
  fs.unlinkSync(tmp);
  assert.equal(loaded.reviewMode.default, "required");
  ok("review.mode 형식이 깨지면 검수 모드를 required 로 올린다(fail-closed)");
}

// 5. 병합 가드: main 승격 거부, rebase 가 아닌 병합 방식 거부, 일반 rebase 허용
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
