---
name: design
description: UI·화면·UX 카피·장식 그래픽·모션 작업을 만들거나 검수할 때 쓴다. 제작(탐색→레퍼런스→대안→제작→실제 화면 관찰→개선)과 검수(design-system 규칙 등급·검증 방법으로 위반 판정) 두 모드를 가진다. Use for /design, $design, UI 화면 디자인, 화면 카피 검수, UX 카피 검수, UX 문구 검수, 장식 그래픽, 모션 검수 requests. Do not use for backend API questions, general explanations of design terms, code review, PR review, document or typo fixes, or code-only changes without a visual or copy decision.
metadata:
  source: born-here
  summary: UI·UX 카피·장식 그래픽·모션의 제작과 규칙 기반 검수를 한 진입점으로 묶는 디자인 플레이북
  routing:
    visibility: optional
    risk_level: low
    task_types:
      - design_production
      - design_review
    triggers:
      - kind: keyword
        values:
          - /design
          - $design
          - 디자인 스킬
          - ui 화면 디자인
          - 화면 디자인
          - 화면 카피 검수
          - ux 카피 검수
          - ux 문구 검수
          - 장식 그래픽
          - 모션 검수
    use_when:
      - UI 화면, UX 카피, 장식 그래픽, 모션을 새로 만들거나 기존 것을 규칙에 맞춰 검수하는 요청
    do_not_use_when:
      - 백엔드 API, 데이터 모델 질문
      - 디자인 용어의 일반 설명
      - 코드 리뷰, PR 검수, 문서 교정(오탈자)
---

# Design — 제작과 규칙 검수

이 Skill은 디자인 작업의 **언제·어떻게 쓸지**를 맡는다. 규범·토큰·자산의 정본은 design-system 저장소가 맡는다. 이 Skill은 규범을 복사하지 않고 경로만 가리킨다.

## 1. 진입과 정본

- 정본 저장소: `ranikun-labs/design-system`. 고정 SHA를 쓰지 않는다. 작업 시작 시 (a) 제품 기준 브랜치와 (b) design-system의 최신 main/dev HEAD를 확인해 작업 기록에 전체 SHA로 남긴다.
  - design-system 정본 HEAD는 `git ls-remote`로 직접 확인한다. 로컬 checkout은 `git rev-parse HEAD`로 확인한다. `knowledge-resolve`의 리졸버는 docs 레포 대상이라 design-system 정본 확인에 쓰지 않는다.
  - 로컬 checkout이 원격 최신보다 뒤처졌으면 보고하고, 최신 HEAD 기준으로 다시 확인하기 전까지 판정은 `UNKNOWN`으로 둔다.
- 읽을 경로(필요한 것만, 작업 시작 시 읽는다):
  - `docs/rules/README.md`: 규칙 목록, 등급(필수·권장·자유·비규범), 검증 방법(자동·수동·혼합). 읽는 순서와 충돌 우선순위도 여기를 따른다.
  - `docs/06-qa-checklist.md`: 검수 항목 44개, 항목 ID 기준.
  - 주제별 규칙: `docs/rules/ux-writing.md`, `docs/rules/decoration.md`, `docs/rules/motion.md`, `docs/rules/date-display.md`, `docs/rules/responsive-layout.md`, `docs/rules/wide-layout.md`, `docs/rules/save-outcome-and-next-action.md`.
- 정본을 읽을 수 없으면 검수 판정은 모두 `UNKNOWN`으로 두고 멈추며, 제작 모드에는 이 멈춤을 적용하지 않고 규칙 준수 주장만 `UNKNOWN`으로 두고 탐색·대안을 계속한다. 기억이나 추측으로 판정하지 않는다.
- 우선순위 상세는 design-system의 `docs/rules/README.md` "읽는 순서와 우선순위"를 따른다. 이 Skill에 다시 쓰지 않는다.

## 2. 모드 선택

| 요청 | 모드 |
|------|------|
| 화면·카피·그래픽·모션을 새로 만들거나 고쳐 달라 | 제작 |
| 완성된 화면·문구·에셋이 규칙을 지키는지 봐 달라 | 검수 |
| 만든 뒤 맞는지 확인까지 | 제작 후 검수 |

