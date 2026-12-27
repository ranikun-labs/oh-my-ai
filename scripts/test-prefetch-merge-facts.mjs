#!/usr/bin/env node
// RPL-533 Delta N-3: PR 사실 읽기는 자식 프로세스에서 동시에 수행하고, 필수 항목이 하나라도 실패하면 null(거부)이다.
// gh 대역(node 스크립트)이 엔드포인트별 응답을 돌려준다. 네트워크에 닿지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = pathToFileURL(path.join(HERE, "lib", "merge-boundary.mjs")).href;
const REPO = "ranikun-labs/oh-my-ai";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rpl533-prefetch-"));
const stubDir = path.join(tmp, "bin");
fs.mkdirSync(stubDir);
const STUB = `#!/usr/bin/env node
const ep = process.argv[3] ?? "";
const fail = process.env.STUB_FAIL_COMPARE === "1";
const detail = { state: "open", title: "t", user: { login: "x" }, mergeable: true, mergeable_state: "clean", changed_files: 1,
  base: { ref: "dev", sha: "${BASE}", repo: { full_name: "${REPO}" } }, head: { ref: "feat/x", sha: "${HEAD}", repo: { full_name: "${REPO}" } } };
let out;
if (ep.includes("/compare/")) { if (fail) process.exit(1); out = "ahead\\n"; }
else if (ep.endsWith("/git/matching-refs/heads/main")) out = JSON.stringify([{ ref: "refs/heads/main", object: { type: "commit", sha: "${BASE}" } }]);
else if (ep.endsWith("/pulls/644/files")) out = "docs/a.md\\t\\n";
else if (ep.endsWith("/pulls/644")) out = JSON.stringify(detail);
else if (ep.includes("/issues/644/comments")) out = "[]";
else if (ep.includes("/check-runs")) out = JSON.stringify({ total_count: 0, check_runs: [] });
else process.exit(1);
process.stdout.write(out);
`;
fs.writeFileSync(path.join(stubDir, "gh"), STUB, { mode: 0o755 });
const env = { ...process.env, PATH: `${stubDir}:${process.env.PATH}` };

// 자식 프로세스에서 4.2초 뒤에 읽는다(예산을 켜지 않은 상태, pr-finish 와 같은 조건).
const code = (extraEnv) => `
  const m = await import(${JSON.stringify(LIB)});
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4200);
  const r = m.prefetchMergeFacts(${JSON.stringify(REPO)}, 644, ${JSON.stringify(HEAD)}, process.cwd(), process.env);
  console.log(JSON.stringify(r === null ? null : { headSha: r.facts.headSha, baseRef: r.facts.baseRef, files: r.facts.files.length, comments: r.comments, checksType: typeof r.checks }));
`;
const run = (extraEnv) => spawnSync(process.execPath, ["--input-type=module", "-e", code()], { cwd: tmp, encoding: "utf8", env: { ...env, ...extraEnv }, timeout: 30000 });

const ok = run({});
assert.equal(ok.status, 0, ok.stderr);
const got = JSON.parse(ok.stdout.trim());
assert.deepEqual(got, { headSha: HEAD, baseRef: "dev", files: 1, comments: [], checksType: "object" }, "4초 뒤에도 자식 읽기가 PR 사실·코멘트·체크를 돌려줘야 한다");
console.log("ok - 예산을 켜지 않은 프로세스에서 4초 뒤에도 PR 사실 동시 읽기가 값을 돌려준다");

const bad = run({ STUB_FAIL_COMPARE: "1" });
assert.equal(bad.status, 0, bad.stderr);
assert.equal(bad.stdout.trim(), "null", "필수 항목(비교) 실패는 null(거부)이어야 한다");
console.log("ok - 필수 읽기(비교) 하나가 실패하면 사실을 주지 않는다(null)");

