#!/usr/bin/env node
// RPL-616: 제작 판단 지식과 승인 화면 그림 선택 시험. 모델·네트워크를 쓰지 않는다. 가짜 저장소와 가짜 그림만 쓴다.
import { expectedStatus, fakeVerify } from "./fixtures/design-agent/kit.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { addDelivered, BlockedError, collectContext, collectKnowledge, createSourceReader, craftBlock, craftPlan, loadConfig, readCraft, CRAFT_CHAR_LIMIT, CRAFT_TITLES, caseTextRanges } from "./design-agent/context.mjs";
import { CASE_HEAD, caseRow, fakeAi, go, good, git, html, mustAt, pass, REQUEST, world } from "./fixtures/design-agent/kit.mjs";
import { referenceUseValid, verifyRun } from "./design-agent/evidence.mjs";

const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
/** 최소 PNG 머리: 서명, IHDR 길이, 이름, 폭, 높이. 뒤에 extra 바이트를 붙일 수 있다. */
const png = (width = 375, height = 812, extra = 0) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), u32(13), Buffer.from("IHDR"), u32(width), u32(height), Buffer.alloc(extra)]);
const ASSET_HEAD = "| 파일 | sha256 | 화면 폭 | 데이터 | 구분 | AI 전달 |\n|---|---|---|---|---|---|\n";
const row = (file, bytes, over = {}) => `| ${file} | ${over.sha ?? sha(bytes)} | ${over.width ?? 375} | ${over.data ?? "가상"} | ${over.kind ?? "내부 승인"} | ${over.deliver ?? "허용"} |\n`;
/** 열 이름 줄이 없으면 정상 머리글을 붙인다. 머리글을 직접 적은 경우(형식 시험)는 그대로 쓴다. */
const caseText = (table, body = "사례 본문 글입니다.") => `# 빈 상태 사례\n\n${body}\n\n## 화면 자료\n${table.startsWith("| 파일") ? table : ASSET_HEAD + table}\n## 다음 절\n뒤 글\n`;

/** 가짜 디자인 저장소에 사례 색인과 사례·그림을 넣고 커밋한다. files의 값이 {link}이면 심볼릭 링크다. */
function caseWorld({ index = `${caseRow("pick", "빈 상태", "샘플", "주문화면")}`, files = {}, mutate } = {}) {
  const w = world({ mutate: (config, repos) => { if (mutate) mutate(config, repos); } });
  const dir = path.join(w.design, "docs/cases");
  fs.writeFileSync(path.join(dir, "README.md"), CASE_HEAD + index);
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (body && typeof body === "object" && "link" in body) fs.symlinkSync(body.link, file);
    else fs.writeFileSync(file, body);
  }
  git(w.design, "add", "-A");
  git(w.design, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "cases", "--no-verify");
  return w;
}

/** 사례 색인을 읽어 지식과 그림 선택을 한 번에 돌린다. AI는 부르지 않는다. */
function knowledgeOf(w, { request = REQUEST, screenId = "list" } = {}) {
  const config = loadConfig(w.configPath);
  const reader = createSourceReader(config);
  const context = collectContext({ config, reader, productId: "sample", screenId, request });
  const knowledge = collectKnowledge({ config, context, request });
  return { config, context, knowledge, refs: context.references };
}
const withMax = max => (config => { config.caseImages = { maxPerCall: max }; });
const PART = `${REQUEST}\n요청 유형: 부분 수정`;

