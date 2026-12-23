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

## 0. 프로필 결정 (가장 먼저, 결정적 규칙)

출력 첫 줄에 `프로필: <internal|external> · 근거: <값>`을 적는다. 모델 판단으로 정하지 않고 아래 순서로 정한다.

정본 관계(이 한 곳만 적용 순서를 정한다):
- 프로필 판정 값(`internal`|`external`): 아래 1~5번이 정한다. 6·7번은 1~5번을 적용할 대상을 정하는 보조 규칙이며 판정 값을 만들지 않는다. 첫 줄에 쓰는 표시는 출력 형식을 따르며, 외부 산출물이면 6번에 따라 `external`로 쓴다.
- 산출물 종류(외부 산출물인지): 아래 6번이 정한다. 판별 기준은 6번에만 쓴다.
- 출력 형식(첫 줄·근거 문구·내부 ID·경로 노출 여부): external 형식은 프로필이 `external`이거나 산출물이 외부 산출물일 때 쓴다. internal 형식은 프로필이 `internal`이고 외부 산출물이 아닐 때만 쓴다.
- 정본을 읽는 블록(§1-A 또는 §1-B)은 프로필 값으로 고른다. 단, 내부 정보 노출을 더 제한하는 문장(§1-A 등)은 항상 유지한다. 6번은 internal을 external로 강화하는 방향으로만 작동한다.

1. 사용자가 `profile=external`을 명시하면 항상 `external`이다. 다른 모든 조건보다 우선한다(안전 쪽 우선).
2. internal 후보 판단(후보 여부만 본다, 최종 결정 아님):
   - 대상이 git이고 `origin`이 있으면 origin URL(https 또는 `git@` 형식 모두)의 host가 정확히 `github.com`이고 owner가 정확히 `ranikun-labs`일 때만 후보다. `gitlab.com/ranikun-labs`, `evil.example/ranikun-labs`, `ranikun-labs-fork`는 후보가 아니다. 반대로 `git@github.com:ranikun-labs/<repo>.git`(ssh 형식)은 host가 `github.com`이므로 https 형식과 같게 후보다. ssh 형식이라는 이유만으로 external로 보지 않는다. origin이 있는데 후보가 아니면 즉시 `external`이고 포인터 규칙으로 넘어가지 않는다. 근거 기록은 판정에 따라 다르다. `internal` 판정일 때만 credential을 뺀 origin 값을 적는다. origin 값은 `git config --get remote.origin.url`로 읽는다(`git remote get-url`은 `insteadOf` 설정 때문에 저장된 값과 다를 수 있다). `external` 판정이면 origin 값 대신 "origin 후보 조건 불충족" 또는 "고정 URL 접근 확인 실패"처럼 중립 문구를 쓴다.
   - git이 아니거나 origin이 없을 때만 프로젝트 지침 파일(`AGENTS.md`, `CLAUDE.md`, `AI_START_HERE.md`)에 `ranikun-labs/design-system` 정본 포인터가 있으면 후보다. 근거에는 파일:줄을 적는다.
3. 최종 조건(후보 여부와 무관하게 항상 필요): `https://github.com/ranikun-labs/design-system.git`에 대한 인증된 접근(`git ls-remote` 또는 동등한 인증 읽기)이 성공해야 `internal`이다. 이 URL을 고정한다. 사용자나 포인터가 준 다른 URL의 성공은 근거가 아니다. 실패하면 `external`이고 근거 1줄("internal 정본 접근 확인 실패, URL 고정")을 남긴다. 확인 명령은 비대화식·짧은 타임아웃으로 실행한다: `GIT_TERMINAL_PROMPT=0 timeout 30 git ls-remote https://github.com/ranikun-labs/design-system.git HEAD`. `timeout`이 없으면(macOS 등) `gtimeout 30`을 쓰고, 둘 다 없으면 timeout 없이 `GIT_TERMINAL_PROMPT=0 git ls-remote ...`로 실행한다. 명령 부재·타임아웃·인증 실패 등 어떤 실패든 `external`로 떨어진다.
4. 우선순위 예: fork 저장소(origin owner가 다름)에서 사용자가 internal을 명시하고 접근이 성공해도 후보가 아니므로 `external`이다. 근거 1줄을 남긴다. 후보이면서 접근이 실패해도 `external`이다.
5. 후보이고 3번 접근이 성공한 경우에만 `internal`이다. 그 밖의 모든 경우는 `external`(기본값)이다. 근거는 확인한 사실만 적는다(예: "origin 후보 아님", "정본 접근 실패").
6. 산출물 판별 우선(외부 산출물 판별의 정본): 산출물이 외부 산출물이면(사용자가 외부 프로젝트라고 말했거나 제품 지침이 ranikun-labs 제품이 아님), 프로필 판정이 `internal`이어도 출력 첫 줄과 형식은 `external`로 쓴다. 근거 줄은 "외부 산출물 기준 적용(사용자 진술)"처럼 중립 문구로 쓰고 origin 값·내부 owner·내부 경로를 넣지 않는다. internal 판정 근거(origin 값 포함)는 산출물 본문이 아니라 사용자와 나누는 작업 응답에만 남긴다.
7. 산출물 폴더 위치(보조 규칙, 판정 값을 만들지 않는다): 산출물 폴더가 git 저장소 밖이면 아래를 적용한다.
   - (a) 작업 대상 저장소에 origin이 있고 후보가 아니면 이 7번을 적용하지 않고 `external`이다(2번·4번이 우선).
   - (b) 지침 파일은 산출물이 적용될 대상 프로젝트의 것만 본다. 대상이 불명이면 `external`이다. 산출물 폴더 위치의 지침 파일을 근거로 쓰지 않는다.
   - (c) 이 7번만으로 `internal`이 되지 않는다. 2번(후보)과 3번(고정 URL 인증 접근)을 포함한 1~5번 조건을 모두 그대로 충족해야 한다.

