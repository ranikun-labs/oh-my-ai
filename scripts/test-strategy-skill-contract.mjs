#!/usr/bin/env node
// strategy Skill 계약 테스트. 줄 단위 정규식으로 필수 문장·구조를 검사하고 위반 수를 출력한다.
// 위반이 하나라도 있으면 exit 1. 실행: node scripts/test-strategy-skill-contract.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillDir = path.join(root, "skills", "strategy");
const problems = [];

function read(rel) {
  const file = path.join(skillDir, rel);
  if (!fs.existsSync(file)) {
    problems.push(`missing file: skills/strategy/${rel}`);
    return "";
  }
  return fs.readFileSync(file, "utf8");
}

function requireLine(text, label, pattern) {
  const ok = text.split(/\r?\n/).some(line => pattern.test(line));
  if (!ok) problems.push(`${label}: no line matches ${pattern}`);
}

// 1. SKILL.md frontmatter·라우팅
const skill = read("SKILL.md");
const fm = skill.split(/\r?\n/);
requireLine(skill, "frontmatter name", /^name: strategy$/);
requireLine(skill, "frontmatter description", /^description: .+/);
requireLine(skill, "metadata.source born-here", /^ {2}source: born-here$/);
requireLine(skill, "metadata.summary", /^ {2}summary: .+/);
requireLine(skill, "routing block", /^ {2}routing:$/);
requireLine(skill, "routing trigger /STRATEGY", /^ {10}- \/STRATEGY$/);
requireLine(skill, "routing trigger /전략", /^ {10}- \/전략$/);
requireLine(skill, "routing risk_level low", /^ {4}risk_level: low$/);
if (fm[0] !== "---") problems.push("frontmatter must start with ---");
const description = (skill.match(/^description: (.+)$/m) || [])[1] || "";
for (const word of ["research", "senior"]) {
  if (!description.includes(word)) problems.push(`description must route to ${word}`);
}
const doNotUse = skill.slice(skill.indexOf("do_not_use_when:"));
if (!/단순 사실/.test(doNotUse) || !/코드 리뷰/.test(doNotUse) || !/실행 계획/.test(doNotUse)) {
  problems.push("do_not_use_when must cover 단순 사실 조사, 코드 리뷰, 실행 계획");
}

