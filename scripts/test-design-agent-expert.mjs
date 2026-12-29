#!/usr/bin/env node
// RPL-616: 전문 기준(움직임·접근성·표기) 시험. 정본은 임시 저장소에 같은 모양의 글을 넣어 쓴다. 브라우저·네트워크를 쓰지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { BlockedError, EXPERT_RULES, MOTION_ASK, MOTION_CODE, collectContext, collectKnowledge, createSourceReader, loadConfig, locateRule, measureInput, motionFacts } from "./design-agent/context.mjs";
import { QUALITY_RULES, qualityRulesFor } from "./design-agent/plan.mjs";
import { sha256 } from "./design-agent/context.mjs";
const EXPERT_KIND = "expert-rule", INTRO_KIND = "copy-intro";
import { verifyRun, expertRulesValid } from "./design-agent/evidence.mjs";
import { previewContext } from "./design-agent/design-steps.mjs";
import { askedSchema, evaluatePrompt, expertProduceBlock, producePrompt } from "./design-agent/prompts.mjs";
import {
  call as callOf, claimed, cli, EMPHASIS, fakeAi, fakeClaude, fakeVerify, forge, fresh, go, good, goal, html, LEVEL, NO_CLAIMS, pass, planAnswers, planOf, repo, shownBy, verdict, withRules, REQUEST,
} from "./fixtures/design-agent/kit.mjs";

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

// ---- 넣으려 했지만 빠진 디자인 규칙을 앞쪽 한 줄로 알린다(RPL-616). 상태·종료 코드·--json 구조는 바뀌지 않는다. ----
const EXIT_OF = { DELIVERED: 0, DELIVERED_WITH_LIMITS: 3, INCOMPLETE: 4, BLOCKED: 5, FAILED: 1, INVALIDATED: 1 };
const RULE_FILES = (decoration = LEVEL) => ({ "docs/06-qa-checklist.md": CHECKLIST, "docs/rules/motion.md": MOTION, "docs/04-guidelines.md": GUIDE, "docs/02-foundation.md": EMPHASIS, "docs/rules/decoration.md": decoration });
// 표현 강도 절을 3000자로 불린다. 상한을 기본 입력 + 1000자로 낮추면 이 절만 넣지 못한다.
const BIG_LEVEL = LEVEL.replace("강도 본문-3301", `강도 본문-3301${"가".repeat(3000)}`);
const MISSED_LINE = "전달 못한 디자인 규칙 1개: 화면 목적별 브랜드 표현 강도(docs/rules/decoration.md §1.3)(글자 수 상한을 넘어 넣지 못함). 이 규칙 없이 만든 결과임";
const withLimit = (decoration, mutateLimit) => withRules(RULE_FILES(decoration), config => { config.limits.contextChars = mutateLimit; });
const limitFor = w => previewContext({ configPath: w.configPath, productId: "sample", screenId: "list", request: REQUEST }).input.chars + 1000;

test("전달 못한 규칙 줄: 상한 때문에 표현 강도 절이 빠지면 status·verify에 한 줄로 나오고 상태·종료 코드는 그대로다", async () => {
  const plain = withRules(RULE_FILES());
  const limit = limitFor(plain);
  const r = await go(fakeAi(good, pass), { w: withLimit(BIG_LEVEL, limit) });
  assert.deepEqual(r.run.expression_rules.map(row => [row.id, row.status]), [["expression-level", "NOT_RUN"], ["emphasis", "PASS"]]);
  for (const command of ["status", "verify"]) {
    const shown = shownBy(command, r.runDir);
    assert.equal(shown.stderr, "");
    assert.equal(shown.status, EXIT_OF[fakeVerify(r.runDir).status], "종료 코드는 전과 같다");
    const lines = shown.stdout.split("\n"), at = lines.findIndex(line => line.startsWith("제품 자료:"));
    assert.equal(lines[at + 1], MISSED_LINE, `${command}: 제품 자료 줄 바로 아래`);
    assert.equal(lines.filter(line => line.startsWith("전달 못한 디자인 규칙")).length, 1, "같은 줄은 한 번만");
  }
});

test("전달 못한 규칙 줄: 빠진 규칙이 없거나 해당 없음·의도한 제외뿐이면 줄이 없다", async () => {
  const full = await go(fakeAi(good, pass), { w: withRules(RULE_FILES()) });
  for (const command of ["status", "verify"]) assert.doesNotMatch(shownBy(command, full.runDir).stdout, /전달 못한 디자인 규칙/);
  // 부분 수정은 전략 자료를 일부러 뺀다. 그 제외와 해당 없음(SKIPPED) 기준은 세지 않는다.
  const partial = await go(fakeAi(good, pass), { w: withRules(RULE_FILES()), request: `요청 유형: 부분 수정\n${REQUEST}` });
  assert.ok(partial.run.omitted_sources.some(item => item.reason === "not_needed_for_partial"), "의도한 제외가 실제로 있다");
  assert.ok(partial.run.expert_rules.some(row => row.status === "SKIPPED"), "해당 없음 기준이 실제로 있다");
  for (const command of ["status", "verify"]) assert.doesNotMatch(shownBy(command, partial.runDir).stdout, /전달 못한 디자인 규칙/);
});

test("전달 못한 규칙 줄: 같은 규칙은 뒤 기록 하나만 세고, 옛 기록·깨진 기록에서 멈추지 않는다", async () => {
  const r = await go(fakeAi(good, pass), { w: withRules(RULE_FILES()) });
  forge(r.runDir, run => { run.expert_rules.unshift({ id: "accessibility", label: "접근성 기준", status: "NOT_RUN", reason: "앞 기록" }); });
  assert.notEqual(verifyRun(r.runDir).status, "INVALIDATED", "앞 기록이 있는 것도 유효한 기록이다");
  assert.doesNotMatch(shownBy("status", r.runDir).stdout, /전달 못한 디자인 규칙/, "앞 기록의 빠짐은 뒤의 통과로 덮인다");
  const damaged = [run => { run.expert_rules = "깨짐"; }, run => { run.expression_rules = "깨짐"; run.required_rules = 3; }, run => { delete run.expert_rules; delete run.expression_rules; delete run.required_rules; }];
  for (const edit of damaged) {
    const d = await go(fakeAi(good, pass), { w: withRules(RULE_FILES()) });
    forge(d.runDir, edit);
    for (const command of ["status", "verify"]) {
      const shown = shownBy(command, d.runDir);
      assert.equal(shown.stderr, "", "멈추지 않는다");
      assert.equal(shown.status, EXIT_OF[verifyRun(d.runDir).status]);
      assert.ok(shown.stdout.split("\n").length >= 3);
    }
  }
});

test("전달 못한 규칙 줄: --json 출력은 구조와 내용이 그대로이고 줄은 들어가지 않는다", async () => {
  const limit = limitFor(withRules(RULE_FILES()));
  const r = await go(fakeAi(good, pass), { w: withLimit(BIG_LEVEL, limit) });
  const json = spawnSync(process.execPath, [cli, "status", r.runDir, "--json"], { encoding: "utf8" });
  assert.equal(json.status, EXIT_OF[fakeVerify(r.runDir).status]);
  const body = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(body), ["status", "product_application", "reasons", "run_dir", "kind", "run"]);
  assert.doesNotMatch(json.stdout, /전달 못한 디자인 규칙/);
});

