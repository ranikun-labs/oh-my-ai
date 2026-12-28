#!/usr/bin/env node
// RPL-616 R6: 완료 판정이 실행 종류(실제 Claude·가짜 AI·평가만)와 시각 품질 확인 여부를 드러내는지 시험한다. 모델·네트워크를 쓰지 않는다.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runKind, verifyRun } from "./design-agent/evidence.mjs";
import { spawnSync } from "node:child_process";
import { cli, fakeAi, forge, go, good, pass, shownBy } from "./fixtures/design-agent/kit.mjs";

const executed = (step, runtime, served = ["model-x"]) => ({ step, status: "PASS", runtime, served_models: served });

test("실행 종류: 실제 Claude 실행, 가짜 AI, 평가만 한 실행, 기록 없음을 나눈다", () => {
  assert.equal(runKind({ ai_calls: [executed("produce-v1", "claude-cli", ["claude-opus-5-6"]), executed("evaluate-v1", "claude-cli", ["claude-opus-5-6"])] }), "production");
  assert.equal(runKind({ ai_calls: [executed("produce-v1", "fake", ["fake-model"])] }), "test");
  assert.equal(runKind({ ai_calls: [executed("evaluate-v1", "claude-cli", ["claude-opus-5-6"])] }), "evaluation_only");
  assert.equal(runKind({ ai_calls: [{ step: "produce-v1", status: "PASS" }] }), "unknown", "옛 기록은 실행 도구를 알 수 없다");
  assert.equal(runKind({ ai_calls: [] }), "none", "호출이 없으면 종류 줄을 내지 않는다");
  // 실행하지 않은 호출(NOT_RUN)은 종류 판단에 넣지 않는다.
  assert.equal(runKind({ ai_calls: [{ step: "produce-v1", status: "NOT_RUN" }, executed("produce-v1", "claude-cli", ["claude-opus-5-6"])] }), "production");
});

test("가짜 AI로 끝난 완료 실행은 검증 상태가 완료가 아니고 종료 코드가 4다", async () => {
  const r = await go(fakeAi(good, pass));
  assert.equal(r.run.result, "DELIVERED", "파이프라인 결과는 그대로 둔다");
  const checked = verifyRun(r.runDir);
  assert.equal(checked.status, "INCOMPLETE");
  assert.deepEqual(checked.reasons, [], "사유 목록은 바꾸지 않는다");
  const shown = shownBy("verify", r.runDir);
  assert.equal(shown.status, 4);
  assert.match(shown.stdout, /시험용 실행/);
  assert.doesNotMatch(shown.stdout, /제작·검사 완료/);
  const json = JSON.parse(spawnSync(process.execPath, [cli, "verify", r.runDir, "--json"], { encoding: "utf8" }).stdout);
  assert.equal([json.status, json.kind].join(" "), "INCOMPLETE test");
});

test("실제 Claude 실행의 완료는 그대로 완료이고, 시각 품질은 사람 확인 전이라고 적는다", async () => {
  const r = await go(fakeAi(good, pass));
  forge(r.runDir, run => { for (const call of run.ai_calls) Object.assign(call, { runtime: "claude-cli", served_models: ["claude-opus-5-6"] }); });
  assert.equal(verifyRun(r.runDir).status, "DELIVERED");
  const shown = shownBy("verify", r.runDir);
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, /^제작·검사 완료, 시각 품질 사람 확인 전/);
});

test("옛 기록은 결과를 바꾸지 않고 실행 종류를 확인 안 됨으로 보여 준다", async () => {
  const r = await go(fakeAi(good, pass));
  forge(r.runDir, run => { for (const call of run.ai_calls) { delete call.runtime; delete call.served_models; } });
  assert.equal(verifyRun(r.runDir).status, "DELIVERED", "정상 완료 기록은 실패로 바뀌지 않는다");
  const shown = shownBy("verify", r.runDir);
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, /실행 종류 확인 안 됨/);
});
