#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import { needsJiraFirstDevelopmentPreflight } from "./lib/jira-first-development-intent.mjs";
import { OPT_IN_MARKER } from "./lib/jira-tracking-guard.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cases = [
  ["Carelog OAuth 개선 시작하자", true],
  ["RPL-113 기존 이슈 확인하고 이어서 개발해", true],
  ["이 PR #2 Finding 수정해줘", true],
  ["Finance의 새로운 이체 API 구현해줘", true],
  ["로그인 API 오류 수정해줘", true],
  ["Please fix the OAuth login API", true],
  ["Carelog OAuth 개선 아이디어만 설명해줘", false],
  ["Finance API 구현하지 마", false],
  ["이 PR #2 코드는 수정하지 말고 설명만 해줘", false],
  ["Jira 티켓 만들지 마", false],
  ["Jira 티켓이 뭔지 설명해줘", false],
  ["일반적인 캐시 전략이 뭐야?", false],
  ["What is an API?", false],
  ["이 변경은 앞으로 개발할 수 있을까?", false],
  // One explanatory/negative clause must not suppress a separate action.
  ["Carelog OAuth가 뭐야? 로그인 API 오류도 수정해줘", true],
  ["Finance API 구현하지 마. 대신 Carelog OAuth 로그인 오류 수정해줘", true],
  // A bare question is not an implementation instruction.
  ["Carelog OAuth 코드를 개발해?", false],
  ["우리 Backend API 구현해준 적 있어?", false],
  // Natural request variants absent from the original finite verb list.
  ["로그인 기능 변경해줘", true],
  ["PR #85 수정 좀 부탁해", true],
  ["/async-batch RPL-113 이어서 처리해줘", true],
  ["로그인 API 수정해줘?", true],
  ["로그인 API 구현해?", false],
  ["Carelog OAuth가 뭐야?", false],
  ["그 OAuth 수정하지 마. API 문서 구현해줘", true],
  // Advisory Jira-first preflight: explicit additions are development requests.
  ["로그인 API에 토큰 만료 검증을 추가해줘", true],
  ["로그인 API 기능 만들어줘. 아니 로그인 API는 만들지 마", false],
  ["로그인 API 만들어줘. 결제 API 만들어줘. 아니 결제 API 만들지 마", true],
  ["로그인 API 만들어줘. 결제 API 만들어줘. 아니 로그인 API 만들지 마", true],
  ["로그인 API 만들어줘, 결제 API 만들어줘. 아니 로그인 API 만들지 마", true],
  ["로그인 API 만들어줘. 아니 로그인 API 만들지 마, 결제 API 만들어줘", true],
  ["로그인 API 만들어줘. 아니 로그인 API 만들지 마", false],
  ["로그인 API 기능 만들어주세요", true],
  ["로그인 API 기능 만들어 주세요", true],
  ["로그인 API 기능 만들어주세요?", true],
  ["로그인 API 만들어 주실래요?", true],
  ["로그인 API 만들어 주실 수 있나요?", true],
  ["PR #85 수정해줘. 아니 PR 85 수정하지 마", false],
  ["PR 85 수정해줘. 아니 PR #86 수정하지 마", true],
  ["로그인 API 기능 만들어 주세요?", true],
  ["로그인 API 기능 만들지 마", false],
  ["로그인 API 기능 만들어주지 마", false],
  ["RPL-113 진행시키지 마", false],
  ["RPL-113 진행시켜주지 마", false],
  ["RPL-113 수정해줘. 아니 RPL-114 수정하지 마", true],
  ["RPL-113 로그인 API 수정해줘. 아니 RPL-114 로그인 API 수정하지 마", true],
  ["PR #85 수정해줘. 아니 PR #86 수정하지 마", true],
  ["PR #85 수정해줘. 아니 PR 85 수정하지 마", false],
  ["PR 85 수정해줘. 아니 PR #86 수정하지 마", true],
  ["로그인 API 만들어 주실래요?", true],
  ["로그인 API 만들어 주실 수 있나요?", true],
  ["RPL-113 진행하지 마", false],
  ["RPL-0 진행시켜", false],
  ["RPL-0123 진행시켜", false],
  ["로그인 API 기능 만들지 말고 OAuth 오류 수정해줘", true],
  ["RPL-113 진행시키지 말고 Finance API 오류 수정해줘", true],
  ["로그인 API 기능 만들어줘, 다른 건 만들지 마", true],
  ["로그인 API 기능 만들어줘, 단 테스트는 만들지 마", true],
  ["로그인 API 만들어줘. 아니 OAuth는 만들지 마", true],
  ["로그인 API에 검증 추가해줘", true],
  ["로그인 API에 토큰 만료 검증을 추가해줄래?", true],
  ["로그인 API 추가해줘?", true],
  // Negated additions, concept questions, and bare questions are not requests.
  ["로그인 API 검증을 추가하지 마", false],
  ["로그인 API 검증 추가해주지 마", false],
  ["로그인 API에 검증 추가해 주지 말아줘", false],
  ["로그인 API에 검증 추가해?", false],
  ["로그인 API가 뭔지 설명해줘", false],
  // An explanatory clause must not hide an independent addition request.
  ["Carelog OAuth가 뭐야? 로그인 API에 검증 추가해줘", true],
];
// Independent actions and exclusions inside one sentence must not suppress one another.
const scopeCases = [
  ["로그인 API 검증 추가해줘, 다른 건 수정하지 마", true],
  ["로그인 API 구현하지 말고, OAuth 오류 수정해줘", true],
  ["로그인 API 변경하지 말고 결제 API에 보안 검증 추가해줘", true],
  ["로그인 API 테스트 추가해줘, 나머지는 변경하지 마", true],
  ["로그인 API 검증 추가해줘, 그 외는 수정하지 마", true],
  ["로그인 API 테스트 추가해줘, 단 실제로는 구현하지 마", false],
  ["로그인 API 구현하지 말고, 설명만 해줘", false],
  ["로그인 API 변경하지 마, 다른 건 설명해줘", false],
  ["로그인 API 추가해주지 마, 다른 것도 수정하지 마", false],
  ["로그인 API 추가해줘?", true],
];
cases.push(...scopeCases);
// Additional adversarial regression: scope, retraction, natural requests.
const additionalCases = [
  ['로그인 API 오류를 고쳐줘. 그런데 나머지는 수정하지 마',true],
  ['로그인 API 버그를 수정해줘, 다만 테스트는 추가하지 마',true],
  ['로그인 API 버그를 수정해줘, 단 테스트는 추가하지 마',true],
  ['로그인 API 인증 오류를 수정하지 마, 다른 건 로그인 기능 개선해줘',true],
  ['로그인 API 오류 수정해줘, 그 외는 손대지 마',true],
  ['로그인 API 오류 수정해줘, 기존 코드는 변경하지 마',true],
  ['로그인 API 오류 수정하지 말고 새로운 기능 추가해줘',true],
  ['로그인 API 오류 수정하지 말고, 기능 추가해줘',true],
  ['로그인 API 오류 수정하지 마; 대신 토큰 검증 추가해줘',true],
  ['로그인 API 수정하지 말고 OAuth 개선해줘',true],
  ['로그인 API 오류 고쳐줘 하지만 실제로는 수정하지 마',false],
  ['로그인 API 추가해줘 단 실제로는 추가하지 마',false],
  ['로그인 API를 추가해줘? 아니, 취소할게',false],
  ['로그인 API 추가해줘. 아니, 취소할게',false],
  ['로그인 API 코드를 고쳐줘, 아니 그냥 설명해줘',false],
  ['로그인 API 수정해줘(실행하지 말고 예시만)',false],
  ['로그인 API에 토큰 체크를 추가해 주세요',true],
  ['로그인 API에 토큰 체크 추가해주세요',true],
  ['로그인 API 기능을 새로 만들어줘',true],
  ['OAuth 기능을 구현해주세요',true],
  ['RPL-113 진행시켜',true],
  ['로그인 API를 고쳐줄 수 있어?',false],
  ['로그인 API를 고쳐줄래?',true],
  ['로그인 API는 설명해줘, Finance API 오류는 수정해줘',true],
  ['로그인 API 개선해줘, 대신 Finance API는 건드리지 마',true],
  ['로그인 API 개선해줘, 대신 Finance API 오류도 수정해줘',true],
  ['로그인 API 만들어줘. 아니 로그인 API 만들지 마.',false],
  ['로그인 API 만들어줘, 아니 로그인 API 만들지 마.',false],
  ['로그인 API 버그 수정해줘. 아니 로그인 API 수정하지 마',false],
  ['로그인 API에 검증 추가해줘. 아니 로그인 API는 수정하지 마',false],
  ['로그인 API 만들어줘. 로그인 API 수정해줘. 아니 로그인 API 작업하지 마',false],
  ['로그인 API 만들어줘. 결제 API 수정해줘. 아니 로그인 API 작업하지 마',true],
  ['로그인 API 기능 만들어줘. 아니 로그인 API 오류 수정하지 마',true],
  ['로그인 API 오류 수정해줘. 아니 로그인 API 기능 만들지 마',true],
  ['로그인 API 오류 수정해줘. 아니 로그인 API 수정하지 마',false],
  ['로그인 API 기능 만들어줘. 아니 로그인 API 만들지 마',false],
  ['로그인 API 만들어줘. 결제 API 만들어줘. 아니 만들지 마',true],
  ['로그인 API 만들어줘 그리고 결제 API 만들어줘. 아니 만들지 마',true],
  ['로그인 API 수정해줘, 결제 API 구현해줘. 아니 구현하지 마',true],
  ['로그인 API 수정해줘 하지만 결제 API 구현해줘. 아니 구현하지 마',true],
  ['로그인 API 만들어줘. 아니 만들지 마',false],
  ['로그인 API 만들어줘. 아니, 그 로그인 API는 만들지 마',false],
  ['로그인 API 수정해줘, 사실 로그인 API는 수정하지 마',false],
  ['로그인 API 만들어줘. 아니, 해당 로그인 API는 만들지 마',false],
  ['로그인 API 수정해줘, 실은 로그인 API는 수정하지 마',false],
  ['로그인 API 만들어줘. 결제 API 만들어줘. 아니, 해당 로그인 API는 만들지 마',true],
  ['로그인 API 만들어줘. 아니 그냥 만들지 마',false],
  ['로그인 API 만들어줘. 아니 이건 만들지 마',false],
  ['로그인 API 만들어줘. 아니 이제 만들지 마',false],
  ['로그인 API 만들어줘. 결제 API 만들어줘. 아니 그냥 만들지 마',true],
  ['로그인 API가 뭐야? 문장 수정해줘',false],
  ['로그인 API가 뭐야, 문장 수정해줘',false],
  ['로그인 API 상태를 확인해줘, 문장 수정해줘',false],
  ['로그인 API 상태를 확인해줘 그리고 문장 수정해줘',false],
  ['문장 수정해줘, 로그인 API 상태를 확인해줘',false],
  ['문장 수정해줘 그리고 로그인 API 상태를 확인해줘',false],
  ['로그인 API는 수정하지 말고 문장 수정해줘',false],
  ['로그인 API 수정해줘, 테스트는 수정하지 마',true],
  ['로그인 API 수정해줘 그리고 테스트는 수정하지 마',true],
  ['로그인 API 수정해줘 (테스트는 수정하지 마)',true],
  ['로그인 API 수정해줘. 아니 테스트는 수정하지 마',true],
  ['로그인 API 수정해줘 (토큰은 수정하지 마)',true],
  ['로그인 API 수정해줘 (검증은 수정하지 마)',true],
  ['로그인 API 수정해줘. 아니 토큰은 수정하지 마',true],
  ['로그인 API 수정해줘, 테스트는 수정하지 마, 문장 수정해줘',true],
  ['로그인 API 상태를 확인해줘, 문장 수정해줘, 테스트는 수정하지 마',false],
  ['로그인 API 수정해줘 (실행하지 말고 예시만)',false],
  ['로그인 API 수정해줘 (실행하지 말고 예시만).',false],
  ['결제 API 수정해줘. 로그인 API 수정해줘 (실행하지 말고 예시만)',true],
  ['결제 API 수정해줘, 로그인 API 수정해줘 (실행하지 말고 예시만)',true],
  ['로그인 API 수정해줘. 결제 API가 뭐야? (실행하지 말고 예시만)',true],
  ['Carelog OAuth가 뭐야, 로그인 API 오류 수정해줘',true],
  ['로그인 API가 뭔지 알려줘, 결제 API 수정해줘',true],
  ['로그인 API 고쳐주세요',true],
  ['로그인 API 고쳐 주실래요?',true],
  ['로그인 API 수정해줘; 결제 API 구현하지 마',true],
  ['로그인 API 수정해줘 그리고 결제 API는 수정하지 마',true],
  ['로그인 API 수정하지 마 그리고 결제 API 수정해줘',true],
  ['로그인 API 만들어줘 그리고 결제 API 만들어줘. 아니 로그인 API 만들지 마',true],
  ['RPL-113 로그인 API 수정해줘. 아니 로그인 API 수정하지 마',false],
  ['로그인 API 수정해주지 마',false],
  ['로그인 API 수정해 주지 말아줘',false],
  ['로그인 API 구현해주지 마',false],
  ['로그인 API 구현하지 마',false],
  ['로그인 API 고쳐주지 마',false],
  ['로그인 API에 변경 사항을 추가해 줘',true],
  ['로그인 API에 검증 추가해 줬어.',false],
  ['로그인 API 추가하는 법만 설명해줘',false],
  ['API 구현하지 말고 기능 개선 방법 설명해줘',false],
  ['로그인 API 수정하지 말고 기능 개선만 해줘',true],
];
cases.push(...additionalCases);
// RPL-166: noun-form requests and long GOAL documents must not be silently missed.
const rpl166Cases = [
  ["f1 개선", true],
  ["f1 개선 요청", true],
  ["f1 개선 아이디어가 뭐야?", false],
  ["f1 개선 아이디어만 설명해줘", false],
  // Long GOAL document: the request sits beyond the former 2000-character cut.
  ["# GOAL\nRPL-166 배경과 목표 정리.\n" + "배경 설명 문장입니다. ".repeat(150) + "\nCarelog OAuth 로그인 흐름을 구현해줘.", true],
  ["# GOAL\n" + "배경 설명 문장입니다. ".repeat(150) + "\nCarelog OAuth 로그인 흐름을 설명만 해줘.", false],
  // RPL-166 real failure sentence: a GOAL header plus /dev-main-flow invocation with no action verb.
  ["[Developer AI Platform · GOAL] 기존 하네스 개발 인수 및 실제 연속 개발 완성\n/dev-main-flow /RESUME /SENIOR /F1 /한글화\n레인별 목적 브랜치에서 구현·테스트·draft PR 생성과 갱신을 허용한다.", true],
  ["1. f1 개선", true],
  ["이게 뭐더라?", false],
  ["왜 성공한거야?", false],
];
cases.push(...rpl166Cases);

