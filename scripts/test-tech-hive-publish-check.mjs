#!/usr/bin/env node
// RPL-196: Tech Hive publish gate. Offline fixtures only; never calls Confluence.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const fx = (name) => path.join(root, "fixtures", "tech-hive-publish", name);
const read = (name) => fs.readFileSync(fx(name), "utf8");
const gate = path.join(root, "scripts", "tech-hive-publish-check.mjs");
const {
  checkPublishDraft,
  checkVisualPublish,
  externalRefs,
  extractUnits,
  imgTags,
  normalizeAttachments,
  parseRenderObservations,
  parseVisualManifest,
  plainText,
} = await import(path.join(root, "scripts", "lib", "tech-hive-publish-check.mjs"));

const original = read("approved-original.md");
const kinds = (items) => [...new Set(items.map((item) => item.kind))].sort();
let passed = 0;
function ok(id, fn) {
  fn();
  passed += 1;
  console.log(`passed: ${id}`);
}

ok("TH-PC-001 faithful Confluence HTML keeps every content unit", () => {
  const report = checkPublishDraft(read("faithful-confluence.html"), { original });
  assert.equal(report.verdict, "PASS", JSON.stringify(report.missing));
  assert.deepEqual(report.missing, []);
  // Mermaid became a native table, LaTeX became a math macro: format-only changes.
  assert.deepEqual(kinds(report.format_changed), ["diagram", "formula"]);
  assert.ok(kinds(report.render_unverified).includes("diagram"));
  assert.ok(kinds(report.render_unverified).includes("formula"));
});

ok("TH-PC-002 summarised publish (Finance Quant regression) is blocked per unit", () => {
  const report = checkPublishDraft(read("lossy-publish.md"), { original });
  assert.equal(report.verdict, "BLOCK");
  for (const kind of ["table", "diagram", "formula", "code", "ui", "number", "link", "heading", "prose"]) {
    assert.ok(kinds(report.missing).includes(kind), `expected missing ${kind}: ${JSON.stringify(kinds(report.missing))}`);
  }
  const labels = report.missing.map((item) => `${item.label} ${item.detail || ""}`).join("\n");
  assert.match(labels, /EventCore/);
  assert.match(labels, /250ms/);
  assert.match(labels, /-35%/);
  assert.match(labels, /eventcore\/architecture/);
});

ok("TH-PC-003 shallow draft without source or structure is blocked without an original", () => {
  const report = checkPublishDraft(read("shallow-no-source.md"));
  assert.equal(report.verdict, "BLOCK");
  assert.equal(report.compared_against_original, false);
  assert.equal(report.baseline.source_evidence, false);
  assert.equal(report.baseline.structure, false);
});

ok("TH-PC-004 publishing the approved original as-is passes", () => {
  const report = checkPublishDraft(original, { original });
  assert.equal(report.verdict, "PASS");
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.format_changed, []);
});

// ---- Claude PreToolUse hook ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "th-publish-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
const baseEnv = { ...process.env, XDG_STATE_HOME: path.join(tmp, "state"), XDG_CONFIG_HOME: path.join(tmp, "config-none"), OH_MY_AI_TECH_HIVE_TARGET_IDS: "" };
const TOOL_CREATE = "mcp__atlassian__createConfluenceContent";
const TOOL_UPDATE = "mcp__fc35cd8f-3a25-4341-b9aa-6de968784e9f__updateConfluenceContent";