test("화면 자료: 정상 그림 한 장이 ref-1.png로 전달되고 글에서는 표가 빠진다", () => {
  const good = png(375, 812, 16);
  const w = caseWorld({ files: { "pick.md": caseText(row("assets/pick/a.png", good)), "assets/pick/a.png": good } });
  const { refs, context } = knowledgeOf(w);
  assert.equal(refs.delivered.length, 1);
  assert.equal(refs.delivered[0].name, "ref-1.png");
  assert.equal(refs.delivered[0].sha256, sha(good));
  assert.ok(refs.delivered[0].bytes.equals(good));
  assert.equal(refs.unavailable.length, 0);
  const text = context.bundle.documents().map(doc => doc.text).join("\n");
  assert.ok(text.includes("사례 본문 글입니다."), "사례 글은 그대로 넣는다");
  assert.ok(!text.includes("## 화면 자료") && !text.includes("assets/pick/a.png"), "화면 자료 표는 요청문 글에서 뺀다");
  assert.ok(context.bundle.documents().every(doc => !/\.png$/.test(doc.label)), "그림은 글 자료에 섞지 않는다");
});

test("화면 자료: 기본 상한은 2장이고 넘친 그림은 보류로 남는다", () => {
  const a = png(375, 812, 1), b = png(375, 812, 2), c = png(375, 812, 3);
  const table = row("assets/pick/a.png", a) + row("assets/pick/b.png", b) + row("assets/pick/c.png", c);
  const w = caseWorld({ files: { "pick.md": caseText(table), "assets/pick/a.png": a, "assets/pick/b.png": b, "assets/pick/c.png": c } });
  const { refs } = knowledgeOf(w);
  assert.deepEqual(refs.delivered.map(item => item.name), ["ref-1.png", "ref-2.png"]);
  assert.deepEqual(refs.held.map(item => item.reason), ["over_limit"]);
});

test("화면 자료: 설정 상한 0, 1, 3을 따르고 0이면 그림은 한 장도 안 준다", () => {
  const images = [png(375, 812, 1), png(375, 812, 2), png(375, 812, 3)];
  const table = images.map((bytes, index) => row(`assets/pick/${index}.png`, bytes)).join("");
  const files = { "pick.md": caseText(table), ...Object.fromEntries(images.map((bytes, index) => [`assets/pick/${index}.png`, bytes])) };
  assert.equal(knowledgeOf(caseWorld({ files, mutate: withMax(0) })).refs.delivered.length, 0);
  assert.equal(knowledgeOf(caseWorld({ files, mutate: withMax(1) })).refs.delivered.length, 1);
  assert.equal(knowledgeOf(caseWorld({ files, mutate: withMax(3) })).refs.delivered.length, 3);
});

test("화면 자료: 설정값이 잘못되면 멈춘다(음수, 문자, 소수)", () => {
  for (const bad of [-1, "2", 1.5]) {
    const w = caseWorld({ mutate: config => { config.caseImages = { maxPerCall: bad }; } });
    assert.throws(() => knowledgeOf(w), error => error instanceof BlockedError && error.code === "config_invalid");
  }
});

test("화면 자료: 막히는 이유는 각각 reference_unavailable 사유로 남고 글은 그대로 간다", async () => {
  const cases = [
    ["파일 없음", row("assets/pick/none.png", png()), {}, "missing_or_not_regular_file"],
    ["해시 불일치", row("assets/pick/a.png", png(), { sha: "0".repeat(64) }), { "assets/pick/a.png": png() }, "sha256_mismatch"],
    ["PNG 아님", row("assets/pick/a.png", Buffer.from("text")), { "assets/pick/a.png": Buffer.from("text") }, "not_png"],
    ["1MB 초과", row("assets/pick/a.png", png(375, 812, 1024 * 1024)), { "assets/pick/a.png": png(375, 812, 1024 * 1024) }, "too_large_bytes"],
    ["긴 변 초과", row("assets/pick/a.png", png(2577, 100)), { "assets/pick/a.png": png(2577, 100) }, "too_large_edge"],
    ["심볼릭 링크", row("assets/pick/a.png", png()), { "assets/pick/a.png": { link: "/etc/hostname" } }, "missing_or_not_regular_file"],
  ];
  for (const [name, table, extra, reason] of cases) {
    const w = caseWorld({ files: { "pick.md": caseText(table), ...extra } });
    const { refs, context } = knowledgeOf(w);
    assert.equal(refs.delivered.length, 0, name);
    assert.deepEqual(refs.unavailable.map(item => item.reason), [reason], name);
    assert.ok(context.bundle.documents().some(doc => doc.text.includes("사례 본문 글입니다.")), `${name}: 글은 그대로 넣는다`);
  }
});

