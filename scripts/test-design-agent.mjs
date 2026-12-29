#!/usr/bin/env node
// RPL-632: 디자인 작업 실행기 시험 — 실행, 예산, 전달, 호출기, CLI. 모델·브라우저·네트워크를 쓰지 않는다.
// 파일마다 시간이 고르게 들도록 주제로 나눴다. 준비 코드는 fixtures/design-agent/kit.mjs에 있다.
import { expectedStatus, fakeVerify } from "./fixtures/design-agent/kit.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createClaudeCliAdapter } from "./design-agent/adapters/claude-cli.mjs";
import { callOnce, createBudget } from "./design-agent/ai-step.mjs";
import { extractColors } from "./design-agent/context.mjs";
import { previewContext } from "./design-agent/design-steps.mjs";
import { verifyRun } from "./design-agent/evidence.mjs";
import { buildMeasureConfig, buildViews, runMeasure } from "./design-agent/measure.mjs";
import { askedSchema } from "./design-agent/prompts.mjs";
import { STEPS, decideResult, runWorkflow } from "./design-agent/workflow.mjs";
import {
  here, cli, root, fresh, git, repo, REQUEST, world, html, verdict, saysOutputs, NO_CLAIMS, fakeAi, good, pass, go, say, setKind, SCOPE, shownBy, forge,
  costs, answers, fakeClaude, call, planAnswers, copyAnswers, planOf,
} from "./fixtures/design-agent/kit.mjs";

