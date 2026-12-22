#!/usr/bin/env node
// RPL-332 fixtures: rebase 병합 자동 허용 판정(정확 형태 + PR head/base 확인)과 훅 CLI 출력.
// 네트워크를 쓰지 않는다. fetch는 주입하고, CLI 테스트는 fetch 전에 거부되는 형태만 쓴다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const PLAIN_FILES = [{ filename: "docs/context/x.md", status: "modified" }];
import { classifyRebaseMerge, decideRebaseMerge, rebaseMergeAllowOutput } from "./lib/gh-merge-allow.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const hookPath = path.join(here, "gh-merge-allow-hook.mjs");

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
const cmd = (n = 319, sha = SHA) =>
  `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/${n}/merge -f merge_method=rebase -f sha=${sha}`;

// fetch 주입: 호출 횟수와 인자를 기록한다.
function fakeFetch(pull) {
  const calls = [];
  const fn = (pr) => {
    calls.push(pr);
    if (pull instanceof Error) throw pull;
    return typeof pull === "function" ? pull(pr) : pull;
  };
  return { fn, calls };
}
const goodPull = { head: { sha: SHA }, base: { ref: "master" } };

let failed = 0;
const ok = (name, fn) => {
  try { fn(); console.log(`PASS ${name}`); } catch (e) { failed += 1; console.log(`FAIL ${name}\n  ${e.message}`); }
};

// 1. 정확한 형태 + head 일치 + base master → 허용
ok("allow: exact form with matching head and base master", () => {
  const f = fakeFetch(goodPull);
  const d = decideRebaseMerge(cmd(), { fetchPull: f.fn, fetchFiles: () => PLAIN_FILES });
  assert.deepEqual(d, { pr: 319, sha: SHA });
  assert.deepEqual(f.calls, [319]);
  const out = rebaseMergeAllowOutput({ tool_name: "Bash", tool_input: { command: cmd() } }, { fetchPull: f.fn, fetchFiles: () => PLAIN_FILES });
  assert.equal(out.hookSpecificOutput.permissionDecision, "allow");
});

// 2. 형태 위반: fetch 전에 거부되어야 한다(네트워크 호출 0회).
const shapeDeny = {
  "extra -f merge_method=merge after sha": `${cmd()} -f merge_method=merge`,
  "extra --hostname x": `${cmd()} --hostname x`,
  "path traversal pulls/1/../../x/pulls/2/merge": `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/1/../../x/pulls/2/merge -f merge_method=rebase -f sha=${SHA}`,
  "short sha (39 hex)": cmd(319, SHA.slice(1)),
  "uppercase sha": cmd(319, SHA.toUpperCase()),
  "&& echo hi": `${cmd()} && echo hi`,
  "; rm": `${cmd()}; rm -rf x`,
  "other repo": `gh api -X PUT repos/other/repo/pulls/319/merge -f merge_method=rebase -f sha=${SHA}`,
  "merge_method=squash": `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/319/merge -f merge_method=squash -f sha=${SHA}`,
  "quoted sha": `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/319/merge -f merge_method=rebase -f "sha=${SHA}"`,
  "pr number 7 digits": cmd(1234567),
  "extra token after tab (#)": `${cmd()}\t#`,
  "newline injection": `${cmd()}\nrm x`,
  "command substitution": `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/319/merge -f merge_method=rebase -f sha=$(whoami)`,
  "empty": "",
  "non-string": undefined,
};
for (const [name, c] of Object.entries(shapeDeny)) {
  ok(`deny(shape, no fetch): ${name}`, () => {
    const f = fakeFetch(goodPull);
    assert.equal(decideRebaseMerge(c, { fetchPull: f.fn }), null);
    assert.equal(f.calls.length, 0, "fetch must not run for a non-exact form");
    assert.equal(classifyRebaseMerge(c), null);
  });
}

