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
