// 외부 전문 지침 선택·전달 시험. 실제 AI는 부르지 않는다(가짜 AI의 호출 수로 확인).
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { externalBlock, loadExternal, screenSignals, selectExternal } from "./design-agent/external.mjs";
import { fakeAi, go, good, pass, world } from "./fixtures/design-agent/kit.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const CF_FILE = "external-sources/design/impeccable/skill/reference/craft-floor.md";
const withExternal = (extra = {}, screen = {}) => world({
  mutate: config => {
    config.externalGuidance = { enabled: true, ...extra };
    Object.assign(config.products.sample.screens.list, { surface: "task", ...screen });
  },
});

test("선택표: 제작·수정·부분 수정의 필수와 도움 자료가 설계표와 같다", () => {
  const L = loadExternal();
  const make = { step: "produce", requestType: "redesign", surface: "task" };
  assert.deepEqual(selectExternal(L, { ...make, form: true }).required, ["CF", "LY", "WS", "VF", "FR"]);
  const withForm = selectExternal(L, { ...make, form: true });
  assert.deepEqual(withForm.help.slice(0, 2), ["UK", "FB"], "폼이면 FB는 UK 다음");
  assert.ok(!selectExternal(L, make).help.includes("FB"), "폼 신호가 없으면 FB 없음");
  assert.deepEqual(selectExternal(L, { ...make, form: "unknown" }).required, ["CF", "LY", "WS", "VF"], "폼 unknown의 새 화면은 VF만");
  assert.deepEqual(selectExternal(L, { ...make, surface: "intro", form: false, motion: true }).required, ["CF", "LY", "CO", "EM"]);
  assert.deepEqual(selectExternal(L, { step: "revise", requestType: "redesign", goal: true }).required, ["PO", "VF"]);
  assert.deepEqual(selectExternal(L, { step: "revise", requestType: "redesign", goal: false }), { required: [], help: [], irrelevant: [], formUnknown: true, table: null });
});

test("선택표: 부분 수정은 폼·움직임 신호가 없으면 비고, 폼 unknown은 아무것도 넣지 않는다", () => {
  const L = loadExternal();
  assert.deepEqual(selectExternal(L, { step: "produce", requestType: "partial", form: "unknown" }).required, []);
  assert.deepEqual(selectExternal(L, { step: "produce", requestType: "partial", form: true }).required, ["VF", "FR"]);
  assert.deepEqual(selectExternal(L, { step: "produce", requestType: "partial", motion: true }).required, ["EM"]);
});

test("원문 전달: 블록의 원문 줄은 원본 파일의 줄과 바이트가 같다", () => {
  const L = loadExternal();
  const lines = fs.readFileSync(path.join(ROOT, CF_FILE), "utf8").split("\n");
  // 떨어진 줄 범위마다 우리 머리말 "[발췌 L…]"을 붙인다(생략이 본문에 보이도록).
  const expected = [[1, 5], [9, 17], [19, 43], [53, 53]].map(([a, b]) => `[발췌 L${a === b ? a : `${a}-${b}`}]\n${lines.slice(a - 1, b).join("\n")}`).join("\n\n");
  assert.equal(L.units.CF.text, expected);
});

// 원본·목록·선택표·우선 표를 임시 사본에서 바꿔 본다. 실제 저장소는 건드리지 않는다.
function copyRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ext-test-"));
  fs.cpSync(path.join(ROOT, "external-sources"), path.join(root, "external-sources"), { recursive: true });
  fs.mkdirSync(path.join(root, "skills/design/references"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "skills/design/references/external-selection.json"), path.join(root, "skills/design/references/external-selection.json"));
  return root;
}
const edit = (root, rel, fn) => fs.writeFileSync(path.join(root, rel), fn(fs.readFileSync(path.join(root, rel), "utf8")));
const selectionPath = "skills/design/references/external-selection.json";
// 선택표를 고치고 목록의 sha256도 맞춘다. 그래야 해시가 아니라 선택표 내용의 검사를 시험한다.
const editSel = (root, fn) => {
  edit(root, selectionPath, fn);
  const manifest = path.join(root, "external-sources/design/manifest.json"), json = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const bytes = fs.readFileSync(path.join(root, selectionPath));
  json.ours.find(item => item.role === "selection").sha256 = (crypto.createHash("sha256").update(bytes).digest("hex"));
  fs.writeFileSync(manifest, JSON.stringify(json, null, 2));
};
const codeOf = fn => { try { fn(); return null; } catch (error) { return error.code ?? error.message; } };

