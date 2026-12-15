#!/usr/bin/env node
// RPL-395: 검수 등급표(config/review-policy.json v2)를 검증한다. 실제 GitHub·네트워크에 접근하지 않는다.
// - 공개 텍스트(legacy 블록 밖)에 실제 모델 이름이 없어야 한다(Owner 결정 2026-12-08).
// - legacy 블록(DEC-077 이행용)의 기본값은 최소치(min_*)를 만족하고 DEC-077 값과 일치해야 한다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = resolve(here, "..", "config", "review-policy.json");
const policy = JSON.parse(readFileSync(POLICY_PATH, "utf8"));

const GRADES = ["low", "standard", "high", "gate", "expert"];

// DEC-077 표(legacy 블록 전용)를 이름 대신 정책의 순서 목록 위치로 적는다(이 테스트 파일에 모델 이름을 두지 않는다).
// low = 두 번째 계열, standard·gate = 최상위 계열. 강도: standard = 가장 낮은 강도(low), gate = medium, low = 없음.
const topFamily = policy.legacy.model_order[policy.legacy.model_order.length - 1];
const secondFamily = policy.legacy.model_order[1];
const DEC_077 = {
  low: { default_model: secondFamily, default_effort: null },
  standard: { default_model: topFamily, default_effort: policy.effort_order[0] },
  gate: { default_model: topFamily, default_effort: policy.effort_order[1] },
};

// 금지 이름: legacy 블록의 model_order(정책이 가진 계열 이름)에서 읽고, 일반 접두사(gpt-, claude-)만 더한다.
// 구체 코드명을 이 테스트에 적지 않는다(공개 텍스트에 들어가면 안 되는 이름은 정책 파일에서만 온다).
const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BANNED_WORDS = [...policy.legacy.model_order, "gpt-", "claude-"];
const MODEL_NAME_PATTERNS = BANNED_WORDS.map((w) => (w.endsWith("-")
  ? new RegExp(`\\b${escapeRe(w)}`, "i")
  : new RegExp(`\\b${escapeRe(w)}\\b`, "i")));
const hasModelName = (text) => MODEL_NAME_PATTERNS.some((re) => re.test(text));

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

t("버전 2이고 등급이 low·standard·high·gate·expert 다섯 개다", () => {
  assert.equal(policy.version, 2);
  assert.deepEqual(Object.keys(policy.grades).sort(), [...GRADES].sort());
  for (const grade of GRADES) {
    assert.equal(typeof policy.grades[grade].examples, "string", `${grade}.examples`);
    assert.equal(typeof policy.grades[grade].criteria, "string", `${grade}.criteria`);
    assert.equal(typeof policy.grades[grade].rounds, "string", `${grade}.rounds`);
  }
  n++;
});

t("공개 텍스트(legacy 블록 밖)에 실제 모델 이름이 없다", () => {
  const { legacy, ...publicPart } = policy;
  assert.ok(legacy, "legacy 블록이 있어야 한다");
  const text = JSON.stringify(publicPart);
  const hits = MODEL_NAME_PATTERNS.filter((re) => re.test(text)).map(String);
  assert.deepEqual(hits, [], `공개 텍스트에 모델 이름이 있다: ${hits.join(", ")}`);
  n++;
});

t("검사 패턴이 실제로 동작한다(legacy에는 이름이 있고, 가짜 이름은 통과한다)", () => {
  assert.equal(hasModelName(JSON.stringify(policy.legacy)), true, "legacy 블록에는 이름이 있어야 검사가 의미 있다");
  assert.equal(hasModelName("prov-a-m1 prov-b-m2 example-small"), false);
  assert.equal(hasModelName("gpt-x"), true);
  n++;
});

t("legacy 블록에 deprecated 표시와 제거 조건이 있다", () => {
  assert.match(policy.legacy.deprecated, /DEC-077 이행용/);
  assert.match(policy.legacy.deprecated, /비공개 review_grades가 설치·확인되면 제거/);
  n++;
});

t("legacy 기본값이 DEC-077 표와 일치한다", () => {
  for (const [grade, expected] of Object.entries(DEC_077)) {
    const g = policy.legacy.grades[grade];
    assert.equal(g.default_model, expected.default_model, `${grade}.default_model`);
    assert.equal(g.default_effort, expected.default_effort, `${grade}.default_effort`);
  }
  assert.deepEqual(Object.keys(policy.legacy.grades).sort(), ["gate", "low", "standard"]);
  n++;
});

t("legacy 모든 등급의 default_model 순위가 min_model 이상이다", () => {
  for (const [grade, g] of Object.entries(policy.legacy.grades)) {
    rankAtLeast(policy.legacy.model_order, g.default_model, g.min_model, `${grade} model`);
  }
  n++;
});

t("legacy 모든 등급의 default_effort 순위가 min_effort 이상이다(min null이면 any)", () => {
  for (const [grade, g] of Object.entries(policy.legacy.grades)) {
    rankAtLeast(policy.effort_order, g.default_effort, g.min_effort, `${grade} effort`);
  }
  n++;
});

t("규칙(rules)에 상향 전용·병합≠GATE·같은 등급 대체·한도 오류 반복 금지가 있다", () => {
  assert.match(policy.rules.raise_only, /올릴 수만/);
  assert.match(policy.rules.merge_is_not_gate, /병합 자체는 등급을 올리는 사유가 아니다/);
  assert.match(policy.rules.same_grade_substitution, /하향이 아니다/);
  assert.match(policy.rules.same_grade_substitution, /같은 고정 HEAD/);
  assert.match(policy.rules.usage_limit, /같은 호출을 반복하지 않는다/);
  n++;
});

t("default_rule 설명이 있다", () => {
  assert.equal(typeof policy.default_rule, "string");
  assert.ok(policy.default_rule.length > 0);
  n++;
});

// RPL-366: 외부 검수 등급은 low·standard·gate 까지만 열고, gate 는 gate_repos 저장소에서만 쓸 수 있다(코드가 dev·경계를 따로 본다).
t("external_review: 허용 등급은 low·standard·gate 이고 gate_repos 가 있으며 high·expert 는 없다", () => {
  assert.deepEqual(policy.external_review.allowed_grades, ["low", "standard", "gate"]);
  assert.deepEqual(policy.external_review.gate_repos, ["ranikun-labs/oh-my-ai"]);
  assert.ok(!policy.external_review.allowed_grades.includes("high"));
  assert.ok(!policy.external_review.allowed_grades.includes("expert"));
  n++;
});

console.log(`PASS test-review-policy (${n} checks)`);
