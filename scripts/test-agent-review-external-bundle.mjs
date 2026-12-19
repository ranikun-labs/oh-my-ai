#!/usr/bin/env node
// RPL-531: 외부 검수 요청 묶음 규칙이 agent-review SKILL 외부 검수 절(8b)에 있는지 문구로 확인한다.
// 주의: 이 테스트는 문구 회귀 테스트다. 런타임 강제의 증거가 아니다.
// 실제 강제(영수증 record·verify의 HEAD 고정, PR별 판정)는 scripts/review-receipt.mjs와 그 테스트가 맡는다.
import assert from "node:assert/strict";
import fs from "node:fs";

const skill = fs.readFileSync(new URL("../skills/agent-review/SKILL.md", import.meta.url), "utf8");

// 8b 절 범위만 본다. 다른 절의 같은 문구에 우연히 걸리지 않도록 한다.
const start = skill.indexOf("8b. 외부 검수");
const end = skill.indexOf("8c. 검수 실행 모드");
assert.ok(start >= 0, "8b 외부 검수 절을 찾을 수 없다");
assert.ok(end > start, "8c 절 경계를 찾을 수 없다");
const section = skill.slice(start, end);

const required = [
  ["묶음 규칙 단락(RPL-531)", "묶음 규칙(RPL-531)"],
  ["한 문서로 묶어 전달", "한 문서로 묶어"],
  ["PR별 파일로 흩지 않음", "PR별 파일로 흩지"],
  ["PR별 고정 HEAD 전체 SHA", "PR별 고정 HEAD(전체 SHA)"],
  ["PR별 Delta 범위", "Delta 범위"],
  ["PR별 위험 등급", "위험 등급"],
  ["개별 판정 출력 분리", "개별 판정 출력"],
  ["PR별 고정 HEAD 계약 유지", "PR별 고정 HEAD에 묶인다"],
  ["묶음 판정 하나로 여러 PR 통과 금지", "묶음 판정 하나로 여러 PR을 통과시키지 않는다"],
  ["문구 테스트는 런타임 강제 증거 아님(SKILL)", "문구 테스트는 런타임 강제의 증거가 아니다"],
];

const failures = [];
for (const [label, phrase] of required) {
  if (!section.includes(phrase)) failures.push(`${label}: "${phrase}" 없음`);
}
assert.equal(failures.length, 0, `묶음 규칙 문구 누락:\n- ${failures.join("\n- ")}`);

// 묶음 판정 하나로 PR 여러 개가 통과하면 안 된다는 금지 문구는 "통과시키지 않는다"로만 쓴다.
assert.ok(!/묶음\s*판정\s*하나로\s*(전체\s*)?MERGE_READY/.test(section), "묶음 판정으로 MERGE_READY를 주는 문구가 있다");

console.log("test-agent-review-external-bundle: ok");
