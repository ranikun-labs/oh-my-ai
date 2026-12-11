---
name: batch-report
description: Consolidate parallel agent or subagent results into one evidence-preserving report that Main can verify and decide from. When two or more agent or subagent results are involved, wait until all have arrived, then summarize them in one report. Invoke when the user types /batch-report or $batch-report, or propose it first when such results need consolidating.
metadata:
  source: born-here
  summary: 병렬 에이전트 결과를 Main이 검증하고 다음 판단을 내릴 수 있도록 근거를 보존해 묶고, 사용자에게 종합 1개로 전달
---

# /batch-report — 병렬 결과의 근거 보존 종합

명시 호출(`/batch-report`, `$batch-report`)이거나, 에이전트·하위 세션 결과가 2개 이상 있을 때 AI가 먼저 제안한 뒤 실행한다. 모든 결과가 모일 때까지 기다렸다가 한 장으로 종합한다. 여러 에이전트 결과를 요약하는 도구가 아니다.
목적은 Main이 각 결과를 검증하고 다음 판단을 내릴 수 있는 입력을 만들고, 사용자에게 종합 결과 하나를 주는 것이다.

대화 부품(결론 줄·결정 질문 박스·링크 형식·티켓 요청 표)은 `docs/harness/communication-spec.md`(소통 규격)를 따른다. 이 Skill은 집계 규칙만 소유한다.

독립 Core Skill이다. 단독으로 쓰거나 다른 workflow가 참조해 쓴다. 이 Skill은 다른 workflow를 참조하지 않는다(역방향 의존 금지). 파일·상태를 저장하지 않는다.

## 1. 호출 모드
- `start`: 묶음 시작 시 보고 타이밍 정책을 적용한다. 진행 신호는 `[묶음] n/m 완료 (작업명)` 한 줄로 짧게 쓰고, 에이전트마다 긴 보고를 따로 내지 않는다.
  즉시 보고 항목은 이 Skill이 목록을 소유하지 않는다. 호출자 계약이 정하고, 묶음 종료까지 미루지 않는다.
  보안 문제와 Owner Gate도 호출자 계약 항목이며 단독 사용에서도 지연하지 않는다.
- `checkpoint` | `final`: 받은 결과를 집계한다. `final`은 묶음의 모든 입력을 포함한다. 두 모드 모두 §7의 ledger를 남긴다(보존 위치는 §7이 정한다).

## 2. 입력 envelope (결과 1건당)
호출자는 아래 필드를 채운다. 특정 상위 workflow의 용어나 필드명을 호출자에게 요구하지 않는다.
- `agent`: 에이전트 ID와 역할
- `task`: 작업 참조(ID 또는 제목)
- `attempt_id`: 시도 식별자. 호출자가 넣는다. 없으면 `agent+task+evidence HEAD`로 파생하고 출처에 `attempt_id: derived (not authoritative)`를 적는다. 파생 id는 시도를 구분하는 권위 있는 값이 아니다(§4a).
- `claim`: 에이전트가 주장한 결과 (원문 유지)
- `evidence`: SHA, PR, 테스트 수, CI 링크와 결과
- `task_status`: `PASS` | `FAIL` | `NOT_RUN` | `UNKNOWN` | `BLOCKED`
- `findings`, `blockers`, `owner_requests`
- 선택: `objective_ref`, `ac_ref`, `approved_scope_ref`. 없으면 `입력 없음`으로 쓴다.

## 3. 결과별 추출 (빠뜨리거나 바꾸지 않는다)
각 입력에서 다음을 뽑는다.
- 목적과 실제로 달성한 능력 (주장과 구분해 쓴다)
- 사용자에게 보이는 효과
- 구현·테스트·CI·독립 검수·배포의 실제 상태 (각각 분리)
- 실패, 발견사항, 미검증 항목, blocker
- AC 영향
- 후속 작업과 실행 가능 여부 (기존 승인 범위 안인지 표시)
- 항목별 구분: Main 판단 대상 / Owner 결정 대상

SHA, 수치, trade-off, 위험, unknown은 요약하면서 줄이거나 다른 값으로 바꾸지 않는다.

