#!/usr/bin/env node
// RPL-533 Delta O-1: 병합 가드 토크나이저는 따옴표 밖 단어 시작의 # 를 셸처럼 줄 끝까지 주석으로 본다.
// 주석 다음 줄의 병합 명령은 식별되어야 하고, 정상 명령(echo "a#b", git log # 설명, foo#bar)은 오거부되지 않아야 한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeTargets } from "./lib/merge-boundary-guard.mjs";

const SHA = "a".repeat(40);
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rpl533-comment-"));
const MERGE = `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/644/merge -f merge_method=rebase -f sha=${SHA}`;
const noEnv = {};

// 0) 주석 끝의 역슬래시 줄바꿈은 셸에서 이어 붙이기가 아니다. 주석은 줄 끝에서 끝나고 다음 줄 병합 명령이 판정되어야 한다.
const trailingBackslash = mergeTargets(`git status # 설명 \\\n${MERGE}`, cwd, noEnv);
assert.ok(trailingBackslash.some((t) => t.pr === 644), `주석 끝 역슬래시 뒤 병합 명령이 식별되어야 한다: ${JSON.stringify(trailingBackslash)}`);
console.log("ok - 주석 끝의 역슬래시 줄바꿈 뒤 병합 명령을 식별한다(이어 붙이기로 숨기지 못함)");

// 1) 주석 줄 다음에 숨긴 병합 명령은 식별된다(개행으로 주석이 끝나고 다음 줄 명령이 판정된다).
const hidden = mergeTargets(`echo ok # 설명\n${MERGE}`, cwd, noEnv);
assert.ok(hidden.some((t) => t.pr === 644), `주석 다음 줄의 병합 명령이 식별되어야 한다: ${JSON.stringify(hidden)}`);
console.log("ok - 주석 다음 줄의 병합 명령을 식별한다");

// 2) 주석 안에만 있는 병합 문자열은 명령이 아니므로 대상이 없다.
const inComment = mergeTargets(`echo a # ${MERGE}`, cwd, noEnv);
assert.deepEqual(inComment, [], "주석 안의 병합 문자열은 명령이 아니다");
console.log("ok - 주석 안의 병합 문자열은 명령으로 세지 않는다");

// 3) 정상 명령은 오거부되지 않는다(대상 없음).
for (const cmd of ['echo "a#b"', "git log # 설명", "foo#bar", "git log --oneline # 최근 커밋 보기"]) {
  assert.deepEqual(mergeTargets(cmd, cwd, noEnv), [], `정상 명령이 대상으로 잡히면 안 된다: ${cmd}`);
}
console.log("ok - echo \"a#b\"·git log # 설명·foo#bar 는 병합 대상이 아니다(오거부 없음)");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("all 3 groups passed");
