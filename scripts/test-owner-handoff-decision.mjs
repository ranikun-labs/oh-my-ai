#!/usr/bin/env node
// RPL-555: Owner 질문 전 판정 순서(classifyOwnerAsk)와 턴 종료 규칙(evaluateTurnEnd) 회귀 테스트.
// fixture 사례 전부를 판정 함수로 검사하고, 소통 규격 §6.2.2와 두 SKILL.md의 참조를 확인한다.
// 이 테스트는 문서·순수 함수 계약만 본다. Runtime이 실제로 그 규칙대로 말하는지는 증명하지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
let failed = 0;
const ok = (name, fn) => {
  try { fn(); console.log(`PASS ${name}`); } catch (e) { failed += 1; console.log(`FAIL ${name}\n  ${e.message}`); }
};

// ---- 판정 함수 로드 (구현 전에는 여기서 FAIL이 남는다) ----
let mod = null;
let loadError = null;
try {
  mod = await import("./lib/owner-handoff-decision.mjs");
} catch (e) {
  loadError = e;
}
const needMod = () => {
  if (!mod) throw loadError ?? new Error("owner-handoff-decision module not loaded");
  return mod;
};

ok("OH-000 판정 함수 모듈이 로드된다", () => {
  if (loadError) throw loadError;
  assert.equal(typeof needMod().classifyOwnerAsk, "function");
  assert.equal(typeof needMod().evaluateTurnEnd, "function");
});

// ---- fixture 사례 ----
const fixture = JSON.parse(read("scripts/fixtures/owner-handoff-cases.json"));
const ids = new Set();
for (const c of fixture.cases) {
  ok(`OH-FIX ${c.id} ${c.source}`, () => {
    assert.ok(!ids.has(c.id), `duplicate fixture id ${c.id}`);
    ids.add(c.id);
    if (c.type === "ask") {
      const r = needMod().classifyOwnerAsk(c.input);
      assert.equal(r.decision, c.expected.decision, `decision (reason: ${r.reason})`);
      assert.ok(typeof r.reason === "string" && r.reason.length > 0, "reason must be non-empty");
    } else if (c.type === "turn") {
      const r = needMod().evaluateTurnEnd(c.input);
      assert.equal(r.ok, c.expected.ok, `ok (violations: ${JSON.stringify(r.violations)})`);
      assert.deepEqual([...r.violations].sort(), [...c.expected.violations].sort());
    } else {
      throw new Error(`unknown fixture type ${c.type}`);
    }
  });
}

// 필수 사례가 빠지지 않았는지 확인한다.
ok("OH-FIX required RPL-555 / 코멘트 11754 / 2026-12-19 사례 포함", () => {
  for (const id of ["r1", "r2", "r3", "r4", "r5", "r6", "c1", "s1", "s2", "s3", "s4"]) {
    assert.ok(ids.has(id), `missing required fixture ${id}`);
  }
});

// ---- 소통 규격 §6.2.2 ----
const SPEC = "docs/harness/communication-spec.md";
ok("OH-SPEC §6.2.2 절이 §6.2.1 뒤, §6.3 앞에 있다", () => {
  const spec = read(SPEC);
  const h = "#### 6.2.2 Owner에게 묻기 전 판정 순서 (RPL-555)";
  const i621 = spec.indexOf("#### 6.2.1 ");
  const i622 = spec.indexOf(h);
  const i63 = spec.indexOf("### 6.3 ");
  assert.ok(i622 >= 0, `spec must contain heading: ${h}`);
  assert.ok(i621 >= 0 && i621 < i622, "§6.2.2 must follow §6.2.1");
  assert.ok(i622 < i63, "§6.2.2 must precede §6.3");
});

ok("OH-SPEC 판정 순서 4단계와 핵심 문장", () => {
  const spec = read(SPEC);
  for (const phrase of [
    "① 승인 범위 안에서 실행 가능",
    "② 권한 부족",
    "③ 필수 Gate",
    "④ 답을 기다리는 동안 독립 READY를 계속한다",
    "Checkpoint 묶음 질문",
    "실제 차단 근거",
  ]) assert.ok(spec.includes(phrase), `spec §6.2.2 must contain: ${phrase}`);
});

ok("OH-SPEC 턴 종료 규칙 조건 (a)(b)", () => {
  const spec = read(SPEC);
  for (const phrase of [
    "턴 종료 규칙",
    "(a) 승인 범위 안 READY가 남지 않았고",
    "(b) bounded coverage 점검을 한 번 마쳤어야 한다",
    "질문은 Checkpoint에서 한 번에 묻는다",
  ]) assert.ok(spec.includes(phrase), `spec §6.2.2 must contain: ${phrase}`);
});

ok("OH-SPEC 금지 질문 예시", () => {
  const spec = read(SPEC);
  for (const q of [
    "다음 업무를 진행할까요?",
    "기존 승인 범위의 분석을 시작할까요?",
    "이미 승인한 작업을 계속할까요?",
    "다른 독립 업무를 병렬로 진행할까요?",
    "기존 검증 결과를 재사용할까요?",
    "맡길까요?",
  ]) assert.ok(spec.includes(q), `spec §6.2.2 must list forbidden question: ${q}`);
});

ok("OH-SPEC 무제한 원격 쓰기 권한 문장 (verbatim)", () => {
  assert.ok(read(SPEC).includes("목표 위임은 무제한 원격 쓰기 권한이 아니다"));
});

ok("OH-SPEC 한계 문장: Runtime 강제 증명이 아니다", () => {
  const spec = read(SPEC);
  assert.ok(spec.includes("Runtime 강제 증명이 아니다"), "spec must state the Runtime enforcement limit");
  assert.ok(spec.includes("Owner 확인 경로"), "spec must route Runtime enforcement to the Owner confirmation path");
});

// ---- 두 SKILL.md의 §6.2.2 참조 ----
ok("OH-SKILL dev-main-flow가 §6.2.2를 참조한다 (One Owner decision bundle 절)", () => {
  const text = read("skills/dev-main-flow/SKILL.md");
  const start = text.indexOf("## One Owner decision bundle");
  const next = text.indexOf("\n## ", start + 1);
  assert.ok(start >= 0, "section missing");
  const section = text.slice(start, next < 0 ? text.length : next);
  assert.ok(section.includes("§6.2.2") || section.includes("6.2.2"), "section must reference communication-spec §6.2.2");
});

ok("OH-SKILL adaptive-goal-closure가 §6.2.2를 참조한다 (Stop 항목)", () => {
  const text = read("skills/adaptive-goal-closure/SKILL.md");
  const line = text.split("\n").find((l) => l.includes("**Stop:**"));
  assert.ok(line, "Stop item missing");
  assert.ok(line.includes("6.2.2"), "Stop item must reference communication-spec §6.2.2");
});

console.log(failed === 0 ? "ALL PASS" : `FAILED: ${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
