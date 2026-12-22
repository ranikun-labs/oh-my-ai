#!/usr/bin/env node
// RPL-533: Owner 확인 경로 PR 의 "확인 카드(ask)" 병합 판정 테스트.
// - 보호 경로 PR 은 Owner 승인 병합이 꺼진 저장소에서 deny 대신 permissionDecision "ask" 를 낸다(모든 조건 통과 시에만).
// - verifyMergeBoundary(pr-finish·CLI 호출자)는 ask 를 내지 않고 거부 코드(owner_confirm_required)만 준다.
// - 검수 기록은 신뢰 작성자(OWNER·MEMBER·COLLABORATOR)만 센다. 외부인의 MERGE_READY 는 무시한다.
// - 키워드에만 걸리는 테스트·표시 파일도 dev 와 같이 Owner 확인 대상이다(검수 기록은 카드의 선행 조건일 뿐이다).
//   검수 기록만으로 보호 경로를 허가하는 경로는 없다.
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
const TRUSTED = "MEMBER";

const REC = { author_association: TRUSTED, body: `Review: MERGE_READY\nHEAD: ${HEAD}\nWriter: ai-writer-1\nReviewer: ai-reviewer-1\nCI: run 1 success` };
const GREEN = { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] };
const facts = (files, over = {}) => ({
  headSha: HEAD, headRef: "feat/RPL-533-x", headRepo: REPO, baseRef: "dev", baseRepo: REPO, baseSha: BASE_SHA,
  files, prAuthor: AUTHOR, mergeable: true, mergeableState: "clean", state: "open", title: "RPL-533 테스트 PR", ...over,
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
  const files = pick(o.files, [PROT]);
  return {
    branchPolicy: o.bp ?? file,
    delta: policy.delta,
    resolveBase: () => pick(o.base, "dev"),
    resolveBaseSha: () => BASE_SHA,
    prFacts: () => facts(files, o.facts ?? {}),
    listComments: () => (typeof o.comments === "function" ? o.comments() : pick(o.comments, [REC])),
    listChecks: () => (typeof o.checks === "function" ? o.checks() : pick(o.checks, GREEN)),
    // 기본: 목록의 모든 파일은 수정(modified). 상태를 바꿔 주입할 수 있다.
    listFiles: () => (typeof o.fileRecs === "function" ? o.fileRecs() : pick(o.fileRecs, files.map((f) => ({ filename: f, status: "modified" })))),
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
  const r = guard(hook(), D({ title: "제목\"\u0007 줄\u2028\u202E끝" }));
  assert.equal(verdict(r), "ask");
  const reason = r.hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes(HEAD), "HEAD 전체 SHA 가 보여야 한다");
  assert.ok(reason.includes(`${REPO}#${PR}`));
  assert.ok(reason.includes("MERGE_READY"));
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029\u202e]/.test(reason), "제어·형식·줄 분리 문자 제거");
  assert.ok(!reason.includes("배포는 실행"), "배포 문장을 쓰지 않는다");
  ok("보호 경로 PR + 검수 기록 + 체크 성공 + 표준 명령이면 ask 와 확인 카드 내용");
}
{
  const long = "가".repeat(200);
  const r = guard(hook(), D({ title: long }));
  assert.equal(verdict(r), "ask");
  assert.ok(!r.hookSpecificOutput.permissionDecisionReason.includes("가".repeat(81)), "제목은 80자 이하");
  ok("제목은 80자로 자른다");
}
{
  assert.equal(verdict(guard(hook(), D({ comments: [] }))), "deny");
  ok("검수 기록이 없으면 deny(보호 경로는 advisory 여도 검수 필수)");
}
{
  assert.equal(verdict(guard(hook(), D({ comments: [{ author_association: TRUSTED, body: `Review: MERGE_READY\nHEAD: ${OLD}\nWriter: a\nReviewer: b` }] }))), "deny");
  ok("옛 HEAD 검수 기록만 있으면 deny");
}
{
  assert.equal(verdict(guard(hook(), D({ comments: [{ author_association: TRUSTED, body: `Review: MERGE_READY\nHEAD: ${HEAD}\nWriter: same\nReviewer: SAME` }] }))), "deny");
  ok("Writer 와 Reviewer 가 같으면 deny");
}
{
  assert.equal(verdict(guard(hook(), D({ comments: [{ author_association: TRUSTED, body: `Review: CHANGES_REQUIRED\nHEAD: ${HEAD}\nWriter: a\nReviewer: b` }] }))), "deny");
  ok("검수 결과가 MERGE_READY 가 아니면 deny");
}
{
  // RPL-533 #644 3: 외부인(NONE) 의 MERGE_READY 는 검수 기록으로 세지 않는다.
  assert.equal(verdict(guard(hook(), D({ comments: [{ author_association: "NONE", body: REC.body }] }))), "deny");
  ok("외부인(NONE)의 MERGE_READY 는 무시되어 deny");
  assert.equal(verdict(guard(hook(), D({ comments: [{ body: REC.body }] }))), "deny");
  ok("author_association 값이 없는 코멘트도 무시되어 deny");
  // 외부인의 CHANGES_REQUIRED 가 정상 기록을 막지 못한다.
  assert.equal(verdict(guard(hook(), D({ comments: [REC, { author_association: "CONTRIBUTOR", body: `Review: CHANGES_REQUIRED\nHEAD: ${HEAD}\nWriter: a\nReviewer: b` }] }))), "ask");
  ok("외부인의 CHANGES_REQUIRED 는 신뢰 기록을 막지 않는다");
  // 짧은 SHA: 신뢰 작성자의 짧은 CHANGES_REQUIRED 가 있으면 거부(RPL-533 #644 7)
  assert.equal(verdict(guard(hook(), D({ comments: [REC, { author_association: TRUSTED, body: `Review: CHANGES_REQUIRED\nHEAD: ${HEAD.slice(0, 12)}\nWriter: a\nReviewer: b` }] }))), "deny");
  ok("신뢰 작성자의 짧은 SHA CHANGES_REQUIRED 가 있으면 전체 SHA 기록이 있어도 deny");
  // 짧은 SHA MERGE_READY 는 인정하지 않는다(전체 SHA 기록만)
  assert.equal(verdict(guard(hook(), D({ comments: [{ author_association: TRUSTED, body: `Review: MERGE_READY\nHEAD: ${HEAD.slice(0, 12)}\nWriter: a\nReviewer: b` }] }))), "deny");
  ok("짧은 SHA 의 MERGE_READY 는 인정하지 않는다(deny)");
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
  `${CMD} #'\necho MARK\n#'`,
  `$(echo gh) api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=rebase -f sha=${HEAD}`,
]) {
  assert.equal(verdict(guard(hook({ command: cmd }), D())), "deny", cmd);
}
ok("체인·치환·리다이렉트·환경변수 앞붙임·추가 인자·형태 변형·주석 트릭은 deny");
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
  assert.equal(verdict(guard(hook(), dAuthOn)), "deny", "Owner 승인 병합이 켜진 저장소의 APPROVED 없는 경로는 기존처럼 deny");
  ok("Owner 승인 병합이 켜진 저장소는 기존 APPROVED 판정을 그대로 쓴다(ask 대신 deny)");
}
{
  const v = verify({ facts: facts([PROT]), branchPolicy: file, listComments: () => [REC], listFiles: () => [] });
  assert.equal(v.ok, false);
  assert.equal(v.code, "owner_confirm_required");
  assert.ok(!("permissionDecision" in v));
  ok("verifyMergeBoundary 는 ask 를 내지 않고 owner_confirm_required 거부 코드만 준다(pr-finish·CLI)");
}