안내(external 처리):
- external 근거 줄에는 내부 owner 문자열을 인용하지 않는다. "후보 조건 미충족"처럼 중립으로 쓴다.
- 인증 접근이 실패하면 사용자에게 다음 문장을 그대로 보여 준다: "내부 디자인 정본에 접근하지 못해 외부 기준으로 검수합니다. 내부 정본이 필요하면 접근 권한을 확인해 주세요."

결정 후에는 해당 프로필의 블록만 읽고 적용한다. external이면 §1-B(internal 블록)를 읽지도 인용하지도 않는다.

## 1. 진입과 정본

### 1-0. 최소 읽기 집합 (작업 크기별)

- 신규 화면·흐름(제작): 반드시 읽는다 — 제품 정본 경로(§3.1), 제품의 라이브러리·Theme 의존 확인(`references/ds-canon-map.md`의 제작 전 연결 확인, internal만. external은 §1-A), 해당 주제 규칙 1개(문구면 ux-writing, 장식이면 graphic 등).
- 신규 화면에서 필요할 때만 읽는다: 상태 화면 규칙, 사례(§8), 모션·미디어 규칙. 조사 깊이는 `references/product-direction.md`의 표로 정한다.
- 작은 변경(승인된 화면의 문구·상태 추가): 현재 화면 소스와 해당 주제 규칙 1개만 읽는다. 상태(빈 상태·오류 등)를 추가하면 상태 화면 데이터 정직성 규칙도 함께 읽는다.
- 이 SKILL.md의 §0·§3.1~3.4a 게이트와 상태 화면 데이터 정직성은 읽기 집합과 무관하게 항상 적용한다.
- 읽지 못했거나 읽지 않은 것은 결과에 `읽지 않음(사유)`로 적는다. 읽지 않은 규칙으로 PASS 판정하지 않는다.

### 1-A. external 블록 (profile = external일 때만)

- 정본 위치: 사용자가 준 `canon_location`이 있으면 그 경로, 없으면 프로젝트 안의 `docs/design/` 아래 디자인 정본 문서를 쓴다. 입력 계약은 `references/external-interface.md`(`canon_map` 포함)를 따른다.
- 기록: 사용자 정본 경로와 확인한 버전(git이면 HEAD 전체 SHA, 아니면 문서 날짜)을 적는다.
- 정본이 다른 문서·저장소로 위임한 항목(예: "Foundation은 다른 곳에 있다")은 `UNKNOWN(위임됨: <사용자 정본 경로> § <절>)`로 적고 내부 정본으로 채우지 않는다.
- 정본에 없는 항목은 `UNKNOWN(정본 미포함)`으로 적는다.
- Ranikun design-system 경로, QA 항목 ID, `@ranikun-labs/*` 패키지, 내부 정책·개인 설정은 출력에 쓰지 않는다.
- 사용자 입력 경로는 읽기 전용이다. §3·§4의 상태 화면 구분과 판정 키 규칙은 그대로 적용한다.

### 1-B. internal 블록 (profile = internal일 때만)

