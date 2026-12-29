#!/usr/bin/env node
// RPL-616: 제품의 언어 — 문구 규칙 선택·전달, 구조안의 문구 칸, 콘텐츠 판정. 제품·정본은 가상이고 모델·브라우저·네트워크를 쓰지 않는다.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { claimSources, judgeClaims, parseClaims } from "./design-agent/claims.mjs";
import { copyNeed, requestTypeOf } from "./design-agent/context.mjs";
import { copyIds, judgeCopy } from "./design-agent/copy.mjs";
import { shownOn } from "./design-agent/prompts.mjs";
import { chooseVersion } from "./design-agent/workflow.mjs";
import { fakeAi, fakeVerify, forge, go, good, html, pass, planOf, shownBy, verdict, withRules } from "./fixtures/design-agent/kit.mjs";

const UX = "docs/rules/ux-writing.md", INTRO = "docs/proposals/2026-12-ds-v2/content/design/content-design-system.md";
const RULES = {
  [UX]: `# 문구 규칙
머리말-1000
## 1. 말투 (정식)
| # | 원칙 |
|---|---|
| U1 | 짧게-1001 |

- 보조 원칙-1002

| 근거 | 제품A |
|---|---|
| U1 | 적용 기록-1003 |

## 2. 상태별 문구 틀 (정식 행)
| 상태 | 틀 |
|---|---|
| 빈 화면 | 아직 없어요-1004 |

| 근거 | 제품A |
|---|---|
| 빈 화면 | 적용 기록-1005 |

## 3. 금지어 (정식)
| 금지 | 대신 |
|---|---|
| 서버 | 연결-1006 |

- \`[grep]\` 검사 명령-1007
- 근거(적용): 기록-1008
- **해결(제품A):** 기록-1009
- **알려진 미충족(제품A):** 기록-1010
  - 이어진 기록-1011
- **Owner 결정 예외(제품A):** 허용한 문구-1014
- 규칙 줄-1012

## 4. 다음 절
다음 본문-1013
`,
  [INTRO]: `# 콘텐츠
#### A4-1. 앞 절
앞 본문-2001
#### A4-2. 소개 문구 절차 [제안]
절차-2002

   | 요소 | 쓰는 법 |
   |---|---|
   | 제목 | 달라지는 점-2003 |

#### A4-2 부기
기록-2005

#### A4-3. 뒤 절
뒤 본문-2004
`,
};
const NO_DOCS = { "docs/rules/other.md": "다른 규칙\n" };
const VOICE = "말투는 담백한 해요체로 쓴다-3001";
const PAGE = { html: html("<h1>모든 주문을 자동으로 환불해요</h1><button>주문하기</button>") };
const COPY_ONLY = "요청 유형: 문구 수정\n주문 목록의 문구만 다듬어 주세요", LANDING = "요청 유형: 새 화면\n랜딩 페이지를 새로 만들어 주세요";
const rules = (change = () => {}, files = RULES) => withRules(files, config => change(config.products.sample, config));
const intro = product => { product.screens.list.surface = "intro"; };
const voiced = product => { product.voice = [{ repo: product.policy[0].repo, path: "screen.tsx" }]; };
const answer = (id, value, over = {}) => ({ id, verdict: value, screen: "", source: "", evidence: ["m375.png"], reason: `${id}-본 것`, ...over });
const said = (...content) => ({ output: { ...verdict(), content } });
const lie = over => answer("fact", "below", { screen: "모든 주문을 자동으로 환불해요", source: "정책 본문 비공개-5519", ...over });
const status = r => shownBy("status", r.runDir).stdout;
const keys = r => r.run.open_defects.map(item => [item.key, item.status]);
const runWith = async (request, w, ...answers) => { const ai = fakeAi(...(answers.length ? answers : [good, pass])), r = await go(ai, { w, request }); return { ...r, ai, prompts: ai.calls.map(call => call.prompt) }; };
const need = (request, screen = {}) => copyNeed(requestTypeOf(request, screen), screen.surface, request);
const typed = (type, request) => `요청 유형: ${type}\n${request.replace(/^요청 유형: .*\n/, "")}`;

