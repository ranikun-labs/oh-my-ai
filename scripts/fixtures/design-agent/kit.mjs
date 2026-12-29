// 디자인 작업 실행기 시험의 공용 준비 코드. 시험은 scripts/test-design-agent*.mjs에 있다.
// 모델·브라우저·네트워크를 쓰지 않는다. 제품·AI·측정 도구는 모두 가상이다.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, after } from "node:test";
import { fileURLToPath } from "node:url";
import { createClaudeCliAdapter } from "../../design-agent/adapters/claude-cli.mjs";
import { runDesign } from "../../design-agent/design-steps.mjs";
import { verifyRun } from "../../design-agent/evidence.mjs";
import { GATES } from "../../design-agent/prompts.mjs";

export const here = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const cli = path.join(here, "design-agent/cli.mjs");
export const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "design-agent-test-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let serial = 0;
export const fresh = name => { const dir = path.join(root, `${name}-${serial += 1}`); fs.mkdirSync(dir, { mode: 0o700 }); return dir; };
export const git = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
// 같은 내용의 저장소를 시험마다 새로 만들면 git을 수천 번 부른다. 한 번 만든 것을 복사해 시험마다 따로 쓴다.
const prepared = new Map();
export function repo(name, files) {
  const key = JSON.stringify(files), dir = fresh(name);
  if (!prepared.has(key)) {
    const made = fresh("prepared");
    git(made, "init", "-q", "--template=");
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(made, file)), { recursive: true });
      fs.writeFileSync(path.join(made, file), text);
    }
    git(made, "add", "-A");
    // 자동 정리(maintenance/gc)를 끈다. 준비 저장소를 곧바로 복사하므로 정리가 파일을 옮기거나 지우는 틈을 없앤다.
    git(made, "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init", "--no-verify");
    prepared.set(key, made);
  }
  fs.cpSync(prepared.get(key), dir, { recursive: true, preserveTimestamps: true });
  return dir;
}