- 정본 저장소: `ranikun-labs/design-system`. 고정 SHA를 쓰지 않는다. 작업 시작 시 (a) 제품 기준 브랜치와 (b) design-system의 main HEAD를 확인해 작업 기록에 전체 SHA로 남긴다.
  - 원격 HEAD는 `git ls-remote`로 확인한다. 로컬 checkout은 §0 최종 조건을 통과한 뒤에만 쓰고(origin 값만으로 신뢰하지 않는다), `git -C <경로> rev-parse HEAD`로 SHA를 확인한다. 기록에는 경로, 로컬 HEAD SHA, 원격과 같은지(확인 가능할 때)를 남긴다. `knowledge-resolve`의 리졸버는 docs 레포 대상이라 design-system 정본 확인에 쓰지 않는다.
  - 인증 접근이 안 되면 §0에서 이미 `external`로 판정된다(오프라인 내부 사용자 포함). 이 블록은 internal 확정 후에만 적용한다. 원격 최신성을 확인하지 못하면 `UNKNOWN`으로 적는다.
  - 저장소 인증이 성공한 뒤에도 개별 파일 요청이 404이면 "없음"과 "권한 없음"을 구분할 수 없다. 해당 자산의 판정은 `UNKNOWN`으로 두고 추정하지 않는다.
  - 알려진 경계(권한 보유자 origin 맞춤): 고정 URL 접근 권한을 가진 사용자가 외부 프로젝트의 origin을 `github.com/ranikun-labs/...`로 맞추면 internal이 될 수 있다. 외부 산출물 판별 기준은 §0 6번이 정한다(이 절에 다시 쓰지 않는다). 판별할 수 없으면 internal 출력 형식(내부 QA ID 판정 키)을 그대로 쓰고, 이 경계를 결과에 알려진 경계로 기록한다. 외부 산출물로 판별되면 내부 정본 ID·경로를 넣지 않는다.
  - 원격을 확인할 수 있고 로컬 checkout이 원격 최신보다 뒤처졌으면 보고하고, 최신 HEAD 기준으로 다시 확인하기 전까지 판정은 `UNKNOWN`으로 둔다.
- 읽을 경로(필요한 것만, 작업 시작 시 읽는다):
  - `docs/rules/README.md`: 규칙 목록, 등급(필수·권장·자유·비규범), 검증 방법(자동·수동·혼합). 읽는 순서와 충돌 우선순위도 여기를 따른다.
  - `docs/06-qa-checklist.md`: 검수 항목 44개, 항목 ID 기준.
  - 주제별 규칙: `docs/rules/ux-writing.md`, `docs/rules/decoration.md`, `docs/rules/motion.md`, `docs/rules/date-display.md`, `docs/rules/responsive-layout.md`, `docs/rules/wide-layout.md`, `docs/rules/save-outcome-and-next-action.md`.
- DS 정본 연결(internal): 경로 지도는 `references/ds-canon-map.md`(Foundation·Theme·React UI·Content System·UX Writing·QA). 프로필 정의는 `references/profiles.md`, 외부 입출력 계약은 `references/external-interface.md`(내부 검증용·외부 공개·활성화 보류)이다.
- 정본을 읽을 수 없으면 검수 판정은 모두 `UNKNOWN`으로 두고 멈추며, 제작 모드에는 이 멈춤을 적용하지 않고 규칙 준수 주장만 `UNKNOWN`으로 두고 탐색·대안을 계속한다. 기억이나 추측으로 판정하지 않는다.
- 우선순위 상세는 design-system의 `docs/rules/README.md` "읽는 순서와 우선순위"를 따른다.

### 1-C. 실행 자산 연결 (internal 전용)

- 적용 조건: §0 결과가 `internal`이고 §0 최종 조건(고정 URL 인증 접근)을 통과한 경우에만 쓴다. external이면 이 절을 읽지 않는다.
- 경로는 design-system 저장소 기준 상대 경로다. 제안 폴더와 초안 자산은 이 Skill에 경로를 쓰지 않는다. 그 자산은 "design-system 저장소가 관리하는 규칙→실행 위치 연결표를 따른다(internal 전용)"로만 가리킨다.
- 연결표 찾기(결정적): design-system 원격 main HEAD 전체 SHA를 먼저 기록한다. 그 SHA가 로컬에 없으면 design-system 체크아웃에서 `git fetch origin main`을 1회 실행하고 다시 찾는다. 찾는 명령은 `git -C <design-system 체크아웃> grep -lE '^# .*실행 위치 연결표' <main HEAD SHA> -- '*.md'`다. 결과가 정확히 1개면 `git -C <design-system 체크아웃> show <main HEAD SHA>:<경로>`로 읽는다(작업 트리 파일을 읽지 않는다). fetch 후에도 0개·2개 이상·명령 실패면 연결표 조회를 `UNKNOWN`으로 적고 멈추지 말고 렌더 관찰로 계속한다.
- 연결표는 design-system main의 제안 문서(비규범)다. 판정 정본이 아니라 실행 도구 안내로만 쓴다. 판정 기준은 `docs/rules/*.md`가 정한다.

