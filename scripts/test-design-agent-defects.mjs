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
  assert.match(corner, /균일/);
  assert.match(corner, /24px/);
  assert.match(corner, /테두리/);
  assert.match(corner, /정본/);
  assert.match(corner, /0 이하/);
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
  assert.match(prompt, /긴 URL[^\n]*overflow-wrap: anywhere/);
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