test("전달 못한 규칙 줄: run 출력에도 나오고 AI를 부르지 않는 자료 확인에는 받지 못한 자료 아래에 나온다", async () => {
  const w = withLimit(BIG_LEVEL, limitFor(withRules(RULE_FILES())));
  const request = fresh("request") + "/r.txt";
  fs.writeFileSync(request, REQUEST);
  const context = spawnSync(process.execPath, [cli, "context", "--product", "sample", "--screen", "list", "--request-file", request, "--config", w.configPath], { encoding: "utf8" });
  assert.equal(context.status, 0, context.stderr);
  const lines = context.stdout.split("\n"), missing = lines.findIndex(line => line.startsWith("받지 못한 자료:")), line = lines.findIndex(item => item.startsWith("전달 못할 디자인 규칙"));
  assert.ok(line > missing && line < lines.findIndex(item => item.startsWith("넣을 글자 수:")), "받지 못한 자료 블록 안, 글자 수 줄 앞");
  assert.equal(lines[line], "전달 못할 디자인 규칙 1개: 화면 목적별 브랜드 표현 강도(docs/rules/decoration.md §1.3)(글자 수 상한을 넘어 넣지 못함). 이 규칙 없이 만들게 됨");
  const clean = spawnSync(process.execPath, [cli, "context", "--product", "sample", "--screen", "list", "--request-file", request, "--config", withRules(RULE_FILES()).configPath], { encoding: "utf8" });
  assert.doesNotMatch(clean.stdout, /전달 못할 디자인 규칙/);

  const { file } = fakeClaude(`if(process.argv.includes("--json-schema")){fs.readdirSync(".").forEach((name,i)=>{use("t"+i,{file_path:name});got("t"+i)});reply({modelUsage:{"claude-opus-5-6":{}},structured_output:${JSON.stringify(planAnswers({ schema: askedSchema({ words: [], gaps: [], missing: null, withPlan: true }) }, ["m375.png", "d1440.png"], verdict()))}})}else{fs.writeFileSync("plan.json",${JSON.stringify(planOf())});fs.writeFileSync("index.html",${JSON.stringify(html())});fs.writeFileSync("claims.json",${JSON.stringify(NO_CLAIMS)});reply({modelUsage:{"claude-opus-5-6":{}},})}`);
  const env = { ...process.env, OH_MY_AI_CLAUDE_BIN: file, OH_MY_AI_DESIGN_MODEL: "" };
  const base = ["--product", "sample", "--screen", "list", "--request-file", request, "--config", w.configPath, "--model", "claude-opus-5-6"];
  const text = spawnSync(process.execPath, [cli, "run", ...base, "--out", fresh("state")], { encoding: "utf8", env });
  assert.match(text.stdout, /^전달 못한 디자인 규칙 1개: 화면 목적별 브랜드 표현 강도/m);
  const json = spawnSync(process.execPath, [cli, "run", ...base, "--out", fresh("state"), "--json"], { encoding: "utf8", env });
  assert.doesNotMatch(json.stdout, /전달 못한 디자인 규칙/);
  assert.deepEqual(Object.keys(JSON.parse(json.stdout)), ["status", "product_application", "reasons", "run_dir", "kind", "run"]);
});

const CONTEXT_KEYS = ["status", "product", "screen", "name", "modes", "states", "missing", "gaps", "request_outputs", "required", "content_contract", "colors", "request_type", "ux_plan", "copy", "blind_test", "omitted_sources", "experience", "expression_rules", "required_rules", "input", "sources", "views", "ai_calls"];

test("전달 못한 규칙 줄: context는 빠진 전문 기준을 알리고 --json 키는 그대로다", () => {
  const files = RULE_FILES();
  delete files["docs/06-qa-checklist.md"];
  const req = path.join(fresh("request"), "r.txt");
  fs.writeFileSync(req, REQUEST);
  const base = ["context", "--product", "sample", "--screen", "list", "--request-file", req, "--config", withRules(files).configPath];
  const human = spawnSync(process.execPath, [cli, ...base], { encoding: "utf8" });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^전달 못할 디자인 규칙 1개: 접근성 기준\(docs\/06-qa-checklist\.md 표 X행\)\(.+\)\. 이 규칙 없이 만들게 됨$/m);
  const json = spawnSync(process.execPath, [cli, ...base, "--json"], { encoding: "utf8" });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(Object.keys(JSON.parse(json.stdout)), CONTEXT_KEYS);
  assert.doesNotMatch(json.stdout, /전달 못할 디자인 규칙/);
});

test("전달 못한 규칙 줄: 시안이 없거나 기록이 무효인 실행에는 '이 규칙 없이 만든 결과임'을 붙이지 않는다", async () => {
  const LINE = /^전달 못한 디자인 규칙 1개: 화면 목적별 브랜드 표현 강도\(docs\/rules\/decoration\.md §1\.3\)\(글자 수 상한을 넘어 넣지 못함\)\.$/m;
  const plain = withRules(RULE_FILES());
  const limit = limitFor(plain);
  const tampered = await go(fakeAi(good, pass), { w: withLimit(BIG_LEVEL, limit) });
  fs.appendFileSync(path.join(tampered.runDir, "versions", `v${tampered.run.final_version}`, "index.html"), " ");
  assert.equal(verifyRun(tampered.runDir).status, "INVALIDATED");
  assert.match(shownBy("status", tampered.runDir).stdout, LINE);
  assert.doesNotMatch(shownBy("status", tampered.runDir).stdout, /이 규칙 없이 만든 결과임/);
  const noVersion = await go(fakeAi(good, pass), { w: withLimit(BIG_LEVEL, limit) });
  forge(noVersion.runDir, run => { run.final_version = null; });
  assert.match(shownBy("verify", noVersion.runDir).stdout, LINE);
  assert.doesNotMatch(shownBy("verify", noVersion.runDir).stdout, /이 규칙 없이 만든 결과임/);
  const made = await go(fakeAi(good, pass), { w: withLimit(BIG_LEVEL, limit) });
  assert.match(shownBy("status", made.runDir).stdout, /\(글자 수 상한을 넘어 넣지 못함\)\. 이 규칙 없이 만든 결과임$/m);
});

// ---- 소개 화면 전문 기준: 소개 화면의 새 화면·재설계에만 절을 더하고, 업무 화면·부분 수정은 예전과 같다. ----
const INTRO_MOTION = "# 움직임\n## 1. 공통\n### 1.1 시간과 이징\n시간 본문-7101\n### 1.2 감소 모드 (`prefers-reduced-motion`)\n감소 본문-7102\n### 1.3 금지\n금지 본문-7103\n### 1.11 불러오는 화면의 배치\n배치 본문-7111\n### 1.12 화면 쓰임새: 업무 화면과 소개 화면\n소개 본문-7112\n### 1.13 움직임 패턴 고르기 (권장)\n고르기 본문-7113\n### 1.14 다음\n다음 본문-7114\n## 2. 끝\n끝\n";
const INTRO_LAYOUT = "# 반응형\n## 1. 정식\n### 1.1 구성 패턴 고르기 (권장)\n구성 본문-7201\n### 1.2 다음\n다음 본문-7202\n## 2. 끝\n끝\n";
const INTRO_DECORATION = "# 장식\n## 1. 허용\n### 1.1 장식 개수와 자리 기준\n개수 본문-7301\n### 1.2 브랜드 표현 면과 정보를 담은 브랜드 머리 면\n면 본문-7302\n### 1.3 화면 목적별 브랜드 표현 강도\n강도 본문-7303\n## 2. 끝\n끝\n";
const INTRO_FILES = { "docs/rules/motion.md": INTRO_MOTION, "docs/rules/responsive-layout.md": INTRO_LAYOUT, "docs/rules/decoration.md": INTRO_DECORATION };
const INTRO_IDS = ["intro-motion", "intro-motion-pattern", "intro-layout", "intro-decoration-count", "intro-decoration-face"];
const PART_REQUEST = `${REQUEST}\n요청 유형: 부분 수정`;
/** surface와 상한을 정한 시험 저장소. 움직임·반응형·장식 정본은 같은 모양의 글을 넣는다. */
const surfaceWorld = (surface, limit = 120000) => withRules(INTRO_FILES, config => {
  if (surface !== "none") Object.assign(config.products.sample.screens.list, { surface });
  config.limits.contextChars = limit;
});
function knowledgeFor(w, request = REQUEST) {
  const config = loadConfig(w.configPath), reader = createSourceReader(config);
  const context = collectContext({ config, reader, productId: "sample", screenId: "list", request });
  const knowledge = collectKnowledge({ config, context, request });
  return { context, knowledge };
}
const allText = context => context.bundle.documents().map(doc => doc.text).join("\n");

