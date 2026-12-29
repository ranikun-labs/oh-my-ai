#!/usr/bin/env node
// /report Skill 계약 시험 (RPL-355). 실행: node scripts/test-report-skill-contract.mjs
// 확인하는 것: 파일·노출 링크·정본 경로와 절 번호가 실제로 맞는지, 필수 문구가 있는지, 정본 칸 이름을 복사하지 않았는지,
// Codex 암묵 호출이 명시적 false인지, 평가 사례의 필수 범위가 있는지.
// 주의: 문구 존재 검사는 AI가 그 규칙을 지킨다는 증명이 아니다. 준수는 승인 흐름과 사람의 확인으로 본다.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { discoverSkills, TRANSITIONAL_CORE_IDS } from "./lib/skill-discovery.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillDir = path.join(root, "skills", "report");
const contractRel = path.join("docs", "contracts", "review-knowledge-push.md");
const problems = [];
const require = createRequire(import.meta.url);

function read(file) {
  if (!fs.existsSync(file)) {
    problems.push(`missing file: ${path.relative(root, file)}`);
    return "";
  }
  return fs.readFileSync(file, "utf8");
}

function requireLine(text, label, pattern) {
  if (!text.split(/\r?\n/).some(line => pattern.test(line))) problems.push(`${label}: no line matches ${pattern}`);
}

// 1. SKILL.md 형태와 frontmatter
const skillFile = path.join(skillDir, "SKILL.md");
const skill = read(skillFile);
const lines = skill.split(/\r?\n/);
if (lines.length > 60) problems.push(`SKILL.md must be 60 lines or fewer (now ${lines.length})`);
if (lines[0] !== "---") problems.push("frontmatter must start with ---");
requireLine(skill, "frontmatter name", /^name: report$/);
requireLine(skill, "metadata.source born-here", /^ {2}source: born-here$/);
requireLine(skill, "metadata.summary", /^ {2}summary: .+/);
if (/^\s*(route|routing):/m.test(skill)) problems.push("metadata.route/routing must not be added (상시 토큰 증가 금지)");
const description = (skill.match(/^description: (.+)$/m) || [])[1] || "";
if (description.length < 120 || description.length > 260) problems.push(`description length should be about 200 chars (now ${description.length})`);
for (const word of ["/report", "진척", "일일", "주간", "Agent 결과 종합", "승인"]) {
  if (!description.includes(word)) problems.push(`description must mention "${word}"`);
}

// 2. 정본 참조와 필수 문구 (존재 검사)
requireLine(skill, "contract relative path", /`\.\.\/\.\.\/docs\/contracts\/review-knowledge-push\.md`/);
requireLine(skill, "realpath rule", /realpath/);
requireLine(skill, "unreadable contract rule", /계약을 읽지 못함/);
requireLine(skill, "draft-only rule", /승인 전에는 아무것도 쓰지 않는다/);
requireLine(skill, "explicit approval rule", /명시 승인/);
requireLine(skill, "no new Jira ticket", /새 Jira 티켓을 만들지 않는다/);
requireLine(skill, "no Memory write", /Memory에 쓰지 않는다/);
requireLine(skill, "no verified promotion", /`?verified`?로 올리지 않는다/);
requireLine(skill, "candidate only", /`candidate`/);
requireLine(skill, "daily-report redirect", /daily-report/);
requireLine(skill, "batch-report redirect", /batch-report/);
requireLine(skill, "f1 redirect", /`f1`/);
requireLine(skill, "no-secret rule", /비밀값/);

