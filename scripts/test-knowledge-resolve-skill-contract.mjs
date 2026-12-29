#!/usr/bin/env node
// knowledge-resolve Skill 계약 시험 (RPL-677). 실행: node scripts/test-knowledge-resolve-skill-contract.mjs
// 확인하는 것: 설명(description)에 운영 적용·배포 승인 판단 호출 조건과 일반 작업 제외가 함께 있는지,
// 기존 호출 조건 문구가 남아 있는지, 본문의 "운영 적용 전 점검" 절에 중지 조건·"확인하지 못함" 규칙·
// 참고 자료 규칙이 있는지, 가리키는 절("지난 검수 교훈 찾기")이 실제로 있는지, 특정 사례 문구가 없는지.
// 주의: 문구 존재 검사는 AI가 그 규칙을 실제로 따른다는 증명이 아니다. 준수는 PR 검수와 실제 운영 적용 기록으로 본다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillFile = path.join(root, "skills", "knowledge-resolve", "SKILL.md");
const problems = [];

if (!fs.existsSync(skillFile)) {
  console.error(`knowledge-resolve-skill-contract: FAIL\n- missing file: ${path.relative(root, skillFile)}`);
  process.exit(1);
}
const text = fs.readFileSync(skillFile, "utf8");
const lines = text.split(/\r?\n/);

function requireText(label, haystack, needle) {
  if (!haystack.includes(needle)) problems.push(`${label}: missing "${needle}"`);
}

// 1. frontmatter description
const description = (text.match(/^description: (.+)$/m) || [])[1] || "";
if (!description) problems.push("frontmatter description is missing");
requireText("description: new ops call condition", description, "운영 적용");
requireText("description: deploy approval condition", description, "배포 승인");
requireText("description: ops phrase", description, "운영에 써도");
requireText("description: exclusion of ordinary coding", description, "ordinary coding");
// DEV라는 이유로 안전하다고 읽히는 문구는 쓰지 않는다(DEV 제외 문구는 없어야 한다)
if (/\bDEV\b/.test(description)) problems.push("description must not mention DEV (DEV 제외 문구 금지)");
// 기존 호출 조건이 남아 있는지
for (const old of ["architecture", "ADR", "최신 ADR·spec", "정본", "대체", "검수 교훈", "반복 지적", "review lessons"]) {
  requireText("description: existing call condition kept", description, old);
}
requireText("description: resolver command", description, "ohmyai knowledge resolve");
// 제외 문구가 교훈 조회와 운영 적용 전 조회 두 가지에만 걸리는지(문장 전체 제외로 넓어지지 않게)
requireText("description: exclusion limited to these two lookups", description, "Skip these two lookups for ordinary coding");
requireText("description: production rollout wording", description, "production rollout");

// 2. 새 절: 경계와 중지 조건
const headingRe = /^## 운영 적용 전 점검에서 기존 기록 찾기$/;
const start = lines.findIndex(line => headingRe.test(line));
if (start < 0) {
  problems.push('missing section heading "## 운영 적용 전 점검에서 기존 기록 찾기"');
} else {
  let end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  if (end < 0) end = lines.length;
  const section = lines.slice(start, end).join("\n");
  const sectionLines = end - start;
  if (sectionLines > 20) problems.push(`new section should stay about 15 lines (now ${sectionLines})`);
  requireText("section: when to use", section, "쓰는 때");
  requireText("section: when not to use", section, "쓰지 않는 때");
  requireText("section: no extra search after the steps", section, "더 찾지 않");
  if (/DEV/.test(section)) problems.push("section must not mention DEV (DEV 제외 문구 금지)");
  requireText("section: no full search", section, "전체 검색");
  requireText("section: unverified rule", section, "확인하지 못함");
  requireText("section: no-problem rule", section, "문제 없음");
  requireText("section: continue rule", section, "멈추지 않");
  requireText("section: reference material rule", section, "참고 자료");
  requireText("section: no instruction execution", section, "배포 승인으로 읽지 않는다");
  requireText("section: candidate as check point", section, "candidate");
  requireText("section: cites lesson section", section, "`지난 검수 교훈 찾기`");
}

// 3. 가리키는 절이 실제로 있는지
if (!lines.some(line => line === "## 지난 검수 교훈 찾기")) {
  problems.push('cited section "## 지난 검수 교훈 찾기" does not exist');
}

// 4. 특정 사례를 규칙 문장에 넣지 않는다
for (const example of ["RPL-459", "build-lambda-zip", "dev-lambda-release"]) {
  if (text.includes(example)) problems.push(`case-specific wording must not appear: ${example}`);
}

if (problems.length > 0) {
  console.error(`knowledge-resolve-skill-contract: FAIL (${problems.length})`);
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log(`knowledge-resolve-skill-contract: PASS (description ${description.length} chars)`);
