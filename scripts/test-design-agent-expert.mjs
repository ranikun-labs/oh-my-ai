#!/usr/bin/env node
// RPL-616: 전문 기준(움직임·접근성·표기) 시험. 정본은 임시 저장소에 같은 모양의 글을 넣어 쓴다. 브라우저·네트워크를 쓰지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { EXPERT_RULES, MOTION_ASK, MOTION_CODE, locateRule, motionFacts } from "./design-agent/context.mjs";
import { expertRulesValid } from "./design-agent/evidence.mjs";
import { expertProduceBlock } from "./design-agent/prompts.mjs";
import { claimed, fakeAi, fresh, go, good, goal, pass, repo, verdict, withRules, REQUEST } from "./fixtures/design-agent/kit.mjs";

const CHECKLIST = "| ID | 구분 | 항목 | 방법 | 기준 |\n|---|---|---|---|---|\n| D4 | 장식 | 장식 항목-9001 | 방법 | 기준 |\n| X1 | 접근성 | 텍스트 대비 X1본문-8101 | 렌더 | 미달 0 |\n| X2 | 접근성 | 비텍스트 X2본문-8102 | 토큰 | 미달 0 |\n| M2 | 모드 | 가로 넘침 M2본문-8103 | 측정 | 0 |\n";
const MOTION = "# 움직임\n## 1. 공통\n### 1.1 시간과 이징\n시간 본문-7101\n### 1.2 감소 모드 (`prefers-reduced-motion`)\n감소 본문-7102\n### 1.3 금지\n금지 본문-7103\n### 1.4 다음\n다음 본문-7104\n### 1.11 불러오는 화면의 배치\n배치 본문-7111\n### 1.12 다음\n다음 본문-7112\n";
const GUIDE = "# 지침\n## 2. 다음\n다음 본문-6201\n## 3. 숫자·금액·날짜·시각 표기\n숫자 본문-6301\n## 4. 끝\n끝 본문-6401\n";

test("기준 목록: 여섯 개이고 정본 위치와 조건이 맞다", () => {
  assert.deepEqual(EXPERT_RULES.map(rule => rule.id), ["accessibility", "loading-layout", "motion-reduced", "motion-forbidden", "motion-timing", "number-format"]);
  assert.equal(EXPERT_RULES[0].rows, true);
  assert.equal(EXPERT_RULES[0].path, "docs/06-qa-checklist.md");
});

test("표 행: 머리글과 X행만 들어가고 D·M 행은 들어가지 않는다", () => {
  const rule = EXPERT_RULES[0];
  const found = locateRule(CHECKLIST, rule);
  assert.ok(found.body.includes("X1본문-8101") && found.body.includes("X2본문-8102"));
  assert.ok(found.body.includes("| ID | 구분"), "머리글");
  assert.ok(!found.body.includes("장식 항목-9001") && !found.body.includes("M2본문-8103"), "X행이 아닌 행");
  assert.deepEqual(locateRule("| ID | 구분 |\n|---|---|\n| D4 | 장식 |\n", rule), { reason: "정본에 이 표가 없음" });
});

test("절: 있으면 그 절만, 없으면 이유, 본문이 없으면 이유", () => {
  const motionRule = EXPERT_RULES[2];
  const found = locateRule(MOTION, motionRule);
  assert.ok(found.body.includes("감소 본문-7102") && !found.body.includes("금지 본문-7103"));
  assert.deepEqual(locateRule("# 없음\n", motionRule), { reason: "정본에 이 절이 없음" });
  assert.deepEqual(locateRule("### 1.2 감소 모드\n\n### 1.3 금지\n", motionRule), { reason: "본문 없음" });
});

test("조건 낱말: promotion·emotion·공개 전환에는 걸리지 않고 실제 움직임 표기는 걸린다", () => {
  for (const text of ["promotion 페이지", "emotion 도구", "공개 전환 일정", "<p>밝은 화면</p>"]) assert.equal(MOTION_CODE.test(text) || MOTION_ASK.test(text), false, text);
  for (const text of ["transition: opacity 1s", "animate-spin", "@keyframes x", "framer-motion", "<motion.div>", "motion-safe:transition", "화면 전환을 부드럽게", "전환 효과를 넣어 주세요"]) {
    assert.equal(MOTION_CODE.test(text) || MOTION_ASK.test(text), true, text);
  }
  assert.equal(MOTION_ASK.test("공개 전환"), false);
});