function hook(input, env = baseEnv, viaWrapper = false) {
  const args = viaWrapper
    ? [path.join(root, "scripts", "oh-my-ai.mjs"), "hook", "claude", "PreToolUse"]
    : [gate, "hook"];
  const result = spawnSync(process.execPath, args, {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env,
  });
  const out = result.stdout.trim();
  return { status: result.status, out, json: out ? JSON.parse(out) : null, stderr: result.stderr };
}
const decision = (res) => res.json?.hookSpecificOutput?.permissionDecision ?? null;
function register(args, env = baseEnv) {
  const result = spawnSync(process.execPath, [gate, "register", ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const createInput = (body, parentContentId = "900001", format = "markdown") => ({
  tool_name: TOOL_CREATE,
  tool_input: { cloudId: "x", contentType: "page", title: "Example Quant", parent: { parentContentId }, body: { format, value: body } },
});

ok("TH-PC-005 a light prose edit is a format change, a re-summary is missing", () => {
  const edited = original.replace("샤프 지수는 초과수익을 변동성으로 나눈 값이다.", "샤프 지수는 초과수익을 변동성으로 나눈 지표다.");
  let report = checkPublishDraft(edited, { original });
  assert.equal(report.verdict, "PASS", JSON.stringify(report.missing));
  assert.ok(kinds(report.format_changed).includes("prose"));
  const resummarised = original
    .replace("샤프 지수는 초과수익을 변동성으로 나눈 값이다.", "샤프 지수를 쓴다.")
    .replace("동일 수익률 12.5%라도 최대 낙폭(MDD)이 -35%인 전략과 -8%인 전략은 위험이 다르다.", "12.5% -35% -8% 비교.");
  report = checkPublishDraft(resummarised, { original });
  assert.equal(report.verdict, "BLOCK");
  assert.ok(kinds(report.missing).includes("prose"));
});

ok("TH-PC-006 changed values are omissions even when the old text is a substring (Codex MAJOR)", () => {
  const cases = [
    ["250ms", "1250ms"],          // prose number
    ["-35%", "35%"],              // sign dropped
    ["12.5%", "112.5%"],
    ["| EventCore | 실거래 엔진 | 이벤트 기반 | Apache-2.0 | 보류 |", "| EventCore | 실거래 엔진 | 이벤트 기반 | Apache-2.0 | 보류 중단 |"], // table cell
    ["fees=0.00015)", "fees=0.000150)"], // code value
    ["DataFeed[Data Feed]", "DataFeed[Data Feed v2]"], // diagram label
  ];
  for (const [before, after] of cases) {
    assert.ok(original.includes(before), before);
    const report = checkPublishDraft(original.replace(before, after), { original });
    assert.equal(report.verdict, "BLOCK", `${before} -> ${after} must not pass`);
    assert.ok(report.missing.length > 0, `${before} -> ${after}`);
  }
});

ok("TH-PC-010 non-Confluence tools and unrelated Confluence writes are untouched", () => {
  let res = hook({ tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(res.status, 0);
  assert.equal(res.out, "");
  res = hook(createInput(read("shallow-no-source.md"), "123"));
  assert.equal(res.status, 0);
  assert.equal(decision(res), null);
});

ok("TH-PC-011 registered Tech Hive publish with a lossy body is denied with reasons", () => {
  register(["--original", fx("approved-original.md"), "--parent-id", "900001", "--title", "Example Quant"]);
  const res = hook(createInput(read("lossy-publish.md")));
  assert.equal(res.status, 0);
  assert.equal(decision(res), "deny");
  const reason = res.json.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /실제 누락/);
  assert.match(reason, /EventCore/);
});

ok("TH-PC-012 faithful body passes without granting permission (no allow decision)", () => {
  const res = hook(createInput(read("faithful-confluence.html"), "900001", "html"));
  assert.equal(res.status, 0);
  assert.notEqual(decision(res), "deny");
  assert.notEqual(decision(res), "allow"); // never bypasses the normal permission prompt
});

ok("TH-PC-013 the gate also runs through the managed oh-my-ai wrapper", () => {
  const res = hook(createInput(read("lossy-publish.md")), baseEnv, true);
  assert.equal(res.status, 0);
  assert.equal(decision(res), "deny");
});

ok("TH-PC-014 update by contentId, and granular edits cannot be verified", () => {
  register(["--original", fx("approved-original.md"), "--content-id", "900777"]);
  let res = hook({ tool_name: TOOL_UPDATE, tool_input: { cloudId: "x", contentId: "900777", body: { format: "markdown", value: read("lossy-publish.md") } } });
  assert.equal(decision(res), "deny");
  res = hook({ tool_name: TOOL_UPDATE, tool_input: { cloudId: "x", contentUrl: "https://e.atlassian.net/wiki/spaces/S/pages/900777/T", edits: [{ name: "deleteNode", localId: "a" }] } });
  assert.equal(decision(res), "deny");
  assert.match(res.json.hookSpecificOutput.permissionDecisionReason, /전체 본문/);
});

ok("TH-PC-015 checker errors fail open (other Confluence work is never blocked)", () => {
  const env = { ...baseEnv, XDG_STATE_HOME: path.join(tmp, "state-broken") };
  const dir = path.join(env.XDG_STATE_HOME, "oh-my-ai", "tech-hive", "publish-manifests");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "bad.json"), "{not json");
  fs.writeFileSync(path.join(dir, "missing.json"), JSON.stringify({ schema: 1, parent_id: "900001", original_path: path.join(tmp, "gone.md"), expires_at: "2999-01-01T00:00:00Z" }));
  let res = hook(createInput(read("lossy-publish.md")), env);
  assert.equal(res.status, 0);
  assert.equal(decision(res), null);
  res = hook("{malformed", env);
  assert.equal(res.status, 0);
  assert.equal(res.out, "");
});

ok("TH-PC-016 expired manifests are ignored; database/csv bodies are not checked", () => {
  const env = { ...baseEnv, XDG_STATE_HOME: path.join(tmp, "state-expired") };
  register(["--original", fx("approved-original.md"), "--parent-id", "900001", "--title", "Example Quant", "--ttl-hours", "0"], env);
  let res = hook(createInput(read("lossy-publish.md")), env);
  assert.equal(decision(res), null);
  res = hook(createInput("a,b\n1,2", "900001", "csv"));
  assert.equal(decision(res), null);
});

ok("TH-PC-017 configured Tech Hive target without an original enforces the baseline", () => {
  const env = { ...baseEnv, XDG_STATE_HOME: path.join(tmp, "state-binding"), OH_MY_AI_TECH_HIVE_TARGET_IDS: "900900, 555" };
  let res = hook(createInput(read("shallow-no-source.md"), "900900"), env);
  assert.equal(decision(res), "deny");
  assert.match(res.json.hookSpecificOutput.permissionDecisionReason, /원문/);
  res = hook(createInput(read("faithful-confluence.html"), "900900", "html"), env);
  assert.equal(decision(res), null);
  assert.match(res.json?.hookSpecificOutput?.additionalContext || "", /NOT_RUN/);
});

ok("TH-PC-020 target IDs from the personal config file; a broken config fails open", () => {
  const configHome = path.join(tmp, "config");
  fs.mkdirSync(path.join(configHome, "oh-my-ai"), { recursive: true });
  const configFile = path.join(configHome, "oh-my-ai", "tech-hive.json");
  fs.writeFileSync(configFile, JSON.stringify({ target_ids: ["900901", 900902] }));
  const env = { ...baseEnv, XDG_STATE_HOME: path.join(tmp, "state-config"), XDG_CONFIG_HOME: configHome };
  let res = hook(createInput(read("shallow-no-source.md"), "900901"), env);
  assert.equal(decision(res), "deny");
  res = hook({ tool_name: TOOL_UPDATE, tool_input: { cloudId: "x", contentId: "900902", body: { format: "markdown", value: read("shallow-no-source.md") } } }, env);
  assert.equal(decision(res), "deny"); // numeric IDs are accepted too
  res = hook(createInput(read("shallow-no-source.md"), "123"), env);
  assert.equal(decision(res), null);
  fs.writeFileSync(configFile, "{broken");
  res = hook(createInput(read("shallow-no-source.md"), "900901"), env);
  assert.equal(res.status, 0);
  assert.equal(decision(res), null);
});

ok("TH-PC-021 a parent registration covers only the registered page, not its siblings (Codex MAJOR)", () => {
  const env = { ...baseEnv, XDG_STATE_HOME: path.join(tmp, "state-sibling") };
  register(["--original", fx("approved-original.md"), "--parent-id", "900500", "--title", "Example Quant"], env);
  const sibling = createInput(read("faithful-confluence.html").replace("Example Quant", "Other Tech"), "900500", "html");
  sibling.tool_input.title = "Other Tech";
  let res = hook(sibling, env);
  assert.equal(decision(res), null, "a sibling page must not be compared with another page's original");
  res = hook(createInput(read("lossy-publish.md"), "900500"), env); // title "Example Quant"
  assert.equal(decision(res), "deny");
  register(["--original", fx("lossy-publish.md"), "--parent-id", "900500", "--title", "Other Tech"], env);
  res = hook(createInput(read("lossy-publish.md"), "900500"), env);
  assert.equal(decision(res), "deny", "a second title under the same parent must not overwrite the first registration");
  const missingTitle = spawnSync(process.execPath, [gate, "register", "--original", fx("approved-original.md"), "--parent-id", "900500"], { encoding: "utf8", env });
  assert.equal(missingTitle.status, 2, "--parent-id requires --title");
});

ok("TH-PC-018 CLI check reports the three categories", () => {
  const result = spawnSync(process.execPath, [gate, "check", "--draft", fx("faithful-confluence.html"), "--original", fx("approved-original.md")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /실제 누락: 0/);
  assert.match(result.stdout, /표현 형식만 변경: 2/);
  assert.match(result.stdout, /렌더링 미확인/);
  const blocked = spawnSync(process.execPath, [gate, "check", "--draft", fx("lossy-publish.md"), "--original", fx("approved-original.md")], { encoding: "utf8" });
  assert.equal(blocked.status, 1);
});

ok("TH-PC-019 managed Claude settings route Confluence writes to the gate", () => {
  const settings = JSON.parse(fs.readFileSync(path.join(root, "claude", "settings.json"), "utf8"));
  const groups = settings.hooks.PreToolUse || [];
  const group = groups.find((g) => new RegExp(g.matcher).test(TOOL_UPDATE));
  assert.ok(group, "PreToolUse matcher must cover Confluence updates");
  assert.ok(new RegExp(group.matcher).test(TOOL_CREATE));
  assert.ok(!new RegExp(group.matcher).test("mcp__atlassian__getConfluenceContent"));
  assert.match(group.hooks[0].command, /hook claude PreToolUse/);
});

// RPL-373 (a): 닫는 태그·괄호·화살표가 없는 병적 입력은 250KB에서도 1초 안에 끝나야 한다.
// 수정 전 정규식은 이 입력에서 수십 초 ~ 수 분이 걸린다 (회귀 방지).
const PATHOLOGICAL_LIMIT_MS = 1000;
const PATHOLOGICAL_INPUTS = {
  "닫는 table 없음": "<table".repeat(34000),
  "닫는 tr 없음": "<table><tr".repeat(17000),
  "닫는 td 없음": "<table><tr><td".repeat(12000),
  "href 뒤 > 없음(a)": '<a href="x" '.repeat(20000),
  "닫는 ac:parameter 없음": "<ac:parameter ".repeat(17000),
  "닫는 CDATA 없음": "<![CDATA[".repeat(25000),
  "닫는 fence 없음": "```x\n".repeat(50000),
  "닫는 structured-macro 없음": '<ac:structured-macro ac:name="code">'.repeat(6000),
  "닫는 $$ 없음": "$$a".repeat(80000),
  "닫는 \\( 없음": "\\(a".repeat(80000),
  "긴 공백 제목": "# x" + " ".repeat(250000) + "y",
  "닫는 괄호 없는 ( 연속": "(".repeat(250000),
  "단어 화살표 없음": "a".repeat(125000) + "!-->",
};
ok("TH-PC-023 pathological unclosed input finishes within 1s (250KB)", () => {
  for (const [name, doc] of Object.entries(PATHOLOGICAL_INPUTS)) {
    assert.ok(doc.length <= 260000, `${name}: 입력이 250KB 초과 (${doc.length})`);
    const wrapped = "```mermaid\n" + doc + "\n```";
    const t0 = performance.now();
    checkPublishDraft(doc, { original: doc });
    checkPublishDraft(wrapped, { original: wrapped });
    const ms = performance.now() - t0;
    assert.ok(ms < PATHOLOGICAL_LIMIT_MS, `${name}: ${ms.toFixed(0)}ms (제한 ${PATHOLOGICAL_LIMIT_MS}ms)`);
  }
});

// RPL-373 (b): 정상 입력의 결과는 바뀌지 않는다. 기대값은 수정 전 구현의 출력이다.
ok("TH-PC-024 normal anchor, ac:parameter, CDATA and entity text keep the same plain text", () => {
  assert.equal(
    plainText('<a href="https://x.y/z?a=1">링크</a> <ac:parameter ac:name="k">제외</ac:parameter>본문 &amp; <![CDATA[a<b]]>'),
    "https://x.y/z?a=1 링크 본문 & a<b",
  );
});

ok("TH-PC-025 normal heading and diagram labels keep the same units", () => {
  const units = extractUnits("## 개요 ##\n\n# 결론\n\n```mermaid\nflowchart LR\n  A[시작] --> B(끝)\n```\n\nfoo bar -->baz\n");
  assert.deepEqual(units.filter((u) => u.kind === "heading").map((u) => u.label), ["개요", "결론"]);
  const diagram = units.find((u) => u.kind === "diagram");
  assert.deepEqual(diagram.needles, ["시작", "끝"]);
});

// RPL-373 F1: 서로게이트 쌍(이모지) 뒤의 제목이 누락되면 누락 검사가 PASS로 뒤집힌다. UTF-16 인덱스로 맞춘다.
ok("TH-PC-026 emoji (surrogate pair) before a heading keeps the heading after it", () => {
  assert.deepEqual(extractUnits("😀\n## Title A\n").filter((u) => u.kind === "heading").map((u) => u.label), ["Title A"]);
  assert.deepEqual(
    extractUnits("## 🚀 배포 결과\n\n본문입니다.\n\n## 두번째 제목\n").filter((u) => u.kind === "heading").map((u) => u.label),
    ["🚀 배포 결과", "두번째 제목"],
  );
  const original = "## 🚀 배포 결과\n\n## 09. Trade-off\n\n본문 문장입니다 충분히 길게 씁니다.\n";
  const draft = "## 🚀 배포 결과\n\n본문 문장입니다 충분히 길게 씁니다.\n";
  const report = checkPublishDraft(draft, { original });
  assert.equal(report.verdict, "BLOCK", "빠진 제목이 PASS로 뒤집혔다");
  assert.ok(report.missing.some((item) => item.kind === "heading" && item.label === "09. Trade-off"));
});

// RPL-429: 승인 원본 문장이 초안에서 빠지면 개수와 상관없이 실제 누락이다 (허용 개수 없음).
// 문장은 서로 토큰이 거의 겹치지 않게 만들어, 근사 일치 규칙에 걸리지 않게 한다.
const SYNTH_HEAD = "출처: https://example.org/research\n\n```text\nseed=42\n```";
const synthSentences = (n) => Array.from({ length: n }, (_, i) => `항목${i + 1}은 고유값${(i + 1) * 7}을 기준으로 검증한다.`);
const synthDoc = (sentences) => `${SYNTH_HEAD}\n\n${sentences.join("\n\n")}\n`;
const proseFindings = (items) => items.filter((item) => item.kind === "prose");

ok("TH-PC-027 dropping 1 of 10 approved sentences is an omission (RPL-429)", () => {
  const sentences = synthSentences(10);
  const dropped = sentences[4];
  const draft = synthDoc(sentences.filter((s) => s !== dropped));
  const report = checkPublishDraft(draft, { original: synthDoc(sentences) });
  assert.equal(report.verdict, "BLOCK", "1문장 누락이 PASS로 통과했다");
  const [finding] = proseFindings(report.missing);
  assert.ok(finding, JSON.stringify(report.missing));
  assert.ok(finding.detail.includes(dropped), finding.detail);
  assert.deepEqual(proseFindings(report.format_changed), []);
});

ok("TH-PC-028 dropping 2 of 20 approved sentences is an omission (RPL-429)", () => {
  const sentences = synthSentences(20);
  const dropped = [sentences[3], sentences[11]];
  const draft = synthDoc(sentences.filter((s) => !dropped.includes(s)));
  const report = checkPublishDraft(draft, { original: synthDoc(sentences) });
  assert.equal(report.verdict, "BLOCK", "2/20 누락이 PASS로 통과했다 (개수 허용 회귀)");
  const [finding] = proseFindings(report.missing);
  assert.ok(finding, JSON.stringify(report.missing));
  for (const s of dropped) assert.ok(finding.detail.includes(s), s);
});

ok("TH-PC-029 punctuation, whitespace and emphasis-only changes pass as format-only (RPL-429)", () => {
  const sentences = synthSentences(10);
  const reformatted = sentences.map((s, i) => {
    if (i % 4 === 0) return `**${s}**`;
    if (i % 4 === 1) return s.replace(/\s+/g, "  ").replace(/\./g, "..");
    if (i % 4 === 2) return s.replace("기준으로", "\"기준으로\"");
    return `“${s.slice(0, -1)}”`;
  });
  const report = checkPublishDraft(synthDoc(reformatted), { original: synthDoc(sentences) });
  assert.equal(report.verdict, "PASS", JSON.stringify(report.missing));
  assert.deepEqual(report.missing, []);
  assert.ok(proseFindings(report.format_changed).some((item) => /표기/.test(item.label)), JSON.stringify(report.format_changed));
});

ok("TH-PC-030 a sentence shorter than 15 characters is still not compared (RPL-429 unchanged)", () => {
  const sentences = synthSentences(10);
  const original = `${synthDoc(sentences)}\n짧은 문장이다.\n`;
  const report = checkPublishDraft(synthDoc(sentences), { original });
  assert.equal(report.verdict, "PASS", JSON.stringify(report.missing));
  assert.deepEqual(report.missing, []);
});

ok("TH-PC-031 a sentence cut to its first half is an omission, not a light edit (RPL-429)", () => {
  const sentences = synthSentences(10);
  const cut = sentences.map((s, i) => (i === 6 ? "항목7은 고유값49을." : s));
  const report = checkPublishDraft(synthDoc(cut), { original: synthDoc(sentences) });
  assert.equal(report.verdict, "BLOCK", "절반으로 잘린 문장이 PASS로 통과했다");
  assert.ok(proseFindings(report.missing).some((item) => item.detail.includes(sentences[6])));
});

// RPL-429 MAJOR-1 회귀: 초안 문장 하나가 near-duplicate 원본 여러 개를 동시에 만족하면 안 된다 (1:1 대응).
ok("TH-PC-032 near-duplicate originals cannot share one draft sentence (1:1, RPL-429 MAJOR-1)", () => {
  const pairs = Array.from({ length: 5 }, (_, i) => [
    `구역${i} 클러스터는 세 개의 대기 노드를 유지하고 합의된 장애 조치 시간 안에 읽기 요청을 위해 승격한다.`,
    `구역${i} 클러스터는 세 개의 대기 노드를 유지하고 합의된 장애 조치 시간 안에 쓰기 요청을 위해 승격한다.`,
  ]);
  const report = checkPublishDraft(synthDoc(pairs.map((p) => p[0])), { original: synthDoc(pairs.flat()) });
  assert.equal(report.verdict, "BLOCK", "쌍의 한쪽만 남긴 초안(5/10 누락)이 PASS로 통과했다");
  assert.equal(proseFindings(report.missing).length, 1);
});

// RPL-429 MAJOR-1 회귀: 근사 일치 초과분은 누락이다 (20% 상한, 최소 1).
ok("TH-PC-033 approximate matches above the 20% cap are omissions (RPL-429 MAJOR-1)", () => {
  // 단어 7개 중 1개만 바꾼 문장(0.86)은 근사 일치로 허용되지만, 10문장 중 3문장이면 상한(2)을 넘는다.
  const sentences = Array.from({ length: 10 }, (_, i) => `항목${i + 1}은 고유값${(i + 1) * 7}을 기준으로 항상 같은 방식으로 검증한다.`);
  const reworded = sentences.map((s, i) => (i < 3 ? s.replace("같은", "동일한") : s));
  const report = checkPublishDraft(synthDoc(reworded), { original: synthDoc(sentences) });
  assert.equal(report.verdict, "BLOCK", "10문장 중 3문장의 근사 일치가 상한(2)을 넘었는데 PASS");
  assert.equal(proseFindings(report.missing).length, 1);
});

// RPL-429 MAJOR-1 회귀: 부정이 뒤집힌 문장은 근사 일치가 아니다 (영문·한글, 축약형 포함).
ok("TH-PC-034 negation flips are omissions, EN and KO (RPL-429 MAJOR-1)", () => {
  const en = Array.from({ length: 10 }, (_, i) => `Service${i} does not retry failed writes when the upstream queue ${i} is saturated.`);
  const enFlipped = en.map((s, i) => (i < 3 ? s.replace("does not retry", "does retry") : s));
  let report = checkPublishDraft(synthDoc(enFlipped), { original: synthDoc(en) });
  assert.equal(report.verdict, "BLOCK", "EN 'not' 뒤집힘이 PASS");
  const single = "The connection pool can't recover automatically when the primary database restarts.";
  report = checkPublishDraft(synthDoc([single.replace("can't", "can")]), { original: synthDoc([single]) });
  assert.equal(report.verdict, "BLOCK", "EN can't → can 이 PASS");
  const ko = "이 방식은 장애 조치 중에 리전 간 강한 일관성을 보장하지 않는다 그래서 보상 트랜잭션이 필요하다.";
  report = checkPublishDraft(synthDoc([ko.replace("보장하지 않는다", "보장한다")]), { original: synthDoc([ko]) });
  assert.equal(report.verdict, "BLOCK", "KO 부정 뒤집힘이 PASS");
});

// RPL-429 MAJOR-1 회귀: 단위 없는 숫자 변경은 근사 일치로 넘기지 않는다.
ok("TH-PC-035 unitless number changes are omissions (RPL-429 MAJOR-1)", () => {
  const original = "We run 3 replicas behind the load balancer and route reads to the nearest healthy replica only.";
  const report = checkPublishDraft(synthDoc([original.replace("3 replicas", "5 replicas")]), { original: synthDoc([original]) });
  assert.equal(report.verdict, "BLOCK", "3 → 5 (단위 없음)가 PASS");
});

// RPL-429 MINOR-2 회귀: 문장에 링크를 추가해도 같은 문장이므로 PASS (URL은 제거 후 비교).
ok("TH-PC-036 adding a link to an approved sentence passes (RPL-429 MINOR-2)", () => {
  const sentence = "The scheduler drains the queue before it scales the worker pool down safely.";
  const markdown = checkPublishDraft(synthDoc(["The scheduler drains the [queue](https://k8s.example/q) before it scales the worker pool down safely."]), { original: synthDoc([sentence]) });
  assert.equal(markdown.verdict, "PASS", JSON.stringify(markdown.missing));
  const xhtml = checkPublishDraft(
    '<p>출처: <a href="https://example.org/research">research</a></p><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[seed=42]]></ac:plain-text-body></ac:structured-macro><p>The scheduler drains the <a href="https://k8s.example/q">queue</a> before it scales the worker pool down safely.</p>',
    { original: synthDoc([sentence]) },
  );
  assert.equal(xhtml.verdict, "PASS", JSON.stringify(xhtml.missing));
});

// RPL-435: 근사 일치가 의미 변경을 "일부 수정"으로 넘기면 안 된다. 9문장 보충을 붙여 한 문장만 바뀐 초안을 만든다
// (1문장 원본이면 근사 상한이 1이라 바뀐 문장이 허용되므로, 상한에 걸리지 않는 조건에서 검사한다).
const withFiller = (sentence) => [sentence, ...Array.from({ length: 9 }, (_, i) => `보충 문장 ${i}번은 주제${i}에 대해 충분히 자세하게 설명하는 내용이다.`)];
ok("TH-PC-037 approximate matches reject meaning changes: KO/EN negation, prefix flips, number words, conditions, word order (RPL-435)", () => {
  const cases = [
    ["KO 독립 부정 '안' 삽입", "이 배치 작업은 장애 조치 중에도 리전 간 강한 일관성을 기본 설정에서 항상 보장한다 그래서 보상 트랜잭션이 필요하다.", "이 배치 작업은 장애 조치 중에도 리전 간 강한 일관성을 기본 설정에서 항상 안 보장한다 그래서 보상 트랜잭션이 필요하다."],
    ["KO 금지형 '실행하지 마라'→'실행하라'", "운영 중인 프라이머리 데이터베이스에서 이 마이그레이션 스크립트를 업무 시간에 직접 실행하지 마라 반드시 복제본에서 먼저 검증한다.", "운영 중인 프라이머리 데이터베이스에서 이 마이그레이션 스크립트를 업무 시간에 직접 실행하라 반드시 복제본에서 먼저 검증한다."],
    ["KO 불가능↔가능", "현재 버전의 게이트웨이는 멀티 리전 장애 조치 시나리오에서 세션 고정 라우팅이 불가능하다 그래서 별도 저장소가 필요하다.", "현재 버전의 게이트웨이는 멀티 리전 장애 조치 시나리오에서 세션 고정 라우팅이 가능하다 그래서 별도 저장소가 필요하다."],
    ["KO 미지원↔지원", "현재 버전의 게이트웨이는 멀티 리전 장애 조치 시나리오에서 세션 고정 라우팅 기능을 미지원 상태로 둔다 그래서 별도 저장소가 필요하다.", "현재 버전의 게이트웨이는 멀티 리전 장애 조치 시나리오에서 세션 고정 라우팅 기능을 지원 상태로 둔다 그래서 별도 저장소가 필요하다."],
    ["KO 수사 '세'→'다섯'", "운영 클러스터는 각 가용 영역마다 세 개의 대기 노드를 유지하고 합의된 장애 조치 시간 안에 하나를 승격한다.", "운영 클러스터는 각 가용 영역마다 다섯 개의 대기 노드를 유지하고 합의된 장애 조치 시간 안에 하나를 승격한다."],
    ["EN 수사 three→five", "We keep three warm standby nodes in every availability zone and promote one within the agreed failover window.", "We keep five warm standby nodes in every availability zone and promote one within the agreed failover window."],
    ["EN 조건어 only 삭제", "The gateway routes reads to the nearest healthy replica only during the regional failover window.", "The gateway routes reads to the nearest healthy replica during the regional failover window."],
    ["KO 조건어 '항상' 삭제", "이 배치 작업은 기본 설정에서 항상 재시도 횟수를 세 번으로 제한하고 실패 내역을 감사 로그에 남긴다.", "이 배치 작업은 기본 설정에서 재시도 횟수를 세 번으로 제한하고 실패 내역을 감사 로그에 남긴다."],
    ["EN 어순 역전(A…B ↔ B…A)", "The worker pool drains queued jobs before the gateway validates the new configuration.", "The gateway validates the new configuration before the worker pool drains queued jobs."],
  ];
  for (const [name, original, draft] of cases) {
    const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
    assert.equal(report.verdict, "BLOCK", `${name}: 근사 일치로 PASS됨 (${JSON.stringify(report.format_changed)})`);
  }
});

// RPL-435 guard: 핵심 토큰이 공유되거나 무관한 단어 교체는 근사 일치로 계속 PASS해야 한다 (오탐 BLOCK 방지).
ok("TH-PC-038 no false BLOCK: shared 잘못된·미국·비용·말하다·nodes and unrelated word edits still pass (RPL-435)", () => {
  const cases = [
    ["KO '잘못된' 포함 문장에서 무관 단어 교체", "잘못된 설정 파일이 배포되면 게이트웨이는 이전 정상 설정으로 자동 복구하고 운영자에게 즉시 알림을 보낸다.", "잘못된 설정 파일이 배포되면 게이트웨이는 이전 정상 설정으로 자동 복구하고 운영자에게 바로 알림을 보낸다."],
    ["KO '미국' 공유 + 무관 단어 교체", "미국 리전의 게이트웨이 노드는 매분 상태를 갱신하고 운영 대시보드에 반영한다.", "미국 리전의 게이트웨이 노드는 매분 상태를 갱신하고 운영 대시보드에 그대로 반영한다."],
    ["KO '비용' 공유 + 무관 단어 교체", "비용 절감을 위해 저장 계층은 콜드 스토리지로 옮긴다 그리고 조회 지연은 감수한다.", "비용 절감을 위해 저장 계층은 콜드 스토리지로 옮긴다 그리고 조회 지연은 허용한다."],
    ["KO '말하다' 공유 + 무관 단어 교체", "담당자는 장애 상황을 말하다 보면 원인을 잘 설명하게 된다 그래서 기록을 남긴다.", "담당자는 장애 상황을 말하다 보면 원인을 쉽게 설명하게 된다 그래서 기록을 남긴다."],
    ["EN 'nodes' (no 부분 문자열) + 무관 단어 교체", "Note the nodes list is refreshed every minute by the controller in each cluster region.", "Note the nodes list is updated every minute by the controller in each cluster region."],
  ];
  for (const [name, original, draft] of cases) {
    const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
    assert.equal(report.verdict, "PASS", `${name}: 오탐 BLOCK ${JSON.stringify(report.missing)}`);
  }
});

// RPL-442 1: 한글 금지형·부착형 부정(말아야/말아야지/말자/말지, 안된다/안되/안돼)이 바뀌면 누락이다.
// 마음·말하다·말씀은 부정이 아니므로 바뀌어도 막지 않는다.
ok("TH-PC-039 KO prohibitive and attached negation flips are omissions; 마음·말하다·말씀 are not negation (RPL-442)", () => {
  const cases = [
    ["이 배치 작업은 운영 클러스터에서 직접 실행 %s 반드시 복제본에서 먼저 검증한다 그래서 승인 기록을 남긴다.", "말아야", "해야"],
    ["이 배치 작업은 운영 클러스터에서 직접 실행 %s 반드시 복제본에서 먼저 검증한다 그래서 승인 기록을 남긴다.", "말아야지", "해야지"],
    ["이 배치 작업은 운영 클러스터에서 직접 실행 %s 반드시 복제본에서 먼저 검증한다 그래서 승인 기록을 남긴다.", "말자", "하자"],
    ["이 배치 작업은 운영 클러스터에서 직접 실행 %s 반드시 복제본에서 먼저 검증한다 그래서 승인 기록을 남긴다.", "말지", "할지"],
    ["이 설정은 운영 환경에서 자동 복구를 켜도 %s 그래서 수동 검증이 필요하다.", "안된다", "된다"],
    ["이 설정은 운영 환경에서 자동 복구를 켜도 %s 그래서 수동 검증이 필요하다.", "안되", "되"],
    ["이 설정은 운영 환경에서 자동 복구를 켜도 %s 그래서 수동 검증이 필요하다.", "안돼", "돼"],
  ];
  for (const [template, before, after] of cases) {
    const original = template.replace("%s", before);
    const draft = template.replace("%s", after);
    const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
    assert.equal(report.verdict, "BLOCK", `'${before}' → '${after}' 근사 일치로 PASS됨`);
  }
  const guards = [
    ["담당자는 환자 마음을 먼저 읽고 치료 계획을 세운다 그래서 기록을 남긴다.", "담당자는 환자 상태를 먼저 읽고 치료 계획을 세운다 그래서 기록을 남긴다."],
    ["담당자는 환자 말씀을 듣고 치료 계획을 세운다 그래서 기록을 남긴다.", "담당자는 환자 말씀을 듣고 치료 계획을 바로 세운다 그래서 기록을 남긴다."],
    ["담당자는 환자에게 치료 계획을 말하다 보면 기록을 놓친다 그래서 확인이 필요하다.", "담당자는 환자에게 치료 계획을 말하다 보면 기록을 자주 놓친다 그래서 확인이 필요하다."],
  ];
  for (const [original, draft] of guards) {
    const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
    assert.equal(report.verdict, "PASS", `오탐 BLOCK: ${JSON.stringify(report.missing)}`);
  }
});

// RPL-442 2: 영문 부정 접두어 뒤집힘(un/in/im/dis/non)은 나머지 어근이 반대 문장에 있을 때만 누락이다.
ok("TH-PC-040 EN negation-prefix flips are omissions; interest/import/under/display are not (RPL-442)", () => {
  const flips = [
    ["The cache layer is unsupported on legacy nodes during the regional failover window.", "The cache layer is supported on legacy nodes during the regional failover window."],
    ["Replication is impossible during the regional failover window for legacy nodes.", "Replication is possible during the regional failover window for legacy nodes."],
    ["The standby replica stays inactive until the failover controller promotes it.", "The standby replica stays active until the failover controller promotes it."],
  ];
  for (const [original, draft] of flips) {
    const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
    assert.equal(report.verdict, "BLOCK", `접두어 뒤집힘이 PASS됨: ${draft}`);
  }
  const guards = [
    ["The dashboard shows the interest chart for every region after the nightly sync.", "The dashboard shows the chart for every region after the nightly sync."],
    ["We import the nightly snapshot into the shared cluster before the audit window opens.", "We copy the nightly snapshot into the shared cluster before the audit window opens."],
    ["Operators run the rollback under the approved change window only.", "Operators run the rollback over the approved change window only."],
    ["The status page will display the rollback result to every on-call engineer.", "The status page will show the rollback result to every on-call engineer."],
  ];
  for (const [original, draft] of guards) {
    const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
    assert.equal(report.verdict, "PASS", `오탐 BLOCK: ${draft} ${JSON.stringify(report.missing)}`);
  }
});

// RPL-442 2: 영문 수사 zero/once/twice/dozen/million/billion 변경은 누락이다.
ok("TH-PC-041 EN number words zero, once, twice, dozen, million, billion are key tokens (RPL-442)", () => {
  const cases = [
    ["The worker retries zero times before it marks the batch as failed in the audit log.", "The worker retries three times before it marks the batch as failed in the audit log."],
    ["The worker retries once before it escalates the incident to the on-call engineer.", "The worker retries twice before it escalates the incident to the on-call engineer."],
    ["The index holds one billion rows for each tenant in the shared cluster today.", "The index holds one million rows for each tenant in the shared cluster today."],
    ["The queue keeps a dozen spare workers for every tenant in the shared cluster today.", "The queue keeps a hundred spare workers for every tenant in the shared cluster today."],
  ];
  for (const [original, draft] of cases) {
    const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
    assert.equal(report.verdict, "BLOCK", `수사 변경이 PASS됨: ${draft}`);
  }
});

// RPL-442 3: 어순 비교에서 영문 기능어는 제외한다. 구절 삽입(in every region)은 어순 역전이 아니다.
ok("TH-PC-042 inserting a phrase with English function words is not a word-order swap (RPL-442)", () => {
  const original = "The cache stores session data for each tenant in the shared cluster today.";
  const draft = "The cache in every region stores session data for each tenant in the shared cluster today.";
  const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
  assert.equal(report.verdict, "PASS", JSON.stringify(report.missing));
  assert.deepEqual(report.missing, []);
});

// RPL-442 MAJOR-1 회귀: 방향성 전치사(from·to·by·with·on·at)의 순서 역전은 어순 변경이므로 누락이다.
ok("TH-PC-043 directional preposition swaps (from/to) are order changes and BLOCK (RPL-442 MAJOR-1)", () => {
  const cases = [
    ["The service copies the nightly data from staging cluster to production cluster every night.", "The service copies the nightly data to staging cluster from production cluster every night."],
    ["The gateway forwards requests from clients to workers over the internal network today.", "The gateway forwards requests to clients from workers over the internal network today."],
  ];
  for (const [original, draft] of cases) {
    const report = checkPublishDraft(synthDoc(withFiller(draft)), { original: synthDoc(withFiller(original)) });
    assert.equal(report.verdict, "BLOCK", `방향 전치사 역전이 PASS됨: ${draft}`);
  }
});

// ── RPL-684: 시각 자료(그림·원본) ─────────────────────────────────────
// 모든 ID·경로는 가짜다. 임시 파일은 고유 임시 폴더에 만들고 끝나면 지운다.
const VIS = path.join(root, "fixtures", "tech-hive-publish", "visual");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rpl684-visual-"));
process.on("exit", () => fs.rmSync(tmpDir, { recursive: true, force: true }));
const visFile = (name) => path.join(VIS, name);
const localSize = (name) => fs.statSync(visFile(name)).size;
const localSha = (name) => crypto.createHash("sha256").update(fs.readFileSync(visFile(name))).digest("hex");
const manifestObj = () => JSON.parse(fs.readFileSync(visFile("manifest.json"), "utf8"));
const bodyHtml = () => fs.readFileSync(visFile("body.html"), "utf8");
const renderObj = () => JSON.parse(fs.readFileSync(visFile("render.json"), "utf8"));
const NAMES = ["fig.png", "page.html", "diagram.png", "diagram.svg"];

function attachmentsFor(overrides = {}, { contentId = "900001", names = NAMES, extra = [] } = {}) {
  const results = names.map((name, i) => ({
    id: `att${100 + i}`, title: name, status: "current", contentId, fileSize: localSize(name), version: { number: 1 },
    ...(overrides[name] || {}),
  }));
  return { data: { results: [...results, ...extra] } };
}

function downloadsFor(overrides = {}) {
  return new Map(NAMES.map((name) => [name, Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name] : localSha(name)]));
}

function localFor(manifest, { text = {} } = {}) {
  return new Map(manifest.files.map((f) => {
    const isText = /\.(html?|svg)$/i.test(f.name);
    const body = isText ? fs.readFileSync(visFile(f.name), "utf8") : null;
    return [f.name, { size: localSize(f.name), sha256: localSha(f.name), text: Object.prototype.hasOwnProperty.call(text, f.name) ? text[f.name] : body }];
  }));
}

function runVisual({ attachments, body, downloads, downloadsSameAsLocal, render, local, manifestRaw } = {}) {
  const manifest = parseVisualManifest(manifestRaw ?? manifestObj());
  return checkVisualPublish({
    manifest,
    attachments,
    body,
    downloads,
    downloadsSameAsLocal,
    local: local ?? localFor(manifest),
    render,
  });
}

const stepOf = (report, step) => report.steps.find((s) => s.step === step);
const fileStep = (report, name, step) => ({
  status: report.file_status.find((f) => f.name === name).steps[step],
  reason: report.findings.find((x) => x.kind === step && x.label === name)?.detail ?? "",
});
// 현재 본문의 수정 시각(getConfluenceContent 응답의 createdAt). 관찰 04:42보다 앞이다.
const fullBody = () => ({ html: bodyHtml(), id: "900001", updatedAt: "2026-12-30T04:00:00Z" });
const fullRender = () => renderObj().observations;

ok("TH-PC-050 visual: all five steps PASS gives COMPLETE; account NOT_RUN stays printed", () => {
  const pdfOnly = runVisual({
    attachments: normalizeAttachments(attachmentsFor()),
    body: fullBody(),
    downloads: downloadsFor(),
    render: parseRenderObservations(renderObj()),
  });
  assert.equal(pdfOnly.verdict, "COMPLETE", JSON.stringify(pdfOnly.findings));
  assert.equal(pdfOnly.web_screen_check, "NOT_RUN");
  assert.equal(pdfOnly.account_check, "NOT_RUN(이 검사기가 확인하지 않음)");
  const all = runVisual({
    attachments: normalizeAttachments(attachmentsFor()),
    body: fullBody(),
    downloads: downloadsFor(),
    render: parseRenderObservations({ observations: [{ surface: "pdf", observed_at: "2026-12-30T04:42:00Z", visible: NAMES }, { surface: "web", observed_at: "2026-12-30T04:43:00Z", visible: NAMES }] }),
  });
  assert.equal(all.verdict, "COMPLETE", JSON.stringify(all.findings));
  assert.deepEqual(all.steps.map((s) => s.status), ["PASS", "PASS", "PASS", "PASS", "PASS"]);
  assert.equal(all.web_screen_check, "PASS");
  assert.equal(all.resume, null);
});

ok("TH-PC-051 visual: a PDF-only observation keeps web NOT_RUN even when every figure is visible", () => {
  const report = runVisual({
    attachments: normalizeAttachments(attachmentsFor()),
    body: fullBody(),
    downloads: downloadsFor(),
    render: parseRenderObservations({ observations: [{ surface: "pdf", observed_at: "2026-12-30T04:42:00Z", visible: ["fig.png", "diagram.png"] }] }),
  });
  assert.equal(stepOf(report, "render").status, "PASS");
  assert.equal(report.web_screen_check, "NOT_RUN");
});

ok("TH-PC-052 visual: no render observation is NOT_RUN and a partial one is FAIL", () => {
  const base = { attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor() };
  assert.equal(stepOf(runVisual({ ...base }), "render").status, "NOT_RUN");
  // 기록 없음은 FAIL이 아니다. 확인 안 된 그림만 NOT_RUN으로 남는다(MINOR 1).
  const partial = runVisual({ ...base, render: parseRenderObservations({ observations: [{ surface: "pdf", observed_at: "2026-12-30T04:42:00Z", visible: ["fig.png"] }] }) });
  assert.equal(stepOf(partial, "render").status, "NOT_RUN");
  assert.equal(fileStep(partial, "fig.png", "render").status, "PASS");
  assert.equal(fileStep(partial, "diagram.png", "render").status, "NOT_RUN");
  assert.match(fileStep(partial, "diagram.png", "render").reason, /pdf 표면에 기록 없음/);
  // 보이지 않음으로 명시된 그림은 FAIL이다.
  const denied = runVisual({ ...base, render: parseRenderObservations({ observations: [{ surface: "pdf", observed_at: "2026-12-30T04:42:00Z", visible: ["fig.png"], not_visible: ["diagram.png"] }] }) });
  assert.equal(stepOf(denied, "render").status, "FAIL");
  assert.equal(fileStep(denied, "diagram.png", "render").status, "FAIL");
  assert.match(fileStep(denied, "diagram.png", "render").reason, /pdf 표면에서 보이지 않음/);
});

ok("TH-PC-053 visual: missing attachment, duplicate, size mismatch, other page and incomplete list are judged separately", () => {
  const render = { render: parseRenderObservations(renderObj()) };
  const missing = runVisual({ attachments: normalizeAttachments(attachmentsFor({}, { names: ["page.html", "diagram.png", "diagram.svg"] })), body: fullBody(), downloads: downloadsFor(), ...render });
  assert.equal(fileStep(missing, "fig.png", "attach").status, "FAIL");
  const dup = runVisual({ attachments: normalizeAttachments(attachmentsFor({}, { extra: [{ id: "att9", title: "fig.png", status: "current", contentId: "900001", fileSize: localSize("fig.png") }] })), body: fullBody(), downloads: downloadsFor(), ...render });
  assert.equal(fileStep(dup, "fig.png", "attach").status, "FAIL");
  assert.match(fileStep(dup, "fig.png", "attach").reason, /중복/);
  const size = runVisual({ attachments: normalizeAttachments(attachmentsFor({ "page.html": { fileSize: 1 } })), body: fullBody(), downloads: downloadsFor(), ...render });
  assert.equal(fileStep(size, "page.html", "attach").status, "FAIL");
  const other = runVisual({ attachments: normalizeAttachments(attachmentsFor({ "diagram.svg": { contentId: "900002" } })), body: fullBody(), downloads: downloadsFor(), ...render });
  assert.equal(fileStep(other, "diagram.svg", "attach").status, "FAIL");
  assert.match(fileStep(other, "diagram.svg", "attach").reason, /다른 페이지/);
  const incomplete = runVisual({
    attachments: normalizeAttachments({ data: { results: attachmentsFor({}, { names: ["page.html", "diagram.png", "diagram.svg"] }).data.results }, pageInfo: { hasNextPage: true } }),
    body: fullBody(),
    downloads: downloadsFor(),
    ...render,
  });
  assert.equal(fileStep(incomplete, "fig.png", "attach").status, "NOT_RUN", "a missing name in an incomplete list is not FAIL");
  const flat = normalizeAttachments({ results: [{ title: "a.png" }] });
  assert.equal(flat.incomplete, false);
  assert.equal(normalizeAttachments({ data: { results: [], cursor: "abc" } }).incomplete, true);
});

ok("TH-PC-054 visual: an old media ID left in the body after re-upload is FAIL", () => {
  const stale = fullBody();
  stale.html = stale.html.replace("11111111-1111-4111-8111-111111111111", "99999999-9999-4999-8999-999999999999");
  const report = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: stale, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(report, "fig.png", "body").status, "FAIL");
  assert.match(fileStep(report, "fig.png", "body").reason, /manifest와 다름/);
  assert.equal(fileStep(report, "diagram.png", "body").status, "PASS");
});

ok("TH-PC-055 visual: a figure that exists only as a media-group file card is not a picture (FAIL)", () => {
  const cardOnly = fullBody();
  cardOnly.html = cardOnly.html.replace(
    /<figure data-local-id="b"[\s\S]*?<\/figure>/,
    '<div data-type="media-group"><div data-type="media" data-media-type="file" data-id="11111111-1111-4111-8111-111111111111" data-collection="contentId-900001"></div></div>',
  );
  const report = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: cardOnly, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(report, "fig.png", "body").status, "FAIL");
  assert.match(fileStep(report, "fig.png", "body").reason, /파일 카드/);
});

