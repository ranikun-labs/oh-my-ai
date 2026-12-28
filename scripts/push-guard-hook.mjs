#!/usr/bin/env node
// RPL-185: Claude PreToolUse(Bash) 위험 push·병합 차단 훅 진입점. 판정은 lib/push-guard.mjs.
// 차단일 때만 JSON을 출력한다. 입력 JSON 자체를 못 읽으면 판정 대상을 알 수 없으므로 무출력(기존 확인 창 유지).
// 명령 해석 실패는 lib 안에서 fail-closed(차단)로 처리한다.
import { readFileSync } from "node:fs";
import { GUARD_RECOVERY_HINT } from "./lib/guard-failure-deny.mjs";
import { evaluatePushGuard } from "./lib/push-guard.mjs";

let event = null;
try {
  event = JSON.parse(readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}
try {
  const out = evaluatePushGuard(event);
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
} catch (error) {
  // 판정 중 예외도 위험 명령일 수 있으므로 차단한다(fail-closed).
  const reason = `push 가드 내부 오류로 차단합니다: ${String(error?.message ?? error).slice(0, 80)} (RPL-185). ${GUARD_RECOVERY_HINT}`;
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })}\n`);
}