// ── B. 키워드에만 걸리는 파일(하향 기능 제거 후: dev 와 같은 Owner 확인 대상) ─────────────────────────
// 이전 기대(검수 기록만으로 통과)는 같은 계정이 쓴 MERGE_READY 코멘트로 보호 경로를 열 수 있어 제거했다(RPL-533 R5).
const PT = "server/test/oauth-live.test.mjs"; // 키워드(auth)에만 걸리는 테스트 파일
const DISPLAY = "server/oauth/disconnect-page.mjs";
{
  assert.equal(verdict(guard(hook(), D({ files: [PT], comments: [] }))), "deny");
  ok("인증 키워드 테스트 파일은 검수 기록이 없으면 deny(확인 카드 조건 미달)");
}
{
  // 수정 전 기대는 "pass"였다. 수정 전 코드에서 이 입력은 검수 기록만으로 통과했다(허가 근거가 코멘트 한 줄이었다).
  assert.equal(verdict(guard(hook(), D({ files: [PT] }))), "ask");
  ok("server/test 만 바꾼 PR + 신뢰 작성자 MERGE_READY 코멘트 → 허용이 아니라 확인 카드(ask)");
}
{
  assert.equal(verdict(guard(hook(), D({ files: [DISPLAY] }))), "ask");
  ok("표시 전용 disconnect-page 도 검수 기록이 있어도 Owner 확인 카드(ask)");
}
{
  // 코멘트(검수 기록)만으로 보호 경로가 통과(pass·allow)되는 입력이 없다.
  for (const f of [PT, DISPLAY, "server/oauth/user-guide.mjs", "server/test/auth-other.test.mjs", PROT]) {
    assert.equal(verdict(guard(hook(), D({ files: [f], comments: [REC] }))), "ask", f);
  }
  ok("검수 기록(MERGE_READY)만으로는 보호 경로가 pass·allow 되지 않는다(모두 ask)");
}
{
  assert.equal(verdict(guard(hook(), D({ files: ["server/oauth/handler.mjs"] }))), "ask");
  ok("server/oauth 의 나머지(실제 인증 경계)는 Owner 카드 대상(ask)");
}
{
  // 상태 확인: 삭제·이름 변경된 테스트 파일은 Owner 로 되돌린다(RPL-533 #644 6).
  assert.equal(verdict(guard(hook(), D({ files: [PT], fileRecs: [{ filename: PT, status: "removed" }] }))), "ask");
  ok("server/test 파일이 삭제되면 Owner 카드(ask)");
  assert.equal(verdict(guard(hook(), D({ files: [PT], fileRecs: [{ filename: PT, status: "renamed", previous_filename: "server/test/old.mjs" }] }))), "ask");
  ok("server/test 파일이 이름 변경되면 Owner 카드(ask)");
  assert.equal(verdict(guard(hook(), D({ files: [PT], fileRecs: [] }))), "ask");
  ok("파일 상태를 못 읽으면 Owner 카드(ask, fail-closed)");
}
{
  // 검사 workflow 는 하향 대상이 아니다(RPL-533 #644 2): 위험 표현이 없어도 Owner 카드.
  const wf = ".github/workflows/rpl95-user-local-state.yml";
  assert.equal(verdict(guard(hook(), D({ files: [wf], comments: [REC] }))), "ask");
  ok("검사 전용 workflow 는 위험 표현 없이도 Owner 카드(ask, 정책 하향 없음)");
  const sneakyWf = { ...policy.delta, review_required_paths: [{ path: wf, class: "x", basis: "x" }, { path: ".github/**", class: "x", basis: "x" }] };
  const d = D({ files: [wf] });
  d.delta = sneakyWf;
  assert.equal(verdict(guard(hook(), d)), "ask", "정책에 workflow 를 넣어도 ask");
  ok("정책에 workflow 와 .github/** 를 넣어도 ask(코드 고정 거부)");
}
{
  // 정책에 넓은 항목(예전 하향 키 review_required_paths)을 넣어도 무시되고 Owner 확인은 그대로다(RPL-533 #644 4, R5).
  const wide = { ...policy.delta, review_required_paths: [{ path: "**", class: "x", basis: "x" }] };
  for (const f of ["scripts/lib/gh-merge-allow.mjs", "scripts/lib/gh-api-read-allow.mjs", "server/src/auth.mjs", "db/migration/1.sql", PROT, "config/review-policy.json"]) {
    const d = D({ files: [f], comments: [REC] });
    d.delta = wide;
    assert.equal(verdict(guard(hook(), d)), "ask", f);
  }
  ok("정책에 ** 를 넣어도 gh-merge-allow·gh-api-read-allow·server/src/auth·db/migration·가드·설정은 ask");
}
{
  const r = "scripts/fixtures/git-rules-section.snapshot.md";
  assert.equal(verdict(guard(hook(), D({ files: [r], comments: [REC] }))), "ask");
  ok("보호 규칙 파일은 정책 목록과 무관하게 Owner 카드(ask)");
}
{
  const sneaky = { ...policy.delta, review_required_paths: [{ path: "scripts/**", class: "x", basis: "x" }, { path: "server/**", class: "x", basis: "x" }, { path: "config/**", class: "x", basis: "x" }] };
  const d = D({ files: [PROT, "config/review-policy.json", "server/oauth/handler.mjs"], comments: [REC] });
  d.delta = sneaky;
  assert.equal(verdict(guard(hook(), d)), "ask", "내려가지 않으면 Owner 카드(ask)가 남는다");
  ok("정책에 넓은 glob 을 넣어도 가드·설정·server/oauth 는 내려가지 않는다(코드 거부 목록)");
}
{
  assert.equal(verdict(guard(hook(), D({ files: [PT, PROT], comments: [REC] }))), "ask");
  ok("검수 필수 파일과 Owner 확인 파일이 섞이면 Owner 카드(ask)");
}
{
  const v = verify({ facts: facts([PT]), branchPolicy: file, listComments: () => [], listFiles: () => [{ filename: PT, status: "modified" }] });
  assert.equal(v.ok, false, "pr-finish 경로도 검수 필수 파일은 검수 기록을 요구");
  ok("verifyMergeBoundary 도 보호 경로를 검수 기록만으로 통과시키지 않는다(Owner 확인 거부 코드)");
}