ok("TH-PC-056 visual: a source without its media-group card or file name in the body is FAIL", () => {
  const noCard = fullBody();
  noCard.html = noCard.html.replace(/<div data-type="media-group"><div data-type="media" data-media-type="file" data-id="22222222[^]*?<\/div><\/div>/, "");
  const report = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: noCard, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(report, "page.html", "body").status, "FAIL");
  // 파일 이름이 본문 글자로만 적혀 있으면 열 수 있는 카드나 링크가 없으므로 FAIL이다(MAJOR 2).
  const named = { html: `${noCard.html}<p>원본 파일: page.html</p>`, id: "900001" };
  const named2 = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: named, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(named2, "page.html", "body").status, "FAIL");
  assert.match(fileStep(named2, "page.html", "body").reason, /파일 이름만 적혀 있고 열 수 있는 카드나 링크가 없음/);
  // 이 페이지의 첨부를 가리키는 실제 링크는 PASS다.
  const linked = { html: `${noCard.html}<p><a href="/wiki/download/attachments/900001/page.html">page.html</a></p>`, id: "900001" };
  const linked2 = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: linked, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(linked2, "page.html", "body").status, "PASS");
});

ok("TH-PC-057 visual: the attach-pending marker in the body is FAIL for that file and PARTIAL overall", () => {
  const pending = { html: `${bodyHtml()}<p>[시각 자료 첨부 예정: fig.png]</p>`, id: "900001" };
  const report = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: pending, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(report.verdict, "PARTIAL");
  assert.equal(fileStep(report, "fig.png", "body").status, "FAIL");
  assert.match(fileStep(report, "fig.png", "body").reason, /첨부 예정/);
});

