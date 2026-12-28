#!/usr/bin/env node
// RPL-616 Lane B: 필수 링크 목적지·화면 제목 계약 시험. 측정 도구는 가짜 도구를 쓰고, 모델·브라우저·네트워크를 쓰지 않는다.
import assert from "node:assert/strict";
import { test } from "node:test";
import { contractChecks } from "./design-agent/measure.mjs";
import { verifyRun } from "./design-agent/evidence.mjs";
import { choiceLine, keptLine, openLine } from "./design-agent/human.mjs";
import { claimed, fakeAi, go, goal, html, HINT, pass, says, SORT, verdict, world } from "./fixtures/design-agent/kit.mjs";

const LINK = "주문 내역 보기", TITLE = "불러오지 못했어요";
function linkWorld(items) {
  return world({
    files: { "copy.ts": `hint: '${HINT}'\nsort: '${SORT}'\nlink: '${LINK}'\ntitle: '${TITLE}'\n` },
    mutate: (config, { product }) => {
      const source = { repo: product, path: "copy.ts" };
      config.products.sample.screens.list.required = items(source).map(item => ({ source, ...item }));
    },
  });
}
const orders = [{ id: "link.orders", state: "default", kind: "action", text: LINK, href: "/orders" }];
const titled = [{ id: "title.error", state: "error", kind: "text", text: TITLE, role: "title" }];

test("링크 목적지: 원문 주소와 다르면 결함이고 기대 주소와 실제 주소를 함께 적는다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/orders/old">${LINK}</a>`), says());
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.equal(r.step("checks").status, "FAIL");
  assert.ok(ai.calls[1].prompt.includes("[기계 검사 contract-link]") && ai.calls[1].prompt.includes("기대 /orders, 실제 /orders/old"));
});

test("링크 목적지: 같은 이름 링크가 둘이고 적은 목적지가 있으면 나머지는 결함이 아니라 한계로 남는다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/orders">${LINK}</a><a href="/other">${LINK}</a>`), pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.ok(!ai.calls.some(call => String(call.prompt ?? "").includes("[기계 검사 contract-link]")));
  assert.ok(r.run.open_defects.some(item => item.reason.includes("link-extra") && item.reason.includes("/other")));
});

test("링크 목적지: 끝 슬래시 하나만 다르면 같은 것으로 보고, 그 밖은 글자 그대로 비교한다", () => {
  const view = { id: "v", visibleLinks: [{ name: LINK, href: "/orders/" }] };
  assert.deepEqual(contractChecks(view, [{ id: "a", text: LINK, href: "/orders" }], "default").defects, []);
  assert.equal(contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "/Orders" }] }, [{ id: "a", text: LINK, href: "/orders" }], "default").defects.length, 1);
});

test("화면 제목: 실패 화면의 제목만 다르면 알림에 같은 문장이 있어도 결함이다", async () => {
  const ai = fakeAi(claimed({}, `<div role="alert">${TITLE}</div><h1>주문 목록</h1>`), says());
  const r = await go(ai, { w: linkWorld(() => titled) });
  assert.ok(ai.calls[1].prompt.includes("[기계 검사 contract-title]") && ai.calls[1].prompt.includes(`기대 "${TITLE}"`) && ai.calls[1].prompt.includes("실제 \"주문 목록\""));
});

test("화면 제목: 제목이 같으면 결함이 없다", async () => {
  const ai = fakeAi(claimed({}, `<h1>${TITLE}</h1>`), says());
  const r = await go(ai, { w: linkWorld(() => titled) });
  assert.ok(!ai.calls.some(call => call.prompt.includes("[기계 검사 contract-title]")));
});