test("누락·변조·버전 불일치·우선 문단 없음은 각각 이름 있는 오류로 멈춘다", () => {
  let root = copyRoot();
  fs.rmSync(path.join(root, CF_FILE));
  assert.equal(codeOf(() => loadExternal({ root })), "external_source_missing");

  root = copyRoot();
  edit(root, CF_FILE, text => text + "\n변조");
  assert.equal(codeOf(() => loadExternal({ root })), "external_source_hash_mismatch");

  root = copyRoot();
  editSel(root, text => text.replace(/"impeccable": "[0-9a-f]{40}"/, `"impeccable": "${"0".repeat(40)}"`));
  assert.equal(codeOf(() => loadExternal({ root })), "external_selection_invalid", "선택표의 고정 버전이 목록과 다르다");

  root = copyRoot();
  fs.rmSync(path.join(root, selectionPath));
  assert.equal(codeOf(() => loadExternal({ root })), "external_selection_invalid");

  root = copyRoot();
  edit(root, "external-sources/design/external-priority.md", () => "  \n");
  assert.equal(codeOf(() => loadExternal({ root })), "external_priority_missing");
});

test("블록: 안 들어가는 도움 자료만 건너뛰고 다음 것을 본다. 경계 표시는 실행마다 다르다", () => {
  const unit = (id, size) => ({ id, source: "s", commit: "c", license: "l", path: "p", ranges: "1", text: "x".repeat(size), sha256: "0" });
  const loaded = { priority: "P", units: { R: unit("R", 10), A: unit("A", 1200), B: unit("B", 10) } };
  const plan = { required: ["R"], help: ["A", "B"] };
  const out = externalBlock(loaded, plan, { base: 0, contextChars: 100000, targetChars: 800, runId: "RUN1" });
  assert.deepEqual(out.used, ["B"]);
  assert.deepEqual(out.dropped, [{ id: "A", reason: "over_target" }]);
  const tag = text => text.match(/^<전문 지침 id=([0-9a-f]{12})>/)[1];
  assert.notEqual(tag(out.text), tag(externalBlock(loaded, plan, { base: 0, contextChars: 100000, targetChars: 800, runId: "RUN2" }).text));
  assert.equal(codeOf(() => externalBlock(loaded, plan, { base: 0, contextChars: 50, targetChars: 800, runId: "RUN1" })), "external_required_over_limit");
});

test("기본 꺼짐: 설정이 없거나 꺼져 있으면 요청문에 전문 지침이 없고 원문을 읽지 않는다", async () => {
  const none = fakeAi(good, pass), a = await go(none, { w: world() });
  const off = fakeAi(good, pass), b = await go(off, { w: world({ mutate: config => { config.externalGuidance = { enabled: false }; } }) });
  // 임시 제품·설계 저장소 폴더 이름만 실행마다 다르므로 그것만 지우고 나머지 바이트를 비교한다.
  const norm = text => text.replace(/(product|design)-\d+/g, "$1-N");
  assert.equal(a.run.result, b.run.result);
  assert.ok(!none.calls[0].prompt.includes("<전문 지침"));
  assert.equal(norm(none.calls[0].prompt), norm(off.calls[0].prompt), "기본 꺼짐과 명시적 꺼짐의 요청문은 바이트가 같다");
  assert.equal(a.run.external, undefined);
});

test("켜짐: 제작 요청문에 고른 원문이 바이트 그대로 들어가고, 전달·읽음·활용 기록을 구분한다", async () => {
  const ai = fakeAi(good, pass), r = await go(ai, { w: withExternal() });
  const L = loadExternal(), prompt = ai.calls[0].prompt;
  assert.ok(prompt.includes(L.units.CF.text), "CF 원문이 요청문에 있다");
  assert.match(prompt, /<전문 지침 id=[0-9a-f]{12}>/);
  assert.ok(!ai.calls[1].prompt.includes("<전문 지침"), "평가 요청문에는 넘기지 않는다");
  const entry = r.run.external.prompts[0];
  assert.ok(entry.delivered.some(item => item.id === "CF"));
  assert.deepEqual([entry.read, entry.used], ["확인 안 함", "확인 안 함"]);
  assert.equal(r.run.ai_calls.find(call => call.step === "produce-v1").external_sent, "yes");
  assert.equal(r.run.ai_calls.find(call => call.step === "evaluate-v1").external_sent, undefined);
});

