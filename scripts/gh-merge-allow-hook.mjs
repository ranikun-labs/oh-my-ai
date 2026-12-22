#!/usr/bin/env node
// RPL-332: Claude PreToolUse(Bash) 훅 진입점 (rebase 병합 전용). 판정 로직은 lib/gh-merge-allow.mjs.
// 허용일 때만 JSON을 출력한다. 그 밖의 모든 경우(판정 불가·파싱 실패·fetch 실패·예외)는 무출력 종료 = 기본 확인 창 유지.
import { readFileSync } from "node:fs";
import { rebaseMergeAllowOutput } from "./lib/gh-merge-allow.mjs";
import { enableHookBudget } from "./lib/merge-boundary.mjs";

try {
  enableHookBudget(); // RPL-533 Delta N-1: 시간 예산은 훅 진입점에서만 켠다.
  const input = JSON.parse(readFileSync(0, "utf8"));
  const out = rebaseMergeAllowOutput(input);
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
} catch {
  // fail-closed: 아무 결정도 내리지 않는다.
}