test("유형 계약: 요청문에 적힌 유형만 보고, 요청 내용이나 화면 설정의 유형으로는 켜지 않는다", () => {
  const body = "색상만 바꿔 줘. 문구를 고쳐 줘. 화면을 새로 만들어 줘";
  for (const [type, value, on, reason] of [
    ["문구 수정", "partial", true, "copy_edit"], ["copy", "partial", true, "copy_edit"], ["새 화면", "redesign", true, "redesign"], ["신규 제작", "redesign", true, "redesign"], ["new", "redesign", true, "redesign"],
    ["재설계", "redesign", true, "redesign"], ["redesign", "redesign", true, "redesign"], ["부분 수정", "partial", false, "partial"], ["partial", "partial", false, "partial"], ["아무거나", "redesign", false, "type_unknown"], ["Copy edit please", "redesign", false, "type_unknown"],
  ]) {
    // 설정의 유형은 요청문에 유형이 없을 때의 자료 범위일 뿐이다.
    for (const screen of [{}, { requestType: "redesign" }, { requestType: "partial" }]) assert.deepEqual([requestTypeOf(typed(type, body), screen).value, need(typed(type, body), screen).on, need(typed(type, body), screen).reason], [value, on, reason], `${type} ${JSON.stringify(screen)}`);
  }
  for (const [lines, value, on, reason] of [["요청 유형: 문구 수정\n요청 유형: copy\n", "partial", true, "copy_edit"], ["요청 유형: 재설계\n요청 유형: 재설계\n", "redesign", true, "redesign"], ["요청 유형: 문구 수정\n요청 유형: 재설계\n", "redesign", false, "type_conflict"], ["요청 유형: 문구 수정\n요청 유형: 부분 수정\n", "redesign", false, "type_conflict"], ["요청 유형: 문구 수정\n요청 유형: 몰라\n", "redesign", false, "type_unknown"], ["요청 유형:\n", "redesign", false, "no_type"]]) {
    assert.deepEqual([requestTypeOf(lines + body).value, need(lines + body).on, need(lines + body).reason], [value, on, reason], lines);
  }
  for (const [screen, value, reason] of [[{}, "redesign", "no_type"], [{ requestType: "redesign" }, "redesign", "type_from_config"], [{ requestType: "partial" }, "partial", "type_from_config"]]) {
    const { on, reason: why, notice } = need(body, screen);
    assert.deepEqual([requestTypeOf(body, screen).value, on, why], [value, false, reason]);
    assert.match(notice, /"요청 유형: 문구 수정".*"요청 유형: 재설계"/);
  }
  assert.match(need(typed("아무거나", body)).notice, /알 수 없음/);
  assert.match(need("요청 유형: 문구 수정\n요청 유형: 재설계").notice, /서로 다른/);
  assert.throws(() => requestTypeOf(body, { requestType: "copy" }), /requestType/, "설정에는 자료 범위만 적는다");
  for (const [surface, on, told] of [["intro", true, false], ["task", false, false], [undefined, false, true]]) assert.deepEqual([need(LANDING, { surface }).intro.on, Boolean(need(LANDING, { surface }).intro.notice)], [on, told]);
});

test("전달: 문구만 고치는 요청은 구조안 없이 규칙 줄만 원문 그대로 받고, 적용 기록은 받지 않는다", async () => {
  const r = await runWith(COPY_ONLY, rules());
  assert.equal(r.prompts.length, 2);
  for (const prompt of r.prompts) {
    for (const mark of [1001, 1002, 1004, 1006, 1012, 1014]) assert.ok(prompt.includes(`-${mark}`), `${mark}`);
    for (const mark of [1000, 1003, 1005, 1007, 1008, 1009, 1010, 1011, 1013, 2002]) assert.ok(!prompt.includes(`-${mark}`), `${mark}`);
    assert.match(prompt, /승인된 제품 정본\(고지·정책·용어\), UX 문구 규칙, 소개 문구 후보 순서/);
    assert.match(prompt, /제품 말투 정본이 없다/);
  }
  assert.ok(!r.prompts[0].includes("plan.json") && !("quality" in r.ai.calls[1].schema.properties));
  assert.deepEqual(r.ai.calls[1].schema.properties.content.items.properties.id.enum, ["fact", "guidance", "clarity"], "소개 화면도 말투 정본도 없으면 묻지 않는다");
  assert.deepEqual([r.run.result, r.run.copy.sections.map(item => [item.id, item.status, item.by]), r.run.copy.voice], ["DELIVERED", [["tone", "PASS", "copy_edit"], ["states", "PASS", "copy_edit"], ["banned", "PASS", "copy_edit"]], "none"]);
  assert.ok(r.run.copy.sections.every(item => /^[0-9a-f]{64}$/.test(item.sha256) && item.ranges.length > 0 && item.chars > 0));
  assert.match(status(r), /^문구 규칙: 전달함\(요청 유형: 문구 수정, 요청문에 적힘\)$/m);
  assert.deepEqual([r.run.request_type, r.run.ux_plan.reason], [{ value: "partial", source: "request", copy: true }, "partial"]);
  assert.match(status(r), /문구 규칙: UX 문구 말투 전달함\(\d+자\)/);
  assert.match(status(r), /제품 말투 정본: 없음\. 말투는 후보안/);
  assert.match(status(r), /콘텐츠 품질 의견\(합격 판정 아님\): 이해하기 쉬움/);
  assert.deepEqual(fakeVerify(r.runDir).reasons, []);
  const simple = await runWith(COPY_ONLY, rules(product => { product.screens.list.states = ["default"]; product.screens.list.dataScreen = false; }));
  assert.ok(!simple.prompts[0].includes("-1004"));
  assert.match(status(simple), /UX 문구 상태별 틀 해당 없음\(화면에 기본 상태만 있음\)/);
});