test("중단: 새 화면인데 surface가 없으면 AI를 한 번도 부르지 않고 멈춘다", async () => {
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w: world({ mutate: config => { config.externalGuidance = { enabled: true }; } }) });
  assert.equal(ai.calls.length, 0);
  assert.notEqual(r.run.result, "DELIVERED");
  assert.match(JSON.stringify(r.run), /external_surface_missing/);
});

test("중단: 필수 전문 지침이 입력 상한을 넘으면 AI를 부르지 않는다", async () => {
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w: world({ mutate: config => { config.externalGuidance = { enabled: true }; config.limits.contextChars = 2000; Object.assign(config.products.sample.screens.list, { surface: "task" }); } }) });
  assert.equal(ai.calls.length, 0);
  assert.match(JSON.stringify(r.run), /external_required_over_limit/);
});

// 실행 전체 시험: 원문이 어긋나면 AI를 한 번도 부르지 않고 이름 있는 이유로 멈춘다.
const runWith = (root, fn) => {
  const ai = fakeAi(good, pass);
  return go(ai, { w: withExternal(), externalRoot: root }).then(r => ({ ai, r })).finally(() => fn?.());
};
test("실행 전체: 원본 누락·변조·버전 불일치·선택표 깨짐·우선 문단 없음은 AI 호출 0회로 멈춘다", async () => {
  const cases = [
    ["external_source_missing", root => fs.rmSync(path.join(root, CF_FILE))],
    ["external_source_hash_mismatch", root => edit(root, CF_FILE, text => text + "\n변조")],
    ["external_selection_invalid", root => editSel(root, text => text.replace(/"impeccable": "[0-9a-f]{40}"/, `"impeccable": "${"0".repeat(40)}"`))],
    ["external_selection_invalid", root => editSel(root, () => "{ 깨짐")],
    ["external_priority_missing", root => edit(root, "external-sources/design/external-priority.md", () => "")],
  ];
  for (const [code, break_] of cases) {
    const root = copyRoot();
    break_(root);
    const { ai, r } = await runWith(root);
    assert.equal(ai.calls.length, 0, `${code}: AI 호출 0회`);
    assert.equal(r.run.result, "BLOCKED", code);
    assert.match(JSON.stringify(r.run.halt), new RegExp(code), code);
  }
});

test("실행 중 원본이 바뀌어도 시작 때 읽은 내용을 쓴다(다시 읽지 않는다)", async () => {
  const root = copyRoot();
  const original = loadExternal({ root }).units.CF.text;
  const ai = fakeAi(() => { edit(root, CF_FILE, text => text + "\n실행 중 변경"); return good; }, pass);
  const r = await go(ai, { w: withExternal(), externalRoot: root });
  assert.ok(ai.calls[0].prompt.includes(original), "제작 요청문은 시작 때의 원문이다");
  assert.ok(!ai.calls[0].prompt.includes("실행 중 변경"), "바뀐 내용이 섞이지 않는다");
  assert.equal(r.run.result !== "BLOCKED" ? "ran" : "blocked", "ran");
});

test("CLI 요약: 켠 실행은 넣은 지침과 뺀 지침, 폼 판별을 한 줄씩 보여 준다", async () => {
  const { spawnSync } = await import("node:child_process");
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w: withExternal() });
  const out = spawnSync(process.execPath, [path.join(ROOT, "scripts/design-agent/cli.mjs"), "status", r.runDir], { encoding: "utf8" }).stdout;
  assert.match(out, /외부 지침\(produce-v1\): 넣음 CF/);
  assert.match(out, /읽음·활용은 확인하지 않음/);
});

