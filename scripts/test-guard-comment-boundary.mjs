#!/usr/bin/env node
// RPL-533 R3: 병합 가드의 명령 식별은 origin/dev 와 같아야 한다(식별부 회귀 테스트).
// 기대값은 dev 가드의 식별 결과다. 한 줄 주석 뒤 다음 줄 병합 명령, 연결·치환·래퍼 안의 병합 명령은 식별되어야 하고,
// 주석 안의 문자열·인용 안의 # 같은 정상 명령은 병합 대상이 아니어야 한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeTargets } from "./lib/merge-boundary-guard.mjs";

const SHA = "a".repeat(40);
const MERGE = `gh api -X PUT repos/ranikun-labs/oh-my-ai/pulls/644/merge -f merge_method=rebase -f sha=${SHA}`;
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rpl533-guard-identify-"));
const env = { PATH: "/nonexistent-rpl533" };
const identified = (cmd) => mergeTargets(cmd, cwd, env).some((t) => t.pr === 644);

const EXPECT_IDENTIFIED = [
  MERGE,
  `echo ok # 설명\n${MERGE}`,
  `echo start && ${MERGE}`,
  `${MERGE}; echo done`,
  `(${MERGE})`,
  `{ ${MERGE}; }`,
  `"gh" api -X PUT repos/ranikun-labs/oh-my-ai/pulls/644/merge -f merge_method=rebase -f sha=${SHA}`,
  `cat <<EOF\nhello\nEOF\n${MERGE}`,
  `echo $(gh pr merge 644 -R ranikun-labs/oh-my-ai)`,
  `sh -c "${MERGE}"`,
  `env FOO=1 ${MERGE}`,
  `cd /tmp && ${MERGE}`,
];
const EXPECT_NOT_IDENTIFIED = [
  "echo hello",
  "git log --oneline -3",
  'echo "a#b"',
  "echo a#b",
  "git log # 설명",
  "foo#bar",
  `echo a # ${MERGE}`,
  'git commit -m "fix #123"',
  "gh pr view 644 # note",
  "ls -la # list",
];

for (const cmd of EXPECT_IDENTIFIED) {
  assert.ok(identified(cmd), `origin/dev 가 식별하는 병합 명령을 놓쳤다: ${cmd.slice(0, 80)}`);
}
console.log(`ok - origin/dev 가 식별하는 병합 명령 ${EXPECT_IDENTIFIED.length}개를 모두 식별한다`);

for (const cmd of EXPECT_NOT_IDENTIFIED) {
  assert.equal(identified(cmd), false, `정상 명령이 병합 대상으로 잡혔다: ${cmd.slice(0, 80)}`);
}
console.log(`ok - 정상 명령 ${EXPECT_NOT_IDENTIFIED.length}개는 병합 대상이 아니다(오거부 없음)`);

fs.rmSync(cwd, { recursive: true, force: true });
console.log("all 2 groups passed");