test("확인 안 함: 옛 도구·잘린 목록·목록에 없는 이름·여러 h1·h1 없음·말줄임은 통과로 세지 않는다", () => {
  const item = { id: "a", text: LINK, href: "/orders" };
  assert.deepEqual(contractChecks({ id: "v" }, [item], "default").notRun, ["link-unmeasured:a"]);
  assert.deepEqual(contractChecks({ id: "v", visibleLinks: [], visibleLinksTruncated: true }, [item], "default").notRun, ["link-truncated:a"]);
  assert.deepEqual(contractChecks({ id: "v", visibleLinks: [{ name: "다른 링크", href: "/x" }] }, [item], "default").notRun, ["link-not-listed:a"]);
  assert.deepEqual(contractChecks({ id: "v", visibleLinks: [{ name: "주문 내역 보…", href: "/orders" }] }, [item], "default").notRun, ["link-not-listed:a"]);
  const t = { id: "t", text: TITLE, role: "title" };
  assert.deepEqual(contractChecks({ id: "v" }, [t], "error").notRun, ["title-unmeasured:t"]);
  assert.deepEqual(contractChecks({ id: "v", visibleTitle: "가", visibleTitles: ["가", "나"] }, [t], "error").notRun, ["title-multiple:t"]);
  assert.deepEqual(contractChecks({ id: "v", visibleTitle: null }, [t], "error").notRun, ["title-missing:t"]);
  assert.deepEqual(contractChecks({ id: "v", visibleTitle: "불러오", checks: [{ id: "text-ellipsis", findings: [{ selector: "body > h1", text: "불러오지 못했어요 다시 시도해 주세요" }] }] }, [t], "error").notRun, ["title-cut:t"]);
});

test("설정: 실행되는 주소와 잘못 붙은 선택 필드는 설정 단계에서 멈춘다", async () => {
  const bad = await go(fakeAi(claimed({}, ), says()), { w: linkWorld(() => [{ id: "x", state: "default", kind: "action", text: LINK, href: "javascript:alert(1)" }]) });
  assert.equal(bad.run.blocked?.code, "config_invalid");
  for (const href of ["JaVaScript:alert(1)", "  javascript:x", "java\tscript:x", "\u0001javascript:x", "jav\u0000ascript:x", "DATA:text/html,x", "vbscript:x"]) {
    const run = await go(fakeAi(claimed({}), says()), { w: linkWorld(() => [{ id: "z", state: "default", kind: "action", text: LINK, href }]) });
    assert.equal(run.run.blocked?.code, "config_invalid", JSON.stringify(href));
  }
  const wrongKind = await go(fakeAi(claimed({}, ), says()), { w: linkWorld(() => [{ id: "y", state: "default", kind: "text", text: LINK, href: "/orders" }]) });
  assert.equal(wrongKind.run.blocked?.code, "config_invalid");
});

test("필드를 쓰지 않으면 이전과 같다: 링크·제목 검사가 결함을 만들지 않는다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/anything">${LINK}</a>`), pass);
  const r = await go(ai, { w: linkWorld(() => [{ id: "plain", state: "default", kind: "action", text: LINK }]) });
  assert.ok(!ai.calls.some(call => call.prompt.includes("[기계 검사 contract")));
});

test("수정 전후: 목적지가 틀리면 결함으로 수정 요청에 실리고, 고친 뒤 다시 재서 통과한다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/orders/old">${LINK}</a>`), { output: verdict() }, claimed({}, `<a href="/orders">${LINK}</a>`), pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.equal(r.run.result, "DELIVERED");
  assert.equal(r.run.final_version, 2);
  assert.ok(ai.calls[2].prompt.includes("[기계 검사 contract-link]") && ai.calls[2].prompt.includes("기대 /orders, 실제 /orders/old"));
  assert.equal(r.run.steps.filter(step => step.id === "checks").map(step => step.status).join(","), "FAIL,PASS");
});

