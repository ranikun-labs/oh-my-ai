#!/usr/bin/env node
// dev-main-flow 의 Codex 암묵 호출 정책(agents/openai.yaml policy.allow_implicit_invocation)을 YAML 값으로 판정하는지 검증한다.
// 회귀 배경: 워크플로 검사가 원문 정규식(/allow_implicit_invocation:\s*true/)을 써서 주석 속 `true` 에 속았다.
// 이 테스트는 (1) 주석 속 true 를 무시하는지, (2) 실제 policy 값 true 는 인식하는지, (3) 워크플로가 원문 정규식으로 되돌아가지 않는지를 본다.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { implicitInvocationAllowed, explicitInvocationOnly } = require(path.join(root, "scripts", "lib", "skill-invocation-policy.cjs"));

const cases = [
  {
    name: "실제 값 false, 주석에 true 문자열 (속으면 안 됨)",
    yaml: `interface:\n  display_name: "X"\n\npolicy:\n  allow_implicit_invocation: false  # allow_implicit_invocation: true 로 바꾸면 암묵 호출\n`,
    expected: false,
  },
  {
    name: "실제 값 false, 줄 전체가 주석인 true 문자열",
    yaml: `policy:\n  # allow_implicit_invocation: true\n  allow_implicit_invocation: false\n`,
    expected: false,
  },
  {
    name: "실제 값 true (주석 포함)",
    yaml: `policy:\n  allow_implicit_invocation: true # 승인된 정책\n`,
    expected: true,
  },
  {
    name: "policy 키 없음 (암묵 호출 허용하지 않음)",
    yaml: `interface:\n  display_name: "X"\n`,
    expected: false,
  },
];

for (const c of cases) {
  assert.equal(implicitInvocationAllowed(c.yaml), c.expected, c.name);
}

// 엄격 계약: CI 는 "true 가 아님"이 아니라 "명시적 false" 를 요구한다. 키가 없거나 문자열 "false" 면 통과하면 안 된다.
const strictCases = [
  { name: "명시적 false 만 통과", yaml: `policy:\n  allow_implicit_invocation: false\n`, expected: true },
  { name: "policy 키 없음은 실패(허용 기본값으로 보지 않음)", yaml: `interface:\n  display_name: "X"\n`, expected: false },
  { name: "문자열 \"false\" 는 실패", yaml: `policy:\n  allow_implicit_invocation: "false"\n`, expected: false },
  { name: "true 는 실패", yaml: `policy:\n  allow_implicit_invocation: true\n`, expected: false },
];
for (const c of strictCases) {
  assert.equal(explicitInvocationOnly(c.yaml), c.expected, c.name);
}

// 실제 dev-main-flow 메타데이터는 Owner 승인(2026-12-02)에 따라 false 여야 한다: Codex 암묵 호출 금지, 긴 실행은 명시 호출만.
const realYaml = fs.readFileSync(path.join(root, "skills", "dev-main-flow", "agents", "openai.yaml"), "utf8");
assert.equal(implicitInvocationAllowed(realYaml), false, "dev-main-flow 실제 정책 값은 false 여야 한다(Owner 승인: Codex 암묵 호출 금지)");
assert.equal(explicitInvocationOnly(realYaml), true, "dev-main-flow 실제 정책은 명시적 false 여야 한다");

// 워크플로가 원문 정규식 검사로 되돌아가지 않아야 한다.
const workflow = fs.readFileSync(path.join(root, ".github", "workflows", "validate-dev-main-flow.yml"), "utf8");
assert.ok(
  !/allow_implicit_invocation:\\s\*true\/\.test\(/.test(workflow),
  "validate-dev-main-flow.yml 은 원문 정규식 대신 implicitInvocationAllowed(YAML 파싱 결과)를 써야 한다",
);
assert.ok(
  workflow.includes("assert.ok(explicitInvocationOnly(agentMetadata)"),
  "validate-dev-main-flow.yml 이 skill-invocation-policy 헬퍼의 명시적 false 계약(explicitInvocationOnly)으로 단언해야 한다",
);

console.log(`skill-invocation-policy: PASS (${cases.length} fixture + real metadata + workflow wiring)`);