test("예약: 외부 지침 몫이 상한을 차지하면 뒤늦은 움직임 절은 이유와 함께 NOT_RUN이다", async () => {
  const { addLateMotionRules } = await import("./design-agent/context.mjs");
  const MOTION_DOC = "# 움직임\n## 1. 공통\n### 1.1 시간과 이징\n시간 본문-7101\n### 1.2 감소 모드 (`prefers-reduced-motion`)\n감소 본문-7102\n### 1.3 금지\n금지 본문-7103\n";
  const bundle = { add: () => ({ text: MOTION_DOC }), documents: () => [] };
  const context = { bundle, expert: [], expertLate: [], content: { states: [] }, colors: [], product: { modes: [] }, request: "화면", externalChars: 1e6 };
  const config = { designSystem: { repo: "/x/design-system" }, limits: { contextChars: 1e5 } };
  const rows = addLateMotionRules({ config, context, request: "화면", html: "<style>.a{transition: opacity 1s}</style>", version: 1 });
  assert.ok(rows.length > 0 && rows.every(row => row.status === "NOT_RUN" && row.reason === "글자 수 상한을 넘어 넣지 못함"), JSON.stringify(rows));
});

test("꺼짐: 원문 폴더가 없어도 실행이 같고, 원문 위치를 열어 보지 않는다", async () => {
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w: world(), externalRoot: path.join(os.tmpdir(), "no-such-external-root") });
  assert.equal(r.run.result, "DELIVERED");
  assert.equal(r.run.external, undefined);
});

test("폼 판별: 설정이 없으면 이미 싣는 화면 원본에서 폼을 찾는다", async () => {
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w: world({ files: { "screen.tsx": "export default () => <form><input name=\"a\" /></form>;\n" }, mutate: config => { config.externalGuidance = { enabled: true }; config.limits.contextChars = 120000; Object.assign(config.products.sample.screens.list, { surface: "task" }); } }) });
  assert.equal(r.run.external?.prompts[0]?.form, true, JSON.stringify(r.run.external?.prompts[0]?.form));
  assert.ok(r.run.external.prompts[0].required.includes("FR"));
});

// ---- 독립 검수 지적(M1·M2·M3, 작은 지적) 재현 시험 ----
import { ExternalError, formSignal, resolveForm, requiredChars } from "./design-agent/external.mjs";
import { drawn, git, goal, recheckOf, REQUEST, verdict, withRules } from "./fixtures/design-agent/kit.mjs";

const EXPERT_IDS = ["motion-timing", "motion-reduced", "motion-forbidden"];
const MOTION_HTML = "<style>.a{transition:opacity 1s}</style>";
const runCode = (fn) => { try { fn(); return null; } catch (error) { return error instanceof ExternalError ? error.code : error.message; } };

// M1(가): 수정 때 생길 수 있는 가장 큰 필수 목록을 제작 전에 잡아, AI를 한 번도 부르지 않고 멈춘다.
test("M1(가): 상한을 넘을 수 있으면 첫 AI 호출 전에 멈춘다", async () => {
  const ai = fakeAi(good, pass);
  const limited = await go(ai, { w: world({ mutate: c => { c.externalGuidance = { enabled: true }; c.limits.contextChars = 20000; Object.assign(c.products.sample.screens.list, { surface: "task", form: true }); } }) });
  assert.equal(limited.run.result, "BLOCKED");
  assert.equal(ai.calls.length, 0);
  assert.match(limited.run.halt.reason, /external_required_over_limit/);
});

test("M1(가): 첫 시안에서 새로 생긴 폼이 수정 필수를 키워도 제작 전에 예약돼 멈춘다", async () => {
  // 첫 시안이 폼을 만들면 수정 필수에 FR이 붙는다. 그 최대치를 미리 잡아 두므로 제작 호출 전에 상한이 걸린다.
  const L = loadExternal();
  const worst = selectExternal(L, { step: "revise", requestType: "partial", goal: true, form: true, motion: true }).required;
  assert.ok(worst.includes("FR") && worst.includes("EM"), "수정 최대 필수에 폼과 움직임이 있다");
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w: world({ mutate: c => { c.externalGuidance = { enabled: true }; c.limits.contextChars = 12000; Object.assign(c.products.sample.screens.list, { surface: "task", requestType: "partial" }); } }) });
  assert.equal(ai.calls.length, 0, "AI를 부르기 전에 멈춘다");
  assert.equal(r.run.result, "BLOCKED");
});