test("정상 전 경로: 순서대로 실행하고 증거와 함께 완료된다", async () => {
  const ai = fakeAi(good, pass);
  const r = await go(ai);
  assert.equal(r.run.result, "DELIVERED");
  assert.deepEqual(r.run.steps.map(step => step.id), ["context", "knowledge", "produce", "render", "checks", "evaluate", "deliver"]);
  assert.ok(r.run.steps.every(step => step.status === "PASS"));
  assert.deepEqual(verifyRun(r.runDir).reasons, []);
  assert.deepEqual(fakeVerify(r.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED" });
  assert.equal(r.run.product_applied, false);
  assert.deepEqual(ai.calls.map(call => call.allowedTools), [["Read", "Write", "Edit"], ["Read"]]);
  assert.ok(ai.calls.every(call => !call.workDir.startsWith(r.runDir) && !fs.existsSync(call.workDir)), "AI 폴더는 실행 폴더 밖이고 끝나면 지운다");
  assert.deepEqual(r.step("render").views, ["m375", "d1440", "m375-text2", "d1440-text2", "m375-mode-dark", "m375-state-empty", "m375-state-error"]);
  assert.equal(ai.calls[1].seen.length, 7, "평가 폴더에는 이미지 사본만 있다");
  assert.ok(ai.calls[1].seen.every(name => name.endsWith(".png")));
  assert.equal(r.run.not_verifiable.length, 5);
  assert.ok(r.run.not_verifiable.every(item => item.status === "NOT_RUN"));
  assert.equal(r.run.ai_calls[0].requested_model, "m");
  assert.deepEqual(r.run.ai_calls[0].served_models, ["fake-model"]);
  assert.ok(Math.abs(r.run.cost_usd - 0.2) < 1e-9);
});

test("기록에는 요청 원문·정책 본문이 없고 출처·버전·해시가 있다", async () => {
  const r = await go(fakeAi(good, pass));
  const raw = fs.readFileSync(path.join(r.runDir, "run.json"), "utf8");
  assert.ok(!raw.includes("비밀문장-7731") && !raw.includes("비공개-5519") && !raw.includes("비공개-6620"));
  assert.equal(r.run.request.sha256, crypto.createHash("sha256").update(REQUEST).digest("hex"));
  assert.ok(r.run.context.every(item => /^[0-9a-f]{40}$/.test(item.sha) && /^[0-9a-f]{64}$/.test(item.sha256)));
  assert.deepEqual(r.run.experience.selected.map(item => item.file), ["a.md"]);
  assert.match(r.run.experience.selected[0].sha, /^[0-9a-f]{40}$/);
  assert.deepEqual(r.run.experience.rejected.map(item => item.reason), ["other_product", "no_overlap"]);
});

test("제작 입력: 색은 표만, 이름 파일은 제외, 같은 색 파일의 구역 본문과 주의 표시는 포함", async () => {
  const ai = fakeAi(good, pass);
  await go(ai);
  const [produce, evaluate] = ai.calls.map(call => call.prompt);
  assert.ok(produce.includes("--brand=#1155cc") && produce.includes("--bg=#fefefe"), "별칭을 풀고 뒤에 나온 값이 우선한다");
  assert.ok(!produce.includes("MARK-CSS-BODY") && !produce.includes("MARK-NAME-ONLY"));
  assert.ok(produce.includes("@utility title {\n  font: inherit;\n}"));
  assert.ok(produce.includes("주의: 초안 문서") && evaluate.includes("주의: 초안 문서"));
  assert.ok(produce.includes("반응형은 CSS로만") && produce.includes("2초 안에"));
  assert.ok(produce.includes("추천안 1개의 완성 HTML만") && produce.includes("사례 본문 A") && !produce.includes("사례 본문 B"));
  assert.ok(!evaluate.includes("사례 본문 A") && !evaluate.includes("끝난다. 설명은"), "평가에는 제품 계약만 준다");
});

test("구역 자르기: 합집합으로 한 번만 넣고, 전체 항목이 있으면 전체 하나로 합친다", () => {
  const section = (start, end = "end") => ({ start, end });
  const sources = (...list) => world({ mutate: (config, { product }) => { config.products.sample.screens.list.sources = list.map(item => ({ repo: product, path: "screen.tsx", ...item })); } });
  const read = w => previewContext({ configPath: w.configPath, productId: "sample", screenId: "list" });
  const size = info => info.input.files.filter(file => file.label.endsWith(":screen.tsx"));
  const union = read(sources({ sections: [section("start A")] }, { sections: [section("start B"), section("start A")] }));
  assert.equal(size(union).length, 1);
  assert.equal(size(union)[0].chars, "start A\nbody A\nend\n…(생략)…\nstart B\nbody B\nend".length);
  const row = union.sources.find(item => item.sections && item.path === "screen.tsx");
  assert.deepEqual(row.sections[0].lines, [2, 4]);
  assert.equal(row.sections[0].sha256, crypto.createHash("sha256").update("start A\nbody A\nend").digest("hex"));
  assert.notEqual(row.sha256, row.sections[0].sha256);
  const whole = read(sources({ sections: [section("start A")] }, {}));
  assert.equal(size(whole).length, 1);
  assert.equal(size(whole)[0].partial, false);
  assert.equal(whole.sources.filter(item => item.path === "screen.tsx").length, 2, "출처는 용도별로 남는다");
  for (const bad of [section("없는 줄"), section("end", "start B"), section("start B", "없는 끝"), { start: "start A" }]) {
    assert.throws(() => read(sources({ sections: [bad] })), error => error.code === "section_invalid");
  }
});

test("필수 정본이 없으면 AI를 한 번도 부르지 않고 BLOCKED", async () => {
  const cases = {
    config_missing: { configPath: path.join(root, "none.json") },
    product_missing: { productId: "other" }, screen_missing: { screenId: "new-screen" }, model_missing: { model: undefined }, request_missing: { request: " " },
    name_missing: { w: world({ mutate: config => { config.products.sample.nameSource.contains = "샘플 앱 없음"; } }) },
    colors_missing: { w: world({ mutate: config => { config.products.sample.colors[0].dark = [".night"]; } }) },
    policy_missing: { w: world({ mutate: config => { delete config.products.sample.policy; } }) },
    nav_missing: { w: world({ mutate: config => { config.products.sample.nav = []; } }) },
    source_unreadable: { w: world({ mutate: config => { config.products.sample.nav[0].path = "gone.ts"; } }) },
    section_invalid: { w: world({ mutate: config => { config.products.sample.shell[0].sections[0].start = "x"; } }) },
    context_too_large: { w: world({ mutate: config => { config.limits.contextChars = 50; } }) },
    measure_tool_missing: { w: world({ mutate: (config, { product }) => { config.designSystem.repo = product; config.designRefs = []; } }) },
    measure_tool_unusable: { measure: async () => ({ exitCode: 0 }) },
  };
  for (const [code, options] of Object.entries(cases)) {
    const ai = fakeAi();
    const r = await go(ai, options);
    assert.equal(r.run.result, "BLOCKED", code);
    assert.equal(r.run.blocked.code, code);
    assert.equal(ai.calls.length, 0, code);
    assert.equal(verifyRun(r.runDir).status, "BLOCKED", code);
  }
});

test("AI 호출 실패는 성공이 되지 않고, 형식 오류만 새 폴더에서 1회 다시 부른다", async () => {
  const failed = (status, extra = {}) => ({ html: html(), result: { status, reason: "x", ...extra } });
  for (const [answers, result, calls] of [
    [[failed("UNKNOWN", { costUsd: null })], "INCOMPLETE", 1],
    [[failed("DENIED")], "BLOCKED", 1],
    [[failed("OK", { denials: 1 })], "BLOCKED", 1],
    [[failed("BUDGET")], "INCOMPLETE", 1],
    [[failed("FAILED")], "FAILED", 1],
    [[{}, {}], "FAILED", 2],
    [[{ html: "<html>끊긴" }, good, pass], "DELIVERED", 3],
    [[good, { output: {} }, { output: verdict({}) }], "DELIVERED", 3],
    [[good, { output: {} }, { output: {} }], "INCOMPLETE", 3],
    [[good, failed("UNKNOWN", { costUsd: null })], "INCOMPLETE", 2],
  ]) {
    const ai = fakeAi(...answers);
    const r = await go(ai);
    assert.equal(r.run.result, result, JSON.stringify(r.run.halt));
    assert.equal(ai.calls.length, calls);
    assert.equal(new Set(ai.calls.map(call => call.workDir)).size, calls);
    assert.equal(verifyRun(r.runDir).status, expectedStatus(result));
  }
  const unknown = await go(fakeAi(failed("UNKNOWN", { costUsd: null })));
  assert.equal(unknown.run.cost_usd, 1, "비용을 모르면 상한 전액으로 센다");
  assert.equal(unknown.run.cost_has_estimate, true);
});

test("평가 답: 없는 이미지·빠진 항목은 형식 오류다", async () => {
  const ghost = verdict(); ghost.gates[0].evidence = ["ghost.png"];
  const short = verdict(); short.gates.pop();
  const twice = verdict(); twice.gates[1] = twice.gates[0];
  const extra = { ...verdict(), approved: true };
  const word = verdict(); word.gates[0].status = "GOOD";
  for (const output of [ghost, short, twice, extra, word, null]) assert.equal((await go(fakeAi(good, { output }, { output }))).run.result, "INCOMPLETE");
});

test("평가 AI가 이미지를 모두 열지 않으면 완료되지 않는다", async () => {
  const read = readFiles => ({ ...pass, result: { readFiles } });
  const none = fakeAi(good, read([]), read([]));
  const r = await go(none);
  assert.equal(r.run.result, "INCOMPLETE");
  assert.match(r.run.halt.reason, /evaluation_images_not_read:m375\.png/);
  assert.equal(none.calls.length, 3, "한 번만 다시 부른다");
  const some = names => names.filter(name => name !== "m375-state-error.png");
  const seen = ai => ai.calls[1].seen;
  const partial = fakeAi(good, () => read(some(seen(partial))), pass);
  const recovered = await go(partial);
  assert.equal(recovered.run.result, "DELIVERED");
  assert.deepEqual(recovered.run.ai_calls.at(-1).read_files, seen(partial), "읽은 목록은 상대 이름으로 남는다");
  assert.equal((await go(fakeAi(good, () => read(["m375.png"]), () => read(["m375.png"])))).run.result, "INCOMPLETE");
  const unknown = fakeAi(good, read(null));
  const lost = await go(unknown);
  assert.equal(lost.run.result, "INCOMPLETE");
  assert.equal(lost.run.ai_calls[1].status, "UNKNOWN");
  assert.equal(unknown.calls.length, 2, "기록을 못 읽은 것은 다시 부르지 않는다");
});

test("평가가 문제라고 한 알림은 남은 결함으로 전달된다", async () => {
  const notices = [{ check: "contrast", view: "m375", verdict: "issue", reason: "흐린 글자" }, { check: "align-axis", view: "m375", verdict: "ok", reason: "의도" }];
  const ai = fakeAi(good, { output: verdict({ notices }) });
  const r = await go(ai);
  assert.equal(r.run.result, "DELIVERED_WITH_LIMITS");
  assert.equal(ai.calls.length, 2, "알림만으로 수정을 시작하지 않는다");
  assert.deepEqual(r.run.open_defects.map(defect => [defect.id, defect.area, defect.reason]), [["notice", "contrast m375", "흐린 글자"]]);
  assert.deepEqual(r.step("evaluate").notice_issues, [notices[0]]);
  assert.match(spawnSync(process.execPath, [cli, "status", r.runDir], { encoding: "utf8" }).stdout, /남은 결함: 알림 문제 contrast m375 흐린 글자/);
  // 알림이 늘었다는 이유로 기계 결함을 고친 판을 버리지 않는다.
  const fixed = await go(fakeAi({ html: html("<!--fake-over=1-->") }, pass, good, { output: verdict({ notices: [notices[0], { ...notices[0], view: "d1440" }] }) }));
  assert.equal(fixed.run.final_version, 2);
});

test("기록 위치가 design-system 저장소 안이면 거절한다", async () => {
  const w = world(), ai = fakeAi();
  const stateRoot = path.join(w.design, "state");
  await assert.rejects(go(ai, { w, stateRoot }), error => error.code === "state_path_unsafe");
  assert.equal(ai.calls.length, 0);
  assert.equal(fs.existsSync(stateRoot), false);
});

test("측정 시간도 남은 전체 시간을 넘지 않는다", async () => {
  const w = world({ mutate: config => { Object.assign(config.limits, { totalTimeoutSec: 20, measureTimeoutSec: 300 }); } }), given = [];
  const measure = options => { given.push(options.timeoutMs); return runMeasure(options); };
  assert.equal((await go(fakeAi(good, pass), { w, measure })).run.result, "DELIVERED");
  assert.ok(given.length === 2 && given.every(ms => ms > 0 && ms <= 20000) && given[1] < given[0], String(given));
});

test("예산: 네 호출이 모두 상한을 조금 넘어도 끝까지 가고 총 상한을 넘지 않는다", async () => {
  const limits = { totalUsd: 3, produceUsd: 0.98, evaluateUsd: 0.58, reviseUsd: 0.78 }, over = 0.455 / 0.45;
  for (const rate of [1, over]) {
    const r = await costs(limits, ...[0.98, 0.58, 0.78, 0.58].map(cap => cap * rate));
    assert.deepEqual([r.run.result, r.calls.length, r.run.revisions], ["DELIVERED", 4, 1]);
    assert.deepEqual(r.calls.map(call => call.maxUsd), [0.98, 0.58, 0.78, 0.58]);
    assert.ok(r.run.cost_usd < 3, String(r.run.cost_usd));
  }
});

test("예산: 크게 넘친 호출이 있으면 다음 호출 전에 멈추고, 평가하지 못한 판은 미검수다", async () => {
  const limits = { totalUsd: 3, produceUsd: 0.98, evaluateUsd: 0.58, reviseUsd: 0.78 };
  const early = await costs(limits, 1.1, 0.58);
  assert.deepEqual([early.run.result, early.calls.length, early.run.revision_note, early.run.revisions], ["DELIVERED_WITH_LIMITS", 2, "revision_budget_short", 0], "평가를 마친 판은 남은 결함과 함께 전달한다");
  assert.deepEqual(fakeVerify(early.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED_WITH_LIMITS" });
  const late = await costs(limits, 0.98, 0.58, 0.95);
  assert.deepEqual([late.run.result, late.calls.length, late.run.ai_calls.at(-1).reason], ["INCOMPLETE", 3, "budget_insufficient"]);
  const first = await costs(limits, 2.5);
  assert.deepEqual([first.run.result, first.calls.length], ["INCOMPLETE", 1]);
  for (const r of [early, late, first]) assert.ok(r.run.cost_usd < 3);
  for (const status of ["BUDGET", "FORMAT_ERROR"]) {
    const answer = { result: { status, reason: "x", costUsd: 0.455 } }, stopped = await go(fakeAi(good, answer, answer));
    assert.deepEqual([stopped.run.result, verifyRun(stopped.runDir).status], ["INCOMPLETE", "INCOMPLETE"], "읽을 수 있는 평가가 없으면 미검수다");
  }
});

test("예산: 총액에서 평가 몫을 뺄 수 없으면 제작 전에 멈추고, 제작 재시도는 평가 몫을 쓰지 못한다", async () => {
  const short = await costs({ totalUsd: 1.4, produceUsd: 1, evaluateUsd: 0.5 });
  assert.deepEqual([short.run.result, short.run.blocked.code, short.calls.length], ["BLOCKED", "budget_without_evaluation", 0]);
  const ai = fakeAi({ html: "<html>끊긴", result: { costUsd: 1 } }), retry = await go(ai, { w: world({ mutate: config => { config.limits.totalUsd = 2.2; } }) });
  assert.deepEqual([retry.run.result, ai.calls.length, retry.run.ai_calls.at(-1).reason], ["INCOMPLETE", 1, "budget_reserved_for_next_step"]);
});

test("예산: 수정 상한을 제작 상한과 따로 정할 수 있고, 적지 않으면 제작 상한을 넘지 않는다", async () => {
  const limits = { totalUsd: 2, produceUsd: 1, evaluateUsd: 0.45 };
  const same = await costs(limits, 0.75, 0.325);
  assert.deepEqual([same.run.limits.reviseUsd, same.run.revision_note], [1, "revision_budget_short"]);
  const own = await costs({ ...limits, reviseUsd: 0.45 }, 0.75, 0.325, 0.4, 0.3);
  assert.deepEqual([own.run.result, own.calls.map(call => call.maxUsd)], ["DELIVERED", [1, 0.45, 0.45, 0.45]]);
  assert.equal((await costs({ totalUsd: 4, produceUsd: 0.6 }, 0.1, 0.1, 0.1, 0.1)).run.limits.reviseUsd, 0.6);
  // 기본값으로 네 호출을 모두 상한까지 써도 총액 안에 든다.
  const usual = await go(fakeAi({ html: html("<!--fake-over=1-->"), result: { costUsd: 1.5 } }, { ...pass, result: { costUsd: 0.7 } }, { ...good, result: { costUsd: 1 } }, { ...pass, result: { costUsd: 0.7 } }), { w: world({ mutate: config => { config.limits = { contextChars: 20000 }; } }) });
  assert.deepEqual([usual.run.result, usual.run.revisions, usual.run.cost_usd <= usual.run.limits.totalUsd], ["DELIVERED", 1, true]);
});

test("남은 예산이 단계 상한보다 적으면 부르지 않고 INCOMPLETE", async () => {
  const ai = fakeAi({ ...good, result: { costUsd: 1.2 } });
  const r = await go(ai, { w: world({ mutate: config => { config.limits.totalUsd = 1.6; } }) });
  assert.equal(r.run.result, "INCOMPLETE");
  assert.equal(ai.calls.length, 1);
  assert.equal(r.run.ai_calls[1].reason, "budget_insufficient");
  assert.ok(Math.abs(r.run.ai_calls[0].overrun_usd - 0.2) < 1e-9, "상한을 넘겨 쓴 금액을 남긴다");
  const budget = createBudget({ totalUsd: 5, totalMs: 0 });
  assert.equal((await callOnce({ adapter: fakeAi(), budget, request: { step: "s", maxUsd: 1 } })).reason, "time_exhausted");
});

test("측정 도구가 정상 종료해도 증거가 맞지 않으면 NOT_RUN → INCOMPLETE", async () => {
  const edit = change => async options => {
    const done = await runMeasure(options);
    if (options.configPath.endsWith("probe.config.json")) return done;
    const file = path.join(options.outDir, "result.json");
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    const out = change(result, options, done);
    if (out !== false) fs.writeFileSync(file, JSON.stringify(result));
    return done;
  };
  for (const change of [
    (_, { outDir }) => { fs.rmSync(path.join(outDir, "result.json")); return false; },
    result => { result.views.pop(); }, result => { delete result.blockedRequests; }, result => { result.inputSha256 = "0".repeat(64); }, result => { result.toolSha256 = "0".repeat(64); },
    result => { result.configSha256 = "x"; }, result => { result.views[0].measured.elements = 0; }, result => { result.views[0].width = 1; },
    (_, { outDir }) => { fs.appendFileSync(path.join(outDir, "m375.png"), "x"); },
    result => { result.views[0].checks.shift(); }, result => { result.views[0].checks[1].status = "SKIPPED"; },
    (_, __, done) => { done.exitCode = 2; }, (_, __, done) => { done.timedOut = true; },
    result => { Object.assign(result.views[0].checks[0], { status: "FAIL", findings: [{ selector: "a" }] }); },
  ]) {
    const ai = fakeAi(good);
    const r = await go(ai, { measure: edit(change) });
    assert.equal(r.run.result, "INCOMPLETE", String(change));
    assert.equal(ai.calls.length, 1, "증거가 없으면 평가에 돈을 쓰지 않는다");
    assert.ok(r.run.steps.some(step => ["render", "checks"].includes(step.id) && step.status === "NOT_RUN"));
  }
});

test("상태 속성만 바꾸고 화면이 같으면 불합격(states-identical)", async () => {
  const same = { html: html("<!--fake-same=1-->") };
  const r = await go(fakeAi(same, pass, { html: html("<!--fake-same=1--><p>수정</p>") }, pass));
  assert.equal(r.run.result, "DELIVERED_WITH_LIMITS");
  assert.deepEqual(r.run.open_defects.map(defect => [defect.check, defect.view]), [["states-identical", "m375-state-empty"], ["states-identical", "m375-state-error"]]);
});

test("막힌 외부 요청이 있으면 불합격(external-request)이고, 고치면 완료된다", async () => {
  const outside = html("<!--fake-ext=1-->");
  const left = await go(fakeAi({ html: outside }, pass, { html: `${outside} ` }, pass));
  assert.equal(left.run.result, "DELIVERED_WITH_LIMITS");
  assert.equal(left.run.open_defects[0].check, "external-request");
  assert.equal((await go(fakeAi({ html: outside }, pass, good, pass))).run.result, "DELIVERED");
});

test("제작 AI가 만든 기록·승인 파일은 쓰이지 않는다", async () => {
  const forged = { "run.json": '{"result":"DELIVERED"}', "approval.json": '{"approved":true}', "result.json": "{}", "evaluation.json": JSON.stringify(verdict()) };
  const r = await go(fakeAi({ html: html("<!--fake-over=1-->"), files: forged }, pass, { html: html("<!--fake-over=1-->a"), files: forged }, pass));
  assert.equal(r.run.result, "DELIVERED_WITH_LIMITS");
  assert.ok(!r.run.files.some(file => /approval|evaluation\.json$/.test(file.path)));
  assert.equal(r.run.open_defects[0].check, "page-overflow");
});

test("심볼릭 링크·하드링크·큰 파일은 거절하고 다시 부르지 않는다", async () => {
  const secret = path.join(root, "secret.html");
  fs.writeFileSync(secret, html("비밀"));
  for (const make of [
    dir => fs.symlinkSync(secret, path.join(dir, "index.html")),
    dir => fs.linkSync(secret, path.join(dir, "index.html")),
    dir => fs.writeFileSync(path.join(dir, "index.html"), Buffer.alloc(3 * 1024 * 1024 + 1, 32)),
    dir => { fs.writeFileSync(path.join(dir, "index.html"), html()); fs.symlinkSync(secret, path.join(dir, "exceptions.json")); },
  ]) {
    const ai = fakeAi(request => { make(request.workDir); });
    const r = await go(ai);
    assert.equal(r.run.result, "FAILED");
    assert.equal(ai.calls.length, 1);
    assert.ok(!r.run.files.some(file => file.path.startsWith("versions/")));
  }
});

test("예외는 잘림에만, 평가가 채택했을 때만 적용한다", async () => {
  const clip = { check: "text-clipped", view: "m375", selector: "#clip0", reason: "장식 글자" };
  const make = (marks, proposals) => ({ html: html(marks), files: { "exceptions.json": JSON.stringify(proposals) } });
  const adopt = value => ({ output: verdict({ exceptions: [{ id: "E1", adopt: value, reason: "확인" }] }) });
  const one = "<!--fake-clip=1-->";
  const adopted = await go(fakeAi(make(one, [clip]), adopt(true)));
  assert.equal(adopted.run.result, "DELIVERED");
  assert.equal(adopted.step("checks").reason, "exceptions_adopted_by_evaluator");
  assert.deepEqual(fakeVerify(adopted.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED" });
  // 제안에 adopted를 적어도, 평가가 거절하거나 말하지 않으면 결함으로 남는다.
  for (const answer of [adopt(false), pass]) {
    const r = await go(fakeAi(make(one, [{ ...clip, adopted: true, adopt: true }]), answer, make(`${one}2`, [clip]), answer));
    assert.equal(r.run.result, "DELIVERED_WITH_LIMITS");
  }
  for (const [marks, proposal] of [["<!--fake-over=1-->", { ...clip, check: "page-overflow", selector: "#over0" }], [one, { ...clip, view: "d1440" }], [one, { ...clip, selector: "#x" }], [one, { ...clip, reason: "" }]]) {
    const r = await go(fakeAi(make(marks, [proposal]), adopt(true), make(`${marks}2`, [proposal]), adopt(true)));
    assert.equal(r.run.result, "DELIVERED_WITH_LIMITS");
    assert.equal(r.step("checks", 1).exceptions_ignored.length, 1);
  }
});

test("수정은 최대 1회이고, 나빠지면 이전 판을 유지한다", async () => {
  const bad = count => ({ html: html(`<!--fake-over=${count}-->`) });
  const fixed = await go(fakeAi(bad(1), pass, good, pass));
  assert.equal(fixed.run.result, "DELIVERED");
  assert.equal(fixed.run.final_version, 2);
  const same = fakeAi(bad(2), pass, bad(1), pass);
  const remaining = await go(same);
  assert.equal(remaining.run.result, "DELIVERED_WITH_LIMITS");
  assert.equal(same.calls.length, 4);
  assert.ok(same.calls[2].seen.includes("index.html") && same.calls[2].seen.includes("m375.png"));
  const worse = await go(fakeAi(bad(1), pass, bad(3), pass));
  assert.equal(worse.run.final_version, 1);
  assert.equal(worse.run.revision_note, "revision_worse_previous_kept");
  assert.equal(worse.run.open_defects.length, 1);
  assert.deepEqual(fakeVerify(worse.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED_WITH_LIMITS" });
  const unchanged = await go(fakeAi(bad(1), pass, bad(1)));
  assert.equal(unchanged.run.revision_note, "revision_unchanged");
  const broken = await go(fakeAi(bad(1), pass, { result: { status: "UNKNOWN", costUsd: null } }));
  assert.equal(broken.run.result, "INCOMPLETE");
});

test("연 파일 기록: 제작·평가·수정·재평가 모두에 남고, 알 수 없음은 결과를 바꾸지 않는다", async () => {
  const row = (name, ok = true) => ({ tool: "Read", path: name, ok }), opened = filesOpened => ({ result: { filesOpened } });
  const lists = [[row("index.html")], [row("m375.png")], [row("작업 폴더 밖", false)], undefined];
  const r = await go(fakeAi({ html: html("<!--fake-over=1-->"), ...opened(lists[0]) }, { ...pass, ...opened(lists[1]) }, { ...good, ...opened(lists[2]) }, pass));
  assert.deepEqual(r.run.ai_calls.map(item => [item.step, item.files_opened]), [["produce-v1", lists[0]], ["evaluate-v1", lists[1]], ["revise-v2", lists[2]], ["evaluate-v2", null]]);
  assert.deepEqual([r.run.result, r.run.steps.map(step => step.id).slice(2).join(), verifyRun(r.runDir).reasons], ["DELIVERED", "produce,render,checks,evaluate,revise,render,checks,evaluate,deliver", []]);
  const { stdout } = shownBy("status", r.runDir);
  for (const line of [/produce-v1 .*연 파일 1곳\(실패 0건\)/, /revise-v2 .*연 파일 0곳\(실패 1건\)/, /evaluate-v2 .*연 파일 알 수 없음/]) assert.match(stdout, line);
  for (const bad of [[row("/etc/x")], [row("../x")], [{ path: "a" }], "없음"]) assert.equal((await go(fakeAi({ ...good, ...opened(bad) }, pass))).run.ai_calls[0].files_opened, null, "어댑터가 밖의 경로를 보내도 기록하지 않는다");
});

test("요약: 규칙 준수, 디자인 품질, 제품 자료를 따로 말하고 권고 0건이나 미검수를 품질 통과로 쓰지 않는다", async () => {
  const lines = (runDir, command) => shownBy(command, runDir).stdout.split("\n").slice(1, 4);
  const shown = async (replies, options) => { const r = await go(fakeAi(...replies), options), out = lines(r.runDir, "status"); assert.deepEqual(lines(r.runDir, "verify"), out); assert.doesNotMatch(out.join(), /품질 통과|점수/); return { r, out }; };
  const clean = await shown([good, pass]);
  assert.match(clean.out[0], /^규칙 준수: 필수 항목 6개 중 통과 6개, 불합격 0개\(평가 AI 판단\), 화면 7개 자동 측정\. 고칠 결함 0건$/);
  assert.match(clean.out[1], /^디자인 품질: 합격 여부는 판정하지 않음\. AI 권고 0건\(권고가 없어도/);
  assert.match(clean.out[2], /^제품 자료: 빠진 자료 없음/);
  const should = { severity: "should", area: "여백과 리듬", fix: "간격을 맞춘다", evidence: ["m375.png"] };
  const mixed = await shown([good, { output: { ...verdict({ G4: "UNKNOWN", issues: [should, { ...should, fix: "다른 곳" }] }), context: [say("strategy", "affected", SCOPE)] } }], { w: setKind("strategy", []) });
  assert.match(mixed.out[0], /6개 중 통과 5개, 불합격 0개.*고칠 결함 0건, 확인하지 못한 항목 1건$/);
  assert.match(mixed.out[1], /AI 권고 2건\(AI가 적은 관점·위치: 여백과 리듬\)$/);
  assert.match(mixed.out[2], /^제품 자료: 빠진 자료 1개\. .*설정에 없음 \(이번 요청에 필요한 자료임\(정하지 못한 판단이 있음\): [^\n]+\)$/);
  const wide = html("<!--fake-over=1-->"), left = await shown([{ html: wide }, { output: verdict({ outputs: [] }) }, { html: `${wide} ` }, { output: verdict({ outputs: [] }) }]);
  assert.match(left.out[0], /고칠 결함 1건, 확인하지 못한 항목 1건$/);
  assert.match((await shown([good, saysOutputs("separate")], { request: "모바일 앱 아이콘을 만들어 주세요" })).out[0], /고칠 결함 0건, 사람이 정할 것 \d건$/);
  const none = await shown([good, { result: { status: "UNKNOWN" } }]);
  assert.equal(none.r.run.result, "INCOMPLETE");
  assert.match(none.out[0], /^규칙 준수: 평가하지 못함/);
  assert.match(none.out[1], /^디자인 품질: 합격 여부는 판정하지 않음\. 평가하지 못함$/);
  // 무효인 기록의 숫자는 옮기지 않는다.
  forge(clean.r.runDir, run => { run.open_defects = [{ id: "G1" }]; });
  for (const line of lines(clean.r.runDir, "status")) assert.match(line, /기록이 무효임/);
});

test("평가의 FAIL·must는 수정으로 이어지고 UNKNOWN은 완료를 막는다", async () => {
  const must = { output: verdict({ issues: [{ severity: "must", area: "제목", fix: "키운다", evidence: ["m375.png"] }] }) };
  const should = { output: verdict({ issues: [{ severity: "should", area: "여백", fix: "줄인다", evidence: [] }] }) };
  assert.equal((await go(fakeAi(good, should))).run.result, "DELIVERED");
  assert.equal((await go(fakeAi(good, must, { html: html("2") }, pass))).run.result, "DELIVERED");
  assert.equal((await go(fakeAi(good, { output: verdict({ G3: "FAIL" }) }, { html: html("2") }, { output: verdict({ G3: "FAIL" }) }))).run.result, "DELIVERED_WITH_LIMITS");
  const unknown = fakeAi(good, { output: verdict({ G1: "UNKNOWN" }) });
  assert.equal((await go(unknown)).run.result, "DELIVERED_WITH_LIMITS");
  assert.equal(unknown.calls.length, 2, "고칠 수 없는 UNKNOWN으로 수정하지 않는다");
});

test("끝난 뒤 파일이나 기록이 바뀌면 INVALIDATED", async () => {
  const change = (file, edit) => dir => { const target = path.join(dir, file); fs.writeFileSync(target, edit(fs.readFileSync(target))); };
  const json = edit => bytes => { const value = JSON.parse(bytes); edit(value); return JSON.stringify(value); };
  for (const tamper of [
    change("versions/v1/index.html", bytes => `${bytes} `), change("render/v1/m375.png", bytes => Buffer.concat([bytes, Buffer.from("x")])),
    change("render/v1/result.json", json(value => { value.summary.fail = 9; })), change("evaluation/v1.json", bytes => `${bytes} `),
    change("run.json", json(run => { run.result = "DELIVERED_WITH_LIMITS"; })), change("run.json", json(run => { run.product_applied = true; })),
    dir => fs.rmSync(path.join(dir, "render/v1/m375.png")), dir => fs.writeFileSync(path.join(dir, "approval.json"), "{}"),
    dir => fs.rmSync(path.join(dir, "..", "..", "seals", `${path.basename(dir)}.json`)), dir => fs.writeFileSync(path.join(dir, "run.json"), "{"),
  ]) {
    const { runDir } = await go(fakeAi(good, pass));
    tamper(runDir);
    assert.equal(verifyRun(runDir).status, "INVALIDATED", String(tamper));
    assert.equal(spawnSync(process.execPath, [cli, "verify", runDir]).status, 1);
  }
});

test("검사 뒤 전달 전에 시안이 바뀌면 전달하지 않는다", async () => {
  const stateRoot = fresh("state");
  const find = dir => fs.readdirSync(dir, { recursive: true }).map(name => path.join(dir, name)).find(name => name.endsWith("versions/v1/index.html"));
  const r = await go(fakeAi(good, () => { fs.appendFileSync(find(stateRoot), "x"); return pass; }), { stateRoot });
  assert.equal(r.run.result, "FAILED");
  assert.match(r.run.halt.reason, /^evidence_changed/);
});

test("실행 중 제품 저장소가 바뀌면 FAILED", async () => {
  const w = world();
  const r = await go(fakeAi(() => { fs.writeFileSync(path.join(w.product, "new.txt"), "x"); return good; }, pass), { w });
  assert.equal(r.run.result, "FAILED");
  assert.match(r.run.halt.reason, /^product_repo_changed/);
  const clean = await go(fakeAi(good, pass));
  assert.equal(git(clean.w.product, "status", "--porcelain"), "");
  assert.ok(clean.run.product_repos.every(item => item.unchanged));
});

test("workflow: 단계가 빠지거나 건너뛰면 완료가 될 수 없고, 특정 실행 환경에 묶이지 않는다", async () => {
  const ids = ["context", "knowledge", "produce", "render", "checks", "evaluate", "deliver"];
  const ops = (over = {}) => ({ ...Object.fromEntries(ids.map(id => [id, () => ({ status: "PASS" })])), guard: () => ({ ok: true }), ...over });
  assert.equal((await runWorkflow({ ops: ops() })).result, "DELIVERED");
  for (const id of ids) {
    for (const bad of [undefined, () => ({ status: "SKIPPED", reason: "x" }), () => ({ status: "NOT_RUN" }), () => ({}), () => undefined, () => { throw new Error("x"); }]) {
      const state = await runWorkflow({ ops: ops({ [id]: bad }) });
      assert.ok(["INCOMPLETE", "FAILED"].includes(state.result), `${id}`);
      assert.equal(state.steps.at(-1).id, id, "뒤 단계로 넘어가지 않는다");
    }
    const steps = ids.filter(other => other !== id).map(other => ({ id: other, version: 1, status: "PASS" }));
    assert.equal(decideResult({ steps, finalVersion: 1, openDefects: [], halt: null }), "INCOMPLETE");
  }
  assert.equal((await runWorkflow({ ops: ops({ guard: undefined }) })).result, "FAILED");
  assert.equal(STEPS.length, 8);
  for (const file of ["workflow.mjs", "ai-step.mjs", "design-steps.mjs", "prompts.mjs", "measure.mjs", "evidence.mjs", "context.mjs"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(here, "design-agent", file), "utf8"), /claude|anthropic|--max-budget|codex/i, file);
  }
  assert.deepEqual([...fs.readFileSync(path.join(here, "design-agent/workflow.mjs"), "utf8").matchAll(/^import /gm)], []);
});

test("색 추출: 조건 블록·순환 별칭·알파·채널 값", () => {
  const colors = extractColors([{ light: [":root"], dark: [".dark"], text: ":root{--a:rgb(1 2 3 / 50%);--b:var(--c);--c:var(--b);--d:10 20% 30%;--e:var(--x, #abc);--size:4px}@media (prefers-color-scheme: dark){:root{--a:#000}}@layer base{.dark{--a:#222}}" }]);
  assert.deepEqual(colors.light, { "--a": "rgb(1 2 3 / 50%)", "--e": "#abc" });
  assert.equal(colors.dark["--a"], "#222");
  assert.deepEqual(colors.alpha, { light: ["--a"], dark: [] });
  assert.deepEqual(colors.unresolved.filter(item => item.mode === "light").map(item => [item.name, item.reason]), [["--b", "alias_unresolved"], ["--c", "alias_unresolved"], ["--d", "channel_values_only"]]);
});

test("Claude 어댑터: 인자·표준입력·출력 상한·작업 폴더", async () => {
  const { adapter } = fakeClaude('reply({structured_output:{argv:process.argv.slice(2),input,cwd:process.cwd(),cap:process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS}})');
  const request = call({ schema: { type: "object" } });
  const result = await adapter.run(request);
  assert.equal(result.status, "OK");
  assert.deepEqual(result.output.argv, ["-p", "--model", "m1", "--effort", "low", "--setting-sources", "", "--strict-mcp-config", "--restricted", "--permission-mode", "acceptEdits",
    "--no-session-persistence", "--max-budget-usd", "0.5", "--output-format", "stream-json", "--verbose", "--json-schema", '{"type":"object"}', "--tools", "Read"]);
  assert.equal(result.output.input, request.prompt);
  assert.equal(result.output.cwd, request.workDir);
  assert.equal(result.output.cap, "123");
  assert.deepEqual([result.requestedModel, result.servedModels, result.costUsd], ["m1", ["served"], 0.2]);
});

test("Claude 어댑터: 실패 응답을 성공으로 바꾸지 않는다", async () => {
  for (const [body, status] of [
    ['reply({subtype:"error_max_budget_usd",is_error:true});process.exitCode=1', "BUDGET"], ['reply({permission_denials:[{}]})', "DENIED"], ['reply({is_error:true,api_error_status:429})', "DENIED"],
    ['reply({is_error:true})', "FAILED"], ["reply({});process.exitCode=1", "FAILED"], ['process.stdout.write("x")', "UNKNOWN"], ["", "UNKNOWN"], ['reply({stop_reason:"max_tokens"})', "FORMAT_ERROR"],
  ]) assert.equal((await fakeClaude(body).adapter.run(call())).status, status, body);
  assert.equal((await fakeClaude("reply({})").adapter.run(call({ schema: {} }))).status, "FORMAT_ERROR");
  assert.equal((await createClaudeCliAdapter({ executable: path.join(root, "nope") }).run(call())).status, "FAILED");
});

test("Claude 어댑터: 성공한 이미지 읽기만 readFiles로 돌려준다", async () => {
  const read = async body => (await fakeClaude(body).adapter.run(call())).readFiles;
  assert.deepEqual(await read(`emit({type:"system",subtype:"init"});use("1",{file_path:"b.png"});got("1");use("2",{file_path:process.cwd()+"/a.png"});got("2");
    use("3",{file_path:"missing.png"});got("3","File does not exist",{is_error:true});use("4",{file_path:"error.png"});got("4",image,{is_error:true});
    use("5",{file_path:"part.png",limit:1});got("5");use("6",{file_path:"../out.png"});got("6");use("7",{file_path:"/etc/x.png"});got("7");
    use("8",{file_path:"asked.png"});use("9",{file_path:"text.png"});got("9","글자만");use("10",{file_path:"write.png"},"Write");got("10");
    use("11",{file_path:"sub.png"},"Read",{parent_tool_use_id:"x"});got("11");got("12");reply({result:"c.png를 읽었다"});emit({type:"system",subtype:"task_summary"})`), ["a.png", "b.png"]);
  assert.deepEqual(await read("reply({})"), []);
  const broken = await fakeClaude('use("1",{file_path:"a.png"});got("1");process.stdout.write("{깨진 줄\\n");reply({})').adapter.run(call());
  assert.deepEqual([broken.status, broken.readFiles, broken.costUsd], ["OK", null, 0.2], "기록이 깨지면 읽었다고 하지 않는다");
});

test("Claude 어댑터: 파일 도구가 연 경로와 성공 여부만 남기고, 기록이 불완전하면 알 수 없음이다", async () => {
  const outside = fresh("elsewhere"); fs.writeFileSync(path.join(outside, "secret-7731.md"), "내용-7731");
  const opened = async (body, over) => (await fakeClaude(body).adapter.run(call(over))).filesOpened;
  const workDir = fresh("cwd"); fs.symlinkSync(outside, path.join(workDir, "link"));
  const rows = await opened(`use("1",{file_path:"a.png"});got("1");use("2",{file_path:process.cwd()+"/sub/index.html",content:"내용-7731"},"Write");got("2","저장");use("3",{file_path:"none.md"});got("3","없음",{is_error:true});
    use("4",{file_path:${JSON.stringify(path.join(outside, "secret-7731.md"))}});got("4","내용-7731");use("5",{file_path:"../x.md"},"Edit");got("5","거절",{is_error:true});use("6",{file_path:"link/secret-7731.md"});got("6","x");
    use("7",{file_path:"a.png"});got("7");use("8",{},"Other");got("8","x");use("9",{});got("9","경로 없음",{is_error:true});reply({})`, { workDir });
  assert.deepEqual(rows, [{ tool: "Read", path: "a.png", ok: true }, { tool: "Write", path: "sub/index.html", ok: true }, { tool: "Read", path: "none.md", ok: false }, { tool: "Read", path: "작업 폴더 밖", ok: true }, { tool: "Edit", path: "작업 폴더 밖", ok: false }]);
  assert.ok(!JSON.stringify(rows).includes("7731"));
  assert.deepEqual(await opened('use("1",{},"Other");got("1","x");reply({})'), [], "파일을 열지 않은 것이 확인됐을 때만 빈 목록이다");
  for (const body of ['use("1",{file_path:"a"});got("1");process.stdout.write("{깨진 줄\\n");reply({})', 'use("1",{file_path:"a"});reply({})', 'got("1");use("2",{file_path:"a"});got("2");reply({})', 'use("1",{});got("1");reply({})', "reply({})", 'use("1",{file_path:"a"});got("1")']) {
    assert.equal(await opened(body), null, body);
  }
  assert.equal((await fakeClaude('use("1",{file_path:"a"});reply({})').adapter.run(call())).status, "OK", "기록이 불완전해도 실패로 만들지 않는다");
});

test("Claude 어댑터: 시간 초과면 하위 프로세스까지 끝내고 UNKNOWN", async () => {
  const { adapter, dir } = fakeClaude(`const c=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});fs.writeFileSync(__dirname+"/pid",String(c.pid));reply({});setInterval(()=>{},1000);`);
  const result = await adapter.run(call({ timeoutMs: 1500 }));
  assert.deepEqual([result.status, result.reason, result.costUsd], ["UNKNOWN", "timeout", null]);
  const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
  const alive = () => { try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8")); } catch { try { process.kill(pid, 0); return process.platform !== "linux"; } catch { return false; } } };
  for (let i = 0; i < 50 && alive(); i += 1) await new Promise(done => setTimeout(done, 20));
  assert.equal(alive(), false);
});

test("CLI: 종료 코드와 지원하지 않는 요청", () => {
  const w = world(), request = path.join(fresh("request"), "r.txt"), stateRoot = fresh("state");
  fs.writeFileSync(request, REQUEST);
  const { file } = fakeClaude(`if(process.argv.includes("--json-schema")){fs.readdirSync(".").forEach((name,i)=>{use("t"+i,{file_path:name});got("t"+i)});reply({modelUsage:{"claude-opus-5-6":{}},structured_output:${JSON.stringify([planAnswers, copyAnswers].reduce((output, fill) => fill({ schema: askedSchema({ words: [], gaps: [], missing: null, withPlan: true, copy: ["fact", "guidance", "clarity"] }) }, ["m375.png", "d1440.png"], output), verdict()))}})}else{fs.writeFileSync("plan.json",${JSON.stringify(planOf())});fs.writeFileSync("index.html",${JSON.stringify(html())});fs.writeFileSync("claims.json",${JSON.stringify(NO_CLAIMS)});reply({modelUsage:{"claude-opus-5-6":{}},})}`);
  const env = { ...process.env, OH_MY_AI_CLAUDE_BIN: file, OH_MY_AI_DESIGN_MODEL: "" };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  const base = ["--product", "sample", "--screen", "list", "--request-file", request, "--config", w.configPath];
  const done = run("run", ...base, "--model", "claude-opus-5-6", "--out", stateRoot, "--json");
  assert.equal(done.status, 0, done.stderr);
  const { run_dir: runDir, product_application: application } = JSON.parse(done.stdout);
  assert.equal(application.status, "NOT_RUN");
  assert.equal(run("verify", runDir).status, 0);
  assert.match(run("status", runDir).stdout, /완료[\s\S]*제품 반영 승인 아님[\s\S]*NOT_RUN/);
  assert.equal(run("run", ...base, "--out", stateRoot).status, 5, "모델이 없으면 멈춘다");
  assert.equal(run("run", "--product", "sample", "--screen", "list", "--request-file", request, "--out", stateRoot).status, 5);
  const preview = run("context", "--product", "sample", "--screen", "list", "--config", w.configPath);
  assert.equal(preview.status, 0);
  assert.match(preview.stdout, /AI 호출 0회/);
  assert.equal(run("context", "--product", "none", "--screen", "list", "--config", w.configPath).status, 5);
  for (const args of [[], ["nope"], ["run"], ["run", ...base, "--tier", "DEEP"], ["run", ...base, "--resume", "x"], ["verify"]]) assert.equal(run(...args).status, 2, args.join(" "));
});

test("제품 적용: 디자인 상태와 별개로 항상 NOT_RUN으로 보이고, 이 항목이 없던 이전 기록도 상태와 종료 코드가 같다", async () => {
  const LINE = /제품 적용: 확인하지 않음\(NOT_RUN\)[^\n]*\n  이어서 남길 것: 적용 대상\(저장소와 파일·화면\), 담당, 관련 이슈, 적용 상태, 검증 증거/g;
  const check = (runDir, status, code) => {
    for (const command of ["verify", "status"]) {
      const human = spawnSync(process.execPath, [cli, command, runDir], { encoding: "utf8" });
      const json = spawnSync(process.execPath, [cli, command, runDir, "--json"], { encoding: "utf8" });
      assert.deepEqual([human.status, json.status, human.stdout.match(LINE)?.length], [code, code, 1], command);
      const { status: shown, product_application: application } = JSON.parse(json.stdout);
      assert.deepEqual([shown, application.status, application.record.length], [status, "NOT_RUN", 5]);
    }
  };
  for (const [ai, w, status, code] of [[fakeAi(good, pass), world(), "INCOMPLETE", 4], [fakeAi(good, pass), world({ files: { "strategy.md": "# 제목만\n" } }), "INCOMPLETE", 4]]) {
    const { runDir } = await go(ai, { w });
    check(runDir, status, code);
    const file = path.join(runDir, "run.json"), run = JSON.parse(fs.readFileSync(file, "utf8"));
    run.not_verifiable = run.not_verifiable.filter(item => item.id !== "product-application");
    assert.equal(run.not_verifiable.length, 4);
    fs.writeFileSync(file, JSON.stringify(run));
    fs.writeFileSync(path.join(runDir, "..", "..", "seals", `${path.basename(runDir)}.json`), JSON.stringify({ run_sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") }));
    check(runDir, status, code);
  }
  check(fresh("no-run"), "INVALIDATED", 1);
});

test("CLI: 종료 신호를 받으면 AI를 끝내고 이번 실행의 임시 폴더만 지운다", async () => {
  const w = world(), request = path.join(fresh("request"), "r.txt");
  fs.writeFileSync(request, REQUEST);
  for (const [signal, code] of [["SIGHUP", 129], ["SIGTERM", 143]]) {
    const tmp = fresh("tmp"), { file, dir } = fakeClaude('fs.writeFileSync(__dirname+"/pid",String(process.pid));setInterval(()=>{},1000);');
    fs.mkdirSync(path.join(tmp, "design-agent-other"));
    const child = spawn(process.execPath, [cli, "run", "--product", "sample", "--screen", "list", "--request-file", request, "--config", w.configPath, "--model", "m", "--out", fresh("state")],
      { env: { ...process.env, TMPDIR: tmp, OH_MY_AI_CLAUDE_BIN: file }, stdio: "ignore" });
    const ended = new Promise(done => child.once("exit", (exit, by) => done([exit, by])));
    for (let i = 0; i < 500 && !fs.existsSync(path.join(dir, "pid")); i += 1) await new Promise(done => setTimeout(done, 20));
    const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
    assert.ok(pid > 0);
    child.kill(signal);
    const result = await ended;
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    if (alive) process.kill(pid, "SIGKILL");
    assert.deepEqual([result, alive, fs.readdirSync(tmp)], [[code, null], false, ["design-agent-other"]], signal);
  }
});

test("화면 목록: 데이터가 아닌 화면도 네 기본 화면과 모드별 화면을 잰다", () => {
  const views = buildViews({ product: { modes: ["dark"] }, screen: { states: ["default"] }, colors: { dark: { "--a": "#000" } } });
  assert.deepEqual(views.map(view => [view.width, view.textScale]), [[375, 1], [1440, 1], [375, 2], [1440, 2]]);
  assert.deepEqual(buildMeasureConfig({ file: "/f", views, product: { name: { expected: ["x"] } } }).requireLabels, { mockup: true, sampleData: true });
});
