#!/usr/bin/env node
// RPL-533: Owner 확인 경로 PR 의 "확인 카드(ask)" 병합과 검수 필수 단계(review_required_paths) 판정 테스트.
// - 보호 경로 PR 은 Owner 승인 병합이 꺼진 저장소에서 deny 대신 permissionDecision "ask" 를 낸다.
//   단 같은 HEAD 검수 기록(MERGE_READY, Writer≠Reviewer)·전체 체크 성공·표준 단일 병합 명령·hook 입력 조건을 모두 통과해야 한다.
// - verifyMergeBoundary(pr-finish·CLI 호출자)는 ask 를 내지 않고 거부 코드(owner_confirm_required)만 준다.
// - 키워드에만 걸리는 파일 중 정책 명시 목록에 있는 파일은 Owner 카드 없이 검수 기록을 요구하는 단계로 내려간다.
//   코드 상수 거부 목록(보호 규칙 파일·신뢰 루트·가드/훅/설정·server/oauth·server/deploy 등)은 정책으로 내릴 수 없다.
// 네트워크에 닿지 않는다. 모든 GitHub 사실은 주입한다.
import assert from "node:assert/strict";
import { DEFAULT_POLICY_PATH, loadBranchPolicy, loadDeltaPolicy, verifyMergeBoundary } from "./lib/merge-boundary.mjs";
import { evaluateMergeBoundaryGuard } from "./lib/merge-boundary-guard.mjs";

const REPO = "ranikun-labs/oh-my-ai";
const PR = 533;
const HEAD = "a".repeat(40);
const OLD = "9".repeat(40);
const BASE_SHA = "b".repeat(40);
const CMD = `gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=rebase -f sha=${HEAD}`;
const file = loadBranchPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const policy = loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" });
const PROT = "scripts/lib/jira-tracking-guard.mjs"; // owner_confirm_paths 에 있는 가드 파일
const DOC = "docs/context/x.md";
const AUTHOR = "ai-writer";

const REC = { body: `Review: MERGE_READY\nHEAD: ${HEAD}\nWriter: ai-writer-1\nReviewer: ai-reviewer-1\nCI: run 1 success` };
const GREEN = { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] };
const facts = (files, over = {}) => ({
  headSha: HEAD, headRef: "feat/RPL-533-x", headRepo: REPO, baseRef: "dev", baseRepo: REPO, baseSha: BASE_SHA,
  files, prAuthor: AUTHOR, mergeable: true, mergeableState: "clean", state: "open", ...over,
});
const hook = (o = {}) => ({
  tool_name: "Bash",
  tool_input: { command: o.command ?? CMD },
  cwd: "/nonexistent",
  ...(o.mode === undefined ? { permission_mode: "default" } : o.mode === null ? {} : { permission_mode: o.mode }),
  ...(o.agent ? { agent_id: "sub-1" } : {}),
});
// 기본 주입 사실. o 로 덮어쓴다. 함수로 주면 호출 시 실행(실패 주입용).
function D(o = {}) {
  const pick = (v, dflt) => (v === undefined ? dflt : v);
  return {
    branchPolicy: o.bp ?? file,
    delta: policy.delta,
    resolveBase: () => pick(o.base, "dev"),
    resolveBaseSha: () => BASE_SHA,
    prFacts: () => facts(pick(o.files, [PROT]), o.facts ?? {}),
    listComments: () => (typeof o.comments === "function" ? o.comments() : pick(o.comments, [REC])),
    listChecks: () => (typeof o.checks === "function" ? o.checks() : pick(o.checks, GREEN)),
    listFiles: () => (typeof o.fileRecs === "function" ? o.fileRecs() : pick(o.fileRecs, [])),
    listReviews: () => [],
    prTitle: () => pick(o.title, "RPL-533 테스트 PR"),
  };
}
const verdict = (r) => (r === null ? "pass" : r.hookSpecificOutput.permissionDecision);
const guard = (h, d) => evaluateMergeBoundaryGuard(h, {}, d);
const verify = (o) => verifyMergeBoundary({ repo: REPO, pr: PR, sha: HEAD, base: "dev", baseSha: BASE_SHA, policy, cwd: "/nonexistent", ...o });