test("소개 화면 새 화면: 소개 절은 파일로, 감소·금지 절은 요청문에 실리고 역할 문장이 바뀐다", () => {
  const { context, knowledge } = knowledgeFor(surfaceWorld("intro"));
  const status = Object.fromEntries(knowledge.expert.map(row => [row.id, row.status]));
  for (const id of [...INTRO_IDS, "motion-reduced", "motion-forbidden"]) assert.equal(status[id], "PASS", id);
  const text = allText(context);
  for (const marker of ["감소 본문-7102", "금지 본문-7103"]) assert.ok(text.includes(marker), marker);
  const given = context.expertFiles.map(file => file.text).join("\n");
  for (const marker of ["소개 본문-7112", "고르기 본문-7113", "구성 본문-7201", "개수 본문-7301", "면 본문-7302"]) assert.ok(given.includes(marker) && !text.includes(marker), `${marker}: 파일로만 준다`);
  assert.ok(!text.includes("다음 본문-7114") && !given.includes("다음 본문-7114"), "다음 절은 싣지 않는다");
  const prompt = producePrompt({ context, request: REQUEST });
  assert.ok(prompt.includes("처음 온 사람이 제품을 이해하고 직접 써 보고 싶게 만드는"), "소개 역할 문장");
  assert.ok(!prompt.includes("기존 제품의 화면을 개선하는"), "기존 화면 개선 문장은 빠진다");
  assert.ok(prompt.includes("현재 화면이 있으면 그 기능과 필요한 정보를 빠뜨리지 않는다"), "정보 보존 문장은 남는다");
});

test("업무 화면·surface 없음·부분 수정: 소개 절과 소개 문장이 없고 기준 목록은 예전과 같다", () => {
  const cases = [["task", REQUEST], [undefined, REQUEST], ["none", REQUEST], ["intro", PART_REQUEST]];
  for (const [surface, request] of cases) {
    const { context, knowledge } = knowledgeFor(surfaceWorld(surface ?? "none"), request);
    assert.deepEqual(knowledge.expert.map(row => row.id), EXPERT_RULES.map(rule => rule.id), `${surface}: 기록 행 목록`);
    assert.ok(!allText(context).includes("소개 본문-7112") && !allText(context).includes("구성 본문-7201"), `${surface}: 소개 절 없음`);
    const prompt = producePrompt({ context, request });
    assert.ok(!prompt.includes("처음 온 사람이"), `${surface}: 소개 문장 없음`);
    assert.ok(prompt.includes("너는 기존 제품의 화면을 개선하는 시니어 프로덕트 디자이너다."), `${surface}: 기존 문장 그대로`);
  }
});

test("소개 화면 상한: 상한을 좁히면 빠진 절이 NOT_RUN으로 남고 받지 못한 기준 안내에 나오며 본문을 자르지 않는다", () => {
  const full = knowledgeFor(surfaceWorld("intro")).context;
  const total = measureInput({ context: full, request: REQUEST, limit: Infinity }).chars;
  let found = null;
  for (let cut = 0; cut <= 40 && !found; cut += 1) {
    try {
      const { context, knowledge } = knowledgeFor(surfaceWorld("intro", total - cut * 150));
      const missed = knowledge.expert.filter(row => INTRO_IDS.includes(row.id) && row.status === "NOT_RUN");
      if (missed.length > 0) found = { context, missed };
    } catch (error) {
      if (error.name !== "BlockedError") throw error;
    }
  }
  assert.ok(found, "상한을 좁혀 소개 절 하나 이상이 빠지는 조건을 찾아야 한다");
  assert.equal(found.missed[0].reason, "파일 목차를 넣을 자리가 없어 목차와 파일을 모두 주지 않음");
  assert.deepEqual([found.context.expertFiles, found.context.expertToc], [[], ""], "목차만 남거나 파일만 남지 않는다");
  // 빠진 절의 본문 표식은 글에 없어야 한다(잘린 절이 들어가지 않는다). 남은 절은 그대로 있다.
  const marker = { "intro-motion": "소개 본문-7112", "intro-motion-pattern": "고르기 본문-7113", "intro-layout": "구성 본문-7201", "intro-decoration-count": "개수 본문-7301", "intro-decoration-face": "면 본문-7302" };
  const text = allText(found.context);
  for (const row of found.missed) assert.ok(!text.includes(marker[row.id]), `${row.id} 본문이 들어가지 않음`);
  assert.ok(found.context.expert.some(row => row.status === "PASS" && INTRO_IDS.includes(row.id)) || found.missed.length === INTRO_IDS.length, "남은 소개 절은 그대로 있다");
  // 받지 못한 기준 안내에 빠진 절의 NOT_RUN 이유가 나온다.
  assert.match(expertProduceBlock(found.context), /받지 못한 전문 기준: .*목차와 파일을 모두 주지 않음/);
});

test("제품 계약과 기초 규칙: 소개 화면에서도 필수 규칙은 모두 PASS이고 전체 목록에 남는다", () => {
  const { context } = knowledgeFor(surfaceWorld("intro"));
  assert.ok(context.requiredRules.length > 0);
  assert.ok(context.requiredRules.every(row => row.status === "PASS"), JSON.stringify(context.requiredRules));
});

test("finish 설명: 소개 화면일 때만 한 줄이 더해지고 나머지 품질 기준은 그대로다", () => {
  const line = "- (소개 화면만) 글과 구분선만 이어지고 제품 모습이 보이지 않으면 finish를 below로 한다.";
  assert.equal(qualityRulesFor(false), QUALITY_RULES);
  assert.equal(qualityRulesFor(true).replace(`\n${line}`, ""), QUALITY_RULES);
  assert.ok(qualityRulesFor(true).includes(line));
});

test("좁은 기본값 요청: 소개 화면이라도 유형을 적지 않은 색·문구만 바꾸는 요청에는 소개 기준을 더하지 않는다", () => {
  const { context, knowledge } = knowledgeFor(surfaceWorld("intro"), "색상만 바꿔 주세요");
  assert.equal(context.requestType.source, "default");
  assert.deepEqual(knowledge.expert.map(row => row.id), EXPERT_RULES.map(rule => rule.id));
  assert.ok(producePrompt({ context, request: "색상만 바꿔 주세요" }).startsWith("너는 기존 제품의 화면을 개선하는"));
});