// 1b. frontmatter 구조 검사(RPL-560): 들여쓰기 기반 최소 파서로 값을 꺼내 구조·트리거 값을 검사한다.
// 줄 정규식(위 1)은 "있는지"만 보므로, 넓은 호출 키워드처럼 값이 잘못 든 경우는 여기서 잡는다.
function parseFrontmatter(text) {
  const raw = text.split(/\r?\n/);
  if (raw[0] !== "---") return { error: "frontmatter must start with ---" };
  const end = raw.indexOf("---", 1);
  if (end < 0) return { error: "frontmatter has no closing ---" };
  const rows = raw.slice(1, end).filter(l => l.trim() !== "")
    .map(l => ({ ind: l.length - l.trimStart().length, text: l.trim() }));
  const isItem = r => r.text === "-" || r.text.startsWith("- ");
  let i = 0;
  function node() {
    if (i >= rows.length) return null;
    return isItem(rows[i]) ? list(rows[i].ind) : map(rows[i].ind);
  }
  function map(ind) {
    const obj = {};
    while (i < rows.length && rows[i].ind === ind && !isItem(rows[i])) {
      const m = rows[i].text.match(/^([^:]+):(.*)$/);
      if (!m) throw new Error(`cannot parse line: ${rows[i].text}`);
      const key = m[1].trim();
      const val = m[2].trim();
      i++;
      if (val !== "") obj[key] = val;
      else obj[key] = i < rows.length && rows[i].ind > ind ? node() : null;
    }
    return obj;
  }
  function list(ind) {
    const arr = [];
    while (i < rows.length && rows[i].ind === ind && isItem(rows[i])) {
      const itemText = rows[i].text.slice(1).trim();
      if (/^[^:]+:(\s|$)/.test(itemText)) {
        // "- key: value" 형태: 항목 본문은 들여쓰기 +2 의 맵이다. 현재 줄을 맵 첫 줄로 바꿔 파싱한다.
        rows[i] = { ind: ind + 2, text: itemText };
        arr.push(map(ind + 2));
      } else {
        arr.push(itemText);
        i++;
      }
    }
    return arr;
  }
  try {
    const value = node();
    if (i < rows.length) return { error: `unparsed frontmatter line: ${rows[i].text}` };
    return { value };
  } catch (error) {
    return { error: error.message };
  }
}
const fmParsed = parseFrontmatter(skill);
if (fmParsed.error) {
  problems.push(`frontmatter parse: ${fmParsed.error}`);
} else {
  const fmObj = fmParsed.value;
  const routing = fmObj?.metadata?.routing ?? {};
  if (fmObj?.name !== "strategy") problems.push("parsed name must be strategy");
  if (typeof fmObj?.description !== "string" || fmObj.description.length === 0) problems.push("parsed description must be a non-empty string");
  if (routing.risk_level !== "low") problems.push("parsed routing.risk_level must be low");
  if (!Array.isArray(routing.task_types) || !routing.task_types.includes("strategic_decision")) problems.push("parsed routing.task_types must include strategic_decision");
  const triggers = Array.isArray(routing.triggers) ? routing.triggers : [];
  if (triggers.length === 0) problems.push("parsed routing.triggers must be a non-empty list");
  const keywordValues = triggers.filter(t => t && t.kind === "keyword" && Array.isArray(t.values)).flatMap(t => t.values);
  for (const required of ["/STRATEGY", "/전략"]) {
    if (!keywordValues.includes(required)) problems.push(`parsed routing.triggers must include ${required}`);
  }
  // 넓은 단어 단독 호출 금지: 전략 얘기 전반에 걸려 strategy 가 뜨는 오탐을 만든다(RPL-558 MINOR, RPL-560).
  const BROAD_KEYWORDS = ["전략", "의사결정"];
  for (const value of keywordValues) {
    if (!value.startsWith("/") && BROAD_KEYWORDS.includes(value)) {
      problems.push(`broad keyword trigger "${value}" is not allowed (use a specific phrase)`);
    }
  }
  if (!Array.isArray(routing.do_not_use_when) || routing.do_not_use_when.length < 3) {
    problems.push("parsed routing.do_not_use_when must list at least 3 items");
  }
}

