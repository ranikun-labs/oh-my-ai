#!/usr/bin/env node
// RPL-482 jira-ticket 본문 분리 계약 테스트 (문자열 기반, offline).
// 확인하는 것:
//   1) SKILL.md 각 절(제목 유지)에 "남길 것" 핵심 문구(승인·중단·Create 0 조건)가 있다.
//   2) 참고 파일 3개가 존재하고, SKILL.md 링크가 그 파일을 가리킨다.
//   3) 참고 파일에 옮긴 원문의 핵심 문구가 빠지지 않았다.
//   4) 옮긴 상세 문구는 SKILL.md 본문에 다시 남아 있지 않다(중복 이동 방지).
// Jira를 호출하지 않는다. 실행: node scripts/test-jira-ticket-body-split-contract.mjs
// 옵션: --root <repo 루트>  (변형 검사용 사본 루트 지정)
//       --list              (검사 목록을 JSON으로 출력; 변형 검사 도구가 사용)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const rootIdx = argv.indexOf("--root");
const ROOT = rootIdx >= 0 ? path.resolve(argv[rootIdx + 1]) : DEFAULT_ROOT;

const SKILL_REL = "skills/jira-ticket/SKILL.md";
const TARGET_REF = "skills/jira-ticket/references/target-create.md";
const BUG_REF = "skills/jira-ticket/references/bug-path.md";
const BUNDLE_REF = "skills/jira-ticket/references/bundle-create.md";
const WEB_REF = "skills/jira-ticket/references/web-connector-variant.md";
const REF_HEADER = "이 파일은 SKILL.md의 해당 절 상세다. 승인·중단 조건은 SKILL.md가 우선한다.";