| 단계 | 읽을 정본 | 실행 자산 | 남길 증거 |
|------|------|------|------|
| 탐색·기존 확인(§3 1~2) | `docs/rules/README.md`, 주제별 `docs/rules/*.md`, `docs/cases/README.md`(해당 주제만) | 없음(읽기만) | 탐색 기록의 규칙 경로, 중복·충돌 기록 |
| 콘텐츠 제작(§3 5) | `docs/rules/ux-writing.md`, 연결표(위 안내) | 연결표가 지정한 측정 도구. 이 Skill은 도구 이름을 고정하지 않는다 | 실행 명령, 날짜, 요약 수치. 미실행이면 `NOT_RUN`과 사유 |
| 문구·글자 배치 검수(§4 3) | `docs/rules/ux-writing.md`, `docs/rules/responsive-layout.md`, 연결표(위 안내) | 연결표가 지정한 측정 도구를 먼저 쓴다. 새 측정 스크립트는 기존 도구로 안 될 때만 쓴다. 측정 출력은 design-system 체크아웃 밖 작업 폴더에 둔다. 측정 요소가 0개면 통과가 아니라 `NOT_RUN`이다(화면에 측정 표식이 없는 경우). 이때 저장소 파일은 고치지 말고 작업 폴더의 사본에 표식을 넣어 다시 측정한다 | 실행 명령, 자동 결과, 직접 본 이미지 결과를 나눠 적는다. 도구를 못 쓰면 `NOT_RUN`과 사유 |
| 실제 관찰(§3 6) | 주제별 규칙의 렌더 관찰 항목 | 렌더 관찰(스크린샷·DOM). 자동 측정은 근거 보조일 뿐이다 | 관찰 위치, 해시 |
| 검수 판정(§4 2~3) | `docs/06-qa-checklist.md`, `docs/rules/README.md` | 자동 항목은 검사 명령·테스트 결과 | 항목 ID, 등급, 검증 방법, 관찰 근거 |
| 공통 기록(§3 근거 검사) | 없음 | oh-my-ai `scripts/design-evidence-check.mjs`(경고 전용) | 경고 출력과 결과 파일 sha256 |

## 2. 모드 선택

| 요청 | 모드 |
|------|------|
| 화면·카피·그래픽·모션을 새로 만들거나 고쳐 달라 | 제작 |
| 완성된 화면·문구·에셋이 규칙을 지키는지 봐 달라 | 검수 |
| 만든 뒤 맞는지 확인까지 | 제작 후 검수 |

<!-- design-agent:produce:start -->
## 3. 제작 모드

### 3.0 실행기 입구 (기존 제품의 완성 HTML 시안, internal 전용)

- 조건: 이미 있는 제품 화면의 완성 HTML 시안 요청이고, 비공개 설정 파일이 있고, Claude Code에서 실행 중이다. 셋 다 맞으면 직접 만들지 말고 oh-my-ai 저장소에서 이 명령을 먼저 실행한다: `node scripts/design-agent/cli.mjs run --product <id> --screen <id> --request-file <요청 파일> --config <비공개 설정>`. 정본 읽기, 제작, 렌더·측정, 별도 평가, 수정 1회를 코드가 순서대로 진행한다. AI 비용이 든다.
- 저장소들이 설정에 적힌 위치와 다른 곳에 있으면 `OH_MY_AI_DESIGN_REPOS_ROOT=<저장소들이 있는 폴더의 절대 경로>`를 붙인다. 폴더 이름은 설정과 같아야 한다.
- 실행기는 원격을 받아 오지 않는다. 실행 전에 설정에 적힌 저장소마다 `git fetch`를 한다.
- 결과는 `node scripts/design-agent/cli.mjs verify <실행 폴더>`가 확인한 상태로만 말한다. 실행 기록이 없거나 확인에 실패했거나 끝나지 않았으면 "미검수"로 표시한다. 남은 결함과 `NOT_RUN` 항목을 함께 전한다. 시안은 제품 반영 승인이 아니다.
- 멈추면(BLOCKED) 이유를 전하고 사용자에게 묻는다. 직접 만든 시안으로 조용히 대신하지 않는다. 조건이 하나라도 다르면 아래 기존 절차를 쓴다. 제품 전체 설계에는 쓰지 않는다. 방향 승인 뒤 기존 화면을 고칠 때만 쓴다.

