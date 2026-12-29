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
  for (const id of ["r1", "r2", "r3", "r4", "r5", "r6", "c1", "s1", "s2", "s3", "s4", "g1", "g2", "g3", "g4"]) {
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
    "④ 답을 기다리는 동안 독립 READY를 계속한다",
    "Checkpoint 묶음 질문",
    "실제 차단 근거",
  ]) assert.ok(spec.includes(phrase), `spec §6.2.2 must contain: ${phrase}`);
});

ok("OH-SPEC 판정 순서: 필수 Gate가 첫 단계이고 실행은 그 뒤다 (RPL-555 R1 MAJOR)", () => {
  const spec = read(SPEC);
  const steps = [
    "① 필수 Gate에 해당하거나 승인 범위 밖이면",
    "② 승인 범위 안이고 차단 근거가 없으면 묻지 않고 실행한다",
    "③ 실행 중 권한 부족으로 막히면",
    "④ 답을 기다리는 동안 독립 READY를 계속한다",
  ];
  let prev = -1;
  for (const step of steps) {
    const i = spec.indexOf(step);
    assert.ok(i >= 0, `spec §6.2.2 must contain step: ${step}`);
    assert.ok(i > prev, `step order violated at: ${step}`);
    prev = i;
  }
});

ok("OH-SPEC Gate 목록은 예시이며 harness.md Owner 확인 대상과 dev-main-flow 승인 경계를 포함한다", () => {
  const spec = read(SPEC);
  for (const phrase of [
    "instructions/harness.md",
    "dev-main-flow",
    "애매하면 Gate로 본다",
    "main 승격",
    "실제 제품 보안·권한·인증",
    "Actor dispatch·Writer 재배정",
  ]) assert.ok(spec.includes(phrase), `spec §6.2.2 must contain: ${phrase}`);
});

ok("OH-SPEC ② 쓰기 행동은 명시 승인된 쓰기 범위 안에서만, goal 선택은 쓰기 승인이 아니다", () => {
  const spec = read(SPEC);
  assert.ok(spec.includes("명시 승인된 쓰기 범위 안에서만"));
  assert.ok(spec.includes("goal 선택 자체는 Git·Jira 쓰기 승인이 아니다"));
});