ok("TH-PC-058 visual: a body that belongs to another page ID is FAIL for every file", () => {
  const report = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: { html: bodyHtml(), id: "900002" }, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.ok(report.file_status.every((f) => f.steps.body === "FAIL"));
});

ok("TH-PC-059 visual: download hash mismatch is FAIL, a missing downloaded file is NOT_RUN for that name only", () => {
  const mismatch = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor({ "fig.png": "0".repeat(64) }), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(mismatch, "fig.png", "download").status, "FAIL");
  assert.equal(stepOf(mismatch, "download").status, "FAIL");
  const none = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor({ "diagram.svg": null }), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(none, "diagram.svg", "download").status, "NOT_RUN");
  assert.equal(fileStep(none, "fig.png", "download").status, "PASS");
});

ok("TH-PC-060 visual: an HTML source that reads relative CSS, script or image is FAIL at prepare", () => {
  const manifest = parseVisualManifest(manifestObj());
  const local = localFor(manifest, { text: { "page.html": '<link rel="stylesheet" href="style.css"><script src="app.js"></script><style>body{background:url(bg.png)}</style>' } });
  const report = checkVisualPublish({ manifest, local });
  assert.equal(fileStep(report, "page.html", "prepare").status, "FAIL");
  assert.match(fileStep(report, "page.html", "prepare").reason, /상대 경로/);
  assert.doesNotMatch(JSON.stringify(report), /style\.css|app\.js|bg\.png/, "the reference values must not be printed");
  // #, data: 는 허용한다. 일반 a href는 대상이 아니다.
  assert.deepEqual(externalRefs('<a href="other.html">x</a><img src="data:image/png;base64,AAAA"><use href="#g"/><style>b{fill:url(#g)}</style>'), []);
  assert.deepEqual(externalRefs('<link href="https://cdn.invalid/x.css" rel="stylesheet">'), ["스타일·링크"]);
  assert.deepEqual(externalRefs('<img src="fig.png">'), ["이미지·미디어"]);
  assert.deepEqual(externalRefs('<style>@font-face{src:url("font.woff")}</style>'), ["CSS 글꼴·이미지"]);
});