1. 탐색: 제품 맥락, 사용자 상황, 기존 화면, 해당 주제 규칙을 확인한다. 기록은 `references/exploration-log.md` 틀을 쓴다.
2. 기존 확인: 새 토큰·규칙·패턴을 만들기 전에 design-system의 기존 토큰과 규칙을 읽고 의미 중복과 충돌을 기록한다. 같은 의미가 있으면 기존 것을 쓴다. 충돌하면 규칙 영향을 적고 Owner에게 묻는다. 새 규칙이나 계약 변경은 승인 없이 만들지 않는다.
3. 레퍼런스: 새 제품·제품 전체·새 화면 유형이면 `references/product-direction.md`를 따른다. 외부 예시는 확인 범위와 판단을 남기고 베끼지 않는다. 실행기의 제작 단계는 조사하지 않고 받은 자료만 쓴다.
4. 대안 2~3개(깊이별 수는 `references/product-direction.md`의 조사 깊이 표): 화면의 주인공, 묶음 기준, 이동 방식 중 하나 이상이 다른 안이다. 색만 다르면 대안이 아니다. 각 대안의 장단점과 규칙 영향을 적는다. 추천은 1개만 한다. 추천이 "변경 없음"이면 그것을 한 안으로 적고, 작은 변경(3.4a 예외)은 대안이 0개여도 되며 그때는 "대안 없음(작은 변경)"이라고 쓴다.
5. 제작: 기존 토큰과 컴포넌트를 먼저 쓴다. 새 값을 만들면 규칙 위반 여부를 먼저 본다.
   - `references/ds-canon-map.md`를 읽고, 화면을 만들기 전에 제품이 `@ranikun-labs/react-ui`와 Theme에 의존하는지 확인한다.
   - 있으면 react-ui의 기존 export와 Theme 토큰을 로컬 사본·새 값보다 먼저 쓴다. 로컬로 만든 부분은 이유를 기록한다.
6. 실제 관찰: 확인 깊이는 아래 '작업 크기' 항목을 따른다. 전체 렌더 확인이면 375와 넓은 폭에서 렌더링하고 스크린샷을 직접 연 뒤, `references/evidence.md`의 '렌더 검토 절차'(여덟 관점)로 소견을 적는다. 렌더하지 못하면 시각 항목은 `NOT_RUN`이고 이유를 쓴다. 코드만 보고 "잘 보일 것"이라고 단언하지 않는다. 자동 측정 PASS는 시각 품질 PASS가 아니다(판정 형식은 `references/verdict-format.md`).
7. 개선: 관찰된 문제만 1라운드 고친다. 새 요구를 임의로 추가하지 않는다. 고친 뒤 같은 폭에서 다시 렌더링해 소견을 갱신한다. 이 1라운드가 반복 상한이다. 전과 후의 "나아진 것 / 잃은 것" 기준은 `references/evidence.md` 렌더 검토 절차 4번을 따른다.

### 3.5 콘텐츠·구성 통합 판단 (제작)

- 문구를 먼저 정한다: 무엇을 말하고 무엇을 뺄지 정한 뒤 배치를 고른다.
- 같은 정보를 두 번 말하지 않는다. 제목·요약·안내문이 같은 사실을 반복하면 하나만 남긴다(제목이 할 일을, 본문이 이유·결과를 말하면 역할이 달라 중복이 아니다. 위험·한계 고지는 뜻이 완전히 같을 때만 합친다).
- 구성 패턴(목록·상세·빈 상태 등)은 대표 예시이며 강제가 아니다. 새 화면이나 배치 변경(간격 조정은 제외)이면 패턴 안이든 밖이든 `references/exploration-log.md`의 구성 결정 틀로 `목적 → 고른 구성 → 버린 대안 → 좁은 폭(375)에서의 재배치`를 남긴다.
- 한 화면에 목록과 상세가 함께 있으면 page-title은 하나만 쓴다. 주체(목록 또는 선택된 항목) 쪽이 page-title을 갖고, 나머지는 섹션 제목으로 낮춘다. 주체를 결정 기록에 적는다.
- 빈 상태와 채워진 상태의 주 행동을 각각 정한다. 두 상태에서 같은 위치에 둘 수 있으면 같은 위치에 둔다. 지금 가능한 행동만 주 행동으로 두고 준비 중인 것은 안내로 낮춘다. 주 행동은 화면에서 하나만 강하게 강조하고(보조 행동은 없애지 않고 약하게 둔다), 읽기 전 행동은 앞에, 읽은 뒤 행동은 본문 끝 가까이에 둔다.
- 장식 제거 점검(제작 단계 한 줄): 빼도 의미가 유지되면 뺀다. 카드·테두리·구분 박스·장식 아이콘이 여기 해당한다. 단, 제품을 알아보게 하는 요소(대표 색 면·이름줄 등), 제품 고유 사실, 법적·정책 고지와 안전 안내, 상태 구분, 누를 수 있음을 알리는 표시(실제 동작이 확인된 곳만)는 장식으로 보지 않는다.
- 새 규칙·토큰·컴포넌트를 제안하기 전에 기존 체계로 해결되는지 먼저 본다(§3 2번).

