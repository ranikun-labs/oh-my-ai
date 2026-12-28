#!/usr/bin/env node
// RPL-616: 디자인 실행기 자체 결함 5건의 수정 전 실패·수정 후 통과 시험. 모델·네트워크를 쓰지 않는다.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXPERT_RULES } from "./design-agent/context.mjs";

const rule = id => EXPERT_RULES.find(item => item.id === id);

// 결함 1: 움직임 코드가 있어도 요청문에 언급이 없으면 시간 기준을 주지 않던 문제.
test("결함 1: 움직임 코드가 있으면 요청문에 언급이 없어도 시간과 이징 기준을 준다", () => {
  const when = rule("motion-timing").when;
  assert.equal(when({ motionCode: true, motionAsked: false }), true);
  assert.equal(when({ motionCode: false, motionAsked: true }), true);
  assert.equal(when({ motionCode: false, motionAsked: false }), false, "움직임이 전혀 없으면 주지 않는다");
});

// 결함 2: 겹친 모서리 질문에 적용 조건(간격이 균일하고 가까움, 약 24px 이하), 테두리 두께, 정본 토큰 우선이 없었고,
// 정본 값처럼 간격이 큰 경우 공식이 0 이하가 되는데 그때 따로 정한다는 말도 없었다.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const CRAFT = fileURLToPath(new URL("../skills/design/references/craft.md", import.meta.url));
test("결함 2: 겹친 모서리 질문은 적용 조건, 테두리 두께, 정본 토큰 우선, 간격이 클 때의 처리를 말한다", () => {
  const corner = readFileSync(CRAFT, "utf8").split("\n").find(line => line.includes("안쪽 반지름"));
  assert.ok(corner, "모서리 질문이 있다");
  assert.match(corner, /사방으로 같고/);
  assert.match(corner, /24px/);
  assert.match(corner, /테두리/);
  assert.match(corner, /정본/);
  assert.match(corner, /0보다 크면/);
  assert.match(corner, /inset 12/);
});

// 결함 3: 한글 낱말 줄바꿈 규칙이 제목에만 있어서 본문 한글이 낱말 가운데서 끊길 수 있었다.
import { collectContext, createSourceReader, loadConfig } from "./design-agent/context.mjs";
import { producePrompt } from "./design-agent/prompts.mjs";
import { REQUEST, world } from "./fixtures/design-agent/kit.mjs";
test("결함 3: 본문 한글은 낱말 가운데서 끊지 않고, 긴 URL·영문·숫자는 넘치지 않게 하되 본문에 balance는 넣지 않는다", () => {
  const w = world();
  const config = loadConfig(w.configPath);
  const context = collectContext({ config, reader: createSourceReader(config), productId: "sample", screenId: "list", request: REQUEST });
  const prompt = producePrompt({ context, request: REQUEST });
  assert.match(prompt, /본문 한글[^\n]*word-break: keep-all/);
  assert.match(prompt, /한 낱말[^\n]*overflow-wrap: anywhere/);
  assert.match(prompt, /본문에는 text-wrap: balance를 쓰지 않는다/, "본문에 balance 금지");
});

// 결함 4: 자리나 모양만 바뀌고 지적한 문제가 남아 있는데 "해결"로 판정할 여지가 있었다.
import { evaluatePrompt } from "./design-agent/prompts.mjs";
test("결함 4: 지적한 문제가 남아 있으면 자리·모양이 바뀌어도 해결이 아니라 일부로 본다(판정 4단계는 그대로)", () => {
  const w = world();
  const config = loadConfig(w.configPath);
  const context = collectContext({ config, reader: createSourceReader(config), productId: "sample", screenId: "list", request: REQUEST });
  const prompt = evaluatePrompt({ context, request: REQUEST, images: [], defects: [], notices: [], exceptions: [], recheck: [{ key: "k", area: "제목", reason: "글자가 잘린다" }] });
  assert.match(prompt, /자리나 모양만 바뀌고[^\n]*남아 있으면[^\n]*fixed가 아니라 partial/);
  assert.match(prompt, /다 고쳐졌으면 fixed, 일부만이면 partial, 그대로면 unfixed, 알 수 없으면 unknown/);
});