## 3. 제작 모드

1. 탐색: 제품 맥락, 사용자 상황, 기존 화면, 해당 주제 규칙을 확인한다. 기록은 `references/exploration-log.md` 틀을 쓴다.
2. 기존 확인: 새 토큰·규칙·패턴을 만들기 전에 design-system의 기존 토큰과 규칙을 읽고 의미 중복과 충돌을 기록한다. 같은 의미가 있으면 기존 것을 쓴다. 충돌하면 규칙 영향을 적고 Owner에게 묻는다. 새 규칙이나 계약 변경은 승인 없이 만들지 않는다.
3. 레퍼런스: 외부 예시는 출처와 확인 날짜를 남긴다. 그대로 베끼지 않는다.
4. 대안 2~3개: 각 대안의 장단점과 규칙 영향을 적는다. 추천은 1개만 한다.
5. 제작: 기존 토큰과 컴포넌트를 먼저 쓴다. 새 값을 만들면 규칙 위반 여부를 먼저 본다.
6. 실제 관찰: 렌더된 화면이나 스크린샷으로 확인한다. 확인하지 못하면 `NOT_RUN`으로 적고 이유를 쓴다. 코드만 보고 "잘 보일 것"이라고 단언하지 않는다.
7. 개선: 관찰된 문제만 1라운드 고친다. 새 요구를 임의로 추가하지 않는다.

### 3.1~3.4a 추가 게이트 (제작 모드)

- **3.1 제품 계약 대조**: 프로젝트 지침(CLAUDE.md 등)에 적힌 제품 정본 경로를 찾아 읽고, 읽은 경로를 탐색 기록의 "제품 맥락 근거"에 적는다. 못 읽으면 `UNKNOWN`으로 적는다. 제품 경로를 이 Skill에 하드코딩하지 않는다. 정책 전문은 복사하지 않는다.
- **3.2 승인된 시각 자산 보존**: 승인된 시각 자산(화면·아이콘·그래픽)은 기본적으로 그대로 둔다. 변경은 Owner 승인 후에만 한다.
- **3.4 대안 비교 조건 고정**: 대안을 비교할 때 화면·폭·모드·데이터를 먼저 고정해 기록한다. 조건이 다른 대안끼리는 비교 결과로 쓰지 않는다.
- **3.4a 방향 승인 게이트**: 추천안을 Owner가 승인하기 전에는 고품질 제작을 하지 않는다. 그 전 산출물은 와이어(텍스트 명세·박스 배치)로 제한한다. 와이어를 캡처 시안으로 판정하지 않는다.
- **DS 버전 기록**: design-system 버전은 두 가지를 구분해 적는다.
  - `원격 최신`: `git ls-remote`로 확인한 원격 main/dev HEAD 전체 SHA
  - `승인 버전`: 제품 docs 결정 기록에 남은 태그 + 전체 SHA
  - 원격 최신이 바뀌어도 승인 버전을 자동으로 올리지 않는다. 승격은 Owner 결정 기록이 있을 때만 한다.
- **근거 검사 스크립트(경고 전용)**: oh-my-ai 저장소의 `scripts/design-evidence-check.mjs`로 결과 파일 존재, sha256 일치, PASS 근거, DS 버전 구분 표기를 확인한다. `node scripts/design-evidence-check.mjs <산출물 디렉터리> <기록 파일>`. 경고만 내며 PASS 판정이나 독립 검수를 대체하지 않는다.

### 3.5 실행 자산 연결 (내부 판정일 때만)

- 적용 범위: 산출물이 ranikun-labs 제품(Finance·Carelog·Dev AI)의 화면·문구·에셋이고, 사용자가 외부 프로젝트라고 말하지 않은 경우에만 이 절을 쓴다. 외부 산출물이면 이 표의 경로와 자산 이름을 산출물과 근거 기록에 쓰지 않는다.
- 경로는 design-system 저장소 기준 상대 경로만 쓴다. 제안 문서(`docs/proposals/`)는 비규범이다. 이 경로의 자동 검사 PASS는 시각·콘텐츠 품질 PASS가 아니며, 판정은 §4 규칙으로 한다.