### 3.1~3.4a 추가 게이트 (제작 모드)

- **3.1 제품 계약 대조**: 프로젝트 지침(CLAUDE.md 등)에 적힌 제품 정본 경로를 찾아 읽고, 읽은 경로를 탐색 기록의 "제품 맥락 근거"에 적는다. 못 읽으면 `UNKNOWN`으로 적는다. 정본 위치를 모르면 사용자에게 경로를 묻고, 답이 없으면 `UNKNOWN(제품 정본 위치 미확인)`으로 적고 결정 기록에 남긴다. 추측한 경로를 쓰지 않는다. 제품 경로를 이 Skill에 하드코딩하지 않는다. 정책 전문은 복사하지 않는다. 저장소에 접근할 수 없으면 사용자가 직접 확인해 준 제품 자료를 근거로 쓰고 출처와 기준 버전을 적되, 그 자료를 저장소에 정본처럼 저장하거나 외부로 자동 전송하지 않는다. 부족한 항목은 기존 제품의 브랜드·기능으로 확정하지 않고 묻거나 가정으로 표시하며, 신규 브랜드·독립 탐색에는 기존 제품의 색·화면 틀을 강제하지 않는다.
- 제품 전체 설계에 목적·우선 사용자·핵심 일 중 하나라도 없으면 탐색 모드로 바꾼다(`references/product-direction.md`).
- **3.2 승인된 시각 자산 보존**: 승인된 시각 자산(화면·아이콘·그래픽)은 기본적으로 그대로 둔다. 변경은 Owner 승인 후에만 한다.
- **3.4 대안 비교 조건 고정**: 대안을 비교할 때 화면·폭·모드·데이터를 먼저 고정해 기록한다. 조건이 다른 대안끼리는 비교 결과로 쓰지 않는다.
- **3.4a 방향 승인 게이트**: 신규 화면·흐름은 와이어(텍스트 명세·박스 배치)로 방향을 먼저 확인하고, 추천안을 Owner가 승인하기 전에는 고품질 제작을 하지 않는다. 와이어를 캡처 시안으로 판정하지 않는다.
  - 완성 시안 요청: 사용자가 완성 시안·HTML·프로토타입을 명시적으로 요청하면 중간 배치 승인 없이 완성 시안까지 만든다. 사용자 정본이 없어 와이어로 축소하는 경우(`references/profiles.md`)에도 이 요청이 있으면 가정을 표시하고 만든다. 큰 변경에서 방향 비교가 필요하면 시안을 여러 개 낼 수 있다(강제 아님).
  - 시안의 한계: 시안 머리에 "시안, 제품 반영 승인 아님"을 적는다. 시안 제작 허용이나 시안에 대한 호감 표현을 제품 반영 승인으로 쓰지 않는다. 제품에 없는 기능이나 새 색이 필요하면 가정으로 표시한다.
  - 예외(작은 변경): 이미 승인된 범위 안의 작은 UI 수정은 방향 승인 질문 없이 진행한다. 예: 기존 화면에 상태(빈 상태·오류)하나 추가, 문구 수정, 기존 컴포넌트 재사용. 결과에 고른 안과 이유를 기록한다.
  - 승인이 계속 필요한 것: 제품 코드 반영(신규 화면·흐름 포함. 위 작은 변경 예외는 제외), 브랜드·Theme·토큰·Foundation 변경, 제품 기능 계약 변경, 제품 의사결정, 병합·배포, YOU-CORE 항목, 기존 Owner Gate.
  - 작은 변경인지 애매하면 큰 변경으로 본다.
  - 변형(평가용 실행): 사용자가 평가·검증용이라고 명시 요청한 경우에만 적용한다. 산출물 머리에는 위 시안 표시 대신 "평가용, 제품 적용 근거 아님"을 적고, 제품 저장소·정본 경로에 쓰지 않는다. 방향 승인 전에도 고품질 시안을 만들 수 있지만, 평가용 결과를 방향 승인이나 제품 적용 승인으로 쓰지 않는다.
