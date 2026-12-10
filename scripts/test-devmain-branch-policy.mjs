#!/usr/bin/env node
// RPL-264: dev/main 전환 사전 정합화 테스트. dev 는 기본 통합 브랜치, main 은 승격 브랜치, master 는 호환 경로다.
// 네트워크·실제 원격·실제 정책 파일에 닿지 않는다(push 판정은 주입, 워크플로는 텍스트로 확인).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePushGuard, PROTECTED_BRANCHES } from "./lib/push-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const ev = (command) => ({ tool_name: "Bash", cwd: here, tool_input: { command } });
const feature = { resolveBranch: () => "feat/RPL-264-x" };
const decision = (command) => evaluatePushGuard(ev(command), feature)?.hookSpecificOutput?.permissionDecision ?? "allow";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

t("push-guard: dev 직접 push 는 차단한다(RPL-264 FAIL→PASS: 이전에는 허용)", () => {
  assert.equal(PROTECTED_BRANCHES.has("dev"), true);
  assert.equal(decision("git push origin HEAD:dev"), "deny");
  assert.equal(decision("git push origin HEAD:refs/heads/dev"), "deny");
});

t("push-guard: main·master 는 기존대로 차단하고 feature 는 허용한다(회귀 가드)", () => {
  assert.equal(decision("git push origin HEAD:main"), "deny");
  assert.equal(decision("git push origin HEAD:master"), "deny");
  assert.equal(decision("git push -u origin HEAD:claude/affectionate-darwin-cmqwsu-rpl264-devmain"), "allow");
});

t("워크플로: baseline 테스트 워크플로 push 트리거에 dev·main 이 추가되고 master 는 유지된다", () => {
  const text = readFileSync(path.join(root, ".github/workflows/baseline-all-tests.yml"), "utf8");
  const push = text.slice(text.indexOf("  push:"));
  assert.match(push, /- master\n\s+- dev\n\s+- main/);
});

t("워크플로: 운영 배포 워크플로는 트리거를 바꾸지 않는다(수정 금지, dispatch 전용 유지)", () => {
  const text = readFileSync(path.join(root, ".github/workflows/remote-harness-lambda-deploy.yml"), "utf8");
  assert.equal(/^\s*(push|pull_request):/m.test(text), false);
  assert.match(text, /workflow_dispatch:/);
});

console.log(`devmain-branch-policy: ${n} checks passed`);