test("수정 전후: 처음엔 맞던 목적지가 수정에서 깨지면 새 결함으로 잡혀 정상 완료되지 않는다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/orders">${LINK}</a>`), { output: verdict({ issues: [goal("배치")] }) }, claimed({}, `<a href="/orders/new">${LINK}</a>`));
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.notEqual(r.run.result, "DELIVERED");
  assert.ok(ai.calls.at(-1).prompt.includes("[기계 검사 contract-link]") && ai.calls.at(-1).prompt.includes("실제 /orders/new"));
});

// ---- 2차 보완(실제 도구 원시 출력 모양) ----
const realEllipsis = { id: "v", visibleTitle: "불러오", checks: [{ id: "text-ellipsis", level: "notice", status: "FAIL", findings: [{ selector: "body > h1", text: "불러오지 못했어요 다시 시도해 주세요", detail: "말줄임" }] }] };

test("2차 제목: <br>로 나뉜 제목은 공백을 뺀 글로 같다고 보고, 말줄임은 도구의 text-ellipsis 결과로 안다", () => {
  const t = { id: "t", text: "주문 목록", role: "title" };
  assert.deepEqual(contractChecks({ id: "v", visibleTitle: "주문목록", checks: [] }, [t], "default"), { defects: [], notRun: [] });
  assert.deepEqual(contractChecks(realEllipsis, [{ id: "t", text: TITLE, role: "title" }], "error").notRun, ["title-cut:t"]);
  // 말줄임 글자가 있어도 도구가 잘리지 않았다고 하면 잘린 것이 아니다.
  // "…"이 붙어 다른 제목이면 결함이다(잘림으로 넘기지 않는다).
  assert.equal(contractChecks({ id: "v", visibleTitle: "불러오지 못했어요…", checks: [] }, [{ id: "t", text: TITLE, role: "title" }], "error").defects.length, 1);
});

test("2차 목적지: 빈 주소·#·?next=는 루트가 아니면 같다고 보지 않고, 끝 슬래시 한 개만 무시한다", () => {
  const item = { id: "a", text: LINK, href: "/orders" };
  const defectsFor = href => contractChecks({ id: "v", visibleLinks: [{ name: LINK, href }] }, [item], "default").defects.length;
  assert.equal(defectsFor(""), 1);
  assert.equal(defectsFor("#"), 1);
  assert.equal(defectsFor("?next=/orders"), 1);
  assert.equal(defectsFor("/orders/"), 0);
  assert.equal(contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "/" }] }, [{ id: "r", text: LINK, href: "/" }], "default").defects.length, 0);
  assert.equal(contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "" }] }, [{ id: "r", text: LINK, href: "/" }], "default").defects.length, 1);
});

test("2차 이름: 앞뒤 기호·공백은 무시하고, {{이름}} 자리표시는 아무 글자나 맞는다", () => {
  const item = { id: "a", text: LINK, href: "/orders" };
  assert.equal(contractChecks({ id: "v", visibleLinks: [{ name: `${LINK} >`, href: "/old" }] }, [item], "default").defects.length, 1, "기호를 떼고 같은 링크로 본다");
  const title = { id: "t", text: "{{이름}} 님의 주문", role: "title" };
  assert.equal(contractChecks({ id: "v", visibleTitle: "홍길동 님의 주문", checks: [] }, [title], "default").defects.length, 0);
  assert.equal(contractChecks({ id: "v", visibleTitle: "다른 제목", checks: [] }, [title], "default").defects.length, 1);
});

test("2차 분류: 문장이 바뀌어도 되는 문구(meaning·flexible)에 제목 역할을 적으면 설정에서 멈춘다", async () => {
  for (const cls of ["meaning", "flexible"]) {
    const run = await go(fakeAi(claimed({}), says()), { w: linkWorld(source => [{ id: "t", state: "error", kind: "text", text: TITLE, role: "title", class: cls, source }]) });
    assert.equal(run.run.blocked?.code, "config_invalid", cls);
  }
});

test("2차 분류: 분류가 meaning이어도 목적지는 검사한다(건너뛰지 않음)", async () => {
  const ai = fakeAi(claimed({}, `<a href="/orders/old">${LINK}</a>`), says());
  const r = await go(ai, { w: linkWorld(source => [{ id: "a", state: "default", kind: "action", text: LINK, href: "/orders", class: "meaning", source }]) });
  assert.ok(ai.calls[1].prompt.includes("[기계 검사 contract-link]") && ai.calls[1].prompt.includes("기대 /orders, 실제 /orders/old"), JSON.stringify(r.run.blocked ?? r.run.result));
});

test("2차 한계: 목적지를 재지 못하면 전체가 INCOMPLETE가 아니라 남은 한계로 끝난다", async () => {
  // 이름이 화면에 보이지만 링크가 아니라 목록에 없음 → 확인 안 함
  const ai = fakeAi(claimed({}, `<div>${LINK}</div>`), pass);
  const r = await go(ai, { w: linkWorld(source => [{ id: "a", state: "default", kind: "action", text: LINK, href: "/orders", source }]) });
  assert.notEqual(r.run.result, "INCOMPLETE");
  assert.equal(r.run.result, "DELIVERED_WITH_LIMITS");
  assert.ok(r.run.open_defects.some(item => item.reason.includes("link-not-listed")));
  assert.match(r.step("checks").contract_visible_only, /보이는 링크만/);
});

// ---- 3차 보완(묶음 판정·한계 표기·기호 이름·placeholder) ----
test("3차 묶음: 같은 이름 필수 링크의 목적지가 모두 있으면 통과, 하나라도 없으면 없는 목적지를 적은 결함이다", () => {
  const items = [{ id: "a", text: LINK, href: "/1" }, { id: "b", text: LINK, href: "/2" }];
  assert.deepEqual(contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "/1" }, { name: LINK, href: "/2" }] }, items, "default"), { defects: [], notRun: [] });
  const r = contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "/1" }] }, items, "default");
  assert.equal(r.defects.length, 1);
  assert.match(r.defects[0].detail, /기대 \/2, 이 이름의 실제 링크 \/1/);
});

test("3차 묶음: 목적지가 다 있고 적지 않은 같은 이름 링크가 더 있으면 결함이 아니라 이름과 주소를 적은 한계다", () => {
  const r = contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "/orders" }, { name: LINK, href: "/other" }] }, [{ id: "a", text: LINK, href: "/orders" }], "default");
  assert.deepEqual(r.defects, []);
  assert.deepEqual(r.notRun, [`link-extra:a: 같은 이름의 적지 않은 링크 있음 "${LINK}" → /other`]);
});

test("3차 표기: 목적지를 비교한 실행만 도구가 못 보는 링크 한계를 상태에 붙인다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/orders">${LINK}</a>`), pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.equal(r.step("checks").contract_link_limit, "도구가 못 보는 링크가 있을 수 있음");
});