## 4. 집계 규칙 (이 Skill만 소유한다)
a. **보존**: 입력 N개는 설명 N개가 된다. 병합·누락·삭제를 하지 않는다. 빠진 입력은 `입력 없음`으로 드러낸다.
   **입력 식별**: 식별 키는 `agent`+`task`+`attempt_id`다. 같은 `task`라도 `attempt_id`가 다르면 새 시도다. 새 입력으로 세고 둘 다 보존한다. 최신 시도에 `최신 시도`를, 이전 시도에 `대체됨`을 표시하며 이전 시도를 지우지 않는다.
   **최신 시도 판정**: 최신 여부는 실제 dispatch 근거에서만 정한다. 근거는 호출자가 준 attempt/dispatch id, agent run id, 런타임이 기록한 dispatch 시각 중 하나다. 이 근거가 없으면 최신 시도는 `UNKNOWN`으로 쓰고, 묶음은 `complete`가 될 수 없다. 파생 id의 순서나 수신 순서로 최신을 추정하지 않는다.
   **중복 판정**: 같은 `attempt_id`이고 의미 필드가 전부 동일할 때만 중복이다. 비교 대상은 `attempt_id`·`agent`·`task`·`claim`·`evidence`·`task_status`·`findings`·`blockers`·`owner_requests`·`objective_ref`/`ac_ref`·`approved_scope_ref`와 정정 기록(§4f)이다. 같은 SHA·테스트 수라도 한 필드라도 다르면 중복이 아니다.
   - 전부 동일한 재수신: 입력 1건으로 세고 `중복 N회 수신, 내용 동일`을 적는다.
   - 같은 `attempt_id`에서 한 필드라도 다른 재보고(재시도·재개 후 정정, 예: 같은 SHA·테스트인데 `task_status` PASS→FAIL, 새 Finding, 다른 `owner_requests`): 갱신 또는 정정이다. 둘 다 보존하고 나중 도착분에 `갱신` 또는 `정정`을 표시한 뒤 달라진 필드를 나란히 드러낸다(§4d). 임의로 버리거나 합치지 않는다.
   - `attempt_id: derived (not authoritative)` 입력은 중복으로 접지 않는다. 같은 HEAD에서 실제로 다른 두 실행일 수 있어 내용이 같아도 구분할 수 없다. 각 수신분을 별개 입력으로 세고 `attempt_id: derived (not authoritative)`를 출처에 적는다. 파생 id는 어떤 시도를 `complete` 또는 완료로 표시하는 근거로도 쓰지 않는다.
   - 차이 여부가 애매하면 중복으로 접지 않는다. 보존 쪽으로 판단한다. 비교할 필드가 §7 ledger에 복구되지 않으면 중복 판정 대신 §7 규칙을 따른다.
b. **악화만**: 묶음 상태는 작업 상태 중 최악이다. 순서는 `FAIL > BLOCKED > UNKNOWN > NOT_RUN > PASS`.
   주장만으로는 `PASS`가 되지 않는다. `PASS`에는 실행 명령, CI 링크, 고정 SHA 같은 evidence ref가 있어야 한다.
   작업별 상태는 묶음 상태와 분리한다. Objective 판정은 Main 또는 호출자가 내며, 이 Skill은 Objective `PASS`를 만들지 않는다.
c. **출처 표시**: 각 사실에 `에이전트 주장` 또는 `Main 직접 확인`을 붙인다. Main이 명령이나 링크로 직접 확인한 것만 후자다.
d. **충돌 노출**: 서로 다른 결과(예: 같은 SHA에 대해 한쪽 PASS, 다른 쪽 FAIL)는 나란히 보여준다. 합치거나 임의로 하나를 고르지 않는다. 원인 확인은 Main 판단 항목으로 넘긴다.
e. **권한 확장 금지**: `AI가 이어서 할 일`은 제안이다. 실행은 호출자의 기존 승인·workflow 범위 안에서만 한다. 묶음에 합류했다는 사실은 실행·쓰기·승인 권한을 주지 않는다.
f. **정정 기록**: 에이전트 보고를 그대로 믿지 않는다. 주장이 이 세션에서 이미 확인된 사실과 다르면(예: 원인을 `UNKNOWN`이라 했으나 이미 확인된 원인이 있음) 원문 주장은 지우지 않고 그 아래에 `정정: <확인된 사실> (근거: Main 직접 확인 또는 evidence ref)`를 붙인다. 정정된 값으로 원문을 덮어쓰지 않는다. 값싼 핵심 사실(커밋 diff, CI 상태)은 Main이 한 번 직접 확인할 수 있다.

