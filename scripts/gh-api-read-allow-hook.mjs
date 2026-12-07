#!/usr/bin/env node
// RPL-309: Claude PreToolUse(Bash) 훅 진입점. 판정 로직은 lib/gh-api-read-allow.mjs.
// 허용일 때만 JSON을 출력한다. 그 밖의 모든 경우(판정 불가·파싱 실패·예외)는 무출력 종료 = 기본 확인 창 유지.
import { readFileSync } from "node:fs";
import { ghApiReadAllowOutput } from "./lib/gh-api-read-allow.mjs";

try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const out = ghApiReadAllowOutput(input);
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
} catch {
  // fail-closed: 아무 결정도 내리지 않는다.
}
