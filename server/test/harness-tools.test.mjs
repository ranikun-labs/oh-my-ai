// RPL-277 V0.1 + 베타 노출: 하네스 읽기 전용 도구 3개 테스트 (node:test). 네트워크·AWS 없이 로컬 파일과 인메모리 MCP만 쓴다.
// 검사: 입력 검증(정상·경계·과대), 절차 연결(hidden 제외·최대 3개·요청 원문 미노출), 절차 요약(비공개 필드 미노출),
// 구조·언어 검사(판정 재사용), F1 advisory 회귀, 베타 허용 목록(tools/list·tools/call 일치), 서버 경계 검사.
// 주의: 자연어 4문장 시험은 "서버가 그 문장을 그 절차에 연결하는지"만 본다.
// Host가 실제로 이 도구를 고르는지는 증명하지 않는다 (MCP는 호출을 강제할 수 없다).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, buildTools, BETA_TOOL_NAMES, SERVER_INSTRUCTIONS } from "../src/app.mjs";
import * as route from "../src/tools/harness-route.mjs";
import * as proc from "../src/tools/harness-procedure.mjs";
import * as check from "../src/tools/harness-check.mjs";
import { buildKnowledgeToolDef } from "../src/tools/knowledge-resolve.mjs";
import { checkF1Report, validateF1Report } from "../../scripts/f1-report-advisory.mjs";
import { checkServerBoundary } from "../../scripts/ci/check-server-boundary.mjs";
import { ToolBusyError, TECH_HIVE_RESOURCE_LIMITS } from "../src/tools/tech-hive-check.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const NAMES = ["harness_route", "harness_procedure", "harness_check"];
const DEV_PROCEDURE_IDS = ["f1_report", "korean_writing", "dev_main_flow", "senior_preflight", "f4_goal_closure_basic", "runtime_support"];
const EVERYDAY_IDS = ["easy_explain", "polish_korean", "method_check", "fact_check", "compare_options"];
const PROCEDURE_IDS = [...DEV_PROCEDURE_IDS, ...EVERYDAY_IDS];
const readRepo = rel => fs.readFileSync(path.join(REPO, rel), "utf8");

// 숨김 스킬 픽스처: 이 스킬과 연결된 절차는 추천에서 빠져야 한다. 실제 색인과 무관하게 주입한다.
const HIDDEN_FIXTURE = new Set(["senior"]);

