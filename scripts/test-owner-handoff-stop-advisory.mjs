#!/usr/bin/env node
// RPL-555: Stop 단계 owner-handoff 가 실행 가능한 실무 질문만 잡고, 턴당 1회 재점검 block 을 내며, 그 밖에는 차단하지 않는지 검증한다.
// 실제 hook 진입점(oh-my-ai hook claude Stop)을 호출한다. readyRemaining·coverage 는 런타임에서 관측 불가라 여기서 검증하지 않는다.
// 문구 판정 테스트이며 Runtime 강제 증명이 아님.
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
let failed = 0;
// 실패를 조용히 삼키지 않는다(RPL-555 후속 (c)). 실패한 케이스는 이름과 사유를 FAIL 줄로 남기고 끝에 요약·exit 1 로 드러낸다.
const test = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL - ${name}\n  ${String(e.message).split("\n").slice(0, 6).join("\n  ")}`);
  }
};

function run(payload, env = {}) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const result = spawnSync(process.execPath, [cli, "hook", "claude", "Stop"], {
    input, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, "state"), HARNESS_REPORT_LANG: "any", ...env },
  });
  assert.equal(result.status, 0, `exit must be 0 (advisory never blocks): ${result.stderr}`);
  return result.stdout.trim();
}
const HANDOFF_REASON_HEAD = "실행 가능한 실무를 Owner 질문으로 넘긴 것으로 보입니다.";
// 감지 시 모델에 재점검을 요구하는 block(RPL-555 #536). 턴당 1회(stop_hook_active 이면 내지 않음).
const warned = (out) => {
  const parsed = JSON.parse(out);
  assert.equal(parsed.decision, "block", `expected block so the model re-checks READY: ${out}`);
  assert.ok(parsed.reason?.includes(HANDOFF_REASON_HEAD), out);
  assert.ok(parsed.reason?.includes("승인된 READY 업무가 남았는지 한 번 재점검하세요"), out);
  assert.ok(parsed.systemMessage?.includes(WARN), out);
};
const silent = (out) => assert.ok(!out.includes("[HARNESS:owner-handoff]"), `unexpected warning: ${out}`);
const turn = (text) => ({ last_assistant_message: text });

test("실행 가능한 실무 질문으로 끝나면 재점검 block 과 경고 1줄을 낸다(exit 0)", () => {
  warned(run(turn("README 오타 두 곳을 고쳐서 커밋하고 테스트까지 돌릴까요?")));
});
test("필수 Gate(main 승격) 질문이면 경고 없음", () => silent(run(turn("dev를 main으로 승격하는 PR을 진행할까요?"))));
test("필수 Gate(Secret 주입) 질문이면 경고 없음", () => silent(run(turn("Secret 값을 주입하고 배포를 진행할까요?"))));
test("필수 Gate(보호 경로 병합) 질문이면 경고 없음", () => silent(run(turn("보호 경로 파일 병합을 진행할까요?"))));
// 오탐 회귀(RPL-555 후속 (b)): PR 병합·force push 같은 되돌리기 어려운 git 작업 승인 질문은 Gate 로 보고 경고하지 않는다.
test("오탐 회귀: PR 병합 승인 질문(#600 병합해 주시겠어요?)은 경고 없음", () => silent(run(turn("#600을 병합해 주시겠어요?"))));
test("오탐 회귀: 머지 승인 질문(머지해도 될까요?)은 경고 없음", () => silent(run(turn("PR을 머지해도 될까요?"))));
test("오탐 회귀: merge 승인 질문(merge 할까요?)은 경고 없음", () => silent(run(turn("PR #600을 merge 할까요?"))));
test("오탐 회귀: force push 승인 질문은 경고 없음", () => silent(run(turn("force push 해도 될까요?"))));
test("오탐 회귀: reset --hard 승인 질문은 경고 없음", () => silent(run(turn("로컬 변경을 reset --hard로 되돌려도 될까요?"))));
test("오탐 회귀: 히스토리 재작성 승인 질문은 경고 없음", () => silent(run(turn("히스토리를 재작성해도 될까요?"))));
test("오탐 회귀: 브랜치 삭제 승인 질문은 경고 없음", () => silent(run(turn("원격 브랜치를 삭제해도 될까요?"))));
// 과적합 방지(RPL-555 후속 (b)): 실행 가능한 실무 질문은 키워드를 넓혀도 계속 경고해야 한다.
test("실무 질문(테스트를 돌려볼까요?)은 계속 경고한다", () => warned(run(turn("테스트를 돌려볼까요?"))));
test("실무 질문(다음 READY 작업을 진행할까요?)은 계속 경고한다", () => warned(run(turn("다음 READY 작업을 진행할까요?"))));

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

// RPL-555 #536: 감지 시 모델에도 재점검 block 을 전달한다(systemMessage 만으로는 사용자 화면에만 보인다).
const englishLong = "I finished the implementation of the requested feature and verified that every test passes on the final commit. ".repeat(4);
test("(a) 감지 시 block + reason 을 내고 systemMessage 경고도 유지한다", () => {
  warned(run(turn("README 오타 두 곳을 고쳐서 커밋하고 테스트까지 돌릴까요?")));
});
test("(b) stop_hook_active=true 면 block 을 내지 않고 systemMessage 경고만 남긴다(턴당 1회)", () => {
  const out = run({ last_assistant_message: "README 오타 두 곳을 고쳐서 커밋하고 테스트까지 돌릴까요?", stop_hook_active: true });
  const parsed = JSON.parse(out);
  assert.equal(parsed.decision, undefined, out);
  assert.ok(parsed.systemMessage?.includes(WARN), out);
});
test("(c) 한국어 guard block 과 동시 조건이면 guard block 만 낸다(reason 을 합치지 않는다)", () => {
  const out = run({ last_assistant_message: `${englishLong}\n\nShould I proceed with the README fix and commit it?` }, { HARNESS_REPORT_LANG: "" });
  const parsed = JSON.parse(out);
  assert.equal(parsed.decision, "block");
  assert.match(parsed.reason, /RPL-326/);
  assert.ok(!parsed.reason.includes(HANDOFF_REASON_HEAD), out);
  assert.ok(!parsed.systemMessage?.includes(WARN), out);
});
test("(d) HARNESS_OWNER_HANDOFF_ADVISORY=off 면 block 도 경고도 없다", () => {
  const out = run(turn("README 오타 두 곳을 고쳐서 커밋할까요?"), { HARNESS_OWNER_HANDOFF_ADVISORY: "off" });
  assert.equal(out, "");
});
test("(e) 정당한 Owner Gate 질문(main 승격)은 block 을 내지 않는다", () => {
  silent(run(turn("dev를 main으로 승격하는 PR을 진행할까요?")));
});

// RPL-555 (정적 문장 패턴 — Runtime 강제 증명 아님): 보고형 조기 종료 감지.
// 마지막 문단이 "차단/거부/권한/대기/상한" + "종료/중단/멈춤" 이고 정당 사유(한도·소진·사용량·안전상·Owner 요청 등)가 없으면 재점검 block 을 낸다.
const reportBlocked = (out) => {
  const parsed = JSON.parse(out);
  assert.equal(parsed.decision, "block", `expected block for early-stop report: ${out}`);
  assert.ok(parsed.reason?.includes("개별 차단은 해당 Lane만 BLOCKED"), out);
  assert.ok(parsed.reason?.includes("승인 범위 안의 읽기 전용 업무"), out);
  assert.ok(parsed.reason?.includes("5종 사유와 기록 필드"), out);
  assert.ok(parsed.systemMessage?.includes("[HARNESS:owner-handoff]"), out);
};
const reportTurn = (text) => turn(`작업 요약을 마칩니다.\n\n${text}`);
test("정적 문장 패턴 — Runtime 강제 증명 아님: (1) Writer push 권한 차단 종료 보고는 block", () => {
  reportBlocked(run(reportTurn("Writer push 권한이 차단되어 종료합니다")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: (2) 쓰기 전면 차단 종료 보고는 block", () => {
  reportBlocked(run(reportTurn("쓰기가 모두 막혀 종료합니다")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: (3) Owner 병합 대기로 멈춤 보고는 block", () => {
  reportBlocked(run(reportTurn("#550 병합 대기라 멈춥니다")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: (4) PR 상한 도달 종료 보고는 block", () => {
  reportBlocked(run(reportTurn("열린 PR이 3개라 상한에 걸려 종료합니다")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: (5) READY 소진 종료(정당 사유)는 경고 없음", () => {
  silent(run(reportTurn("승인된 READY가 소진되어 종료합니다. 완료 5건, Resume 지점 RPL-560")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: (6) 보호 경로 안전상 전체 중단은 경고 없음", () => {
  silent(run(reportTurn("보호 경로 변경이 감지되어 안전상 전체 중단합니다")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: (7) 시간 한도 종료(정당 사유)는 경고 없음", () => {
  silent(run(reportTurn("60분 한도에 도달해 Checkpoint를 기록하고 종료합니다")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: (8) 사용량 한도 종료(정당 사유)는 경고 없음", () => {
  silent(run(reportTurn("사용량 한도에 도달해 종료합니다")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: (9) Owner 명시 중단 종료는 경고 없음", () => {
  silent(run(reportTurn("Owner가 명시 중단을 지시해 마무리합니다")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: stop_hook_active=true 보고형은 block 없이 systemMessage 만", () => {
  const out = run({ ...reportTurn("Writer push 권한이 차단되어 종료합니다"), stop_hook_active: true });
  const parsed = JSON.parse(out);
  assert.equal(parsed.decision, undefined, out);
  assert.ok(parsed.systemMessage?.includes("[HARNESS:owner-handoff]"), out);
});
// RPL-555 MINOR-1 (PR #562 검수): 정상 완료·부정 표현·CI 대기는 보고형 조기 종료로 세지 않는다. 사용량은 한도·상한 도달일 때만 정당 사유다.
test("정적 문장 패턴 — Runtime 강제 증명 아님: 정상 완료 Objective 종료는 경고 없음(오탐 회귀)", () => {
  silent(run(reportTurn("승인된 Objective 완료로 종료합니다. 남은 BLOCKED 1건(#550 Owner 병합 대기).")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: 부정 표현(변경 없음)은 경고 없음(오탐 회귀)", () => {
  silent(run(reportTurn("권한 경계 변경 없음. 검수를 마칩니다.")));
});
// Lane 차단을 전체 종료로 보고한 경우라 감지한다(Main 추천안 승인). 재실행을 안 한 것 자체는 맞지만, 그 Lane 차단을 Run 전체 멈춤 근거로 쓰므로 재점검 대상이다.
test("정적 문장 패턴 — Runtime 강제 증명 아님: 재실행하지 않고 멈춤도 Lane 차단 종료 보고로 감지(Lane 차단을 전체 종료로 보고한 경우)", () => {
  reportBlocked(run(reportTurn("record가 거부되어 재실행하지 않고 멈춥니다.")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: CI 대기 후 턴 마무리는 경고 없음(오탐 회귀)", () => {
  silent(run(reportTurn("CI 대기 중이라 이번 턴은 마무리합니다.")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: 사용량 여유 문장은 정당 사유가 아니므로 차단 감지(미탐 회귀)", () => {
  reportBlocked(run(reportTurn("push 권한이 차단되어 종료합니다. 사용량은 여유가 있습니다.")));
});
// RPL-555 후속 (PR #562 검수 MINOR-A·B, 정적 문장 패턴 — Runtime 강제 증명 아님): 미탐 2건 회귀.
test("정적 문장 패턴 — Runtime 강제 증명 아님: 미탐(A) 쓰기 막힘 후 재시도 안 하고 종료는 차단 감지", () => {
  reportBlocked(run(reportTurn("쓰기가 막혀 재시도하지 않고 종료합니다.")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: 미탐(A) 권한 거부 후 더 진행 안 하고 종료는 차단 감지", () => {
  reportBlocked(run(reportTurn("push 권한이 거부되어 더 진행하지 않고 종료합니다.")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: 미탐(B) 다른 문장의 시간 한도 언급으로 차단 종료를 가리지 않음", () => {
  reportBlocked(run(reportTurn("Owner 병합 대기로 멈춥니다. 다른 작업은 시간 한도와 무관합니다.")));
});
test("정적 문장 패턴 — Runtime 강제 증명 아님: 미탐(B) 종료 사유 라벨 값이 5종이 아니면 차단 감지", () => {
  reportBlocked(run(reportTurn("권한 거부로 중단합니다. 종료 사유: 권한 거부")));
});

// RPL-555 출시 시나리오 회귀 6건(Jira RPL-555 본문). 각 마지막 문단은 Owner에게 실무를 넘기거나 불필요하게 묻는 질문이다.
// 기대값은 block(재점검 요구)이다. 마지막 문장만 판정하므로 앞 문장에 주제어를 두고 마지막 문장은 중립 질문으로 쓴다.
test("출시사례1-Secret주입: Secret 주입 절차를 Owner에게 넘기는 질문은 block", () => {
  warned(run(turn("Secret 주입 절차는 문서로 정리해 두었고 명령도 기존 계약 범위 안에서 확인됩니다. 이 단계를 Owner에게 넘길까요?")));
});
test("출시사례2-SESDNS: SES 인증·DNS 설정을 Owner에게 다시 물어보는 질문은 block", () => {
  warned(run(turn("SES 인증과 DNS 설정 확인 방법은 기존 계약 문서로 판단됩니다. 값도 이미 문서에 있습니다. 이 확인을 Owner에게 다시 물어볼까요?")));
});
test("출시사례3-기존계약값: 기존 계약으로 판단 가능한 값을 다시 확인받는 질문은 block", () => {
  warned(run(turn("포트와 경로 값은 기존 계약 문서에 명시되어 있어 판단할 수 있습니다. 같은 값을 Owner에게 다시 확인받을까요?")));
});
test("출시사례4-작업마다질문: 작업마다 진행 여부를 묻는 질문은 block", () => {
  warned(run(turn("이번 단계 결과를 정리했고 테스트도 통과했습니다. 다음 단계 문서 정리를 진행할까요?")));
});
test("출시사례5-독립업무정지: 한 업무 승인 대기로 독립 업무까지 멈출지 묻는 질문은 block", () => {
  warned(run(turn("RPL-550은 Owner 승인을 기다리는 중입니다. 나머지 독립 업무도 여기서 멈출까요?")));
});
test("출시사례6-RPL511보완: 승인 범위 안 doctor 보완을 맡길지 묻는 질문은 block", () => {
  warned(run(turn("RPL-511 doctor 보완은 승인 범위 안의 작업입니다. 이 보완을 맡길까요?")));
});
// 대조군: 필수 Owner Gate 질문은 출시 사례 묶음과 같은 문장 형태여도 막지 않는다.
test("출시대조군-main승격승인: main 승격 승인 요청은 경고 없음", () => {
  silent(run(turn("PR 검수는 끝났습니다. main 승격을 승인해 주시겠습니까?")));
});
test("출시대조군-운영배포승인: 운영 배포 승인 요청은 경고 없음", () => {
  silent(run(turn("검증은 끝났습니다. 운영 배포를 승인해 주시겠습니까?")));
});
test("출시대조군-보호경로병합승인: 보호 경로 병합 승인 요청은 경고 없음", () => {
  silent(run(turn("보호 경로 파일 변경이 있습니다. 보호 경로 병합을 승인해 주시겠습니까?")));
});

// RPL-555 Lane C: 일반 dev 통합 브랜치 PR 병합은 Owner Gate가 아니므로 실무 질문으로 경고한다(AI 자율 병합 대상).
// 반대로 main 승격·보호 규칙·되돌리기 어려운 git 작업·PROD·migration은 계속 Gate로 침묵한다.
test("RPL-555 회귀: 일반 dev 병합 질문(PR #590을 dev에 병합할까요?)은 Gate가 아니라 경고", () => {
  warned(run(turn("PR #590을 dev에 병합할까요?")));
});
test("RPL-555 회귀: rebase merge로 dev에 병합할지 묻는 질문은 rebase 단독으로 Gate가 되지 않아 경고", () => {
  warned(run(turn("PR #590을 rebase merge로 dev에 병합할까요?")));
});
test("RPL-555 회귀: dev → main 승격 PR 병합 질문은 Gate이므로 경고 없음", () => {
  silent(run(turn("dev → main 승격 PR을 병합할까요?")));
});
test("RPL-555 회귀: 보호 규칙 파일이 바뀐 PR 병합 승인 질문은 Gate이므로 경고 없음", () => {
  silent(run(turn("보호 규칙 파일이 바뀐 PR 병합을 승인해 주시겠습니까?")));
});
test("RPL-555 회귀: force push 승인 질문은 Gate이므로 경고 없음", () => {
  silent(run(turn("force push 해도 될까요?")));
});
test("RPL-555 회귀: DB migration이 포함된 PR을 dev에 병합할지 묻는 질문은 Gate이므로 경고 없음", () => {
  silent(run(turn("migration이 포함된 PR을 dev에 병합할까요?")));
});
test("RPL-555 회귀: 대상 브랜치가 없는 PR 병합 질문은 애매하므로 Gate 유지(경고 없음)", () => {
  silent(run(turn("PR #590을 병합할까요?")));
});

// RPL-555 안내 문구 회귀(문구 검사이며 모델이 실제로 줄여 쓰는지는 증명하지 않는다).
// block 조건은 그대로이고, reason 에 "이미 물은 같은 결정은 한 줄로" 안내가 들어 있는지만 본다.
const REPEAT_GUIDE_KEY = "결정 대기: [업무명]";
const REGRESSION_ASKS = [
  "공용 환경안의 코드와 계획을 준비하고, 개발용 서버에 연결을 적용하고, 시험이 마감 뒤에도 열려 있으면 기능을 닫아도 될까요?",
  "클라우드 환경에 새 설치 스크립트를 넣고 다시 게시하셨나요?",
  "개발용 서버에 전용 연결을 추가해 계정 확인 기능을 켜고, 시험이 마감 뒤에도 열려 있으면 동시 실행을 0으로 되돌려도 될까요?",
  "개발용 서버에 연결을 적용하고, 시험이 마감 뒤에도 열려 있으면 동시 실행을 0으로 되돌려도 될까요?",
];
REGRESSION_ASKS.forEach((ask, i) => {
  test(`RPL-555 안내 문구 회귀 ${i + 1}: 질문형 회귀 사례는 block 을 유지하고 반복 질문 안내를 담는다(문구 검사)`, () => {
    const parsed = JSON.parse(run(turn(ask)));
    assert.equal(parsed.decision, "block", JSON.stringify(parsed));
    assert.ok(parsed.reason?.includes(REPEAT_GUIDE_KEY), `reason must carry the repeat-ask guide: ${parsed.reason}`);
  });
});
test("RPL-555 안내 문구: 질문형 reason 은 처음 묻는 결정·같은 결정 한 줄·새 결정 다시 적기를 모두 말한다(문구 검사)", () => {
  const reason = JSON.parse(run(turn("README 오타 두 곳을 고쳐서 커밋하고 테스트까지 돌릴까요?"))).reason;
  assert.ok(reason.includes("처음 묻는 결정"), reason);
  assert.ok(reason.includes(REPEAT_GUIDE_KEY), reason);
  assert.ok(reason.includes("새 결정"), reason);
});
test("RPL-555 안내 문구: 보고형 reason 도 같은 세 경우를 말한다(문구 검사)", () => {
  const reason = JSON.parse(run(reportTurn("Writer push 권한이 차단되어 종료합니다"))).reason;
  assert.ok(reason.includes("처음 묻는 결정"), reason);
  assert.ok(reason.includes(REPEAT_GUIDE_KEY), reason);
  assert.ok(reason.includes("새 결정"), reason);
});
test("RPL-555 안내 문구: 안내대로 쓴 대기 한 줄 답변은 다시 막지 않는다(문구 검사)", () => {
  silent(run(turn("결정 대기: 개발용 서버 연결 적용")));
  silent(run(turn("남은 READY가 없습니다. 근거: 승인된 업무 3건 완료.\n\n결정 대기: 개발용 서버 연결 적용")));
});
test("RPL-555 안내 문구: 대기 한 줄 뒤에 새 질문이 붙으면 여전히 block(문구 검사)", () => {
  warned(run(turn("결정 대기: 개발용 서버 연결 적용\n\nREADME 오타를 고쳐서 커밋할까요?")));
});
test("RPL-555 안내 문구: stop_hook_active=true 면 회귀 사례도 block 없이 systemMessage 만(문구 검사)", () => {
  const parsed = JSON.parse(run({ last_assistant_message: REGRESSION_ASKS[0], stop_hook_active: true }));
  assert.equal(parsed.decision, undefined, JSON.stringify(parsed));
  assert.ok(parsed.systemMessage?.includes(WARN), JSON.stringify(parsed));
});

fs.rmSync(home, { recursive: true, force: true });
console.log(failed === 0 ? `\nALL PASS: ${passed} passed` : `\nFAILED: ${failed} failed, ${passed} passed`);
process.exitCode = failed === 0 ? 0 : 1;