// RPL-401: 훅과 같은 조건(예산 켬, 자식 프로세스 읽기)으로 가드 전체를 돌린다. 등록된 선택 검사가 취소된 보호 경로 PR.
{
  const GUARD = pathToFileURL(path.join(HERE, "lib", "merge-boundary-guard.mjs")).href;
  const OPT = "sample-optional";
  fs.writeFileSync(path.join(stubDir, "gh"), `#!/usr/bin/env node
const ep = process.argv[3] ?? "";
const mode = process.env.STUB_EXTRA;
const repo = { full_name: "${REPO}" };
const run = (id, name, conclusion) => ({ id, name, status: "completed", conclusion, app: { slug: "github-actions", id: 15368 } });
const list = (runs) => JSON.stringify({ total_count: runs.length, check_runs: runs });
const latest = [run(1, "req-a", "success"), run(3, "${OPT}", "cancelled")];
const put = (v) => process.stdout.write(v);
if (ep.includes("/rules/branches/") || ep.includes("filter=all")) {
  if (mode === "slow") { setTimeout(() => {}, 60000); return; }
  if (ep.includes("filter=all")) put(list(mode === "hidden" ? [...latest, run(2, "${OPT}", "failure")] : latest));
  else put(JSON.stringify([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "req-a" }] } }]));
}
else if (ep.includes("/compare/")) put("ahead\\n");
else if (ep.includes("/git/matching-refs/")) put("[]");
else if (ep.endsWith("/files")) put("scripts/lib/jira-tracking-guard.mjs\\t\\n");
else if (ep.includes("/comments")) put(JSON.stringify([{ author_association: "MEMBER", body: "Review: MERGE_READY\\nHEAD: ${HEAD}\\nWriter: a\\nReviewer: b" }]));
else if (ep.includes("/check-runs")) put(list(latest));
else put(JSON.stringify({ state: "open", title: "t", created_at: "2026-01-11T00:00:00Z", user: { login: "x" }, mergeable: true, mergeable_state: "clean", changed_files: 1,
  base: { ref: "dev", sha: "${BASE}", repo }, head: { ref: "feat/x", sha: "${HEAD}", repo } }));
`, { mode: 0o755 });
  const src = `
  const m = await import(${JSON.stringify(LIB)});
  const g = await import(${JSON.stringify(GUARD)});
  m.enableHookBudget();
  const bp = { ...m.loadBranchPolicy(m.DEFAULT_POLICY_PATH, { trust: "file" }), optionalChecks: { repos: { ${JSON.stringify(REPO)}: [{ name: "${OPT}", basis: "근거", appliesFrom: "2026-01-10T00:00:00Z" }] } } };
  const input = { tool_name: "Bash", permission_mode: "default", cwd: process.cwd(), tool_input: { command: "gh api -X PUT repos/${REPO}/pulls/644/merge -f merge_method=rebase -f sha=${HEAD}" } };
  const out = g.evaluateMergeBoundaryGuard(input, process.env, { branchPolicy: bp, delta: m.loadDeltaPolicy(m.DEFAULT_POLICY_PATH, { trust: "file" }).delta, policyLandedAt: () => Date.parse("2026-01-09T00:00:00Z") });
  console.log(JSON.stringify({ d: out?.hookSpecificOutput.permissionDecision ?? "pass", why: out?.hookSpecificOutput.permissionDecisionReason ?? "", ms: Math.round(process.uptime() * 1000) }));
`;
  const hookRun = (mode) => {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { cwd: tmp, encoding: "utf8", env: { ...env, STUB_EXTRA: mode }, timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim());
  };
  const failures = [];
  const check = (name, fn) => {
    try { fn(); console.log(`ok - ${name}`); } catch (e) { failures.push(name); console.log(`not ok - ${name}: ${String(e.message).split("\n")[0]}`); }
  };
  check("실제 읽기 경로에서도 등록된 선택 검사의 취소만 남으면 확인 창을 낸다", () => {
    const r = hookRun("ok");
    assert.equal(r.d, "ask", r.why);
    assert.ok(r.why.includes(`통과하지 않은 선택 검사: ${OPT}(취소 또는 시간 초과)`), r.why);
  });
  check("재실행 뒤 취소로 가려진 이전 실패는 deny", () => {
    const r = hookRun("hidden");
    assert.equal(r.d, "deny");
    assert.match(r.why, /이전 시도/);
  });
  check("추가 조회가 끝나지 않아도 훅은 4초 안에 체크 사유로 deny 한다", () => {
    const r = hookRun("slow");
    assert.equal(r.d, "deny");
    assert.match(r.why, /필수 체크 목록을 확인하지 못했습니다/);
    assert.ok(r.ms < 4000, `${r.ms}ms`);
  });
  // 정책 파일 이력: 다른 파일의 커밋은 무시하고, merge commit 으로 들어온 변경은 들어온 시각으로 센다.
  const lib = await import(LIB);
  check("정책 적용 시각은 정책 파일이 신뢰 기준에 들어온 시각이다", () => {
    const repoDir = path.join(tmp, "hist");
    fs.mkdirSync(repoDir);
    const git = (date, ...args) => {
      const r = spawnSync("git", ["-C", repoDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: "1000000000 +0000", GIT_COMMITTER_DATE: `${date} +0000` } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const commit = (date, name, text) => { fs.writeFileSync(path.join(repoDir, name), text); git(date, "add", name); git(date, "commit", "-qm", name); };
    const at = () => lib.policyLandedAtMs({ top: repoDir, rel: "p.json", sha: git(1700000000, "rev-parse", "HEAD") });
    git(1700000000, "init", "-q", "-b", "dev");
    commit(1700000000, "p.json", "1");
    commit(1700000100, "other", "1");
    assert.equal(at(), 1700000000000);
    git(1700000000, "checkout", "-qb", "side");
    commit(1700000200, "p.json", "2");
    git(1700000000, "checkout", "-q", "dev");
    commit(1700000300, "other", "2");
    git(1700000400, "merge", "-q", "--no-ff", "-m", "m", "side");
    assert.equal(at(), 1700000400000);
    assert.equal(lib.policyLandedAtMs({ top: repoDir, rel: "none.json", sha: git(1700000000, "rev-parse", "HEAD") }), null);
    assert.equal(lib.policyLandedAtMs({ top: path.join(tmp, "absent"), rel: "p.json", sha: BASE }), null);
    assert.equal(lib.policyLandedAtMs(null), null);
  });
  assert.deepEqual(failures, [], `RPL-401 가드 전체 경로 실패 ${failures.length}건`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("all 6 groups passed");
