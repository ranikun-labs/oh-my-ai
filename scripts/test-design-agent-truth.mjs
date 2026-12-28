#!/usr/bin/env node
// RPL-616 R6: 완료 판정이 실행 종류(실제 Claude·가짜 AI·평가만)와 시각 품질 확인 여부를 드러내는지 시험한다. 모델·네트워크를 쓰지 않는다.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runKind, verifyRun } from "./design-agent/evidence.mjs";
import { spawnSync } from "node:child_process";
import { cli, fakeAi, forge, go, good, pass, shownBy, world } from "./fixtures/design-agent/kit.mjs";

const realShape = run => { for (const call of run.ai_calls) Object.assign(call, { runtime: "claude-cli", served_models: ["claude-opus-5-6"] }); };
const firstLine = stdout => stdout.split("\n")[0];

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
  assert.deepEqual(json.reasons, ["not_production_run"], "시험용 실행은 사유 목록에 not_production_run을 적는다");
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

// 실제 실행 형태 기록의 한계 있음은 종료 코드 3과 "한계 있음" 첫 줄을 지킨다. 한계를 완료로 올리거나 미완료로 내리면 실패한다.
test("실제 실행 형태 기록의 한계 있음은 종료 코드 3이고 첫 줄이 한계 있음이다", async () => {
  const r = await go(fakeAi(good, pass), { w: world({ files: { "strategy.md": "# 제목만\n" } }) });
  forge(r.runDir, realShape);
  assert.equal(verifyRun(r.runDir).status, "DELIVERED_WITH_LIMITS");
  const shown = shownBy("verify", r.runDir);
  assert.equal(shown.status, 3);
  assert.match(firstLine(shown.stdout), /^한계 있음, 시각 품질 사람 확인 전/);
});

// 평가만 한 실행은 완료로 세지 않고 종료 코드 4다.
test("평가만 한 실행은 완료로 세지 않고 종료 코드 4이며 첫 줄에 평가만이라고 적는다", async () => {
  const r = await go(fakeAi(good, pass));
  forge(r.runDir, run => { for (const call of run.ai_calls) if (!String(call.step).startsWith("evaluate")) call.status = "NOT_RUN"; realShape(run); });
  assert.equal(verifyRun(r.runDir).status, "INCOMPLETE");
  const shown = shownBy("verify", r.runDir);
  assert.equal(shown.status, 4);
  assert.equal(firstLine(shown.stdout), "평가만 한 실행: 완료로 세지 않음");
});

// 새 형식 기록인데 모델 이름이 비면 완료로 내지 않는다. 제작 호출과 평가 호출 모두 같은 기준이다.
for (const step of ["produce-v1", "evaluate-v1"]) {
  test(`새 형식 기록에서 ${step} 호출의 모델 목록이 비면 완료로 내지 않는다`, async () => {
    const r = await go(fakeAi(good, pass));
    forge(r.runDir, run => { realShape(run); run.ai_calls.find(call => call.step === step).served_models = []; });
    assert.equal(verifyRun(r.runDir).status, "INCOMPLETE");
    const shown = shownBy("verify", r.runDir);
    assert.equal(shown.status, 4);
    assert.match(firstLine(shown.stdout), /^실행 종류 확인 안 됨/);
  });
}

// 무효 상태는 원래 첫 줄을 앞에 두고 실행 종류를 덧붙인다.
test("무효 기록은 원래 첫 줄을 앞에 두고 실행 종류를 덧붙인다", async () => {
  const r = await go(fakeAi(good, pass));
  forge(r.runDir, run => { run.result = "FAILED"; });
  assert.equal(verifyRun(r.runDir).status, "INVALIDATED");
  const shown = shownBy("verify", r.runDir);
  assert.equal(shown.status, 1);
  assert.match(firstLine(shown.stdout), /\(실행 종류: 시험용\)$/);
  assert.doesNotMatch(firstLine(shown.stdout), /^시험용/);
});

// 옛 기록은 사유가 run_kind_unknown이고 시험용과 구분되며, 종료 코드는 그대로다.
test("옛 기록의 사유는 run_kind_unknown이고 not_production_run과 구분되며 종료 코드는 0이다", async () => {
  const r = await go(fakeAi(good, pass));
  forge(r.runDir, run => { for (const call of run.ai_calls) { delete call.runtime; delete call.served_models; } });
  const json = JSON.parse(spawnSync(process.execPath, [cli, "verify", r.runDir, "--json"], { encoding: "utf8" }).stdout);
  assert.deepEqual(json.reasons, ["run_kind_unknown"]);
  assert.equal(shownBy("verify", r.runDir).status, 0);
});