// ── C. 확인 카드 문구와 거부 사유(RPL-533 #644 10)
{
  const reason = guard(hook(), D()).hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes("확인 시각(UTC)"), "확인 시각을 적는다");
  assert.ok(reason.includes("이 시각 이후의 검수·체크 철회는 반영되지 않습니다"), "철회 한계를 적는다");
  assert.ok(reason.includes("조직 구성원·협업자"), "검수 확인은 사실만 적는다");
  assert.ok(!reason.includes("검수 확인됨"), "과한 표현을 쓰지 않는다");
  ok("확인 카드: 확인 시각·철회 한계·사실 중심 검수 문구");
}
{
  const h = hook({ mode: "bypassPermissions" });
  const reason = guard(h, D()).hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes("권한 모드가 bypassPermissions"), reason);
  const a = guard(hook({ agent: true }), D()).hookSpecificOutput.permissionDecisionReason;
  assert.ok(a.includes("하위 에이전트 요청이어서"), a);
  ok("거부 문구에 확인 창을 띄우지 않은 이유(모드·하위 에이전트)를 적는다");
}
{
  const reason = guard(hook(), D({ comments: [] })).hookSpecificOutput.permissionDecisionReason;
  assert.ok(reason.includes("보호 경로 PR은"), reason);
  assert.ok(!reason.includes("required 저장소는"), "advisory 저장소의 보호 경로 거부 문구가 required 저장소 문구를 쓰지 않는다");
  ok("advisory 저장소의 보호 경로 검수 기록 없음 거부 문구는 사실에 맞는다");
}

console.log(`all ${n} groups passed`);