test("움직임 사실: 없음, all 두 표기, 1회성 긴 전환, infinite, 지연만 긴 것, var, 감소 모드", () => {
  assert.equal(motionFacts("<p>x</p>").line, "CSS에서 움직임 선언을 찾지 못함");
  assert.equal(motionFacts("<style>.a{transition: all .2s}</style>").transitionAll, 1);
  assert.equal(motionFacts("<style>.a{transition-property: all}</style>").transitionAll, 1);
  assert.equal(motionFacts("<style>.a{transition: opacity 500ms ease}</style>").longOneShot, 1);
  assert.equal(motionFacts("<style>.a{transition: opacity 1.2s ease}</style>").longOneShot, 1);
  assert.equal(motionFacts("<style>.a{transition: opacity 100ms ease 800ms}</style>").longOneShot, 0, "지연은 길이로 세지 않는다");
  const loop = motionFacts("<style>.a{animation: spin 1200ms linear infinite}</style>");
  assert.deepEqual([loop.infinite, loop.longOneShot], [1, 0], "반복은 1회성 길이에서 뺀다");
  assert.equal(motionFacts("<style>.a{transition: opacity var(--t)}</style>").unreadable, 1);
  const reduced = motionFacts("<style>@media (prefers-reduced-motion: reduce){.a{transition:none}}</style>");
  assert.equal(reduced.reducedRule, true);
  assert.equal(motionFacts(null).status, "unknown");
});

test("전문 기준 블록: 넣은 것이나 받지 못한 것이 있을 때만, 조건에 안 맞은 것은 말하지 않는다", () => {
  assert.equal(expertProduceBlock({ expert: [{ status: "SKIPPED", label: "감소 모드", reason: "조건" }] }), "");
  const text = expertProduceBlock({ expert: [{ status: "PASS", label: "접근성 기준" }, { status: "NOT_RUN", label: "움직임 금지", reason: "정본에 이 절이 없음" }, { status: "SKIPPED", label: "숫자", reason: "조건" }] });
  assert.match(text, /받지 못한 전문 기준: 움직임 금지, 정본에 이 절이 없음/);
  assert.ok(!text.includes("숫자"));
  assert.match(expertProduceBlock({ expert: [{ status: "NOT_RUN", label: "접근성 기준", reason: "정본에서 읽지 못함" }] }), /받지 못한 전문 기준: 접근성 기준/);
});

test("예전 기록은 통과하고, 있는 기록은 형식이 깨지면 실패한다", () => {
  assert.equal(expertRulesValid({}), true);
  assert.equal(expertRulesValid({ expert_rules: [{ id: "accessibility", label: "접근성", status: "PASS", reason: null, sha: "a".repeat(40) }] }), true);
  assert.equal(expertRulesValid({ expert_rules: [{ id: "accessibility", label: "접근성", status: "DONE", reason: null }] }), false);
  assert.equal(expertRulesValid({ expert_rules: [{ id: "x", label: "y", status: "PASS", sha: "not-a-sha" }] }), false);
  assert.equal(expertRulesValid({ expert_rules: "text" }), false);
});

test("실행: 접근성 표만 넣고, 조건에 안 맞는 기준은 빼며, 제작·평가 요청문에 각각 블록과 원문이 실린다", async () => {
  const w = withRules({ "docs/06-qa-checklist.md": CHECKLIST, "docs/rules/motion.md": MOTION, "docs/04-guidelines.md": GUIDE });
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w });
  assert.equal(r.run.result, "DELIVERED");
  const rules = Object.fromEntries(r.run.expert_rules.map(row => [row.id, row.status]));
  assert.equal(rules.accessibility, "PASS");
  assert.equal(rules["motion-forbidden"], "SKIPPED");
  assert.equal(rules["number-format"], "SKIPPED");
  assert.ok(r.run.expert_rules.every(row => row.status !== "PASS" || /^[0-9a-f]{40,64}$/.test(row.sha)));
  const [produce, evaluate] = [ai.calls[0].prompt, ai.calls[1].prompt];
  assert.ok(produce.includes("<전문 기준>") && produce.includes("X1본문-8101") && !produce.includes("M2본문-8103"));
  assert.ok(evaluate.includes("<전문 기준 평가>") && evaluate.includes("X2본문-8102") && evaluate.includes("움직임 사실"));
  assert.ok(!produce.includes("<전문 기준 평가>") && !evaluate.includes("<전문 기준>"));
  assert.ok(!produce.includes("금지 본문-7103") && !produce.includes("숫자 본문-6301"), "조건에 안 맞는 절은 넣지 않는다");
});

test("정본 문장은 실행기 코드에 복사되지 않는다", () => {
  for (const file of ["context.mjs", "prompts.mjs", "cli.mjs", "evidence.mjs", "design-steps.mjs"]) {
    const code = fs.readFileSync(path.join(import.meta.dirname, "design-agent", file), "utf8");
    for (const marker of ["시간 본문-7101", "감소 본문-7102", "배치 본문-7111", "숫자 본문-6301", "X1본문-8101"]) assert.ok(!code.includes(marker), `${file}: ${marker}`);
  }
});

// ---- 2차 수정 시험(고치기 전에는 실패해야 함) ----

test("움직임 사실 2차: 주석은 빼고, 쉼표 항목마다 따로 세며, 없으면 '선언을 찾지 못함'이라고 적는다", () => {
  assert.equal(motionFacts("<style>/* transition: all 900ms */</style>").line, "CSS에서 움직임 선언을 찾지 못함");
  assert.equal(motionFacts("<p>x</p>").line, "CSS에서 움직임 선언을 찾지 못함");
  const list = motionFacts("<style>.a{transition: opacity 1s, all 100ms}</style>");
  assert.deepEqual([list.transitionAll, list.longOneShot], [1, 1]);
  const mixed = motionFacts("<style>.a{animation: f 900ms, s 1s infinite}</style>");
  assert.deepEqual([mixed.longOneShot, mixed.infinite], [1, 1]);
  assert.equal(motionFacts("<style>.a{transition-property: all}</style>").transitionAll, 1);
});