// 가짜 측정 도구: HTML 안의 표식대로 결함을 낸다. clip=화면 넘침 수, same=상태별 화면이 같음.
export const FAKE_TOOL = `const fakeLinks = h => [...h.matchAll(/<a\\b[^>]*?href="([^"]*)"[^>]*>([^<]*)<\\/a>/g)].map(m => ({ name: m[2].trim(), href: m[1] }));
const fakeTitle = h => { const m = h.match(/<h1[^>]*>([\\s\\S]*?)<\\/h1>/); return m ? m[1].replace(/<br\\s*\\/?>/gi, "").replace(/<[^>]+>/g, "").trim() : null; };
import fs from "node:fs"; import path from "node:path"; import { createHash } from "node:crypto"; import { fileURLToPath } from "node:url";
const sha = v => createHash("sha256").update(v).digest("hex"); const [, , , configPath, , out] = process.argv;
const bytes = fs.readFileSync(configPath); const cfg = JSON.parse(bytes); const html = fs.readFileSync(cfg.file, "utf8");
const n = key => Number(html.match(new RegExp("fake-" + key + "=(\\\\d+)"))?.[1] ?? 0);
const ids = ["page-overflow","text-clipped","js-error","state-rendered","product-name","mockup-label","sample-data-label"];
const views = cfg.views.map(v => { const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.from(n("same") ? v.width + "|" + v.textScale + "|" + (v.expectAttrs["data-mode"] ?? "") : v.data && html.includes("fake-nodata") ? "m" + v.width : v.id), Buffer.from(n("png") ? "판" + n("png") : "")]);
  fs.writeFileSync(path.join(out, v.id + ".png"), png);
  const checks = ids.map(id => ({ id, level: "fail", status: "PASS", findings: [] }));
  if (v.id === "m375") for (const [key, at] of [["over", 0], ["clip", 1]]) if (n(key)) Object.assign(checks[at], { status: "FAIL", findings: Array.from({ length: n(key) }, (_, i) => ({ selector: "#" + key + i, text: "글자", detail: "d" })) });
  const words = html.replace(/<[^>]*>/g, "").replace(/\\s+/g, "") + (v.data ? html.match(/fake-dataonly=(\\w+)/)?.[1] ?? "" : ""), old = html.match(/fake-old=(\\w+)/)?.[1];
  const lost = (v.expectTexts ?? []).filter(t => !words.includes(t.text.replace(/\\s+/g, "")) || html.includes("fake-hide=" + v.id + ":" + t.id)).map(t => ({ ...t, detail: "이유-" + v.id }));
  if (old !== "missing") checks.push({ id: "expected-text", level: "notice", status: old ?? (v.expectTexts ? lost.length ? "FAIL" : "PASS" : "SKIPPED"), findings: lost });
  if (v.data && html.includes("fake-ellipsis")) checks.push({ id: "text-ellipsis", level: "notice", status: "FAIL", findings: [{ selector: "h2", text: html.match(/fake-ellipsis=([^-]+)/)[1], detail: "줄임" }] });
  if (v.data && v.data.case === html.match(/fake-dataclip=(\\w+)/)?.[1]) Object.assign(checks[1], { status: "FAIL", findings: [{ selector: "#name", text: "긴", detail: "가로 40px 잘림" }] });
  if (v.data && html.includes("fake-dataignored")) Object.assign(checks[3], { status: "FAIL", findings: [{ selector: "html", text: "", detail: "data-values 없음" }] });
  checks.push({ id: "align-axis", level: "notice", status: "FAIL", findings: [{ selector: "main", detail: "축 차이" }] });
  for (const [mark, id] of [["contrast", "contrast"], ["color", "off-theme-color"]]) if (v.id === "m375" && n(mark)) checks.push({ id, level: "notice", status: "FAIL", findings: [{ selector: "p", detail: "대비 3.10:1" }] });
  if (v.id === "m375" && n("gradient")) checks.push({ id: "contrast", level: "notice", status: "PASS", findings: [], reason: "이미지·그라데이션 위 글자 2개는 재지 못함" });
  return { id: v.id, width: v.width, textScale: v.textScale, screenshot: v.id + ".png", screenshotSha256: sha(png), measured: { elements: 5, textElements: 3 }, visibleLinks: fakeLinks(html), visibleTitle: fakeTitle(html), checks, ...(v.expectTexts && !html.includes("fake-novisible") ? (html.includes("fake-cut") ? { visibleText: words.slice(0, 5), visibleTextTruncated: true, visibleActions: [], visibleActionsTruncated: true } : { visibleText: words, ...(html.includes("fake-noactions") ? {} : { visibleActions: [...html.matchAll(/<button(?: aria-label="([^"]*)")?>([^<]*)/g)].map(m => m[1] ?? m[2]) }) }) : {}) }; });
const fail = views.flatMap(v => v.checks).filter(c => c.level === "fail" && c.status === "FAIL").length;
fs.writeFileSync(path.join(out, "result.json"), JSON.stringify({ schema: 1, tool: "measure-screen", toolVersion: "1", toolSha256: sha(fs.readFileSync(fileURLToPath(import.meta.url))), inputSha256: sha(html), configSha256: sha(bytes), blockedRequests: n("ext") ? [{ view: "m375", url: "https://example.invalid/a.css" }] : [], views, summary: { fail, notice: 1, notRun: 0 } }));
process.exitCode = views.some(v => v.checks.some(c => c.status === "NOT_RUN")) ? 2 : fail ? 1 : 0;`;

