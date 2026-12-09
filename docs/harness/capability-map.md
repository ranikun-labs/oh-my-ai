# 역량 지도 (Capability map)

이 문서는 AI가 기획·UX·UI·카피·브랜드 그래픽·모션·미디어 작업을 어디까지 할 수 있는지 한 장으로 보여준다.
각 칸은 실제 근거가 있는 것만 적는다. 근거를 모르면 `UNKNOWN` 또는 `없음`이다.
이 지도는 현황과 다음 확장 조건을 보는 용도다. 새 시스템이나 플랫폼을 만들기 위한 문서가 아니다.

## 역량 표

| 영역 | 현재 수준 | 담당 저장소 | 관련 연구 | 활용 Skill | 실제 검증 근거 | 다음 확장 조건 |
|------|-----------|-------------|-----------|------------|----------------|----------------|
| Design Foundation | 정본 규칙 층 존재(v1.1.8, 기준 `6dff3ab`). oh-my-ai는 경로만 참조 | `ranikun-labs/design-system` | 없음 | `design` (정본 경로 안내) | 라우팅 fixture 7케이스 통과(후보 매칭만). 정본 내용 정합성 검증은 NOT_RUN | 제품 화면 1개를 `design` 검수로 판정해 정본 경로가 실제로 닿는지 확인 |
| UI System | 검수 항목 44개 정본 존재. 자동 검사는 D1 계열 중심 | `ranikun-labs/design-system` (`docs/06-qa-checklist.md`) | 없음 | `design` 검수 모드 | 실제 화면 렌더 검사는 NOT_RUN(이 변경 범위 밖) | 제품 화면 1개에 자동 검사 실행 결과를 근거로 첨부 |
| Product & UX Design | 제품별 정책 정본은 각 제품 docs 레포에 있음. oh-my-ai에 제품 UX 판단 절차 없음 | 제품 docs 레포 (`finance-harness-docs` 등) | 없음 | `design` 제작 모드 §3 탐색 | 없음 | 제품 1개의 탐색 기록(`references/exploration-log.md` 틀)을 실제 작업에 한 번 적용 |
| Content & UX Writing | 정본 문구 규칙 존재(`docs/rules/ux-writing.md`). 금지어·표면 1곳은 자동, 말투는 수동 | `ranikun-labs/design-system` | 없음 | `design` `references/ux-writing.md` | 없음(문구 검수 실행 기록 없음) | 실제 문구 1세트를 검수하고 판정 근거를 남김 |
| Graphic & Brand | 장식 그래픽 규칙 존재(허용 화면 4종으로 한정). 브랜드 그래픽 전반 규칙은 UNKNOWN | `ranikun-labs/design-system` (`docs/rules/decoration.md`) | 없음 | `design` `references/graphic.md` | 없음 | 브랜드 그래픽 규칙 문서가 정본에 생기면 참조 절을 갱신 |
| Motion & Interaction | 전환 필수 규칙 존재(`docs/rules/motion.md` §1.9). 나머지 계획은 비규범 | `ranikun-labs/design-system` | 없음 | `design` `references/motion.md` | 캡처 검수는 NOT_RUN | 시트 전환 1건의 캡처 근거로 `[캡처]` 항목 판정 |
| Media & Video | 정본 규칙 문서 없음(UNKNOWN) | 없음 확인 | 없음 | `design` `references/media.md` (판정 UNKNOWN 처리) | 없음 | 미디어 규칙이 정본에 생기면 `references/media.md`를 정본 경로로 교체 |
| Quality & Validation | 라우팅 검사와 항목 ID 기반 판정 틀 존재. 실제 화면 검수 실행 근거는 없음 | oh-my-ai (`skills/design/evals/cases.json`), `ranikun-labs/design-system` (검사 스크립트) | 없음 | `design` 검수 모드, `references/verdict-format.md`, `references/evidence.md` | `make test-routing-fixtures`의 design 케이스(후보 매칭). 의미 행동(semantic behavior)과 실제 실행은 NOT_RUN | 검수 1건을 `evidence.md` 형식으로 끝까지 남겨 판정 근거가 재현되는지 확인 |

### 교차 하위 영역: AI UX

Product & UX Design 아래에 걸쳐 있는 하위 영역이다. 8개 영역 구조에는 넣지 않는다.

- 현재 수준: 제품 AI 계약 승인 근거 없음(UNKNOWN). 실제 화면 검증 근거 없음.
- 연결 영역: Content & UX Writing(AI 응답·안내 문구 규칙), Quality & Validation(검수 근거 형식).
- 활용 Skill: `design` 제작·검수 모드. AI 전용 절차는 아직 없다.
- 독립 영역 승격 조건: 제품 AI 계약이 승인되고 실제 화면 1개 이상에서 검증된 경우.

## 경계

- oh-my-ai는 "언제·어떻게 쓸지"를 맡는다(라우팅, 절차, 검수 형식).
- design-system은 "지식·규범·자산의 정본"을 맡는다(규칙 본문, 토큰, 자산, QA 항목).
- 제품의 정책과 화면별 결정은 각 제품 docs 레포가 맡는다.
- 이 지도는 새 디자인 시스템이나 플랫폼을 만들지 않는다. 규범을 복사하지 않는다.

## 갱신 규칙

- 칸을 채울 때는 근거 링크(PR, 커밋, 실행 로그)를 함께 쓴다. 근거 없이 수준을 올리지 않는다.
- 검증이 NOT_RUN이면 그대로 두고 이유를 적는다.