// [종류, 대상, 검사 문구]
// body: 대상은 절 제목(정확히 일치하는 한 줄). 그 절 본문 안에 문구가 있어야 한다.
// ref:  대상은 참고 파일 경로. 파일 전체에 문구가 있어야 한다.
// absent: 대상은 SKILL.md 경로. 문구가 없어야 한다(옮긴 상세의 중복 잔존 방지).
const CHECKS = [
  // 1-a. E 공통 절 (E 절 앞부분)
  ["body", "## E. Create", "해당 경로(E.1 G3 Target Create, E.3 §8.3-X 버그 경로, 묶음 생성)면 Preview를 만들기 전에 그 참고 파일을 읽는다"],
  ["body", "## E. Create", "압축됐거나 확실하지 않으면 다시 읽는다"],
  ["body", "## E. Create", "파일을 읽지 못하면 Create 0회로 중단한다"],
  ["body", "## E. Create", "이때 다른 생성 경로로 대신하지 않는다"],
  ["body", "## E. Create", "조건이 Preview 때와 다르면 그 승인은 무효이고 새 Preview와 승인이 필요하다"],
  ["body", "## E. Create", "파일을 읽는 것은 승인이 아니다"],
  ["body", "## E. Create", "Create 뒤에는 다시 읽더라도 Create를 다시 부르지 않는다"],
  // 1-b. E.1 Target 절
  ["body", "## E.1 G3 Target Create — optional, activation-gated", "A request without `metadata.target_create` or `metadata.task_83` MUST produce the existing Legacy `jira.create_required` payload"],
  ["body", "## E.1 G3 Target Create — optional, activation-gated", "Target mode is **preparation only** until Jira Admin/Owner separately approves G3 activation."],
  ["body", "## E.1 G3 Target Create — optional, activation-gated", "Epic은 이 Target 경로로만 만든다"],
  ["body", "## E.1 G3 Target Create — optional, activation-gated", "`metadata.target_create`가 없으면 Search 전에 중단하며, Legacy나 §8.3으로 대신하지 않는다"],
  ["body", "## E.1 G3 Target Create — optional, activation-gated", "Epic Create lane은 현재 Gate 상태상 BLOCKED다"],
  ["body", "## E.1 G3 Target Create — optional, activation-gated", "`metadata.target_create.mode=\"single_supervised\"`는 외부에서 확인된 증거와 별도 G3 Owner 승인 없이는 켜지 않는다"],
  ["body", "## E.1 G3 Target Create — optional, activation-gated", "불일치·불확실하면 격리하고, 자동 재시도나 Legacy 대체를 하지 않는다"],
  ["body", "## E.1 G3 Target Create — optional, activation-gated", "references/target-create.md"],
  // 1-c. E.3 버그 절 (10012 전용, E.2가 기본)
  ["body", "## E.3 §8.3-X 버그 경로 (RPL-225)", "10012(Bug)에만 적용한다"],
  ["body", "## E.3 §8.3-X 버그 경로 (RPL-225)", "공통 규칙은 E.2 §8.3 일반 Task 경로가 기본이고"],
  ["body", "## E.3 §8.3-X 버그 경로 (RPL-225)", "발효 근거(`task_83.effective`), 본문 3항목(`current_behavior`, `expected_behavior`, `reproduction`)"],
  ["body", "## E.3 §8.3-X 버그 경로 (RPL-225)", "담당자 중 하나라도 없거나 확인되지 않으면 Search 전에 중단한다(Create 0)"],
  ["body", "## E.3 §8.3-X 버그 경로 (RPL-225)", "- **Security bugs:** do not put attack steps, affected paths, or secrets in the ticket, PR, commit, or report."],
  ["body", "## E.3 §8.3-X 버그 경로 (RPL-225)", "읽어 온 값이 승인된 값과 다르면 possibly_applied이며 다시 만들지 않는다"],
  ["body", "## E.3 §8.3-X 버그 경로 (RPL-225)", "Sub-task는 계속 막힌다"],
  ["body", "## E.3 §8.3-X 버그 경로 (RPL-225)", "references/bug-path.md"],
  // 1-d. 묶음 절
  ["body", "## 묶음 생성 (Bundle Create, RPL-286)", "Jira를 직접 호출하지 않고 묶음 경로"],
  ["body", "## 묶음 생성 (Bundle Create, RPL-286)", "첫 실패에서 멈춘다"],
  ["body", "## 묶음 생성 (Bundle Create, RPL-286)", "모호하면 possibly_applied이며 자동 재시도하지 않는다"],
  ["body", "## 묶음 생성 (Bundle Create, RPL-286)", "승인은 묶음 전체 `preview_id` 하나이고, 자식 하나라도 바뀌면 무효다"],
  ["body", "## 묶음 생성 (Bundle Create, RPL-286)", "§8.3·Target 요청은 묶음에서 거부한다"],
  ["body", "## 묶음 생성 (Bundle Create, RPL-286)", "references/bundle-create.md"],
  // 1-e. 웹 커넥터 절 제목은 그대로 (시험이 찾는다)
  ["body", "## E.3 Web 커넥터 전용 대체 경로 (RPL-118)", "references/web-connector-variant.md"],

  // 2. 참고 파일 헤더
  ["ref", TARGET_REF, `# G3 Target Create 상세 (E.1)\n\n${REF_HEADER}`],
  ["ref", BUG_REF, `# §8.3-X 버그 경로 상세 (E.3)\n\n${REF_HEADER}`],
  ["ref", BUNDLE_REF, `# 묶음 생성 상세 (Bundle Create, RPL-286)\n\n${REF_HEADER}`],

  // 3. 옮긴 원문의 핵심 문구 (base의 원문에서 골라 둔 목록)
  ["ref", TARGET_REF, "## E.1 G3 Target Create — optional, activation-gated"],
  ["ref", TARGET_REF, "Target mode is **preparation only** until Jira Admin/Owner separately approves G3 activation."],
  ["ref", TARGET_REF, "An Epic is created only through this Target path. Legacy Create never substitutes for it."],
  ["ref", TARGET_REF, "Live Jira Create metadata for the exact `RPL` Issue Type"],
  ["ref", TARGET_REF, "Start date `customfield_10015` is required with no default."],
  ["ref", TARGET_REF, "Legacy `customfield_10042`–`10044` are never sent."],
  ["ref", TARGET_REF, "Gate state: the live Epic Create metadata does not contain the Legacy fields."],
  ["ref", TARGET_REF, "`jira.intent_persist_required`: store a **durable pending Intent before Create**"],
  ["ref", TARGET_REF, "Duplicate Intent/replay must stop instead of calling Create again."],
  ["ref", TARGET_REF, "Origin `verified_fields` contains only Target fields actually read and compared"],
  ["ref", TARGET_REF, "never automatically retry or silently fall back to Legacy."],
  ["ref", BUG_REF, "## E.3 §8.3-X 버그 경로 (RPL-225)"],
  ["ref", BUG_REF, "Applies to RPL Bug (`issuetype` 10012) only."],
  ["ref", BUG_REF, "Never copy the example values, and never reuse Task evidence."],
  ["ref", BUG_REF, "full 40-character `main` SHA that was read"],
  ["ref", BUG_REF, "Placeholders such as `TBD` or `확인 필요` count as empty."],
  ["ref", BUG_REF, "`assignee_lookup: {source: \"live_jira_user_lookup\", account_ids: [...]}`"],
  ["ref", BUG_REF, "Zero or several matches block."],
  ["ref", BUG_REF, "- **Security bugs:** do not put attack steps, affected paths, or secrets in the ticket, PR, commit, or report."],
  ["ref", BUG_REF, "If the three body items cannot be written without those details, do not create"],
  ["ref", BUG_REF, "A mismatch or a missing field stays `possibly_applied`; never create again."],
  ["ref", BUNDLE_REF, "## 묶음 생성 (Bundle Create, RPL-286)"],
  ["ref", BUNDLE_REF, "bundle_start -> jira.bundle_search_required"],
  ["ref", BUNDLE_REF, "자식별 중복 verdict가 exact(Parent 일치)면 재사용"],
  ["ref", BUNDLE_REF, "묶음 `preview_id`는 정규화한 묶음 전체(자식별 Preview + verdict)의 SHA-256이다"],
  ["ref", BUNDLE_REF, "한 번 쓴 Preview는 재적재해도 다시 승인할 수 없다"],
  ["ref", BUNDLE_REF, "`possibly_applied`(모호, 자동 재시도 금지)"],
  ["ref", BUNDLE_REF, "Target Create 묶음은 후속이다"],
  ["ref", BUNDLE_REF, "묶음은 Target Create를 지원하지 않는다"],

  // 4. 옮긴 상세가 본문에 다시 남아 있지 않다
  ["absent", SKILL_REL, "jira.intent_persist_required"],
  ["absent", SKILL_REL, "bundle_search_required"],
  ["absent", SKILL_REL, "Duplicate Intent/replay must stop"],
  ["absent", SKILL_REL, "Never copy the example values, and never reuse Task evidence."],
];