test("소개 화면 부분 수정 평가: finish 한 줄이 붙지 않아 변경 전 평가 요청문과 같다", () => {
  const plan = { items: [], assumptions: [] };
  const { context } = knowledgeFor(surfaceWorld("intro"), PART_REQUEST);
  const evaluated = evaluatePrompt({ context, request: PART_REQUEST, images: [], defects: [], notices: [], exceptions: [], plan });
  assert.ok(!evaluated.includes("(소개 화면만)"), "소개 화면만 붙는 finish 한 줄은 부분 수정 평가에 없다");
  // 같은 입력을 소개 화면이 아닌 설정으로 만든 평가 요청문과 글자 단위로 같아야 한다(변경 전 동작과 같다).
  const plain = knowledgeFor(surfaceWorld("task"), PART_REQUEST).context;
  // 두 시험 저장소는 경로만 다르므로 경로 조각을 지우고 본다. 글은 한 글자도 다르지 않아야 한다.
  const clean = text => text.replace(/(design|product)-\d+/g, "$1-N").replace(/\/[^\s'"`)\]]+/g, "<PATH>").replace(/[0-9a-f]{8,}/g, "<HEX>");
  assert.equal(clean(evaluated), clean(evaluatePrompt({ context: plain, request: PART_REQUEST, images: [], defects: [], notices: [], exceptions: [], plan })));
});

// ---- 소개 절은 기존 자료 뒤에 남은 자리에만 넣는다(회귀 시험). 기존 자료 목록과 상태는 소개 화면이어도 업무 화면과 같다. ----
const NEW_SCREEN = "요청 유형: 새 화면\n소개 화면을 새로 만들어 주세요";
const GROUP = ["motion-reduced", "motion-forbidden", "intro-motion", "intro-motion-pattern"];
const VOICE_TEXT = `${"말투 본문 담백하게 쓴다-4401. ".repeat(90)}`;
const voiceWorld = (surface, limit) => withRules(INTRO_FILES, config => {
  if (surface !== "none") Object.assign(config.products.sample.screens.list, { surface });
  config.limits.contextChars = limit;
});
const voiceWorldFiles = (surface, limit) => withRules({ ...INTRO_FILES, "voice.md": VOICE_TEXT }, config => {
  config.products.sample.voice = [{ repo: config.designSystem.repo, path: "voice.md" }];
  if (surface !== "none") Object.assign(config.products.sample.screens.list, { surface });
  config.limits.contextChars = limit;
});
/** 기존 자료의 목록. 소개 절 종류는 뺀다. 같은 파일에 소개 절이 함께 실린 것은 글 해시 없이 이름과 종류만 본다. */
const existingOf = context => context.bundle.documents()
  .map(doc => ({ doc, kinds: doc.kinds.filter(kind => kind !== EXPERT_KIND && kind !== INTRO_KIND) }))
  .filter(({ kinds }) => kinds.length > 0)
  .map(({ doc, kinds }) => `${doc.label.replace(/(design|product)-\d+/g, "$1-N")}|${kinds.join(",")}|${doc.kinds.includes(EXPERT_KIND) || doc.kinds.includes("expression-rule") ? "-" : sha256(doc.text)}`);
const runAt = (w, request) => { try { return knowledgeFor(w, request); } catch (error) { if (error instanceof BlockedError || error.name === "BlockedError") return null; throw error; } };

test("회귀: 소개 화면이어도 기존 자료(문구·말투·사례 등)의 목록과 글은 업무 화면과 같다(여유·좁은 상한)", () => {
  const roomy = runAt(voiceWorldFiles("task", 120000), NEW_SCREEN);
  const need = measureInput({ context: roomy.context, request: NEW_SCREEN, limit: Infinity }).chars;
  for (const limit of [120000, need + 100, need + 400, need - 200]) {
    const task = runAt(voiceWorldFiles("task", limit), NEW_SCREEN), intro = runAt(voiceWorldFiles("intro", limit), NEW_SCREEN);
    if (!task) continue;
    assert.ok(intro, `${limit}: 업무 화면이 되면 소개 화면도 막히지 않는다`);
    assert.deepEqual(existingOf(intro.context), existingOf(task.context), `${limit}: 기존 자료가 밀리지 않는다`);
    assert.deepEqual(intro.knowledge.experience?.status, task.knowledge.experience?.status, `${limit}: 사례 상태`);
  }
});

test("회귀: 말투(voice)를 등록한 새 화면 소개 요청이 상한 때문에 막히지 않는다", () => {
  const roomy = runAt(voiceWorldFiles("task", 120000), NEW_SCREEN);
  const need = measureInput({ context: roomy.context, request: NEW_SCREEN, limit: Infinity }).chars;
  for (const limit of [need + 100, need + 400]) {
    const task = runAt(voiceWorldFiles("task", limit), NEW_SCREEN), intro = runAt(voiceWorldFiles("intro", limit), NEW_SCREEN);
    if (!task) continue;
    assert.ok(intro, `${limit}: 막히지 않는다`);
    assert.equal(intro.context.bundle.documents().some(doc => doc.kinds.includes("voice")), task.context.bundle.documents().some(doc => doc.kinds.includes("voice")), `${limit}: 말투가 업무 화면과 같이 들어간다`);
  }
});

test("짝: 권하는 움직임 절은 감소·금지 절이 모두 요청문에 있을 때만 준다(상한을 좁혀 가며)", () => {
  const full = runAt(voiceWorldFiles("intro", 120000), NEW_SCREEN).context;
  const total = measureInput({ context: full, request: NEW_SCREEN, limit: Infinity }).chars;
  let seen = 0;
  for (let cut = 0; cut <= 60; cut += 1) {
    const out = runAt(voiceWorldFiles("intro", total - cut * 120), NEW_SCREEN);
    if (!out) continue;
    const status = Object.fromEntries(out.knowledge.expert.map(row => [row.id, row.status]));
    const limits = GROUP.slice(0, 2).every(id => status[id] === "PASS"), advice = GROUP.slice(2).map(id => status[id]);
    assert.equal(advice[0], advice[1], `cut ${cut}: 권장 두 절은 함께 움직인다`);
    assert.ok(limits || advice[0] === "NOT_RUN", `cut ${cut}: 제한 없이 권장만 주면 안 된다`);
    if (advice[0] === "NOT_RUN") {
      seen += 1;
      const block = expertProduceBlock(out.context);
      assert.match(block, /받지 못한 전문 기준: 소개 화면 쓰임새\(움직임\)/, "누락 안내에 나온다");
      assert.ok(!allText(out.context).includes("소개 본문-7112") && !out.context.expertFiles.some(file => file.id.startsWith("intro-motion")), "빠진 권장 절은 본문도 파일도 없다");
    }
  }
  assert.ok(seen > 0, "짝이 빠지는 상한을 한 번은 만나야 한다");
});

// ---- 평가 한도: 소개 화면은 평가에 실제로 싣는 글자로 따로 센다. 지식을 파일로 주는 것과 별개의 시험이다. ----
const TIMING = "시간 본문-7101", LATE_IDS = ["motion-timing", "motion-reduced", "motion-forbidden"];
const INTRO_MARKS = { "intro-motion": "소개 본문-7112", "intro-motion-pattern": "고르기 본문-7113", "intro-layout": "구성 본문-7201", "intro-decoration-count": "개수 본문-7301", "intro-decoration-face": "면 본문-7302" };
const MOVING = "<style>.a{transition: opacity 600ms}</style>";
const fixing = { output: verdict({ issues: [goal("배치")] }) };
/** 제작에만 싣는 큰 절차 문서(skillRefs)가 상한을 거의 채운 저장소. 그 문서는 평가에 싣지 않는다. room은 소개 절을 넣기 전에 남는 자리다. */
function tightWorld(room, { surface = "intro", files = {}, change = () => {} } = {}) {
  const make = limit => withRules({ "docs/06-qa-checklist.md": CHECKLIST, ...INTRO_FILES, "docs/skill.md": `# 절차\n${"절차 본문-8801 ".repeat(400)}\n`, ...files }, config => {
    config.skillRefs = [{ repo: "design-system", path: "docs/skill.md" }];
    Object.assign(config.products.sample.screens.list, { surface });
    config.limits.contextChars = limit;
    change(config);
  });
  const plain = make(120000), saved = JSON.parse(fs.readFileSync(plain.configPath, "utf8"));
  saved.products.sample.screens.list.surface = "task";
  fs.writeFileSync(plain.configPath, JSON.stringify(saved));
  return make(measureInput({ context: knowledgeFor(plain).context, request: REQUEST, limit: Infinity }).chars + room);
}

test("평가 한도: 제작 자료가 상한을 채워도 평가에는 소개 절 5개와 움직임 기준 3개가 모두 실린다", async () => {
  const w = tightWorld(0), ai = fakeAi(claimed({}, MOVING), pass);
  const r = await go(ai, { w });
  const evaluate = ai.calls[1].prompt;
  for (const marker of [...Object.values(INTRO_MARKS), TIMING, "감소 본문-7102", "금지 본문-7103"]) assert.ok(evaluate.includes(marker), marker);
  assert.ok(!evaluate.includes("절차 본문-8801") && ai.calls[0].prompt.includes("절차 본문-8801"), "큰 문서는 제작에만 실린다");
  const status = Object.fromEntries(r.run.evaluation_rules.map(row => [row.id, row.status]));
  for (const id of [...INTRO_IDS, ...LATE_IDS, "accessibility"]) assert.equal(status[id], "PASS", id);
  assert.ok(r.run.evaluation_input.chars <= r.run.evaluation_input.limit);
  assert.doesNotMatch(evaluate, /받지 못한 전문 기준/, "평가에 실은 기준을 받지 못했다고 적지 않는다");
  assert.doesNotMatch(shownBy("status", r.runDir).stdout, /평가 기준 빠짐/);
});

test("평가 한도: 평가에 실제로 싣는 자료가 상한을 넘을 때만 빠지고, 첫머리에 평가 기준 빠짐으로 알린다", async () => {
  const w = tightWorld(0, { files: { "docs/rules/decoration.md": INTRO_DECORATION.replace("면 본문-7302", `면 본문-7302${"가".repeat(20000)}`) } }), ai = fakeAi(good, pass);
  const r = await go(ai, { w });
  assert.deepEqual(r.run.evaluation_rules.filter(row => row.status === "NOT_RUN").map(row => [row.id, row.reason]), [["intro-decoration-face", "글자 수 상한을 넘어 넣지 못함"]]);
  assert.ok(!ai.calls[1].prompt.includes("면 본문-7302"), "자른 원문을 싣지 않는다");
  assert.match(ai.calls[1].prompt, /받지 못한 전문 기준: 브랜드 표현 면, 글자 수 상한을 넘어 넣지 못함/);
  for (const command of ["status", "verify"]) assert.match(shownBy(command, r.runDir).stdout, /^평가 기준 빠짐 1개: 브랜드 표현 면\(글자 수 상한을 넘어 넣지 못함\)\. 이 기준 없이 평가함$/m);
});

test("평가 한도: 뒤늦은 움직임 기준은 평가와 수정에 따로 넣고 따로 기록한다", async () => {
  // 제작 자료에 시간 기준이 들어갈 자리가 없다. 평가에는 들어가고 수정에는 못 들어간다.
  const long = INTRO_MOTION.replace(TIMING, `${TIMING}${"가".repeat(3000)}`);
  const w = tightWorld(2000, { files: { "docs/rules/motion.md": long } }), ai = fakeAi(claimed({}, MOVING), fixing, claimed({}, `${MOVING}<p>고침</p>`), pass);
  const r = await go(ai, { w });
  assert.equal(ai.calls.length, 4);
  assert.ok(ai.calls[1].prompt.includes(TIMING) && ai.calls[3].prompt.includes(TIMING), "평가와 재평가에는 있다");
  assert.ok(!ai.calls[2].prompt.includes(TIMING), "수정에는 자리가 없다");
  assert.match(ai.calls[2].prompt, /받지 못한 전문 기준: 시간과 이징\(.+\), 글자 수 상한을 넘어 넣지 못함/);
  assert.doesNotMatch(ai.calls[3].prompt, /받지 못한 전문 기준: 시간과 이징/, "수정의 빠짐을 평가에 옮기지 않는다");
  assert.deepEqual(r.run.expert_rules.filter(row => row.id === "motion-timing").map(row => [row.stage ?? "produce", row.status]), [["produce", "SKIPPED"], ["revise", "NOT_RUN"]]);
  assert.deepEqual(r.run.evaluation_rules.filter(row => row.id === "motion-timing").map(row => [row.stage, row.status]), [["evaluate", "PASS"]]);
  assert.match(shownBy("status", r.runDir).stdout, /^전달 못한 디자인 규칙 .*수정 단계 시간과 이징/m);
  // 자리가 있으면 수정에도 원문이 들어간다.
  const roomy = fakeAi(claimed({}, MOVING), fixing, claimed({}, `${MOVING}<p>고침</p>`), pass);
  const full = await go(roomy, { w: tightWorld(9000, { files: { "docs/rules/motion.md": long } }) });
  assert.ok(!roomy.calls[0].prompt.includes(TIMING) && roomy.calls[2].prompt.includes(TIMING));
  assert.equal(full.run.expert_rules.find(row => row.id === "motion-timing" && row.stage === "revise").status, "PASS");
});

test("평가 한도: 업무 화면과 부분 수정은 따로 세지 않고 예전 기록 그대로다", async () => {
  for (const [surface, request] of [["task", REQUEST], ["intro", PART_REQUEST]]) {
    const r = await go(fakeAi(claimed({}, MOVING), pass), { w: tightWorld(0, { surface }), request });
    assert.equal(r.run.evaluation_rules, undefined);
    assert.equal(r.run.evaluation_input, undefined);
    assert.deepEqual(r.run.expert_rules.filter(row => row.stage).map(row => row.stage), ["evaluate", "evaluate", "evaluate"]);
  }
});

// ---- 온디맨드 전문 지식: 소개 절을 작업 폴더의 원문 파일로 준다. 아래 이름의 번호는 완료 조건 번호다. ----
const FILE_NAMES = INTRO_IDS.map(id => `references/${id}.md`);
const numbered = (text, from = 1, to = Infinity) => text.split("\n").map((line, index) => [index + 1, line]).filter(([at]) => at >= from && at <= to);
const readDir = dir => (fs.existsSync(path.join(dir, "references")) ? Object.fromEntries(fs.readdirSync(path.join(dir, "references")).sort().map(name => [`references/${name}`, fs.readFileSync(path.join(dir, "references", name), "utf8")])) : null);
/** 답마다 작업 폴더의 파일을 기록한다. pick은 [이름, 원문] 목록에서 읽기 기록을 만든다. */
const reading = (spec, pick = files => Object.entries(files).map(([name, text]) => ({ path: name, edited: false, lines: numbered(text) }))) => {
  const answer = request => { answer.files = readDir(request.workDir); return { ...spec, result: { ...spec.result, textReads: answer.files && pick ? pick(answer.files) : null } }; };
  return answer;
};
const FIXED = () => claimed({}, `${MOVING}<p>고침</p>`);
/** 실행기가 n번째로 만드는 전문 지식 폴더에서 한 파일을 쓰지 못하게 하거나(null) 다른 글로 쓴다. */
async function spoiling(nth, body, run) {
  const real = fs.writeFileSync, dirs = new Set();
  fs.writeFileSync = (file, data, ...rest) => {
    if (typeof file === "string" && path.basename(path.dirname(file)) === "references" && dirs.add(path.dirname(file)).size === nth && file.endsWith("intro-motion.md")) return body === null ? undefined : real(file, body, ...rest);
    return real(file, data, ...rest);
  };
  try { return await run(); } finally { fs.writeFileSync = real; }
}

test("완료 조건 1·2: 필수 규칙과 조건부 기준의 목록과 원문 해시는 소개 절을 파일로 줘도 그대로다", () => {
  const task = knowledgeFor(tightWorld(3000, { surface: "task" })).context, w = tightWorld(3000), intro = knowledgeFor(w).context;
  const plain = rows => rows.map(({ id, status, sha256: hash, ranges }) => ({ id, status, hash, ranges }));
  assert.deepEqual(plain(intro.requiredRules), plain(task.requiredRules));
  assert.deepEqual(plain(intro.expression), plain(task.expression));
  const prompt = producePrompt({ context: intro, request: REQUEST });
  for (const rule of EXPERT_RULES.filter(item => ["accessibility", "motion-reduced", "motion-forbidden"].includes(item.id))) {
    const body = locateRule(fs.readFileSync(path.join(w.design, rule.path), "utf8"), rule).body;
    for (const line of body.split("\n")) assert.ok(prompt.includes(line), `${rule.id}: 원문 그대로 ${line}`);
    assert.equal(intro.expert.find(row => row.id === rule.id).via, "prompt");
  }
  for (const row of intro.requiredRules) {
    const lines = fs.readFileSync(path.join(w.design, row.path), "utf8").split("\n"), body = row.ranges.map(([start, end]) => lines.slice(start, end + 1).join("\n")).join("\n");
    assert.equal(sha256(body), row.sha256);
    for (const line of body.split("\n")) assert.ok(prompt.includes(line), `${row.id}: ${line}`);
  }
});

test("완료 조건 3: 45,000자에서 멈추지 않고 소개 절 5개가 요청문이나 파일로 전달된다", async () => {
  const long = Object.fromEntries(Object.entries(INTRO_FILES).map(([file, text]) => [file, text.replace(/(소개|고르기) 본문-\d+/g, found => `${found}${"긴 설명 ".repeat(400)}`)]));
  const build = filler => tightWorld(0, { files: { ...long, "docs/skill.md": `# 절차\n${filler}\n` }, change: config => { config.limits.contextChars = 45000; config.designRefs = [...config.designRefs, { repo: "design-system", path: "docs/rules/responsive-layout.md" }]; } });
  const base = measureInput({ context: knowledgeFor(build("가")).context, request: REQUEST, limit: Infinity }).chars;
  const ai = fakeAi(reading(claimed({}, MOVING)), fixing, reading(FIXED()), pass), r = await go(ai, { w: build("가".repeat(45000 - base - 200)) });
  assert.equal(r.run.limits.contextChars, 45000);
  assert.ok(r.run.input.chars <= 45000 && r.run.input.chars > 44500, String(r.run.input.chars));
  assert.equal(r.run.halt, null);
  const rows = r.run.expert_rules.filter(row => INTRO_IDS.includes(row.id));
  assert.deepEqual(rows.map(row => [row.id, row.status, row.via]), INTRO_IDS.map(id => [id, "PASS", id === "intro-layout" ? "prompt" : "file"]), "요청문에 이미 있는 구성 절은 파일로 또 주지 않는다");
  const files = readDirOf(ai.calls[0]);
  for (const [id, marker] of Object.entries(INTRO_MARKS)) assert.equal(ai.calls[0].prompt.includes(marker), id === "intro-layout", id);
  assert.deepEqual(files, FILE_NAMES.filter(name => !name.includes("layout")));
});
/** 가짜 AI가 부른 때의 목차에서 파일 이름을 읽는다. */
function readDirOf(call) { return [...call.prompt.matchAll(/^- (references\/\S+\.md): .+ 읽는다\(\d+자\)$/gm)].map(match => match[1]); }

test("완료 조건 3: 파일은 정본 원문 그대로이고 제작·형식 재시도·수정에 같은 파일과 목차를 준다", async () => {
  const crlf = INTRO_DECORATION.replaceAll("\n", "\r\n"), w = tightWorld(4000, { files: { "docs/rules/decoration.md": crlf } });
  const answers = [reading({ files: { "plan.json": "깨짐" } }), reading(claimed({}, MOVING)), reading(FIXED())];
  const ai = fakeAi(answers[0], answers[1], fixing, answers[2], pass), r = await go(ai, { w });
  assert.deepEqual(ai.calls.map(call => call.step), ["produce-v1", "produce-v1", "evaluate-v1", "revise-v2", "evaluate-v2"]);
  assert.deepEqual(Object.keys(answers[0].files), [...FILE_NAMES].sort());
  for (const answer of answers) assert.deepEqual(answer.files, answers[0].files);
  assert.equal(answers[0].files["references/intro-decoration-count.md"], "### 1.1 장식 개수와 자리 기준\r\n개수 본문-7301\r", "줄 끝 표시까지 정본 그대로");
  assert.ok(INTRO_MOTION.includes(answers[0].files["references/intro-motion.md"]));
  for (const file of r.run.expert_files.files) assert.equal(sha256(answers[0].files[file.name]), file.sha256);
  const toc = text => text.match(/<전문 지식 파일>[\s\S]*?<\/전문 지식 파일>/)[0];
  assert.equal(new Set([ai.calls[0], ai.calls[1], ai.calls[3]].map(call => toc(call.prompt))).size, 1);
  assert.ok(toc(ai.calls[0].prompt).length <= 1000);
  assert.equal(r.run.expert_files.toc_chars, toc(ai.calls[0].prompt).length);
  assert.equal(r.run.input.files.find(file => file.label === "(전문 지식 파일 목차)").chars, r.run.expert_files.toc_chars, "목차도 한도에 센다");
  assert.deepEqual(ai.calls[0].allowedTools, ["Read", "Write", "Edit"]);
  assert.deepEqual([r.run.open_defects.filter(item => item.id === "deliverable"), r.step("produce").files_dropped], [[], []], "실행기가 준 파일은 받지 않은 파일이 아니다");
});

test("완료 조건 4: 말투 문서를 넣어도 말투가 밀리지 않고 자리가 없으면 목차와 파일을 함께 뺀다", () => {
  const roomy = runAt(voiceWorldFiles("task", 120000), NEW_SCREEN), need = measureInput({ context: roomy.context, request: NEW_SCREEN, limit: Infinity }).chars;
  const seen = new Set();
  for (const room of [100, 300, 700, 3000]) {
    const { context } = runAt(voiceWorldFiles("intro", need + room), NEW_SCREEN);
    assert.ok(allText(context).includes("말투 본문 담백하게 쓴다-4401"), `${room}: 말투가 있다`);
    assert.ok(measureInput({ context, request: NEW_SCREEN, limit: Infinity }).chars <= need + room);
    assert.equal(context.expertFiles.length === 0, context.expertToc === "", `${room}: 목차와 파일은 함께 있거나 함께 없다`);
    seen.add(context.expertFiles.length > 0);
  }
  assert.deepEqual([...seen].sort(), [false, true]);
});

test("완료 조건 4: 제한 기준이 요청문에 없으면 짝이 되는 권장 파일을 제작과 수정 모두에서 주지 않는다", async () => {
  const huge = "가".repeat(9000);
  const cases = [
    [{ "docs/rules/decoration.md": INTRO_DECORATION.replace("강도 본문-7303", `강도 본문-7303${huge}`) }, ["intro-decoration-face"], "expression-level"],
    [{ "docs/rules/motion.md": INTRO_MOTION.replace("금지 본문-7103", `금지 본문-7103${huge}`) }, ["intro-motion", "intro-motion-pattern"], "motion-forbidden"],
    [{ "docs/rules/motion.md": INTRO_MOTION.replace("### 1.2 감소 모드 (`prefers-reduced-motion`)\n감소 본문-7102\n", "") }, ["intro-motion", "intro-motion-pattern"], "motion-reduced"],
  ];
  for (const [files, held, limit] of cases) {
    const w = tightWorld(0, { files, change: config => { config.limits.contextChars += limit === "expression-level" ? 0 : 3000; } });
    if (limit === "expression-level") { const saved = JSON.parse(fs.readFileSync(w.configPath, "utf8")); saved.limits.contextChars = saved.limits.contextChars - 9000 + 3000; fs.writeFileSync(w.configPath, JSON.stringify(saved)); }
    const answers = [reading(claimed({}, MOVING)), reading(FIXED())], ai = fakeAi(answers[0], fixing, answers[1], pass), r = await go(ai, { w });
    const rows = [...r.run.expert_rules.filter(row => !row.stage), ...r.run.expression_rules];
    assert.equal(rows.find(row => row.id === limit).status, "NOT_RUN", limit);
    for (const answer of answers) assert.deepEqual(Object.keys(answer.files), FILE_NAMES.filter(name => !held.some(id => name === `references/${id}.md`)).sort(), limit);
    for (const id of held) assert.match(rows.find(row => row.id === id).reason, new RegExp(limit));
    assert.match(shownBy("status", r.runDir).stdout, /^전달 못한 디자인 규칙 .*함께 지킬 제한 기준/m);
  }
});

test("완료 조건 5: 외부 지침을 켜도 파일 목차 때문에 새로 멈추지 않는다", async () => {
  const world = limit => tightWorld(0, { change: config => { config.externalGuidance = { enabled: true }; config.limits.contextChars = limit; } });
  const blocked = await go(fakeAi(), { w: world(16000) });
  assert.equal(blocked.run.result, "BLOCKED");
  const [, used, reserve] = blocked.run.halt.reason.match(/넘습니다\((\d+) \/ \d+, 우리 움직임 절 (\d+)자/).map(Number), toc = blocked.run.expert_files.toc_chars, need = used + reserve;
  assert.ok(toc > 0);
  const tight = reading(good), withdrawn = await go(fakeAi(tight, pass), { w: world(need - 1) });
  assert.notEqual(withdrawn.run.result, "BLOCKED");
  assert.equal(tight.files, null, "파일도 주지 않는다");
  assert.deepEqual([withdrawn.run.expert_files, withdrawn.run.expert_file_use], [{ toc_chars: 0, files: [] }, undefined]);
  assert.ok(withdrawn.run.expert_rules.filter(row => INTRO_IDS.includes(row.id)).every(row => row.status === "NOT_RUN" && /외부 지침/.test(row.reason)));
  const enough = reading(good), kept = await go(fakeAi(enough, pass), { w: world(need) });
  assert.deepEqual(Object.keys(enough.files), [...FILE_NAMES].sort());
  assert.ok(kept.run.external.prompts[0].chars > 0);
  assert.equal((await go(fakeAi(), { w: world(need - toc - 1) })).run.result, "BLOCKED", "목차가 없어도 모자라면 지금처럼 멈춘다");
  // 상한을 훑어도 AI를 부른 뒤에 멈추는 경우가 없다.
  for (const limit of [need - toc, need - 1, need, need + 700]) {
    const ai = fakeAi(claimed({}, `<form></form>${MOVING}`), fixing, claimed({}, `<form></form>${MOVING}<p>고침</p>`), pass), r = await go(ai, { w: world(limit) });
    assert.deepEqual([ai.calls.length, r.run.halt], [4, null], String(limit));
  }
});

test("완료 조건 6: 평가 요청문에는 원문이 있고 목차, 파일 경로, 읽음 기록은 없다", async () => {
  const w = tightWorld(4000), said = "references/intro-motion.md";
  const plan = planOf({ order: { text: `${said}와 intro-layout.md를 보고 정한 순서` } });
  const answer = claimed({ quotes: [{ source: said, text: "금지 본문-7103" }], additions: [{ name: "새 장면", basis: "source", source: said }] }, MOVING);
  const seen = reading({ ...answer, files: { ...answer.files, "plan.json": plan } }), ai = fakeAi(seen, fixing, reading(FIXED()), pass);
  await go(ai, { w });
  for (const call of ai.calls.filter(item => item.step.startsWith("evaluate"))) {
    for (const marker of [...Object.values(INTRO_MARKS), TIMING, "감소 본문-7102", "금지 본문-7103"]) assert.ok(call.prompt.includes(marker), marker);
    for (const id of INTRO_IDS) assert.ok(!call.prompt.includes(`${id}.md`), `${call.step}: ${id}.md`);
    assert.doesNotMatch(call.prompt, /references\/|전문 지식 파일|전문 지식 미확인|읽지 않음|전체 읽음/);
    assert.ok(!call.seen.includes("references"), "평가 폴더에 파일을 두지 않는다");
  }
  assert.ok(ai.calls[1].prompt.includes("새 장면") && ai.calls[1].prompt.includes("보고 정한 순서"), "제작 AI의 말 자체는 전달된다");
});

test("완료 조건 7: 업무 화면, 부분 수정, 소개 화면의 부분 수정에는 목차, 파일, 새 기록이 없다", async () => {
  for (const [surface, request] of [["task", REQUEST], ["none", REQUEST], ["task", PART_REQUEST], ["intro", PART_REQUEST], ["intro", "색상만 바꿔 주세요"]]) {
    const w = withRules({ "docs/06-qa-checklist.md": CHECKLIST, ...INTRO_FILES }, config => { if (surface !== "none") Object.assign(config.products.sample.screens.list, { surface }); });
    const ai = fakeAi(claimed({}, MOVING), fixing, FIXED(), pass), r = await go(ai, { w, request });
    assert.deepEqual([ai.calls[0].seen, ai.calls[2].seen], [[], ["claims.json", "index.html", "m375.png"]], `${surface}: 작업 폴더 목록`);
    for (const call of ai.calls) assert.doesNotMatch(call.prompt, /전문 지식 파일|references\/|소개 본문-7112/);
    for (const key of ["expert_files", "expert_file_use", "evaluation_rules", "evaluation_input"]) assert.equal(r.run[key], undefined, key);
    assert.ok(r.run.expert_rules.every(row => row.via === undefined));
    assert.ok(!r.run.input.files.some(file => file.label.includes("목차")));
  }
});

test("완료 조건 8: 읽지 않음, 일부, 전체, 알 수 없음을 다르게 적고 시안은 남기며 활용을 통과로 적지 않는다", async () => {
  const only = make => files => [{ path: "references/intro-motion.md", edited: false, lines: numbered(files["references/intro-motion.md"]), ...make }];
  const cases = [
    ["not_read", () => []], ["partial", only({ lines: [[1, "### 1.12 화면 쓰임새: 업무 화면과 소개 화면"]] })], ["full", only({})],
    ["unknown", null], ["unknown", only({ lines: [] })], ["unknown", only({ lines: [[1, "지어낸 줄"], [2, "다른 줄"]] })], ["not_read", only({ edited: true })],
  ];
  for (const [expected, pick] of cases) {
    const ai = fakeAi(reading(good, pick), pass), r = await go(ai, { w: tightWorld(4000) });
    assert.equal(ai.calls.length, 2, "이 이유만으로 다시 부르지 않는다");
    assert.equal(r.run.final_version, 1, "시안은 남는다");
    const [use] = r.run.expert_file_use;
    assert.equal(use.files.find(file => file.name === "references/intro-motion.md").read, expected);
    assert.equal(use.applied, "확인 안 함");
    for (const command of ["status", "verify"]) {
      const lines = shownBy(command, r.runDir).stdout.split("\n"), at = lines.findIndex(line => line.startsWith("전문 지식 미확인(제작 1판): 파일 5개 중 "));
      assert.ok(at > 0 && at < 8, `${command}: 첫머리`);
      assert.match(lines[at], /결과에 반영됐는지는 확인 안 함$/);
    }
    assert.equal(verifyRun(r.runDir).status, "INCOMPLETE", "가짜 AI 실행은 완료로 세지 않는다");
  }
  const all = await go(fakeAi(reading(good), pass), { w: tightWorld(4000) });
  assert.match(shownBy("status", all.runDir).stdout, /^전문 지식 파일\(제작 1판\): 5개 모두 원문 전체를 연 기록이 있음\. 결과에 반영됐는지는 확인 안 함$/m);
  assert.doesNotMatch(shownBy("status", all.runDir).stdout, /전문 지식 미확인/);
  // 반영됐다거나, 주지 않은 파일이나 하지 않은 호출을 읽었다고 고친 기록은 무효다.
  const edits = [run => { run.expert_file_use[0].applied = "PASS"; }, run => { run.expert_file_use[0].files[0].name = "references/other.md"; }, run => { run.expert_file_use[0].files[0].read = "used"; }, run => { run.expert_file_use[0].attempt = 2; }, run => { run.expert_files.files.pop(); }, run => { run.expert_rules[0].via = "말"; }];
  for (const edit of edits) {
    const r = await go(fakeAi(reading(good), pass), { w: tightWorld(4000) });
    assert.deepEqual(forge(r.runDir, edit).reasons, ["expert_files_invalid"]);
  }
  const old = await go(fakeAi(good, pass), { w: tightWorld(4000) });
  forge(old.runDir, run => { for (const key of ["expert_files", "expert_file_use", "evaluation_rules", "evaluation_input"]) delete run[key]; for (const row of run.expert_rules) delete row.via; });
  assert.deepEqual(fakeVerify(old.runDir).reasons, [], "이 칸이 없는 옛 기록은 통과한다");
});

test("완료 조건 8: 어댑터는 읽기 응답이 돌려준 줄만 모으고, 도구 기록이 깨지면 알 수 없음이다", async () => {
  const start = 'fs.mkdirSync("references");fs.writeFileSync("references/a.md","첫 줄\\n둘째 줄");const text=v=>[{type:"text",text:v}];';
  const reads = async body => (await fakeClaude(`${start}${body};reply({})`).adapter.run(callOf())).textReads;
  const row = (lines, edited = false) => ({ path: "references/a.md", edited, lines });
  assert.deepEqual(await reads('use("1",{file_path:"references/a.md"});got("1","     1\\t첫 줄\\n     2\\t둘째 줄\\n\\n<system-reminder>덧붙은 말</system-reminder>")'), [row([[1, "첫 줄"], [2, "둘째 줄"]])]);
  assert.deepEqual(await reads('use("1",{file_path:process.cwd()+"/references/a.md",offset:2});got("1",text("     2\\u2192둘째 줄"))'), [row([[2, "둘째 줄"]])], "요청 범위가 아니라 돌아온 줄");
  assert.deepEqual(await reads('use("1",{file_path:"references/a.md"});got("1",text("성공"))'), [row([])], "성공 표시만으로는 읽은 줄이 없다");
  assert.deepEqual(await reads('use("1",{file_path:"references/a.md"});got("1",text("1\\t첫 줄"),{is_error:true})'), [], "실패한 읽기");
  assert.deepEqual(await reads('use("0",{file_path:"references/a.md"},"Edit");got("0",text("ok"));use("1",{file_path:"references/a.md"});got("1",text("1\\t첫 줄"))'), [row([[1, "첫 줄"]], true)], "고친 뒤 읽기");
  assert.deepEqual(await reads('use("0",{file_path:"references/a.md"},"Edit");got("0",text("no"),{is_error:true});use("1",{file_path:"references/a.md"});got("1",text("1\\t첫 줄"))'), [row([[1, "첫 줄"]])], "고치지 못했으면 그대로");
  assert.equal(await reads('use("1",{file_path:"references/a.md"});got("1",text("1\\t첫 줄"));process.stdout.write("{깨진 줄\\n")'), null);
  assert.equal(await reads('use("1",{file_path:"references/a.md"})'), null, "응답 없는 요청");
});

test("완료 조건 8: 실패한 시도의 읽음도 시도별로 남고, AI가 고치거나 지운 파일은 기록하고 다음 단계는 새 사본을 쓴다", async () => {
  const first = request => { fs.writeFileSync(path.join(request.workDir, "references/intro-motion.md"), "바꿈"); fs.rmSync(path.join(request.workDir, "references/intro-layout.md")); fs.writeFileSync(path.join(request.workDir, "references/extra.md"), "새 파일"); return { files: { "plan.json": "깨짐" }, result: { textReads: [] } }; };
  const second = reading({ ...claimed({}, MOVING) }), revise = reading(FIXED(), () => []);
  const r = await go(fakeAi(first, request => ({ ...second(request), files: { ...claimed({}).files, "references/extra.md": "새 파일" } }), fixing, revise, pass), { w: tightWorld(4000) });
  assert.deepEqual(r.run.expert_file_use.map(use => [use.step, use.version, use.attempt, [...new Set(use.files.map(file => file.read))]]), [["produce", 1, 1, ["not_read"]], ["produce", 1, 2, ["full"]], ["revise", 2, 1, ["not_read"]]]);
  const after = Object.fromEntries(r.run.expert_file_use[0].files.map(file => [file.name, file.after]));
  assert.deepEqual([after["references/intro-motion.md"], after["references/intro-layout.md"], after["references/intro-motion-pattern.md"]], ["changed", "missing", "same"]);
  assert.deepEqual(second.files, revise.files, "다음 시도와 단계는 정본 사본을 다시 받는다");
  assert.deepEqual(r.step("produce").files_dropped.map(item => item.file), ["references/extra.md"], "AI가 새로 만든 파일만 받지 않은 파일이다");
  const shown = shownBy("status", r.runDir).stdout;
  assert.match(shown, /references\/intro-motion\.md 읽지 않음\(AI가 고침\), .*references\/intro-layout\.md 읽지 않음\(AI가 지움\)/);
  assert.match(shown, /^전문 지식 미확인\(수정 2판\)/m);
  // 비용 상한에 걸려 시안이 없어도 읽음은 남고 지금처럼 미완료로 끝난다.
  const spent = await go(fakeAi(reading({ result: { status: "BUDGET", reason: "call_budget_exceeded" } })), { w: tightWorld(4000) });
  assert.deepEqual([spent.run.result, spent.run.expert_file_use[0].files[0].read], ["INCOMPLETE", "full"]);
});

for (const [number, label, body, reason] of [[9, "파일 없음", null, "expert_file_missing"], [10, "해시 불일치", "다른 글", "expert_file_changed"]]) {
  test(`완료 조건 ${number}: ${label}이면 그 시도의 AI 호출은 0회다. 제작·형식 재시도는 막힘, 수정은 앞 판을 두고 미완료`, async () => {
    const full = `${reason}:references/intro-motion.md`, w = tightWorld(4000);
    const none = fakeAi(), produce = await spoiling(1, body, () => go(none, { w }));
    assert.deepEqual([none.calls.length, produce.run.result, produce.run.halt.reason, produce.run.expert_file_use], [0, "BLOCKED", full, undefined]);
    assert.deepEqual(produce.run.ai_calls.map(call => [call.step, call.attempt, call.status, call.reason]), [["produce-v1", 1, "NOT_RUN", full]]);
    const once = fakeAi(reading({ files: { "plan.json": "깨짐" } })), retry = await spoiling(2, body, () => go(once, { w }));
    assert.deepEqual([once.calls.length, retry.run.result, retry.run.halt.reason], [1, "BLOCKED", full]);
    assert.deepEqual(retry.run.ai_calls.map(call => [call.attempt, call.status]), [[1, "FORMAT_ERROR"], [2, "NOT_RUN"]]);
    const two = fakeAi(reading(claimed({}, MOVING)), fixing), revise = await spoiling(2, body, () => go(two, { w }));
    assert.deepEqual([two.calls.length, revise.run.result, revise.run.halt.step, revise.run.halt.reason, revise.run.final_version], [2, "INCOMPLETE", "revise", full, 1]);
    assert.match(fs.readFileSync(path.join(revise.runDir, "versions/v1/index.html"), "utf8"), /opacity 600ms/, "앞 판이 그대로 있다");
    // 의견만 남은 수정이 멈추면 지금 규칙대로 평가를 마친 앞 판을 한계 있음으로 전달한다. 호출은 역시 0회다.
    const taste = fakeAi(reading(good), { output: { ...verdict(), quality: [{ id: "hierarchy", verdict: "below", evidence: ["m375.png"], reason: "약함" }] } }), kept = await spoiling(2, body, () => go(taste, { w }));
    assert.deepEqual([taste.calls.length, kept.run.result, kept.run.final_version, kept.run.revision_stop.reason], [2, "DELIVERED_WITH_LIMITS", 1, full]);
    for (const r of [produce, retry, revise, kept]) assert.notEqual(verifyRun(r.runDir).status, "INVALIDATED", verifyRun(r.runDir).reasons.join());
  });
}

test("인용: 제공한 파일의 문장은 인용으로 인정하지만 제품 사실의 근거로는 인정하지 않는다", async () => {
  const w = tightWorld(4000), source = "references/intro-motion.md";
  const r = await go(fakeAi(reading(claimed({ quotes: [{ source, text: "소개 본문-7112" }, { source, text: "없는 문장-0000" }], additions: [{ name: "새 장면", basis: "source", source }] })), pass, FIXED(), pass), { w });
  const { claims } = r.step("checks", 1);
  assert.deepEqual(claims.quotes.map(item => item.verified), [true, false]);
  assert.equal(claims.additions[0].source_given, false);
  assert.ok(claims.notices.some(item => item.code === "source_not_given"));
});

test("상한: 64KB를 넘기는 파일은 자르지 않고 그 파일만 빼고 알린다", () => {
  const { context } = knowledgeFor(tightWorld(4000, { files: { "docs/rules/decoration.md": INTRO_DECORATION.replace("개수 본문-7301", `개수 본문-7301${"가".repeat(22000)}`) } }));
  assert.deepEqual(context.expertFiles.map(file => file.id), INTRO_IDS.filter(id => id !== "intro-decoration-count"));
  assert.match(context.expert.find(row => row.id === "intro-decoration-count").reason, /상한을 넘어 주지 못함/);
  assert.ok(!context.expertToc.includes("intro-decoration-count"));
  const { context: absent } = knowledgeFor(tightWorld(4000, { files: { "docs/rules/decoration.md": LEVEL } }));
  assert.equal(absent.expert.find(row => row.id === "intro-decoration-count").reason, "정본에 이 절이 없음");
});

test("미노출 시험: 뺀 자료가 전문 지식 파일로 들어가면 AI를 부르지 않고 멈춘다", async () => {
  const w = tightWorld(4000, { change: config => { const screen = config.products.sample.screens.list; screen.blindTest = true; config.designRefs = [...config.designRefs, { repo: "design-system", path: "docs/rules/motion.md", sections: [{ start: "### 1.12 화면 쓰임새: 업무 화면과 소개 화면", end: "### 1.13 움직임 패턴 고르기 (권장)" }], answersFor: ["list"] }]; } });
  const ai = fakeAi(), r = await go(ai, { w });
  assert.deepEqual([ai.calls.length, r.run.result, r.run.blocked.code], [0, "BLOCKED", "blind_test_leaked"]);
});