const newTrackableWorkCases = [
  ["Research·TechHive Skill 신규 개발해줘",true],
  ["Research·TechHive 스킬 하나 만들어줘",true],
  ["새로운 research-skill 개발해줘",true],
  ["TechHive에 넣을 자동 리서치 스킬 설계해줘",true],
  ["TechHive 리서치 수집 Skill 구현해줘",true],
  ["Research TechHive 스킬 개발 시작하자",true],
  ["TechHive 문서 작성 스킬 만들어줘",true],
  ["RPL-113에서 TechHive Skill 이어서 구현해줘",true],
  ["TechHive 스킬이 뭐야? 대신 새 리서치 Skill 구현해줘",true],
  ["TechHive 스킬은 개발하지 마. 대신 로그인 API 오류 수정해줘",true],
  ["로그인 API 오류 수정해줘",true],
  ["새로운 Research 스킬 만들자",true],
  ["Research·TechHive 스킬이 뭔지 설명해줘",false],
  ["Research 기술 동향을 한 번 조사해서 알려줘",false],
  ["“Research·TechHive Skill 만들어줘”라는 문장을 분석해줘",false],
  ["TechHive 스킬 구현해줘 (실행하지 말고 예시만)",false],
  ["TechHive 스킬 만들지 마",false],
  ["TechHive 스킬 만들어줘. 아니, 취소할게",false],
  ["RPL-113 현재 상태 알려줘",false],
  ["Jira-first 자동 판단 동작 설명만 해줘",false],
  ["Research 스킬 개발하는 법만 알려줘",false],
  ["TechHive 스킬 추가해 줬어",false],
  ["캐싱 전략이 뭐야?",false],
  ["TechHive에 쓸 만한 기존 스킬 추천해줘",false],
  ["새로운 연구 파이프라인 개발하자",true],
  ["리서치 시스템 구현하자",true],
  ["새 SKILL.md 작성해줘",true],
  ["새로운 Hook을 구현해줘",true],
  ["개인 개발 어댑터 개선해줘",true],
  ["인프라 설계해줘",true],
  ["'Research Skill' 개발해줘",true],
  ["\"Research Skill 만들어줘\"라고 쓰여 있어. 로그인 API 수정해줘",true],
  ["TechHive 스킬 설계하지 마",false],
  ["\"Skill 만들어줘\"라는 예문을 번역해줘",false],
  ["`Skill 만들어줘`라는 문구의 의미를 분석해줘",false],
  ["스킬 개발해 줬어.",false],
  ["Research 스킬은 어떻게 설계해?",false],
  ["연구 파이프라인 개념만 설명해줘",false],
  ["리서치 시스템 만들 수 있어?",false],
  ["```text\nSkill 만들어줘\n```\n이 프롬프트 평가해줘",false],
  ["스킬 개발하자. 아니 스킬 개발하지 마",false],
  ["로그인 API 구현해줘, 스킬은 설계하지 마",true],
  ["TechHive Skill 하나 만들자",true],
  ["Research는 별도 티켓으로 개발",true],
  ["Research는 별도 티켓으로 개발하지 마",false],
  ["'Research는 별도 티켓으로 개발'이라는 표현을 설명해줘",false],
  ["축하 문서 작성해줘",false],
];
cases.push(...newTrackableWorkCases);