// M1(나): 도움 자료가 우리 움직임 절을 밀어내지 않는다. 세 절 모두 평가에 들어간다.
test("M1(나): 외부 도움 자료가 커도 우리 움직임 세 절은 모두 평가에 든다", async () => {
  const ai = fakeAi(drawn(1, `<style>.a{transition:opacity 1s}</style>`), { output: verdict({ issues: [goal("여백")] }) }, drawn(2), recheckOf());
  // 움직임 절은 화면 원본에 움직임이 있을 때 적용된다(정본 조건).
  // 요청문에 움직임 말이 있어 정본 조건을 만족시킨다(MOTION_ASK).
  const w = withRules({ "docs/06-qa-checklist.md": "| ID | 구분 | 항목 | 방법 | 기준 |\n|---|---|---|---|---|\n", "docs/rules/motion.md": "# 움직임\n## 1. 공통\n### 1.1 시간과 이징\n시간 본문-7101\n### 1.2 감소 모드 (`prefers-reduced-motion`)\n감소 본문-7102\n### 1.3 금지\n금지 본문-7103\n## 2. 끝\n끝\n", "docs/04-guidelines.md": "# 지침\n## 2. 다음\n다음 본문\n## 3. 끝\n" }, config => { config.externalGuidance = { enabled: true, targetChars: 60000 }; Object.assign(config.products.sample.screens.list, { surface: "task" }); });
  const r = await go(ai, { w, request: `${REQUEST}\n움직임 효과를 넣는다.` });
  const rows = r.run.expert_rules.filter(row => EXPERT_IDS.includes(row.id));
  assert.deepEqual(rows.map(row => [row.id, row.status]).sort(), EXPERT_IDS.map(id => [id, "PASS"]).sort(), JSON.stringify(rows));
});

// M2: 선택표가 깨지면 AI 호출 전에 이름 있는 오류로 멈춘다.
test("M2: 선택표의 표·이름·범위가 깨지면 external_selection_invalid로 멈춘다", () => {
  const cases = [
    ["표 없음", d => { delete d.tables["produce.task"]; }],
    ["필수 빈 목록", d => { d.tables["produce.task"].required = []; }],
    ["재설계 수정 표 필수 빈 목록", d => { d.tables["revise.redesign"].required = []; }],
    ["없는 단위", d => { d.tables["produce.task"].required.push("ZZ"); }],
    ["forms 없음", d => { delete d.forms; }],
    ["motion 없음", d => { delete d.motion; }],
    ["빈 줄 범위", d => { d.units.CF.ranges = []; }],
  ];
  for (const [name, mutate] of cases) {
    const root = copyRoot();
    editSel(root, text => { const d = JSON.parse(text); mutate(d); return JSON.stringify(d); });
    assert.equal(codeOf(() => loadExternal({ root })), "external_selection_invalid", name);
  }
});

test("M2: 선택표를 고쳤는데 목록 sha256을 안 맞추면 해시 불일치로 멈춘다", () => {
  const root = copyRoot();
  edit(root, selectionPath, text => text + " ");
  assert.equal(codeOf(() => loadExternal({ root })), "external_source_hash_mismatch");
});

