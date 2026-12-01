# F4 Auto-Continue Contract

> RPL-168 후보 계약. 승인된 업무 A가 완료되면 F4 Checkpoint를 갱신하고, 승인된 다음 READY 업무를 기존 Runner로 한 번 실행한다. 새 스케줄러가 아니라 한 단계씩 이어 가는 연결 고리다. 실제 Codex App Server 연동은 아직 검증되지 않았다 (NOT_RUN).
>
> 구현: [`scripts/lib/f4-auto-continue.mjs`](../../scripts/lib/f4-auto-continue.mjs). Checkpoint 투영 규칙은 [F4 Execution Capability](f4-execution-capability.md)의 RPL-120 계약을 따른다.

## 목적

`/dev-main-flow`는 승인된 범위 안에서도 업무 하나가 끝나면 멈춘다. 사람이 다음 업무를 다시 지시해야 하므로 승인 범위 안의 연속 진행이 끊긴다. 이 모듈은 완료 근거가 확인된 뒤에만 다음 단계를 여는 최소 단위다.

- 입력: 업무 A의 완료 근거 (App Server `turn/completed` 또는 CLI Runner 결과)
- 처리: 신뢰된 소스로 A가 DONE인지 확인 → Checkpoint 저장 → 다음 READY 업무 dispatch
- 출력: `CONTINUED` / `GOAL_DONE` / `STOPPED` 등 단계 결과

## 비목표

- Coordinator, Scheduler, Queue, Registry를 만들지 않는다. 다음 업무는 Checkpoint의 `nextReadyId`가 정한다.
- 실패·유실된 결과를 자동 재시도하지 않는다.
- PR 생성, 병합(merge), Jira 상태 변경을 하지 않는다. DONE 판정은 `observeSource`가 주입하는 신뢰된 Jira/GitHub reader만 내린다.
- Owner 승인을 만들지 않는다. 승인된 `approvedScope`를 입력으로 받을 뿐이다.

## 입력 이벤트

호출자가 아래 형태로 정규화해 넘긴다. App Server `turn/completed`를 이 형태로 바꾸는 어댑터는 이 모듈 밖에 있다.

```json
{
  "source": "app-server | cli-runner",
  "eventId": "비어 있지 않은 문자열",
  "taskId": "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$",
  "attemptId": "비어 있지 않은 문자열",
  "sourceRevision": "문자열 또는 null",
  "status": "SUCCEEDED | 그 밖의 값 (FAILED 등)",
  "prHead": "40자리 hex 또는 생략"
}
```

- `status`가 `SUCCEEDED`일 때만 COMPLETED로 기록하고, 그 밖은 FAILED로 기록한다.
- 중복 판정 키는 `<source>:<eventId>`다.
- `cli-runner` completion은 `dispatch()`가 동기로 만들어 반환한다 (`eventId = cli:<attemptId>`). 호출자가 이를 `onCompletion()`에 넘겨야 Attempt가 정리된다.

## 처리 순서 (`processOne`)

1. 형태 검증 실패 → `REJECTED / EVENT_INVALID`
2. `claimEvent(key)` 실패 (이미 기록됨) → `IGNORED / DUPLICATE_EVENT`
3. taskId의 Attempt를 읽어 대조 → 불일치 시 `REJECTED / STALE_CALLBACK` (이벤트는 `REJECTED_STALE`)
4. Attempt를 `COMPLETED` 또는 `FAILED`로 compare-and-replace. FAILED면 `STOPPED / PREDECESSOR_NOT_SUCCEEDED`
5. `observeSource({taskId})` → Checkpoint 읽기 → `createF4ScopePreservingCheckpoint`로 투영 (`primaryJira`, `writer`, 형식이 맞는 `prHead` 기록)
6. 투영 결과에서 taskId가 DONE이 아니면 `STOPPED / COMPLETION_NOT_CONFIRMED_BY_SOURCE`. 저장하지 않는다.
7. `compareAndSetCheckpoint` (expectedRevision = 읽어 온 revision). 실패 시 `CHECKPOINT_CONFLICT`
8. `nextReadyId`가 null이면 `GOAL_DONE` (goalDoneEligible) 또는 `STOPPED(stopReason)`. GOAL_DONE만 이벤트를 `CONTINUED`로 기록하고, 나머지 STOPPED는 `RECEIVED`로 남겨 `resume()` 대상이 되게 한다.
9. `nextReadyId`가 있으면 `dispatch()`를 호출하고 이벤트를 `CONTINUED` (next = 다음 taskId)로 기록한다.
10. 동기 CLI 결과가 `SUCCEEDED`이면 그 completion을 같은 순서로 반복한다. 반복 상한은 `approvedScope.items.length`다.

`dispatch(taskId)`:

- Checkpoint inventory에서 `scopeMember`이고 `READY`인 행만 허용한다. 아니면 `STOPPED / NOT_APPROVED_READY`.
- Attempt를 `DISPATCHED`로 O_EXCL 생성한다. 기존 Attempt가 `FAILED` 또는 `BLOCKED`일 때만 compare-and-replace로 덮어쓴다. 그 밖이면 `STOPPED / ALREADY_DISPATCHED`.
- `runner(buildRequest(...))`를 호출한다. 예외, null, `INDETERMINATE`는 `UNKNOWN`으로 남기고 `RESULT_UNKNOWN`으로 멈춘다.
- `BLOCKED`는 `BLOCKED`로 기록한다. 코드가 `WRITER_LEASE_HELD | WRITER_WORKTREE_HELD | WRITER_TASK_BOUND_ELSEWHERE`이면 `WRITER_CONFLICT`, 그 밖이면 `RUNNER_BLOCKED`로 멈춘다.