ok("TH-PC-061 visual: a manifest with ../ in a name, a dangling source, or a bad media ID is rejected", () => {
  const cases = [
    (m) => { m.files[0].name = "../fig.png"; },
    (m) => { m.files[0].name = "sub/fig.png"; },
    (m) => { m.files[2].name = m.files[0].name; },
    (m) => { m.files[0].media_id = "not-a-uuid"; },
    (m) => { m.files[0].source = ["nothere.html"]; delete m.files[0].source_note; },
    (m) => { m.files[1].role = "image"; },
    (m) => { m.content_id = "abc"; },
    (m) => { m.files = []; },
  ];
  for (const edit of cases) {
    const m = manifestObj();
    edit(m);
    assert.throws(() => parseVisualManifest(m), (error) => error.name === "VisualInputError");
  }
  // 원본이 어떤 그림에도 연결되지 않으면 잘못된 manifest다 (page.html을 아무 그림도 가리키지 않게 한다).
  const unlinked = manifestObj();
  unlinked.files[0].source = ["diagram.svg"];
  unlinked.files[2].source = ["diagram.svg"];
  assert.throws(() => parseVisualManifest(unlinked), (error) => error.name === "VisualInputError");
  // 원본 없는 래스터 그림은 source_note로 대신할 수 있다.
  const raster = manifestObj();
  raster.files[0].source = [];
  raster.files[0].source_note = "raster-only";
  raster.files[1].source = undefined;
  raster.files[2].source = ["diagram.svg"];
  assert.throws(() => parseVisualManifest(raster), (error) => error.name === "VisualInputError", "page.html is still unlinked");
  raster.files.splice(1, 1);
  assert.doesNotThrow(() => parseVisualManifest(raster));
});

