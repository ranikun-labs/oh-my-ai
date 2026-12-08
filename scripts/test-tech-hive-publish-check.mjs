#!/usr/bin/env node
// RPL-196: Tech Hive publish gate. Offline fixtures only; never calls Confluence.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const fx = (name) => path.join(root, "fixtures", "tech-hive-publish", name);
const read = (name) => fs.readFileSync(fx(name), "utf8");
const gate = path.join(root, "scripts", "tech-hive-publish-check.mjs");
const { checkPublishDraft, extractUnits, plainText } = await import(path.join(root, "scripts", "lib", "tech-hive-publish-check.mjs"));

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

console.log(`tech-hive publish check: ${passed} PASS (offline fixtures; real Confluence write and rendering NOT_RUN)`);