// M3: 경로는 저장소 안의 일반 파일만. 절대 경로·상위 경로·밖으로 나가는 링크는 거부하고 비밀 글자를 싣지 않는다.
test("M3: 우선 문단이 절대 경로·상위 경로·밖의 링크면 읽지 않고 멈춘다", () => {
  const secret = path.join(os.tmpdir(), `ext-secret-${process.pid}.txt`);
  fs.writeFileSync(secret, "바깥비밀-7731");
  try {
    let root = copyRoot();
    fs.rmSync(path.join(root, "external-sources/design/external-priority.md"));
    fs.symlinkSync(secret, path.join(root, "external-sources/design/external-priority.md"));
    assert.equal(codeOf(() => loadExternal({ root })), "external_priority_missing", "심볼릭 링크로 밖을 가리킴");
    root = copyRoot();
    const manifest = path.join(root, "external-sources/design/manifest.json"), json = JSON.parse(fs.readFileSync(manifest, "utf8"));
    json.ours.find(item => item.role === "priority").path = secret;
    fs.writeFileSync(manifest, JSON.stringify(json));
    assert.equal(codeOf(() => loadExternal({ root })), "external_priority_missing", "절대 경로");
    root = copyRoot();
    const second = path.join(root, "external-sources/design/manifest.json"), json2 = JSON.parse(fs.readFileSync(second, "utf8"));
    json2.ours.find(item => item.role === "priority").path = "../../../../../../../../" + path.relative("/", secret);
    fs.writeFileSync(second, JSON.stringify(json2));
    assert.equal(codeOf(() => loadExternal({ root })), "external_priority_missing", "상위 경로");
  } finally { fs.rmSync(secret, { force: true }); }
});

test("M3: 우선 문단 내용을 바꾸면 sha256 불일치로 멈추고 새 값을 보여 준다", () => {
  const root = copyRoot();
  edit(root, "external-sources/design/external-priority.md", text => text + "\n바뀜");
  const message = (() => { try { loadExternal({ root }); return ""; } catch (error) { return error.message; } })();
  assert.equal(codeOf(() => loadExternal({ root })), "external_source_hash_mismatch");
  assert.match(message, /새 값: [0-9a-f]{64}/);
});

// MINOR 1: 폼 신호. 강함은 폼 태그·대화상자·조작칸 둘 이상, 약함은 조작칸 하나나 폼 이름의 컴포넌트다. 약하면 확인 안 함으로 둔다.
test("MINOR 1: 조작칸 하나와 폼 이름 컴포넌트는 폼으로 보지 않고 확인 안 함으로 둔다", () => {
  assert.equal(formSignal("<input type='search'/>"), "weak");
  assert.equal(resolveForm({ setting: undefined, html: "<input type='search'/>" }).form, "unknown");
  // 마감 2: Form으로 끝나는 부품은 강한 신호라서 폼으로 본다(이전에는 확인 안 함이었다).
  assert.equal(resolveForm({ setting: undefined, html: "<EventForm />" }).form, true);
  assert.equal(resolveForm({ setting: undefined, html: "<form><input/></form>" }).form, true);
  assert.equal(resolveForm({ setting: undefined, html: "<input/><input/>" }).form, true);
  assert.equal(resolveForm({ setting: false, html: "<form/>" }).conflict, true);
  assert.equal(resolveForm({ setting: false, html: "<EventForm />" }).conflict, true);
});

// MINOR 2: 설정 칸이 참·거짓이 아니면 조용히 꺼지지 않고 멈춘다.
test("MINOR 2: externalGuidance.enabled가 참·거짓이 아니면 config_invalid로 멈춘다", async () => {
  for (const value of ["true", 1, null]) {
    const ai = fakeAi(good, pass);
    const r = await go(ai, { w: world({ mutate: c => { c.externalGuidance = { enabled: value }; } }) });
    assert.equal(r.run.result, "BLOCKED", JSON.stringify(value));
    assert.equal(ai.calls.length, 0);
    assert.match(r.run.halt.reason, /config_invalid/);
  }
});

// MINOR 4: 수정 단계에도 같은 발췌가 들어간다. 수정 전달을 끄면 이 시험이 실패해야 한다.
test("MINOR 4: 수정 요청문에 외부 지침 발췌가 들어가고 기록에 남는다", async () => {
  const ai = fakeAi(drawn(1), { output: verdict({ issues: [goal("여백")] }) }, drawn(2), recheckOf());
  const r = await go(ai, { w: withExternal({}, { surface: "task" }) });
  const revise = ai.calls.find(call => call.step.startsWith("revise"));
  assert.ok(revise, "수정 호출이 있다");
  assert.ok(revise.prompt.includes("<전문 지침 id="), "수정 요청문에 발췌가 있다");
  assert.ok(r.run.external.prompts.some(item => item.step === "revise-v2" && item.chars > 0));
});