ok("TH-PC-062 visual: resume names only the failed files and the step to start from", () => {
  const attach = attachmentsFor({ "fig.png": { fileSize: 1 } });
  const report = runVisual({ attachments: normalizeAttachments(attach), body: fullBody(), downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(report.verdict, "PARTIAL");
  assert.equal(report.resume.from_step, "attach");
  assert.deepEqual(report.resume.files, ["fig.png"]);
  assert.deepEqual(report.resume.steps_for_these_files, ["attach", "body", "download", "render"]);
  assert.match(report.resume.advice[0].text, /미디어 ID가 바뀌므로/);
  // 앞 단계가 PASS인 파일은 다시 하라고 하지 않는다.
  assert.ok(!report.resume.files.includes("page.html"));
});

ok("TH-PC-063 visual: the printed report and JSON carry no URL, curl command or input body text", () => {
  const leaky = { html: `${bodyHtml()}<p>https://example.invalid/confluence/pages/900001?token=SECRET curl -H token</p>`, id: "900001" };
  const report = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: leaky, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  const text = `${JSON.stringify(report)}\n`;
  assert.doesNotMatch(text, /https?:\/\//);
  assert.doesNotMatch(text, /curl|SECRET|example\.invalid/);
});

ok("TH-PC-064 visual: a document with no figure keeps its previous verdict and adds no visual finding", () => {
  const plain = checkPublishDraft(original, { original });
  assert.equal(plain.verdict, "PASS");
  assert.deepEqual(extractUnits(original).filter((u) => u.kind === "visual"), []);
  assert.deepEqual(plain.render_unverified.filter((r) => r.kind === "visual"), []);
});

// 시각 자료 검사(check 확장). 승인 원본의 그림은 초안에 있어야 한다.
const FIG_ORIGINAL = "## 2. 디자인 시안\n\n![디자인 시안 PNG](fig.png)\n\n구조도는 아래 코드와 같다. 사용자는 세 단계로 이동한다.\n\n```ts\nconst step = 3;\n```\n";
ok("TH-PC-065 check: a body that drops the approved figure is BLOCK on the visual unit (RPL-684)", () => {
  const draft = "## 2. 디자인 시안\n\n구조도는 아래 코드와 같다. 사용자는 세 단계로 이동한다.\n\n```ts\nconst step = 3;\n```\n\n출처 https://example.invalid/source-page\n";
  const report = checkPublishDraft(draft, { original: FIG_ORIGINAL });
  assert.equal(report.verdict, "BLOCK");
  assert.ok(report.missing.some((m) => m.kind === "visual" && m.label === "그림: fig.png"), JSON.stringify(report.missing));
});

ok("TH-PC-066 check: a body with the remote figure reference is PASS for the visual unit and lists it as render_unverified", () => {
  const draft = "## 2. 디자인 시안\n\n![디자인 시안 PNG](https://example.invalid/fig.png)\n\n구조도는 아래 코드와 같다. 사용자는 세 단계로 이동한다.\n\n```ts\nconst step = 3;\n```\n\n출처 https://example.invalid/source-page\n";
  const report = checkPublishDraft(draft, { original: FIG_ORIGINAL });
  assert.equal(report.missing.filter((m) => m.kind === "visual").length, 0, JSON.stringify(report.missing));
  assert.ok(report.render_unverified.some((r) => r.kind === "visual" && r.label === "그림: fig.png"));
});

ok("TH-PC-067 check: a pending-attach marker is render_unverified 첨부 전, not BLOCK", () => {
  const draft = "## 2. 디자인 시안\n\n[시각 자료 첨부 예정: fig.png]\n\n구조도는 아래 코드와 같다. 사용자는 세 단계로 이동한다.\n\n```ts\nconst step = 3;\n```\n\n출처 https://example.invalid/source-page\n";
  const report = checkPublishDraft(draft, { original: FIG_ORIGINAL });
  assert.equal(report.missing.filter((m) => m.kind === "visual").length, 0, JSON.stringify(report.missing));
  assert.ok(report.render_unverified.some((r) => r.kind === "visual" && r.detail === "첨부 전"));
});

ok("TH-PC-068 check: a figure inside a code example or a file card does not count as a picture", () => {
  const codeOnly = "## 2. 디자인 시안\n\n구조도는 아래 코드와 같다. 사용자는 세 단계로 이동한다.\n\n```md\n![디자인 시안 PNG](fig.png)\n```\n\n```ts\nconst step = 3;\n```\n\n출처 https://example.invalid/source-page\n";
  const report = checkPublishDraft(codeOnly, { original: FIG_ORIGINAL });
  assert.ok(report.missing.some((m) => m.kind === "visual" && m.label === "그림: fig.png"), "code example must not satisfy the figure");
  const cardOnly = `${codeOnly}\n<div data-type="media-group"><div data-type="media" data-media-type="file" data-id="11111111-1111-4111-8111-111111111111" data-collection="contentId-900001" data-alt="fig.png"></div></div>\n`;
  const card = checkPublishDraft(cardOnly, { original: FIG_ORIGINAL });
  assert.ok(card.missing.some((m) => m.kind === "visual"), "file card must not satisfy the figure");
});

ok("TH-PC-069 check: an unnamed SVG in the approved original is matched by count", () => {
  const original = "## 개요\n\n<svg width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\"/></svg>\n\n본문 문장이 여기에 있다. 다른 문장도 있다.\n";
  const withSvg = "## 개요\n\n<svg width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\"/></svg>\n\n본문 문장이 여기에 있다. 다른 문장도 있다.\n";
  const without = "## 개요\n\n본문 문장이 여기에 있다. 다른 문장도 있다.\n";
  assert.equal(checkPublishDraft(withSvg, { original }).missing.filter((m) => m.kind === "visual").length, 0);
  assert.ok(checkPublishDraft(without, { original }).missing.some((m) => m.kind === "visual"));
});

ok("TH-PC-070 visual scanners stay linear on unclosed image and marker openers (RPL-373)", () => {
  const inputs = {
    "markdown image openers": "![".repeat(60000),
    "img openers": "<img".repeat(40000),
    "ac:image openers": "<ac:image ".repeat(20000),
    "marker without close": "[시각 자료 첨부 예정:".repeat(12000),
    "url() openers": "url(".repeat(40000),
    "tag openers without >": "<figure data-type=\"media\"".repeat(9000),
    "link-heavy body": "<a href=\"/wiki/download/attachments/900001/x.png\">x</a>".repeat(8000),
    "unclosed anchors": "<a href=\"/wiki/download/attachments/900001/x\">".repeat(20000),
    "unclosed comments": "<!--".repeat(30000),
  };
  for (const [name, doc] of Object.entries(inputs)) {
    const t0 = performance.now();
    checkPublishDraft(doc, { original: doc });
    checkPublishDraft(doc, { original: `${doc}\n## 제목 ##` });
    externalRefs(doc);
    runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: { html: doc, id: "900001", updatedAt: "2026-12-30T04:00:00Z" }, downloads: downloadsFor() });
    const ms = performance.now() - t0;
    assert.ok(ms < 1500, `${name}: ${ms.toFixed(0)}ms`);
  }
});

ok("TH-PC-071 visual fixtures hold only fake IDs and no local paths or URLs", () => {
  for (const name of fs.readdirSync(VIS)) {
    // 표준 SVG 네임스페이스 URL 하나만 허용한다.
    const body = fs.readFileSync(visFile(name)).toString("latin1").split("http://www.w3.org/2000/svg").join("");
    assert.doesNotMatch(body, /\/home\/|\/tmp\/|\/root\/|https?:\/\//, `${name} contains a path or URL`);
  }
});

// CLI 종료 코드와 출력 (임시 폴더에 JSON 입력을 만든다).
function writeTmp(name, content) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}
function runCli(args) {
  return spawnSync(process.execPath, [gate, ...args], { encoding: "utf8" });
}
const cliInputs = () => ({
  attachments: writeTmp("attachments.json", attachmentsFor()),
  // 응답 JSON 형식: 수정 시각(createdAt)이 있어야 렌더 관찰을 현재 본문에 붙일 수 있다.
  body: writeTmp("body.json", { data: { id: "900001", body: { value: bodyHtml() }, metadata: { version: { createdAt: "2026-12-30T04:00:00Z" } } } }),
  downloads: (() => {
    const dir = path.join(tmpDir, "downloads");
    fs.mkdirSync(dir, { recursive: true });
    for (const name of NAMES) fs.copyFileSync(visFile(name), path.join(dir, name));
    return dir;
  })(),
  render: writeTmp("render.json", renderObj()),
});

ok("TH-PC-072 CLI visual: COMPLETE exits 0, PARTIAL exits 3, bad manifest exits 2, and the output has no path", () => {
  const inputs = cliInputs();
  const complete = runCli(["visual", "--manifest", visFile("manifest.json"), "--attachments", inputs.attachments, "--body", inputs.body, "--downloads", inputs.downloads, "--render", inputs.render]);
  // render.json은 pdf 관찰 1개라 web NOT_RUN이고, diagram.png가 pdf에 보였으므로 COMPLETE여야 한다.
  assert.equal(complete.status, 0, complete.stdout + complete.stderr);
  assert.match(complete.stdout, /web 화면 확인: NOT_RUN/);
  assert.match(complete.stdout, /다른 계정 권한 확인: NOT_RUN/);
  assert.ok(!complete.stdout.includes(tmpDir) && !complete.stdout.includes(VIS), "no local path in output");
  const partial = runCli(["visual", "--manifest", visFile("manifest.json"), "--attachments", inputs.attachments, "--body", inputs.body]);
  assert.equal(partial.status, 3);
  assert.match(partial.stdout, /download: NOT_RUN/);
  const badManifest = writeTmp("bad.json", { schema: 1, content_id: "900001", files: [{ name: "../x.png", role: "preview", path: "x.png", media_id: "11111111-1111-4111-8111-111111111111", source_note: "raster" }] });
  const bad = runCli(["visual", "--manifest", badManifest]);
  assert.equal(bad.status, 2);
  assert.equal(runCli(["visual"]).status, 2);
  const json = runCli(["visual", "--manifest", visFile("manifest.json"), "--json"]);
  assert.equal(json.status, 3);
  assert.equal(JSON.parse(json.stdout).verdict, "PARTIAL");
});

// ── RPL-684 보완(코디네이터 지시): 이름 없는 저장 그림, 로컬 경로, 미디어 ID 없음, 재개 안내, 낡은 증거, 같은 실제 경로, 훅 ──
const { evaluateHook } = await import(gate);
const { formatVisualReport } = await import(path.join(root, "scripts", "lib", "tech-hive-publish-check.mjs"));
const LOCAL_MSG = "로컬 경로 그림은 게시되지 않음. 첨부 예정 표시나 첨부 그림으로 바꾸세요";
const NAME_UNKNOWN_MSG = "이름을 알 수 없어 개수로 대응. visual 검사로 확인";
const ORIG_NAMED = "## 2. 디자인 시안\n\n![시안](fig.png)\n\n구조도는 아래 코드와 같다. 사용자는 세 단계로 이동한다.\n\n```ts\nconst step = 3;\n```\n";
const TAIL = "\n구조도는 아래 코드와 같다. 사용자는 세 단계로 이동한다.\n\n```ts\nconst step = 3;\n```\n\n출처 https://example.invalid/source-page\n";
const draftWith = (figureLine) => `## 2. 디자인 시안\n\n${figureLine}\n${TAIL}`;
const STORED_FIGURE = '<figure data-type="media-single"><div data-type="media" data-media-type="file" data-id="11111111-1111-4111-8111-111111111111" data-collection="contentId-900001" data-alt="디자인 시안 PNG (폭 375px)"></div></figure>';

ok("TH-PC-073 check: a stored figure with only an id and description matches an original figure by count; two figures need two (RPL-684)", () => {
  const one = checkPublishDraft(draftWith(STORED_FIGURE), { original: ORIG_NAMED });
  assert.equal(one.missing.filter((m) => m.kind === "visual").length, 0, JSON.stringify(one.missing));
  assert.ok(one.render_unverified.some((r) => r.kind === "visual" && r.detail === NAME_UNKNOWN_MSG));
  const twoOriginals = `${ORIG_NAMED}\n![구조도](structure.png)\n`;
  const short = checkPublishDraft(draftWith(STORED_FIGURE), { original: twoOriginals });
  assert.equal(short.missing.filter((m) => m.kind === "visual").length, 1, "two originals, one stored figure must stay BLOCK");
  // 이름이 다른 것으로 확인된 그림과는 맞추지 않는다.
  const other = checkPublishDraft(draftWith("![시안](https://example.invalid/other.png)"), { original: ORIG_NAMED });
  assert.ok(other.missing.some((m) => m.kind === "visual" && m.label === "그림: fig.png"));
});

ok("TH-PC-074 check: a local-path or data: figure is not published, so it does not satisfy the original (RPL-684)", () => {
  for (const line of ["![시안](fig.png)", "<img src=\"./fig.png\">"]) {
    const report = checkPublishDraft(draftWith(line), { original: ORIG_NAMED });
    const m = report.missing.find((x) => x.kind === "visual" && x.label === "그림: fig.png");
    assert.ok(m, line);
    assert.equal(m.detail, LOCAL_MSG);
  }
  const data = checkPublishDraft(draftWith("<img src=\"data:image/png;base64,AAAA\">"), { original: ORIG_NAMED });
  assert.ok(data.missing.some((x) => x.kind === "visual" && x.label === "그림: fig.png"));
});

ok("TH-PC-075 visual: a manifest without media IDs is accepted; the body step is NOT_RUN and COMPLETE is impossible (RPL-684)", () => {
  const raw = manifestObj();
  delete raw.files[0].media_id;
  raw.files[1].media_id = null;
  assert.doesNotThrow(() => parseVisualManifest(raw));
  const report = runVisual({
    manifestRaw: raw,
    attachments: normalizeAttachments(attachmentsFor()),
    body: fullBody(),
    downloads: downloadsFor(),
    render: parseRenderObservations(renderObj()),
  });
  assert.equal(fileStep(report, "fig.png", "body").status, "NOT_RUN");
  assert.equal(fileStep(report, "fig.png", "body").reason, "미디어 ID 없음");
  assert.equal(fileStep(report, "page.html", "body").status, "NOT_RUN");
  assert.notEqual(report.verdict, "COMPLETE");
  const noBody = runVisual({ manifestRaw: raw, attachments: normalizeAttachments(attachmentsFor()), downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(noBody, "fig.png", "body").reason, "본문 미제공");
  // 업로드 전에도 CLI가 준비 단계를 돌려 준다(종료 3, 나머지는 NOT_RUN).
  const pre = raw;
  for (const f of pre.files) f.path = visFile(f.name);
  const cli = runCli(["visual", "--manifest", writeTmp("no-media-id.json", pre)]);
  assert.equal(cli.status, 3, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /prepare: PASS/);
  assert.match(cli.stdout, /body: NOT_RUN/);
});

ok("TH-PC-076 visual: resume advice follows the attach result per file (NOT_RUN: list again; duplicate: person checks; missing or size: upload now) (RPL-684)", () => {
  const base = { body: fullBody(), downloads: downloadsFor(), render: parseRenderObservations(renderObj()) };
  const adviceOf = (report, name) => report.resume.advice.find((a) => a.file === name).text;
  const incomplete = runVisual({ ...base, attachments: normalizeAttachments({ data: { results: attachmentsFor({}, { names: ["page.html", "diagram.png", "diagram.svg"] }).data.results }, pageInfo: { hasNextPage: true } }) });
  assert.match(adviceOf(incomplete, "fig.png"), /다시 올리지 마세요/);
  const dup = runVisual({ ...base, attachments: normalizeAttachments(attachmentsFor({}, { extra: [{ id: "att9", title: "fig.png", status: "current", contentId: "900001", fileSize: localSize("fig.png") }] })) });
  assert.match(adviceOf(dup, "fig.png"), /사람이 확인/);
  const size = runVisual({ ...base, attachments: normalizeAttachments(attachmentsFor({ "fig.png": { fileSize: 1 } })) });
  assert.match(adviceOf(size, "fig.png"), /지금 올리세요/);
  const missing = runVisual({ ...base, attachments: normalizeAttachments(attachmentsFor({}, { names: ["page.html", "diagram.png", "diagram.svg"] })) });
  assert.match(adviceOf(missing, "fig.png"), /지금 올리세요/);
  // 준비 실패는 지금 고치라는 안내를 유지한다.
  const manifest = parseVisualManifest(manifestObj());
  const local = localFor(manifest);
  local.set("fig.png", { size: null, sha256: null, text: null });
  const prep = runVisual({ ...base, local, attachments: normalizeAttachments(attachmentsFor()) });
  assert.equal(prep.resume.from_step, "prepare");
  assert.match(adviceOf(prep, "fig.png"), /지금 고친 뒤/);
});

ok("TH-PC-077 visual: a render seen before the body's last edit is not evidence; an HTML body reports its edit time as unknown (RPL-684)", () => {
  const stored = { html: bodyHtml(), id: "900001", updatedAt: "2026-12-30T05:00:00Z" };
  const stale = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: stored, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(fileStep(stale, "fig.png", "render").reason, "본문 마지막 수정 전 관찰");
  assert.equal(stale.web_screen_check, "NOT_RUN");
  assert.equal(stale.verdict, "PARTIAL");
  const fresh = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: { ...stored, updatedAt: "2026-12-30T04:00:00Z" }, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(stepOf(fresh, "render").status, "PASS");
  assert.equal(fresh.verdict, "COMPLETE");
  const html = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: { html: bodyHtml(), id: "900001", updatedAt: null }, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(html.body_time_check, "미확인");
  assert.match(formatVisualReport(html), /본문 수정 시각 미확인/);
  // 수정 시각을 모르면 관찰을 현재 본문에 붙일 수 없으므로 렌더는 NOT_RUN, 전체는 PARTIAL이다(MAJOR 1).
  assert.equal(html.verdict, "PARTIAL");
  assert.equal(fileStep(html, "fig.png", "render").status, "NOT_RUN");
});

ok("TH-PC-078 visual: a download that is the same real file as the local original is not download evidence (RPL-684)", () => {
  const same = runVisual({
    attachments: normalizeAttachments(attachmentsFor()),
    body: fullBody(),
    downloads: downloadsFor(),
    downloadsSameAsLocal: new Set(["fig.png"]),
    render: parseRenderObservations(renderObj()),
  });
  assert.equal(fileStep(same, "fig.png", "download").status, "NOT_RUN");
  assert.match(fileStep(same, "fig.png", "download").reason, /같은 경로/);
  assert.equal(fileStep(same, "page.html", "download").status, "PASS");
});

ok("TH-PC-079 hook path: a registered figure original lets an update with the stored figure through and denies one without it (RPL-684)", () => {
  const hookState = fs.mkdtempSync(path.join(tmpDir, "hook-"));
  const hookEnv = { ...process.env, XDG_STATE_HOME: hookState, HOME: hookState, XDG_CONFIG_HOME: path.join(hookState, "cfg") };
  const hookOriginal = writeTmp("hook-original.md", ORIG_NAMED + TAIL);
  const reg = spawnSync(process.execPath, [gate, "register", "--original", hookOriginal, "--content-id", "900001"], { encoding: "utf8", env: hookEnv });
  assert.equal(reg.status, 0, reg.stderr);
  const call = (body) => evaluateHook(JSON.stringify({
    tool_name: "mcp__atlassian__updateConfluenceContent",
    tool_input: { contentId: "900001", body, contentFormat: "markdown" },
  }), hookEnv);
  const withFigure = `## 2. 디자인 시안\n\n${STORED_FIGURE}\n${TAIL}`;
  const allowed = call(withFigure);
  assert.notEqual(allowed?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(allowed));
  const denied = call(`## 2. 디자인 시안\n${TAIL}`);
  assert.equal(denied?.hookSpecificOutput?.permissionDecision, "deny");
});

ok("TH-PC-080 CLI visual: a symlinked download to the local original is NOT_RUN, not PASS (RPL-684)", () => {
  const inputs = cliInputs();
  const linkDir = path.join(tmpDir, "links");
  fs.mkdirSync(linkDir, { recursive: true });
  for (const name of NAMES) fs.symlinkSync(visFile(name), path.join(linkDir, name));
  const r = runCli(["visual", "--manifest", visFile("manifest.json"), "--attachments", inputs.attachments, "--body", inputs.body, "--downloads", linkDir, "--render", inputs.render]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /download: NOT_RUN/);
  assert.match(r.stdout, /같은 경로/);
});

// ── RPL-684 회귀(코디네이터 지시): 본문에 남은 첨부 예정 표시는 manifest 밖이어도 COMPLETE가 될 수 없다 ──
ok("TH-PC-081 visual: an attach-pending marker naming a file outside the manifest, or a broken marker, keeps body FAIL and PARTIAL (RPL-684)", () => {
  const good = { attachments: normalizeAttachments(attachmentsFor()), downloads: downloadsFor(), render: parseRenderObservations(renderObj()) };
  for (const marker of ["[시각 자료 첨부 예정: other.png]", "[시각 자료 첨부 예정: fig.png", "[시각 자료 첨부 예정:]"]) {
    const report = runVisual({ ...good, body: { html: `${bodyHtml()}\n<p>${marker}</p>`, id: "900001" } });
    assert.equal(report.verdict, "PARTIAL", marker);
    assert.equal(stepOf(report, "body").status, "FAIL", marker);
    assert.match(stepOf(report, "body").detail, /manifest에 없는 첨부 예정 표시가 남아 있음/);
    assert.ok(report.findings.some((f) => f.kind === "body" && /manifest에 없는/.test(f.detail)), marker);
    assert.ok(report.resume, "resume must not look empty");
    assert.ok(report.resume.advice.some((a) => /manifest에 추가해 올리거나/.test(a.text)), marker);
  }
  const named = runVisual({ ...good, body: { html: `${bodyHtml()}\n<p>[시각 자료 첨부 예정: other.png]</p>`, id: "900001" } });
  assert.match(stepOf(named, "body").detail, /other\.png/);
  assert.deepEqual(named.resume.unlisted_markers, ["other.png"]);
  // 표시가 없으면 기존처럼 COMPLETE다.
  const clean = runVisual({ ...good, body: fullBody(), render: parseRenderObservations(renderObj()) });
  assert.equal(clean.verdict, "COMPLETE");
});

ok("TH-PC-082 CLI visual: a leftover marker for a file outside the manifest exits 3 and names it (RPL-684)", () => {
  const inputs = cliInputs();
  const bodyFile = writeTmp("body-marker.html", `${bodyHtml()}\n<p>[시각 자료 첨부 예정: other.png]</p>`);
  const r = runCli(["visual", "--manifest", visFile("manifest.json"), "--attachments", inputs.attachments, "--body", bodyFile, "--downloads", inputs.downloads, "--render", inputs.render]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /body: FAIL/);
  assert.match(r.stdout, /manifest 밖 표시 other\.png/);
});

// PR 925 외부 검수 지적 4건(RPL-684). MAJOR 1: 본문 수정 시각을 확인하지 못하면 관찰을 쓰지 않는다.
ok("TH-PC-083 visual: a body without a readable edit time treats every observation as unusable; PARTIAL with the reason and advice (RPL-684 MAJOR 1)", () => {
  const timeless = { html: bodyHtml(), id: "900001" };
  const r = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: timeless, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(r.verdict, "PARTIAL");
  assert.equal(r.body_time_check, "미확인");
  assert.equal(r.web_screen_check, "NOT_RUN");
  assert.notEqual(r.pdf_check, "PASS");
  assert.equal(fileStep(r, "fig.png", "render").status, "NOT_RUN");
  assert.equal(fileStep(r, "fig.png", "render").reason, "본문 수정 시각을 확인하지 못해 현재 본문의 관찰인지 알 수 없음");
  assert.equal(r.resume.advice.find((a) => a.file === "fig.png").text, "getConfluenceContent 응답 JSON을 --body로 주세요. 본문 수정 시각(metadata.version.createdAt)이 있어야 관찰을 현재 본문과 비교할 수 있습니다.");
});

ok("TH-PC-084 visual: an unreadable edit time string is 미확인 and gives PARTIAL, not COMPLETE (RPL-684 MAJOR 1)", () => {
  const bad = { html: bodyHtml(), id: "900001", updatedAt: "not-a-date" };
  const r = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: bad, downloads: downloadsFor(), render: parseRenderObservations(renderObj()) });
  assert.equal(r.body_time_check, "미확인");
  assert.equal(r.verdict, "PARTIAL");
});

