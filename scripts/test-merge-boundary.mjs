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
import { DEFAULT_POLICY_PATH, loadBranchPolicy, loadDeltaPolicy, prMergeFacts, pureSyncVerdict, verifyMergeBoundary } from "./lib/merge-boundary.mjs";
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
const verify = (o) => verifyMergeBoundary({ repo: REPO, pr: PR, sha: HEAD, base: "dev", baseSha: BASE_SHA, policy, cwd: "/nonexistent", listChecks: () => GREEN, ...o });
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
// RPL-629: 가드가 통합 브랜치 대상에서도 체크를 읽으므로 체크 사실을 주입한다(기대값은 그대로).
const GREEN = { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success" }] };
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
  const guard = (method, deps) => evaluateMergeBoundaryGuard(hook(method), {}, { branchPolicy: bp, delta: policy.delta, resolveBaseSha: () => BASE_SHA, listChecks: () => GREEN, ...deps });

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

// 6. RPL-612: main 브랜치가 없는 저장소. gh 대역으로 실제 읽기 경로 두 곳(훅의 동시 읽기, pr-finish 의 순차 읽기)을 지난다.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl612-main-absent-"));
  fs.writeFileSync(path.join(tmp, "gh"), `#!/usr/bin/env node
const s = JSON.parse(process.env.STUB);
const ep = process.argv[3] ?? "";
const bail = (body) => { process.stdout.write(body); process.exit(1); };
const MAIN = { ref: "refs/heads/main", object: { type: "commit", sha: s.mainSha } };
const SIBLING = { ref: "refs/heads/main-x", object: { type: "commit", sha: s.mainSha } };
const lists = { present: [MAIN], withSibling: [MAIN, SIBLING], absent: [], siblingOnly: [SIBLING], badSha: [{ ref: "refs/heads/main", object: {} }], notList: {}, nullItem: [null] };
if (ep.includes("/git/")) {
  if (s.main.startsWith("http")) bail(JSON.stringify({ status: s.main.slice(4) }));
  if (s.main === "network") process.exit(1);
  if (s.main === "timeout") { setTimeout(() => {}, 60000); return; }
  if (ep.endsWith("/git/ref/heads/main")) {
    if (s.main === "present" || s.main === "withSibling") process.stdout.write(s.mainSha + "\\n");
    else bail(JSON.stringify({ message: "Not Found", status: "404" }));
  } else if (ep.endsWith("/git/matching-refs/heads/main")) {
    process.stdout.write(s.main === "broken" ? "[{" : s.main === "empty" ? "" : JSON.stringify(lists[s.main]));
  } else process.exit(1);
  return;
}
const repo = { full_name: "${REPO}" };
if (ep.includes("/compare/")) process.stdout.write("ahead\\n");
else if (ep.endsWith("/pulls/${PR}/files")) process.stdout.write(s.file + "\\t\\n");
else if (ep.endsWith("/pulls/${PR}")) process.stdout.write(JSON.stringify({ state: "open", title: "t", user: { login: "${AUTHOR}" }, mergeable: true, mergeable_state: "clean",
  changed_files: 1, base: { ref: s.base, sha: "${BASE_SHA}", repo }, head: { ref: s.headRef, sha: s.headSha, repo } }));
else if (ep.includes("/comments")) process.stdout.write("[]");
else if (ep.includes("/check-runs")) process.stdout.write(JSON.stringify({ total_count: 0, check_runs: [] }));
else process.exit(1);
`, { mode: 0o755 });
  const envFor = (s) => ({ ...process.env, PATH: `${tmp}:${process.env.PATH}`, STUB: JSON.stringify({ main: "present", mainSha: BASE_SHA, file: DOC_FILES[0], base: "dev", headRef: "feat/x", headSha: HEAD, ...s }) });
  const hook = (method) => ({ tool_name: "Bash", cwd: tmp, tool_input: { command: `gh api -X PUT repos/${REPO}/pulls/${PR}/merge -f merge_method=${method} -f sha=${HEAD}` } });
  const guard = (s, { method = "rebase", mode = "advisory" } = {}) =>
    evaluateMergeBoundaryGuard(hook(method), envFor(s), { branchPolicy: withReview(mode), delta: policy.delta })?.hookSpecificOutput ?? null;
  const seq = (s) => prMergeFacts(REPO, PR, tmp, envFor(s));
  // 한 경우가 실패해도 나머지를 끝까지 확인하고 마지막에 한 번에 알린다(수정 전/후 비교용).
  const failures = [];
  const check = (name, fn) => {
    try { fn(); ok(name); } catch (e) { failures.push(name); console.log(`not ok - ${name}: ${String(e.message).split("\n")[0]}`); }
  };
  const denied = (out, re) => {
    assert.equal(out?.permissionDecision, "deny");
    assert.match(out.permissionDecisionReason, re);
  };

  check("main 없음: 훅은 정상 rebase 병합을 통과시킨다", () => assert.equal(guard({ main: "absent" }), null));
  check("main 없음: 순차 읽기(pr-finish)는 mainTipSha=null 로 PR 사실을 준다", () => {
    const f = seq({ main: "absent" });
    assert.equal(f?.headSha, HEAD);
    assert.equal(f.mainTipSha, null);
  });
  for (const main of ["present", "withSibling"]) {
    check(`main 있음(${main}): rebase 통과, 순차 읽기는 main 끝 SHA 를 준다`, () => {
      assert.equal(guard({ main }), null);
      assert.equal(seq({ main })?.mainTipSha, BASE_SHA);
    });
  }
  check("main 있음: head 가 main 끝인 순수 동기화 merge 는 통과한다", () => assert.equal(guard({ mainSha: HEAD, headRef: "main" }, { method: "merge" }), null));
  check("main 있음: head 가 main 끝이 아닌 merge 는 거부한다", () => denied(guard({ headRef: "main" }, { method: "merge" }), /main의 현재 끝이 아님/));

  for (const main of ["http401", "http403", "http404", "http500", "http503", "network", "timeout", "broken", "empty", "notList", "nullItem", "badSha", "siblingOnly"]) {
    check(`main 조회가 확정되지 않으면(${main}) 두 경로 모두 거부한다`, () => {
      assert.equal(seq({ main }), null);
      denied(guard({ main }), /GitHub 조회 실패/);
    });
  }

  check("main 없음: head 이름이 main 이어도 merge commit 은 거부한다", () => denied(guard({ main: "absent", headRef: "main" }, { method: "merge" }), /main 브랜치 없음 포함/));
  check("main 없음: null·빈 SHA 끼리 같다고 순수 동기화로 통과하지 않는다", () => {
    const f = { state: "open", baseRepo: REPO, headRepo: REPO, headRef: "main", baseRef: "dev", mergeable: true, mergeableState: "clean", compareStatus: "ahead", files: DOC_FILES };
    const v = (tip, sha) => pureSyncVerdict({ repo: REPO, sha, base: "dev", facts: { ...f, headSha: sha, mainTipSha: tip }, delta: policy.delta });
    for (const [tip, sha] of [[null, null], [undefined, undefined], ["", ""], [null, HEAD], [undefined, HEAD]]) assert.equal(v(tip, sha).ok, false);
    assert.equal(v(HEAD, HEAD).ok, true);
  });
  check("main 없음: base 가 main 인 승격은 거부한다", () => denied(guard({ main: "absent", base: "main" }), /Owner 확인 대상/));
  check("main 없음: 보호 경로는 거부한다", () => denied(guard({ main: "absent", file: PROTECTED }), /Owner 확인 경로\(scripts\/lib\/jira-tracking-guard\.mjs\)가 바뀌었지만/));
  check("main 없음: HEAD 불일치는 거부한다", () => denied(guard({ main: "absent", headSha: OLD }), /HEAD 가 바뀌었습니다/));
  check("main 없음: 검수 필수 저장소에 기록이 없으면 거부한다", () => denied(guard({ main: "absent" }, { mode: "required" }), /검수 기록이 없습니다/));

  fs.rmSync(tmp, { recursive: true, force: true });
  assert.deepEqual(failures, [], `RPL-612 실패 ${failures.length}건`);
}