export const REQUEST = "주문 목록의 빈 상태를 더 알기 쉽게 고쳐 주세요 비밀문장-7731";
/** 합성 화면 기본 구성 정본(시험용). 실제 정본 문장을 옮기지 않는다. */
export const SYN_PATTERNS = `# 합성 화면 기본 구성 (시험용)

## 인증·계정 생성 {#auth}
### 기본안
- 주 행동은 로그인 하나다. 회원가입은 로그인 아래 같은 너비의 보조 행동이다.
### 허용 변형
- 제품별 인증 방식.
### 제품이 정할 것
- 인증 제공자.
### 쓸 부품
- 버튼.
### 확인할 것
- [화면] 헤더와 본문에 같은 인증 행동이 중복되는가?
- [화면] 가입 경로가 작은 글씨 링크로만 있는가?
- [조작] 로그인 실패 뒤 입력이 남는가?

## 폼 제출·검증·오류 복구 {#form}
### 기본안
- 오류 뒤에도 입력이 남는다.
### 확인할 것
- 오류 뒤 입력이 남는가?
`;
export function world({ mutate = () => {}, files = {} } = {}) {
  const design = repo("design", {
    "scripts/measure-screen.mjs": FAKE_TOOL, "docs/rules/writing.md": "# 문구 규칙\n짧게 쓴다.\n", "docs/rules/screen-patterns.md": SYN_PATTERNS, ...REQUIRED_FILES,
    "docs/cases/README.md": "| 사례 | 분류 | 문제 유형 태그 | 제품 | 검증 상태 |\n|---|---|---|---|---|\n| [a.md](a.md) | Use Case | 빈 상태 | 샘플 | 확인 |\n| [b.md](b.md) | Use Case | 빈 상태 | 다른앱 | 확인 |\n| [c.md](c.md) | Use Case | 결제 | 공통 | 확인 |\n",
    "docs/cases/a.md": "사례 본문 A\n", "docs/cases/b.md": "사례 본문 B\n", "docs/cases/c.md": "사례 본문 C\n",
  });
  const product = repo("product", {
    "name.ts": "appName: '샘플 앱'\nMARK-NAME-ONLY\n", "nav.ts": "nav: 홈, 주문\n", "screen.tsx": "주문 목록 화면\nstart A\nbody A\nend\n중간 제외\nstart B\nbody B\nend\n",
    "app.css": "/* MARK-CSS-BODY */\n:root { --bg: #ffffff; --text: #111; }\n.dark { --bg: #000000; }\n:root { --brand: var(--accent); --accent: #1155cc; --bg: #fefefe }\n@utility title {\n  font: inherit;\n}\n",
    "policy.md": "정책 본문 비공개-5519\n", "strategy.md": "# 전략\n전략 본문 비공개-6620\n", ...files,
  });
  const config = {
    schema: 1, designSystem: { repo: design, ref: "HEAD" },
    products: { sample: {
      name: { expected: ["샘플 앱"], forbidden: ["다른 앱"] }, nameSource: { repo: product, path: "name.ts", contains: "샘플 앱" }, caseNames: ["샘플"],
      colors: [{ repo: product, path: "app.css", light: [":root"], dark: [".dark"] }], nav: [{ repo: product, path: "nav.ts" }],
      shell: [{ repo: product, path: "app.css", sections: [{ start: "@utility title {", end: "}" }] }],
      policy: [{ repo: product, path: "policy.md", note: "초안 문서" }], strategy: [{ repo: product, path: "strategy.md" }], modes: ["light", "dark"],
      screens: { list: { sources: [{ repo: product, path: "screen.tsx" }], dataScreen: true, states: ["default", "empty", "error"] } },
    } },
    designRefs: [{ repo: "design-system", path: "docs/rules/writing.md" }], caseIndex: { repo: "design-system", path: "docs/cases/README.md" },
    limits: { contextChars: 20000, totalUsd: 4, produceUsd: 1, evaluateUsd: 0.5, timeoutSec: 30 },
  };
  mutate(config, { design, product });
  const configPath = path.join(fresh("config"), "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  return { design, product, config, configPath };
}

export const html = (marks = "") => `<!doctype html><html lang="ko"><head><title>샘플 앱</title></head><body>${marks}</body></html>`;
export const verdict = (over = {}) => ({
  gates: Object.keys(GATES).map(id => ({ id, status: over[id] ?? "PASS", reason: "이미지로 확인", evidence: ["m375.png"] })),
  issues: over.issues ?? [], notices: over.notices ?? [], exceptions: over.exceptions ?? [],
  outputs: over.outputs ?? [{ id: "request", verdict: "none", quote: "", reason: "화면만 요청함" }],
});
/** 물은 낱말마다 같은 답을 하는 평가. 인용은 요청문 전체다. */
export const saysOutputs = (value, quote) => call => ({ output: verdict({ outputs: [...call.prompt.match(/<물을 낱말>([\s\S]*?)<\/물을 낱말>/)[1].matchAll(/{"id":"([^"]+)"}/g)].map(([, id]) => ({ id, verdict: value, quote: quote ?? call.prompt.match(/<요청>\n([\s\S]*?)\n<\/요청>/)[1], reason: "요청문을 읽음" })) }) });
/** 가짜 제작 전 구조안. 칸별로 덮어쓰거나(items) 전체 칸(over)을 바꾼다. */
export const planOf = (items = {}, over = {}) => JSON.stringify({ decision: "proceed", items: ["purpose", "action", "order", "flow", "desktop", "mobile"].map(id => ({ id, text: `${id} 내용`, basis: ["order", "desktop", "mobile"].includes(id) ? "design" : "assumption", quote: "", ...items[id] })), assumptions: [], questions: [], ...over });
/** 구조안 대조와 품질을 물었는데 시험이 답을 정하지 않은 칸은 "같음·맞음"으로 답한다. 답이 없는 경우는 noPlanAnswers로 시험한다. */
export const planAnswers = ({ schema }, seen, output) => {
  const rows = (key, over) => [...(output[key] ?? []), ...schema.properties[key].items.properties.id.enum.filter(id => !output[key]?.some(row => row.id === id)).map(id => ({ id, evidence: [/^m\d/, /^d\d/].map(shape => seen.find(name => shape.test(name))), reason: "이미지에서 봄", ...over }))];
  return { ...output, plan: rows("plan", { verdict: "same", requirement: "ok" }), quality: rows("quality", { verdict: "meets" }) };
};
/** 콘텐츠를 물었는데 시험이 답을 정하지 않은 항목은 "맞음"으로 답한다. 답이 없는 경우는 noCopyAnswers로 시험한다. */
export const copyAnswers = ({ schema }, seen, output) => ({ ...output, content: [...(output.content ?? []), ...schema.properties.content.items.properties.id.enum.filter(id => !output.content?.some(row => row.id === id)).map(id => ({ id, verdict: "meets", screen: "", source: "", evidence: [seen.find(name => /^m\d/.test(name))], reason: "이미지에서 봄" }))] });
export const NO_CLAIMS = JSON.stringify({ additions: [], quotes: [] });
/** 호출 순서대로 답하는 가짜 AI. 답은 함수(request)이거나 {html, files}·{output}·{status}. claims.json은 기본으로 빈 목록을 쓰고 oldFormat이면 쓰지 않는다. 구조안을 요구받으면 plan.json도 쓰고 noPlan이면 쓰지 않는다. */
export function fakeAi(...answers) {
  const calls = [];
  return {
    id: "fake", calls,
    async run(request) {
      calls.push({ ...request, seen: fs.readdirSync(request.workDir).sort() });
      const answer = answers[calls.length - 1];
      assert.ok(answer, `예상하지 못한 ${calls.length}번째 호출: ${request.step}`);
      const spec = typeof answer === "function" ? answer(request) ?? {} : answer;
      if (spec.html !== undefined) {
        fs.writeFileSync(path.join(request.workDir, "index.html"), spec.html);
        if (!spec.oldFormat && !fs.existsSync(path.join(request.workDir, "claims.json"))) fs.writeFileSync(path.join(request.workDir, "claims.json"), NO_CLAIMS);
        if (!spec.noPlan && request.prompt.includes("제작 전 구조안(plan.json)")) fs.writeFileSync(path.join(request.workDir, "plan.json"), planOf());
      }
      for (const [name, body] of Object.entries(spec.files ?? {})) fs.writeFileSync(path.join(request.workDir, name), body);
      // 고칠 항목(fix:)을 물었는데 시험이 답을 정하지 않았으면 "해결"로 답한다. 답이 없는 경우는 noFix로 시험한다.
      const asked = request.schema?.properties.compared?.items.properties.id.enum.filter(id => id.startsWith("fix:")) ?? [], given = spec.output?.compared ?? [];
      const compared = asked.length === 0 || spec.noFix || !spec.output?.gates ? spec.output : { ...spec.output, compared: [...given, ...asked.filter(id => !given.some(row => row.id === id)).map(id => ({ id, verdict: "fixed", reason: "지금 화면에서 고쳐짐" }))] };
      const planned = compared?.gates && request.schema?.properties.plan && !spec.noPlanAnswers ? planAnswers(request, calls.at(-1).seen, compared) : compared;
      const output = planned?.gates && request.schema?.properties.content && !spec.noCopyAnswers ? copyAnswers(request, calls.at(-1).seen, planned) : planned;
      return { status: "OK", output: output ?? "끝", servedModels: ["fake-model"], costUsd: 0.1, ms: 1, denials: 0, readFiles: calls.at(-1).seen, ...spec.result };
    },
  };
}
export const good = { html: html() }, pass = { output: verdict() };
export async function go(ai, { w = world(), ...options } = {}) {
  const stateRoot = fresh("state");
  const out = await runDesign({ configPath: w.configPath, productId: "sample", screenId: "list", request: REQUEST, adapter: ai, model: "m", stateRoot, ...options });
  return { ...out, w, stateRoot, step: (id, version) => out.run.steps.find(item => item.id === id && (version === undefined || item.version === version)) };
}

// ---- 필수 문구·조작 ----
export const HINT = "기록을 추가하면 여기에 모입니다", SORT = "최신순 정렬";
export const requiredWorld = change => world({
  files: { "copy.ts": `hint: '${HINT}'\nsort: '${SORT}'\n` },
  mutate: (config, { product }) => {
    const source = { repo: product, path: "copy.ts" };
    const required = [{ id: "empty.hint", state: "empty", kind: "text", text: HINT, source }, { id: "sort", state: "default", kind: "action", text: SORT, source }];
    config.products.sample.screens.list.required = change?.(required) ?? required;
  },
});
export const full = `<p>${HINT}</p><button>${SORT}</button>`;
export const says = (...missing) => ({ output: { ...verdict(), missing } });
export const say = (id, answer, quote = "") => ({ id, verdict: answer, quote, reason: "이유" });
export const need = (ai, options) => go(ai, { w: requiredWorld(), ...options });

/** 한 항목만 확인되지 않은 채 끝났는지 본다. calls는 AI 호출 수다. */
export async function unverified(body, answer, calls) {
  const ai = fakeAi({ html: html(body) }, ...Array.from({ length: calls - 1 }, () => says(answer)));
  const r = await need(ai);
  const label = `${body} ${JSON.stringify(answer)}`;
  assert.equal(r.run.result, "DELIVERED_WITH_LIMITS", label);
  assert.equal(ai.calls.length, calls, label);
  assert.deepEqual(r.run.open_defects.map(defect => [defect.id, defect.status, defect.key]), [["G1", "UNKNOWN", `required|${answer.id}`]], label);
  assert.equal(r.step("evaluate").required_judgement[0].verified, false);
  assert.deepEqual(fakeVerify(r.runDir), { status: "INCOMPLETE", reasons: [], result: "DELIVERED_WITH_LIMITS" });
  assert.match(spawnSync(process.execPath, [cli, "status", r.runDir], { encoding: "utf8" }).stdout, /확인하지 못함\(결함\)/);
}

// ---- 빠진 제품 자료 ----
export const EMPTY = { "빈 파일": "", "공백뿐": " \n\t\n", "제목과 주석뿐": "# 정책\n<!-- 나중에\n채움 -->\n## 범위\n옛 제목\n===\n" };
export const setKind = (kind, value, files) => world({ files, mutate: (config, { product }) => { config.products.sample[kind] = value.map(item => ({ repo: product, ...item })); } });

export const about = (...rows) => ({ output: { ...verdict(), context: rows.map(([id, answer, quote = "", reason = "문구만 고치는 요청"]) => ({ id, verdict: answer, quote, reason })) } });
export const SCOPE = "주문 목록의 빈 상태를";
export const shownBy = (command, runDir) => spawnSync(process.execPath, [cli, command, runDir], { encoding: "utf8" });

// ---- 만들지 않은 것을 완료로 끝내지 않기 ----
export const deliverableAreas = run => run.open_defects.filter(item => item.id === "deliverable").map(item => item.area);
/** 기록을 고치고 파일 해시와 봉인까지 맞춘다. */
export const forge = (runDir, edit) => {
  const file = path.join(runDir, "run.json"), run = JSON.parse(fs.readFileSync(file, "utf8")), hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
  edit(run, id => run.steps.findLast(step => step.id === id));
  for (const item of run.files) if (fs.existsSync(path.join(runDir, item.path))) item.sha256 = hash(fs.readFileSync(path.join(runDir, item.path)));
  fs.writeFileSync(file, JSON.stringify(run));
  fs.writeFileSync(path.join(runDir, "..", "..", "seals", `${path.basename(runDir)}.json`), JSON.stringify({ run_sha256: hash(fs.readFileSync(file)) }));
  return verifyRun(runDir);
};

// ---- 평가할 돈을 먼저 남기기 ----
export const costs = (limits, ...list) => {
  const [over, clean] = [html("<!--fake-over=1-->"), html()];
  const ai = fakeAi(...list.map((costUsd, index) => ({ ...[{ html: over }, pass, { html: clean }, pass][index], result: { costUsd } })));
  return go(ai, { w: world({ mutate: config => { Object.assign(config.limits, limits); } }) }).then(r => ({ ...r, calls: ai.calls }));
};

// ---- 제작 AI가 적은 근거 ----
export const claimed = (claims, body = "") => ({ html: html(body), files: { "claims.json": typeof claims === "string" ? claims : JSON.stringify({ additions: [], quotes: [], ...claims }) } });
export const answers = (...rows) => ({ output: verdict({ notices: rows.map(([view, answer = "ok"]) => ({ check: "claim", view, verdict: answer, reason: "화면에서 봄" })) }) });
export const policyOf = w => `${path.basename(w.product)}:policy.md`;

export const LEVEL = "## 1. 허용 화면\n### 1.2 면\n앞 절\n### 1.3 화면 목적별 브랜드 표현 강도\n강도 본문-3301\n## 2. 다음\n뒤 절-4402\n";
export const EMPHASIS = "## 10. 강도\n### 10.3 Visual Rhythm\n간격\n#### 평면적으로 보일 때: 강약 고르기 (권장)\n강약 본문-5503\n### 10.4 다음\n";
/** design-system에 파일을 더한 가상 제품 */
// 필수 디자인 규칙이 읽히는 정본 조각. 실제 정본의 절 제목과 표 첫 칸을 흉내 낸다. 다른 시험이 같은 파일을 덮어써도 이 절은 뒤에 붙는다.
export const REQUIRED_FILES = {
  "docs/02-foundation.md": "# 02 Foundation (시험용)\n\n## 4. 레이어 (Surface)\n| 역할 | 토큰 | 쓰는 곳 |\n|---|---|---|\n| 작업 바탕 | `color.bg.work` | 설정·기능·문서 화면의 바탕 |\n\n## 6. 타이포 역할\n- 제목과 본문 글자의 역할을 나눈다.\n\n## 7. 행동 위계와 강조 (Action Emphasis)\n- 주 행동은 하나만 강하게 둔다.\n\n## 10. 표현 강도 규칙\n### 10.3 Visual Rhythm\n- 같은 뜻의 여백 단위를 반복한다.\n\n### 10.5 Composition Patterns\n- 정보 묶음마다 같은 구성을 쓴다.\n",
  "docs/06-qa-checklist.md": "# 06 Design QA 체크리스트\n\n| ID | 영역 | 항목 | 확인 방법 | 기준 |\n|---|---|---|---|---|\n| H1 | 위계 | 페이지 머리 | 화면 확인 | 머리가 가장 큼 |\n| A1 | 행동 | 강조 버튼 수 | 세기 | 하나 |\n| C1 | 색 | 브랜드색 쓰는 곳 | 세기 | 0 |\n| D2 | 장식 | 같은 안내 반복 | 문구 검토 | 0 |\n| T1 | 일관성 | 토큰 변수 | CSS 검사 | 0 |\n",
};
export const withRules = (files, mutate = () => {}) => world({ mutate: (config, repos) => {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repos.design, file)), { recursive: true });
    fs.writeFileSync(path.join(repos.design, file), text + (REQUIRED_FILES[file] ? `\n${REQUIRED_FILES[file]}` : ""));
  }
  git(repos.design, "add", "-A");
  git(repos.design, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "rules", "--no-verify");
  mutate(config);
} });

export const TITLE = "### 1.3 화면 목적별 브랜드 표현 강도";
export const look = async (level, { mutate, emphasis = EMPHASIS } = {}) => {
  const ai = fakeAi(good, pass), r = await go(ai, { w: withRules({ "docs/02-foundation.md": emphasis, "docs/rules/decoration.md": level }, mutate) });
  assert.equal(r.run.result, "DELIVERED");
  return { rules: r.run.expression_rules.map(({ status, reason }) => [status, reason]), prompts: ai.calls.map(call => call.prompt) };
};

export const CASE_HEAD = "| 사례 | 분류 | 문제 유형 태그 | 제품 | 검증 상태 | 나온 화면 |\n|---|---|---|---|---|---|\n";
export const caseRow = (file, tags, product, screen) => `| [${file}.md](${file}.md) | Use Case | ${tags} | ${product} | 확인 | ${screen} |\n`;
export const principle = mark => `# 제목-${mark}\n\n- 제품·화면: 다른앱 비밀 화면-${mark}\n- 사용자 문제: 빈 화면에서 다음 할 일을 모른다-${mark}\n- 발견 근거: 내부 기록-${mark}\n- 추천 해결과 검증 상태: 이유와 다음 행동을 함께 둔다-${mark}\n  - 검증: 세부-${mark}\n- 적용 조건 / 제외 조건: 처음 0건 / 검색 0건-${mark}\n- 버린 대안: 그림만 둔다-${mark}\n`;
export const withCases = (index, files, change = () => {}) => {
  const w = world({ mutate: change });
  for (const [name, text] of Object.entries({ "README.md": CASE_HEAD + index, ...files })) fs.writeFileSync(path.join(w.design, "docs/cases", name), text);
  spawnSync("git", ["-C", w.design, "add", "-A"]); spawnSync("git", ["-C", w.design, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "cases"]);
  return w;
};

export function fakeClaude(body) {
  const dir = fresh("bin"), file = path.join(dir, "claude");
  fs.writeFileSync(file, `#!${process.execPath}\nconst fs=require("fs");const input=fs.readFileSync(0,"utf8");const emit=v=>process.stdout.write(JSON.stringify(v)+"\\n");const use=(id,input,name="Read",over={})=>emit({type:"assistant",parent_tool_use_id:null,message:{content:[{type:"tool_use",id,name,input}]},...over});const image=[{type:"image",source:{type:"base64",data:"iVBO"}}];const got=(id,content=image,extra={})=>emit({type:"user",parent_tool_use_id:null,message:{content:[{type:"tool_result",tool_use_id:id,content,...extra}]}});const reply=v=>process.stdout.write("\\n"+JSON.stringify({type:"result",subtype:"success",is_error:false,total_cost_usd:0.2,modelUsage:{served:{}},permission_denials:[],result:"ok",...v})+"\\n");\n${body}`, { mode: 0o755 });
  return { dir, adapter: createClaudeCliAdapter({ executable: file }), file };
}
export const call = extra => ({ step: "s", prompt: "긴 프롬프트; $(touch x)", workDir: fresh("cwd"), allowedTools: ["Read"], maxUsd: 0.5, timeoutMs: 10000, maxOutputTokens: 123, model: "m1", effort: "low", ...extra });

// ---- 콘텐츠 계약: 분류, 상태의 뜻, 화면 공통 안내 ----
export const CALM_TITLE = "주문을 모두 불러왔어요", FAIL_TITLE = "주문을 불러오지 못했어요", RETRY_NAME = "다시 불러오기", PRIVACY_NAME = "개인정보 처리방침", TERMS_NAME = "이용약관";
export const FAIL_MEANING = { outcome: "failure", meaning: "목록을 불러오지 못했고 주문은 그대로다", next: "다시 불러온다" };
export const contentWorld = (edit = () => {}, files = {}) => world({
  files: { "copy.ts": [CALM_TITLE, FAIL_TITLE, RETRY_NAME, PRIVACY_NAME, TERMS_NAME].join("\n"), ...files },
  mutate: (config, { product }) => {
    const source = { repo: product, path: "copy.ts" }, screen = config.products.sample.screens.list;
    edit({ product: config.products.sample, screen, source, repo: product, item: (id, text, over = {}) => ({ id, state: "error", kind: "text", text, source, ...over }) });
  },
});
export const meaningsOf = (...rows) => rows.map(([id, answer, quote = ""]) => ({ id, verdict: answer, quote, reason: "화면에서 봄" }));
export const judged = ({ meanings, missing, ...over }) => ({ output: { ...verdict(over), ...(missing ? { missing } : {}), ...(meanings ? { meanings } : {}) } });
export const statusOf = r => spawnSync(process.execPath, [cli, "status", r.runDir], { encoding: "utf8" }).stdout;
export const failedPage = `<h1>${FAIL_TITLE}</h1><button>${RETRY_NAME}</button>`, errorKept = [["state:error", "kept", FAIL_TITLE], ["state:error:next", "kept", RETRY_NAME]];
export const openOf = (r, prefix) => r.run.open_defects.filter(item => item.key.startsWith(prefix));

// ---- 수정과 재평가가 보는 그림 ----
export const SCREENS = ["m375.png", "d1440.png", "m375-text2.png", "d1440-text2.png", "m375-mode-dark.png"];
export const mustAt = (...evidence) => ({ output: verdict({ issues: [{ severity: "must", area: "여백", fix: "간격을 맞춘다", evidence }] }) });
export const drawn = (version, body = "") => ({ html: html(`${body}<!--fake-png=${version}-->`) });
export const imagesOf = call => call.seen.filter(name => name.endsWith(".png"));
/** 달라진 화면마다 같은 답을 하는 재평가. 묻지 않으면 답하지 않는다. */
export const comparing = (make, base = verdict()) => call => ({ output: { ...base, ...("compared" in call.schema.properties ? { compared: call.schema.properties.compared.items.properties.id.enum.filter(id => !id.startsWith("fix:")).flatMap(make) } : {}) } });
export const manyStates = states => world({ mutate: config => { config.products.sample.screens.list.states = states; } });

// ---- 수정 전후 회귀 방지와 판 고르기 ----
export const goal = (area, ...evidence) => ({ severity: "must", area, fix: `${area}을 맞춘다`, evidence: evidence.length ? evidence : ["m375.png"] });
/** 재평가 답. fix는 고칠 항목의 판정(순서대로), worse는 나빠졌다고 답할 화면이다. */
export const recheckOf = ({ fix = [], worse = [], ...over } = {}) => call => ({
  noFix: true,
  output: { ...verdict(over), compared: call.schema.properties.compared.items.properties.id.enum.flatMap(id => id.startsWith("fix:")
    ? (fix[Number(id.slice(4)) - 1] === null ? [] : [{ id, verdict: fix[Number(id.slice(4)) - 1] ?? "fixed", reason: "지금 화면에서 봄" }]) : [{ id, verdict: worse.includes(id) ? "worse" : "none", reason: "제목이 약해졌는지 봄" }]) },
});
export const chosen = r => [r.run.result, r.run.final_version, `${r.run.selection.by}:${r.run.selection.use}`];
export const twoGoals = { output: verdict({ issues: [goal("여백"), goal("정렬")] }) };

// ---- 나쁜 값: 긴 값, 빈 값, 0건 ----
export const LONG_NAME = "아주긴이름을가진주식회사 가나다라마바사 서울중앙물류센터 제3지점", BIG = "1,234,567,890원";
export const dataWorld = (edit = () => {}) => world({
  files: { "model.ts": "customerName: string\nmemo?: string\namount: number\n" },
  mutate: (config, { product }) => {
    const source = { repo: product, path: "model.ts" }, screen = config.products.sample.screens.list;
    screen.dataFields = [{ field: "customerName", kind: "text", long: LONG_NAME, source }, { field: "amount", kind: "amount", long: BIG, source }, { field: "memo", kind: "text", long: "문 앞에 두고 문자 남겨 주세요", optional: true, source }];
    edit(screen, source);
  },
});
export const valued = `<h2>${LONG_NAME}</h2><b>${BIG}</b><i>문 앞에 두고 문자 남겨 주세요</i>`;

// 가짜 AI 실행은 완료로 세지 않는다. 검증 상태, 사유, 파이프라인 결과를 함께 본다.
export const fakeVerify = runDir => { const v = verifyRun(runDir); return { status: v.status, reasons: v.reasons, result: v.run.result }; };
export const expectedStatus = result => (result === "DELIVERED" || result === "DELIVERED_WITH_LIMITS" ? "INCOMPLETE" : result);