// 결함 5: 나쁜 값 화면이 평소 폭(375)과 글자 1배에서만 재져서, 가장 좁은 폭과 글자 두 배의 넘침을 놓쳤다.
import { buildViews } from "./design-agent/measure.mjs";
test("결함 5: 나쁜 값 화면은 320 폭과 글자 두 배에서도 재고, 기존 375 화면은 그대로 마지막에 남는다", () => {
  const views = buildViews({ product: { modes: ["light"] }, screen: { states: ["default"] }, colors: { light: { a: "#ffffff" } }, required: [], contractItems: [], content: undefined, data: { cases: ["long", "empty"], fields: [] } });
  for (const name of ["long", "empty"]) {
    const wide = views.find(view => view.id === `m320-data-${name}-text2`);
    assert.ok(wide, `${name}: 320 폭·글자 두 배 화면이 있다`);
    assert.equal(wide.width, 320);
    assert.equal(wide.textScale, 2);
    assert.equal(wide.expectAttrs["data-values"], name);
  }
  assert.deepEqual(views.slice(-2).map(view => view.id), ["m375-data-long", "m375-data-empty"]);
  assert.equal(views.filter(view => view.id.startsWith("m320-data-")).length, 2, "필요한 조합만 더한다(나쁜 값 화면마다 하나)");
});

// 검수 MAJOR: 값을 넣을 칸이 없는 화면에서 320·글자 두 배 화면이 평소(375) 그림과 달라 거짓 결함을 만들었다.
import { dataWorld, fakeAi, go, good, html, pass, valued } from "./fixtures/design-agent/kit.mjs";
const checksOf = r => r.run.open_defects.map(item => [item.check, item.view]);
test("검수 MAJOR: 칸이 없는 상태는 320 화면도 375 판정을 따르고 거짓 결함과 추가 수정을 만들지 않는다", async () => {
  // 칸이 없는 화면은 값을 보이지 않는다. 그림은 폭마다 다르지만 375 그림만 평소 화면과 같다.
  const ai = fakeAi({ html: html(`<p>주문 목록</p><!--fake-nodata-->`) }, pass), r = await go(ai, { w: dataWorld() });
  assert.equal(r.run.result, "DELIVERED_WITH_LIMITS");
  assert.equal(ai.calls.length, 2, "제작과 평가 두 번만. 수정 호출이 없어야 한다");
  assert.ok(checksOf(r).every(([check]) => check === "data-no-slot"), JSON.stringify(checksOf(r)));
  assert.ok(checksOf(r).every(([, view]) => view.startsWith("m375-data-")), "320 화면은 따로 결함을 남기지 않는다");
});

test("검수 MAJOR: 칸이 있는데 320에서만 값이 사라지면 진짜 결함으로 계속 잡힌다", async () => {
  const hide = `<!--fake-hide=m320-data-long-text2:data:customerName-->`;
  const ai = fakeAi({ html: html(`${valued}${hide}`) }, pass, { html: html(`${valued}<!--고침-->`) }, pass), r = await go(ai, { w: dataWorld() });
  assert.match(ai.calls[2]?.step ?? "", /^revise/, "320에서 빠진 값은 수정 단계로 간다");
  assert.match(ai.calls[1].prompt, /m320-data-long-text2/, "평가 요청에 320 화면 결함이 실린다");
  assert.equal(r.run.result, "DELIVERED");
});

// 검수 지적: 움직임이 없다가 v1에서 새로 생기면 시간·이징(§1.1)이 빠지던 경로.
import { addLateMotionRules } from "./design-agent/context.mjs";
const MOTION_DOC = "# 움직임\n## 1. 공통\n### 1.1 시간과 이징\n시간 본문-7101\n### 1.2 감소 모드 (`prefers-reduced-motion`)\n감소 본문-7102\n### 1.3 금지\n금지 본문-7103\n### 1.4 다음\n다음 본문-7104\n";
const lateCall = ({ expert = [], expertLate = [], limit = 1e9 } = {}) => {
  const bundle = { add: () => ({ text: MOTION_DOC }), documents: () => [] };
  const context = { bundle, expert, expertLate, content: { states: [] }, colors: [], product: { modes: [] }, request: "화면" };
  const config = { designSystem: { repo: "/x/design-system" }, limits: { contextChars: limit } };
  return addLateMotionRules({ config, context, request: "화면", html: "<style>.a{transition: opacity 1s}</style>", version: 1 });
};
test("움직임 늦게 생김: 시간·이징 기준도 추가되고, 이미 PASS인 절은 다시 넣지 않으며, 상한이면 이유를 남긴다", () => {
  const ids = lateCall().map(row => [row.id, row.status]);
  assert.deepEqual(ids, [["motion-timing", "PASS"], ["motion-reduced", "PASS"], ["motion-forbidden", "PASS"]]);
  const again = lateCall({ expert: [{ id: "motion-timing", status: "PASS", sha: "a".repeat(40) }] }).map(row => row.id);
  assert.deepEqual(again, ["motion-reduced", "motion-forbidden"], "이미 넣은 절은 중복하지 않는다");
  const capped = lateCall({ limit: 1 }).find(row => row.id === "motion-timing");
  assert.deepEqual([capped.status, capped.reason], ["NOT_RUN", "글자 수 상한을 넘어 넣지 못함"]);
});