test("3차 재측정: 처음 못 잰 한계는 고친 판을 다시 재면 이어 붙지 않는다", async () => {
  const ai = fakeAi(claimed({}, `<div>${LINK}</div>`), { output: verdict({ issues: [goal("배치")] }) }, claimed({}, `<a href="/orders">${LINK}</a>`), pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.equal(r.run.result, "DELIVERED");
  assert.equal(r.run.final_version, 2);
  assert.deepEqual(r.run.open_defects, []);
});

test("3차 자리표시: {{이름}} 자리가 있는 링크 이름도 제목과 같은 방식으로 맞춘다", () => {
  const item = { id: "a", text: "{{name}} 보기", href: "/me" };
  assert.deepEqual(contractChecks({ id: "v", visibleLinks: [{ name: "홍길동 보기", href: "/me" }] }, [item], "default"), { defects: [], notRun: [] });
  assert.equal(contractChecks({ id: "v", visibleLinks: [{ name: "홍길동 보기", href: "/x" }] }, [item], "default").defects.length, 1);
});

test("3차 기호 이름: 기호만 있는 이름(×)은 빈 값이 되지 않고 원문으로 비교한다", () => {
  const r = contractChecks({ id: "v", visibleLinks: [{ name: "×", href: "/close" }, { name: "✕", href: "/other" }] }, [{ id: "a", text: "×", href: "/close" }], "default");
  assert.deepEqual(r, { defects: [], notRun: [] });
});

// ---- 4차 보완(확인 못 한 항목은 수정 요청에 넣지 않음, 같은 이름 링크의 자리 바꿈) ----
test("4차 수정 요청: 측정하지 못한 한계는 수정 요청의 결함 목록에 들어가지 않는다", async () => {
  const ai = fakeAi(claimed({}, `<div>${LINK}</div>`), { output: verdict({ issues: [goal("배치")] }) }, claimed({}, `<a href="/orders">${LINK}</a>`), pass);
  await go(ai, { w: linkWorld(() => orders) });
  assert.ok(!ai.calls[2].prompt.includes("확인하지 못한 필수 링크"), "수정 요청에 한계 문장이 있으면 안 된다");
});

test("4차 수정 요청: 측정하지 못한 한계만 있으면 수정 호출을 하지 않고, PASS로 올리지도 않는다", async () => {
  const ai = fakeAi(claimed({}, `<div>${LINK}</div>`), pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.equal(ai.calls.length, 2, "제작 1회와 평가 1회만 있어야 한다");
  assert.equal(r.run.result, "DELIVERED_WITH_LIMITS");
  assert.ok(r.run.open_defects.some(item => item.status === "UNKNOWN" && item.reason.includes("link-not-listed")));
});

test("4차 자리 바꿈: 같은 이름 링크 두 개의 목적지가 서로 바뀌면 결함이 아니라 확인 필요로 남긴다", () => {
  const items = [{ id: "a", text: LINK, href: "/1" }, { id: "b", text: LINK, href: "/2" }];
  const r = contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "/2" }, { name: LINK, href: "/1" }] }, items, "default");
  assert.deepEqual(r.defects, []);
  assert.deepEqual(r.notRun, [`link-ambiguous:a,b: 같은 이름의 링크라 어느 쪽인지 확인 필요 "${LINK}" (기대 순서 /1, /2, 실제 순서 /2, /1)`]);
});