// RPL-113 independent review: actual natural-language misses, false positives and scoped withdrawals.
const reviewerDeltaCases = [
  ["Research Skill 개발해줘",true],
  ["새로운 Hook을 구현해줘",true],
  ["새로운 훅을 만들어줘",true],
  ["Research Skill 개발 부탁해",true],
  ["Research Skill 생성해줘",true],
  ["TechHive Skill 설계부터 진행해줘",true],
  ["새 `SKILL.md` 작성해줘",true],
  ["Please design a new research skill",true],
  ["“Research Skill 개발해줘”라는 문장을 분석해줘",false],
  ["“새 SKILL.md 작성해줘”라는 문장을 분석해줘",false],
  ["Skill에서 build 명령어가 사용되는지 확인해줘",false],
  ["Skill build 방법을 조사해줘",false],
  ["Research Skill을 설계해 봤어",false],
  ["> Research Skill 개발해줘",false],
  ["Research Skill 설계해줘. 아니, 취소할게",false],
  ["Research Skill 설계해줘. 취소할게",false],
  ["Research Skill 설계해줘. 아니 보류해줘",false],
  ["Research Skill 설계해줘. 아니 Research Skill 설계하지 마",false],
  ["Research Skill 설계해줘. 아니 Research 스킬 설계하지 마",false],
  ["로그인 API 수정해줘. Research Skill 설계해줘. 취소할게",true],
  ["로그인 API 수정해줘. Research Skill 설계해줘. 아니 Research 스킬 설계하지 마",true],
  ["Research Skill 설계해줘. 로그인 API 수정해줘. 아니 Research 스킬 설계하지 마",true],
  ["Research Skill 생성하지 마",false],
  ["Research Skill을 생성해 봤습니다",false],
  ["“새 `SKILL.md` 작성해줘”라는 문장을 분석해줘",false],
  ["> Research Skill 개발해줘\n로그인 API 수정해줘",true],
  ["Please build a new skill",true],
  ["Explain how to build a skill",false],
  ["Do not design a research skill",false],
  ["Research Skill 설계해줘. 보류해줘",false],
  ["Research Skill 설계해줘. 로그인 API 수정해줘. 취소할게",true],
  ["\"Please design a new research skill\" 문장 번역해줘",false],
  ["\"Please design a new research skill\". 로그인 API 수정해줘",true],
];
cases.push(...reviewerDeltaCases);