- **작업 크기**: 작은 변경(기존 화면의 문구·상태·재사용)과 새 화면을 구분한다. 작은 변경은 대안 기록, 버전 표기, 해시 기록을 최소한으로 줄인다. 필수 기록은 정본 경로, HEAD SHA, 판정 근거 세 가지다. 새 화면은 §3 전체 기록을 쓴다. 확인 깊이는 신규 화면·큰 UX 변경이면 실제 렌더와 자기 검토, 부분 수정이면 바뀐 영역과 영향 범위, 작은 문구 수정이면 해당 글자와 배치만이며, 자기 검토는 독립 검수가 아니다. 어느 크기든 글자 배치·줄바꿈·정렬은 바뀐 부분을 영향받는 폭(좁은 폭 포함)에서 렌더해 판정하고, 렌더하지 못하면 `NOT_RUN`으로 적는다.
- **상태 화면 데이터 정직성**: 상태 화면은 네 가지를 구분해 쓴다. (1) 실제 0건, (2) 조회 미연결·미실행, (3) 조회 중(로딩), (4) 오류. 조회가 없으면 빈 상태를 데이터 확인 결과처럼 그리지 않는다. 미연결이면 문구에 그 사실을 적거나 `UNKNOWN`으로 두고 데이터 원천을 요청자(internal은 Owner)에게 묻는다. 이 규칙은 internal과 external 모두 그대로 적용한다. 정적 시안의 가상 데이터는 "가상 데이터" 표기를 붙이고, "0건" 화면은 실제 0건을 확인한 근거가 있을 때만 쓴다.
<!-- design-agent:produce:end -->
- **DS 버전 기록(internal 블록 적용 시에만)**: design-system 버전은 두 가지를 구분해 적는다.
  - `원격 최신`: `git ls-remote`로 확인한 원격 main HEAD 전체 SHA
  - `승인 버전`: 제품 docs 결정 기록에 남은 태그 + 전체 SHA
  - 원격 최신이 바뀌어도 승인 버전을 자동으로 올리지 않는다. 승격은 Owner 결정 기록이 있을 때만 한다.
- **근거 검사 스크립트(경고 전용)**: oh-my-ai 저장소의 `scripts/design-evidence-check.mjs`로 결과 파일 존재, sha256 일치, PASS 근거, DS 버전 구분 표기를 확인한다. `node scripts/design-evidence-check.mjs <산출물 디렉터리> <기록 파일>`. 경고만 내며 PASS 판정이나 독립 검수를 대체하지 않는다.

## 4. 검수 모드

1. 대상 고정: 화면 종류(빈 화면·온보딩·제품 소개·프로모션·업무 화면 등), 문구, 에셋, 확인 대상 폭과 모드를 적는다.
2. 규칙 매핑: 각 점검을 정본의 규칙 경로에 연결한다(internal은 `docs/rules/`와 `docs/06-qa-checklist.md`, external은 사용자 정본). 판정 키는 정본에 항목 ID가 있으면 그 ID, 없으면 `정본 경로 § 절 제목`이다. 등급과 검증 방법(자동·수동·혼합)을 함께 적는다. 정본이 등급을 주지 않으면 등급은 `UNKNOWN`이다.
3. 판정:
   - 자동 항목은 검사 명령·테스트 결과로 판정한다. 글자 배치 측정은 internal 프로필에서만 §1-C의 실행 자산 행이 지정한 기존 도구를 먼저 쓴다.
   - 수동 항목은 근거 종류를 `소스 확인`(문구 원문·코드 분기 대조) 또는 `렌더 관찰`(스크린샷 위치·DOM 확인)으로 구분해 적는다.
     - 소스 확인만으로 PASS할 수 있는 항목: 문구 내용(금지어, 말투, 상태별 문구 틀의 내용), 코드 사용 항목(react-ui export 사용 여부, Theme 변수 경유 여부, 상태 분기 존재 여부).
     - 렌더 관찰이 필수인 항목: 배치, 시각, DOM 위치, 줄바꿈, 강조. 렌더 관찰이 없으면 `UNKNOWN` 또는 `NOT_RUN`이다. 소스만으로 PASS하지 않는다. 검수 모드도 §3 6번과 같은 렌더 검토 절차를 쓰되(전후 비교는 `references/evidence.md` 4번), 고치지 않고 소견과 판정만 적는다.
     - 측정값을 보고할 때는 정의(무엇을 셌고 무엇을 뺐는지)를 함께 적는다. 기준은 `references/evidence.md`를 따른다.
   - 근거가 없으면 `UNKNOWN` 또는 `NOT_RUN`이다. 위반이나 통과로 추정하지 않는다.
   - 정본이 다루지 않거나 다른 문서로 위임한 항목은 `UNKNOWN`이다. 내부 규칙이나 다른 정본으로 채우지 않는다.
   - 컴포넌트 재사용(internal): 화면이 같은 역할의 로컬 사본 대신 react-ui 기존 export를 쓰는지 본다. 판정은 `references/ds-canon-map.md` 경로와 판정 키로 연결하고 규칙 문장은 복사하지 않는다. external은 사용자 정본이 지정한 라이브러리·기존 컴포넌트 규칙으로 같은 방식으로 본다.
   - Theme 사용: 색·반경·밀도가 Theme 변수를 거치는지, 리터럴 값이 새로 생겼는지 본다. 제품 지침과 DS가 다르면 판정과 별도로 `CONFLICTED` 드리프트 항목으로 보고한다(판정 값이 아님).