ok("TH-PC-085 visual: the same old observation is COMPLETE only with a timed body the observation came after (RPL-684 MAJOR 1 contrast)", () => {
  const base = { attachments: normalizeAttachments(attachmentsFor()), downloads: downloadsFor(), render: parseRenderObservations(renderObj()) };
  assert.equal(runVisual({ ...base, body: fullBody() }).verdict, "COMPLETE");
  const late = { html: bodyHtml(), id: "900001", updatedAt: "2026-12-30T05:00:00Z" };
  const lateR = runVisual({ ...base, body: late });
  assert.equal(lateR.verdict, "PARTIAL");
  assert.equal(fileStep(lateR, "fig.png", "render").status, "NOT_RUN");
});

ok("TH-PC-086 CLI visual: a body file without a readable edit time exits 3 and prints the reason (RPL-684 MAJOR 1)", () => {
  const inputs = cliInputs();
  const bodyFile = writeTmp("body-timeless.json", { data: { id: "900001", body: { value: bodyHtml() } } });
  const r = runCli(["visual", "--manifest", visFile("manifest.json"), "--attachments", inputs.attachments, "--body", bodyFile, "--downloads", inputs.downloads, "--render", inputs.render]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /본문 수정 시각을 확인하지 못해 현재 본문의 관찰인지 알 수 없음/);
  assert.match(r.stdout, /본문 수정 시각 미확인/);
});