test("화면 자료: 경로 탈출·절대 경로·URL은 거절하고 그림을 읽지 않는다", () => {
  for (const file of ["../secret.png", "/etc/x.png", "https://example.invalid/a.png", "assets/pick/../../x.png"]) {
    const w = caseWorld({ files: { "pick.md": caseText(row(file, png())) } });
    const { refs } = knowledgeOf(w);
    assert.equal(refs.delivered.length, 0, file);
    assert.deepEqual(refs.unavailable.map(item => item.reason), ["path_invalid"], file);
  }
});

test("화면 자료: 구분·AI 전달·데이터 칸이 허용 값이 아니면 그림을 주지 않는다", () => {
  const bytes = png();
  const cases = [[{ kind: "외부 참고" }, "not_allowed:구분"], [{ deliver: "불가" }, "not_allowed:AI 전달"], [{ data: "실제" }, "not_allowed:데이터"]];
  for (const [over, reason] of cases) {
    const w = caseWorld({ files: { "pick.md": caseText(row("assets/pick/a.png", bytes, over)), "assets/pick/a.png": bytes } });
    const { refs } = knowledgeOf(w);
    assert.equal(refs.delivered.length, 0);
    assert.deepEqual(refs.unavailable.map(item => item.reason), [reason]);
  }
});

test("화면 자료: 열 이름·순서가 다르면 표 형식 사유를 남기고, 깨진 행은 행 사유를 남긴다", () => {
  const bytes = png();
  const wrongHead = caseText(`| 파일 | 해시 | 화면 폭 | 데이터 | 구분 | AI 전달 |\n|---|---|---|---|---|---|\n${row("assets/pick/a.png", bytes)}`);
  const w1 = caseWorld({ files: { "pick.md": wrongHead, "assets/pick/a.png": bytes } });
  assert.deepEqual(knowledgeOf(w1).refs.unavailable.map(item => item.reason), ["table_format"]);
  const broken = caseText(`${ASSET_HEAD}| assets/pick/a.png | ${sha(bytes)} |\n${row("assets/pick/a.png", bytes)}`);
  const w2 = caseWorld({ files: { "pick.md": broken, "assets/pick/a.png": bytes } });
  assert.deepEqual(knowledgeOf(w2).refs.unavailable.map(item => item.reason), ["row_broken"]);
});

test("화면 자료: 나온 화면이 없거나 이번 화면이거나 다른 제품이거나 채택이 아니면 그림이 없다", () => {
  const bytes = png();
  const table = caseText(row("assets/pick/a.png", bytes));
  const noScreen = caseWorld({ index: caseRow("pick", "빈 상태", "샘플", ""), files: { "pick.md": table, "assets/pick/a.png": bytes } });
  const unknown = knowledgeOf(noScreen).refs;
  assert.equal(unknown.delivered.length, 0);
  assert.deepEqual(unknown.skipped.map(item => item.reason), ["screen_unknown"]);

  const sameScreen = caseWorld({ index: caseRow("pick", "빈 상태", "샘플", "list"), files: { "pick.md": table, "assets/pick/a.png": bytes } });
  assert.equal(knowledgeOf(sameScreen).refs.delivered.length, 0);

  const otherProduct = caseWorld({ index: caseRow("pick", "빈 상태", "다른앱", "주문화면"), files: { "pick.md": table, "assets/pick/a.png": bytes } });
  assert.equal(knowledgeOf(otherProduct).refs.delivered.length, 0);

  const notAdopted = caseWorld({ index: `| [pick.md](pick.md) | 참고 자료 | 빈 상태 | 샘플 | 확인 | 주문화면 |\n`, files: { "pick.md": table, "assets/pick/a.png": bytes } });
  const refs = knowledgeOf(notAdopted).refs;
  assert.equal(refs.delivered.length, 0);
  assert.deepEqual(refs.skipped.map(item => item.reason), ["not_adopted"], "빠진 이유를 기록으로 남긴다");
});

