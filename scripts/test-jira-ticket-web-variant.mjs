#!/usr/bin/env node
// RPL-118 Web 커넥터 전용 대체 경로 계약 테스트 (문자열 기반, offline).
// 확인하는 것: reference와 SKILL.md에 필수 불변식이 있는지. 실행 결과(Jira 호출)는 검사하지 않는다.
// 실행: node scripts/test-jira-ticket-web-variant.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REF_REL = "skills/jira-ticket/references/web-connector-variant.md";
const SKILL_REL = "skills/jira-ticket/SKILL.md";
const OPENAI_REL = "skills/jira-ticket/agents/openai.yaml";

const failures = [];
function read(rel) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) {
    failures.push(`missing file: ${rel}`);
    return "";
  }
  return fs.readFileSync(file, "utf8");
}

const ref = read(REF_REL);
const skill = read(SKILL_REL);
const openai = read(OPENAI_REL);

// 각 불변식은 [이름, 대상 텍스트, 정규식] 형태다. 대상이 비면 해당 검사는 FAIL이다.
const checks = [
  // 1. 진입 근거 2종
  ["진입 근거 (a): node --version 실행 오류 원문", ref, /node --version/],
  ["진입 근거 (a): 실행 오류 원문 기록", ref, /실행 오류 원문/],
  ["진입 근거 (b): Node·Shell 실행 Capability 없음 확인", ref, /Node·Shell 실행 (Capability|도구)[^\n]*없/],
  ["진입 근거 둘 중 하나 필수", ref, /둘 중 하나/],
  // 2. 로컬 실행 가능 시 사용 금지
  ["로컬 경로 명령 명시", ref, /oh-my-ai jira-ticket --json/],
  ["로컬 실행 가능 시 이 경로 사용 금지", ref, /(Node|로컬)[^\n]*(실행 가능|가능)[^\n]*(금지|사용하지)/],
  ["로컬 경로가 의무", ref, /로컬 경로[^\n]*의무/],
  // 3. RPL 프로젝트 단건만
  ["RPL 프로젝트 단건 생성", ref, /RPL[^\n]*단건/],
  // 4. 금지 경로 4종
  ["금지: 묶음 생성(Bundle Create)", ref, /묶음 생성[^\n]*금지|금지[^\n]*묶음 생성/],
  ["금지: G3 Target Create (E.1)", ref, /G3 Target Create[^\n]*\(E\.1\)|E\.1[^\n]*금지/],
  ["금지: §8.3 일반 Task 경로 (E.2)", ref, /§8\.3[^\n]*\(E\.2\)|E\.2[^\n]*금지/],
  ["금지: 하위 작업 생성", ref, /하위 작업[^\n]*금지|금지[^\n]*하위 작업/],
  // 5. 중복 검색·승인·재시도 금지·BLOCKED
  ["중복 검색 커넥터 검색 필수", ref, /중복 검색/],
  ["불완전 검색이면 Create 0", ref, /불완전[^\n]*Create 0|Create 0[^\n]*불완전/],
  ["정확한 Preview 전문 승인", ref, /Preview 전문[^\n]*승인/],
  ["일반적 긍정 승인 불인정", ref, /일반적 긍정[^\n]*(불인정|인정하지)/],
  ["Preview 변경 시 재승인", ref, /Preview[^\n]*바뀌[^\n]*재승인|재승인/],
  ["생성 1회", ref, /1회/],
  ["Read-back 검증과 Key 정규식", ref, /\^RPL-\[1-9\]\[0-9\]\*\$/],
  ["Read-back 대상 Project·Summary·URL", ref, /Read-back[^\n]*URL|URL[^\n]*Read-back/],
  ["불명확 응답 자동 재시도 금지", ref, /자동 재시도 금지/],
  ["불명확 시 재검색 후 BLOCKED", ref, /BLOCKED/],
  ["보상 생성 금지", ref, /보상 생성 금지/],
  // 6. 생성 직전 검사: 최소 필드 8종과 Preview 원문 대조
  ["최소 입력 필드 Project", ref, /Project/],
  ["최소 입력 필드 Issue Type", ref, /Issue Type/],
  ["최소 입력 필드 Summary", ref, /Summary/],
  ["최소 입력 필드 Assignee", ref, /Assignee/],
  ["최소 입력 필드 Priority", ref, /Priority/],
  ["최소 입력 필드 Product", ref, /Product/],
  ["최소 입력 필드 Primary Repository", ref, /Primary Repository/],
  ["최소 입력 필드 Area", ref, /Area/],
  ["누락 시 Create 0", ref, /누락[^\n]*Create 0|Create 0[^\n]*누락/],
  ["Preview 원문 대조, 불일치 시 재승인", ref, /Preview 원문[^\n]*일치|일치[^\n]*Preview 원문/],
  // 7. 보고 표기
  ["보고: preview_id 해시 결합 NOT_RUN", ref, /preview_id[^\n]*NOT_RUN/],
  ["보고: Create 1회 Ledger UNVERIFIED", ref, /Ledger[^\n]*UNVERIFIED/],
  ["보고: 필수 필드 Hook NOT_RUN", ref, /Hook[^\n]*NOT_RUN/],
  ["보고: 최종 상태 문구", ref, /생성됨 · 1회 보장 미검증\(UNVERIFIED\)/],
  ["PASS·DONE 금지", ref, /PASS[^\n]*DONE[^\n]*금지|금지[^\n]*PASS[^\n]*DONE/],
  ["동등 주장 금지", ref, /동등[^\n]*(쓰지 않|주장하지|금지)|(쓰지 않|주장하지|금지)[^\n]*동등/],
  // SKILL.md 연결 절
  ["SKILL.md: E.3 절 제목", skill, /## E\.3 Web 커넥터 전용 대체 경로 \(RPL-118\)/],
  ["SKILL.md: reference 링크", skill, /references\/web-connector-variant\.md/],
  ["SKILL.md: 기존 로컬 경로 우선 문구", skill, /E\.3[\s\S]*Node·Shell[\s\S]*로컬/],
  // openai.yaml: 필요 시 한 문장 추가 (추가하지 않았다면 이 검사는 건너뛴다)
  ["openai.yaml: Web 경로는 Node·Shell이 없을 때만", openai, /Node·Shell이 없을 때만 references\/web-connector-variant\.md/],
];

for (const [name, target, pattern] of checks) {
  if (!target) {
    failures.push(`${name} (대상 파일 없음)`);
    continue;
  }
  if (!pattern.test(target)) failures.push(name);
}

// 금지된 단언: 동등 주장이 긍정 문장으로 들어가면 안 된다.
const forbiddenClaims = [/기존 로컬 경로와 동등하다/, /로컬 경로와 동등하게/, /PASS\s*\(?DONE/];
for (const pattern of forbiddenClaims) {
  if (pattern.test(ref)) failures.push(`금지 표현 존재: ${pattern}`);
}

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length}개 불변식 위반`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS: web connector variant 계약 ${checks.length}개 불변식 확인`);
