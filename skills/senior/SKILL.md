---
name: senior
description: Senior design, contract, and risk review in three modes (Preflight, fixed-base read-only Review, Delta Closure). Run Preflight right before an approved development start or delegation; for other design or risk questions, propose invoking it first instead of running it. A self-check by the agent that writes the change is not an independent Review. Also runs on an explicit /senior.
metadata:
  source: born-here
  summary: 시니어 수준 설계·계약·위험을 Preflight·독립 Review·Delta Closure 3모드로 검토
---

# /senior — 시니어 설계·위험 검토

사용자는 `/senior`로 언제든 호출할 수 있다. AI는 승인된 개발 착수·위임 직전의 Preflight만 바로 실행한다. 그 밖의 설계·위험 검토는 "/senior로 검토할까요?"라고 먼저 제안하고 승인 후 실행한다. AI가 스스로 실행한 검토는 독립 Review로 세지 않는다.

## 입력
- 대상 Repository와 PR 번호 또는 작업 설명
- Base/HEAD 커밋 (Review·Delta 모드에서 필수)
- 이전 Finding 목록 (Delta 모드에서 필수)

## 모드

| 모드 | 목적 | 쓰기 |
|------|------|------|
| Preflight | 실행 전 범위·권한·위험 사전 점검 | 없음 (읽기 전용) |
| Review | 고정 Base/HEAD에 대한 독립 검토 | 없음, 원격 쓰기 금지 |
| Delta Closure | 기존 Finding이 새 HEAD에서 닫혔는지 확인 | 없음 |

- Preflight 판정: `READY` / `CHANGES_REQUIRED` / `BLOCKED`
- Review 심각도: `BLOCKER` / `MAJOR` / `MINOR` / `NOTE`
- Delta 판정: Finding별 `CLOSED` / `OPEN` / `UNKNOWN`

## 원칙
- 검토 기준(트레이드오프와 추천 1개, 실패 모드 우선, 증거 없는 단언 금지, 숨은 비용 명시)은 `instructions/harness.md`의 "품질 기준 — 네카라 시니어 실무급"을 따른다. 이 Skill에 복사하지 않는다.
- Dev 흐름에서 `/senior`의 위치는 `skills/dev-main-flow/SKILL.md`의 "Apply a proportional `/senior` review" 절을 따른다.
- 같은 세션에서 Writer와 Reviewer를 겸하면 독립 Review를 충족하지 않은 것으로 명시한다. `UNKNOWN`은 실제 세션 분리를 확인할 수 없을 때만 쓴다.

## 출력
- 한국어 F1 형식: 결론 → 근거 → 남은 범위 → 다음 행동
- 각 항목 상태: `PASS` / `FAIL` / `NOT_RUN` / `BLOCKED` / `UNKNOWN`
- 실행하지 않은 검증은 `NOT_RUN`으로 적는다.
