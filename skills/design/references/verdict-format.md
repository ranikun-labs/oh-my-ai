# 검수 판정 출력 형식

한 항목당 한 줄. 항목 ID 기준으로 정렬한다.

| 항목 ID | 규칙 경로 | 등급 | 검증 방법 | 근거 | 판정 |
|---|---|---|---|---|---|
| D3 | `docs/06-qa-checklist.md` D3, `docs/rules/decoration.md` §1 | 필수 | 수동(사람 판정) | 화면 종류와 렌더 화면 대조 관찰(`evidence.md` 틀) | PASS / FAIL / 예외(README 근거) / NOT_RUN / UNKNOWN |

규칙:

- 등급은 정본 등급 그대로 쓴다. 이 표에서 바꾸지 않는다.
- 판정은 PASS, FAIL, 예외(README 근거), NOT_RUN, UNKNOWN 중 하나다. 권장 위반은 `NOTE`로 따로 적는다.
- `예외(README 근거)`는 정본이 화면 README 예외를 허용한 항목에만 쓴다. D3(지정 화면 밖 장식)과 D1 자동 항목은 README 예외로 풀리지 않으므로 FAIL이다.
- 비규범 후보는 표에 넣지 않고 맨 아래 "참고(비규범)" 한 줄로만 적는다.
- 판정 맨 위에 "FAIL 개수, 예외 개수, NOT_RUN 개수, UNKNOWN 개수"를 한 줄로 적는다.
