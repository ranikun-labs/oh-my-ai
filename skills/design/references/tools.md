# 디자인 도구 가용성 매트릭스

"파일이나 목록에 있음"과 "런타임에서 실제 호출 성공"은 다른 사실이므로 칸을 나눠 적는다. 확인하지 않은 칸은 `UNKNOWN`이다. 이 표는 확인 날짜(2026-12-09)의 사실만 적고, 환경이 바뀌면 다시 확인한다.

| 런타임 | 도구 | 파일·목록 있음 | 실제 호출 성공 | 비고 |
|---|---|---|---|---|
| Claude Cloud | `design:accessibility-review`, `design:design-critique`, `design:design-handoff`, `design:design-system`, `design:research-synthesis`, `design:user-research`, `design:ux-copy` (7개) | 목록에 보임 | UNKNOWN | 목록 노출까지만 확인됨 |
| Claude Cloud | Figma MCP | 목록에 보임 | UNKNOWN | 목록 노출까지만 확인됨 |
| Claude Local | design 플러그인 7개, Figma MCP | UNKNOWN | UNKNOWN | 설치 여부 미확인 |
| Codex Local | design 플러그인, Figma MCP | UNKNOWN | UNKNOWN | 이 컨테이너에는 codex CLI가 없다(`command -v codex` 결과 없음). 다른 Codex 로컬 환경은 미확인 |
| Codex Cloud | design 플러그인, Figma MCP | UNKNOWN | UNKNOWN | 미확인 |

## 대체 경로 (도구가 없을 때)

1. 텍스트 명세: 화면 구조, 문구, 상태(빈 화면·입력·오류 등)를 글로 적는다.
2. HTML/CSS 또는 SVG 직접 작성: 정본 토큰과 컴포넌트 이름만 참조한다. 값을 문서에 복사하지 않는다.
3. 스크린샷: Playwright 같은 캡처 도구가 있는 환경에서만 찍는다. 없으면 시각 판정은 `NOT_RUN`(사유: 캡처 도구 없음)이다.

외부 도구가 없어도 본문 절차(탐색→대안→제작→검수→개선)는 그대로 실행한다. 도구 호출 성공 여부는 이 표에서 확인된 칸만 주장한다.