// 7. RPL-401: 선택 검사 목록(owner_ask_optional_checks)의 형식. 깨지면 목록 전체를 버리고 정책 경고를 낸다.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl401-optional-"));
  const raw = JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, "utf8"));
  const E = { name: "sample-optional", basis: "근거", applies_from: "2026-01-10T00:00:00Z" };
  const load = (value) => {
    const p = path.join(tmp, "policy.json");
    const next = { ...raw, owner_ask_optional_checks: value };
    if (value === undefined) delete next.owner_ask_optional_checks;
    fs.writeFileSync(p, JSON.stringify(next));
    return loadBranchPolicy(p, { trust: "file" });
  };
  const entries = (bp, repo = REPO) => bp.optionalChecks?.repos?.[repo];
  const failures = [];
  const check = (name, fn) => {
    try { fn(); ok(name); } catch (e) { failures.push(name); console.log(`not ok - ${name}: ${String(e.message).split("\n")[0]}`); }
  };
  check("선택 검사: 저장소의 실제 정책은 빈 목록이고 경고가 없다", () => {
    assert.deepEqual(raw.owner_ask_optional_checks, { repos: {} });
    assert.deepEqual(file.optionalChecks, { repos: {} });
    assert.deepEqual(file.warnings, []);
  });
  check("선택 검사: 키가 없으면 빈 목록(경고 없음)", () => {
    const bp = load(undefined);
    assert.deepEqual(bp.optionalChecks, { repos: {} });
    assert.deepEqual(bp.warnings, []);
  });
  check("선택 검사: 올바른 항목은 그 저장소에만 읽힌다", () => {
    const bp = load({ repos: { [REPO]: [E] } });
    assert.deepEqual(bp.warnings, []);
    assert.deepEqual(entries(bp), [{ name: E.name, basis: E.basis, appliesFrom: E.applies_from }]);
    assert.equal(entries(bp, "ranikun-labs/other"), undefined);
  });
  const one = (over) => ({ repos: { [REPO]: [{ ...E, ...over }] } });
  const bad = {
    "null": null, "배열": [], "repos 없음": {}, "모르는 키": { repos: {}, x: 1 }, "repos 배열": { repos: [] }, "목록이 객체": { repos: { [REPO]: {} } }, "저장소 이름 오류": { repos: { bad: [E] } },
    "이름 없음": one({ name: "" }), "근거 없음": one({ basis: " " }), "근거 키 없음": { repos: { [REPO]: [{ name: E.name, applies_from: E.applies_from }] } },
    "시각 없음": { repos: { [REPO]: [{ name: E.name, basis: E.basis }] } }, "시각 형식 오류": one({ applies_from: "2026-01-10" }), "없는 날짜": one({ applies_from: "2026-02-30T00:00:00Z" }), "시간대 표기": one({ applies_from: "2026-01-10T00:00:00+09:00" }),
    "항목의 모르는 키": one({ extra: 1 }), "문자열 항목": { repos: { [REPO]: ["sample-optional"] } }, "와일드카드": one({ name: "sample-*" }), "앞뒤 공백": one({ name: " sample" }), "제어 문자": one({ name: "a\nb" }), "긴 이름": one({ name: "a".repeat(101) }),
    "중복": { repos: { [REPO]: [E, E] } }, "한 저장소만 깨짐": { repos: { [REPO]: [E], "ranikun-labs/other": [{}] } },
  };
  for (const [name, value] of Object.entries(bad)) {
    check(`선택 검사 형식 오류(${name}): 목록 전체를 버리고 경고`, () => {
      const bp = load(value);
      assert.deepEqual(bp.optionalChecks, { repos: {} });
      assert.ok(bp.warnings.some((w) => w.startsWith("owner_ask_optional_checks:")), JSON.stringify(bp.warnings));
    });
  }
  check("선택 검사: 안전·승인·규칙·보안·권한·비밀값·마이그레이션 검사와 알려진 필수 체크는 등록할 수 없다", () => {
    for (const name of ["rules-snapshot-owner-approval", "rules-snapshot-owner-approval-pr", "validate-source", "All scripts/test-* on Node 22", "Security scan", "auth-tests", "permission-check", "secret-scan", "db-migration", "Agent Manifest Guard", "CodeQL"]) {
      const bp = load(one({ name }));
      assert.deepEqual(bp.optionalChecks, { repos: {} }, name);
      assert.equal(bp.warnings.length, 1, name);
    }
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.deepEqual(failures, [], `RPL-401 정책 형식 실패 ${failures.length}건`);
}

console.log(`test-merge-boundary: ${n} checks passed`);