// 2. 흐름 8단계
const flow = [
  "목표·맥락", "근거 수집", "방법·프레임워크", "반대 관점", "대안 비교",
  "판단", "실행 방향", "Decision Record",
];
flow.forEach((name, i) => {
  requireLine(skill, `flow step ${i + 1}`, new RegExp(`^${i + 1}\\. .*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

// 3. 모듈 S1~S8
for (let n = 1; n <= 8; n++) {
  requireLine(skill, `module S${n}`, new RegExp(`\\bS${n}\\b`));
}
requireLine(skill, "modules link", /references\/modules\.md/);

// 4. 품질 규칙
const labels = ["[사실]", "[추정]", "[가설]", "[제안]", "[승인된 결정]"];
for (const label of labels) {
  requireLine(skill, `label ${label}`, new RegExp(label.replace(/[[\]]/g, "\\$&")));
}
requireLine(skill, "UNKNOWN rule", /UNKNOWN/);
requireLine(skill, "UNKNOWN with 출처 rule", /UNKNOWN.*출처|출처.*UNKNOWN|출처.*없는/);
requireLine(skill, "자사 편향 금지", /자사 편향/);
requireLine(skill, "경쟁사 강점", /경쟁사.*강점|강점.*경쟁사/);
requireLine(skill, "자사 약점", /자사.*약점|약점.*자사/);
requireLine(skill, "성공지표", /성공지표/);
requireLine(skill, "검증법", /검증/);
requireLine(skill, "중단조건", /중단 ?조건/);
requireLine(skill, "승인이 아님", /승인이 아니/);
requireLine(skill, "공개 저장소 주의", /공개 저장소/);
requireLine(skill, "현재 구현과 미래 비전 구분", /현재 구현.*미래 비전|미래 비전.*현재 구현/);
requireLine(skill, "harness quality 참조", /instructions\/harness\.md/);
requireLine(skill, "SWOT 아님", /SWOT/);
requireLine(skill, "Fx/Core 신규 아님", /Fx|Core/);

// 5. 책임 분리·산출물 링크
for (const name of ["research", "tech-hive", "senior", "f1"]) {
  requireLine(skill, `responsibility ${name}`, new RegExp(`\\b${name}\\b`));
}
requireLine(skill, "templates link", /references\/templates\.md/);
requireLine(skill, "frameworks link", /references\/frameworks\.md/);
requireLine(skill, "examples link", /references\/examples\.md/);
requireLine(skill, "depth QUICK", /QUICK/);
requireLine(skill, "depth STANDARD", /STANDARD/);
requireLine(skill, "depth DEEP", /DEEP/);
requireLine(skill, "model policy reference", /모델 정책/);

// 6. references
const modules = read("references/modules.md");
for (let n = 1; n <= 8; n++) {
  requireLine(modules, `modules S${n}`, new RegExp(`\\bS${n}\\b`));
}
const frameworks = read("references/frameworks.md");
for (const name of [
  "TAM", "PESTEL", "Porter", "Positioning", "Competitive Matrix", "ICP", "JTBD",
  "SWOT", "Moat", "Blue Ocean", "BMC", "Unit Economics", "AARRR", "Flywheel",
  "PMF", "RICE", "Impact-Effort", "Pre-mortem", "Scenario",
]) {
  requireLine(frameworks, `framework ${name}`, new RegExp(name.replace(/[-]/g, "\\-"), "i"));
}
const templates = read("references/templates.md");
for (const name of [
  "Strategy Brief", "Competitive Analysis", "Product Strategy", "Market Research",
  "Business Proposal", "GTM", "Growth Roadmap", "Decision Record", "Strategic Review",
]) {
  requireLine(templates, `template ${name}`, new RegExp(name.replace(/ /g, " ")));
}
for (const field of ["결론", "근거", "대안", "추천", "성공지표", "중단조건", "미확인"]) {
  requireLine(templates, `template field ${field}`, new RegExp(field));
}
const examples = read("references/examples.md");
requireLine(examples, "developer example heading", /^#+ .*개발자/m);
requireLine(examples, "non-developer example heading", /^#+ .*비개발자/m);
requireLine(examples, "examples label", /\[추정\]|\[사실\]|\[가설\]/);
requireLine(examples, "examples 중단조건", /중단 ?조건/);

// 7. evals/cases.json
let cases = [];
try {
  cases = JSON.parse(fs.readFileSync(path.join(skillDir, "evals", "cases.json"), "utf8"));
} catch (error) {
  problems.push(`cases.json parse failed: ${error.message}`);
}
if (Array.isArray(cases)) {
  if (cases.length < 6) problems.push(`cases.json needs >= 6 cases, got ${cases.length}`);
  for (const c of cases) {
    for (const key of ["id", "prompt", "candidates", "expected_action"]) {
      if (!(key in c)) problems.push(`case ${c.id ?? "?"} missing ${key}`);
    }
  }
  const candidateSets = cases.map(c => (c.candidates || []).join(","));
  if (!candidateSets.includes("strategy")) problems.push("cases.json needs a strategy candidate case");
  if (!candidateSets.includes("research")) problems.push("cases.json needs a research candidate case");
  if (!candidateSets.includes("senior")) problems.push("cases.json needs a senior candidate case");
  if (!cases.some(c => (c.candidates || []).length === 0)) problems.push("cases.json needs a no-candidate case");
}

// 8. agents/openai.yaml
const openai = read("agents/openai.yaml");
requireLine(openai, "allow_implicit_invocation true", /^ {2}allow_implicit_invocation: true$/);

// 9. 노출 링크
for (const runtime of [".claude", ".agents"]) {
  const link = path.join(root, runtime, "skills", "strategy");
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) problems.push(`${runtime}/skills/strategy is not a symlink`);
    else if (fs.readlinkSync(link) !== "../../skills/strategy") problems.push(`${runtime}/skills/strategy target must be ../../skills/strategy`);
  } catch {
    problems.push(`missing exposure link ${runtime}/skills/strategy`);
  }
}

if (problems.length > 0) {
  console.error(`strategy skill contract: ${problems.length} violation(s)`);
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log("strategy skill contract: 0 violations PASS");
