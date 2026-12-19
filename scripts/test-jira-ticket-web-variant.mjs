#!/usr/bin/env node
// RPL-118 Web 커넥터 전용 대체 경로 계약 테스트 (문자열 기반, offline).
// 확인하는 것: reference·SKILL.md·openai.yaml에 필수 불변식 문장이 있는지.
// 실행 결과(Jira 호출)는 검사하지 않는다. 각 정규식은 한 줄 안에서만 매칭한다([^\n]).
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
// 정규식은 불변식을 드러내는 한 줄만 맞춘다. 줄을 지우면 해당 검사가 FAIL해야 한다.
const checks = [
  // 0. 진입 근거와 우선순위
  ["(a) node --version 실행 오류 원문", ref, /`node --version` 실행 오류 원문/],
  ["(a) Node 미설치 오류만 인정", ref, /\(a\)[^\n]*Node 미설치[^\n]*인정/],
  ["(a) 권한·sandbox 거부·일시 오류 제외", ref, /권한[^\n]*sandbox[^\n]*(제외|인정하지)/],
  ["(b) Node·Shell 실행 Capability 없음 확인", ref, /\(b\)[^\n]*Node·Shell 실행 Capability[^\n]*없/],
  ["진입 근거 둘 중 하나 필수", ref, /둘 중 하나가 기록돼야/],
  ["Shell 보유 Runtime 판정이 (a)보다 우선", ref, /Shell 보유[^\n]*(우선)/],
  // 1. 로컬 경로 우선
  ["로컬 경로 명령 명시", ref, /oh-my-ai jira-ticket --json/],
  ["Shell 실행 가능 Runtime에서 이 경로 사용 금지", ref, /Node·Shell 실행이 가능한 Runtime[^\n]*사용하지 않는다/],
  ["로컬 경로가 의무", ref, /로컬 경로[^\n]*의무/],
  // 2. 허용 범위: RPL 단건, 금지 경로 4종
  ["RPL 프로젝트 티켓 단건 생성", ref, /RPL 프로젝트 티켓 단건 생성만/],
  ["금지: 묶음 생성(Bundle Create)", ref, /금지: 묶음 생성/],
  ["금지: G3 Target Create (E.1)", ref, /금지: G3 Target Create\(E\.1\)/],
  ["금지: §8.3 일반 Task 경로 (E.2)", ref, /금지: §8\.3 일반 Task 경로\(E\.2\)/],
  ["금지: 하위 작업 생성", ref, /금지: 하위 작업 생성/],
  // 3. Issue Type: 허용 목록과 Epic 금지
  ["허용 Issue Type 목록 (Task·Feature·Story·Bug·Research·Tech Debt)", ref, /허용 Issue Type[^\n]*Task[^\n]*Feature[^\n]*Story[^\n]*Bug[^\n]*Research[^\n]*Tech Debt/],
  ["Epic 금지 문구", ref, /Epic은 이 경로에서 금지/],
  ["Epic 금지 시 BLOCKED 보고", ref, /Epic[^\n]*BLOCKED/],
  ["허용 목록 밖 Issue Type은 Create 0", ref, /허용 목록 밖[^\n]*Create 0/],
  // 4. 최소 입력은 SKILL.md E절을 그대로 따른다 (Area 제외)
  ["m-3: Ticket Contract gate 그대로 적용", ref, /Ticket Contract gate[^\n]*그대로 적용/],
  ["최소 입력은 SKILL.md E절 참조", ref, /최소 입력[^\n]*SKILL\.md E절[^\n]*그대로 따른다/],
  ["최소 입력 7종 나열 (Project·Issue Type·Summary·Assignee·Priority·Product·Primary Repository)", ref, /Project, Issue Type, Summary, Assignee, Priority, Product, Primary Repository/],
  ["Area는 최소 입력이 아니다", ref, /Area는 최소 입력이 아니다/],
  ["Area 없으면 Not Verifiable 기록, Create 차단 아님", ref, /Area[^\n]*Not Verifiable[^\n]*차단하지 않/],
  // 5. 중복 검색·승인·재시도 금지·BLOCKED
  ["중복 검색 커넥터 검색", ref, /커넥터 검색으로 Summary 키워드/],
  ["검색 결과 페이지 끝까지 읽기", ref, /결과 페이지를 끝까지 읽는다/],
  ["불완전 검색이면 Create 0", ref, /검색이 불완전하면 Create 0/],
  ["정확한 Preview 전문 명시 승인", ref, /Preview 전문에 대한 명시 승인만 인정/],
  ["이전 대화 승인 불인정", ref, /이전 대화 승인[^\n]*불인정/],
  ["Preview가 바뀌면 재승인", ref, /Preview가 바뀌면 재승인/],
  ["생성 호출은 1회만", ref, /생성 호출은 1회만/],
  ["Read-back Key 정규식", ref, /\^RPL-\[1-9\]\[0-9\]\*\$/],
  ["Read-back 대상 Project·Summary·URL", ref, /Read-back[^\n]*Project[^\n]*Summary[^\n]*URL/],
  ["불명확 응답 자동 재시도 금지", ref, /응답이 불명확하면 자동 재시도 금지/],
  ["재검색 후에도 불명확하면 BLOCKED", ref, /재검색 후에도 불명확하면 BLOCKED/],
  ["보상 생성 금지", ref, /보상 생성 금지/],
  // 6. 생성 직전 검사: Preview 원문 대조
  ["필수 필드 누락 시 Create 0", ref, /필수 필드 누락 시 Create 0/],
  ["Preview 원문 일치 대조", ref, /승인된 Preview 원문과 일치하는지 대조/],
  ["Preview 불일치 시 Create 0과 재승인", ref, /불일치하면 Create 0이고 재승인/],
  // 7. 보고 표기
  ["보고: preview_id 해시 결합 NOT_RUN", ref, /preview_id 해시 결합: NOT_RUN/],
  ["보고: Create 1회 Ledger UNVERIFIED", ref, /Create 1회 Ledger: UNVERIFIED/],
  ["보고: 필수 필드 Hook NOT_RUN", ref, /필수 필드 Hook: NOT_RUN/],
  ["보고: 최종 상태 문구", ref, /최종 상태: 생성됨 · 1회 보장 미검증\(UNVERIFIED\)/],
  ["PASS·DONE 표기 금지", ref, /PASS·DONE 표기는 금지/],
  ["동등 주장 금지", ref, /로컬 경로와 동등하다고 쓰지 않는다/],
  // SKILL.md E.3 연결 절
  ["SKILL.md: E.3 절 제목", skill, /## E\.3 Web 커넥터 전용 대체 경로 \(RPL-118\)/],
  ["SKILL.md: reference 링크", skill, /references\/web-connector-variant\.md/],
  ["SKILL.md: E.3 로컬 경로 우선 문구", skill, /E\.3[\s\S]*Node·Shell 실행이 가능한 Runtime[\s\S]*로컬 경로/],
  ["SKILL.md: E.3 Epic 금지", skill, /## E\.3[\s\S]*Epic[^\n]*금지/],
  // openai.yaml: 어댑터 판단으로 추가한 한 문장
  ["openai.yaml: Web 경로는 Node·Shell이 없을 때만", openai, /Node·Shell이 없을 때만 references\/web-connector-variant\.md/],
];

for (const [name, target, pattern] of checks) {
  if (!target) {
    failures.push(`${name} (대상 파일 없음)`);
    continue;
  }
  if (!pattern.test(target)) failures.push(name);
}

// 금지 표현: 동등 주장의 긍정 문장, PASS/DONE 단정, Epic 허용 목록 포함.
const forbidden = [
  [/기존 로컬 경로와 동등하다/, ref],
  [/로컬 경로와 동등하게/, ref],
  [/PASS\s*\(?DONE/, ref],
  [/허용 Issue Type[^\n]*Epic/, ref],
];
for (const [pattern, target] of forbidden) {
  if (pattern.test(target)) failures.push(`금지 표현 존재: ${pattern}`);
}

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length}개 불변식 위반`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS: web connector variant 계약 ${checks.length}개 불변식 확인`);