// 3. 정본 절 번호가 실제로 계약에 있는지
const contract = read(path.join(root, contractRel));
const contractSections = new Set([...contract.matchAll(/^## (\d+)\. /gm)].map(m => m[1]));
const cited = new Set([...skill.matchAll(/§(\d+)/g)].map(m => m[1]));
if (cited.size === 0) problems.push("SKILL.md must cite contract sections (§n)");
for (const n of cited) {
  if (!contractSections.has(n)) problems.push(`cited contract section §${n} does not exist in the contract`);
}

// 4. 정본 칸 이름과 위치 표를 복사하지 않았는지 (계약에는 그 이름이 그대로 있어야 한다)
for (const label of ["출처 · 근거", "적용 범위 · 재사용 가치", "재확인 조건"]) {
  if (!contract.includes(label)) problems.push(`contract no longer has label "${label}" (test anchor)`);
  if (skill.includes(label)) problems.push(`SKILL.md copies contract label "${label}" (정본 참조로만 쓴다)`);
}

// 4b. 자체 기록 형식을 다시 만들지 않는다. 형식은 정본 §3 하나만 쓴다.
const selfFormat = [/^#+ .*화면 초안/m, /^- 문제: /m, /^- 원인: `확인함`/m, /^- 저장 제안: /m];
for (const pattern of selfFormat) {
  if (pattern.test(skill)) problems.push(`SKILL.md must not define its own record format (matches ${pattern}); use 정본 §3 only`);
}

// 4c. Owner가 지시한 저장 위치 네 갈래를 이름과 정본 절 번호로 적는다. 원인 미확인은 업무 기록 쪽이다(§2).
requireLine(skill, "location: 업무 기록 §2", /업무 기록.*§2|§2.*업무 기록/);
requireLine(skill, "location: 실행 장애 §10", /실행 장애.*§10|§10.*실행 장애/);
requireLine(skill, "location: 교훈 후보 §3~5", /교훈 후보.*§(3|5)|§(3|5).*교훈 후보/);
requireLine(skill, "location: Research 결정 §11", /Research 결정.*§11|§11.*Research 결정/);
requireLine(skill, "unknown cause goes to work record", /원인 미확인.*업무 기록|업무 기록.*원인 미확인/);

// 4d. 경계: 내부 개발용 Skill. 제품 이용자 의견 접수는 별개이고 원문·개인정보를 옮기지 않는다.
requireLine(skill, "internal-only boundary", /내부 개발용/);
requireLine(skill, "no user-feedback copy into Knowledge/Jira/Git", /이용자 원문과 개인정보.*옮기지 않는다/);
requireLine(skill, "private decision only in approved private place", /승인된 비공개 위치/);

// 4e. 핵심 의미 규칙. 문장 전체 일치 대신 핵심어 정규식으로 본다(뜻이 같은 수정에 덜 깨지게).
const SEMANTIC = [
  { label: "중복 미확인이면 저장 제안 금지", re: /중복.*확인하지 못.*저장.*제안하지 않/ },
  { label: "호출은 저장 승인이 아님", re: /호출.*저장 승인이 아니다/ },
  { label: "내용이 바뀌면 다시 승인", re: /내용이 바뀌면.*다시.*(승인|받)/ },
  { label: "근거 없으면 후보 금지", re: /근거가 없으면.*후보를 만들지 않/ },
  { label: "비밀값 미기록(부정 포함)", re: /비밀값.*(적지|쓰지|넣지) 않는다/ },
  { label: "기존 항목에 덧붙임 + §4", re: /기존 항목.*덧붙.*§4|§4.*기존 항목.*덧붙/ },
];
function semanticFailures(text) {
  const lines = text.split(/\r?\n/);
  return SEMANTIC.filter(rule => !lines.some(line => rule.re.test(line))).map(rule => rule.label);
}
for (const label of semanticFailures(skill)) problems.push(`semantic rule missing: ${label}`);

// 4f. 변형 시험: 규칙 문장 하나씩 메모리 안에서만 뺀 변형은 모두 해당 규칙에서 실패해야 한다(파일은 바꾸지 않는다).
const MUTANTS = [
  { label: "중복 미확인이면 저장 제안 금지", from: "저장을 제안하지 않는다.", to: "저장을 제안한다." },
  { label: "호출은 저장 승인이 아님", from: "저장 승인이 아니다.", to: "저장 승인이다." },
  { label: "내용이 바뀌면 다시 승인", from: "내용이 바뀌면 다시 받는다.", to: "" },
  { label: "근거 없으면 후보 금지", from: "근거가 없으면 후보를 만들지 않는다", to: "근거가 없어도 후보를 만든다" },
  { label: "비밀값 미기록(부정 포함)", from: "저장 대상에도 적지 않는다.", to: "저장 대상에도 적는다." },
  { label: "기존 항목에 덧붙임 + §4", from: "기존 항목에 출처를 덧붙이는 안을 제안한다(정본 §4, §10).", to: "새 항목을 만드는 안을 제안한다." },
];
for (const m of MUTANTS) {
  if (!skill.includes(m.from)) { problems.push(`mutant anchor missing: ${m.label}`); continue; }
  const failed = semanticFailures(skill.replace(m.from, m.to));
  if (!failed.includes(m.label)) problems.push(`mutant not caught by rule: ${m.label}`);
}

// 5. 노출 링크: 두 곳 모두 상대 심링크이고, 실제 경로가 skills/report 이며, 정본을 거쳐 읽을 수 있어야 한다
const realSkill = fs.existsSync(skillDir) ? fs.realpathSync(skillDir) : "";
for (const rel of [".claude/skills/report", ".agents/skills/report"]) {
  const link = path.join(root, rel);
  const stat = fs.lstatSync(link, { throwIfNoEntry: false });
  if (!stat) { problems.push(`missing exposure link: ${rel}`); continue; }
  if (!stat.isSymbolicLink()) { problems.push(`${rel} must be a symbolic link, not a copy`); continue; }
  if (fs.readlinkSync(link) !== "../../skills/report") problems.push(`${rel} must link to ../../skills/report`);
  if (realSkill && fs.realpathSync(link) !== realSkill) problems.push(`${rel} does not resolve to skills/report`);
  const viaLink = path.resolve(fs.realpathSync(link), "..", "..", contractRel);
  if (!fs.existsSync(viaLink)) problems.push(`contract not readable through ${rel} (realpath + ../../ rule)`);
}

// 6. 발견 목록: 이름은 한 번만 쓰이고, 기본 Core 설치 목록에는 없다
const discovery = discoverSkills(root);
const reportSkills = discovery.skills.filter(s => s.name === "report");
if (reportSkills.length !== 1) problems.push(`skill name "report" must resolve to exactly one source (found ${reportSkills.length})`);
if (TRANSITIONAL_CORE_IDS.includes("report")) problems.push("report must not be in the default shared Core install list");

// 7. Codex 암묵 호출: 명시적 false 만 통과 (기존 헬퍼 재사용)
const { explicitInvocationOnly } = require(path.join(root, "scripts", "lib", "skill-invocation-policy.cjs"));
const openai = read(path.join(skillDir, "agents", "openai.yaml"));
if (openai) {
  try {
    if (!explicitInvocationOnly(openai)) problems.push("agents/openai.yaml must set policy.allow_implicit_invocation: false");
  } catch (error) {
    problems.push(`agents/openai.yaml policy check failed: ${error.message}`);
  }
}

// 8. 평가 사례: 필수 범위가 모두 있고 id가 겹치지 않는다
const required = [
  "reproduced-only-in-test", "cause-unknown", "existing-lesson-duplicate", "duplicate-check-unavailable",
  "secret-and-open-security-defect", "private-decision", "save-without-approval", "daily-weekly-report-request",
];
let evals = [];
try {
  evals = JSON.parse(read(path.join(skillDir, "evals", "evals.json")) || "[]");
} catch (error) {
  problems.push(`evals.json is not valid JSON: ${error.message}`);
}
if (!Array.isArray(evals)) problems.push("evals.json must be an array");
else {
  const names = new Set(evals.map(e => e.name));
  for (const name of required) if (!names.has(name)) problems.push(`evals.json missing case "${name}"`);
  if (new Set(evals.map(e => e.id)).size !== evals.length) problems.push("evals.json ids must be unique");
  for (const e of evals) {
    if (!e.prompt || !Array.isArray(e.assertions) || e.assertions.length === 0) problems.push(`evals.json case ${e.id} needs prompt and assertions`);
  }
}

if (problems.length > 0) {
  console.error(`report-skill-contract: FAIL (${problems.length})`);
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log(`report-skill-contract: PASS (sections ${[...cited].join(",")}, ${evals.length} eval cases)`);