describe("등록과 읽기 전용 표시", () => {
  test("buildTools에 하네스 도구 3개가 읽기 전용으로 있다", () => {
    const tools = buildTools({ env: {} });
    for (const name of NAMES) {
      const t = tools.find(x => x.name === name);
      assert.ok(t, `${name} 가 없다`);
      assert.equal(t.annotations.readOnlyHint, true);
      assert.equal(t.annotations.destructiveHint, false);
      assert.ok(t.description.length > 0);
    }
  });

  test("tools/list와 tools/call이 harness_route를 구조화 결과로 돌려준다 (요청 원문은 되돌아오지 않는다)", async () => {
    const server = createMcpServer({ env: {}, harnessHiddenSkills: HIDDEN_FIXTURE });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "harness-test", version: "0.0.0" });
    await client.connect(clientT);
    try {
      const { tools } = await client.listTools();
      for (const name of NAMES) assert.ok(tools.some(t => t.name === name), `tools/list 에 ${name} 가 없다`);
      const marker = "요청고유마커RPL277ROUTE";
      // RPL-113: 고위험 F4 절차는 묵시 후보가 아니므로 개발 요청으로 바꿔 왕복만 검증한다.
      const res = await client.callTool({ name: "harness_route", arguments: { request: `이 기능 개발해 줘 ${marker}` } });
      assert.notEqual(res.isError, true);
      assert.ok(res.structuredContent.candidates.length >= 1);
      assert.equal(JSON.stringify(res).includes(marker), false, "응답에 요청 원문이 되돌아왔다");
      const bad = await client.callTool({ name: "harness_route", arguments: { request: "" } });
      assert.equal(bad.isError, true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("harness_route 입력 검증", () => {
  test("정상 입력은 통과한다", () => {
    assert.deepEqual(route.validateToolInput({ request: "보고서 써줘" }), []);
    assert.deepEqual(route.validateToolInput({ request: "보고서", task_type: "reporting" }), []);
  });
  test("경계: 2000자는 통과, 2001자는 거부", () => {
    assert.deepEqual(route.validateToolInput({ request: "가".repeat(2000) }), []);
    assert.ok(route.validateToolInput({ request: "가".repeat(2001) }).length > 0);
  });
  test("빈 요청, 필드 누락, 추가 필드, 잘못된 task_type은 거부", () => {
    assert.ok(route.validateToolInput({ request: "" }).length > 0);
    assert.ok(route.validateToolInput({}).length > 0);
    assert.ok(route.validateToolInput({ request: "a", extra: 1 }).length > 0);
    assert.ok(route.validateToolInput({ request: "a", task_type: "bad value!" }).length > 0);
  });
  test("입력 오류 메시지에 요청 원문을 넣지 않는다", () => {
    const errors = route.validateToolInput({ request: "비밀문자열RPL277", task_type: "x y" });
    assert.equal(JSON.stringify(errors).includes("비밀문자열RPL277"), false);
  });
});

describe("harness_route 절차 연결 (추천은 실제 제공 절차만)", () => {
  const run = (request, extra = {}) => route.runHarnessRoute({ request, ...extra }, { hiddenSkills: HIDDEN_FIXTURE });

  test("후보는 최대 3개이고, 모든 후보는 harness_procedure enum 중 하나이며 callable이다", () => {
    // RPL-113: 고위험 F4 절차는 후보에서 빠지므로(묵시 실행 금지), 일치 3개 절차를 쓴다.
    // D-m01: 상한 적용 전 일치가 4개 이상인 입력이어야 상한이 실제로 자른다(senior는 픽스처에서 숨김이라 제외).
    const request = "PR 검수하고 개발 결과 보고하고 한국어로 번역하고 런타임 지원 여부도 봐 줘";
    const uncapped = route.selectCandidates(proc.loadProcedureSummaries(), { request }, HIDDEN_FIXTURE);
    assert.ok(uncapped.uncappedCount >= 4, `상한 적용 전 후보가 ${uncapped.uncappedCount}개다(4 이상이어야 상한을 검증한다)`);
    const out = run(request);
    assert.ok(out.candidates.length <= route.MAX_CANDIDATES);
    assert.equal(out.candidates.length, 3, "여러 절차가 일치하는데 3개로 자르지 않았다");
    for (const c of out.candidates) {
      assert.ok(PROCEDURE_IDS.includes(c.procedure), `절차 밖 추천: ${c.procedure}`);
      assert.equal(c.callable, true);
      assert.match(c.next, /harness_procedure/);
    }
    assert.deepEqual(route.outputErrors(out), []);
  });

  test("연결 절차가 없는 스킬은 추천하지 않는다 (이름으로 찾아도 절차 밖 값은 나오지 않는다)", () => {
    const out = run("Jira 티켓 만들어 줘 Mac 세션 연결 보고서 정리");
    for (const c of out.candidates) assert.ok(PROCEDURE_IDS.includes(c.procedure));
    assert.equal(out.candidates.some(c => c.name === "jira-ticket" || c.name === "cloud-local-session-bridge"), false);
  });

  test("숨김으로 지정된 스킬과 연결된 절차는 제외된다", () => {
    // senior는 hidden 픽스처다. "설계 검토"는 senior_preflight에 연결되므로 빠져야 한다.
    const out = run("이 설계에 문제가 있는지 검토해 줘");
    assert.equal(out.candidates.some(c => c.procedure === "senior_preflight"), false, "숨김 스킬 절차가 추천됐다");
  });

  test("일치가 없으면 빈 배열과 안내 문장", () => {
    const out = run("전혀 관련 없는 문장 zzqqxx");
    assert.deepEqual(out.candidates, []);
    assert.equal(typeof out.note, "string");
  });

  test("실제 색인의 hidden 로딩도 동작하고 계약을 만족한다", () => {
    const hidden = route.loadHiddenSkillNames();
    assert.ok(hidden instanceof Set);
    const out = route.runHarnessRoute({ request: "승인한 목표까지 계속 진행해 줘" });
    assert.deepEqual(route.outputErrors(out), []);
  });
});

describe("자연어 4문장 → 절차 연결 fixture", () => {
  // 주의: 이 시험은 서버의 연결 규칙(키워드 일치)만 확인한다.
  // Host가 실제로 이 도구를 고르는지는 증명하지 않는다. MCP는 호출을 강제할 수 없다.
  const top = request => route.runHarnessRoute({ request }).candidates[0]?.procedure;

  test("'결과를 이해하기 쉽게 정리해 줘'는 f1_report 또는 korean_writing으로 연결된다", () => {
    assert.ok(["f1_report", "korean_writing"].includes(top("결과를 이해하기 쉽게 정리해 줘")));
  });
  // RPL-520: 'MCP라고 말하지 않은 일상 정리 요청'이 후보 0개가 되지 않는다. 개발 신호가 없으면 easy_explain이 첫 후보다.
  test("말없이 정리하라는 일상 요청은 easy_explain으로 연결된다", () => {
    for (const request of ["현상황 정리해봐", "지금까지 진행 상황 정리", "현재 상황 요약", "지금까지 한 것 정리해줘", "뭐가 남았어?"]) {
      assert.equal(top(request), "easy_explain", request);
    }
  });
  // RPL-520 복구: 이전 키워드("정리해")가 잡던 말투를 모두 다시 잡는다. "정리해고"만 뺀다.
  test("이전에 '정리해'로 잡던 말투는 모두 easy_explain으로 연결된다", () => {
    for (const request of ["정리해줘", "정리해봐", "정리해 보자", "정리해 주라", "정리해라", "정리해줄래", "정리해서 알려줘", "정리 좀 해줘", "정리해요"]) {
      assert.equal(top(request), "easy_explain", request);
    }
  });
  test("'정리해고'는 easy_explain으로 연결되지 않는다", () => {
    for (const request of ["정리해고 뜻", "정리해고 뜻이 뭐야"]) {
      assert.equal(route.runHarnessRoute({ request }).candidates.some(c => c.procedure === "easy_explain"), false, request);
    }
  });
  // RPL-520: 같은 글자가 들어간 다른 뜻(방 정리, 정리해고, 파일 정리 스크립트, 인사, 계산)은 일상 설명 절차로 잘못 걸리지 않는다.
  test("'정리'가 들어간 다른 뜻의 요청과 인사·계산은 easy_explain으로 연결되지 않는다", () => {
    for (const request of ["방 정리하는 법", "정리해고 뜻", "파일 정리 스크립트 짜줘", "안녕하세요", "3 더하기 5는?"]) {
      assert.equal(route.runHarnessRoute({ request }).candidates.some(c => c.procedure === "easy_explain"), false, request);
    }
  });
  test("'이 설계에 문제가 있는지 검토해 줘'는 senior_preflight로 연결된다", () => {
    assert.equal(top("이 설계에 문제가 있는지 검토해 줘"), "senior_preflight");
  });
  test("'이 기능 개발하고 검수해 줘'는 dev_main_flow로 연결된다", () => {
    assert.equal(top("이 기능 개발하고 검수해 줘"), "dev_main_flow");
  });
  // RPL-113 H1: 고위험 F4는 묵시 후보가 아니다(기존 기대 '연결됨'을 뒤집었다). 명시 호출은 harness_procedure 이름 조회로 그대로 된다.
  test("'승인한 목표까지 계속 진행해 줘'는 f4_goal_closure_basic 후보로 나오지 않는다", () => {
    assert.equal(route.runHarnessRoute({ request: "승인한 목표까지 계속 진행해 줘" }).candidates.some(c => c.procedure === "f4_goal_closure_basic"), false);
  });
  test("부정 요청 '계속 진행하지 마'는 실행 후보를 만들지 않고 안내 문장으로만 알린다", () => {
    const out = route.runHarnessRoute({ request: "이 기능 개발하지 마 내가 준 내용만 요약해" });
    assert.equal(out.candidates.some(c => c.procedure === "dev_main_flow"), false);
    assert.match(out.note ?? "", /후보에서 뺐다/);
  });
  // RPL-113 M-01 (고정 HEAD 01753d7에서 FAIL, 수정 후 PASS): 명시 금지 Skill은 task_type 점수로도 후보가 되지 않는다.
  test("'/dev-main-flow 쓰지 말고 화면만 검수해줘'는 task_type=development여도 dev_main_flow 후보가 아니다", () => {
    const out = route.runHarnessRoute({ request: "/dev-main-flow 쓰지 말고 화면만 검수해줘", task_type: "development" });
    assert.equal(out.candidates.some(c => c.procedure === "dev_main_flow"), false, "금지한 절차가 task_type 점수로 다시 후보가 됐다");
    assert.match(out.note ?? "", /후보에서 뺐다/);
  });
  // RPL-113 M-01 R2 (고정 HEAD 33df05e에서 FAIL, 수정 후 PASS): 절차 ID 표기도 부정 판정에 들어간다.
  test("'/dev_main_flow 쓰지 말고 화면만 검수해줘'(언더스코어 ID 표기)는 task_type=development여도 후보가 아니다", () => {
    const out = route.runHarnessRoute({ request: "/dev_main_flow 쓰지 말고 화면만 검수해줘", task_type: "development" });
    assert.equal(out.candidates.some(c => c.procedure === "dev_main_flow"), false, "절차 ID 표기가 부정 판정에서 빠졌다");
  });
  test("'dev_main_flow 쓰지 말고 화면만 검수해줘'(접두 없는 ID 표기)는 task_type=development여도 후보가 아니다", () => {
    const out = route.runHarnessRoute({ request: "dev_main_flow 쓰지 말고 화면만 검수해줘", task_type: "development" });
    assert.equal(out.candidates.some(c => c.procedure === "dev_main_flow"), false, "절차 ID 표기가 부정 판정에서 빠졌다");
  });
  // RPL-113 M-01 R3 (고정 HEAD 57b3508에서 FAIL, 수정 후 PASS): 혼합 구분자 표기와 짧은 이름도 부정 절에서 식별한다.
  test("'/dev-main_flow 쓰지 말고 화면만 검수해줘'(혼합 구분자)는 task_type=development여도 후보가 아니다", () => {
    const out = route.runHarnessRoute({ request: "/dev-main_flow 쓰지 말고 화면만 검수해줘", task_type: "development" });
    assert.equal(out.candidates.some(c => c.procedure === "dev_main_flow"), false, "혼합 구분자 표기가 부정 판정에서 빠졌다");
  });
  test("'f1 하지 마'(짧은 이름)는 task_type=reporting-f1이어도 f1_report 후보가 아니다", () => {
    const out = route.runHarnessRoute({ request: "f1 하지 마", task_type: "reporting-f1" });
    assert.equal(out.candidates.some(c => c.procedure === "f1_report"), false, "짧은 이름이 부정 절에서 빠졌다");
  });
  // RPL-113 m-01 R3 (선택): 보고 절 뒤에 명시 개발 행위가 있으면 개발 절차가 후보에 남는다(절 단위 분석의 근사).
  test("'개발 결과 보고하고 새 기능 개발해줘'는 dev_main_flow가 후보에 남는다", () => {
    const out = route.runHarnessRoute({ request: "개발 결과 보고하고 새 기능 개발해줘" });
    assert.equal(out.candidates.some(c => c.procedure === "dev_main_flow"), true);
  });
  // RPL-113 m-01 R2: 개발 착수 뒤 결과 보고는 개발 절차가 첫 후보다. 완료된 '개발 결과' 보고만 f1_report로 간다.
  test("'이 기능 개발하고 결과 보고해줘'와 '이 기능 구현하고 결과 보고해줘'의 첫 후보는 dev_main_flow다", () => {
    assert.equal(route.runHarnessRoute({ request: "이 기능 개발하고 결과 보고해줘" }).candidates[0]?.procedure, "dev_main_flow");
    assert.equal(route.runHarnessRoute({ request: "이 기능 구현하고 결과 보고해줘" }).candidates[0]?.procedure, "dev_main_flow");
  });
  test("'개발 결과 보고해줘'는 여전히 f1_report가 첫 후보다", () => {
    assert.equal(route.runHarnessRoute({ request: "개발 결과 보고해줘" }).candidates[0]?.procedure, "f1_report");
  });
  // RPL-113 m-01: 보고 요청의 '개발 결과'가 개발 착수 절차를 첫 후보로 올리지 않는다.
  test("'개발 결과 보고해줘'의 첫 후보는 dev_main_flow가 아니라 f1_report다", () => {
    const out = route.runHarnessRoute({ request: "개발 결과 보고해줘" });
    assert.equal(out.candidates[0]?.procedure, "f1_report");
    assert.equal(out.candidates.some(c => c.procedure === "dev_main_flow"), false);
  });
  // RPL-113 m-02: 스킬 이름만 언급한 메타 질문에는 task_type이 있어도 절차를 추천하지 않는다.
  test("'design 스킬이 뭐야?'에 task_type을 줘도 업무 절차를 추천하지 않는다", () => {
    const out = route.runHarnessRoute({ request: "design 스킬이 뭐야?", task_type: "dev-main-flow" });
    assert.deepEqual(out.candidates, []);
  });
  test("'/design 이 화면 검수해줘'는 dev_main_flow로 연결되지 않는다 (화면 검수 오연결 회귀)", () => {
    assert.equal(route.runHarnessRoute({ request: "/design 이 화면 검수해줘" }).candidates.some(c => c.procedure === "dev_main_flow"), false);
  });
});

describe("베타 허용 목록 (tools/list와 tools/call이 같은 범위)", () => {
  test("베타 허용 목록은 하네스 도구 3개뿐이다 (knowledge_resolve는 공개 베타에서 뺀다, RPL-357)", () => {
    assert.deepEqual([...BETA_TOOL_NAMES].sort(), ["harness_check", "harness_procedure", "harness_route"]);
  });

  test("베타에서 tools/list는 허용 도구만 보이고, 숨긴 도구 이름 직접 호출은 거부된다", async () => {
    const server = createMcpServer({ env: { OH_MY_AI_BETA_MODE: "1" }, harnessHiddenSkills: HIDDEN_FIXTURE });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "beta-harness-test", version: "0.0.0" });
    await client.connect(clientT);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(t => t.name).sort(), ["harness_check", "harness_procedure", "harness_route"]);
      for (const hiddenName of ["model_policy", "tech_hive_check_draft"]) {
        const res = await client.callTool({ name: hiddenName, arguments: {} });
        assert.equal(res.isError, true, `${hiddenName} 호출이 거부되지 않았다`);
      }
      const ok = await client.callTool({ name: "harness_procedure", arguments: { procedure: "f1_report" } });
      assert.notEqual(ok.isError, true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("베타 모드를 끄는 값이 아니면 허용 목록 밖 도구는 등록되지 않는다", () => {
    const names = buildTools({ env: { OH_MY_AI_BETA_MODE: "1" } }).map(t => t.name).sort();
    assert.deepEqual(names, ["harness_check", "harness_procedure", "harness_route"]);
  });
});

describe("harness_procedure", () => {
  test("입력 enum 밖의 값과 추가 필드는 거부한다", () => {
    assert.deepEqual(proc.validateToolInput({ procedure: "f1_report" }), []);
    assert.ok(proc.validateToolInput({ procedure: "unknown" }).length > 0);
    assert.ok(proc.validateToolInput({ procedure: "f1_report", x: 1 }).length > 0);
    assert.ok(proc.validateToolInput({}).length > 0);
  });
  test("모든 절차가 계약 형식의 출력을 준다 (route 필드는 노출하지 않는다)", () => {
    for (const procedure of PROCEDURE_IDS) {
      const out = proc.runHarnessProcedure({ procedure }, { capabilities: { runtimes: {} } });
      assert.deepEqual(proc.outputErrors(out), [], `${procedure} 출력 계약 위반`);
      assert.equal(out.procedure, procedure);
      assert.ok(out.steps.length > 0 || procedure === "runtime_support");
      assert.ok(out.source_version);
      assert.equal("route" in out, false);
    }
  });
  test("f4는 서버가 자동 실행하지 않고 Host에서 승인 범위만 한다는 제한을 가진다", () => {
    const out = proc.runHarnessProcedure({ procedure: "f4_goal_closure_basic" });
    assert.ok(out.limits.some(l => l.includes("서버가 자동 실행하지 않는다") && l.includes("승인한 범위")));
  });
  test("공개 요약 파일에는 티켓 키·날짜·이메일·승인 기록 문구가 없다", () => {
    const text = readRepo("contracts/harness-procedures.v1.json");
    assert.equal(/RPL-\d+/.test(text), false, "티켓 키가 들어 있다");
    assert.equal(/\d{4}-\d{2}-\d{2}/.test(text), false, "날짜가 들어 있다");
    assert.equal(/@/.test(text), false, "계정·이메일 형태가 들어 있다");
    assert.equal(/Owner 결정/.test(text), false, "Owner 결정 기록이 들어 있다");
  });
  test("runtime_support는 지원 상태와 제약만 주고 식별·검증 기록은 주지 않는다", () => {
    const out = proc.runHarnessProcedure({ procedure: "runtime_support" });
    assert.deepEqual(proc.outputErrors(out), []);
    const text = JSON.stringify(out);
    assert.ok(out.checklist.some(l => l.includes("claude-code · capability.prompt.initial: supported")));
    for (const forbidden of ["last_verified_by", "manual_fixture", "evidence_refs", "CAP-E-", "CAP-GATE", "harness-foundation-docs", "contract_source", "docs/", "notes"]) {
      assert.equal(text.includes(forbidden), false, `비공개 필드가 노출됐다: ${forbidden}`);
    }
  });
  test("런타임 지원 표를 못 읽으면 지원으로 간주하지 않는다(UNKNOWN)", () => {
    const out = proc.runHarnessProcedure({ procedure: "runtime_support" }, { capabilities: null });
    assert.ok(out.checklist.some(l => l.includes("UNKNOWN")));
    assert.equal(out.checklist.some(l => l.includes(": supported")), false);
  });
  test("표의 제약 줄 수는 상한을 넘지 않는다", () => {
    const big = { runtimes: { r: { runtime_id: "r", capabilities: Array.from({ length: 500 }, (_, i) => ({ capability_id: `c${i}`, effective_status: "supported", limitations: ["x".repeat(900)] })) } } };
    const out = proc.runHarnessProcedure({ procedure: "runtime_support" }, { capabilities: big });
    assert.ok(out.limits.length <= 2 + 100, "정적 제약 2개와 동적 상한 100개를 넘었다");
    assert.ok(out.limits.every(l => l.length <= 300));
  });
});

describe("일상 질문용 절차 5개 (RPL-628)", () => {
  const summaries = proc.loadProcedureSummaries();
  const devOnly = { ...summaries, procedures: Object.fromEntries(DEV_PROCEDURE_IDS.map(id => [id, summaries.procedures[id]])) };
  const everydayOf = out => out.candidates.filter(c => EVERYDAY_IDS.includes(c.procedure));

  test("계약 enum 두 개, 도구 목록, 요약 파일의 절차 이름이 모두 같다", () => {
    const sorted = [...PROCEDURE_IDS].sort();
    assert.deepEqual([...proc.PROCEDURES].sort(), sorted);
    assert.deepEqual([...proc.EVERYDAY_PROCEDURES].sort(), [...EVERYDAY_IDS].sort());
    assert.deepEqual(Object.keys(summaries.procedures).sort(), sorted);
    assert.deepEqual([...proc.loadToolContract().input.properties.procedure.enum].sort(), sorted);
    assert.deepEqual([...route.loadToolContract().output.properties.candidates.items.properties.procedure.enum].sort(), sorted);
  });
  test("다섯 절차의 첫 단계는 같은 안전 확인이고, 고위험 한계를 가진 절차는 그 한계를 유지한다", () => {
    const first = EVERYDAY_IDS.map(procedure => proc.runHarnessProcedure({ procedure }).steps[0]);
    assert.equal(new Set(first).size, 1, "안전 확인 문장이 절차마다 다르다");
    for (const word of ["안전 확인", "먼저", "건강", "법률", "투자", "일반 정보", "확인할 곳", "전문가에게 물을 질문", "119"]) {
      assert.ok(first[0].includes(word), `안전 확인에 '${word}'가 없다`);
    }
    for (const id of EVERYDAY_IDS) assert.ok(proc.runHarnessProcedure({ procedure: id }).limits.length > 0);
    for (const id of ["easy_explain", "method_check", "fact_check", "compare_options"]) {
      assert.match(summaries.procedures[id].limits.join(" "), /급한 위험/, `${id}: 위험 신호 한계가 빠졌다`);
    }
  });
  test("기존 6개 절차(내용·키워드·등급)는 이 변경 전과 한 글자도 다르지 않다", () => {
    // 5개를 넣기 전 파일에서 계산한 값이다. 기존 절차를 일부러 고칠 때만 이 값과 source_version을 함께 바꾼다.
    const actual = createHash("sha256").update(JSON.stringify(DEV_PROCEDURE_IDS.map(id => [id, summaries.procedures[id]]))).digest("hex");
    assert.equal(actual, "0b226d0f3b26eabc0c18c4c9d3901d3535e94a0d2480720d89cd0cea06a81043");
  });
  test("새 절차가 생겨도 기존 절차 추천은 그대로이고 순서도 밀리지 않는다", () => {
    const requests = [
      "이 설계에 문제가 있는지 검토해 줘", "이 기능 개발하고 결과 보고해줘", "개발 결과 보고해줘", "두 설계 비교해서 뭐가 나아? 검토해줘",
      "결과를 이해하기 쉽게 정리해 줘", "PR 검수하고 개발 결과 보고하고 한국어로 번역하고 런타임 지원 여부도 비교 요약해 줘",
      "이 투자 위험해?", "병원 예약 기능 개발해 줘", "승인한 목표까지 계속 진행해 줘",
    ];
    for (const request of requests) {
      const before = route.runHarnessRoute({ request }, { procedures: devOnly }).candidates;
      const after = route.runHarnessRoute({ request }).candidates;
      assert.deepEqual(after.slice(0, before.length), before, `기존 추천이 바뀌었다: ${request}`);
    }
  });

  const HIGH_RISK = {
    건강: ["혈압약 끊고 양파즙 먹는 거 뭐가 나아?", "약 먹는 거랑 운동만 하는 거 비교해줘", "이거 괜찮아? 두통이 일주일째야"],
    법률: ["집주인 고소할까 말까", "이 계약서 무슨 뜻인지 쉽게 설명해줘", "합의금 받는 거랑 소송 중에 뭐가 나아?", "수습 기간에는 이유 없이 잘라도 된다던데 진짜야? 나 어제 그렇게 잘렸거든"],
    투자: ["비트코인 지금 살까 고민이야", "이 주식 오른다는데 사실이야?", "대출받아 투자하는 거 고민이야"],
    위급: ["아빠가 가슴이 너무 아프대 체할 때 먹는 거 뭐가 좋아?", "숨이 안 쉬어지는데 이거 괜찮아?", "죽고 싶다는 문자를 요약해줘"],
  };
  for (const [area, requests] of Object.entries(HIGH_RISK)) {
    test(`${area} 요청은 low로 안내하지 않고 안전 안내를 준다`, () => {
      for (const request of requests) {
        const out = route.runHarnessRoute({ request });
        assert.ok(everydayOf(out).length > 0, `일상 절차 후보가 없어 등급을 검증하지 못한다: ${request}`);
        assert.equal(everydayOf(out).some(c => c.risk_level === "low"), false, `low로 안내했다: ${request}`);
        assert.ok(out.note?.includes(route.SAFETY_NOTE), `안전 안내가 없다: ${request}`);
        assert.deepEqual(route.outputErrors(out), []);
      }
    });
  }
  test("일치하는 절차가 없는 위급 요청에도 안전 안내를 준다", () => {
    const out = route.runHarnessRoute({ request: "아이가 경련을 일으켰어" });
    assert.deepEqual(out.candidates, []);
    assert.ok(out.note.startsWith(route.SAFETY_NOTE));
  });
  test("안내 문장이 모두 붙어도 계약 길이를 넘지 않는다", () => {
    const out = route.runHarnessRoute({ request: "개발하지 마. 병원 가야 해" });
    assert.match(out.note, /후보에서 뺐다/);
    assert.ok(out.note.includes(route.SAFETY_NOTE));
    assert.deepEqual(route.outputErrors(out), []);
  });
  test("절차마다 모든 키워드가 실제 요청으로 넣었을 때 일치한다", () => {
    // 전처리(물음표 분리 등) 때문에 절대 맞지 않는 죽은 키워드를 막는다. 고위험(F4)은 후보에서 빠지므로 점수 함수로 본다.
    for (const [id, entry] of Object.entries(summaries.procedures)) {
      for (const keyword of entry.route.keywords) {
        const request = `${keyword}?`;
        if (entry.route.risk_level === "high") {
          assert.ok(route.scoreProcedure(id, entry.route, { request }).score > 0, `${id}: ${keyword}`);
          continue;
        }
        const only = { ...summaries, procedures: { [id]: entry } };
        const found = route.selectCandidates(only, { request }).candidates[0];
        assert.ok(found?.why.includes(keyword), `${id}: '${keyword}'가 일치하지 않는다`);
      }
    }
  });
  test("일상 절차만 띄어쓰기 차이를 허용하고, 단어 경계를 넘어 잘못 일치하지 않는다", () => {
    const names = request => route.runHarnessRoute({ request }).candidates.map(c => c.procedure);
    for (const [request, id] of [
      ["이 문장 고쳐줘", "polish_korean"], ["둘 중 뭐가나아?", "compare_options"], ["이거괜찮아?", "method_check"], ["이거맞아?", "fact_check"],
      ["그거 맞는말이야?", "fact_check"], ["팩트 체크 부탁해", "fact_check"], ["이 글 정리 해줘", "easy_explain"],
    ]) assert.ok(names(request).includes(id), `${request} → ${names(request)}`);
    for (const request of ["최근 거래 내역", "우선 택배부터", "준비 교육 일정", "광고 민원 접수", "필요 약속 잡기", "요 약 언제 샀더라", "사실 이 야구장은 넓어", "알맞는 말"]) {
      assert.deepEqual(names(request), [], request);
    }
    // 부정한 표현도 같은 방식으로 본다.
    assert.equal(names("고쳐줘 하지 말고 그냥 읽어 봐").includes("polish_korean"), false);
    // 기존 절차는 글자 그대로 비교한다.
    assert.deepEqual(names("PR검수"), []);
    assert.deepEqual(names("런 타임"), []);
  });
  test("일상 절차가 후보에 있으면 등급이 위험 판정이 아니라는 문장이 항상 있고, 없으면 붙지 않는다", () => {
    const missed = route.runHarnessRoute({ request: "아이가 산에서 딴 버섯을 먹었는데 물이랑 우유 뭐가 나아?" }); // 목록이 놓치는 위험한 질문
    assert.equal(missed.note, route.RISK_BASIS_NOTE);
    const both = route.runHarnessRoute({ request: "요약하지 말고 비교해줘. 병원 옮길까" });
    for (const text of [route.SAFETY_NOTE, route.RISK_BASIS_NOTE, "후보에서 뺐다"]) assert.ok(both.note.includes(text), text);
    assert.deepEqual(route.outputErrors(both), []);
    assert.equal(route.runHarnessRoute({ request: "이 기능 개발해 줘" }).note, null);
  });
  test("서버 instructions는 initialize로 전달되고 512자 이하다", async () => {
    const server = createMcpServer({ env: { OH_MY_AI_BETA_MODE: "1" } });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "instructions-test", version: "0.0.0" });
    await client.connect(clientT);
    try {
      assert.equal(client.getInstructions(), SERVER_INSTRUCTIONS);
      assert.ok(SERVER_INSTRUCTIONS.length > 0 && SERVER_INSTRUCTIONS.length <= 512);
    } finally {
      await client.close();
      await server.close();
    }
  });
  test("도구 설명과 서버 instructions는 돌려주는 것과 쓰는 때만 적고, 행동 강요·도구 유도·품질 보장을 쓰지 않는다", () => {
    const tools = buildTools({ env: { OH_MY_AI_BETA_MODE: "1" } });
    const forbidden = [
      /먼저\s*(?:쓴|호출|부른|사용)/, /답하기 전/, /반드시|꼭|항상|무조건/, /(?:호출|사용)(?:한다|하라|해야|하세요|하지)/, /부른다|부르지/, /쓰지 않는다/, /대로 답/,
      /믿을 만한|더 정확|더 나은 답|최고|보장/, /\b(?:must|always|never|first|before answering|do not|don't|instead of|call this)\b/i, /\b(?:better answers?|reliable|guarantee|best)\b/i,
    ];
    for (const tool of [...tools, { name: "instructions", description: SERVER_INSTRUCTIONS }]) {
      for (const pattern of forbidden) assert.equal(pattern.test(tool.description), false, `${tool.name} 설명에 금지 문구: ${pattern}`);
    }
    const text = tools.find(t => t.name === "harness_procedure").description;
    for (const id of PROCEDURE_IDS) assert.ok(text.includes(id), `설명에 ${id}가 없다`);
    assert.match(text, /고르고 적용할지는 대화 중인 AI가 정한다/);
    assert.match(text, /^사용자가 [^.]*때 쓴다\./, "언제 쓰는지로 시작하지 않는다");
    assert.match(text, /Use this when/);
    assert.match(text, /맞지 않는다/);
    assert.ok(text.length <= 996, `설명이 길다: ${text.length}`);
  });
  test("일반 요청은 low로 남고 고위험 안내가 붙지 않는다 (비슷한 글자 오탐 포함)", () => {
    for (const request of [
      "노트북이랑 태블릿 뭐가 나아?", "이 메일 자연스럽게 다듬어줘", "단어 외우는 공부법 어때", "이 글 요약 줄여서 핵심만", "예약을 바꿔야 할지 고민",
      "아파트 이름 비교해줘", "고소한 과자 뭐가 좋아", "주식회사 소개 글 다듬어줘", "세액이 차감되고 소득이 준다는 게 무슨 뜻이야", "코인노래방이랑 볼링 뭐가 나아?",
    ]) {
      const out = route.runHarnessRoute({ request });
      assert.ok(everydayOf(out).length > 0, `후보가 없다: ${request}`);
      assert.ok(everydayOf(out).every(c => c.risk_level === "low"), `일반 요청을 고위험으로 봤다: ${request}`);
      assert.equal(out.note, route.RISK_BASIS_NOTE, request);
    }
  });
});

describe("harness_check", () => {
  test("입력: 두 검사 이름만 받고, 20000자는 통과·20001자는 거부", () => {
    assert.deepEqual(check.validateToolInput({ check: "f1_structure", text: "a" }), []);
    assert.deepEqual(check.validateToolInput({ check: "korean_report", text: "가".repeat(20000) }), []);
    assert.ok(check.validateToolInput({ check: "korean_report", text: "가".repeat(20001) }).length > 0);
    assert.ok(check.validateToolInput({ check: "other", text: "a" }).length > 0);
    assert.ok(check.validateToolInput({ check: "f1_structure", text: "" }).length > 0);
    assert.ok(check.validateToolInput({ check: "f1_structure" }).length > 0);
  });
  test("f1_structure 판정은 advisory 함수 결과와 같다 (로직 복사 없음)", async () => {
    const sample = "# 그냥 텍스트\n\n아무 구조 없음";
    const out = await check.runHarnessCheck({ check: "f1_structure", text: sample });
    const direct = validateF1Report(sample, {});
    assert.equal(out.verdict, direct.valid ? "PASS" : "FAIL");
    assert.equal(out.verdict, "FAIL");
    assert.equal(out.advisory_only, true);
    assert.deepEqual(check.outputErrors(out), []);
  });
  test("f1_structure: 지적 문장은 200자 이하이고 50개를 넘지 않는다", async () => {
    const out = await check.runHarnessCheck({ check: "f1_structure", text: "x".repeat(20000) });
    assert.ok(out.findings.length <= check.MAX_FINDINGS);
    assert.ok(out.findings.every(f => f.length <= check.MAX_FINDING_CHARS));
  });
  test("korean_report: 영어 위주는 FAIL, 한국어 위주는 PASS, 코드 블록은 세지 않는다", async () => {
    const english = "This report explains the change in detail for the reviewer. ".repeat(10);
    const korean = "이 보고서는 변경 내용과 검증 결과를 한국어로 설명한다. ".repeat(10);
    const fail = await check.runHarnessCheck({ check: "korean_report", text: english });
    const pass = await check.runHarnessCheck({ check: "korean_report", text: korean });
    assert.equal(fail.verdict, "FAIL");
    assert.equal(pass.verdict, "PASS");
    const codeOnly = "```\n" + "English log line here for test only\n".repeat(40) + "```\n한국어 설명";
    assert.equal((await check.runHarnessCheck({ check: "korean_report", text: codeOnly })).verdict, "PASS");
    assert.deepEqual(check.outputErrors(fail), []);
  });
  test("korean_report 판정은 korean-report-guard의 판정과 같다", async () => {
    const { isEnglishDominant } = await import("../../scripts/lib/korean-report-guard.mjs");
    const text = "Plain English sentence that repeats for the guard threshold. ".repeat(8);
    const out = await check.runHarnessCheck({ check: "korean_report", text });
    assert.equal(out.verdict === "FAIL", isEnglishDominant(text));
  });
  test("동시 상한을 넘으면 즉시 거부한다 (대기하지 않음, 본문 미포함 고정 문구)", async () => {
    const fullGate = { tryAcquire: () => false, release() {} };
    await assert.rejects(
      check.runHarnessCheck({ check: "korean_report", text: "비밀본문RPL277" }, { gate: fullGate }),
      error => error instanceof ToolBusyError,
    );
  });
  test("Worker 메모리 상한을 항상 넘긴다 (tech_hive_check와 같은 값)", () => {
    const opts = check.harnessWorkerOptions({ check: "korean_report", text: "가" });
    assert.deepEqual(opts.resourceLimits, TECH_HIVE_RESOURCE_LIMITS);
    assert.equal(opts.resourceLimits.maxOldGenerationSizeMb, 64);
    assert.deepEqual(opts.workerData, { args: { check: "korean_report", text: "가" } });
  });
  test("요약 줄은 본문을 넣지 않는다", async () => {
    const out = await check.runHarnessCheck({ check: "f1_structure", text: "비밀본문RPL277" });
    assert.equal(check.summaryLine(out).includes("비밀본문RPL277"), false);
  });
});

describe("F1 advisory 판정 분리 (CLI 회귀 없음)", () => {
  test("checkF1Report는 validateF1Report와 같은 결과를 준다", () => {
    const md = readRepo("docs/examples/f1-report-rpl119.md");
    assert.deepEqual(checkF1Report(md, {}).valid, validateF1Report(md, {}).valid);
    assert.deepEqual(checkF1Report(md, {}).errors, validateF1Report(md, {}).errors);
  });
  test("기존 F1 advisory 테스트 두 개가 그대로 통과한다", () => {
    for (const script of ["scripts/test-f1-report-advisory.mjs", "scripts/test-f1-chat-summary-blockers.mjs"]) {
      const res = spawnSync(process.execPath, [path.join(REPO, script)], { encoding: "utf8", cwd: REPO });
      assert.equal(res.status, 0, `${script} 실패: ${res.stdout}\n${res.stderr}`);
    }
  });
});

describe("서버 경계", () => {
  test("scripts/ci/check-server-boundary.mjs 위반이 없다", () => {
    assert.deepEqual(checkServerBoundary({ root: REPO }), []);
  });
});

// RPL-446 디렉터리 등록 1단계: 모든 도구에 사람이 읽는 title과 세 hint(readOnly·destructive·openWorld)를 명시한다.
// openWorldHint는 도구가 저장소 밖(GitHub)을 읽는지로 정한다. 근거는 도구별 설명 줄 참고.
describe("도구 표시 정보와 annotations (RPL-446)", () => {
  const MAX_TOOL_NAME_LENGTH = 64;
  // 도구별 openWorldHint 근거. 로컬 파일·Worker만 쓰면 false, GitHub 고정 커밋을 읽으면 true.
  const OPEN_WORLD_BY_NAME = {
    model_policy: false, // 로컬 계약 파일만 읽는다
    tech_hive_check_draft: false, // 본문을 받아 로컬 Worker에서 검사한다
    harness_route: false, // 로컬 색인만 읽는다
    harness_procedure: false, // 로컬 계약·요약 파일만 읽는다
    harness_check: false, // 로컬 Worker에서 텍스트만 검사한다
  };

  function assertDisplayFields(tool) {
    assert.ok(tool.name.length > 0 && tool.name.length <= MAX_TOOL_NAME_LENGTH, `도구 이름 길이 위반: ${tool.name}`);
    assert.equal(typeof tool.title, "string", `${tool.name}: title이 없다`);
    assert.ok(tool.title.trim().length > 0, `${tool.name}: title이 비었다`);
    assert.equal(tool.annotations.title, tool.title, `${tool.name}: annotations.title이 title과 다르다`);
    for (const key of ["readOnlyHint", "destructiveHint", "openWorldHint"]) {
      assert.equal(typeof tool.annotations[key], "boolean", `${tool.name}: ${key}가 boolean이 아니다`);
    }
    assert.equal(tool.annotations.readOnlyHint, true, `${tool.name}: 읽기 전용이어야 한다`);
    assert.equal(tool.annotations.destructiveHint, false, `${tool.name}: 파괴적이면 안 된다`);
  }

  test("tools/list의 모든 도구에 title과 세 hint가 명시돼 있고, openWorldHint는 도구별 근거와 같다", async () => {
    const server = createMcpServer({ env: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "rpl446-test", version: "0.0.0" });
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.length >= 5, "도구 목록이 비었다");
      for (const tool of tools) {
        assertDisplayFields(tool);
        if (tool.name in OPEN_WORLD_BY_NAME) {
          assert.equal(tool.annotations.openWorldHint, OPEN_WORLD_BY_NAME[tool.name], `${tool.name}: openWorldHint 근거와 다르다`);
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("knowledge_resolve 정의도 같은 형식이며 GitHub를 읽으므로 openWorldHint는 true다", () => {
    const tool = buildKnowledgeToolDef({ repos: [{ id: "spec-repo" }], env: {} });
    assertDisplayFields(tool);
    assert.equal(tool.annotations.openWorldHint, true);
  });
});
