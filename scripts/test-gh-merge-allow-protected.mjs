#!/usr/bin/env node
// RPL-533 (#644 1d): 병합 자동 허용(gh-merge-allow)은 보호 경로가 있거나 파일 목록을 끝까지 못 읽으면 허용하지 않는다(무출력).
// 네트워크에 닿지 않는다. PR 상세·파일 목록·정책은 모두 주입한다.
import assert from "node:assert/strict";
import { DEFAULT_POLICY_PATH, loadDeltaPolicy } from "./lib/merge-boundary.mjs";
import { decideRebaseMerge, rebaseMergeAllowOutput } from "./lib/gh-merge-allow.mjs";

const SHA = "a".repeat(40);
const CMD = `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/319/merge -f merge_method=rebase -f sha=${SHA}`;
const delta = loadDeltaPolicy(DEFAULT_POLICY_PATH, { trust: "file" }).delta;
const fetchPull = () => ({ head: { sha: SHA }, base: { ref: "dev" } });
const opts = (files, extra = {}) => ({ fetchPull, integrationBases: ["dev"], loadPolicy: () => ({ delta }), fetchFiles: () => files, ...extra });
const hook = { tool_name: "Bash", tool_input: { command: CMD } };
let n = 0;
const ok = (name) => { n++; console.log(`ok - ${name}`); };

assert.deepEqual(decideRebaseMerge(CMD, opts([{ filename: "docs/context/x.md" }])), { pr: 319, sha: SHA });
assert.equal(rebaseMergeAllowOutput(hook, opts([{ filename: "docs/context/x.md" }]))?.hookSpecificOutput.permissionDecision, "allow");
ok("일반 문서 PR 은 기존처럼 자동 허용");

for (const f of [
  [{ filename: "scripts/lib/merge-boundary-guard.mjs" }],
  [{ filename: "scripts/lib/jira-tracking-guard.mjs" }],
  [{ filename: "server/test/oauth-live.test.mjs" }],
  [{ filename: "docs/x.md" }, { filename: "config/review-policy.json" }],
  [{ filename: "docs/new-name.md", previous_filename: "scripts/lib/merge-boundary.mjs" }],
]) {
  assert.equal(decideRebaseMerge(CMD, opts(f)), null, JSON.stringify(f));
  assert.equal(rebaseMergeAllowOutput(hook, opts(f)), null, JSON.stringify(f));
}
ok("보호 경로(이름 변경 전 경로 포함)가 있으면 자동 허용하지 않는다(무출력)");

assert.equal(decideRebaseMerge(CMD, opts(null, { fetchFiles: () => { throw new Error("timeout"); } })), null);
assert.equal(decideRebaseMerge(CMD, opts([])), null);
assert.equal(decideRebaseMerge(CMD, opts(Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` })))), null);
assert.equal(decideRebaseMerge(CMD, opts([{ status: "modified" }])), null);
ok("파일 목록을 못 읽거나, 비었거나, 100개 이상이거나, 이름이 없으면 자동 허용하지 않는다");

console.log(`all ${n} groups passed`);
