#!/usr/bin/env node
// RPL-533 Delta N-5: 짧은 SHA 부정 기록과 전체 SHA 기록은 시간 순서로 판정한다. 나중에 온 기록이 이긴다.
import assert from "node:assert/strict";
import { requiredReviewProblem } from "./lib/merge-boundary.mjs";

const SHA = "a".repeat(40);
const rec = (head, review, writer = "w1", reviewer = "r1") =>
  ({ author_association: "MEMBER", body: `Review: ${review}\nHEAD: ${head}\nWriter: ${writer}\nReviewer: ${reviewer}` });
const check = (comments) => requiredReviewProblem({ repo: "ranikun-labs/oh-my-ai", pr: 1, sha: SHA, branchPolicy: {}, force: true, listComments: () => comments });

// 1) 짧은 부정 기록 뒤에 같은 HEAD 전체 SHA 의 MERGE_READY 가 오면 해제된다.
assert.equal(check([rec(SHA.slice(0, 7), "CHANGES_REQUIRED"), rec(SHA, "MERGE_READY")]), null);
console.log("ok - 짧은 SHA 부정 기록 뒤의 전체 SHA MERGE_READY 는 해제한다");

// 2) 전체 SHA MERGE_READY 뒤에 짧은 SHA 부정 기록이 오면 거부한다(최신이 이긴다).
assert.match(check([rec(SHA, "MERGE_READY"), rec(SHA.slice(0, 7), "CHANGES_REQUIRED")]) ?? "", /짧은 SHA/);
console.log("ok - 전체 SHA MERGE_READY 뒤의 짧은 SHA 부정 기록은 거부한다");

// 3) 짧은 SHA MERGE_READY 는 인정하지 않는다(전체 SHA 기록만).
assert.notEqual(check([rec(SHA.slice(0, 7), "MERGE_READY")]), null);
console.log("ok - 짧은 SHA MERGE_READY 는 인정하지 않는다");

console.log("all 3 groups passed");