// 본문 검사용 절 추출: 정확히 일치하는 제목 줄부터 다음 "## " 제목 직전까지.
function sectionOf(text, heading) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === heading);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

if (argv.includes("--list")) {
  console.log(JSON.stringify(CHECKS));
  process.exit(0);
}

const failures = [];
const cache = new Map();
function read(rel) {
  if (cache.has(rel)) return cache.get(rel);
  const file = path.join(ROOT, rel);
  let text = "";
  if (!fs.existsSync(file)) failures.push(`missing file: ${rel}`);
  else text = fs.readFileSync(file, "utf8");
  cache.set(rel, text);
  return text;
}

// 링크 대상 존재 확인
for (const rel of [TARGET_REF, BUG_REF, BUNDLE_REF, WEB_REF]) read(rel);
const skill = read(SKILL_REL);
for (const ref of ["references/target-create.md", "references/bug-path.md", "references/bundle-create.md"]) {
  if (!skill.includes(ref)) failures.push(`SKILL.md에 링크 없음: ${ref}`);
}

for (const [kind, target, phrase] of CHECKS) {
  if (kind === "body") {
    const section = sectionOf(skill, target);
    if (section === null) failures.push(`절 제목 없음: ${target}`);
    else if (!section.includes(phrase)) failures.push(`절 "${target}"에 문구 없음: ${phrase.slice(0, 60)}`);
  } else if (kind === "ref") {
    if (!read(target).includes(phrase)) failures.push(`${target}에 원문 문구 없음: ${phrase.slice(0, 60)}`);
  } else if (kind === "absent") {
    if (read(target).includes(phrase)) failures.push(`${target}에 옮긴 상세가 남아 있음: ${phrase.slice(0, 60)}`);
  }
}

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length}개 검사 실패`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS: jira-ticket 본문 분리 계약 ${CHECKS.length}개 검사 확인`);