test("4차 재배치: 같은 이름 링크의 순서만 바뀌었으면 결함으로 오인하지 않는다", () => {
  const items = [{ id: "a", text: LINK, href: "/1" }, { id: "b", text: LINK, href: "/2" }];
  assert.deepEqual(contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "/1" }, { name: LINK, href: "/2" }] }, items, "default"), { defects: [], notRun: [] });
  const r = contractChecks({ id: "v", visibleLinks: [{ name: LINK, href: "/2" }, { name: LINK, href: "/1" }] }, items, "default");
  assert.equal(r.defects.length, 0);
});

test("4차 자리표시: 끝에 {{이름}}이 있는 링크 이름도 맞추고, 목록에 없으면 확인 못 함으로 남긴다", () => {
  const item = { id: "a", text: "보기 {{name}}", href: "/me" };
  assert.deepEqual(contractChecks({ id: "v", visibleLinks: [{ name: "보기 홍길동", href: "/me" }] }, [item], "default"), { defects: [], notRun: [] });
  assert.deepEqual(contractChecks({ id: "v", visibleLinks: [{ name: "다른 링크", href: "/x" }] }, [item], "default").notRun, ["link-not-listed:a"]);
});

// ---- 5차 보완(판 비교: 확인 못 하게 된 판은 쓰지 않음, 기록 검증, 수정 요청에서 확인 필요 빼기, 반복 메뉴) ----
const unknownLink = `<div>${LINK}</div>`;
test("5차 M1: 게이트가 확인 못 함(UNKNOWN)인 정상 실행은 기록 검증에서 무효가 되지 않는다", async () => {
  const ai = fakeAi({ html: html() }, { output: verdict({ G3: "UNKNOWN", issues: [goal("여백")] }) }, { html: html("<p>a</p>") }, pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.notEqual(verifyRun(r.runDir).status, "INVALIDATED", JSON.stringify(verifyRun(r.runDir).reasons));
});

test("5차 M2: 확인하던 링크를 확인 못 하게 만든 고친 판은 쓰지 않고 이전 판을 유지한다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/orders">${LINK}</a>`), { output: verdict({ issues: [goal("배치")] }) }, claimed({}, unknownLink), pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.equal(r.run.final_version, 1);
  assert.equal(r.run.selection.use, "previous");
});

test("5차 M2: 틀린 주소 링크를 확인 못 하게 바꾼 고친 판은 이전 판을 유지한다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/orders/old">${LINK}</a>`), { output: verdict({ issues: [goal("배치")] }) }, claimed({}, unknownLink), pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.equal(r.run.final_version, 1);
  assert.equal(r.run.selection.use, "previous");
});

test("5차 M2: 확인 못 했던 링크를 실제로 되살린 고친 판은 뽑힌다", async () => {
  const ai = fakeAi(claimed({}, unknownLink), { output: verdict({ issues: [goal("배치")] }) }, claimed({}, `<a href="/orders">${LINK}</a>`), pass);
  const r = await go(ai, { w: linkWorld(() => orders) });
  assert.equal(r.run.final_version, 2);
  assert.equal(r.run.result, "DELIVERED");
});

test("5차 M3: 다른 확인된 결함으로 수정이 시작돼도 요청문에 확인 필요 항목과 '모름' 알림은 없고, 확인된 결함과 issue 알림은 있다", async () => {
  const other = { id: "b", state: "default", kind: "action", text: "다른 링크", href: "/x" };
  const ai = fakeAi(claimed({}, `<a href="/y">다른 링크</a>${unknownLink}`), { output: verdict({ issues: [goal("배치")], notices: [{ check: "contrast", view: "m375", verdict: "unknown", reason: "UNKNOWN대비문장" }, { check: "contrast", view: "d1440", verdict: "issue", reason: "ISSUE대비문장" }] }) }, claimed({}, `<a href="/x">다른 링크</a><a href="/orders">${LINK}</a>`), pass);
  const w = world({
    files: { "copy.ts": `hint: '${HINT}'\nsort: '${SORT}'\nlink: '${LINK}'\ntitle: '${TITLE}'\nother: '다른 링크'\n` },
    mutate: (config, { product }) => { const source = { repo: product, path: "copy.ts" }; config.products.sample.screens.list.required = [{ source, id: "link.orders", state: "default", kind: "action", text: LINK, href: "/orders" }, { source, ...other }]; },
  });
  await go(ai, { w });
  const revise = ai.calls[2].prompt;
  assert.ok(revise.includes("기대 /x"), "확인된 결함은 요청문에 있어야 한다");
  assert.ok(!revise.includes("확인하지 못한 필수 링크"), "확인 필요 항목은 요청문에 없어야 한다");
  assert.ok(!revise.includes("UNKNOWN대비문장"), "모름 알림은 요청문에 없어야 한다");
  assert.ok(revise.includes("ISSUE대비문장"), "issue 알림은 요청문에 있어야 한다");
});

