#!/usr/bin/env node
// RPL-533 (#644 9번): 따옴표 밖 주석 문자 '#'와 따옴표 안 줄바꿈을 판정 불가로 처리하는지 확인한다.
// 주석 뒤에 숨긴 따옴표가 줄바꿈과 다음 줄 명령을 한 토큰으로 삼켜 자동 허용되던 문제의 회귀 테스트.
// 세 곳을 본다: gh api 읽기 자동 허용(decideGhApiRead), 병합 자동 허용(decideRebaseMerge), 병합 경계 가드(evaluateMergeBoundaryGuard).
import assert from "node:assert/strict";
import { decideGhApiRead, tokenizeShellWords } from "./lib/gh-api-read-allow.mjs";
import { decideRebaseMerge } from "./lib/gh-merge-allow.mjs";
import { evaluateMergeBoundaryGuard } from "./lib/merge-boundary-guard.mjs";

const SHA = "a".repeat(40);
const TRICK = "gh api repos/o/r -q #'\necho MARK_RAN\n#'";
const MERGE_TRICK = `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/7/merge -f merge_method=rebase -f sha=${SHA} #'\necho MARK_RAN\n#'`;
const INNER_NEWLINE = "gh api repos/o/r -q 'a\necho MARK_RAN'";
let n = 0;
const ok = (name) => { n++; console.log(`ok - ${name}`); };

// 1. 읽기 자동 허용: 주석 트릭과 따옴표 안 줄바꿈은 판정 불가(null)
assert.equal(decideGhApiRead(TRICK), null, "따옴표 밖 # 은 판정 불가");
assert.equal(decideGhApiRead(INNER_NEWLINE), null, "따옴표 안 줄바꿈은 판정 불가");
assert.equal(tokenizeShellWords("a #b"), null, "따옴표 밖 # 토큰화 거부");
assert.deepEqual(tokenizeShellWords("gh api repos/o/r"), ["gh", "api", "repos/o/r"], "일반 명령은 그대로 토큰화");
ok("gh api 읽기 판정: 따옴표 밖 # 과 따옴표 안 줄바꿈은 null, 일반 명령은 토큰화 유지");

// 2. 병합 자동 허용: 같은 입력은 허용하지 않는다(null)
const fetchPull = () => ({ head: { sha: SHA }, base: { ref: "dev" } });
assert.equal(decideRebaseMerge(MERGE_TRICK, { fetchPull, integrationBases: ["dev"], fetchFiles: () => [] }), null);
ok("병합 자동 허용: 주석 트릭이 섞인 표준형 명령은 허용하지 않는다");

// 3. 병합 경계 가드: 같은 입력은 deny(또는 판정 불가 deny)여야 한다. ask 나 통과(null)는 안 된다.
const hook = { tool_name: "Bash", tool_input: { command: MERGE_TRICK }, cwd: "/nonexistent", permission_mode: "default" };
const r = evaluateMergeBoundaryGuard(hook, {}, { branchPolicy: undefined });
assert.ok(r !== null, "가드가 판정을 내야 한다");
assert.equal(r.hookSpecificOutput.permissionDecision, "deny");
ok("병합 경계 가드: 주석 트릭이 섞인 병합 명령은 deny");

console.log(`all ${n} groups passed`);
