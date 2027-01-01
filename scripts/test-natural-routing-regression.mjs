// RPL-113 자연어 라우팅 회귀 fixture (Hook 경로). MCP 경로는 server/test/harness-tools.test.mjs가 같은 규칙으로 검사한다(scripts는 server/src를 import하지 않는다).
// 실행 후보(candidates)와 진단(diagnostics·note)을 분리해서 검사한다. 네트워크·상태 쓰기 없음.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { matchSkillCandidatesWithStatus } from "./lib/routing-status.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hook = text => matchSkillCandidatesWithStatus(text.toLowerCase().trim(), { indexPath: path.join(root, "skills", "skill-index.json") });
const names = result => result.candidates.map(c => c.name).sort();
const negatedNames = result => (result.diagnostics || []).filter(d => d.negated && !d.ambiguous).map(d => d.name).sort();
const ambiguousNames = result => (result.diagnostics || []).filter(d => d.ambiguous).map(d => d.name).sort();

const hookCases = [
  // Baseline 자연어 (실측 Before/After는 measure 결과 참고)
  ["T2 도입 타당성 리서치", "pgvector 도입 타당성을 리서치해줘", names, ["research"]],
  ["T1 도입 추천 조사", "Kafka 도입할지 RabbitMQ 유지할지 조사해서 추천해줘", names, ["research"]],
  ["N1 인용 명령 질문", "\"/research\" 라는 명령은 어떤 역할이야?", names, []],
  ["N2 스킬 차이 질문(메타)", "research 스킬이랑 tech-hive 스킬 차이가 뭐야?", names, []],
  ["Q-tech-hive 메타 질문", "tech-hive 스킬이 뭐야?", names, []],
  ["A-tech-hive 명시 요청", "테크하이브 스킬 써서 정리해줘", names, ["tech-hive"]],
  // 부정 (진단 층)
  ["R06 부정 후 요약", "/research 하지 마. 내가 준 내용만 요약해", names, []],
  ["R06 부정 진단", "/research 하지 마. 내가 준 내용만 요약해", negatedNames, ["research"]],
  ["T07 등록 금지", "techhive에 등록하지 마. 문서 초안만 줘", names, []],
  ["NG 부정 후 직접 답", "/research 하지 말고 그냥 답해", names, []],
  ["NG 부정 진단", "/research 하지 말고 그냥 답해", negatedNames, ["research"]],
  // 부정 + 명시 혼합 (절 단위 판단)
  ["혼합 부정 절은 실행 불가", "리서치는 하지 말고 /design 으로 이 화면 검수해줘", names, ["design"]],
  ["혼합 부정 절 진단 없음(design 실행)", "리서치는 하지 말고 /design 으로 이 화면 검수해줘", negatedNames, []],
  // 불명확: 같은 스킬이 부정과 명시에 모두 걸림 → 실행하지 않음
  ["불명확 범위는 실행 안 함", "/research 하지 말고 /research 로 조사해줘", names, []],
  ["불명확 범위 진단", "/research 하지 말고 /research 로 조사해줘", ambiguousNames, ["research"]],
  // 화면 검수는 개발 Flow로 가지 않는다 (hook에는 dev-main-flow 트리거가 없어야 함)
  ["E3 화면 검수 hook", "/design 이 화면 검수해줘", names, ["design"]],
  // design 제안 키워드 (RPL-616 R3): 조사 하나가 끼어도 걸리고, 비슷한 글자가 든 다른 말은 걸리지 않는다.
  ["D1 화면 디자인 9문장-1", "화면 디자인해 줘", names, ["design"]],
  ["D2 화면 디자인 9문장-2", "ui 화면 디자인 해줘", names, ["design"]],
  ["D3 화면을 디자인", "화면을 디자인해 줘", names, ["design"]],
  ["D4 화면 시안 만들기", "설정 화면 시안 만들어 줘", names, ["design"]],
  ["D5 화면을 디자인(설정)", "설정 화면을 디자인해 줘", names, ["design"]],
  ["D6 ui 개선", "이 화면 ui 개선해줘", names, ["design"]],
  ["D7 디자인 시안 재작성", "디자인 시안 다시 만들어 줘", names, ["design"]],
  ["D8 리디자인", "홈 화면 리디자인", names, ["design"]],
  ["D9 A안 B안 비교 시안", "A안 B안 비교해서 디자인 시안 줘", names, ["design"]],
  ["D-neg 제시안은 디자인이 아님", "제시안 만들어 줘", names, []],
  ["D-neg 표시안됨은 디자인이 아님", "표시안됨 문제 봐 줘", names, []],
  ["D-neg 계약서 시안은 디자인이 아님", "계약서 시안 검토해 줘", names, []],
  ["D-neg DB 스키마 리디자인은 디자인이 아님", "db 스키마 리디자인", names, []],
  ["D-neg API 응답 구조 리디자인은 디자인이 아님", "api 응답 구조 리디자인해 줘", names, []],
  ["D-neg 리디자인 브랜치 rebase는 디자인이 아님", "리디자인 브랜치 rebase 해 줘", names, []],
  // 일반 화면 작업은 대상과 변경 의도가 같은 절에 있을 때 제안한다.
  ["일반 사용자 안내", "사용 가이드의 일반 사용자 안내를 읽기 쉽게 다듬어 주세요. 문구와 동작은 그대로 유지해 주세요.", names, ["design"]],
  ["신규 제품 화면", "React 제품 시작 틀에 신규 프로젝트 안내 화면을 만들어 주세요.", names, ["design"]],
  ["반응형 문제", "상품 목록 페이지가 모바일에서 깨지지 않게 고쳐 주세요.", names, ["design"]],
  ["공통 컴포넌트", "안내 패널에 기존 공통 컴포넌트를 적용해 주세요.", names, ["design"]],
  ["키보드 접근성", "신청 화면의 키보드 포커스 이동을 개선해 주세요.", names, ["design"]],
  ["백엔드 변경", "백엔드에서 API의 페이지네이션 응답을 개선해 주세요.", names, []],
  ["인프라 변경", "배포 파이프라인의 상태 알림 배치를 수정해 주세요.", names, []],
  ["화면 관련 문서만", "설정 화면 안내 문서의 오탈자만 수정해 주세요.", names, []],
  ["인용 안의 화면 요청", "‘신규 안내 화면을 만들어 주세요’라는 요청을 회의록에 넣어 주세요.", names, []],
  ["화면 변경 부정", "신청 화면의 키보드 포커스를 개선하지 말고 API만 수정해 주세요.", names, []],
  // 고위험 Skill은 묵시 후보가 아니다
  ["H1 목표 계속 진행", "목표 계속 진행해 줘", names, []],
];

let hookPass = 0;
for (const [id, text, pick, expected] of hookCases) {
  assert.deepEqual(pick(hook(text)), expected, `hook ${id}`);
  hookPass += 1;
}

console.log(`natural routing regression PASS: hook ${hookPass}/${hookCases.length} cases (negation, mixed clause, ambiguity, quote, meta, high-risk, screen review).`);