ok("OH-GATE REQUIRED_GATES에 main 승격·실제 제품 보안·Actor dispatch가 포함된다", () => {
  const gates = needMod().REQUIRED_GATES;
  for (const g of ["main_promotion", "product_security", "actor_dispatch", "secret_or_prod_deploy"]) {
    assert.ok(gates.includes(g), `REQUIRED_GATES must include ${g}`);
  }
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

// RPL-555 Lane C: Stop 문장 판정(askFromSentence→classifyOwnerAsk)이 병합 질문을 가르는지 검사한다.
// 일반 dev 통합 브랜치 병합은 execute(경고), main 승격·보호 규칙·force push·migration은 bundle_gate다.
const advisory = await import("./lib/owner-handoff-stop-advisory.mjs");
const decisionOf = (sentence) => needMod().classifyOwnerAsk(advisory.askFromSentence(sentence)).decision;
ok("OH-RPL555 일반 dev 병합 질문은 execute(묻지 않고 실행, Gate 아님)", () => {
  assert.equal(decisionOf("PR #590을 dev에 병합할까요?"), "execute");
  assert.equal(decisionOf("PR #590을 rebase merge로 dev에 병합할까요?"), "execute");
});
ok("OH-RPL555 main 승격·보호 규칙·force push·migration 병합은 bundle_gate(Gate 유지)", () => {
  assert.equal(decisionOf("dev → main 승격 PR을 병합할까요?"), "bundle_gate");
  assert.equal(decisionOf("보호 규칙 파일이 바뀐 PR 병합을 승인해 주시겠습니까?"), "bundle_gate");
  assert.equal(decisionOf("force push 해도 될까요?"), "bundle_gate");
  assert.equal(decisionOf("migration이 포함된 PR을 dev에 병합할까요?"), "bundle_gate");
});
ok("OH-RPL555 대상 브랜치가 없는 PR 병합은 애매하므로 bundle_gate", () => {
  assert.equal(decisionOf("PR #590을 병합할까요?"), "bundle_gate");
});

ok("OH-SKILL adaptive-goal-closure가 §6.2.2를 참조한다 (Stop 항목)", () => {
  const text = read("skills/adaptive-goal-closure/SKILL.md");
  const line = text.split("\n").find((l) => l.includes("**Stop:**"));
  assert.ok(line, "Stop item missing");
  assert.ok(line.includes("6.2.2"), "Stop item must reference communication-spec §6.2.2");
});

// RPL-555 반복 질문 억제: 안내 문구만 바꾸고 감지(판정·정규식·조건)는 그대로 둔다.
const { OWNER_HANDOFF_BLOCK_REASON, OWNER_HANDOFF_REPORT_BLOCK_REASON, evaluateOwnerHandoffAdvisory } = advisory;
ok("OH-RPL555 재질문 억제 문구: 두 안내 모두 READY 재점검 지시와 이전 질문 재사용 지시를 포함한다", () => {
  assert.ok(OWNER_HANDOFF_BLOCK_REASON.includes("승인된 READY 업무가 남았는지 한 번 재점검하세요"));
  assert.ok(OWNER_HANDOFF_BLOCK_REASON.includes("남은 READY가 없으면 그 근거를 한 줄로 적고 마치세요."));
  assert.ok(OWNER_HANDOFF_BLOCK_REASON.includes("\"결정 대기: <결정 이름>\"만 덧붙이세요."));
  assert.ok(OWNER_HANDOFF_BLOCK_REASON.includes("이번 턴에 처음 물은 결정이면 마지막 답변에 핵심 결과와 질문을 한 번만 남기세요."));
  assert.ok(OWNER_HANDOFF_BLOCK_REASON.includes("승인 철회나 만료를 포함해 바뀐 것이 있으면 바뀐 점을 적고 다시 물으세요."));
  assert.ok(OWNER_HANDOFF_REPORT_BLOCK_REASON.includes("이번 턴에 처음이면 핵심 결과와 기록을 마지막 답변에 남기세요."));
  assert.ok(OWNER_HANDOFF_REPORT_BLOCK_REASON.includes("READY"), "report reason must keep READY terms");
  assert.ok(OWNER_HANDOFF_REPORT_BLOCK_REASON.includes("\"변경 없음\"과 READY가 없는 근거만 한 줄로 적으세요."));
});
ok("OH-RPL555 보고 안내는 기존 5종 사유와 기록 필드를 유지한다", () => {
  const r = OWNER_HANDOFF_REPORT_BLOCK_REASON;
  for (const part of ["시간 한도", "승인 READY 소진", "사용량·Runtime 한도", "필수 안전상 전체 중단", "Owner 명시 중단", "종료 사유", "남은 READY·BLOCKED·OWNER_GATE 개수", "사용 시간과 한도"]) {
    assert.ok(r.includes(part), `report reason must keep: ${part}`);
  }
});
ok("OH-RPL555 감지 불변: 일상 질문은 여전히 block이고 재발 시 stop_hook_active면 block하지 않는다", () => {
  const env = {};
  const first = evaluateOwnerHandoffAdvisory({ last_assistant_message: "다음 업무를 진행할까요?", stop_hook_active: false }, env);
  assert.equal(first.decision, "block");
  assert.equal(first.reason, OWNER_HANDOFF_BLOCK_REASON);
  const second = evaluateOwnerHandoffAdvisory({ last_assistant_message: "다음 업무를 진행할까요?", stop_hook_active: true }, env);
  assert.notEqual(second?.decision, "block");
});
ok("OH-RPL555 감지 불변: main 승격·보호 규칙·migration 질문은 block하지 않는다", () => {
  const env = {};
  for (const q of [
    "dev → main 승격 PR을 병합할까요?",
    "보호 규칙 파일이 바뀐 PR 병합을 승인해 주시겠습니까?",
    "migration이 포함된 PR을 dev에 병합할까요?",
  ]) {
    const r = evaluateOwnerHandoffAdvisory({ last_assistant_message: q, stop_hook_active: false }, env);
    assert.notEqual(r?.decision, "block", `must not block: ${q}`);
  }
});

console.log(failed === 0 ? "ALL PASS" : `FAILED: ${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