test("화면 자료: 부분 수정은 그림이 없고, blind에서는 나온 화면을 모르는 사례만 뺀다", () => {
  const bytes = png();
  const files = { "pick.md": caseText(row("assets/pick/a.png", bytes)), "assets/pick/a.png": bytes };
  const partial = knowledgeOf(caseWorld({ files }), { request: PART }).refs;
  assert.equal(partial.delivered.length, 0);
  assert.deepEqual(partial.skipped.map(item => item.reason), ["partial"]);
  const blindOn = mutate => config => { config.products.sample.screens.list.blindTest = true; if (mutate) mutate(config); };
  const known = knowledgeOf(caseWorld({ files, mutate: blindOn() })).refs;
  assert.equal(known.delivered.length, 1, "나온 화면이 다른 승인 사례는 blind에서도 그림을 준다");
  const unknown = { "pick.md": caseText(row("assets/pick/a.png", bytes)), "assets/pick/a.png": bytes };
  const hidden = knowledgeOf(caseWorld({ files: unknown, index: caseRow("pick", "빈 상태", "샘플", ""), mutate: blindOn() })).refs;
  assert.equal(hidden.delivered.length, 0, "나온 화면을 모르는 사례는 blind에서 그림을 주지 않는다");
});

test("화면 자료: 표가 없는 기존 사례는 그림 기록이 없고 글은 이전과 같다", () => {
  const plain = "# 빈 상태 사례\n\n사례 본문 글입니다.\n";
  const w = caseWorld({ files: { "pick.md": plain } });
  const { refs, context } = knowledgeOf(w);
  assert.equal(refs.delivered.length, 0);
  assert.equal(refs.unavailable.length, 0);
  assert.equal(refs.skipped.length, 0);
  assert.ok(context.bundle.documents().some(doc => doc.text === plain), "표가 없으면 글 전체를 그대로 넣는다");
  assert.equal(caseTextRanges(plain), null);
});

test("화면 자료: 같은 입력을 두 번 돌리면 같은 그림과 같은 사유가 나온다", () => {
  const bytes = png(), bad = png(375, 812, 5);
  const table = row("assets/pick/a.png", bytes) + row("assets/pick/b.png", bad, { sha: "f".repeat(64) });
  const files = { "pick.md": caseText(table), "assets/pick/a.png": bytes, "assets/pick/b.png": bad };
  const digest = refs => JSON.stringify({ d: refs.delivered.map(({ name, sha256, case: item }) => [name, sha256, item]), u: refs.unavailable });
  const w = caseWorld({ files });
  // 같은 입력을 두 번 읽은 결과가 같고, 실제로 그림이 실린다는 것을 함께 확인한다(같은 객체를 비교하던 항상 참인 단언을 고침).
  const first = digest(knowledgeOf(w).refs), second = digest(knowledgeOf(caseWorld({ files })).refs);
  assert.equal(first, second);
  assert.ok(knowledgeOf(caseWorld({ files })).refs.delivered.length > 0, "정상 그림이 실린다");
});

test("전문 지식: 작업 종류별 절이 맞게 고르고 부분 수정은 0건", () => {
  assert.deepEqual(craftPlan({ mode: "produce", requestType: "redesign" }).keys, ["common", "hierarchy", "finish", "finishLate", "trim"]);
  assert.ok(craftPlan({ mode: "produce", requestType: "redesign", motion: true }).keys.includes("motion"));
  assert.deepEqual(craftPlan({ mode: "revise", requestType: "redesign", goal: true }).keys, ["fix", "finishLate"]);
  assert.deepEqual(craftPlan({ mode: "revise", requestType: "redesign", goal: false }).keys, []);
  assert.deepEqual(craftPlan({ mode: "revise", requestType: "partial", goal: true, motion: true }).keys, []);
  assert.deepEqual(craftPlan({ mode: "produce", requestType: "partial", motion: true }).keys, []);
});