| 단계 | 읽을 정본 (design-system 기준) | 실행 자산 | 남길 증거 |
|------|------|------|------|
| 1. 탐색 | `docs/rules/README.md`, 주제별 `docs/rules/*.md` | 없음(읽기만) | 탐색 기록의 규칙 경로 |
| 2. 기존 확인 | `docs/cases/README.md` (해당 주제만) | 없음 | 중복·충돌 기록 |
| 4. 대안 | `docs/proposals/2026-12-ds-v2/explore/exploration.md` (비교 방법, 제안) | 없음 | 대안별 화면·폭·모드·데이터 고정 기록 |
| 5. 콘텐츠 제작 | `docs/proposals/2026-12-ds-v2/content/design/content-design-system.md`, `docs/proposals/2026-12-ds-v2/content/design/rule-execution-map.md` (규칙→실행 위치 표) | `docs/proposals/2026-12-ds-v2/content/verify.js` (1회 렌더: 넘침·대비·JS 오류) | 실행 날짜, 명령, 요약 수치. 미실행이면 NOT_RUN과 사유 |
| 6. 실제 관찰 | `docs/proposals/2026-12-ds-v2/content/responsive/` 폴더 안 측정 기준 | `docs/proposals/2026-12-ds-v2/content/responsive/measure.js` (1회 실행, 설치된 playwright 경로 필요) | `results.json`·`summary.json`의 sha256 |
| 검수 3. 판정 | `docs/06-qa-checklist.md`, `docs/rules/README.md` | 자동 항목은 검사 명령·테스트 결과 | 항목 ID, 등급, 검증 방법, 관찰 근거 |
| 제작·검수 공통 기록 | 없음 | `scripts/design-evidence-check.mjs` (oh-my-ai, 경고 전용) | 경고 출력과 결과 파일 sha256 |

- 실행 자산을 못 돌리면 `NOT_RUN`으로 적고 사유를 쓴다. 측정 결과 파일을 근거로 인용하기 전에 실행 날짜와 명령을 같이 적는다.

## 4. 검수 모드

1. 대상 고정: 화면 종류(빈 화면·온보딩·제품 소개·프로모션·업무 화면 등), 문구, 에셋, 확인 대상 폭과 모드를 적는다.
2. 규칙 매핑: 각 점검을 `docs/06-qa-checklist.md`의 항목 ID와 `docs/rules/` 규칙 경로에 연결한다. 등급과 검증 방법(자동·수동·혼합)을 함께 적는다.
3. 판정:
   - 자동 항목은 검사 명령·테스트 결과로 판정한다.
   - 수동 항목은 관찰 근거(스크린샷 위치, DOM 확인, 문구 원문)를 남기고 판정한다.
   - 근거가 없으면 `UNKNOWN` 또는 `NOT_RUN`이다. 위반이나 통과로 추정하지 않는다.
4. 출력: `references/verdict-format.md` 형식을 쓴다. 근거는 `references/evidence.md` 틀로 남긴다.

### 과잉 지적 금지

아래는 위반으로 올리지 않는다.

- 비규범 후보(`비규범`으로 표시된 계획 절, `docs/drafts/`)를 위반으로 판정하는 것.
- 취향 수준의 지적(색감이 "별로다", 여백이 "답답하다")을 필수 위반으로 올리는 것. 필요하면 `NOTE`나 권장으로만 적는다.
- 등급이 `자유`인 항목을 지적하는 것. 그 선택은 제품이 정한다.
- 검사가 아직 없다는 이유로 필수 규칙을 권장으로 낮추는 것. 등급은 규칙 문서가 정한 그대로 쓴다.
- 한 화면의 문제를 근거 없이 다른 화면까지 일반화하는 것.

아래는 과잉 지적이 아니라 실제 위반이다.

- 업무 화면(분석·조회·입력·결과·설정·기록 상세)에 장식 그래픽이 있는 것. `docs/rules/decoration.md` §1 기준 필수 위반이다.
- 장식 아이콘이나 카드 그림자·테두리가 있는 것(`docs/06-qa-checklist.md` D1). 자동 검사로 본다.
- 필수 규칙 위반(금지어, 상태별 문구 틀 누락 등).