// RPL-113 Runtime feedback: explicit resume intent and withdrawal boundaries.
const resumeIntentCases = [
  ["RPL-113 기존 작업 이어서 진행해줘",true],
  ["RPL-113 이어서 진행해",true],
  ["PR #208 이어 진행해 주세요",true],
  ["Carelog OAuth 이어서 진행해주세요",true],
  ["RPL-113 이어서 진행해줘?",true],
  ["RPL-113 이어서 진행해?",false],
  ["RPL-113 이어서 진행하지 마",false],
  ["RPL-113 이어서 진행해주지 마",false],
  ["RPL-113 이어서 진행해 주지 말아줘",false],
  ["RPL-113 이어서 진행해 줬어.",false],
  ["“RPL-113 이어서 진행해줘”라는 문장을 분석해줘",false],
  ["RPL-113 이어서 진행해줘. 아니, 취소할게",false],
  ["RPL-113 이어서 진행해줘. 아니 RPL-113 진행하지 마",false],
  ["로그인 API 수정해줘. RPL-113 이어서 진행해줘. 취소할게",true],
  ["RPL-113 이어서 진행하는 방법만 설명해줘",false],
  ["이어서 진행해줘",false],
];
cases.push(...resumeIntentCases);

// Independent delta review: explicit continuation, global cancellation, past status.
const resumeClosureCases = [
  ["RPL-113 계속 진행해줘",true],
  ["RPL-113 이어서 진행하자",true],
  ["RPL-113 작업 재개해줘",true],
  ["PR #208 계속 진행하자",true],
  ["RPL-113 재개하자",true],
  ["RPL-113 이어서 진행해줘. 아니 전부 취소",false],
  ["로그인 API 수정해줘. RPL-113 계속 진행해줘. 아니 전부 취소",false],
  ["로그인 API 수정해줘. RPL-113 계속 진행해줘. 모두 취소할게",false],
  ["로그인 API 수정해줘. RPL-113 계속 진행해줘. 취소할게",true],
  ["RPL-113 이어서 진행해 놓은 상태야",false],
  ["RPL-113 계속 진행해 둔 상태야",false],
  ["RPL-113 작업 재개하지 마",false],
  ["RPL-113 작업 재개해주지 마",false],
  ["RPL-113 작업 재개해 줬어",false],
  ["RPL-113 계속 진행해?",false],
  ["“RPL-113 계속 진행해줘”라는 문장을 분석해줘",false],
  ["계속 진행해줘",false],
  ["작업 재개해줘",false],
  ["RPL-113 작업 재개해줘. 아니 RPL-113 재개하지 마",false],
  ["로그인 API 수정해줘. RPL-113 작업 재개해줘. 아니 RPL-113 재개하지 마",true],
  ["RPL-113 이어서 진행해줘. 아니 전부 보류",false],
];
cases.push(...resumeClosureCases);