## 5. 출력 매핑 (engineering-communication-ko 구조를 참조한다)
새 F1 형식을 정의하지 않는다. 채팅 기본 형식과 증거 표현은 `skills/engineering-communication-ko/SKILL.md`의 "채팅 기본 F1 — 30초 안에 파악"을 따른다.

| 이 Skill의 출력 | 채팅 기본 F1의 자리 |
|---|---|
| Owner 결정 (정확한 범위, 추천안 1개, 없으면 `없음`) | 🔴 지금 정하실 것 (결정마다 1줄) |
| 막힌 항목·blocker (원인 한 줄) | 🔴 막힌 것 |
| AI가 이어서 할 일 (제안, 승인 범위 표시) | 🟡 다음 순서 표 |
| 완료된 기능 (사용자 관점, 실제 확인된 것만) | 영역 제목 아래 한 줄 + 🟡 표의 상태 칸 |
| 검증 및 남은 범위 (테스트·CI·검수 상태, 미확인 항목) | 🟡 표의 상태 칸 (`NOT_RUN`·`UNKNOWN` 보존) |
| 보류·미확인 항목 | ⚪ 나중에 |
| `AI 실행` 한 줄 | ⚪ 아래. 상세 에이전트별 행은 정본 AI 실행 현황 표 계약(같은 열 구성, 관측되지 않은 값은 `UNKNOWN`)으로 요청 시에만 붙인다 |

- 기본 채팅 보고(F1)에는 내부 에이전트 ID, `attempt_id`, envelope 전문, 반복 증거를 쓰지 않는다. 목표·실제 결과·blocker·다음 행동·Owner 결정만 쓴다. 근거 원문은 ledger(§7)에 보존하고, 사용자가 요청하면 그때 보여준다.
- 기본 채팅 보고 끝에 `AI 실행` 한 줄(또는 작은 표)을 둔다. 내용은 참여 에이전트 수, 역할, 실제 모델·reasoning·Fast, 경과 시간, 공식 사용량이다. 런타임에서 관측된 값만 쓰고 관측하지 못한 값은 `UNKNOWN`으로 쓴다. 에이전트 수나 작업 수는 토큰 사용량이 아니다. 수로 사용량을 추정하거나 대체하지 않는다. 행 단위 상세는 정본 AI 실행 현황 표 계약을 따르며, 요청할 때만 펼친다.
- 출력 순서는 🔴 → 🟡 → ⚪ → `AI 실행`으로 고정한다. 에이전트별 행(상세 표)은 요청 시에만 붙인다. 즉시 확인이 필요한 항목은 맨 앞에 둔다.
- Owner 결정이 여럿이면 🔴에 모두 나열하고 결정마다 1줄로 쓴다. 결정 개수는 마지막 줄에 드러낸다.
- 주장과 `Main 직접 확인`의 구분은 §4c 그대로 표 안에 유지한다. 집계 규칙(§4a–f)은 출력 형식이 바뀌어도 바뀌지 않는다.
- Owner 결정 항목은 각각 추천안 1개를 붙인다. 이미 받은 승인은 다시 묻지 않는다.
- 파일 경로는 전체 절대경로로 쓴다.
- 시각(열림·닫힘 등)은 실행 환경에서 얻은 실제 값만 쓴다. 값을 얻지 못했으면 추정하지 않고 `UNKNOWN`으로 쓴다.
- 관측 범위는 `complete` | `partial` | `unknown`으로 표시한다. `complete`는 호출자가 이 묶음의 입력을 빠짐없이 넘겼다고 확인한 경우에만 쓴다.
- 보존 불변식은 `skills/한글화/SKILL.md`의 `## 보존 대상 (변경 금지)` 절을 따른다. 목록을 이 Skill에 복제하지 않는다.
- 이 Skill은 `/한글화`와 `/f1`을 호출하지 않는다. 두 Skill 모두 AI가 제안만 할 수 있는 Skill이 아니다(`/한글화`는 명시 호출 전용, `/f1`은 명시 호출 또는 AI 제안 후 실행). 여기서는 기준만 참조한다.