test("전문 지식: 어떤 조합이든 블록은 1,800자를 넘지 않고, 절 이름은 파일과 맞는다", () => {
  const file = readCraft();
  assert.equal(file.status, "PASS", file.reason);
  for (const name of Object.values(CRAFT_TITLES)) assert.ok(file.sections.has(name), name);
  for (const mode of ["produce", "revise"]) for (const requestType of ["redesign", "partial"]) for (const motion of [false, true]) for (const goal of [false, true]) {
    const plan = craftPlan({ mode, requestType, motion, goal });
    const block = craftBlock({ mode, plan, file });
    assert.ok(block.length <= CRAFT_CHAR_LIMIT, `${mode}/${requestType}/${motion}/${goal}: ${block.length}`);
  }
});

test("전문 지식: 평가 입력에는 넣지 않는다(지식은 문서 자료로 섞이지 않는다)", () => {
  const w = caseWorld();
  const { context } = knowledgeOf(w);
  assert.ok(context.bundle.documents().every(doc => !doc.label.includes("craft.md")));
});

// ---- 가짜 AI 전체 흐름: 지식과 그림이 제작 요청문에 들어가고, 평가에는 들어가지 않는다 ----

const flowCase = (over = {}) => caseWorld({ files: { "pick.md": caseText(row("assets/pick/a.png", over.bytes ?? png(375, 812, 7), over.row ?? {})), "assets/pick/a.png": over.bytes ?? png(375, 812, 7) }, ...over.world });
const PART_REQUEST = `${REQUEST}\n요청 유형: 부분 수정`;

test("흐름: 제작 요청문에 지식과 그림 안내가 들어가고, 그림은 ref-1.png로 주며, 평가 요청문에는 없다", async () => {
  const ai = fakeAi(good, pass), r = await go(ai, { w: flowCase() });
  const make = ai.calls[0], judge = ai.calls[1];
  assert.ok(make.prompt.includes("<전문 제작 판단>") && make.prompt.includes("<참고 화면>") && make.prompt.includes("ref-1.png"));
  assert.ok(make.seen.includes("ref-1.png"), "그림이 작업 폴더에 있다");
  assert.ok(!judge.prompt.includes("<전문 제작 판단>") && !judge.prompt.includes("<참고 화면>"), "평가 요청문에는 지식도 안내도 없다");
  assert.ok(!(judge.seen ?? []).includes("ref-1.png"), "평가 작업 폴더에는 그림이 없다");
  assert.equal(r.run.references.delivered.length, 1);
  assert.equal(r.run.reference_use[0].images[0].delivered, true);
  assert.ok(r.run.craft.some(item => item.mode === "produce" && item.keys.includes("common")));
  assert.deepEqual(fakeVerify(r.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED" }, JSON.stringify(verifyRun(r.runDir).reasons));
});

test("흐름: 부분 수정은 지식도 그림도 넣지 않는다", async () => {
  const ai = fakeAi(good, pass), r = await go(ai, { w: flowCase(), request: PART_REQUEST });
  assert.ok(!ai.calls[0].prompt.includes("<전문 제작 판단>") && !ai.calls[0].prompt.includes("<참고 화면>"));
  assert.ok(!ai.calls[0].seen.includes("ref-1.png"));
  assert.equal(r.run.references.delivered.length, 0);
  assert.ok(r.run.craft.every(item => item.keys.length === 0));
});

test("흐름: 그림 해시가 다르면 빼고 이유를 남기며, 조용히 성공으로 두지 않는다", async () => {
  const bytes = png(375, 812, 7);
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w: flowCase({ bytes, row: { sha: "0".repeat(64) } }) });
  assert.ok(!ai.calls[0].seen.includes("ref-1.png"));
  assert.deepEqual(r.run.references.unavailable.map(item => item.reason), ["sha256_mismatch"]);
  assert.notEqual(r.run.result, "BLOCKED", "그림만 빠지고 실행은 계속된다");
});