// PR #208 review: English requests detected on master must stay detected.
const englishImperativeCases = [
  ["Login API bug: fix it now",true],
  ["I want you to implement the oauth flow",true],
  ["Skill build 방법을 조사해줘",false],
  ["Skill에서 build 명령어가 사용되는지 확인해줘",false],
  ["Explain how to build a skill",false],
];
cases.push(...englishImperativeCases);

// RPL-225: compound requests that create a Jira ticket and then start implementation are Jira-first development.
// A plain ticket-creation request without a development continuation stays outside this advisory.
const ticketHandoffCases = [
  ["티켓 만들어서 바로 구현까지", true],
  ["Jira 티켓 만들어서 바로 구현까지 해줘", true],
  ["Jira 생성하고 작업 시작", true],
  ["Jira 티켓 생성하고 작업 시작해줘", true],
  ["RPL-225 티켓 만들어서 구현까지 진행해", true],
  ["Jira 티켓 만들지 말고 로그인 API 구현해줘", true],
  ["Jira 티켓 만들어줘", false],
  ["Jira 티켓 만들지 마", false],
  ["Jira 티켓 만들어서 구현까지 필요한지 설명만 해줘", false],
  ["Jira 티켓 만들어서 구현까지 가능해?", false],
  ["Jira 생성하고 작업 시작하지 마", false],
  ["Jira 티켓이 뭔지 설명해줘", false],
  // RPL-225 review m-1: spacing and particle variants of the same negation stay non-requests.
  ["Jira 티켓 만들어서 작업 시작 하지 마", false],
  ["티켓 만들어서 구현까지 하지 마", false],
  ["Jira 생성하고 작업 시작은 하지 마세요", false],
  ["티켓 만들어서 바로 구현은 안 돼", false],
  ["Jira 티켓 만들어서 구현까지는 필요 없어", false],
  ["티켓 만들어서 작업 시작 안 해도 돼", false],
  ["Jira 티켓 만들어서 작업 시작 금지", false],
  ["로그인 기능 구현까지 하지 마", false],
  // RPL-225 review m-4: "안" must not match inside 안전·안정화 (word boundary).
  ["로그인 기능 구현까지 안전하게 해줘", true],
  ["결제 버그 바로 구현 안정화까지 해줘", true],
];
cases.push(...ticketHandoffCases);

