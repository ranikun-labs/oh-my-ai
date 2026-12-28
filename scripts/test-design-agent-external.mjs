// 외부 전문 지침 선택·전달 시험. 실제 AI는 부르지 않는다(가짜 AI의 호출 수로 확인).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { externalBlock, loadExternal, selectExternal } from "./design-agent/external.mjs";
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
  assert.deepEqual(selectExternal(L, { step: "revise", requestType: "redesign", goal: false }), { required: [], help: [], formUnknown: true, table: null });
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
  const expected = [[1, 5], [9, 17], [19, 43], [53, 53]].map(([a, b]) => lines.slice(a - 1, b).join("\n")).join("\n");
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
const codeOf = fn => { try { fn(); return null; } catch (error) { return error.code ?? error.message; } };

test("누락·변조·버전 불일치·우선 문단 없음은 각각 이름 있는 오류로 멈춘다", () => {
  let root = copyRoot();
  fs.rmSync(path.join(root, CF_FILE));
  assert.equal(codeOf(() => loadExternal({ root })), "external_source_missing");

  root = copyRoot();
  edit(root, CF_FILE, text => text + "\n변조");
  assert.equal(codeOf(() => loadExternal({ root })), "external_source_hash_mismatch");

  root = copyRoot();
  edit(root, selectionPath, text => text.replace(/"impeccable": "[0-9a-f]{40}"/, `"impeccable": "${"0".repeat(40)}"`));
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
    ["external_selection_invalid", root => edit(root, selectionPath, text => text.replace(/"impeccable": "[0-9a-f]{40}"/, `"impeccable": "${"0".repeat(40)}"`))],
    ["external_selection_invalid", root => edit(root, selectionPath, () => "{ 깨짐")],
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
