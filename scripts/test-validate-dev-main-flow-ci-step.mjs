#!/usr/bin/env node
// 재현 테스트: 워크플로 `validate-dev-main-flow.yml` 의 'Validate explicit-only Skill metadata' 스텝 본문을
// 실제로 실행해, 계약 필드(launcher default_prompt, provenance metadata, routing 부재)가 빠진 변형을 막는지 확인한다.
// 회귀 배경(2026-12-02 리뷰): 암묵 호출 계약을 바꾸면서 해당 검사를 지웠더니 위 변형이 모두 CI를 통과했다(거짓 성공).
// 이 테스트는 스텝을 복사본 저장소에서 돌리므로, 워크플로 문구가 바뀌어도 실제 CI 판정 결과를 본다.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const YAML = require(path.join(root, ".github", "ci", "yaml", "node_modules", "yaml"));

const STEP_NAME = "Validate explicit-only Skill metadata and source link";
const workflow = YAML.parse(fs.readFileSync(path.join(root, ".github", "workflows", "validate-dev-main-flow.yml"), "utf8"));
const step = workflow.jobs["validate-source"].steps.find((s) => s.name === STEP_NAME);
assert.ok(step && typeof step.run === "string", `workflow step not found: ${STEP_NAME}`);

function replaceOnce(file, from, to) {
  const text = fs.readFileSync(file, "utf8");
  assert.ok(text.includes(from), `fixture anchor missing in ${file}: ${from}`);
  fs.writeFileSync(file, text.replace(from, to));
}
function removeLine(file, pattern) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const kept = lines.filter((line) => !pattern.test(line));
  assert.ok(kept.length < lines.length, `fixture line missing in ${file}: ${pattern}`);
  fs.writeFileSync(file, kept.join("\n"));
}

const SKILL = (dir) => path.join(dir, "skills", "dev-main-flow", "SKILL.md");
const AGENT = (dir) => path.join(dir, "skills", "dev-main-flow", "agents", "openai.yaml");

// expectPass=false 인 변형은 스텝이 반드시 실패해야 한다.
const cases = [
  { name: "정상 원본은 통과", expectPass: true, mutate: () => {} },
  { name: "provenance: metadata.source 제거", expectPass: false, mutate: (d) => removeLine(SKILL(d), /^ {2}source:/) },
  { name: "provenance: metadata.source 가 born-here 아님", expectPass: false, mutate: (d) => replaceOnce(SKILL(d), "source: born-here", "source: external") },
  { name: "provenance: metadata.summary 제거", expectPass: false, mutate: (d) => removeLine(SKILL(d), /^ {2}summary:/) },
  { name: "routing: metadata.route 추가", expectPass: false, mutate: (d) => replaceOnce(SKILL(d), "  source: born-here", "  source: born-here\n  route: dev-main-flow") },
  { name: "launcher: default_prompt 제거", expectPass: false, mutate: (d) => removeLine(AGENT(d), /^\s+default_prompt:/) },
  { name: "launcher: default_prompt 에 Use $dev-main-flow 누락", expectPass: false, mutate: (d) => replaceOnce(AGENT(d), "Use $dev-main-flow alone", "Use dev main flow alone") },
  { name: "정책: allow_implicit_invocation true", expectPass: false, mutate: (d) => replaceOnce(AGENT(d), "allow_implicit_invocation: false", "allow_implicit_invocation: true") },
];

const SOURCE_ENTRIES = ["scripts", "skills", ".agents", ".github"];
const failures = [];
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "dmf-ci-step-"));
try {
  for (const [index, c] of cases.entries()) {
    const dir = path.join(tmpBase, `case-${index}`);
    fs.mkdirSync(dir);
    for (const entry of SOURCE_ENTRIES) {
      fs.cpSync(path.join(root, entry), path.join(dir, entry), { recursive: true, verbatimSymlinks: true });
    }
    c.mutate(dir);
    // 워크플로 스텝과 같은 셸(bash -e 기본)로, 복사본 저장소를 cwd 로 실행한다.
    const run = spawnSync("bash", ["-e", "-c", step.run], { cwd: dir, encoding: "utf8" });
    const passed = run.status === 0;
    const verdict = passed === c.expectPass ? "OK" : "MISMATCH";
    console.log(`[${verdict}] ${c.name}: step ${passed ? "PASS" : "FAIL"} (expected ${c.expectPass ? "PASS" : "FAIL"})`);
    if (passed !== c.expectPass) failures.push(c.name);
  }
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

assert.deepEqual(failures, [], `CI step accepted or rejected wrongly: ${failures.join(", ")}`);
console.log(`CI step contract fixtures: ${cases.length}/${cases.length}`);