test("흐름: 그림을 열었는지는 실제 기록만 본다(기록 없음은 unknown, 안 열었으면 not_read)", async () => {
  const unknown = await go(fakeAi({ ...good, result: { readFiles: null } }, pass), { w: flowCase() });
  assert.equal(unknown.run.reference_use[0].images[0].read, "unknown");
  const notRead = await go(fakeAi({ ...good, result: { readFiles: [] } }, pass), { w: flowCase() });
  assert.equal(notRead.run.reference_use[0].images[0].read, "not_read");
  assert.notEqual(notRead.run.result, "BLOCKED", "안 열어도 실행 실패가 아니다");
});

test("흐름: 미노출 시험에서 나온 화면을 모르는 사례의 글은 제작 요청문에 들어가지 않는다", async () => {
  const w = caseWorld({
    index: caseRow("hidden", "빈 상태", "샘플", ""),
    files: { "hidden.md": "# 숨김\n\n숨긴답안-9001 본문\n" },
    mutate: config => { config.products.sample.screens.list.blindTest = true; },
  });
  const ai = fakeAi(good, pass);
  await go(ai, { w });
  assert.ok(!ai.calls[0].prompt.includes("숨긴답안-9001"), "답안 글이 제작 요청문에 없다");
});

test("흐름: 같은 입력이면 제작·평가 요청문이 글자 하나까지 같다", async () => {
  const w = flowCase();
  const first = fakeAi(good, pass), second = fakeAi(good, pass);
  await go(first, { w });
  await go(second, { w });
  assert.equal(first.calls[0].prompt, second.calls[0].prompt);
  assert.equal(first.calls[1].prompt, second.calls[1].prompt);
});

// ---- 그림 이름: 실행 전체에서 ref-1.png부터 이어 붙이고, 같은 이름은 덮어쓰지 않는다 ----

/** 사례 두 건(각각 그림 목록)을 가진 저장소. */
function twoCases(rowsA, rowsB) {
  const make = (name, rows) => {
    const files = {};
    let table = "";
    rows.forEach((bytes, index) => { const file = `assets/${name}/${index}.png`; table += row(file, bytes); files[file] = bytes; });
    return { [`${name}.md`]: caseText(table, `사례 ${name} 본문`), ...files };
  };
  return caseWorld({
    index: caseRow("pickA", "빈 상태", "샘플", "주문화면") + caseRow("pickB", "빈 상태", "샘플", "주문화면"),
    files: { ...make("pickA", rowsA), ...make("pickB", rowsB) },
  });
}
/** 제작 호출이 받은 작업 폴더의 그림 이름과 해시. 실행 뒤에는 폴더가 없어지므로 호출 안에서 읽는다. */
const pngsIn = dir => fs.readdirSync(dir).filter(name => name.endsWith(".png")).sort().map(name => `${name}:${sha(fs.readFileSync(path.join(dir, name)))}`);
/** 가짜 AI 답 하나를 감싸 호출 때 작업 폴더의 그림을 기록한다. */
const recording = (log, answer) => request => { log.push(pngsIn(request.workDir)); return answer; };

test("그림 이름: 두 사례에서 한 장씩 받으면 ref-1.png, ref-2.png로 따로 놓고 둘 다 전달한다", async () => {
  const a = png(375, 812, 1), b = png(375, 812, 2), log = [];
  const ai = fakeAi(recording(log, good), pass);
  const r = await go(ai, { w: twoCases([a], [b]) });
  assert.deepEqual(r.run.references.delivered.map(item => item.name), ["ref-1.png", "ref-2.png"]);
  assert.deepEqual(log[0], [`ref-1.png:${sha(a)}`, `ref-2.png:${sha(b)}`], "작업 폴더에 두 그림이 모두, 각자 해시대로 있다");
});