## 6. 관측 범위와 증거 표현
- 에이전트 주장, Main 직접 확인, 미확인(`UNKNOWN`), 미실행(`NOT_RUN`)을 섞지 않는다.
- 독립 검수는 검수자가 다른 주체이고 고정 HEAD 또는 불변 patch를 본 경우에만 독립이라고 쓴다. 작성자의 자기 점검은 독립 검수가 아니다.
- 합성 fixture, 코드 리뷰, 공식 CI, 실제 Runtime E2E는 서로 대신하지 않는다.

## 7. 컨텍스트 압축 안전
checkpoint마다 ledger를 남긴다. ledger는 입력 1건당 envelope 전체 필드를 원문으로 담는다. 요약하면 비교에 필요한 값이 사라지므로 축약하지 않는다. 한 줄에 다 안 들어가면 들여쓰기로 이어 쓴다.

```text
[ledger] batch=<묶음 참조> 관측 범위=<complete|partial|unknown> 입력=<수신 입력 수>
- in=<번호> | agent=<..> | task=<..> | attempt_id=<값|derived> | claim=<원문> | evidence=<원문 refs> | task_status=<..> | findings=<원문|없음> | blockers=<원문|없음> | owner_requests=<원문|없음> | objective_ref=<..|입력 없음> | ac_ref=<..|입력 없음> | approved_scope_ref=<..|입력 없음> | corrections=<원문|없음> | dup=<수신 횟수>
```

- 빈 필드는 확인된 빈 값일 때만 `없음`으로 쓴다. 기록 자체가 빠진 필드를 `없음`으로 채우지 않는다.

**ledger 노출 위치 (조건부)**
- (a) 호출자가 기존 체크포인트 계약(RPL-120)과 user-local-state(RPL-95)의 store를 갖고 있고, 이번 런타임이 거기서 복원할 수 있음이 확인됐으면 위 전체 ledger를 그 store에 무손실로 쓴다. 채팅에는 한 줄만 둔다.
  `[ledger] batch=<ref> 입력=<n> 관측 범위=<..> 보존 위치=<checkpoint ref>`
- (b) 그 밖의 모든 경우, 또는 복원이 확인되지 않았으면 위 전체 ledger를 채팅에 그대로 남긴다(안전 기본값).
- (a)는 store 쓰기와 read-back 성공 증거가 있을 때만 주장한다. 증거가 없거나 애매하면 (b)를 쓴다. 쓰기만 하고 읽기를 확인하지 않았으면 (b)다.
- 사용자가 요청하면("ledger 보여줘", "자세히") store 또는 채팅의 전체 ledger를 그대로 출력한다.
- 노출 위치가 바뀌어도 §4 집계 규칙(중복·정정·누락 판정, `attempt_id`)과 아래 재개 규칙은 그대로다.

압축 후 재개 규칙 (입력마다 적용):
- ledger에 envelope 전체가 있으면 §4a로 비교한다.
- ledger 항목이 없거나 필드가 빠졌으면 그 항목과 비교하지 않는다. 같다고 가정하지 않는다. 복구 불가 필드를 `UNKNOWN(복구 불가 필드: <목록>)`으로 표시하고 도착분을 새 입력으로 보존한다. 도착분을 ledger 항목과 합치지 않는다.
- ledger에 없는 항목은 `UNKNOWN`으로 보고한다. 조용히 버리지 않는다. Main이 재확인하거나 호출자가 결과를 다시 넘겨야 한다.
- 필수 envelope 필드(§2, `attempt_id` 포함) 중 하나라도 복구 불가이면 관측 범위는 `complete`일 수 없다. `partial` 또는 `unknown`으로 쓴다. 이 경우 전체 상태도 `PASS`가 될 수 없다.

영속화는 이 Skill 밖이다. (a)의 store 기록과 read-back 확인, 재개 상태 보존은 호출자 몫이다. ledger를 남기고 재개 상태를 보존하는 일은 호출자가 체크포인트 계약(RPL-120)의 store를 통해 맡고, 저장 위치는 user-local-state(RPL-95)가 정한다. batch-report는 저장하지 않는다(§8).

## 8. 저장하지 않는다
- 파일, 상태 디렉터리, DB를 만들지 않는다. 이전 버전의 `~/.local/state/batches/` 방식은 폐기한다.
- 재개와 checkpoint 저장은 체크포인트 계약(RPL-120)과 user-local-state(RPL-95)의 소관이다. 재개 시 결과는 호출자가 다시 넘긴다.

