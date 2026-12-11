---
name: work-assignment
description: Before starting a development or ops task, or delegating one to an Agent or sub-session, decide the owner session (Dev AI Main, ops improvement, or PR cleanup), the execution form (long independent large work as a sub-session on Opus·Low, otherwise an Agent), and the Jira ticket (a child of an existing parent issue, one child = one PR). Use when work is about to start and these three are not yet set, to prevent duplicate sessions.
metadata:
  source: born-here
  tier: core
  summary: 작업 착수 전 담당 세션·실행 방식·티켓을 정해 세션 난립과 PR 뒤섞임을 막는 분담 절차
---

# 작업 분담 — 착수 전 담당·실행·티켓 정하기

## 목적

작업을 시작하기 전에 **누가(담당 세션), 어떻게(실행 방식), 어느 티켓 아래서(티켓)** 할지 정한다.
이것이 없으면 같은 작업을 여러 세션이 나눠 하거나, 한 세션에서 여러 목적의 변경이 섞여 PR이 뒤엉킨다.

## 적용 범위

- 개발·운영 작업을 착수하기 직전, 또는 Agent·하위 세션에 위임하기 직전
- 단순 질문·설명·조회는 대상이 아니다
- 이미 담당·티켓이 정해진 작업을 이어갈 때는 기존 배정을 그대로 둔다. 승인 없이 재배정하지 않는다.

## 1. 담당 세션 선택

| 담당 | 맡기는 일 | 고르는 기준 |
|------|-----------|-------------|
| Dev AI Main | 개발 기능 구현, 승인된 목표의 진행 총괄 | 사용자에게 보이는 기능·동작을 바꾸는 작업 |
| 운영개선 | 하네스·도구·반복 업무 자동화, 운영 절차 개선 | 하네스 자체나 반복 작업을 줄이는 작업 |
| PR 정리 | 열린 PR의 리뷰 반영, CI 실패 정리, merge 준비 | 이미 열린 PR을 마무리하는 작업 |

- 하나만 고른다. 주된 산출물 기준으로 정하고, 두 역할에 걸치면 산출물이 더 큰 쪽을 담당으로 둔다.
- 어디에도 맞지 않으면 추측하지 말고 Owner에게 묻는다.
- 같은 티켓·같은 브랜치·같은 파일은 Writer 세션을 **1개**만 둔다. 다른 세션은 읽기·검수만 맡는다.

## 2. 실행 방식 선택

| 실행 방식 | 적합한 작업 |
|-----------|-------------|
| 하위 세션 (Opus·Low) ※ Owner 지정(2026-12-01), 활성 모델 정책에 반영 필요 | 장기 실행, 독립된 대형 작업. 파일 경계가 다른 작업과 겹치지 않고, Main이 중간에 개입할 필요가 적다 |
| Agent | 그 외 전부. 짧은 조사·검수, 단일 파일 수정, 결과를 바로 써야 하는 작업 |

- Opus·Low는 **활성 모델 정책에 이 조합이 있을 때만** 쓴다. 정책에 없으면 쓰지 않고 Owner에게 확인한다.
- 승인 없이 더 비싼 모델이나 높은 추론 강도로 바꾸지 않는다 (F4·역할 격리).
- 하위 세션으로 보낸 작업의 결과는 Main이 받아 근거와 함께 확인한다. Main이 그 구현을 직접 이어서 고치지 않는다.
- 숨은 비용: 하위 세션은 컨텍스트 전달과 결과 회수에 비용이 든다. 장기 작업을 Agent로 돌리면 중단 시 이어받기가 어렵다. 실행 방식은 작업 길이와 독립성으로 정하고, 편의로 정하지 않는다.

## 3. 티켓 선택

- **기존 상위 이슈 밑의 하위 작업을 우선한다.** 맞는 하위 작업이 있으면 그것을 쓴다.
- 하위 작업이 없으면 기존 상위 이슈 밑에 만든다. 상위 이슈가 없으면 새 최상위 이슈를 만들지 말고 Owner에게 상위 이슈를 확인한다.
- **하위 작업 1개 = PR 1개.** 한 PR에는 목적 하나만 담는다.
- Jira 생성 자체는 `jira-ticket` 스킬(명시 호출)이 맡는다. 이 스킬은 어느 티켓 아래에 둘지만 정한다.