// 3. 형태는 맞지만 PR 상태가 맞지 않거나 fetch가 실패 → null
ok("deny: head mismatch (PR head moved after review)", () => {
  const f = fakeFetch({ head: { sha: OTHER }, base: { ref: "master" } });
  assert.equal(decideRebaseMerge(cmd(), { fetchPull: f.fn, fetchFiles: () => PLAIN_FILES }), null);
  assert.deepEqual(f.calls, [319]);
});
// RPL-264: dev 는 rebase 자동 허용 대상이다(FAIL→PASS). 이전 master 전용 판정에서는 null 이었다.
ok("allow: base dev (RPL-264 통합 브랜치)", () => {
  // 기본 목록은 신뢰 기준 정책에서 읽는다(test-devmain-integration-policy.mjs 가 검사). 여기서는 목록을 주입해 판정만 본다.
  const f = fakeFetch({ head: { sha: SHA }, base: { ref: "dev" } });
  assert.deepEqual(decideRebaseMerge(cmd(), { fetchPull: f.fn, fetchFiles: () => PLAIN_FILES, integrationBases: ["master", "dev"] }), { pr: 319, sha: SHA });
});
// main 은 승격(merge commit) 경로라 rebase 자동 허용 대상이 아니다. Owner 확인을 유지한다.
ok("deny: base main (승격은 자동 허용 안 함)", () => {
  const f = fakeFetch({ head: { sha: SHA }, base: { ref: "main" } });
  assert.equal(decideRebaseMerge(cmd(), { fetchPull: f.fn, fetchFiles: () => PLAIN_FILES }), null);
});
ok("deny: base other branch (feature)", () => {
  const f = fakeFetch({ head: { sha: SHA }, base: { ref: "feat/x" } });
  assert.equal(decideRebaseMerge(cmd(), { fetchPull: f.fn, fetchFiles: () => PLAIN_FILES }), null);
});
ok("deny: base missing", () => {
  const f = fakeFetch({ head: { sha: SHA } });
  assert.equal(decideRebaseMerge(cmd(), { fetchPull: f.fn, fetchFiles: () => PLAIN_FILES }), null);
});
ok("deny: fetch throws (network / auth / timeout)", () => {
  const f = fakeFetch(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
  assert.equal(decideRebaseMerge(cmd(), { fetchPull: f.fn, fetchFiles: () => PLAIN_FILES }), null);
});
ok("deny: fetch returns null / non-object", () => {
  assert.equal(decideRebaseMerge(cmd(), { fetchPull: () => null }), null);
  assert.equal(decideRebaseMerge(cmd(), { fetchPull: () => "garbage" }), null);
});
ok("deny: head sha is not a string", () => {
  assert.equal(decideRebaseMerge(cmd(), { fetchPull: () => ({ head: { sha: 1 }, base: { ref: "master" } }) }), null);
});

// 4. 훅 입력 가드
ok("hook input: non-Bash tool is ignored", () => {
  assert.equal(rebaseMergeAllowOutput({ tool_name: "Read", tool_input: { command: cmd() } }, { fetchPull: fakeFetch(goodPull).fn }), null);
});
ok("hook input: null and missing command are ignored", () => {
  assert.equal(rebaseMergeAllowOutput(null), null);
  assert.equal(rebaseMergeAllowOutput({ tool_name: "Bash" }), null);
});

// 5. CLI: 형태 위반은 fetch 전에 끝나므로 네트워크 없이 무출력이어야 한다.
function runHook(stdin) {
  const r = spawnSync(process.execPath, [hookPath], { input: stdin, encoding: "utf8", timeout: 10000 });
  return { status: r.status, stdout: r.stdout };
}
for (const c of [`${cmd()} -f merge_method=merge`, `${cmd()} --hostname x`, "gh api -X PUT repos/o/r/pulls/1/merge"]) {
  const r = runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: c } }));
  assert.equal(r.status, 0, `exit 0 expected: ${c}`);
  assert.equal(r.stdout, "", `no output expected: ${c}`);
}
for (const broken of ["not json", "", "{"]) {
  const r = runHook(broken);
  assert.equal(r.status, 0, `broken stdin exit: ${broken}`);
  assert.equal(r.stdout, "", `broken stdin output: ${broken}`);
}

console.log(`test-gh-merge-allow: ${failed === 0 ? "ok" : `FAILED ${failed}`}`);
if (failed > 0) process.exit(1);