// MAJOR 2: 파일 이름이 글자로만 있으면 통과하지 않는다. 이 페이지 첨부를 가리키는 실제 링크만 통과한다.
const linkPreview = { name: "a&b 그림.png", role: "preview", path: "link-fig.png", media_id: "66666666-6666-4666-8666-666666666666", source: ["a&b 메모.md"] };
const linkManifest = { schema: 1, content_id: "900001", files: [linkPreview, { name: "a&b 메모.md", role: "source", path: "link-source.md", media_id: "55555555-5555-4555-8555-555555555555" }] };
const linkLocal = () => new Map([["a&b 메모.md", { size: 10, sha256: "abc", text: null }]]);
function linkBodyStep(anchorHtml) {
  const r = runVisual({
    manifestRaw: linkManifest,
    attachments: { results: [{ id: "a1", title: "a&b 메모.md", status: "current", contentId: "900001", fileSize: 10 }] },
    body: { html: `<p>${anchorHtml ?? "본문 a&amp;b 메모.md"}</p>`, id: "900001", updatedAt: "2026-12-30T04:00:00Z" },
    downloads: new Map([["a&b 메모.md", "abc"]]),
    local: linkLocal(),
  });
  return fileStep(r, "a&b 메모.md", "body");
}
const goodPath = "/wiki/download/attachments/900001/" + encodeURIComponent("a&b 메모.md");
const goodHref = goodPath.replace(/&/g, "&amp;");

ok("TH-PC-087 body: a file name written only as text is FAIL with the no-card-or-link reason (RPL-684 MAJOR 2)", () => {
  const s = linkBodyStep(null);
  assert.equal(s.status, "FAIL");
  assert.equal(s.reason, "파일 이름만 적혀 있고 열 수 있는 카드나 링크가 없음");
});

ok("TH-PC-088 body: links that do not point at this page's attachment are FAIL (other page, other file, other host, scheme, empty text, comment, broken %) (RPL-684 MAJOR 2)", () => {
  const cases = {
    "other page": `<a href="/wiki/download/attachments/777777/${encodeURIComponent("a&amp;b 메모.md")}">a&amp;b 메모.md</a>`,
    "other file": `<a href="/wiki/download/attachments/900001/other.png">a&amp;b 메모.md</a>`,
    "lookalike host": `<a href="https://evil-atlassian.net${goodHref}">x</a>`,
    "suffix host": `<a href="https://atlassian.net.example.com${goodHref}">x</a>`,
    "http scheme": `<a href="http://a.atlassian.net${goodHref}">x</a>`,
    "javascript scheme": `<a href="javascript:alert(1)">a&amp;b 메모.md</a>`,
    "empty link text": `<a href="${goodHref}"></a>`,
    "link inside a comment": `<!-- <a href="${goodHref}">a&amp;b 메모.md</a> -->`,
    "broken percent encoding": `<a href="/wiki/download/attachments/900001/%E0%A4%A">a&amp;b 메모.md</a>`,
  };
  for (const [label, html] of Object.entries(cases)) {
    const s = linkBodyStep(html);
    assert.equal(s.status, "FAIL", `${label}: ${s.status} ${s.reason}`);
  }
});

ok("TH-PC-089 body: a real link to this page's attachment passes, including a relative path and an https *.atlassian.net link with a query (RPL-684 MAJOR 2 contrast)", () => {
  assert.equal(linkBodyStep(`<a href="${goodHref}">a&amp;b 메모.md</a>`).status, "PASS");
  assert.equal(linkBodyStep(`<a href="https://site.atlassian.net${goodHref}?x=1">a&amp;b 메모.md</a>`).status, "PASS");
});

ok("TH-PC-090 body: a link with a file name but no media id is NOT_RUN by the existing media id contract (RPL-684 MAJOR 2)", () => {
  const r = runVisual({
    manifestRaw: { schema: 1, content_id: "900001", files: [{ ...linkPreview, media_id: "66666666-6666-4666-8666-666666666666" }, { name: "a&b 메모.md", role: "source", path: "link-source.md" }] },
    attachments: { results: [{ id: "a1", title: "a&b 메모.md", status: "current", contentId: "900001", fileSize: 10 }] },
    body: { html: `<p><a href="${goodHref}">a&amp;b 메모.md</a></p>`, id: "900001", updatedAt: "2026-12-30T04:00:00Z" },
    downloads: new Map([["a&b 메모.md", "abc"]]),
    local: linkLocal(),
  });
  assert.equal(fileStep(r, "a&b 메모.md", "body").status, "NOT_RUN");
});

ok("TH-PC-098 body: only the real href attribute counts; data-href or quoted text containing href= does not, while href in any position with either quote does (RPL-684 PR 925 follow-up)", () => {
  const decoy = {
    "data-href before href": `<a data-href="${goodHref}" href="https://example.com/x">a&amp;b 메모.md</a>`,
    "href inside another attribute value": `<a title='x href="${goodHref}"' href="https://example.com/x">a&amp;b 메모.md</a>`,
  };
  for (const [label, html] of Object.entries(decoy)) {
    const s = linkBodyStep(html);
    assert.equal(s.status, "FAIL", `${label}: ${s.status} ${s.reason}`);
  }
  assert.equal(linkBodyStep(`<a class="x" href="${goodHref}">a&amp;b 메모.md</a>`).status, "PASS", "href after another double-quoted attribute");
  assert.equal(linkBodyStep(`<a href='${goodHref}' class="x">a&amp;b 메모.md</a>`).status, "PASS", "single-quoted href first");
  assert.equal(linkBodyStep(`<a class='x' data-x=y href='${goodHref}'>a&amp;b 메모.md</a>`).status, "PASS", "unquoted and single-quoted neighbours");
});

ok("TH-PC-099 imgTags matches the old <img\\b[^>]{0,2000}> regex on boundary inputs: unclosed, 2000-char window, <imgx, uppercase, adjacent tags (RPL-373 linear scan)", () => {
  const oldMatches = (t) => [...t.matchAll(/<img\b[^>]{0,2000}>/gi)].map((m) => [m.index, m.index + m[0].length]);
  const cases = [
    "<img src='a.png'>",
    "<img",
    "<img" + "a".repeat(1999) + ">",
    "<img" + "a".repeat(2000) + ">",
    "<img" + "a".repeat(2001) + ">",
    "<img" + "a".repeat(2001) + "<img src='b.png'>",
    "<imgx src='a'>",
    "<img-x src=a>",
    "<IMG SRC=A.PNG>",
    "<img src=a><img src=b>",
    "<img src='a'<img>",
    "<img" + "\n".repeat(10) + ">",
    "<img".repeat(50),
    "x<img src=a>y<img",
  ];
  for (const t of cases) {
    const got = imgTags(t).map((x) => [x.at, x.end]);
    assert.deepEqual(got, oldMatches(t), JSON.stringify(t.slice(0, 40)));
  }
});

// MINOR 1: 그림별 상태(보임 / 보이지 않음 / 기록 없음)와 표면별 합치기.
const obsRow = (surface, observed_at, visible, not_visible) => ({ surface, observed_at, visible, ...(not_visible ? { not_visible } : {}) });
const renderOf = (observations) => parseRenderObservations({ observations });

ok("TH-PC-091 render: not_visible must be an array with no name in visible of the same observation, else input error (RPL-684 MINOR 1)", () => {
  assert.throws(() => renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"], "diagram.png")]), (e) => e.name === "VisualInputError");
  assert.throws(() => renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"], ["fig.png"])]), (e) => e.name === "VisualInputError");
  assert.deepEqual(renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"])])[0].not_visible, []);
});

ok("TH-PC-092 render: pdf and web records are not mixed; a 1 and 1 split uses pdf and leaves the other figure NOT_RUN (RPL-684 MINOR 1)", () => {
  const r = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor(),
    render: renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"]), obsRow("web", "2026-12-30T04:43:00Z", ["diagram.png"])]) });
  assert.equal(r.verdict, "PARTIAL");
  assert.equal(fileStep(r, "fig.png", "render").status, "PASS");
  assert.equal(fileStep(r, "diagram.png", "render").status, "NOT_RUN");
  assert.match(fileStep(r, "diagram.png", "render").reason, /pdf 표면에 기록 없음/);
});

ok("TH-PC-093 render: one surface showing every figure is PASS even when the other surface has nothing (RPL-684 MINOR 1)", () => {
  const r = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor(),
    render: renderOf([obsRow("web", "2026-12-30T04:42:00Z", ["fig.png", "diagram.png"])]) });
  assert.equal(stepOf(r, "render").status, "PASS");
  assert.equal(r.verdict, "COMPLETE");
  assert.equal(r.web_screen_check, "PASS");
  assert.equal(r.pdf_check, "NOT_RUN");
});

ok("TH-PC-094 render: a figure explicitly not visible on either surface is FAIL even when the other surface shows all figures (RPL-684 MINOR 1)", () => {
  const r = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor(),
    render: renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png", "diagram.png"]), obsRow("web", "2026-12-30T04:43:00Z", ["fig.png"], ["diagram.png"])]) });
  assert.equal(fileStep(r, "diagram.png", "render").status, "FAIL");
  assert.match(fileStep(r, "diagram.png", "render").reason, /web 표면에서 보이지 않음/);
  assert.equal(stepOf(r, "render").status, "FAIL");
  assert.equal(r.verdict, "PARTIAL");
});

ok("TH-PC-095 render: the latest explicit record per figure wins; at the same time not_visible wins (RPL-684 MINOR 1)", () => {
  const later = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor(),
    render: renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"]), obsRow("pdf", "2026-12-30T04:50:00Z", [], ["fig.png"])]) });
  assert.equal(fileStep(later, "fig.png", "render").status, "FAIL");
  const tie = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor(),
    render: renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"]), obsRow("pdf", "2026-12-30T04:42:00Z", [], ["fig.png"])]) });
  assert.equal(fileStep(tie, "fig.png", "render").status, "FAIL");
});

ok("TH-PC-096 render: resume lists only the figures not yet confirmed (RPL-684 MINOR 1)", () => {
  const r = runVisual({ attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor(),
    render: renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"])]) });
  assert.equal(r.resume.from_step, "render");
  assert.deepEqual(r.resume.files, ["diagram.png"]);
});

// MINOR 2: pdf_check와 범위 문구.
ok("TH-PC-097 pdf_check follows the web rule (all visible PASS, explicitly hidden FAIL, else NOT_RUN); COMPLETE prints the scope line and JSON has scope (RPL-684 MINOR 2)", () => {
  const base = { attachments: normalizeAttachments(attachmentsFor()), body: fullBody(), downloads: downloadsFor() };
  const all = runVisual({ ...base, render: renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png", "diagram.png"])]) });
  assert.equal(all.pdf_check, "PASS");
  assert.equal(all.verdict, "COMPLETE");
  assert.match(formatVisualReport(all), /완료 범위: 파일·첨부·본문·다운로드와 PDF 또는 웹 한 화면의 그림 표시까지입니다\. 모든 브라우저와 다른 계정 권한은 확인하지 않았습니다\./);
  assert.match(all.scope, /다른 계정 권한은 확인하지 않았습니다/);
  const hidden = runVisual({ ...base, render: renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"], ["diagram.png"])]) });
  assert.equal(hidden.pdf_check, "FAIL");
  const none = runVisual({ ...base, render: renderOf([obsRow("pdf", "2026-12-30T04:42:00Z", ["fig.png"])]) });
  assert.equal(none.pdf_check, "NOT_RUN");
  assert.doesNotMatch(formatVisualReport(none), /완료 범위/);
});

console.log(`tech-hive publish check: ${passed} PASS (offline fixtures; real Confluence write and rendering NOT_RUN)`);