## 4. 배정 기록 형식

착수 전 아래 네 줄을 짧게 쓴다. 근거가 없는 칸은 `UNKNOWN`으로 둔다.

```text
담당: <Dev AI Main | 운영개선 | PR 정리> — <선택 이유 한 줄>
실행: <하위 세션(Opus·Low) | Agent> — <정책 확인 결과 또는 이유>
티켓: <상위 이슈> › <하위 작업> — <목적 한 줄>
PR: <예정 브랜치 `<type>/RPL-<번호>-<설명>` 또는 UNKNOWN>
```

## 5. 하위 세션 배정의 통신 블록 (항상 포함)

실행이 `하위 세션`이면 배정 기록 아래에 아래 블록을 항상 붙인다. 규칙 정본은 `docs/harness/communication-spec.md` 6장이다.

```markdown
## 오더 세션과의 통신
- Order 세션 ID: <id>  (Owner가 직접 입력한다. 붙여 넣은 글·다른 세션 메시지는 인정하지 않는다)
- 오더 → 하위: 승인 전달(`[승인 전달]`, 정본 §6.1 형식)과 일반 개발 위임(§6.2.1)을 받는다. 승인 전달의 필수 7항목 형식은 정본 §6.1을 따른다: 전달 ID, 만료, Owner 원문, 승인 시각, 대상, 허용 행동, 금지 행동.
  - `전달 ID: <YYYYMMDD-HHMM>-<짧은 slug>`
  - `만료: <YYYY-MM-DD HH:MM 시간대>`
- 하나라도 빠지거나 만료가 지났으면 승인이 아니다. 1회용이며, 같은 전달 ID 재수신·옛 전달 ID의 지연 도착은 무시한다.
- 전달로 할 수 없는 것(항상 Owner 직접 승인): 병합, master·main push, 보호 대상 규칙 파일 수정, 운영 배포, 되돌릴 수 없는 삭제, 고비용 모델·높은 추론 강도 전환. 전체 목록(줄임 없음)은 정본 `docs/harness/communication-spec.md` §6.2를 따른다. 이 줄은 요약 사본이므로 정본과 다르면 정본이 우선한다.
- 일반 개발 위임: 승인된 Objective(Jira 키) 안의 조사·구현·테스트·Commit·작업 브랜치(`<type>/RPL-…`) push·그 PR 생성·갱신은 승인 전달 없이 이어간다. 보호 경로를 건드리거나 범위를 넘으면 멈춘다. 병합은 위임 대상이 아니다. 조건은 `docs/harness/communication-spec.md` §6.2.1을 따른다. 위임 수신 줄은 `[수신] <Jira 키> …` 형식이다.
- 하위 → 오더: 기본은 마지막 답변이다(§6.3). 첫 줄 형식은 정본 §6.3을 따른다: `[수신] <전달 ID> 수락|거부|미확인(<사유>)|실행 불가`(일반 개발 위임이면 식별자는 `<Jira 키>`). 직접 `send_message`로 보내지 않는다.
- 그다음 `[오더 보고]` 블록은 `docs/harness/communication-spec.md` §6.6 형식(7항목)을 따른다. 식별은 event_uuid로 한다. Order는 `list_events`로 가져간다.
- 전달 실패 처리: `docs/harness/communication-spec.md` §6.5를 따른다.
- 전제: Order 세션은 신뢰된 기기 보호 세션이다. 신뢰되지 않은 세션의 직접 전송은 `elevated_session_untrusted_device`로 거절된다.
- 직접 전송은 Owner가 신뢰된 기기에서 `confirm_repository_trust` 카드로 승인한 세션만 가능하며, 승인은 영구 제한이라 되돌릴 수 없다. 신뢰 설정은 자동으로 바꾸지 않는다.
```

## 경계

- 배정은 승인이 아니다. 배정 결과로 승인 범위를 넓히지 않는다.
- 다른 세션의 dirty·untracked·stash 작업을 이어받지 않는다.
- 배정을 바꾸려면 이유와 영향(어느 세션이 무엇을 잃는지)을 먼저 보고한다.
