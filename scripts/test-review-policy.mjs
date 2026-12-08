#!/usr/bin/env node
// RPL-395: 검수 등급표(config/review-policy.json)의 기본 검수 모델·강도가 최소치(min_*)를 만족하고,
// DEC-077 값과 일치하는지 검증한다. 실제 GitHub·네트워크에 접근하지 않는다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = resolve(here, "..", "config", "review-policy.json");
const policy = JSON.parse(readFileSync(POLICY_PATH, "utf8"));

// DEC-077 표. 이 값이 바뀌면 결정 기록(DEC-077)을 먼저 고친 뒤 여기를 고친다.
const DEC_077 = {
  low: { default_model: "sonnet", default_effort: null },
  standard: { default_model: "opus", default_effort: "low" },
  gate: { default_model: "opus", default_effort: "medium" },
};

// 최소치(min)는 null이면 아무 값이나 허용한다. 기본값이 null이고 최소치가 있으면 실패한다.
function rankAtLeast(order, value, min, label) {
  if (min === null || min === undefined) return;
  const minRank = order.indexOf(min);
  assert.notEqual(minRank, -1, `${label}: min "${min}"가 순서 목록(${order.join(", ")})에 없다`);
  const valueRank = value === null ? -1 : order.indexOf(value);
  assert.notEqual(valueRank, -1, `${label}: 기본값 "${value}"가 순서 목록(${order.join(", ")})에 없다`);
  assert.ok(valueRank >= minRank, `${label}: 기본값 "${value}"가 최소치 "${min}"보다 낮다`);
}

const t = (name, fn) => { fn(); console.log(`ok - ${name}`); };
let n = 0;

t("등급표에 low·standard·gate가 모두 있고 DEC-077 기본값과 일치한다", () => {
  assert.deepEqual(Object.keys(policy.grades).sort(), Object.keys(DEC_077).sort());
  for (const [grade, expected] of Object.entries(DEC_077)) {
    const g = policy.grades[grade];
    assert.equal(g.default_model, expected.default_model, `${grade}.default_model`);
    assert.equal(g.default_effort, expected.default_effort, `${grade}.default_effort`);
  }
  n++;
});

t("모든 등급의 default_model 순위가 min_model 이상이다", () => {
  for (const [grade, g] of Object.entries(policy.grades)) {
    rankAtLeast(policy.model_order, g.default_model, g.min_model, `${grade} model`);
  }
  n++;
});

t("모든 등급의 default_effort 순위가 min_effort 이상이다(min null이면 any)", () => {
  for (const [grade, g] of Object.entries(policy.grades)) {
    rankAtLeast(policy.effort_order, g.default_effort, g.min_effort, `${grade} effort`);
  }
  n++;
});

t("default_rule 설명이 있다", () => {
  assert.equal(typeof policy.default_rule, "string");
  assert.ok(policy.default_rule.length > 0);
  n++;
});

console.log(`PASS test-review-policy (${n} checks)`);