test("그림 이름: 상한 4(설정)에서 두 사례에 두 장씩이면 네 장이 모두 다른 이름과 해시로 간다", async () => {
  const images = [png(375, 812, 1), png(375, 812, 2), png(375, 812, 3), png(375, 812, 4)], log = [];
  const w = caseWorld({
    index: caseRow("pickA", "빈 상태", "샘플", "주문화면") + caseRow("pickB", "빈 상태", "샘플", "주문화면"),
    files: {
      "pickA.md": caseText(row("assets/pickA/0.png", images[0]) + row("assets/pickA/1.png", images[1]), "A"), "assets/pickA/0.png": images[0], "assets/pickA/1.png": images[1],
      "pickB.md": caseText(row("assets/pickB/0.png", images[2]) + row("assets/pickB/1.png", images[3]), "B"), "assets/pickB/0.png": images[2], "assets/pickB/1.png": images[3],
    },
    mutate: withMax(4),
  });
  const ai = fakeAi(recording(log, good), pass);
  const r = await go(ai, { w });
  assert.deepEqual(r.run.references.delivered.map(item => item.name), ["ref-1.png", "ref-2.png", "ref-3.png", "ref-4.png"]);
  assert.deepEqual(log[0], images.map((bytes, index) => `ref-${index + 1}.png:${sha(bytes)}`));
});

test("그림 이름: 수정 호출에도 같은 그림이 같은 이름과 해시로 간다", async () => {
  const a = png(375, 812, 1), b = png(375, 812, 2), log = [];
  const ai = fakeAi(recording(log, good), mustAt("m375.png"), recording(log, { html: html("2") }), pass);
  const r = await go(ai, { w: twoCases([a], [b]) });
  assert.equal(ai.calls.length, 4, "제작, 평가, 수정, 재평가");
  const expected = [`ref-1.png:${sha(a)}`, `ref-2.png:${sha(b)}`];
  // 수정 작업 폴더에는 결함 그림(m375.png)도 함께 있으므로 참고 그림(ref-)만 비교한다.
  const refsOnly = list => list.filter(item => item.startsWith("ref-"));
  assert.deepEqual(refsOnly(log[0]), expected, "제작");
  assert.deepEqual(refsOnly(log[1]), expected, "수정");
  assert.ok(r.run.reference_use.every(use => use.images.every(item => item.delivered === true)));
});

test("그림 이름: 이미 있는 이름과 겹치면 멈춘다", () => {
  // 다음 이름은 목록 길이로 정하므로, 목록이 이미 같은 이름을 가진 경우에만 겹친다.
  const taken = { delivered: [{ name: "ref-2.png" }] };
  assert.throws(() => addDelivered(taken, { bytes: Buffer.alloc(1), sha256: "a", case: "x.md", path: "p" }), error => error instanceof BlockedError && error.code === "reference_name_collision");
  const fresh = { delivered: [] };
  addDelivered(fresh, { bytes: Buffer.alloc(1), sha256: "a", case: "x.md", path: "p" });
  assert.deepEqual(fresh.delivered.map(item => item.name), ["ref-1.png"]);
});

test("그림 기록: 전달 항목에 폭·높이·바이트 수를 남긴다", async () => {
  const bytes = png(375, 812, 9), ai = fakeAi(good, pass);
  const r = await go(ai, { w: flowCase({ bytes }) });
  assert.deepEqual(r.run.references.delivered.map(item => [item.width, item.height, item.bytes]), [[375, 812, bytes.length]]);
});

