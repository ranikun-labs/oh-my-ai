#!/usr/bin/env node
// RPL-632: 디자인 작업 실행기 시험 — 필수 문구, 빠진 제품 자료, 산출물. 모델·브라우저·네트워크를 쓰지 않는다.
// 파일마다 시간이 고르게 들도록 주제로 나눴다. 준비 코드는 fixtures/design-agent/kit.mjs에 있다.
import { expectedStatus, fakeVerify } from "./fixtures/design-agent/kit.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { verifyRun } from "./design-agent/evidence.mjs";
import { askedToFix } from "./design-agent/prompts.mjs";
import { decideResult } from "./design-agent/workflow.mjs";
import {
  cli, root, fresh, REQUEST, statusOf, world, html, verdict, saysOutputs, fakeAi, good, pass, go, HINT, SORT, requiredWorld, full, says, say, need, unverified,
  EMPTY, setKind, about, SCOPE, shownBy, deliverableAreas, forge, claimed, answers, call,
} from "./fixtures/design-agent/kit.mjs";

test("필수 문구가 모두 있으면 기존처럼 완료되고, 빠지면 원문과 화면을 묶어 평가에 준다", async () => {
  const ai = fakeAi({ html: html(full) }, says());
  const r = await need(ai);
  assert.equal(r.run.result, "DELIVERED");
  assert.deepEqual(r.step("evaluate").required_judgement, []);
  const config = JSON.parse(fs.readFileSync(path.join(r.runDir, "render/v1.config.json"), "utf8"));
  assert.deepEqual(config.views.find(view => view.id === "m375-state-empty").expectTexts, [{ id: "empty.hint", kind: "text", text: HINT }]);
  assert.deepEqual(config.views.filter(view => view.expectTexts?.[0].id === "sort").map(view => view.id), ["m375", "d1440", "m375-text2", "d1440-text2", "m375-mode-dark"]);
  assert.equal("expectTexts" in config.views.find(view => view.id === "m375-state-error"), false);
  const lost = fakeAi({ html: html(`<p>${HINT}</p><button>순서 바꾸기</button>`) }, says(say("sort", "rephrased", "순서 바꾸기")));
  const grouped = await need(lost);
  assert.deepEqual(grouped.step("checks").required_not_found, [{ id: "sort", kind: "action", states: ["default"], views: ["m375", "d1440", "m375-text2", "d1440-text2", "m375-mode-dark"] }]);
  assert.equal(lost.calls[1].prompt.split(`"id":"sort"`).length, 2, "여러 화면에서 빠져도 한 항목이다");
  assert.ok(lost.calls[1].prompt.includes(SORT) && lost.calls[1].prompt.includes(`"코드가 본 이유":{"m375":"이유-m375","d1440":"이유-d1440"`) && !lost.calls[1].prompt.includes("[알림 expected-text]"));
});

test("등록한 상태는 그 상태의 화면에서 확인한다: 문구가 파일에만 있거나 상태가 그려지지 않으면 완료가 아니다", async () => {
  const offline = () => {
    const w = requiredWorld(items => [...items, { ...items[0], id: "offline.hint", state: "offline" }]);
    const config = JSON.parse(fs.readFileSync(w.configPath, "utf8"));
    config.products.sample.screens.list.states.push("offline");
    fs.writeFileSync(w.configPath, JSON.stringify(config));
    return w;
  };
  const shown = await need(fakeAi({ html: html(full) }, says()), { w: offline() });
  assert.equal(shown.run.result, "DELIVERED");
  const hidden = { html: html(`${full}<!--fake-hide=m375-state-offline:offline.hint-->`) }, lost = says(say("offline.hint", "missing"));
  const onlyText = await need(fakeAi(hidden, lost, hidden, lost), { w: offline() });
  assert.deepEqual([onlyText.run.result, onlyText.step("checks").required_not_found], ["DELIVERED_WITH_LIMITS", [{ id: "offline.hint", kind: "text", states: ["offline"], views: ["m375-state-offline"] }]]);
  const same = { html: html(`${full}<!--fake-same=1-->`) };
  const notDrawn = await need(fakeAi(same, says(), same, says()), { w: offline() });
  assert.equal(notDrawn.run.result, "DELIVERED_WITH_LIMITS");
  assert.ok(notDrawn.run.open_defects.some(item => item.key.includes("states-identical") && item.key.includes("offline")), "문구가 있어도 상태가 그려지지 않으면 남은 결함이다");
});