// 필수 목록 글자 수는 감싼 뒤 기준으로 잰다.
test("필수 글자 수: 같은 목록이면 같은 크기다", () => {
  const L = loadExternal();
  assert.equal(requiredChars(L, ["CF"]), requiredChars(L, ["CF"]));
  assert.ok(requiredChars(L, ["CF", "VF"]) > requiredChars(L, ["CF"]));
});

// 선택표 보정: CL은 18행부터(원문 18행 포함), UK는 3단계 발췌 표시를 머리에 단다.
test("선택표: CL은 18행부터 싣고, UK는 3단계 발췌라고 적는다", () => {
  const L = loadExternal();
  const lines = fs.readFileSync(path.join(ROOT, "external-sources/design/impeccable/skill/reference/clarify.md"), "utf8").split("\n");
  assert.ok(L.units.CL.text.startsWith(`[발췌 L18-29]\n${lines[17]}`), "18행부터 시작");
  assert.ok(L.units.UK.text.startsWith("[3단계 발췌: 원문 과정 전체 중 3단계만 싣는다]"));
});

// Delta 지적 M1(가): 상한을 1,000자씩 훑는다. 결과는 "AI 0회로 멈춤"이거나 "끝까지 진행"뿐이어야 한다.
// 첫 시안에서만 폼과 움직임이 생기는 경우를 부분·재설계 모두 본다. 뒤늦은 움직임 절 몫을 두 번 빼면 여기서 걸린다.
test("M1(가): 상한을 1,000자씩 훑어도 AI를 부른 뒤 멈추는 경우가 없다", async () => {
  const DOC = "# 움직임\n## 1. 공통\n### 1.1 시간과 이징\n" + "시간 본문-7101 ".repeat(200) + "\n### 1.2 감소 모드 (`prefers-reduced-motion`)\n" + "감소 본문-7102 ".repeat(100) + "\n### 1.3 금지\n" + "금지 본문-7103 ".repeat(100) + "\n";
  const draft = "<form></form><style>.a{transition:opacity 1s}</style>";
  const bad = [];
  for (const requestType of ["partial", "redesign"]) {
    for (let limit = 13000; limit <= 42000; limit += 1000) {
      const ai = fakeAi(drawn(1, draft), { output: verdict({ issues: [goal("여백")] }) }, drawn(2, draft), recheckOf());
      const w = world({ mutate: (config, { design }) => {
        config.externalGuidance = { enabled: true };
        config.limits.contextChars = limit;
        Object.assign(config.products.sample.screens.list, requestType === "partial" ? { requestType: "partial" } : { surface: "task" });
        fs.mkdirSync(path.join(design, "docs/rules"), { recursive: true });
        fs.writeFileSync(path.join(design, "docs/rules/motion.md"), DOC);
        git(design, "add", "-A");
        git(design, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "motion");
      } });
      const r = await go(ai, { w });
      const halted = r.run.result === "BLOCKED" && ai.calls.length === 0;
      const finished = r.run.result !== "BLOCKED" && !r.run.halt;
      console.log("##", requestType, limit, ai.calls.length, r.run.result, r.run.halt?.step ?? "", r.run.external?.reserve_chars);
      if (!halted && !finished) bad.push(`${requestType} ${limit}: AI ${ai.calls.length}회, ${r.run.result}, ${r.run.halt?.reason ?? ""}`.slice(0, 200));
    }
  }
  assert.deepEqual(bad, [], "AI 0회로 멈춤 또는 끝까지 진행만 있어야 한다");
});

// Delta 지적 마감 1: 전달 기록에 파일·줄 범위·원문만의 해시를 남기고, 우리 머리말 없이 다시 계산해 맞는지 본다.
test("전달 기록: 파일, 줄 범위, 원문만의 해시가 원본에서 다시 계산한 값과 같다", () => {
  const L = loadExternal();
  const ids = ["CL", "UK"].filter(id => L.units[id]);
  assert.ok(ids.length > 0, "범위를 나눈 단위가 있다");
  for (const id of ids) {
    const unit = L.units[id];
    const lines = fs.readFileSync(path.join(ROOT, unit.path), "utf8").split("\n");
    const original = unit.ranges.map(([a, b]) => lines.slice(a - 1, b).join("\n")).join("\n");
    assert.equal(unit.source_sha256, crypto.createHash("sha256").update(original).digest("hex"), `${id} 원문 해시`);
    assert.ok(unit.path && unit.ranges.length > 0, `${id} 파일과 줄 범위`);
  }
});