let n = 0;
const ok = (name) => { n++; console.log(`ok - ${name}`); };

// ── A. 확인 카드(ask) ───────────────────────────────────────────────
{
  assert.equal(verdict(guard(hook(), D({ files: [DOC] }))), "pass");
  ok("일반 문서 PR 은 가드가 간섭하지 않는다(pass)");
}
{
  const r = guard(hook(), D({ title: "제목\"\u0007 줄" }));
  assert.equal(verdict(r), "ask");
  const reason = r.hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes(HEAD), "HEAD 전체 SHA 가 보여야 한다");
  assert.ok(reason.includes(`${REPO}#${PR}`));
  assert.ok(reason.includes("MERGE_READY"));
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(reason), "제어문자 제거");
  assert.ok(!reason.includes("배포는 실행"), "배포 문장을 쓰지 않는다");
  ok("보호 경로 PR + 검수 기록 + 체크 성공 + 표준 명령이면 ask 와 확인 카드 내용");
}
{
  assert.equal(verdict(guard(hook(), D({ comments: [] }))), "deny");
  ok("검수 기록이 없으면 deny(advisory 저장소라도 보호 경로는 검수 필수)");
}
{
  assert.equal(verdict(guard(hook(), D({ comments: [{ body: `Review: MERGE_READY\nHEAD: ${OLD}\nWriter: a\nReviewer: b` }] }))), "deny");
  ok("옛 HEAD 검수 기록만 있으면 deny");
}
{
  assert.equal(verdict(guard(hook(), D({ comments: [{ body: `Review: MERGE_READY\nHEAD: ${HEAD}\nWriter: same\nReviewer: SAME` }] }))), "deny");
  ok("Writer 와 Reviewer 가 같으면 deny");
}
{
  assert.equal(verdict(guard(hook(), D({ comments: [{ body: `Review: CHANGES_REQUIRED\nHEAD: ${HEAD}\nWriter: a\nReviewer: b` }] }))), "deny");
  ok("검수 결과가 MERGE_READY 가 아니면 deny");
}
{
  const bad = [
    () => ({ total_count: 1, check_runs: [{ name: "t", status: "completed", conclusion: "failure" }] }),
    () => ({ total_count: 1, check_runs: [{ name: "t", status: "in_progress", conclusion: null }] }),
    () => ({ total_count: 0, check_runs: [] }),
    () => ({ total_count: 3, check_runs: [{ name: "t", status: "completed", conclusion: "success" }] }),
    () => { throw new Error("network"); },
  ];
  for (const c of bad) assert.equal(verdict(guard(hook(), D({ checks: c }))), "deny");
  ok("체크 실패·진행 중·없음·목록 잘림·조회 실패는 deny");
}
{
  const skipped = { total_count: 2, check_runs: [{ name: "a", status: "completed", conclusion: "skipped" }, { name: "b", status: "completed", conclusion: "neutral" }] };
  assert.equal(verdict(guard(hook(), D({ checks: skipped }))), "ask");
  ok("체크가 success·skipped·neutral 이면 ask 가능");
}
for (const mode of ["bypassPermissions", "dontAsk", "plan", "", "missing"]) {
  const h = hook();
  if (mode === "missing") delete h.permission_mode;
  else h.permission_mode = mode;
  assert.equal(verdict(guard(h, D())), "deny", `permission_mode=${mode}`);
}
ok("permission_mode 가 default·acceptEdits·auto 가 아니면(없음 포함) deny");
assert.equal(verdict(guard(hook({ mode: "acceptEdits" }), D())), "ask");
assert.equal(verdict(guard(hook({ mode: "auto" }), D())), "ask");
ok("permission_mode acceptEdits·auto 는 ask 허용");
assert.equal(verdict(guard(hook({ agent: true }), D())), "deny");
ok("agent_id 가 있는 서브에이전트 요청은 deny");
for (const cmd of [
  `cd /x && ${CMD}`,
  `${CMD}; echo ok`,
  `X=1 ${CMD}`,
  CMD.replace("-X PUT", "-XPUT"),
  `${CMD} --input body.json`,
  `${CMD} -f extra=1`,
  `${CMD} | tee log`,
  `$(echo gh) api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=rebase -f sha=${HEAD}`,
]) {
  assert.equal(verdict(guard(hook({ command: cmd }), D())), "deny", cmd);
}
ok("체인·치환·리다이렉트·환경변수 앞붙임·추가 인자·형태 변형은 deny");
{
  const swapped = `gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f sha=${HEAD} -f merge_method=rebase`;
  assert.equal(verdict(guard(hook({ command: swapped }), D())), "ask");
  ok("표준 형태의 -f 인자 순서만 바뀐 명령은 허용");
}
assert.equal(verdict(guard(hook(), D({ base: "main" }))), "deny");
ok("main 대상 PR 은 deny");
assert.equal(verdict(guard(hook(), D({ facts: { headRepo: "someone/oh-my-ai" } }))), "deny");
ok("포크 PR(head 저장소가 다름)은 deny");
assert.equal(verdict(guard(hook({ command: CMD.replace("sha=" + HEAD, "sha=" + OLD) }), D())), "deny");
ok("명령의 sha 와 PR HEAD 가 다르면 deny");
assert.equal(verdict(guard(hook(), D({ bp: { ...file, warnings: ["정책 파일 JSON 형식이 깨져 기본값을 씁니다"] } }))), "deny");
ok("정책 경고가 있으면 ask 금지(deny)");
{
  const dAuthOn = D({ bp: { ...file, ownerApproval: { repos: { [REPO]: { logins: ["owner-x"] } } } }, comments: [REC] });
  dAuthOn.listReviews = () => [];
  assert.equal(verdict(guard(hook(), dAuthOn)), "deny", "Owner 승인 병합이 켜진 저장소의 APPROVED 없는 경로는 기존처럼 deny");
  ok("Owner 승인 병합이 켜진 저장소는 기존 APPROVED 판정을 그대로 쓴다(ask 대신 deny)");
}