test("그림 기록: 상한 때문에 빠진 다른 사례의 그림도 이유와 함께 보류로 남는다", async () => {
  const w = twoCases([png(375, 812, 1)], [png(375, 812, 2)]);
  const ai = fakeAi(good, pass);
  const r = await go(ai, { w });
  assert.equal(r.run.references.delivered.length, 2);
  const capped = caseWorld({
    index: caseRow("pickA", "빈 상태", "샘플", "주문화면") + caseRow("pickB", "빈 상태", "샘플", "주문화면"),
    files: { "pickA.md": caseText(row("assets/pickA/0.png", png(375, 812, 1)), "A"), "assets/pickA/0.png": png(375, 812, 1), "pickB.md": caseText(row("assets/pickB/0.png", png(375, 812, 2)), "B"), "assets/pickB/0.png": png(375, 812, 2) },
    mutate: withMax(1),
  });
  const r2 = await go(fakeAi(good, pass), { w: capped });
  assert.equal(r2.run.references.delivered.length, 1);
  assert.deepEqual(r2.run.references.held.map(item => [item.case, item.reason]), [["pickB.md", "over_limit"]]);
});

test("열람 기록: 전달하지 않은 이름을 읽었다고 적은 기록은 깨진 것으로 본다", () => {
  const good1 = { references: { delivered: [{ name: "ref-1.png" }] }, reference_use: [{ step: "produce", version: 1, images: [{ name: "ref-1.png", delivered: true, read: "read" }] }] };
  assert.equal(referenceUseValid(good1), true);
  const wrong = { references: { delivered: [{ name: "ref-1.png" }] }, reference_use: [{ step: "produce", version: 1, images: [{ name: "ref-2.png", delivered: true, read: "read" }] }] };
  assert.equal(referenceUseValid(wrong), false);
  assert.equal(referenceUseValid({ references: { delivered: [] }, reference_use: [] }), true);
});

// ---- 소개 화면 제작 절: 제작에서만 더하고, 상한을 넘으면 덜 필요한 마감 절 하나와 바꾼다. 상한은 올리지 않는다. ----
test("소개 화면 제작 절: 제작에만 더하고 상한을 넘으면 finishLate와 바꾸며 상한은 그대로다", () => {
  const file = readCraft();
  assert.equal(file.status, "PASS");
  assert.equal(CRAFT_CHAR_LIMIT, 1800, "상한은 올리지 않는다");
  assert.equal(CRAFT_TITLES.intro, "소개 화면");
  const section = file.sections.get("소개 화면");
  assert.equal(section.split("\n").filter(line => line.startsWith("- ")).length, 5, "짧은 질문 다섯 개");
  assert.ok(!/반드시|정답|이렇게 만들어/.test(section), "정답 모양을 강요하는 문장 금지");
  const plain = craftPlan({ mode: "produce", requestType: "redesign", file });
  assert.ok(!plain.keys.includes("intro") && plain.replaced === null, "소개 화면이 아니면 더하지 않는다");
  const intro = craftPlan({ mode: "produce", requestType: "redesign", intro: true, file });
  assert.deepEqual(intro.keys, ["common", "hierarchy", "finish", "finishLate", "intro", "trim"]);
  assert.equal(intro.replaced, null);
  const tight = craftPlan({ mode: "produce", requestType: "redesign", motion: true, intro: true, file });
  assert.ok(tight.keys.includes("intro") && !tight.keys.includes("finishLate"), "상한을 넘으면 마감 절 하나와 바꾼다");
  assert.equal(tight.replaced, "finishLate");
  assert.ok(craftBlock({ plan: tight, file }).length <= CRAFT_CHAR_LIMIT);
  assert.deepEqual(craftPlan({ mode: "revise", requestType: "redesign", goal: true, intro: true, file }).keys, ["fix", "finishLate"], "수정에는 더하지 않는다");
  assert.deepEqual(craftPlan({ mode: "produce", requestType: "partial", intro: true, file }).keys, [], "부분 수정은 빈 목록");
});