test("전달: 색·배치·문구와 무관한 수정의 요청문과 답 형식에는 문구에 관한 것이 하나도 더해지지 않는다", async () => {
  for (const request of ["색상만 바꿔 주세요", "배치만 바꿔 주세요", "요청 유형: 부분 수정\n아이콘을 바꿔 주세요"]) {
    // 정본과 말투 설정이 있어도, 없는 설정과 요청문이 같아야 한다.
    const must = { output: verdict({ issues: [{ severity: "must", area: "여백", fix: "맞춘다", evidence: ["m375.png"] }] }) }, answers = [good, must, { html: html("<p>고침</p>") }, pass];
    const [plain, full] = [await runWith(request, rules(() => {}, NO_DOCS), ...answers), await runWith(request, rules(product => { voiced(product); intro(product); }), ...answers)];
    const same = r => r.ai.calls.map(call => [call.prompt.replace(/(design|product)-\d+/g, "$1-N"), JSON.stringify(call.schema)]);
    assert.deepEqual(same(plain), same(full), request);
    assert.ok(full.ai.calls.every(call => !/<콘텐츠>|<콘텐츠 답>|UX 문구|message\(/.test(call.prompt) && !("content" in (call.schema?.properties ?? {}))));
    assert.deepEqual([full.run.copy.on, full.run.copy.sections, fakeVerify(full.runDir).reasons], [false, undefined, []]);
    // 넣지 않았으면 이유와 넣는 방법을 요약에만 한 줄로 알린다.
    assert.equal(status(full).match(/^문구 규칙: 넣지 않음\(요청 유형: .*요청 유형: 문구 수정/gm)?.length, 1, request);
    assert.equal(status(full).match(/^문구 규칙/gm).length, 1, request);
  }
});

// 앞서 말만 보고 판정하다 어긋났던 문장을 모두 모았다. 유형이 없으면 어떤 문장이든 문구 규칙이 없다.
const LOOK_REQUESTS = ["색상만 바꿔 줘", "배치만 바꿔 줘", "버튼 간격만 줄여 줘", "글자 크기만 키워 줘", "요청 유형: 부분 수정\n아이콘을 바꿔 줘", "Only adjust the spacing", "카드 간격만 좁혀 줘", "버튼 위치만 오른쪽으로 옮겨 줘", "정렬만 맞춰 줘", "여백만 넓혀 줘", "폰트만 바꿔 줘",
  "색상만 바꿔 줘. 문구는 바꾸지 마", "버튼 색상을 바꿔 줘", "카드 간격을 줄여 줘", "색과 여백만 조금 손봐 줘", "Just change the colors", "배치를 조정해 줘", "로그인 화면의 버튼 색상을 바꿔 줘", "로그인 화면은 간격을 줄여 줘", "로그인 화면이 답답하다. 여백을 넓혀 줘", "로그인 화면 버튼 색을 바꿔 줘", "배치를 새로 만들어 줘", "문구 수정 없이 색상을 바꿔 줘", "로그인 화면을 파란색으로 바꿔 줘", "로그인 화면은 그대로 두고 여백만 줄여 줘", "Change the colors of the login page", "Fix the login page spacing",
  "화면을 어둡게 바꿔 줘", "화면을 다크 모드로 바꿔 줘", "목록 화면을 두 열로 바꿔 줘", "화면을 더 밝게 바꿔 줘", "설정 화면을 다크모드로 바꿔 주세요", "화면을 넓게 조정해 줘", "목록 화면을 한 줄에 카드 두 개로 바꿔 줘", "페이지를 좀 더 어둡게 해 줘", "폼을 가운데로 옮겨 줘", "Change the page to dark mode",
  "텍스트를 진하게 바꿔 줘", "로그인 화면을 만들 때 쓴 색을 바꿔 줘", "배경을 새로 만들어 줘", "버튼을 둥글게 디자인해 줘", "버튼을 새로 만들어 줘", "Create more contrast", "Make the text bold"];
const UNSURE_REQUESTS = ["로그인 화면이 답답하다. 고쳐 줘", "로그인 화면을 개선해 줘", "로그인 화면 좀 더 보기 쉽게 개선해 줘", "로그인 화면이 답답하다. 더 보기 쉽게 고쳐 줘", "로그인 화면을 고치고 색도 바꿔 줘", "로그인 화면 디자인을 바꿔 줘", "Improve the login page",
  "대시보드를 만들어 줘. 배경은 흰색으로", "온보딩 화면 3개를 만들어 줘. 색은 파란색", "주문 목록을 개선해 줘. 버튼 색은 그대로 둬", "로그인 화면의 사용성과 배치를 개선해 줘", "새 설정 화면. 배치는 2단", "Redesign the page layout and copy", "Change the button color and text",
  "아이콘을 둥글게 바꿔 줘", "랜딩 페이지로 가는 링크를 추가해 줘", "로그인 화면 버튼 고쳐 줘", "주문 목록의 빈 상태를 더 알기 쉽게 고쳐 주세요"];
const WORD_REQUESTS = ["문구만 다듬어 줘", "빈 상태 문구를 고쳐 줘", "로그인 화면의 문구를 다듬어 줘", "로그인 화면을 새로 만들어 줘", "새 설정 화면을 만들어 줘", "설정 화면을 만들어 줘", "주문 목록을 새로 만들어 줘", "로그인 페이지를 리뉴얼해 줘", "재설계해 줘", "Redesign the login screen", "Create a landing page", "색상만 유지하고 새로 만들어 줘", "문구를 고쳐 줘", "오류 메시지를 더 친절하게", "랜딩 페이지를 새로 만들어 줘", "Rewrite the error message", "Create a new login page"];
test("바이트 비교: 유형을 적지 않으면 어떤 요청이든 문구 자료가 없을 때와 요청문·답 형식이 같고, 적으면 적힌 유형만 따른다", async () => {
  const must = { output: verdict({ issues: [{ severity: "must", area: "여백", fix: "맞춘다", evidence: ["m375.png"] }] }) }, answers = [good, must, { html: html("<p>고침</p>") }, pass];
  const all = [...LOOK_REQUESTS, ...UNSURE_REQUESTS, ...WORD_REQUESTS];
  for (const request of all) {
    const [plain, full] = [await runWith(request, rules(() => {}, NO_DOCS), ...answers), await runWith(request, rules(product => { voiced(product); intro(product); }), ...answers)];
    const same = r => r.ai.calls.map(call => [call.prompt.replace(/(design|product)-\d+/g, "$1-N"), JSON.stringify(call.schema)]);
    assert.equal(full.ai.calls.length, 4, request);
    assert.deepEqual(same(plain), same(full), request);
    assert.match(full.run.copy.notice, /"요청 유형: 문구 수정"/, `끄면 켜는 방법을 알린다: ${request}`);
    assert.ok(full.run.copy.on === false && full.ai.calls.every(call => !/<콘텐츠>|UX 문구|message\(/.test(call.prompt)), request);
  }
  for (const request of all) for (const [type, on] of [["문구 수정", true], ["copy", true], ["새 화면", true], ["new", true], ["재설계", true], ["redesign", true], ["부분 수정", false], ["partial", false]]) assert.equal(need(typed(type, request)).on, on, `${type}: ${request}`);
});

test("전달: 소개 화면은 후보 절차와 문구 칸을 받고, 평가는 가치 전달을 더 답한다", async () => {
  const copy = { message: { text: "주문을 잊지 않게 한다", basis: "request", quote: "랜딩 페이지를 새로" }, voice: { text: "담백한 해요체", basis: "source", quote: "정책 본문 비공개-5519" }, evidence: { text: "환불 기능은 문구 규칙에 있음", basis: "source", quote: "짧게-1001" } };
  const plan = change => ({ ...good, files: { "plan.json": JSON.stringify((value => ({ ...value, items: [...value.items, ...Object.entries({ ...copy, ...change }).filter(([, row]) => row).map(([id, row]) => ({ id, ...row }))] }))(JSON.parse(planOf()))) } });
  const r = await runWith(LANDING, rules(intro), plan({}), pass);
  const [produce, evaluate] = r.prompts;
  assert.ok(produce.includes("-2002") && produce.includes("-2003") && !produce.includes("-2001") && !produce.includes("-2004"));
  assert.match(produce, /소개 문구 절차\(후보, 필수 아님\)/);
  assert.match(produce, /items에 세 칸을 더 적는다\(소개 화면이라 필수\)/);
  assert.ok(!produce.includes("-2005"), "이름이 비슷한 부기 절은 넣지 않는다");
  assert.ok(!evaluate.includes("-2002"), "쓰는 절차는 평가의 기준이 아니다");
  assert.deepEqual(r.ai.calls[1].schema.properties.content.items.properties.id.enum, ["fact", "guidance", "clarity", "value"]);
  assert.deepEqual(r.step("produce").plan.items.slice(6).map(item => [item.id, item.basis]), [["message", "request"], ["voice", "assumption"], ["evidence", "assumption"]], "말투는 말투 정본에서만, 기능 근거는 제품 정본에서만 확인된다");
  assert.match(evaluate, /"칸":"제품 말투"[^\n]*"근거":"후보안"/);
  assert.equal(r.step("evaluate").plan_answers.length, 6, "구조안 대조 질문은 늘리지 않는다");
  assert.deepEqual(fakeVerify(r.runDir).reasons, []);
  const lacking = await runWith(LANDING, rules(intro), good, good);
  assert.deepEqual([lacking.run.result, lacking.run.halt.reason], ["FAILED", "ai_format_error:plan_invalid:message_missing"]);
  // 소개가 아닌 새 화면에서는 문구 칸이 없거나 틀려도 다시 부르지 않는다.
  const form = "요청 유형: 새 화면\n로그인 화면을 새로 만들어 주세요";
  for (const page of [good, plan({ message: { text: " ", basis: "design", quote: "" }, voice: null, evidence: { text: "가".repeat(300), basis: "assumption", quote: "" } })]) {
    const other = await runWith(form, rules(), page, pass);
    assert.deepEqual([other.run.result, other.ai.calls.length, other.step("produce").plan.items.length], ["DELIVERED", 2, 6]);
    assert.match(status(other), /문구 규칙: 화면 설정에 surface가 없어 소개 문구 절차를 넣지 않음/);
  }
});

test("전달: 정본이 없거나 상한을 넘으면 이유를 보이고 넘어가며, 전달했다고 하지 않는다", async () => {
  const gone = await runWith(COPY_ONLY, rules(() => {}, NO_DOCS));
  assert.deepEqual([gone.run.result, gone.run.copy.sections.map(item => [item.status, item.reason])], ["DELIVERED", Array(3).fill(["NOT_RUN", "정본 문서 없음"])]);
  assert.match(status(gone), /^문구 규칙: 전달 못함\(요청 유형: 문구 수정, 요청문에 적힘\)/m);
  assert.match(status(gone), /문구 규칙: UX 문구 말투 전달 못함\(정본 문서 없음\)/);
  assert.match(gone.prompts[0], /받지 못한 문구 기준: UX 문구 말투/);
  const renamed = await runWith(COPY_ONLY, rules(() => {}, { ...RULES, [UX]: RULES[UX].replace("## 3. 금지어", "## 3. 다른 말") }));
  assert.deepEqual(renamed.run.copy.sections.map(item => item.status), ["PASS", "PASS", "NOT_RUN"]);
  const long = { ...RULES, [UX]: RULES[UX].replace("짧게-1001", "길".repeat(20000)) }, over = await runWith(COPY_ONLY, rules(() => {}, long));
  assert.match(over.run.copy.sections[0].reason, /글자 수 상한/);
  assert.ok(!over.prompts[0].includes("길길길"), "잘라서 넣지 않는다");
  for (const files of [{ [UX]: RULES[UX] }, { ...RULES, [INTRO]: RULES[INTRO].replace(/ {3}\|.*\n/g, "") }]) {
    const signal = await runWith(LANDING, rules(intro, files), { ...good, files: { "plan.json": JSON.stringify({ ...JSON.parse(planOf()), items: [...JSON.parse(planOf()).items, ...["message", "voice", "evidence"].map(id => ({ id, text: "가정", basis: "assumption", quote: "" }))] }) } }, pass);
    assert.deepEqual([signal.run.result, signal.run.copy.sections.at(-1).status], ["DELIVERED", "NOT_RUN"]);
    assert.match(status(signal), /^문구 규칙: 일부만 전달함\(요청 유형: 새 화면·재설계, 요청문에 적힘\)/m);
  }
});

test("말투: 제품 말투 정본이 있으면 전달하고 견주며, 없는 파일을 적었으면 멈춘다", async () => {
  const w = rules((product, config) => { fs.writeFileSync(path.join(config.designSystem.repo, "voice.md"), "x"); product.voice = [{ repo: "design-system", path: "docs/rules/voice-sample.md" }]; }, { ...RULES, "docs/rules/voice-sample.md": `# 말투\n${VOICE}\n` });
  const r = await runWith(COPY_ONLY, w, good, said(answer("voice", "below")), { html: html("<p>고침</p>") }, pass);
  assert.ok(r.prompts.every(prompt => prompt.includes("-3001")) && r.prompts[0].includes("제품 말투·용어"));
  assert.deepEqual([r.run.copy.voice, copyIds(r.run.copy), r.run.result, r.ai.calls.length], ["given", ["fact", "guidance", "clarity", "voice"], "DELIVERED", 4]);
  const gone = await runWith(COPY_ONLY, rules(product => { product.voice = [{ repo: "design-system", path: "docs/none.md" }]; }));
  assert.deepEqual([gone.run.result, gone.ai.calls.length], ["BLOCKED", 0]);
});

test("근거: 말투 자료는 표현의 기준일 뿐 기능·가격·보장의 근거가 아니고, 같은 파일이면 정책으로 등록한 구역만 사실이다", async () => {
  const CLAIMS = ["월 9,900원부터 쓸 수 있어요-6001", "잃어버린 주문은 100% 보상해요-6002", "주문을 자동으로 환불해요-6003"], FACT = "환불은 상담으로만 받는다-6004";
  const guide = "docs/product-guide.md", at = (start, end) => ({ repo: "design-system", path: guide, sections: [{ start, end }] });
  const files = { ...RULES, "docs/voice.md": `# 말투\n${CLAIMS.join("\n")}\n`, [guide]: `정책 시작\n${FACT}\n정책 끝\n중간\n말투 시작\n${CLAIMS.join("\n")}\n말투 끝\n` };
  const apart = product => { intro(product); product.voice = [{ repo: "design-system", path: "docs/voice.md" }]; product.policy = [...product.policy, at("정책 시작", "정책 끝")]; };
  const mixed = product => { intro(product); product.voice = [at("말투 시작", "말투 끝")]; product.policy = [...product.policy, at("정책 시작", "정책 끝")]; };
  const cited = quote => { const base = JSON.parse(planOf()), row = id => ({ id, text: "주장", basis: "source", quote }); return { ...PAGE, files: { "plan.json": JSON.stringify({ ...base, items: [...base.items.map(item => (item.id === "purpose" ? row("purpose") : item)), row("message"), row("voice"), row("evidence")] }) } }; };
  for (const setup of [apart, mixed]) {
    for (const quote of CLAIMS) {
      const r = await runWith(LANDING, rules(setup, files), cited(quote), said(lie({ source: quote })));
      assert.deepEqual(["purpose", "message", "voice", "evidence"].map(id => r.step("produce").plan.items.find(item => item.id === id).basis), ["assumption", "assumption", "source", "assumption"], `${setup.name} ${quote}`);
      assert.deepEqual([keys(r), r.ai.calls.length], [[["copy-unsure|fact|0", "UNKNOWN"]], 2], `${setup.name} ${quote}`);
      assert.ok(r.prompts.every(prompt => prompt.includes(quote) && /말투·용어 자료는 표현의 기준이지 기능·가격·보장·정책의 근거가 아니다/.test(prompt)));
      assert.deepEqual(fakeVerify(r.runDir).reasons, []);
    }
    const real = await runWith(LANDING, rules(setup, files), cited(FACT), said(lie({ source: FACT })), PAGE, said(lie({ source: FACT })));
    assert.deepEqual(["purpose", "message", "voice", "evidence"].map(id => real.step("produce").plan.items.find(item => item.id === id).basis), ["source", "source", "assumption", "source"], setup.name);
    assert.deepEqual(keys(real), [["copy|fact|0", "FAIL"]], setup.name);
  }
  const both = await runWith(LANDING, rules(product => { intro(product); product.policy = [...product.policy, at("말투 시작", "말투 끝")]; product.voice = [at("말투 시작", "말투 끝")]; }, files), cited(CLAIMS[0]), pass);
  assert.deepEqual(both.step("produce").plan.items.slice(6).map(item => item.basis), ["source", "source", "source"], "정책으로도 등록한 구역은 사실이다");
  // 제작 AI가 추가 기능의 근거로 말투 자료를 적어도 제품 자료로 보지 않는다.
  const documents = [{ label: "ds:docs/voice.md", kinds: ["voice"], text: CLAIMS[0] }, { label: "app:policy.md", kinds: ["policy"], text: FACT }];
  const claims = parseClaims(Buffer.from(JSON.stringify({ additions: ["ds:docs/voice.md", "app:policy.md"].map(source => ({ name: "자동 환불", basis: "source", source })), quotes: [] })));
  assert.deepEqual(judgeClaims({ claims, sources: claimSources({ documents, request: "", facts: "" }), screens: [] }).additions.map(item => item.source_given), [false, true]);
  const none = await runWith(COPY_ONLY, rules());
  assert.ok(none.prompts.every(prompt => !prompt.includes("표현의 기준이지")));
});

test("불변식: 문구 규칙을 넣을지와 화면 규칙·구조안을 넣을지는 서로를 바꾸지 않는다", async () => {
  const PATTERNS = { "docs/rules/screen-patterns.md": "# 화면\n## 로그인 {#auth}\n- 로그인 구성-7001\n### 확인할 것\n- 로그인 확인-7002\n## 폼 {#form}\n- 폼 구성-7003\n### 확인할 것\n- 폼 확인-7004\n" };
  const auth = [7001, 7002, 7003, 7004];
  const kept = r => [r.run.screen_pattern, r.run.required_rules, r.run.expert_rules, r.run.expression_rules, r.run.ux_plan];
  // [요청, 유형 없을 때 구조안, 화면 규칙]. 유형을 적으면 "폼을 옮겨 줘"도 폼 규칙을 받는 것은 화면 규칙의 기존 동작이다.
  for (const [request, plan, marks] of [
    ["화면을 다크 모드로 바꿔 줘", true, []], ["폼을 가운데로 옮겨 줘", true, []], ["카드 간격만 좁혀 줘", true, []], ["버튼 색상을 바꿔 줘", true, []], ["색상만 바꿔 줘. 문구는 바꾸지 마", true, []], ["오류 메시지를 더 친절하게", true, []],
    ["로그인 화면을 새로 만들어 줘", true, auth], ["로그인 화면을 재설계해 줘", true, auth], ["로그인 화면을 개선해 줘", true, auth], ["색상만 바꿔 줘", false, []], ["Redesign the login screen", true, auth],
  ]) {
    for (const [type, on] of [[null, false], ["부분 수정", false], ["재설계", true], ["문구 수정", true]]) {
      const asked = type ? typed(type, request) : request, name = `${type}: ${request}`;
      const [plain, full] = [await runWith(asked, rules(() => {}, PATTERNS)), await runWith(asked, rules(() => {}, { ...RULES, ...PATTERNS }))];
      const calls = r => r.ai.calls.map(call => [call.prompt.replace(/(design|product)-\d+/g, "$1-N"), JSON.stringify(call.schema)]);
      assert.deepEqual([full.run.copy.on, full.prompts[0].includes("-1001"), "content" in full.ai.calls[1].schema.properties], [on, on, on], name);
      assert.equal(full.run.ux_plan.required, ["부분 수정", "문구 수정"].includes(type) ? false : plan, name);
      assert.deepEqual([7001, 7002, 7003, 7004].filter(mark => full.prompts[0].includes(`-${mark}`)), type && request.startsWith("폼을") ? [7003, 7004] : marks, name);
      assert.deepEqual(kept(full), kept(plain), name);
      if (!on) assert.deepEqual(calls(full), calls(plain), name);
      assert.equal(/^문구 규칙: 넣지 않음/m.test(status(full)), !on, name);
      assert.deepEqual(fakeVerify(full.runDir).reasons, [], name);
    }
  }
});

test("평가: 화면 글자와 정본 구절이 모두 실제로 있을 때만 사실 오류가 필수 결함이 된다", async () => {
  const r = await runWith(COPY_ONLY, rules(), PAGE, said(lie()), { html: html("<h1>주문을 확인해요</h1>") }, pass);
  assert.match(r.prompts[2], /\[콘텐츠\] 사실과 제품 계약: 화면 "모든 주문을 자동으로 환불해요", 정본 "정책 본문 비공개-5519"/);
  assert.deepEqual([r.ai.calls.length, r.run.result, r.run.final_version], [4, "DELIVERED", 2]);
  for (const over of [{ source: "정본에 없는 구절" }, { source: "" }, { source: "짧게-1001" }, { screen: "화면에 없는 글자" }, { evidence: ["없는그림.png"] }, { evidence: [] }, { verdict: "unknown", source: "" }]) {
    const doubt = await runWith(COPY_ONLY, rules(), PAGE, said(lie(over)));
    assert.deepEqual([doubt.run.result, keys(doubt), doubt.ai.calls.length], ["DELIVERED_WITH_LIMITS", [["copy-unsure|fact|0", "UNKNOWN"]], 2], JSON.stringify(over));
    assert.match(status(doubt), /필수 콘텐츠 결함\([^)]*\): 0건, 확인하지 못함 1건/);
    assert.match(status(doubt), /확인 필요: 콘텐츠 사실과 제품 계약/);
  }
  // 태그 속성·주석에만 있는 글은 화면 글자가 아니다. 보이는 글자를 잰 화면은 잰 글자만 믿는다.
  const at = (page, screens = {}) => shownOn(screens, page)("모든 주문을 환불", ["m375.png"]);
  assert.deepEqual([at("<h1>모든 주문을<br>환불해요</h1>"), at("<!-- 모든 주문을 환불 -->"), at('<b title="모든 주문을 환불">가</b>'), at("<p>모든 주문을 환불</p>", { m375: { text: "다른 글" } })], [true, false, false, false]);
  const wrongWay = await runWith(COPY_ONLY, rules(), PAGE, said(answer("guidance", "below", { screen: "주문하기" })), PAGE, pass);
  assert.equal(wrongWay.run.selection?.inputs.before[0] ?? wrongWay.run.open_defects[0].key, "copy|guidance|0");
  const silent = await runWith(COPY_ONLY, rules(), good, { ...pass, noCopyAnswers: true });
  assert.deepEqual([silent.run.result, keys(silent).map(([, state]) => state)], ["DELIVERED_WITH_LIMITS", ["UNKNOWN", "UNKNOWN", "UNKNOWN"]]);
  const two = judgeCopy([lie(), lie({ screen: "주문하기" }), answer("fact", "meets")], { ids: ["fact"], images: ["m375.png"], readFiles: ["m375.png"], onScreen: () => true, inSource: () => true });
  assert.equal(two.length, 2, "틀린 주장은 하나씩 센다");
});

test("평가: 어색하거나 추상적인 문구는 의견이며, 한 번 고치고 남으면 미해결로 보인다", async () => {
  const dull = said(answer("clarity", "below", { reason: "추상적임-4001" })), r = await runWith(COPY_ONLY, rules(), PAGE, dull, { html: html("<h1>고침</h1>") }, dull);
  assert.deepEqual([r.ai.calls.length, r.run.revisions, r.run.result, keys(r)], [4, 1, "DELIVERED_WITH_LIMITS", [["copy-quality|clarity", "BELOW"]]]);
  assert.match(r.prompts[2], /<개선 목표>[\s\S]*\[문구 의견\] 이해하기 쉬움: 추상적임-4001[\s\S]*<\/개선 목표>/);
  assert.match(status(r), /고칠 결함 0건/);
  assert.match(status(r), /필수 콘텐츠 결함\([^)]*\): 0건, 확인하지 못함 0건/);
  assert.match(status(r), /사람이 볼 미해결 문구 의견: 이해하기 쉬움: 추상적임-4001 \(미해결: 수정 1회 뒤에도 남음\)/);
  assert.equal(status(r).match(/추상적임-4001/g).length, 1, "남은 결함으로 다시 세지 않는다");
  assert.deepEqual(fakeVerify(r.runDir).reasons, []);
});

test("판 고르기: 문구가 나아져도 사실이 틀리게 된 판은 쓰지 않고, 수정이 멈추면 앞선 판을 남긴다", async () => {
  const dull = said(answer("clarity", "below"));
  const worse = await runWith(COPY_ONLY, rules(), good, dull, PAGE, said(lie()));
  assert.deepEqual([worse.run.final_version, worse.run.selection.by, worse.run.selection.use, keys(worse)], [1, "required", "previous", [["copy-quality|clarity", "BELOW"]]]);
  assert.deepEqual(fakeVerify(worse.runDir).reasons, []);
  const stop = { result: { status: "UNKNOWN", reason: "중단", costUsd: null } };
  const stopped = await runWith(COPY_ONLY, rules(), good, dull, stop);
  assert.deepEqual([stopped.run.result, stopped.run.final_version, stopped.run.revision_note], ["DELIVERED_WITH_LIMITS", 1, "revision_incomplete_previous_kept"]);
  const wrong = await runWith(COPY_ONLY, rules(), PAGE, said(lie()), stop);
  assert.deepEqual([wrong.run.result, wrong.run.final_version], ["INCOMPLETE", 1], "필수 콘텐츠 결함이 남으면 완료가 아니다");
  // 확인하지 못하던 주장이 틀린 사실로 확정된 판은 수가 같거나 줄어도 쓰지 않는다.
  const doubt = answer("fact", "unknown", { screen: "주문" }), doubled = await runWith(COPY_ONLY, rules(), PAGE, said(doubt, { ...doubt, screen: "환불" }, answer("clarity", "below")), { html: PAGE.html.replace("주문하기", "주문") }, said(lie()));
  assert.deepEqual([doubled.run.final_version, doubled.run.selection.by], [1, "required"]);
  assert.match(status(doubled), /근거를 확인하지 못한 콘텐츠 2→0건/);
  assert.deepEqual(fakeVerify(doubled.runDir).reasons, []);
  assert.deepEqual(chooseVersion({ before: ["visual|finish"], after: ["copy-unsure|fact|0"] }).use, "previous");
  // 모름의 수는 확정된 디자인 지적보다 앞서지 않는다.
  const must = (...areas) => verdict({ issues: areas.map(area => ({ severity: "must", area, fix: "맞춘다", evidence: ["m375.png"] })) }), unsure = answer("fact", "unknown", { screen: "주문" });
  const fixedMust = await runWith(COPY_ONLY, rules(), PAGE, { output: must("여백") }, { html: html("<p>고침</p>") }, said(unsure));
  assert.deepEqual([fixedMust.run.final_version, fixedMust.run.selection.by], [2, "design"]);
  const newMust = await runWith(COPY_ONLY, rules(), PAGE, said(unsure, answer("clarity", "below")), { html: html("<p>고침</p>") }, { output: must("여백", "정렬") });
  assert.deepEqual([newMust.run.final_version, newMust.run.selection.by], [1, "design"]);
  assert.equal(chooseVersion({ before: ["copy|fact|0"], after: ["copy-quality|clarity", "visual|finish"] }).by, "required");
});

test("기록 확인: 콘텐츠 답·전달 여부·남은 결함을 바꾸면 무효이고, 이 기록이 없던 실행은 그대로다", async () => {
  const run = () => runWith(COPY_ONLY, rules(), PAGE, said(lie({ source: "정본에 없는 구절" })));
  for (const edit of [
    (_, step) => { step("evaluate").copy_answers[0].verdict = "meets"; }, (_, step) => { step("evaluate").copy_answers[0].sourced = true; }, record => { record.copy.on = false; }, record => { delete record.copy; }, record => { record.open_defects = []; },
  ]) {
    const result = forge((await run()).runDir, edit);
    assert.equal(result.status, "INVALIDATED", String(edit));
    assert.ok(result.reasons.includes("copy_v1:judgement_changed"), `${edit} ${result.reasons}`);
  }
  // 적힌 유형, 문구 규칙을 넣었다는 기록, 실제로 넣은 자료가 서로 어긋나면 무효다.
  for (const edit of [
    record => { record.request_type = { value: "partial", source: "request" }; }, record => { record.copy.sections[0].status = "NOT_RUN"; }, record => { record.copy.sections = []; }, record => { record.copy.voice = "given"; }, record => { record.context = record.context.filter(item => item.kind !== "copy-rule"); },
  ]) assert.ok(forge((await run()).runDir, edit).reasons.includes("copy_type_mismatch"), String(edit));
  const old = await runWith("색상만 바꿔 주세요", rules());
  assert.ok(forge((await runWith("색상만 바꿔 주세요", rules())).runDir, record => { record.request_type = { value: "partial", source: "request", copy: true }; }).reasons.includes("copy_type_mismatch"));
  assert.deepEqual(forge(old.runDir, record => { delete record.copy; }).reasons, []);
});