// pr-finish·CLI 호출자는 사람 확인을 받을 수 없으므로 ask 를 받지 않는다(거부 코드만 받는다).
{
  const v = verify({ facts: facts([PROT]), branchPolicy: file, listComments: () => [REC], listFiles: () => [] });
  assert.equal(v.ok, false);
  assert.equal(v.code, "owner_confirm_required");
  assert.ok(!("permissionDecision" in v));
  ok("verifyMergeBoundary 는 ask 를 내지 않고 owner_confirm_required 거부 코드만 준다(pr-finish·CLI)");
}

// ── B. 검수 필수 단계(review_required_paths) ─────────────────────────
// B-1 정책 목록 항목은 review-policy.json 의 delta.review_required_paths 에 둔다(테스트는 DEFAULT 정책을 그대로 쓴다).
const PT = "server/test/oauth-live.test.mjs"; // 키워드(auth)에만 걸리는 테스트 파일
{
  assert.equal(verdict(guard(hook(), D({ files: [PT], comments: [] }))), "deny");
  ok("인증 키워드 테스트 파일은 검수 기록이 없으면 deny(Owner 카드 대신 검수 필수)");
}
{
  assert.equal(verdict(guard(hook(), D({ files: [PT] }))), "pass");
  ok("인증 키워드 테스트 파일은 같은 HEAD MERGE_READY 가 있으면 Owner 카드 없이 통과(pass)");
}
{
  assert.equal(verdict(guard(hook(), D({ files: ["server/oauth/disconnect-page.mjs"] }))), "pass");
  ok("표시 전용 disconnect-page 는 검수 기록이 있으면 pass");
}
{
  assert.equal(verdict(guard(hook(), D({ files: ["server/oauth/handler.mjs"], comments: [REC] }))), "ask");
  ok("server/oauth 의 나머지(실제 인증 경계)는 정책으로 내릴 수 없어 Owner 카드 대상(ask 가능)");
}
{
  const wf = ".github/workflows/rpl95-user-local-state.yml";
  const clean = [{ filename: wf, status: "modified", patch: "@@ -1 +1 @@\n+  - run: node scripts/test-x.mjs" }];
  assert.equal(verdict(guard(hook(), D({ files: [wf], fileRecs: clean }))), "pass");
  ok("검사 전용 workflow 가 위험 키워드 없이 바뀌면 검수 기록으로 pass");
}
{
  const wf = ".github/workflows/rpl95-user-local-state.yml";
  const bad = [{ filename: wf, status: "modified", patch: "@@ -1 +1 @@\n+      secrets: inherit" }];
  assert.equal(verdict(guard(hook(), D({ files: [wf], fileRecs: bad }))), "ask");
  ok("검사 전용 workflow 에 secrets 가 추가되면 Owner 카드(ask)");
}
{
  const wf = ".github/workflows/rpl95-user-local-state.yml";
  assert.equal(verdict(guard(hook(), D({ files: [wf], fileRecs: () => { throw new Error("x"); } }))), "ask");
  ok("workflow 의 patch 를 읽지 못하면 Owner 카드(ask)");
}
{
  const wf = ".github/workflows/rpl95-user-local-state.yml";
  const removed = [{ filename: wf, status: "removed", patch: "" }];
  assert.equal(verdict(guard(hook(), D({ files: [wf], fileRecs: removed }))), "ask");
  ok("검사 workflow 가 삭제되면 Owner 카드(ask)");
}
{
  const wf = ".github/workflows/deploy-prod.yml"; // 후보 목록 밖 workflow
  assert.equal(verdict(guard(hook(), D({ files: [wf], fileRecs: [{ filename: wf, status: "modified", patch: "+ x" }] }))), "ask");
  ok("후보 목록 밖 workflow(배포 등)는 내려가지 않는다(ask)");
}
{
  const r = "scripts/fixtures/git-rules-section.snapshot.md";
  assert.equal(verdict(guard(hook(), D({ files: [r], comments: [REC] }))), "ask");
  ok("보호 규칙 파일은 정책 목록이 있어도 내려가지 않고 Owner 카드(ask)");
}
{
  // 정책 목록을 악의적으로 넓힌 경우: 코드 거부 목록이 이긴다.
  const sneaky = { ...policy.delta, review_required_paths: [{ path: "scripts/**", class: "x", basis: "x" }, { path: "server/**", class: "x", basis: "x" }, { path: "config/**", class: "x", basis: "x" }] };
  const d = D({ files: [PROT, "config/review-policy.json", "server/oauth/handler.mjs"], comments: [REC] });
  d.delta = sneaky;
  assert.equal(verdict(guard(hook(), d)), "ask", "내려가지 않으면 Owner 카드(ask)가 남는다(검수 기록만으로 pass 되면 안 된다)");
  ok("정책에 넓은 glob 을 넣어도 가드·설정·server/oauth 는 내려가지 않는다(코드 거부 목록)");
}
{
  const mixed = D({ files: [PT, PROT], comments: [REC] });
  assert.equal(verdict(guard(hook(), mixed)), "ask");
  ok("검수 필수 파일과 Owner 확인 파일이 섞이면 Owner 카드(ask)");
}
{
  const v = verify({ facts: facts([PT]), branchPolicy: file, listComments: () => [], listFiles: () => [] });
  assert.equal(v.ok, false, "pr-finish 경로도 검수 필수 파일은 검수 기록을 요구");
  ok("verifyMergeBoundary 도 검수 필수 파일에 검수 기록을 요구한다");
}

console.log(`all ${n} groups passed`);