// 마감 2: 이름이 Form으로 끝나는 부품은 폼의 강한 신호다. Dialog·Modal은 여전히 약한 신호다.
test("폼 신호: Form으로 끝나는 부품은 강한 신호, Dialog·Modal 부품은 약한 신호", () => {
  assert.equal(formSignal("<EventForm />"), "strong");
  assert.equal(formSignal("<LoginForm></LoginForm>"), "strong");
  assert.equal(formSignal("<ConfirmDialog />"), "weak");
  assert.equal(formSignal("<platform />"), "none");
});

// 마감 3: 부분 수정이 상한 때문에 멈추면 어느 단위(파일 경로 포함)가 필요했는지 메시지에 적힌다.
test("부분 수정 중단 메시지에 필요한 단위 이름과 파일 경로가 있다", () => {
  const L = loadExternal();
  const plan = { required: ["CF"], help: [] };
  const err = (() => { try { externalBlock(L, plan, { base: 1e6, contextChars: 1000, targetChars: 100, runId: "r", reserve: 0, worst: [] }); } catch (error) { return error; } return null; })();
  assert.ok(err instanceof ExternalError, "상한을 넘으면 멈춘다");
  assert.match(err.message, /필수: CF\(external-sources\/design\/impeccable\/skill\/reference\/craft-floor\.md\)/);
});

test("외부 원문: 아이콘이 없는 화면은 아이콘 원문을 고르지 않고 이유를 남기며, 한국어 화면은 조판 원문을 앞에 둔다", () => {
  const loaded = loadExternal({ root: ROOT });
  const base = { step: "produce", requestType: "redesign", surface: "task" };
  const plain = selectExternal(loaded, { ...base, icons: false, korean: false });
  assert.ok(!plain.help.includes("IC"), "아이콘 신호가 없으면 IC를 고르지 않는다");
  assert.deepEqual(plain.irrelevant, [{ id: "IC", reason: "no_icon_signal" }]);
  const icon = selectExternal(loaded, { ...base, icons: true, korean: false });
  assert.ok(icon.help.includes("IC") && icon.irrelevant.length === 0, "아이콘이 있으면 IC를 고른다");
  const ko = selectExternal(loaded, { ...base, icons: false, korean: true });
  assert.equal(ko.help[0], "CJ", "한국어 화면이면 조판 원문을 다른 도움 자료보다 앞에 둔다");
  assert.deepEqual(ko.required, plain.required, "필수 원문은 신호와 무관하게 같다");
  assert.deepEqual(screenSignals('<svg viewBox="0 0 1 1" />'), { icons: true, korean: false });
  assert.deepEqual(screenSignals("const a = 1;"), { icons: false, korean: false });
  assert.equal(screenSignals("가".repeat(200)).korean, true);
  assert.equal(screenSignals("가".repeat(199)).korean, false);
});

test("외부 원문: 화면 원본의 아이콘·한국어 신호가 실제 실행의 제작 선택까지 전달된다", async () => {
  const korean = "export default () => <p>" + "가".repeat(220) + "</p>;\n";
  const cfg = ext => world({ files: { "screen.tsx": ext }, mutate: config => { config.externalGuidance = { enabled: true }; config.limits.contextChars = 200000; Object.assign(config.products.sample.screens.list, { surface: "task" }); } });
  const ko = await go(fakeAi(good, pass), { w: cfg(korean) });
  const first = ko.run.external.prompts[0];
  assert.equal(first.help_used[0], "CJ", "한국어 화면이면 조판 원문이 제작 선택의 첫 자리다");
  assert.ok(first.irrelevant.some(item => item.id === "IC" && item.reason === "no_icon_signal"), "아이콘 없는 화면은 IC를 빼고 이유를 남긴다");
  const icon = await go(fakeAi(good, pass), { w: cfg('import { CalendarCheck } from "lucide-react";\nexport default () => <CalendarCheck />;\n') });
  assert.ok(icon.run.external.prompts[0].help_used.includes("IC"), "lucide 아이콘을 쓰는 화면은 IC를 고른다");
});