test("한국어 낱말: 프로모션·이모션은 걸리지 않고 애니메이트·페이드·슬라이드로는 걸린다", () => {
  for (const text of ["프로모션 배너", "이모션 아이콘"]) assert.equal(MOTION_ASK.test(text) || MOTION_CODE.test(text), false, text);
  for (const text of ["애니메이트 효과", "페이드 인", "슬라이드로 보여 주세요"]) assert.equal(MOTION_ASK.test(text), true, text);
});

test("숫자 조건 2차: 설정 칸이 없어도 요청문에 숫자·금액·날짜 표기가 있으면 넣는다", async () => {
  const w = withRules({ "docs/06-qa-checklist.md": CHECKLIST, "docs/rules/motion.md": MOTION, "docs/04-guidelines.md": GUIDE });
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w, request: "금액 표기를 고쳐 주세요" });
  assert.equal(r.run.expert_rules.find(row => row.id === "number-format").status, "PASS");
});

test("평가 직전 움직임 2차: 제작 AI가 넣은 움직임을 평가·수정 요청문에 §1.2·1.3 원문으로 싣고 단계·버전을 남긴다", async () => {
  const w = withRules({ "docs/06-qa-checklist.md": CHECKLIST, "docs/rules/motion.md": MOTION, "docs/04-guidelines.md": GUIDE });
  const ai = fakeAi(claimed({}, "<style>.a{transition: all 900ms}</style>"), { output: verdict({ issues: [goal("배치")] }) }, claimed({}, "<p>고침</p>"), pass);
  const r = await go(ai, { w });
  assert.equal(r.run.result, "DELIVERED");
  assert.ok(!ai.calls[0].prompt.includes("감소 본문-7102"), "제작 요청문에는 넣지 않는다");
  assert.ok(ai.calls[1].prompt.includes("감소 본문-7102") && ai.calls[1].prompt.includes("금지 본문-7103"), "평가 요청문");
  assert.equal(ai.calls.length, 4, "제작, 평가, 수정, 재평가");
  assert.ok(ai.calls[2].prompt.includes("감소 본문-7102") && ai.calls[2].prompt.includes("금지 본문-7103"), "수정 요청문");
  assert.ok(ai.calls[3].prompt.includes("감소 본문-7102"), "재평가 요청문");
  const late = r.run.expert_rules.filter(row => row.stage === "evaluate");
  assert.deepEqual(late.map(row => [row.id, row.status, row.version]), [["motion-timing", "PASS", 1], ["motion-reduced", "PASS", 1], ["motion-forbidden", "PASS", 1]]);
});

test("평가 직전 움직임 2차: 상한을 넘으면 받지 못한 전문 기준으로 알린다", async () => {
  const big = MOTION.replace("감소 본문-7102", "감소 본문-7102" + "가".repeat(130000));
  const w = withRules({ "docs/06-qa-checklist.md": CHECKLIST, "docs/rules/motion.md": big, "docs/04-guidelines.md": GUIDE });
  const ai = fakeAi(claimed({}, "<style>.a{transition: all 900ms}</style>"), pass);
  const r = await go(ai, { w });
  const row = r.run.expert_rules.find(item => item.id === "motion-reduced" && item.stage === "evaluate");
  assert.deepEqual([row.status, row.reason], ["NOT_RUN", "글자 수 상한을 넘어 넣지 못함"]);
  assert.ok(ai.calls[1].prompt.includes("받지 못한 전문 기준: 감소 모드"));
});

test("로딩 조건 끝까지: 화면 상태에 loading이 있으면 §1.11을 제작 요청문에 넣는다", async () => {
  const w = withRules({ "docs/06-qa-checklist.md": CHECKLIST, "docs/rules/motion.md": MOTION, "docs/04-guidelines.md": GUIDE }, (config) => {
    config.products.sample.screens.list.states = ["default", "loading"];
  });
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w });
  assert.equal(r.run.result, "DELIVERED");
  assert.equal(r.run.expert_rules.find(row => row.id === "loading-layout").status, "PASS");
  assert.ok(ai.calls[0].prompt.includes("배치 본문-7111"));
});

test("준비 저장소를 만드는 commit은 백그라운드 정리(maintenance)를 띄우지 않는다", () => {
  const dir = fresh("trace");
  const trace = path.join(dir, "git.trace");
  const before = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  try {
    repo("trace", { "marker.txt": `표식-${path.basename(dir)}\n` });
  } finally {
    if (before === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = before;
  }
  const log = fs.readFileSync(trace, "utf8");
  assert.ok(log.includes("commit"), "추적 기록에 commit 호출이 있어야 한다");
  assert.doesNotMatch(log, /maintenance run|gc --auto/);
});