## 중복 방지

- **이벤트**: `<stateRoot>/f4-continue/event-<sha256(key)>.json`을 `wx`(O_EXCL)로 만든다. 먼저 쓴 쪽이 이기고, 재전달은 `DUPLICATE_EVENT`가 된다.
- **Attempt**: `attempt-<taskId>.json`은 task당 하나다. 생성은 O_EXCL, 변경은 "읽은 값과 같을 때만 임시 파일 후 rename"하는 compare-and-replace다.
- **Writer 잠금**: `buildRequest`가 만든 요청에 #239 writerLease를 싣고, `runCodexRequest`가 잠금 여부를 판정한다. 잠금 충돌은 `WRITER_CONFLICT`로 멈추고 자동 재시도하지 않는다.

## Stale callback 거부 조건

다음 중 하나면 `STALE_CALLBACK`으로 거부한다.

- taskId의 Attempt 기록이 없다.
- `attemptId`가 기록된 Attempt와 다르다 (이전 Attempt의 callback).
- `sourceRevision`이 기록된 Attempt와 다르다.
- Attempt 상태가 `DISPATCHED` 또는 `UNKNOWN`이 아니다 (이미 COMPLETED, FAILED, BLOCKED 등).
- compare-and-replace가 실패했다 (읽은 뒤 상태가 바뀌었다).

## 응답 유실과 UNKNOWN

- runner가 예외를 던지거나 결과가 `INDETERMINATE`/null이면 Attempt를 `UNKNOWN`으로 남기고 `RESULT_UNKNOWN`으로 멈춘다.
- `UNKNOWN` 상태에서 자동 재dispatch하지 않는다.
- 같은 attemptId 이벤트로 `resume()`을 호출하면 `RECOVERY_REQUIRED`로 멈춘다. 사람이 실제 실행 여부를 확인해야 한다.

## 재개 (`resume`)

프로세스 재시작 후 같은 이벤트로 `resume()`을 호출한다. 이미 실행된 dispatch는 다시 실행하지 않고, 중간에 멈춘 단계만 이어 간다.

| 조건 | 결과 |
|------|------|
| Attempt가 `UNKNOWN`이고 attemptId 일치 | `STOPPED / RECOVERY_REQUIRED` |
| 이벤트 기록 없음 | 처음부터 처리 (`onCompletion`) |
| 이벤트 `RECEIVED`, Attempt `COMPLETED`, attemptId 일치 | `continueFrom`만 재실행 (Checkpoint 확인부터) |
| 그 밖 | `IGNORED / ALREADY_PROCESSED` |

## 재사용 계약

- **Checkpoint**: RPL-120 `createF4ScopePreservingCheckpoint` 투영과 revision CAS store (`readCheckpoint`, `compareAndSetCheckpoint`). 새 Checkpoint 스키마를 만들지 않는다.
- **Writer**: #239 `runCodexRequest`와 writerLease. 새 잠금을 만들지 않는다.
- **완료 근거**: App Server `turn/completed` 또는 CLI Runner 결과. 완료 판정 자체는 `observeSource`의 신뢰된 소스가 한다.

## 상태 저장

- 위치: `<stateRoot>/f4-continue/` (`event-<sha256>.json`, `attempt-<taskId>.json`)
- 쓰기: `<file>.<pid>.tmp`에 쓴 뒤 rename.
- Checkpoint는 `checkpointStore`(RPL-120 store)가 저장한다. 이 모듈은 Checkpoint 파일을 직접 쓰지 않는다.

## 한계와 미검증 항목

- **실행 검증 없음**: 실제 Codex App Server 연동은 WSL 기기에서 미검증이다. 상태: NOT_RUN.
- **신뢰된 reader 필수**: `observeSource`에 신뢰된 Jira/GitHub reader를 주입해야 한다. 없으면 DONE을 확인할 수 없어 진행하지 않는다 (fail closed).
- **Attempt 쓰기는 프로세스 간 원자적 CAS가 아니다**: 읽기 → 비교 → rename 순서라 두 프로세스가 같은 Attempt를 동시에 바꾸면 경쟁할 수 있다. 임시 파일명이 pid 기반이라 같은 프로세스의 동시 호출도 안전하지 않다. 현재는 단일 Writer를 전제한다. 추천 후속: RPL-95 atomic record provider로 옮긴다.
- **dispatch 후 중단**: Attempt가 `DISPATCHED`로 남고 이벤트가 없으면 `resume()`이 복구하지 않는다. 다음 dispatch는 `ALREADY_DISPATCHED`로 막힌다. 안전하지만 사람이 확인해야 한다.
- **이벤트 기록 후 중단**: 이벤트가 `RECEIVED`이고 Attempt가 `DISPATCHED`(COMPLETED 쓰기 전 중단)이면 `resume()`이 `ALREADY_PROCESSED`로 무시한다. 자동 복구 경로가 없다.
- **늦은 callback 수용**: `UNKNOWN`도 활성 상태로 취급하므로 늦게 도착한 유효 completion을 처리한다. 결과 유실 뒤의 늦은 callback을 authoritative 결과로 볼지는 Owner 결정이 필요하다.
- **CLI completion 전달 누락**: `dispatch()`가 돌려준 CLI completion을 호출자가 `onCompletion()`에 넘기지 않으면 Attempt는 `DISPATCHED`로 남는다.
- 이 문서는 코드 읽기 기준이다. 테스트 실행 결과를 근거로 하지 않는다.
