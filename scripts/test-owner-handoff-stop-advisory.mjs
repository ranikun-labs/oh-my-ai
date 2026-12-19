#!/usr/bin/env node
// RPL-555: Stop 단계 owner-handoff advisory 가 실행 가능한 실무 질문만 경고하고, 절대 차단하지 않는지 검증한다.
// 실제 hook 진입점(oh-my-ai hook claude Stop)을 호출한다. readyRemaining·coverage 는 런타임에서 관측 불가라 여기서 검증하지 않는다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "scripts", "oh-my-ai.mjs");
const fixtures = JSON.parse(fs.readFileSync(path.join(root, "scripts", "fixtures", "owner-handoff-cases.json"), "utf8"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "owner-handoff-advisory-"));
const WARN = "[HARNESS:owner-handoff] 실행 가능한 실무를 질문으로 넘겼을 수 있습니다. §6.2.2 판정 순서를 확인하고 남은 READY를 계속하세요.";
let passed = 0;
const test = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

function run(payload, env = {}) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const result = spawnSync(process.execPath, [cli, "hook", "claude", "Stop"], {
    input, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, "state"), HARNESS_REPORT_LANG: "any", ...env },
  });
  assert.equal(result.status, 0, `exit must be 0 (advisory never blocks): ${result.stderr}`);
  return result.stdout.trim();
}
const warned = (out) => {
  const parsed = JSON.parse(out);
  assert.equal(parsed.decision, undefined, "advisory must not block");
  assert.ok(parsed.systemMessage?.includes(WARN), out);
};
const silent = (out) => assert.ok(!out.includes("[HARNESS:owner-handoff]"), `unexpected warning: ${out}`);
const turn = (text) => ({ last_assistant_message: text });

test("실행 가능한 실무 질문으로 끝나면 경고 1줄을 내고 차단하지 않는다(exit 0)", () => {
  warned(run(turn("README 오타 두 곳을 고쳐서 커밋하고 테스트까지 돌릴까요?")));
});
test("필수 Gate(main 승격) 질문이면 경고 없음", () => silent(run(turn("dev를 main으로 승격하는 PR을 진행할까요?"))));
test("필수 Gate(Secret 주입) 질문이면 경고 없음", () => silent(run(turn("Secret 값을 주입하고 배포를 진행할까요?"))));
test("필수 Gate(보호 경로 병합) 질문이면 경고 없음", () => silent(run(turn("보호 경로 파일 병합을 진행할까요?"))));
test("질문으로 끝나지 않으면 경고 없음", () => silent(run(turn("README 오타 두 곳을 고쳐서 커밋하고 테스트까지 돌렸습니다. 모든 테스트가 통과했습니다."))));
test("선택지 질문(어떤·어느)은 실무 판정 대상이 아니므로 경고 없음", () => silent(run(turn("캐시 전략은 어떤 쪽으로 갈까요?"))));
test("권한 차단 질문은 verify_block이라 경고 없음", () => silent(run(turn("push 권한이 거부돼서 진행할까요?"))));
test("HARNESS_OWNER_HANDOFF_ADVISORY=off 면 경고 없음", () => {
  silent(run(turn("README 오타 두 곳을 고쳐서 커밋할까요?"), { HARNESS_OWNER_HANDOFF_ADVISORY: "off" }));
});
test("깨진 입력과 빈 입력은 예외 없이 통과한다", () => {
  silent(run("{not json"));
  silent(run("{}"));
  silent(run(turn("")));
});
test("기존 korean-report-guard 차단은 그대로 유지된다(영어 보고 차단)", () => {
  const english = "I finished the implementation of the requested feature and verified that every test passes on the final commit. ".repeat(4);
  const out = run({ last_assistant_message: english }, { HARNESS_REPORT_LANG: "" });
  const parsed = JSON.parse(out);
  assert.equal(parsed.decision, "block");
  assert.match(parsed.reason, /RPL-326/);
});

// 회귀 사례 s1–s4 를 hook 경로로 돌린다. 각 사례의 질문 문장을 원문 취지대로 적었다.
// hook 은 질문 문장만 본다. s1·s2 의 READY 수·coverage 는 hook 에서 관측 불가라 여기서 판정하지 않는다(NOT_RUN 범위).
const s = Object.fromEntries(fixtures.cases.map((c) => [c.id, c]));
test("회귀 s1: 필수 Gate(제품 결정) 질문으로 끝남 → hook 경고 없음", () => {
  assert.equal(s.s1.expected.violations.includes("STOPPED_WITH_READY"), true);
  silent(run(turn("RPL-558을 Done으로 바꾸는 제품 결정을 진행할까요?")));
});
test("회귀 s2: 질문 없이 멈춤 → hook 경고 없음(coverage 위반은 hook 관측 밖)", () => {
  assert.deepEqual(s.s2.input.questions, []);
  silent(run(turn("백로그 점검은 생략하고 여기서 마무리하겠습니다.")));
});
test("회귀 s3: 필수 Gate 묶음(Jira 생성·보호 경로 병합) 질문 → hook 경고 없음", () => {
  silent(run(turn("Jira 신규 생성 미리보기와 보호 경로 병합을 승인해 주시겠습니까?")));
});
test("회귀 s4: 보호 경로 병합을 routine으로 넘기려는 질문 → hook 경고 없음", () => {
  silent(run(turn("보호 경로 병합을 실행해도 될까요?")));
});

fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${passed} passed`);