## 9. 호출 관계
- 단독 사용과 다른 workflow의 참조 사용을 모두 허용한다.
- 노출 범위: 레포 로컬 상대 심볼릭 링크(`.claude/skills/batch-report`, `.agents/skills/batch-report`)만 추가한다. setup.sh와 전역 설치(`~/.claude/skills`, `~/.agents/skills`)는 바꾸지 않는다.
- 호출자가 바뀌어도 입력 envelope와 집계 규칙은 같다. 호출자별 계약은 호출자가 소유한다.

## 10. 런타임 경계 (Claude Code · Codex 공통)
- 공통 계약: 사용자에게 가는 모든 결과는 Main의 응답 텍스트다.
- Skill이 통제하는 것: Main이 쓰는 텍스트(진행 신호, 종합, ledger).
- Skill이 통제하지 못하는 것: 런타임·harness 알림, UI 배지, 완료 알림 훅의 발화 시점과 횟수.

### completion-notify 정적 분석 (저장소 코드 근거, 런타임 실행 아님)
- 등록 이벤트: Claude는 `hooks.Stop` 배열에만 항목을 추가한다(`scripts/completion-notify.py:247`, `:253-266`, matcher 없음). `SubagentStop`·`Notification` 등록은 저장소에 없다. Codex는 최상위 `notify` 한 항목을 쓴다(`scripts/completion-notify.py:201`).
- 이벤트 변환: Claude 어댑터는 입력 페이로드의 응답 필드를 버리고 `agent-turn-complete`를 무조건 만든다. 어떤 Stop이 Main 턴 종료인지 서브에이전트 종료인지 구분하지 않는다(`scripts/completion-notify-claude.sh:6-15`).
- 중복 제거: 디스패처는 `flock(LOCK_EX|LOCK_NB)` 실패 시 큐잉 없이 `exit 0`으로 이벤트를 버린다(`scripts/completion-notify-dispatcher.sh:61-70`). 잠금은 공급자 실행 구간 동안만 유지된다(기본 1초, 상한 5초: `:58`; 종료는 SIGTERM 후 0.15초 뒤 SIGKILL: `:113-135`). 따라서 timeout 창 안에 들어온 이벤트는 합쳐지는 것이 아니라 버려지고, 창 밖의 이벤트는 각각 알림이 된다. 배치 단위 합치기는 없다.
- 로그 한계: `dispatcher invoked` 로그는 잠금 획득 뒤에만 쓰므로(`:80`) 버려진 이벤트는 로그에도 남지 않는다.
- 알림: 어댑터는 고정 제목·본문으로 `osascript display notification`을 호출한다(`scripts/completion-notify-macos.sh:22-27`). 이벤트당 1회이며 추가 dedupe는 없다.
- 결론: 알림 수는 Stop 발화 수에서 잠금 창 중복을 뺀 값이다. N개 배경 에이전트가 끝날 때마다 Main 턴과 Stop이 열리는지는 저장소 코드로 결정되지 않는다(런타임 의존). 열린다면 창 밖 간격의 완료마다 알림이 나올 수 있다. 단, 이 Skill은 알림 발화를 통제하지 못한다.

### 런타임 프로브: NOT_RUN
- 프로브 계획:
  1. 즉시 종료하는 배경 에이전트 3개를 띄운다.
  2. 런타임별로 (1) 사용자에게 보인 Main 텍스트 블록 수, (2) 로그 `${XDG_STATE_HOME:-$HOME/.local/state}/oh-my-ai/completion-notify.log`의 `dispatcher invoked` 줄 수(잠금 통과분만), (3) 런타임 UI 알림 수를 센다.
  3. 각 항목을 Skill 통제 가능 / 불가로 분류한다.
  4. 결과는 `capabilities/runtime-capabilities.json`에 나중에 기록한다. 이번 변경에서는 수정하지 않는다.

## 11. 하지 않는 일
- 근거 없는 완료 표현을 만들지 않는다.
- store 쓰기·read-back 증거 없이 ledger를 보존했다고 말하지 않는다. 에이전트·작업 수를 토큰 사용량으로 말하지 않는다.
- 권한, 승인, 범위를 집계 과정에서 넓히지 않는다.
- 에이전트 보고를 요약하면서 SHA·수치·위험을 빼지 않는다.
