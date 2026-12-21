# 검수 판정 출력 형식

한 항목당 한 줄. 판정 키 기준으로 정렬한다.

판정 키(표의 '항목 ID' 칸): 정본에 항목 ID가 있으면 그 ID(internal의 `docs/06-qa-checklist.md` ID 등), 없으면 `정본 경로 § 절 제목`이다. external은 항상 두 번째 형식을 쓴다. 표 헤더 이름은 검사기 호환을 위해 '항목 ID'로 유지한다.

| 항목 ID | 규칙 경로 | 등급 | 검증 방법 | 근거 | 판정 |
|---|---|---|---|---|---|
| D3 (internal 예시) | `docs/06-qa-checklist.md` D3, `docs/rules/decoration.md` §1 | 필수 | 수동(사람 판정) | 화면 종류와 렌더 화면 대조 관찰(`evidence.md` 틀) | PASS / FAIL / 예외(README 근거) / NOT_RUN / UNKNOWN |
| `<사용자 정본 경로> § <절 제목>` (external 예, 문구 내용 항목) | `<사용자 정본 경로>` § `<절 제목>` | 정본 등급 그대로 또는 `UNKNOWN`(등급 없음) | 수동 · 소스 확인 | 문구 원문과 정본 절 대조(근거 종류: 소스 확인) | PASS / FAIL / NOT_RUN / UNKNOWN(정본 절 없음 또는 위임) |
| `<사용자 정본 경로> § <절 제목>` (external 예, 배치 항목) | 같은 형식 | 정본 등급 그대로 또는 `UNKNOWN` | 수동 · 렌더 관찰 | 렌더 캡처 위치, 폭, 모드(근거 종류: 렌더 관찰). 없으면 NOT_RUN | PASS / FAIL / NOT_RUN / UNKNOWN |
| 장식 오인 점검 | `references/graphic.md` 판단 순서 5 (정본 항목 ID 없으면 `UNKNOWN`으로 표기) | 정본 등급 그대로 | 수동 관찰 | 렌더 캡처 위치와 로딩·아바타·버튼과 대조한 관찰 | PASS / FAIL / NOT_RUN / UNKNOWN |

규칙:

- 등급은 정본 등급 그대로 쓴다. 이 표에서 바꾸지 않는다.
- 판정은 PASS, FAIL, 예외(README 근거), NOT_RUN, UNKNOWN 중 하나다. 권장 위반은 `NOTE`로 따로 적는다.
- 수동 항목의 근거 종류는 `소스 확인` 또는 `렌더 관찰`이다. 배치·시각·DOM 위치·줄바꿈·강조 항목은 `렌더 관찰`이 없으면 PASS로 쓰지 않는다(NOT_RUN 또는 UNKNOWN). 문구 내용, react-ui export 사용, Theme 변수 경유, 상태 분기 항목은 `소스 확인`으로 PASS할 수 있다. SKILL.md §4 3번과 같은 기준이다.
- `예외(README 근거)`는 정본이 화면 README 예외를 허용한 항목에만 쓴다. internal 정본의 D3(지정 화면 밖 장식)과 D1 자동 항목은 README 예외로 풀리지 않으므로 FAIL이다.
- 비규범 후보는 표에 넣지 않고 맨 아래 "참고(비규범)" 한 줄로만 적는다.
- 판정 맨 위에 "FAIL 개수, 예외 개수, NOT_RUN 개수, UNKNOWN 개수"를 한 줄로 적는다.

## 시각 완성도 (규범 판정과 별도)

규범 준수 표와 섞지 않고 아래 표로 따로 적는다. 관찰 근거가 없으면 판정하지 않는다.

| 축 | 확인할 것 | 근거 (관찰 위치·폭·모드) | 판정 |
|---|---|---|---|
| 위계 | 제목·본문·행동 요소 중 무엇이 먼저 보이는가 | 스크린샷 위치, 폭, 모드 | PASS / NOTE / NOT_RUN / UNKNOWN |
| 정렬·여백 | 요소 정렬과 간격이 한 격자를 따르는가 | 스크린샷 위치, 폭, 모드 | PASS / NOTE / NOT_RUN / UNKNOWN |
| 일관성 | 같은 역할의 요소가 같은 모양·크기인가 | 스크린샷 위치, 폭, 모드 | PASS / NOTE / NOT_RUN / UNKNOWN |
| 제품 톤 | 제품 맥락(정본 UX 계약)과 어긋나지 않는가 | 스크린샷 위치, 폭, 모드 또는 문서 경로 | PASS / NOTE / NOT_RUN / UNKNOWN |

- 근거 없는 축은 `NOT_RUN(사유)` 또는 `UNKNOWN(사유)`로 적는다. PASS로 쓰지 않는다.
- 취향 수준의 지적은 `NOTE`로만 적는다. FAIL로 올리지 않는다.
- 이 표는 병합 게이트가 아니다. 규범 판정의 FAIL 개수에 더하지 않는다.