// Quoted or fenced examples (blockquotes, fences inside list items) are data, not instructions.
// A new unquoted request after the quote is still an instruction.
const fencedExampleCases = [
  ["12345. 예시\n\n       > RPL-113 로그인 API 수정해줘", false],
  ["> RPL-113 로그인 API 수정해줘.\n\n이 항목 수정해줘", true],
  ["> RPL-113 로그인 API\n---\nRPL-114 결제 API 수정해줘", true],
  ["> RPL-113 로그인 API 수정해줘\n\n이 요청의 표현을 고쳐줘", false],
  ["Fix the wording below:\n\n> RPL-113 로그인 API 수정해줘", false],
  ["> RPL-113 로그인 API 수정해줘\n\n이 문장 수정해줘", false],
  ["> RPL-113 로그인 API 수정해줘\n\nFix the wording", false],
  ["- > RPL-113 로그인 API 수정해줘", false],
  ["요청 예시야\n> 요청 내용\nRPL-113 로그인 API 수정해줘", false],
  ["> RPL-113 결제 정산 API\n\n수정해줘. 아니 RPL-113 결제 정산 API 수정하지 마", false],
  ["요청 예시야\n> RPL-113 로그인 API 수정해줘", false],
  ["> RPL-113 로그인 API 수정해줘\n\n이 항목 수정해줘", true],
  ["> RPL-113 로그인 API 수정해줘\n\n이 항목 설명해줘", false],
  ["> RPL-113 로그인 API\n\n이 항목 수정해줘", true],
  ["10. 예시\n\n    ```text\n    RPL-113 로그인 API 수정해줘\n    ```", false],
  ["예시\r```text\rRPL-113 로그인 API 수정해줘\r```", false],
  ["아래 예시야\n> ```text\n> RPL-113 로그인 API 수정해줘\n> ```", false],
  ["예시\n- ```text\n  RPL-113 로그인 API 수정해줘\n  ```", false],
  ["- ```text\n  RPL-113 로그인 API 수정해줘\n  ```\nRPL-114 결제 API 수정해줘", true],
  ["아래 요청 문구를 평가해줘.\n```text\nRPL-113 로그인 API 수정해줘\n```", false],
  ["아래 예시야\n~~~text\nFix RPL-113\n~~~", false],
  ["````text\n```\nRPL-113 로그인 API 수정해줘\n````", false],
];
cases.push(...fencedExampleCases);