4. 출력: `references/verdict-format.md` 형식을 쓴다. 자동 측정 줄과 시각 소견 줄은 분리해 적는다. 근거는 `references/evidence.md` 틀로 남긴다.

### 과잉 지적 금지

아래는 위반으로 올리지 않는다.

- 비규범 후보(`비규범`으로 표시된 계획 절, `docs/drafts/`)를 위반으로 판정하는 것.
- 취향 수준의 지적(색감이 "별로다", 여백이 "답답하다")을 필수 위반으로 올리는 것. 필요하면 `NOTE`나 권장으로만 적는다.
- 등급이 `자유`인 항목을 지적하는 것. 그 선택은 제품이 정한다.
- 검사가 아직 없다는 이유로 필수 규칙을 권장으로 낮추는 것. 등급은 규칙 문서가 정한 그대로 쓴다.
- 한 화면의 문제를 근거 없이 다른 화면까지 일반화하는 것.

아래는 과잉 지적이 아니라 실제 위반이다.

- 업무 화면(분석·조회·입력·결과·설정·기록 상세)에 장식 그래픽이 있는 것. internal이면 `docs/rules/decoration.md` §1 기준 필수 위반이다. external이면 사용자 정본의 장식 규칙 절을 키로 판정한다.
- 장식 아이콘이나 카드 그림자·테두리가 있는 것. 누를 수 있음을 알리는 표시는 장식이 아니므로 실제 동작이 확인된 곳에만 쓴다. internal이면 `docs/06-qa-checklist.md` D1(자동 검사)로 본다. external이면 사용자 정본 절로 판정한다.
- 필수 규칙 위반(금지어, 상태별 문구 틀 누락 등).

## 5. 외부 design 플러그인 (실행 도구)

아래 7개는 해당 작업에서 실행 도구로 쓸 수 있다. 본문 절차가 기준이고, 플러그인은 보조다.

- `design:accessibility-review`, `design:design-critique`, `design:design-handoff`, `design:design-system`, `design:research-synthesis`, `design:user-research`, `design:ux-copy`

가용성 처리:

- Claude: 설치된 경우에만 쓴다. 설치 여부를 확인하지 못하면 본문 절차만 적용한다.
- Codex: 가용 여부 `UNKNOWN`. 본문 절차만 적용한다.
- 플러그인이 없거나 호출이 실패하면 이 본문의 제작·검수 절차만 적용하고, 어떤 플러그인을 대신 썼다고 말하지 않는다.
- 대체 경로와 가용성은 `references/tools.md`를 본다.

## 6. 참고 출처

- 토스 apps-in-toss-harness `91231e8` (BSD-3): 작업 판단 방법만 참고했다. 토스 브랜드와 TDS는 이 Skill과 산출물에 쓰지 않는다. 원본과의 비교는 하지 않았다(`UNKNOWN`).

## 7. references

미리 읽지 않는다. 해당 작업을 시작할 때 그 파일만 읽는다.

- `references/product-direction.md`: 새 제품·제품 전체·새 화면 유형의 조사와 방향 결정. 작은 변경이면 읽지 않는다
- `references/ux-writing.md`: 화면 문구·카피 작업
- `references/graphic.md`: 장식 그래픽·브랜드 그래픽 작업
- `references/motion.md`: 모션·제품 소개 화면 작업
- `references/media.md`: 미디어·영상 작업
- `references/pilot-io.md`: Finance 그래픽 시범(RPL-445) 입출력 계약. 시범 작업일 때만 읽는다.
- `references/tools.md`: 도구 가용성과 대체 경로. 외부 도구를 쓰기 전에만 읽는다.
- `references/case-index.md`: design-system 사례를 조회하는 방법(정본 HEAD 확인 → `docs/cases/README.md`)을 볼 때
- `references/ds-canon-map.md`, `references/profiles.md`, `references/external-interface.md`: DS 정본 연결·프로필·외부 입출력 계약. 제작 전 연결 확인과 external 요청 때만 읽는다
- `references/exploration-log.md`, `references/verdict-format.md`, `references/evidence.md`: 산출물을 쓸 때만

## 8. 사례 연동 (internal 전용, design-system `docs/cases/README.md`. external이면 적용하지 않는다)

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
- design-system 저장소에 쓰지 않는다.
- 제품 정책·화면별 결정은 각 제품 docs 정본이 우선한다. 이 Skill로 바꾸지 않는다.