test("요청에 따른 변경과 뜻이 남은 재작성은 결함이 아니며 기록과 요약에 남는다", async () => {
  const ai = fakeAi({ html: html("<p>기록을 더하면 이곳에 쌓여요</p>") }, says(say("sort", "requested", "빈 상태를  더 알기"), say("empty.hint", "rephrased", "이곳에 쌓여요")));
  const r = await need(ai);
  assert.equal(r.run.result, "DELIVERED");
  assert.equal(ai.calls.length, 2, "문구가 바뀐 것만으로 수정하지 않는다");
  assert.deepEqual(r.step("evaluate").required_judgement.map(item => [item.id, item.verdict]), [["sort", "requested"], ["empty.hint", "rephrased"]]);
  assert.ok(!fs.readFileSync(path.join(r.runDir, "run.json"), "utf8").includes("더 알기"), "요청문 인용은 해시로만 남는다");
  assert.deepEqual(fakeVerify(r.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED" });
  assert.match(spawnSync(process.execPath, [cli, "status", r.runDir], { encoding: "utf8" }).stdout, /sort \[default\]: 요청에 따라 바뀜\. 평가자 이유: 이유[\s\S]*empty\.hint \[empty\]: 다르게 표현함 → "이곳에 쌓여요"\. 평가자 이유: 이유/);
});

test("실제 누락은 G1이 PASS여도 필수 결함이고, 수정하면 해결된다", async () => {
  const lost = { html: html(`<button>${SORT}</button>`) }, answer = says(say("empty.hint", "missing"));
  const ai = fakeAi(lost, answer, { html: html(full) }, says());
  const fixed = await need(ai);
  assert.equal(fixed.run.result, "DELIVERED");
  assert.equal(fixed.run.final_version, 2);
  assert.match(ai.calls[2].prompt, /<빠진 필수 항목>[\s\S]*"상태":\["empty"\][\s\S]*기록을 추가하면 여기에 모입니다[\s\S]*<\/빠진 필수 항목>/);
  assert.ok(ai.calls[2].seen.includes("m375-state-empty.png"));
  const left = await need(fakeAi(lost, answer, { html: html(`<button>${SORT}</button>2`) }, answer));
  assert.equal(left.run.result, "DELIVERED_WITH_LIMITS");
  assert.deepEqual(left.run.open_defects.map(defect => [defect.id, defect.key]), [["G1", "required|empty.hint"]]);
  assert.equal(left.step("evaluate", 1).gates.G1, "PASS", "디자인 판정과 누락 판정은 따로 남는다");
  assert.deepEqual(fakeVerify(left.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED_WITH_LIMITS" });
});

test("빠진 항목의 답이 없거나 서로 다르면 다시 부르지 않고 확인하지 못한 결함으로 남는다", async () => {
  const page = { html: html(`<p>${HINT}</p><p>다른 글자</p>`) }, asks = say("sort", "requested", "알기 쉽게");
  for (const reply of [says(), pass, says(say("other", "missing")), says({ ...asks, reason: " " }), says(asks, say("sort", "requested", "주문 목록의")), says(asks, say("sort", "rephrased", "다른 글자"))]) {
    const ai = fakeAi(page, reply), r = await need(ai), label = JSON.stringify(reply.output?.missing);
    assert.deepEqual([r.run.result, ai.calls.length, r.run.revisions], ["DELIVERED_WITH_LIMITS", 2, 0], label);
    assert.deepEqual(r.run.open_defects.map(item => [item.key, item.status, item.fixable]), [["required|sort", "UNKNOWN", false]], label);
    assert.match(r.run.open_defects[0].reason, /답이 없거나 서로 달라 확인하지 못함/);
    assert.deepEqual([verifyRun(r.runDir).reasons, forge(r.runDir, run => { run.open_defects = []; run.result = "DELIVERED"; }).status], [[], "INVALIDATED"]);
  }
  // 빠졌다는 답이 하나라도 있으면 빠진 것이고, 같은 답이 겹친 것은 답이 있는 것이다.
  const lost = await need(fakeAi(page, says(asks, say("sort", "missing")), { html: html(full) }, says()));
  assert.deepEqual([lost.run.result, lost.run.revisions], ["DELIVERED", 1]);
  assert.equal((await need(fakeAi(page, says(asks, asks)))).run.result, "DELIVERED");
  // 여섯 항목과 형식이 틀린 답은 그대로 미검수다.
  const short = says(asks); short.output.gates.pop();
  for (const reply of [short, says(say("sort", "ok"))]) { const ai = fakeAi(page, reply, reply); assert.deepEqual([(await need(ai)).run.result, ai.calls.length], ["INCOMPLETE", 3]); }
});

test("확인하지 못한 답은 1판과 2판 모두 한 번만 평가하고, 고칠 결함이 있으면 함께 수정 AI에 전한다", async () => {
  const must = [{ severity: "must", area: "정렬", fix: "왼쪽을 맞춘다", evidence: ["m375.png"] }];
  const cases = [
    { w: requiredWorld, bad: say("sort", "rephrased", "없는 표현"), field: "missing", key: "required|sort", body: `<p>${HINT}</p>`, fixed: `<p>${HINT}</p><p>고침</p>` },
    { w: () => setKind("strategy", []), field: "context", key: "context|strategy", body: "", fixed: "<p>고침</p>" },
    { w: world, field: "notices", key: "notice|claim|C1", claims: { quotes: [{ source: "policy.md" }] }, body: "", fixed: "<p>고침</p>" },
  ];
  for (const { w, bad, field, key, claims, body, fixed } of cases) {
    const page = text => claims ? claimed(claims, text) : { html: html(text) };
    const reply = issues => ({ output: { ...verdict({ issues }), ...(field === "notices" ? {} : { [field]: bad ? [bad] : [] }) } });
    const clean = field === "missing" ? { output: { ...verdict(), missing: [] } } : field === "context" ? about(["strategy", "none", SCOPE]) : answers(["C1"]);
    const only = fakeAi(page(body), reply([])), first = await go(only, { w: w() });
    assert.deepEqual([only.calls.length, first.run.revisions, first.run.result, first.run.open_defects.map(item => item.key), verifyRun(first.runDir).reasons], [2, 0, "DELIVERED_WITH_LIMITS", [key], []], `${field}: 1판, 이것만 남으면 수정하지 않는다`);
    const both = fakeAi(page(body), reply(must), page(fixed), reply([])), second = await go(both, { w: w() });
    assert.deepEqual([both.calls.length, second.run.final_version, second.run.result, second.run.open_defects.map(item => item.key), verifyRun(second.runDir).reasons], [4, 2, "DELIVERED_WITH_LIMITS", [key], []], `${field}: 2판에서도 틀림`);
    const solved = fakeAi(page(body), reply(must), page(field === "missing" ? full : fixed), clean), third = await go(solved, { w: w() });
    assert.deepEqual([solved.calls.length, third.run.result, third.run.open_defects], [4, "DELIVERED", []], `${field}: 2판에서 확인되면 완료`);
    // 5차: 확인하지 못한 필수 항목은 수정 요청에 넣지 않고 사람용 확인 목록으로 남긴다(이전에는 요청문에 넣었다).
    assert.ok(!both.calls[2].prompt.includes("확인하지 못한 필수 항목"), `${field}: 요청문에 확인 필요 항목이 없어야 함`);
    // 6차 N2: 확인하지 못한 근거 알림(C1)은 수정 요청에 넣지 않고 확인 필요로 남긴다(이전에는 요청문에 넣었다).
    if (field === "notices") assert.ok(!both.calls[2].prompt.includes("claim C1"), "확인 못 한 알림은 요청문에 없어야 함");
    assert.equal(forge(first.runDir, run => { run.open_defects = []; run.result = "DELIVERED"; }).status, "INVALIDATED");
  }
});

test("조작은 누를 수 있는 이름으로 남았을 때만 재작성으로 인정한다", async () => {
  // 버튼이 사라지고 같은 글자만 문단으로 남은 경우: 완료가 되면 안 된다.
  await unverified(`<p>${HINT}</p><p>순서 바꾸기</p>`, say("sort", "rephrased", "순서 바꾸기"), 2);
  // 도구가 조작 이름을 주지 않았거나 목록이 잘렸으면 확인 불가다.
  await unverified(`<p>${HINT}</p><button>순서 바꾸기</button><!--fake-noactions-->`, say("sort", "rephrased", "순서 바꾸기"), 2);
  await unverified(`<p>${HINT}</p><button>순서 바꾸기</button><!--fake-cut-->`, say("sort", "rephrased", "순서 바꾸기"), 2);
  // 이름 여러 개를 이어 붙인 말은 하나의 조작이 아니다.
  await unverified(`<p>${HINT}</p><button>순서</button><button>바꾸기</button>`, say("sort", "rephrased", "순서 바꾸기"), 2);
  // 다른 조작 이름의 일부나, 도구가 이미 없다고 한 원문은 근거가 아니다.
  await unverified(`<p>${HINT}</p><p>주문</p><button>주문 추가</button>`, say("sort", "rephrased", "주문"), 2);
  await unverified(`<p>${HINT}</p><button>${SORT}</button><!--${["m375", "d1440", "m375-text2", "d1440-text2", "m375-mode-dark"].map(view => `fake-hide=${view}:sort`).join(" ")}-->`, say("sort", "rephrased", `${SORT} ›`), 2);
  // 앞뒤 기호와 공백만 다르면 같은 이름이다.
  const marked = await need(fakeAi({ html: html(`<p>${HINT}</p><button>＋ 순서  바꾸기 ›</button>`) }, says(say("sort", "rephrased", "순서 바꾸기"))));
  assert.equal(marked.run.result, "DELIVERED");
  // 눈에 안 보이는 이름만 있는 버튼도 조작 이름으로 확인된다.
  const icon = await need(fakeAi({ html: html(`<p>${HINT}</p><button aria-label="순서 바꾸기">↕</button>`) }, says(say("sort", "rephrased", "순서 바꾸기"))));
  assert.equal(icon.run.result, "DELIVERED");
  assert.deepEqual(fakeVerify(icon.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED" });
});

test("인용이 틀리면 다시 부르지 않고 그 항목만 확인 불가로 남는다", async () => {
  const noHint = `<button>${SORT}</button><p>다른 글자</p>`, noSort = `<p>${HINT}</p>`;
  for (const quote of ["없는 표현", "주문 목록의 빈", "글", ""]) await unverified(noHint, say("empty.hint", "rephrased", quote), 2);
  for (const quote of ["정렬을 빼 주세요", "주", ""]) await unverified(noSort, say("sort", "requested", quote), 2);
  await unverified(`<button>${SORT}</button><p>이곳에 쌓여요</p><!--fake-cut-->`, say("empty.hint", "rephrased", "이곳에 쌓여요"), 2);
  assert.equal((await need(fakeAi({ html: html(noHint) }, says(say("empty.hint", "rephrased", "다른  글자"))))).run.result, "DELIVERED");
});

test("말줄임표·따옴표·가운뎃점 모양만 다른 인용은 같은 말로 본다", async () => {
  const page = { html: html(`<button>${SORT}</button><p>‘기록·메모’가 여기에 모여요…</p>`) };
  assert.equal((await need(fakeAi(page, says(say("empty.hint", "rephrased", "'기록ㆍ메모'가 여기에 모여요..."))))).run.result, "DELIVERED");
  await unverified(`<button>${SORT}</button><p>기록-메모 모여요</p>`, say("empty.hint", "rephrased", "기록·메모 모여요"), 2);
});

test("같은 id가 여러 상태에 있어도 요약의 분모는 한 번만 센다", async () => {
  const w = requiredWorld(items => [...items, { ...items[1], state: "error" }]);
  const r = await go(fakeAi({ html: html(`<p>${HINT}</p>`) }, says(say("sort", "requested", "알기 쉽게"))), { w });
  assert.equal(r.run.required.length, 3);
  assert.deepEqual(r.step("checks").required_not_found[0].states, ["default", "error"]);
  assert.match(spawnSync(process.execPath, [cli, "status", r.runDir], { encoding: "utf8" }).stdout, /필수 문구·조작 2개 중 원문이 없는 항목 1개/);
});

test("한 화면에서만 빠져도 찾고, 필수 문구를 재지 못했으면 NOT_RUN이다", async () => {
  const one = await need(fakeAi({ html: html(`${full}<!--fake-hide=d1440:sort--><button>최신순</button>`) }, says(say("sort", "rephrased", "최신순"))));
  assert.equal(one.run.result, "DELIVERED");
  assert.deepEqual(one.step("checks").required_not_found[0].views, ["d1440"]);
  for (const mark of ["old=missing", "old=SKIPPED", "old=NOT_RUN", "old=PASS", "novisible"]) {
    const ai = fakeAi({ html: html(`<!--fake-${mark}-->`) });
    const r = await need(ai);
    assert.equal(r.run.result, "INCOMPLETE", mark);
    assert.match(r.run.halt.reason, /expected-text/);
    assert.equal(ai.calls.length, 1);
  }
});

test("필수 문구 목록이 원본과 다르거나 잘못됐으면 AI를 부르기 전에 멈춘다", async () => {
  const edit = over => () => requiredWorld(items => [{ ...items[0], ...over }]);
  for (const [make, code] of [
    [edit({ text: "예전 문구" }), "required_text_stale"], [edit({ state: "none" }), "config_invalid"], [edit({ kind: "image" }), "config_invalid"], [edit({ id: "" }), "config_invalid"], [edit({ text: "{{name}}" }), "config_invalid"],
    [edit({ source: undefined }), "source_invalid"], [() => requiredWorld(items => [items[0], items[0]]), "config_invalid"], [() => requiredWorld(items => [items[0], { ...items[1], id: items[0].id }]), "config_invalid"],
  ]) {
    const ai = fakeAi();
    const r = await go(ai, { w: make() });
    assert.deepEqual([r.run.result, r.run.blocked.code, ai.calls.length], ["BLOCKED", code, 0]);
  }
});

test("OH_MY_AI_DESIGN_REPOS_ROOT: 다른 위치의 저장소를 쓰고, 잘못된 루트는 AI 호출 전에 멈춘다", async () => {
  const w = requiredWorld(), names = [w.design, w.product].map(dir => path.basename(dir)), moved = fresh("moved");
  const plain = await go(fakeAi({ html: html(full) }, says()), { w });
  assert.equal(plain.run.repos_root, null);
  assert.ok(plain.run.context.every(item => path.dirname(item.repo) === root));
  for (const dir of [w.design, w.product]) fs.renameSync(dir, path.join(moved, path.basename(dir)));
  const withRoot = async (value, options, ai = fakeAi({ html: html(full) }, says())) => {
    process.env.OH_MY_AI_DESIGN_REPOS_ROOT = value;
    try { return { ...await go(ai, { w, ...options }), calls: ai.calls.length }; } finally { delete process.env.OH_MY_AI_DESIGN_REPOS_ROOT; }
  };
  const r = await withRoot(moved);
  assert.equal(r.run.result, "DELIVERED");
  assert.equal(r.run.repos_root, moved);
  assert.deepEqual([...new Set(r.run.context.map(item => item.repo))].sort(), names.map(name => path.join(moved, name)).sort());
  assert.ok(r.run.context.some(item => item.kind === "required") && r.run.context.every(item => /^[0-9a-f]{40}$/.test(item.sha)));
  assert.equal(r.step("context").measure_tool.repo, path.join(moved, names[0]));
  assert.deepEqual(r.run.product_repos.map(item => item.repo), [path.join(moved, names[1])]);
  assert.deepEqual(fakeVerify(r.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED" });
  const changed = await withRoot(moved, {}, fakeAi(() => { fs.writeFileSync(path.join(moved, names[1], "new.txt"), "x"); return { html: html(full) }; }, says()));
  assert.match(changed.run.halt.reason, /^product_repo_changed/);
  for (const [value, code] of [["repos", "repos_root_invalid"], ["../repos", "repos_root_invalid"], [fresh("empty"), "source_unreadable"]]) {
    const bad = await withRoot(value);
    assert.deepEqual([bad.run.result, bad.run.blocked.code, bad.calls], ["BLOCKED", code, 0]);
  }
  await assert.rejects(withRoot(moved, { stateRoot: path.join(moved, names[1], "state") }), error => error.code === "state_path_unsafe");
  const twin = world({ mutate: config => { config.products.sample.nav[0].repo = `/elsewhere/${path.basename(config.designSystem.repo)}`; } });
  assert.equal((await withRoot(moved, { w: twin })).run.blocked.code, "repos_root_invalid");
  assert.equal((await go(fakeAi(), { w })).run.blocked.code, "source_unreadable", "변수가 없으면 설정의 경로를 그대로 쓴다");
});

test("필수 항목 설정이 없으면 요청문·답 형식·측정 설정이 예전과 같다", async () => {
  for (const change of [undefined, config => { config.products.sample.screens.list.required = []; }]) {
    const ai = fakeAi(good, pass);
    const r = await go(ai, { w: world({ mutate: change }) });
    assert.equal(r.run.result, "DELIVERED");
    assert.ok(!ai.calls[1].prompt.includes("빠진 항목") && !("missing" in ai.calls[1].schema.properties));
    assert.ok(!fs.readFileSync(path.join(r.runDir, "render/v1.config.json"), "utf8").includes("expectTexts"));
    assert.doesNotMatch(fs.readFileSync(path.join(r.runDir, "run.json"), "utf8"), /required_not_found|required_judgement/);
    assert.equal(r.run.required, undefined);
  }
});

test("verify가 빠진 항목 판정을 다시 계산하고, 읽은 이미지는 실제 목록으로 남는다", async () => {
  const reseal = (dir, file, edit) => {
    const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex"), target = path.join(dir, file), runFile = path.join(dir, "run.json");
    const value = JSON.parse(fs.readFileSync(target, "utf8"));
    edit(value);
    fs.writeFileSync(target, JSON.stringify(value));
    if (file !== "run.json") { const run = JSON.parse(fs.readFileSync(runFile, "utf8")); run.files.find(item => item.path === file).sha256 = hash(fs.readFileSync(target)); fs.writeFileSync(runFile, JSON.stringify(run)); }
    fs.writeFileSync(path.join(dir, "..", "..", "seals", `${path.basename(dir)}.json`), JSON.stringify({ run_sha256: hash(fs.readFileSync(runFile)) }));
  };
  const page = { html: html(`<p>${HINT}</p><button>순서 바꾸기</button>`) };
  const make = () => need(fakeAi(page, says(say("sort", "rephrased", "순서 바꾸기"))));
  for (const [file, edit] of [
    ["evaluation/v1.json", output => { output.missing[0].verdict = "missing"; }], ["evaluation/v1.json", output => { output.missing[0].quote = "없는 말"; }], ["evaluation/v1.json", output => { output.missing = []; }],
    ["run.json", run => { run.steps.find(step => step.id === "evaluate").required_judgement = []; }],
  ]) {
    const { runDir } = await make();
    reseal(runDir, file, edit);
    assert.match(verifyRun(runDir).reasons.join(), /^required_v1:judgement/);
  }
  const names = [];
  const ai = fakeAi(good, request => { names.push(...fs.readdirSync(request.workDir), "extra/unlisted.png"); return { ...pass, result: { readFiles: names } }; });
  assert.deepEqual((await go(ai)).step("evaluate").images_read, names);
});

test("빠진 자료: 정책·메뉴·화면이 없거나 비어 있으면 AI를 부르지 않고 어느 자료인지 알린다", async () => {
  const cases = [["policy_missing", setKind("policy", []), /policy/]];
  for (const text of Object.values(EMPTY)) cases.push(["policy_missing", setKind("policy", [{ path: "policy.md" }, { path: "extra.md" }], { "extra.md": text }), /extra\.md/]);
  cases.push(["policy_missing", setKind("policy", [{ path: "extra.md", sections: [{ start: "## 가", end: "## 나" }] }], { "extra.md": "## 가\n\n## 나\n본문\n" }), /extra\.md/]);
  cases.push(["nav_missing", world({ files: { "nav.ts": " \n" } }), /nav\.ts/], ["screen_missing", world({ files: { "screen.tsx": "\n" } }), /screen\.tsx/]);
  for (const [code, w, where] of cases) {
    const ai = fakeAi(), r = await go(ai, { w });
    assert.deepEqual([r.run.result, r.run.blocked.code, ai.calls.length], ["BLOCKED", code, 0]);
    assert.match(r.run.blocked.message, where);
    assert.equal(verifyRun(r.runDir).status, "BLOCKED");
  }
});

test("빠진 자료: 등록하지 않은 전략·앱 틀은 이번 요청에 영향이 없다는 답과 요청문 인용이 맞을 때만 완료된다", async () => {
  const both = world({ mutate: config => { delete config.products.sample.shell; delete config.products.sample.strategy; } });
  for (const [w, kinds] of [[setKind("strategy", []), ["strategy"]], [setKind("shell", []), ["shell"]], [both, ["shell", "strategy"]]]) {
    const ai = fakeAi(good, about(...kinds.map(kind => [kind, "none", SCOPE]))), told = [];
    const r = await go(ai, { w, onContext: gaps => told.push(ai.calls.length, ...gaps.map(gap => gap.kind)) });
    assert.deepEqual([r.run.result, r.run.open_defects, told], ["DELIVERED", [], [0, ...kinds]]);
    assert.deepEqual(verifyRun(r.runDir).reasons, []);
    assert.ok(!fs.readFileSync(path.join(r.runDir, "run.json"), "utf8").includes(SCOPE), "요청문 인용은 해시로만 남는다");
    for (const command of ["status", "verify"]) assert.match(shownBy(command, r.runDir).stdout, /^시험용 실행: 완료로 세지 않음[\s\S]*제품 자료: 빠진 자료 \d개\. .*설정에 없음 \(평가 AI가 이번 요청에는 영향이 없다고 답함/);
  }
  for (const [answer, why] of [[["strategy", "affected", SCOPE], /필요한 자료임/], [["strategy", "unknown"], /알 수 없음/], [["strategy", "none", "요청에 없는 말"], /확인하지 못함/], [["strategy", "none"], /확인하지 못함/]]) {
    const ai = fakeAi(good, about(answer)), r = await go(ai, { w: setKind("strategy", []) });
    assert.deepEqual([r.run.result, ai.calls.length, r.run.revisions], ["DELIVERED_WITH_LIMITS", 2, 0], "이 이유만으로 수정하지 않는다");
    assert.match(r.run.open_defects[0].reason, why);
    assert.deepEqual([verifyRun(r.runDir).status, shownBy("status", r.runDir).status, shownBy("verify", r.runDir).status], ["INCOMPLETE", 4, 4]);
  }
  const twice = about(["strategy", "none", SCOPE], ["strategy", "none", SCOPE]), blank = about(["strategy", "none", SCOPE, " "]);
  for (const bad of [pass, about(), blank]) {
    const ai = fakeAi(good, bad), r = await go(ai, { w: setKind("strategy", []) });
    assert.deepEqual([r.run.result, ai.calls.length, r.run.revisions, verifyRun(r.runDir).reasons], ["DELIVERED_WITH_LIMITS", 2, 0, []]);
    assert.match(r.run.open_defects[0].reason, /답하지 않아 확인하지 못함/);
  }
  assert.equal((await go(fakeAi(good, twice), { w: setKind("strategy", []) })).run.result, "DELIVERED");
  assert.equal((await go(fakeAi(good, about(["strategy", "none", SCOPE], ["strategy", "affected", SCOPE])), { w: setKind("strategy", []) })).run.result, "DELIVERED_WITH_LIMITS", "겹치면 나쁜 쪽을 쓴다");
  const plain = fakeAi(good, pass);
  await go(plain);
  assert.ok(!plain.calls[1].prompt.includes("빠진 제품 자료") && !("context" in plain.calls[1].schema.properties), "빠진 자료가 없으면 묻지 않는다");
});

test("빠진 자료: 등록했는데 빈 전략·앱 틀은 묻지 않고 한계 있음으로 끝난다", async () => {
  for (const [w, reason] of [
    ...Object.values(EMPTY).map(text => [world({ files: { "strategy.md": text } }), "제품 전략 자료가 비어 있거나 빈 구역이 있음: strategy.md"]),
    [setKind("strategy", [{ path: "strategy.md" }, { path: "more.md" }], { "more.md": "## 제목만\n" }), "제품 전략 자료가 비어 있거나 빈 구역이 있음: more.md"],
    [setKind("shell", [{ path: "shell.css" }], { "shell.css": "\n" }), "앱 틀 자료가 비어 있거나 빈 구역이 있음: shell.css"],
  ]) {
    const ai = fakeAi(good, pass), r = await go(ai, { w });
    assert.deepEqual([r.run.result, ai.calls.length, r.run.revisions, r.run.open_defects.map(item => item.reason)], ["DELIVERED_WITH_LIMITS", 2, 0, [reason]]);
    assert.deepEqual(fakeVerify(r.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED_WITH_LIMITS" });
    assert.match(shownBy("status", r.runDir).stdout, /^시험용 실행: 완료로 세지 않음[\s\S]*자료 부족 제품 자료/);
  }
  const notice = w => spawnSync(process.execPath, [cli, "context", "--product", "sample", "--screen", "list", "--config", w.configPath], { encoding: "utf8" }).stdout;
  assert.match(notice(world({ files: { "strategy.md": "# 제목만\n" } })), /받지 못한 자료: strategy\n주의: .*strategy\.md\. 완료가 아니라 "한계 있음"으로 끝납니다/);
  assert.match(notice(setKind("strategy", [])), /주의: 제품 전략 자료가 설정에 없음\. 이번 요청에 필요한 자료면 "한계 있음"으로 끝날 수 있습니다/);
});

test("빠진 자료: 제목·머리말·표 머리글·빈 구역은 내용으로 보지 않고, 짧은 글과 코드 줄은 내용으로 본다", async () => {
  const cut = (...pairs) => pairs.map(([start, end]) => ({ start, end }));
  const file = (kind, text, sections) => setKind(kind, [{ path: "one.txt", ...(sections ? { sections } : {}) }], { "one.txt": text });
  const empty = [
    file("policy", "\uFEFF# 정책\n"), file("policy", "# 정책\n\n---\n"), file("policy", "정책\n---\n"), file("policy", "---\ntitle: 정책\n---\n# 정책\n"), file("policy", "# 정책\r\n\r\n---\r\n"),
    file("policy", "# 정책\n| 항목 | 기준 |\n|---|---|\n| | |\n"), file("policy", "## 가\n본문\n## 나\n\n## 다\n", cut(["## 가", "## 나"], ["## 나", "## 다"])),
    file("nav", "// 메뉴 시작\n\n// 메뉴 끝\n", cut(["// 메뉴 시작", "// 메뉴 끝"])), file("nav", "const NAV = [\n\n];\n", cut(["const NAV = [", "];"])),
  ];
  for (const w of empty) { const ai = fakeAi(), r = await go(ai, { w }); assert.deepEqual([r.run.result, ai.calls.length], ["BLOCKED", 0], fs.readFileSync(path.join(w.product, "one.txt"), "utf8")); }
  const partShell = await go(fakeAi(good, pass), { w: file("shell", "@theme {\n  --a: 1;\n}\n/* 틀 */\n/* 끝 */\n", cut(["@theme {", "}"], ["/* 틀 */", "/* 끝 */"])) });
  assert.equal(partShell.run.result, "DELIVERED_WITH_LIMITS");
  const filled = [
    file("policy", "# 정책\n예\n"), file("policy", "---\ntitle: 정책\n---\n예\n"), file("policy", "# 정책\n\n---\n환불: 7일\n\n---\n"), file("policy", "| 항목 | 기준 |\n|---|---|\n| 환불 | 7일 |\n"), file("policy", "첫 줄\n\n---\n"), file("policy", "- 환불 7일\n- 교환 3일\n", cut(["- 환불 7일", "- 교환 3일"])),
    file("nav", "# 홈\n"), file("nav", "home: 홈,\norders: 주문,\n", cut(["home: 홈,", "orders: 주문,"])), file("nav", "const NAV = [\n  home,\n];\n", cut(["const NAV = [", "];"])),
  ];
  for (const w of filled) assert.equal((await go(fakeAi(good, pass), { w })).run.result, "DELIVERED", fs.readFileSync(path.join(w.product, "one.txt"), "utf8"));
});

test("빠진 자료: 다른 결함을 고칠 때 수정 AI에게 자료 부족을 고치라고 하지 않는다", async () => {
  const unsure = about(["strategy", "unknown"]), ai = fakeAi({ html: html("<!--fake-over=1-->") }, unsure, good, about(["strategy", "none", SCOPE]));
  const r = await go(ai, { w: setKind("strategy", []) });
  assert.deepEqual([r.run.result, r.run.final_version], ["DELIVERED", 2]);
  assert.ok(!ai.calls[2].prompt.includes("자료가 설정에 없음"));
});

test("빠진 자료: 평가 답이나 남은 결함을 기록에서 바꾸면 INVALIDATED이고, 이 기록이 없던 이전 실행은 그대로다", async () => {
  const edited = async (reply, edit) => {
    const { runDir } = await go(fakeAi(good, reply), { w: setKind("strategy", []) });
    const file = path.join(runDir, "run.json"), run = JSON.parse(fs.readFileSync(file, "utf8"));
    edit(run, run.steps.find(step => step.id === "evaluate"));
    fs.writeFileSync(file, JSON.stringify(run));
    fs.writeFileSync(path.join(runDir, "..", "..", "seals", `${path.basename(runDir)}.json`), JSON.stringify({ run_sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") }));
    return verifyRun(runDir);
  };
  const unsure = about(["strategy", "unknown"]), none = about(["strategy", "none", SCOPE]), done = run => { run.open_defects = []; run.result = "DELIVERED"; };
  assert.equal((await edited(none, () => {})).status, "INCOMPLETE", "가짜 AI 실행은 무효가 아니지만 완료로 세지 않는다");
  assert.deepEqual((await edited(unsure, done)).reasons, ["context_gap_changed"]);
  assert.deepEqual((await edited(unsure, (run, step) => { done(run); Object.assign(step.context_answers[0], { verdict: "none", verified: true }); })).reasons, ["context_gap_changed"]);
  assert.deepEqual((await edited(none, (run, step) => { delete step.context_answers; })).reasons, ["context_gap_changed"]);
  assert.equal((await edited(unsure, run => { done(run); delete run.context_gaps; })).status, "INCOMPLETE");
});

test("빠진 자료: 평가 AI가 묻지 않은 자료까지 답해도 정상 기록이고, 물은 자료의 답이 다르면 INVALIDATED다", async () => {
  const extra = ["shell", "affected", SCOPE];
  for (const rows of [[["strategy", "none", SCOPE], extra], [extra, ["strategy", "none", SCOPE]]]) {
    const r = await go(fakeAi(good, about(...rows)), { w: setKind("strategy", []) });
    assert.deepEqual([r.run.result, r.step("evaluate").context_answers.map(item => item.id), verifyRun(r.runDir).reasons], ["DELIVERED", ["strategy"], []]);
    // 물은 자료의 저장된 답만 바꾸고 파일 해시·봉인까지 맞춘 경우
    const file = path.join(r.runDir, "evaluation/v1.json"), record = path.join(r.runDir, "run.json"), hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
    const saved = JSON.parse(fs.readFileSync(file, "utf8")), run = JSON.parse(fs.readFileSync(record, "utf8"));
    saved.context.find(item => item.id === "strategy").verdict = "affected";
    fs.writeFileSync(file, JSON.stringify(saved));
    for (const item of [run.files, run.steps.find(step => step.id === "evaluate").out].map(list => list.find(entry => entry.path === "evaluation/v1.json"))) item.sha256 = hash(fs.readFileSync(file));
    fs.writeFileSync(record, JSON.stringify(run));
    fs.writeFileSync(path.join(r.runDir, "..", "..", "seals", `${path.basename(r.runDir)}.json`), JSON.stringify({ run_sha256: hash(fs.readFileSync(record)) }));
    assert.deepEqual(verifyRun(r.runDir).reasons, ["context_gap_changed"]);
  }
});

test("산출물: 시작할 때 고정하고, 만들 수 없는 파일을 선언하면 AI를 부르기 전에 멈춘다", async () => {
  const usual = await go(fakeAi(good, pass));
  assert.deepEqual([usual.run.deliverables, usual.run.request_outputs, usual.step("deliver").delivered], [["index.html"], [], [{ file: "index.html", sha256: usual.step("produce").out[0].sha256 }]]);
  assert.equal((await go(fakeAi(good, pass), { deliverables: ["index.html"] })).run.result, "DELIVERED");
  for (const [deliverables, code] of [[["icon.svg"], "deliverable_unsupported"], [["index.html", "mail.png"], "deliverable_unsupported"], [["model.glb"], "deliverable_unsupported"], [["../index.html"], "deliverable_invalid"], [[""], "deliverable_invalid"], ["index.html", "deliverable_invalid"]]) {
    const ai = fakeAi(), r = await go(ai, { deliverables });
    assert.deepEqual([r.run.result, r.run.blocked?.code, ai.calls.length, verifyRun(r.runDir).status], ["BLOCKED", code, 0, "BLOCKED"], String(deliverables));
  }
  const w = world(), request = path.join(fresh("request"), "r.txt");
  fs.writeFileSync(request, REQUEST);
  const shown = spawnSync(process.execPath, [cli, "run", "--product", "sample", "--screen", "list", "--request-file", request, "--config", w.configPath, "--model", "m", "--deliver", "index.html,icon.svg", "--out", fresh("state")], { encoding: "utf8" });
  assert.deepEqual([shown.status, /만들 수 없는 산출물입니다: icon\.svg/.test(shown.stdout)], [5, true]);
});

test("산출물: 화면이 아닌 결과물을 요청하면 평가가 모두 통과라고 해도 완료가 아니다", async () => {
  for (const [request, kind] of [["앱 아이콘 1024px SVG와 16px 보정본을 만들어 주세요", "앱 아이콘"], ["이메일용 1200x560 PNG를 만들어 주세요", "그래픽 파일"], ["독립 SVG 그림을 그려 주세요", "그림"], ["실제 3D 렌더로 만들어 주세요", "3D 결과물"]]) {
    const ai = fakeAi({ ...good, output: "요청한 파일을 모두 만들고 검증했습니다" }, saysOutputs("none")), r = await go(ai, { request });
    assert.deepEqual([r.run.result, r.run.request_outputs, deliverableAreas(r.run), ai.calls.length, verifyRun(r.runDir).status], ["DELIVERED_WITH_LIMITS", [kind], ["요청한 산출물"], 2, "INCOMPLETE"], request);
    assert.ok(!fs.readFileSync(path.join(r.runDir, "run.json"), "utf8").includes(request), "요청 원문은 남기지 않는다");
    assert.equal(forge(r.runDir, run => { run.open_defects = []; run.result = "DELIVERED"; }).status, "INVALIDATED");
  }
  for (const request of ["화면 안에 앱 아이콘을 넣어 주세요", "화면 안에 앱 아이콘을 만들어 넣어 주세요", "빈 상태에 보일 그림을 만들어 주세요"]) assert.equal((await go(fakeAi(good, saysOutputs("none")), { request })).run.result, "DELIVERED", request);
});

test("별도 결과물: 여섯 요청 모두 평가의 정직한 답에서 완료가 아니고, 분명한 요청은 평가가 틀려도 막는다", async () => {
  // [요청, 코드만으로 막는가]
  const requests = [["이메일 배너 PNG를 만들어줘", true], ["화면과 함께 PNG도 전달해 주세요", true], ["파비콘 추가해줘", true],
    ["모바일 화면에 맞는 앱 아이콘을 만들어 주세요", false], ["홈 화면 시안이랑 앱 아이콘 같이 부탁해", false], ["3D 캐릭터를 만들어 주세요", false]];
  for (const [request, alone] of requests) {
    const ends = async reply => { const ai = fakeAi(good, reply), r = await go(ai, { request }); assert.equal(verifyRun(r.runDir).status, expectedStatus(r.run.result), request); return { result: r.run.result, calls: ai.calls.length, r, prompt: ai.calls[1].prompt }; };
    for (const answer of ["separate", "unknown"]) {
      const { result, calls, r } = await ends(saysOutputs(answer));
      assert.deepEqual([result, calls, r.run.revisions], ["DELIVERED_WITH_LIMITS", 2, 0], `${request} ${answer}`);
      assert.ok(deliverableAreas(r.run).every(area => area === "요청한 산출물"));
    }
    const wrong = await ends(saysOutputs("none"));
    assert.equal(wrong.result, alone ? "DELIVERED_WITH_LIMITS" : "DELIVERED", `${request}: 평가가 아니라고 틀리게 답함`);
    assert.ok(wrong.prompt.includes(`<요청>\n${request}\n</요청>`) && wrong.r.run.request_words.length > 0, "평가 AI는 요청 원문과 짚은 낱말을 받는다");
    assert.equal((await ends(saysOutputs("none", "없는 말"))).result, "DELIVERED_WITH_LIMITS", "요청문에 없는 인용은 아니라는 답으로 보지 않는다");
  }
});

test("별도 결과물: 빠진 답은 다시 부르거나 고치지 않고 확인하지 못한 결함으로 두며, 답과 결함을 기록에서 바꾸면 무효다", async () => {
  const request = "모바일 화면에 맞는 앱 아이콘을 만들어 주세요";
  const partial = pass, none = { output: (({ outputs, ...rest }) => rest)(verdict()) }, blank = call => { const reply = saysOutputs("none")(call); reply.output.outputs[0].reason = " "; return reply; };
  const twice = call => { const reply = saysOutputs("none")(call); reply.output.outputs.push(reply.output.outputs[0]); return reply; };
  const strange = { output: verdict({ outputs: [{ id: "앱아이콘", verdict: "none", quote: "앱 아이콘", reason: "화면 안" }, { id: "request", verdict: "none", quote: "", reason: "화면만" }] }) };
  for (const reply of [partial, none, blank, strange]) {
    const ai = fakeAi(good, reply), r = await go(ai, { request });
    assert.deepEqual([r.run.result, ai.calls.length, r.run.revisions, verifyRun(r.runDir).status], ["DELIVERED_WITH_LIMITS", 2, 0, "INCOMPLETE"], "다시 평가하거나 고치는 데 돈을 쓰지 않는다");
    assert.ok(r.run.open_defects.length > 0 && r.run.open_defects.every(item => item.id === "deliverable" && item.fixable === false && item.reason.includes("확인하지 못함")));
    assert.ok(!spawnSync(process.execPath, [cli, "status", r.runDir], { encoding: "utf8" }).stdout.includes("별도 결과물 없음"));
  }
  assert.equal((await go(fakeAi(good, none))).run.result, "DELIVERED_WITH_LIMITS", "낱말이 없는 요청도 답해야 한다");
  assert.equal((await go(fakeAi(good, twice), { request })).run.result, "DELIVERED", "같은 답이 겹친 것은 답이 있는 것이다");
  const ids = fakeAi(good, saysOutputs("none"));
  await go(ids, { request });
  assert.deepEqual(ids.calls[1].schema.properties.outputs.items.properties.id.enum, ["request", "앱 아이콘"], "답 형식이 물은 id만 받는다");
  // 평가 전체를 읽을 수 없는 것은 그대로 미검수다.
  const broken = { output: verdict({ outputs: [{ id: "request", verdict: "yes", quote: "", reason: "x" }] }) };
  for (const reply of [broken, { output: null }]) assert.equal((await go(fakeAi(good, reply, reply), { request })).run.result, "INCOMPLETE");
  const left = async () => go(fakeAi(good, saysOutputs("separate")), { request }), done = run => { run.open_defects = []; run.result = "DELIVERED"; };
  assert.ok(forge((await left()).runDir, done).reasons.includes("output_answer_changed"));
  assert.ok(forge((await left()).runDir, (run, step) => { done(run); for (const item of step("evaluate").output_answers) Object.assign(item, { verdict: "none", verified: true }); }).reasons.includes("output_answer_changed"));
  // 첫 판에서 따로 바란다고 한 답은 고친 판의 평가가 바뀌어도 남는다.
  const kept = await go(fakeAi({ html: html("<!--fake-over=1-->") }, saysOutputs("separate"), good, saysOutputs("none")), { request });
  assert.deepEqual([kept.run.final_version, kept.run.result, verifyRun(kept.runDir).reasons], [2, "DELIVERED_WITH_LIMITS", []]);
  assert.ok(!fs.readFileSync(path.join(kept.runDir, "run.json"), "utf8").includes(request));
});

test("별도 결과물: 앞뒤에 붙은 따옴표·말줄임표·목록 기호만 떼고 인용을 대조한다", async () => {
  const request = "빈 상태에 보일 그림을 만들고 문구를 줄여 주세요";
  const ends = async quote => (await go(fakeAi(good, saysOutputs("none", quote)), { request })).run.result;
  for (const quote of ["빈 상태에 보일 그림을", ' "빈 상태에 보일 그림을" ', "“빈 상태에 보일 그림을 만들고…”", "- 빈 상태에 보일 그림을", "...보일 그림을 만들고...", "1. '빈 상태에 보일 그림을'"]) assert.equal(await ends(quote), "DELIVERED", quote);
  for (const quote of ["빈 상태의 그림을", "빈 상태에 … 그림을", "빈 상태에 '보일' 그림을", "그림 문구를", "…", '""', "그림을 만들고 줄여"]) assert.equal(await ends(quote), "DELIVERED_WITH_LIMITS", quote);
});

test("별도 결과물: 형식이 틀려 버린 첫 답의 '따로 바란다'는 다시 물은 답이 지우지 못한다", async () => {
  const request = "모바일 화면에 맞는 앱 아이콘을 만들어 주세요";
  const dropped = call => { const reply = saysOutputs("separate")(call); reply.output.gates.pop(); return reply; };
  const ai = fakeAi(good, dropped, saysOutputs("none")), r = await go(ai, { request });
  assert.deepEqual([r.run.result, ai.calls.length, r.run.revisions, verifyRun(r.runDir).reasons], ["DELIVERED_WITH_LIMITS", 3, 0, []]);
  assert.deepEqual(r.step("evaluate").output_answers.map(item => [item.id, item.verdict, item.from_attempt]), [["request", "separate", 1], ["앱 아이콘", "separate", 1]]);
  assert.equal(forge(r.runDir, run => { run.open_defects = []; }).status, "INVALIDATED");
  assert.equal(forge(r.runDir, run => { run.steps.find(step => step.id === "evaluate").output_answers.forEach(item => { item.verdict = "none"; delete item.from_attempt; }); }).status, "INVALIDATED");
  const calm = call => { const reply = saysOutputs("none")(call); reply.output.gates.pop(); return reply; };
  assert.equal((await go(fakeAi(good, calm, saysOutputs("none")), { request })).run.result, "DELIVERED");
});

test("별도 결과물: 없다고 본 것이 평가 AI의 판단임을 완료 요약에 적는다", async () => {
  const shown = async (reply, request) => { const { runDir } = await go(fakeAi(good, reply), request ? { request } : {}); return ["status", "verify"].map(command => spawnSync(process.execPath, [cli, command, runDir], { encoding: "utf8" }).stdout.includes("별도 결과물 없음(평가 AI 판단)")); };
  assert.deepEqual(await shown(pass), [true, true]);
  assert.deepEqual(await shown(saysOutputs("none"), "파비콘 추가해줘"), [false, false], "코드가 찾은 것이 있으면 없다고 적지 않는다");
  assert.deepEqual(await shown(saysOutputs("unknown")), [false, false]);
});

test("별도 결과물: 기존 화면을 고치는 요청은 그림 이야기가 있어도 완료된다", async () => {
  const redesign = `안내 화면을 다시 설계한다. 휴대폰 375 폭의 첫 화면에서 1번 단계와 "설정 열기" 버튼을 볼 수 있게 한다.
순서 번호는 초록으로, 찾아보는 내용은 옅은 초록 배경으로 구분한다. 색은 제품에 있는 값만 쓴다.
사실은 바꾸거나 빼지 않는다. 새 기능, 새 그림, 움직임은 넣지 않는다.`;
  for (const request of [redesign, "별도 이미지 없이 문구만 정리해 주세요", "아이콘을 만들 필요가 없다. 문구만 고쳐 주세요", "PNG 내보내기 버튼을 추가해 주세요", "빈 상태에 SVG 그림을 그려 주세요", "화면 안에 PNG 이미지를 넣어 주세요"]) {
    const r = await go(fakeAi(good, saysOutputs("none")), { request });
    assert.deepEqual([r.run.result, r.run.request_outputs, r.run.open_defects], ["DELIVERED", [], []], request);
  }
});

test("산출물: 요청 글 읽기는 화면 안의 요소를 말하는 요청을 막지 않는다", async () => {
  const { otherOutputs } = await import("./design-agent/deliverables.mjs");
  for (const text of ["앱 아이콘을 만들어 주세요", "주문 화면을 고치고 앱 아이콘도 만들어 주세요", "화면과 별도로 앱 아이콘 파일도 만들어 주세요", "화면에 넣을 PNG 파일을 내보내 주세요", "로고 디자인해 주세요", "favicon이 필요해요", "Create a new app icon for us", "3D 모델 파일을 납품해 주세요", "앱 아이콘 3종 시안을 만들어 주세요"]) assert.equal(otherOutputs(text).length, 1, text);
  for (const text of ["아이콘 버튼 정렬을 고쳐 주세요", "아이콘을 더 크게 만들어 주세요", "로고를 왼쪽으로 옮긴 화면을 만들어 주세요", "아이콘 파일은 만들지 마세요", "새 아이콘을 만들지 말고 문구만 고쳐 주세요", "앱 아이콘이 보이는 연결 화면 시안을 만들어 주세요", "하단 탭 아이콘을 만들어 주세요", "이미지 업로드 화면을 만들어 주세요", "PNG 내보내기 버튼을 만들어 주세요", "그림 없이 만들어 주세요", "프로필 이미지를 바꾸는 화면을 만들어 주세요", "3D 느낌이 나는 카드로 만들어 주세요", "Put the app icon in the header"]) assert.deepEqual(otherOutputs(text), [], text);
});

test("산출물: 버려진 파일과 만들었다고만 적은 파일은 수정 뒤에도 남은 결함이다", async () => {
  const icon = "<svg/>";
  const dropped = await go(fakeAi({ ...good, files: { "icon.svg": icon, "mail.png": "x" } }, pass));
  assert.deepEqual([dropped.run.result, dropped.step("produce").files_dropped, dropped.run.revisions], ["DELIVERED_WITH_LIMITS", [{ file: "icon.svg", bytes: 6 }, { file: "mail.png", bytes: 1 }], 0]);
  assert.match(spawnSync(process.execPath, [cli, "status", dropped.runDir], { encoding: "utf8" }).stdout, /남은 결함: 산출물 받지 않은 파일 icon\.svg/);
  const boast = await go(fakeAi({ ...good, output: "icon.svg를 만들었습니다" }, pass));
  assert.deepEqual([boast.run.result, deliverableAreas(boast.run)], ["DELIVERED_WITH_LIMITS", ["없는 파일"]]);
  const plain = await go(fakeAi({ ...good, output: "logo.svg 자리를 유지함. icon.svg는 만들지 않았습니다" }, pass));
  assert.equal(plain.run.result, "DELIVERED");
  // 다른 결함 때문에 고친 다음 판에서 AI가 조용해도 사라지지 않는다. 실행기가 넣어 준 이미지는 버려진 파일로 세지 않는다.
  const revised = await go(fakeAi({ html: html("<!--fake-over=1-->"), files: { "icon.svg": icon } }, pass, good, pass));
  assert.deepEqual([revised.run.final_version, revised.run.result, revised.step("revise").files_dropped, deliverableAreas(revised.run)], [2, "DELIVERED_WITH_LIMITS", [], ["받지 않은 파일"]]);
  assert.deepEqual(fakeVerify(revised.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED_WITH_LIMITS" });
  assert.equal(forge(revised.runDir, run => { run.open_defects = []; run.result = "DELIVERED"; }).status, "INVALIDATED");
});

test("산출물: 비었거나 끊긴 파일, 다른 판의 증거, 검증 뒤 바뀐 파일은 완료가 아니다", async () => {
  for (const broken of ["", "<html>끊긴"]) assert.equal((await go(fakeAi({ html: broken }, { html: broken }))).run.result, "FAILED");
  const done = () => go(fakeAi({ html: html("<!--fake-over=1-->") }, pass, good, pass));
  const other = "0".repeat(64);
  for (const [edit, reason] of [
    [(run, step) => { step("evaluate").in = run.steps.find(item => item.id === "evaluate").in.map(() => other); }, "evaluation_not_of_this_version"],
    [(run, step) => { step("evaluate").out = run.steps.find(item => item.id === "evaluate").out; }, "evaluation_not_of_this_version"],
    [(run, step) => { step("render").in = run.steps.find(item => item.id === "render").in; }, "deliverable_not_the_checked_file:index.html"],
    [(run, step) => { step("deliver").delivered[0].sha256 = other; }, "delivery_record_changed"],
    [(run, step) => { delete step("deliver").delivered; }, "result_mismatch"],
    [(run, step) => { step("evaluate").gates.G1 = "FAIL"; }, "evaluation_changed"],
    [run => { run.deliverables = []; }, "deliverables_missing"],
  ]) {
    const r = await done();
    assert.deepEqual(fakeVerify(r.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED" });
    const checked = forge(r.runDir, edit);
    assert.equal(checked.status, "INVALIDATED");
    assert.ok(checked.reasons.includes(reason), `${reason}: ${checked.reasons}`);
  }
  const late = await done();
  fs.writeFileSync(path.join(late.runDir, "versions/v2/index.html"), "<html>끊긴");
  const reasons = forge(late.runDir, () => {}).reasons;
  assert.ok(reasons.includes("deliverable_damaged:index.html") && reasons.includes("deliverable_not_the_checked_file:index.html"));
  // 이 목록이 없던 이전 기록은 그대로다.
  const old = await go(fakeAi(good, pass));
  assert.equal(forge(old.runDir, (run, step) => { delete run.deliverables; delete run.request_outputs; delete step("deliver").delivered; delete step("produce").files_dropped; delete step("produce").files_claimed_absent; }).status, "INCOMPLETE");
});

test("산출물: 전달 단계가 확인하지 않은 파일이 있으면 판정 함수가 완료를 주지 않는다", () => {
  const steps = ["context", "knowledge", "produce", "render", "checks", "evaluate", "deliver"].map(id => ({ id, version: 1, status: "PASS" }));
  const decide = (deliverables, delivered) => decideResult({ steps: steps.map(step => (step.id === "deliver" ? { ...step, delivered } : step)), finalVersion: 1, openDefects: [], halt: null, deliverables });
  assert.deepEqual([decide(["index.html"], [{ file: "index.html" }]), decide(["index.html"], []), decide(["index.html"]), decide([], [])], ["DELIVERED", "INCOMPLETE", "INCOMPLETE", "INCOMPLETE"]);
});

// ---- 5차 재현(M3): 다른 결함으로 수정이 시작돼도 수정 요청에 확인 필요 항목과 "모름" 알림이 없다 ----
test("5차 M3(가)(나): 다른 FAIL로 수정이 시작돼도 요청문에 확인하지 못한 필수 항목과 모름 알림이 없고, issue 알림은 있다", async () => {
  const ai = fakeAi(
    { html: html("<!--fake-over=1--><!--fake-contrast=1-->") },
    { output: { ...verdict({ notices: [{ check: "contrast", view: "m375", verdict: "unknown", reason: "UNKNOWN대비문장" }, { check: "contrast", view: "d1440", verdict: "issue", reason: "ISSUE대비문장" }] }), missing: [say("empty.hint", "rephrased", "없는 인용"), say("sort", "rephrased", "없는 인용")] } },
    { html: html(full) },
    says(),
  );
  await need(ai);
  const prompt = ai.calls[2].prompt;
  assert.ok(!prompt.includes("<확인하지 못한 필수 항목>"), "(가) 확인하지 못한 필수 항목이 요청문에 있으면 안 된다");
  assert.ok(!prompt.includes("UNKNOWN대비문장"), "(나) 모름 알림이 요청문에 있으면 안 된다");
  assert.ok(prompt.includes("ISSUE대비문장"), "issue 알림은 요청문에 있어야 한다");
});

test("5차 ⑦: 확인 필요 항목과 모름 알림은 '남은 결함'과 섞이지 않고 '확인 필요:'로 보인다", async () => {
  const ai = fakeAi({ html: html() }, { output: { ...verdict({ notices: [{ check: "contrast", view: "m375", verdict: "unknown", reason: "UNKNOWN대비문장" }] }), missing: [] } }, says());
  const r = await need(ai);
  const out = statusOf(r);
  assert.match(out, /확인 필요: .*UNKNOWN대비문장/);
  assert.ok(!out.split("\n").some(line => line.includes("남은 결함") && line.includes("UNKNOWN대비문장")), "모름 알림이 남은 결함 줄에 섞이면 안 된다");
});

// ---- 6차 N2: 수정 요청에 넣을 것은 확인된 것뿐이다 ----
test("6차 N2: 수정 요청에 넣는 것은 판정 FAIL과 issue 답 알림뿐이고, unknown·답 없음·모르는 값은 빠진다", () => {
  assert.equal(askedToFix({ status: "FAIL", id: "G3" }), true, "판정 FAIL");
  assert.equal(askedToFix({ id: "notice", status: "NOTICE", answer: "issue" }), true, "issue 답");
  assert.equal(askedToFix({ id: "notice", status: "NOTICE", answer: "unknown", unsure: true }), false, "unknown 답");
  assert.equal(askedToFix({ id: "notice", status: "NOTICE" }), false, "답 없음");
  assert.equal(askedToFix({ id: "notice", status: "NOTICE", answer: "maybe" }), false, "모르는 값");
});