for (const [prompt, expected] of cases) {
  assert.equal(needsJiraFirstDevelopmentPreflight(prompt), expected, prompt);
}

// Hook runs in an opted-in checkout (marker present) for the intent fixtures below. RPL-166 MINOR: the hint is
// shown only in opted-in repositories; a plain checkout gets no Jira-first hint.
const hookOptedDir = mkdtempSync(path.join(os.tmpdir(), "jira-first-opted-"));
mkdirSync(path.join(hookOptedDir, ".oh-my-ai"), { recursive: true });
writeFileSync(path.join(hookOptedDir, OPT_IN_MARKER), "");
const hookPlainDir = mkdtempSync(path.join(os.tmpdir(), "jira-first-plain-"));
{
  const plain = spawnSync(process.execPath, [path.join(root, "scripts/prompt-routing-hook.mjs"), "--format=text"], {
    cwd: hookPlainDir,
    input: JSON.stringify({ prompt: "RPL-113 진행시켜", cwd: hookPlainDir }),
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!plain.stdout.includes("Jira-first development preflight (advisory only)"), `non-opted repo must not show the Jira-first hint: ${plain.stdout}`);
}

for (const [prompt, expected] of [
  ["Carelog OAuth 개선 시작하자", true],
  ["RPL-113 기존 이슈 확인하고 이어서 개발해", true],
  ["Jira 티켓이 뭔지 설명해줘", false],
  ["Finance API 구현하지 마", false],
  ["로그인 기능 변경해줘", true],
  ["PR #85 수정 좀 부탁해", true],
  ["Carelog OAuth가 뭐야? 로그인 API 오류도 수정해줘", true],
  ["Carelog OAuth 코드를 개발해?", false],
  ["로그인 API에 토큰 만료 검증을 추가해줘", true],
  ["로그인 API 검증을 추가하지 마", false],
  ["로그인 API 버그를 수정해줘, 다만 테스트는 추가하지 마", true],
  ["로그인 API 버그를 수정해줘, 단 테스트는 추가하지 마", true],
  ["로그인 API 기능 만들어줘. 아니 로그인 API는 만들지 마", false],
  ["로그인 API 기능 만들어주세요", true],
  ["로그인 API 기능 만들어주세요?", true],
  ["로그인 API 기능 만들지 마", false],
  ["로그인 API 만들어줘. 아니 로그인 API 만들지 마.", false],
  ["로그인 API 만들어줘. 아니, 그 로그인 API는 만들지 마", false],
  ["로그인 API 수정해줘, 사실 로그인 API는 수정하지 마", false],
  ["로그인 API 만들어줘. 아니, 해당 로그인 API는 만들지 마", false],
  ["로그인 API 수정해줘, 실은 로그인 API는 수정하지 마", false],
  ["로그인 API 만들어줘. 결제 API 만들어줘. 아니, 해당 로그인 API는 만들지 마", true],
  ["로그인 API 수정해주지 마", false],
  ["로그인 API 만들어줘. 결제 API 수정해줘. 아니 로그인 API 작업하지 마", true],
  ["로그인 API 기능 만들어줘. 아니 로그인 API 오류 수정하지 마", true],
  ["로그인 API 만들어줘. 결제 API 만들어줘. 아니 만들지 마", true],
  ["로그인 API 만들어줘 그리고 결제 API 만들어줘. 아니 만들지 마", true],
  ["로그인 API 수정해줘, 결제 API 구현해줘. 아니 구현하지 마", true],
  ["로그인 API 수정해줘 하지만 결제 API 구현해줘. 아니 구현하지 마", true],
  ["로그인 API 만들어줘. 아니 그냥 만들지 마", false],
  ["로그인 API 만들어줘. 아니 이건 만들지 마", false],
  ["로그인 API 상태를 확인해줘, 문장 수정해줘", false],
  ["로그인 API 상태를 확인해줘 그리고 문장 수정해줘", false],
  ["문장 수정해줘, 로그인 API 상태를 확인해줘", false],
  ["문장 수정해줘 그리고 로그인 API 상태를 확인해줘", false],
  ["로그인 API는 수정하지 말고 문장 수정해줘", false],
  ["로그인 API 수정해줘, 테스트는 수정하지 마", true],
  ["로그인 API 수정해줘 그리고 테스트는 수정하지 마", true],
  ["로그인 API 수정해줘 (테스트는 수정하지 마)", true],
  ["로그인 API 수정해줘. 아니 테스트는 수정하지 마", true],
  ["로그인 API 수정해줘 (토큰은 수정하지 마)", true],
  ["로그인 API 수정해줘 (검증은 수정하지 마)", true],
  ["로그인 API 수정해줘. 아니 토큰은 수정하지 마", true],
  ["로그인 API 상태를 확인해줘, 문장 수정해줘, 테스트는 수정하지 마", false],
  ["로그인 API 수정해줘 (실행하지 말고 예시만)", false],
  ["로그인 API 수정해줘 (실행하지 말고 예시만).", false],
  ["결제 API 수정해줘. 로그인 API 수정해줘 (실행하지 말고 예시만)", true],
  ["로그인 API 수정해줘. 결제 API가 뭐야? (실행하지 말고 예시만)", true],
  ["로그인 API가 뭐야? 문장 수정해줘", false],
  ["로그인 API가 뭐야, 문장 수정해줘", false],
  ["Carelog OAuth가 뭐야, 로그인 API 오류 수정해줘", true],
  ["로그인 API가 뭔지 알려줘, 결제 API 수정해줘", true],
  ["로그인 API 고쳐주세요", true],
  ["로그인 API 고쳐 주실래요?", true],
  ["로그인 API 수정해줘; 결제 API 구현하지 마", true],
  ["로그인 API 수정해줘 그리고 결제 API는 수정하지 마", true],
  ["로그인 API 수정하지 마 그리고 결제 API 수정해줘", true],
  ["로그인 API 만들어줘 그리고 결제 API 만들어줘. 아니 로그인 API 만들지 마", true],
  ["RPL-113 로그인 API 수정해줘. 아니 로그인 API 수정하지 마", false],
  ["로그인 API 기능 만들지 말고 OAuth 오류 수정해줘", true],
  ["로그인 API 만들어줘. 아니 OAuth는 만들지 마", true],
  ["로그인 API를 추가해줘? 아니, 취소할게", false],
  ["로그인 API 추가해줘. 아니, 취소할게", false],
  ["RPL-113 진행시켜", true],
  ["로그인 API에 검증 추가해 줬어.", false],
  ["로그인 API 오류 고쳐줘 하지만 실제로는 수정하지 마", false],
  ...newTrackableWorkCases,
  ...reviewerDeltaCases,
  ...resumeIntentCases,
  ...resumeClosureCases,
  ...englishImperativeCases,
]) {
  const result = spawnSync(process.execPath, [path.join(root, "scripts/prompt-routing-hook.mjs"), "--format=text"], {
    cwd: hookOptedDir,
    input: JSON.stringify({ prompt, cwd: hookOptedDir }),
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.error, undefined, `Hook subprocess unavailable (${result.error?.code ?? "unknown"}): ${result.error?.message ?? result.stderr}`);
  assert.equal(result.status, 0, result.stderr);
  const hint = result.stdout.includes("Jira-first development preflight (advisory only)");
  assert.equal(hint, expected, prompt);
  if (expected) {
    assert.match(result.stdout, /do not implicitly invoke jira-work or work-start/);
    assert.match(result.stdout, /never approves Jira Create\/Update or Git Write/);
    assert.match(result.stdout, /connected read-only Jira search capability/);
    assert.match(result.stdout, /failed, partial, or unavailable search is not evidence of no Issue/);
  }
}
console.log("passed: Jira-first advisory intent, positive/negative cases and Hook integration");