test("5차 ⑧: 위·아래 메뉴처럼 전체 순서가 반복되거나 연속 중복인 정상 화면은 확인 필요로 띄우지 않는다", () => {
  const items = [{ id: "a", text: LINK, href: "/1" }, { id: "b", text: LINK, href: "/2" }];
  for (const rows of [["/1", "/2", "/1", "/2"], ["/1", "/1", "/2"]]) {
    assert.deepEqual(contractChecks({ id: "v", visibleLinks: rows.map(href => ({ name: LINK, href })) }, items, "default"), { defects: [], notRun: [] }, rows.join(","));
  }
  assert.equal(contractChecks({ id: "v", visibleLinks: ["/2", "/1"].map(href => ({ name: LINK, href })) }, items, "default").notRun.length, 1, "자리 바꿈은 여전히 확인 필요");
});

// ---- 6차(N1 판 선택, N3 사람용 출력) ----
const twoLinks = source => [{ id: "a", state: "default", kind: "action", text: LINK, href: "/1", source }, { id: "b", state: "default", kind: "action", text: LINK, href: "/2", source }];
test("6차 N1: 넘침 2건을 고치고 링크 누락이 같은 이름 자리 바꿈으로 바뀐 2판은 고른다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/1">${LINK}</a><!--fake-over=2-->`), pass, claimed({}, `<a href="/2">${LINK}</a><a href="/1">${LINK}</a>`), pass);
  const r = await go(ai, { w: linkWorld(twoLinks) });
  assert.equal(r.run.final_version, 2);
  assert.notEqual(verifyRun(r.runDir).status, "INVALIDATED");
});
test("6차 N1: 넘침 3건을 고치고 같은 이름 링크가 하나 늘어난 2판은 고른다", async () => {
  const ai = fakeAi(claimed({}, `<a href="/1">${LINK}</a><!--fake-over=3-->`), pass, claimed({}, `<a href="/1">${LINK}</a><a href="/9">${LINK}</a>`), pass);
  const r = await go(ai, { w: linkWorld(source => [{ id: "a", state: "default", kind: "action", text: LINK, href: "/1", source }]) });
  assert.equal(r.run.final_version, 2);
  assert.notEqual(verifyRun(r.runDir).status, "INVALIDATED");
});
test("6차 N3: 모든 종류의 항목을 넣어도 사람용 출력에 undefined·null이 없고 확인할 이름이 나온다", () => {
  const items = [
    { check: "contrast", view: "m375", selector: "p", detail: "대비 낮음" },
    { check: "text-clipped" },
    { id: "G3", status: "FAIL", reason: "고지 빠짐" },
    { id: "G9", reason: undefined },
    { required: { id: "empty.hint", kind: "text", states: ["empty"], text: "힌트" }, reason: "빠짐" },
    { id: "content", key: "contract-limit|link-not-listed:link.orders", reason: "m375:link-not-listed:link.orders", status: "UNKNOWN" },
    { id: "notice", area: "contrast m375", reason: "잘 모름", unsure: true, answer: "unknown" },
    { id: "content", reason: "x", area: undefined, from_version: 2 },
    {},
  ];
  const lines = items.map(item => openLine(item));
  for (const line of lines) assert.ok(!/undefined|null/.test(line), line);
  assert.match(lines[5], /link\.orders/);
  assert.match(lines[5], /화면 m375/);
  assert.match(openLine(items[5], { withView: false }), /^(?!.*화면)/);
  assert.match(choiceLine({ use: "previous", by: "unverified", counts: { required: [0, 1], design: [0, 0], worse: 0, unverified: [0, 1] } }), /확인하던 링크·제목을 확인하지 못하게 되어/);
  assert.match(keptLine("revision_unverified_previous_kept"), /확인하지 못하게 되어 이전 판/);
  assert.ok(keptLine("revision_worse_previous_kept").length > 0);
  assert.equal(keptLine(undefined), "");
});