## 5. 외부 design 플러그인 (실행 도구)

아래 7개는 해당 작업에서 실행 도구로 쓸 수 있다. 본문 절차가 기준이고, 플러그인은 보조다.

- `design:accessibility-review`, `design:design-critique`, `design:design-handoff`, `design:design-system`, `design:research-synthesis`, `design:user-research`, `design:ux-copy`

가용성 처리:

- Claude: 설치된 경우에만 쓴다. 설치 여부를 확인하지 못하면 본문 절차만 적용한다.
- Codex: 가용 여부 `UNKNOWN`. 본문 절차만 적용한다.
- 플러그인이 없거나 호출이 실패하면 이 본문의 제작·검수 절차만 적용하고, 어떤 플러그인을 대신 썼다고 말하지 않는다.
- 외부 도구가 전혀 없어도 본문 §3·§4 절차는 그대로 실행한다. 대체 경로와 가용성은 `references/tools.md`를 본다.

## 6. 참고 출처

- 토스 apps-in-toss-harness `91231e8` (BSD-3): 작업 판단 방법만 참고했다. 토스 브랜드와 TDS는 이 Skill과 산출물에 쓰지 않는다.
- 토스 원본과의 문장·판정 비교는 수행하지 않았다. 이 비교 결과는 `UNKNOWN`으로 남긴다.

## 7. references (필요할 때만 읽는다)

미리 읽지 않는다. 해당 작업을 시작할 때 그 파일만 읽는다.

- `references/ux-writing.md`: 화면 문구·카피 작업
- `references/graphic.md`: 장식 그래픽·브랜드 그래픽 작업
- `references/motion.md`: 모션·전환 작업
- `references/media.md`: 미디어·영상 작업
- `references/pilot-io.md`: Finance 그래픽 시범(RPL-445) 입출력 계약. 시범 작업일 때만 읽는다.
- `references/tools.md`: 도구 가용성과 대체 경로. 외부 도구를 쓰기 전에만 읽는다.
- `references/case-index.md`: design-system 사례를 조회하는 방법(정본 HEAD 확인 → `docs/cases/README.md`)을 볼 때
- `references/exploration-log.md`, `references/verdict-format.md`, `references/evidence.md`: 산출물을 쓸 때만

## 8. 사례 연동 (design-system `docs/cases/README.md`)

- 사례 목록은 참고용이며 규칙이 아니다. 규범과 계약의 정본은 §1 경로가 맡는다.
- 시작 시: 작업 시점의 design-system 최신 HEAD를 확인해 전체 SHA를 기록한 뒤, 해당 제품·주제의 사례만 `docs/cases/README.md`에서 조회한다. 목록 전체를 읽지 않는다. 조회 절차는 `references/case-index.md`를 먼저 본다.
- 정본 접근 또는 HEAD 확인이 실패하면 사례 조회 결과는 `UNKNOWN`이다. "사례 없음"으로 판정하지 않는다.
- 작업 중: 공통으로 쓸 만한 후보는 작업 기록에만 적는다. 이 단계에서 사례나 패턴을 만들지 않는다.
- 종료 시(Main 1회): 재사용 후보인지 한 번만 판단한다. 제품 개발과 design-system 자체 개선 모두에서 이 판단을 쓴다.
  - 같은 주제 사례가 있으면 보강안을 제안한다.
  - 없으면 신규 사례를 제안한다.
  - 비규범 사례 등록·보강은 제안·기록까지만 한다.
  - 필수 규범, Pattern 확정, 토큰, Gate 변경은 Owner 승인을 받는다.
- `docs/patterns/`는 첫 패턴이 확정될 때만 만든다.
- 사례 기록은 design-system 저장소에 직접 쓰지 않는다(§9 경계). 승인된 제안만 별도 작업으로 반영한다.

## 9. 경계

- 이 Skill은 절차와 판단 기준만 준다. 새 디자인 시스템·플랫폼을 만들지 않는다.
- design-system 저장소에 쓰지 않는다. 규범·토큰 값을 복사하지 않는다.
- 제품 정책·화면별 결정은 각 제품 docs 정본이 우선한다. 이 Skill로 바꾸지 않는다.
