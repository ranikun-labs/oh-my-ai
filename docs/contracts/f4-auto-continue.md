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

호출자가 아래 형태로 정규화해 넘긴다. App Server `turn/completed`를 이 형태로 바꾸는 어댑터는 [`scripts/lib/f4-app-server-completion.mjs`](../../scripts/lib/f4-app-server-completion.mjs)에 있다 (아래 "App Server 어댑터" 절). 이 모듈은 어댑터를 모른다.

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
- 처리 시작 시 정규화된 이벤트 전체(`source, eventId, taskId, attemptId, sourceRevision, status, prHead`)를 event 기록의 `event` 필드에 저장한다. `resume()`은 이 저장본을 기준으로 한다 (아래 재개 절).

## App Server 어댑터 (`turn/completed` → 입력 이벤트)

구현: [`scripts/lib/f4-app-server-completion.mjs`](../../scripts/lib/f4-app-server-completion.mjs). 단위 검증: `make test-f4-app-server-completion`.

- `createAppServerCompletionAdapter({ autoContinue, lookupAttempt })`의 `handleNotification(message)`만 노출한다. 상태를 갖지 않고, 알림 한 건을 `autoContinue.onCompletion()` 한 번으로 넘긴다.
- `method !== "turn/completed"`이면 `IGNORED / NOT_TURN_COMPLETED`. 객체가 아니면 `REJECTED / EVENT_INVALID`. 예외는 던지지 않는다 (`REJECTED / HANDLER_ERROR`).
- 필드 경로는 `TURN_COMPLETED_FIELDS` 한 곳에 모아 두었다. **모두 미확인**이며 WSL에서 실제 알림으로 확인한다 (`threadId`만 `thread/tokenUsage/updated` 알림 params에서 쓰임이 확인됨).
- `lookupAttempt({threadId})`는 dispatch 때 기록한 `{taskId, attemptId, sourceRevision, turnId}`을 돌려준다. `turnId`는 그 attempt에 대해 시작된 turn이다. 알 수 없는 thread면 `REJECTED / UNKNOWN_THREAD`이고 추측하지 않는다.
- turn 바인딩: 기록에 `turnId`가 없거나 빈 값이면 `REJECTED / UNKNOWN_TURN`. 같은 thread라도 `turn/completed`의 `turn.id`가 기록된 `turnId`와 다르면 `REJECTED / TURN_MISMATCH`. 두 경우 모두 `onCompletion`을 부르지 않고 원장에 이벤트를 남기지 않는다.
- `eventId = <threadId>:<turnId>`. 같은 알림은 원장의 `app-server:<eventId>` 키로 중복 판정된다.
- status: `completed` → `SUCCEEDED`, `failed`·`interrupted` → `FAILED`, 그 밖의 값(`inProgress`, 미지 값)이나 없음 → `REJECTED / STATUS_UNKNOWN` (onCompletion을 부르지 않는다). 진행 중 상태를 완료로 보지 않으려는 처리다.
- `interrupted`는 스키마 근거만 있고 실제 캡처는 없다(미확인).
- `prHead`는 항상 `null`이다. turn/completed에 PR head가 있는지 확인되지 않았다.

## 처리 순서 (`processOne`)

1. 형태 검증 실패 → `REJECTED / EVENT_INVALID`
2. `claimEvent(key)` 실패 (이미 기록됨) → `IGNORED / DUPLICATE_EVENT`
3. taskId의 Attempt를 읽어 대조 → attemptId/sourceRevision 불일치 또는 Attempt 없음이면 `REJECTED / STALE_CALLBACK` (이벤트는 `REJECTED_STALE`)
3a. Attempt가 복구 필요 상태 (`STARTING`, `UNKNOWN`, 또는 runner 결과 없는 `DISPATCHED`)이면 `REJECTED / RECOVERY_REQUIRED` (이벤트는 `REJECTED_RECOVERY`). 늦게 온 callback으로 체인을 이어 가지 않는다.
3b. Attempt가 `DISPATCHED`가 아니면 (`COMPLETED`, `FAILED`, `BLOCKED`: 두 번째 source 또는 재전달) `REJECTED / STALE_CALLBACK`. Checkpoint와 runner를 건드리지 않는다.
4. Attempt를 `COMPLETED` 또는 `FAILED`로 compare-and-replace. FAILED면 `STOPPED / PREDECESSOR_NOT_SUCCEEDED`
5. `observeSource({taskId})` → Checkpoint 읽기 → `createF4ScopePreservingCheckpoint`로 투영 (`primaryJira`, `writer`, 형식이 맞는 `prHead` 기록). `primaryJira`는 approvedScope 항목의 `primaryJira`를 쓰고, 없으면 taskId를 쓴다.
6. 투영 결과에서 taskId가 DONE이 아니면 `STOPPED / COMPLETION_NOT_CONFIRMED_BY_SOURCE`. 저장하지 않는다.
7. **저장 의도 기록**: 이벤트를 `SAVING` (`expectedRevision` = 읽어 온 revision)으로 compare-and-replace한 뒤 `compareAndSetCheckpoint`를 호출한다.
   - 성공 → 이벤트 `SAVED`.
   - 실패(CAS 거부 또는 throw) → Checkpoint를 다시 읽는다. `checkpointRevision === expectedRevision + 1`이고, task 행이 DONE이고, `recentExecution`(primaryJira, writer, prHead)이 이 이벤트와 같으면 **저장된 것으로 인정**하고 계속한다 (중복 저장 없음). 그 밖이면 `STOPPED / CHECKPOINT_CONFLICT`. 이벤트는 `SAVING`으로 남아 `resume()`이 처리한다.
8. `nextReadyId`가 null이면 `GOAL_DONE` (goalDoneEligible) 또는 `STOPPED(stopReason)`. GOAL_DONE만 이벤트를 `CONTINUED`로 기록하고, 나머지 STOPPED는 `SAVED`로 남겨 `resume()` 대상이 되게 한다.
9. `nextReadyId`가 있으면 `dispatch()`를 호출한다. 의존성 규칙(아래)으로 거부되면 건너뛰고 "막힌 업무 분리" 절의 방식으로 다음 후보를 고른다. dispatch가 runner를 부르기 전에 이벤트를 `CONTINUED` (`next = {taskId, attemptId}`)로 기록한다.
10. 동기 CLI 결과가 `SUCCEEDED`이면 그 completion을 같은 순서로 반복한다. 반복 상한은 `approvedScope.items.length`다.

`dispatch(taskId)`:

- Checkpoint inventory에서 `scopeMember`이고 `READY`인 행만 허용한다. 아니면 `STOPPED / NOT_APPROVED_READY`.
- **의존성 규칙 (RPL-168)**: 자동 연쇄와 명시 dispatch 모두, 승인 범위의 `dependsOn` 배열이 명시되어 있고 그 안의 모든 업무가 **저장된 Checkpoint**에서 `DONE`일 때만 실행한다. `[]`는 의존성이 없다는 뜻이다. 호출자가 넘긴 Checkpoint나 이벤트 값은 쓰지 않는다.
  - `dependsOn`이 없거나 형식이 틀리면 `STOPPED / DEPENDENCY_UNKNOWN`. 승인 범위에 없는 업무를 가리키거나 아직 `DONE`이 아니면 `STOPPED / DEPENDS_ON_UNFINISHED`. Checkpoint를 읽지 못하면 `STOPPED / CHECKPOINT_UNAVAILABLE`.
  - 확인 시점: ① Attempt 생성 전(또는 기존 Attempt 교체 직전) ② 승인 확인 뒤 runner 호출 직전 ③ Writer 직전의 `preStartCheck`. ①에서 거부되면 Attempt를 만들거나 바꾸지 않는다. ②·③에서 거부되면 Attempt를 `BLOCKED`와 해당 코드로 남긴다.
  - 기존 Attempt가 있어 재실행 대상이 아니면 기존 응답(`ALREADY_DISPATCHED`, `RECOVERY_REQUIRED`)이 먼저다.
- Attempt를 `STARTING`으로 O_EXCL 생성한다 (runner 호출 전). 기존 Attempt가 `STARTING`이면 `STOPPED / RECOVERY_REQUIRED` (runner를 부르지 않는다). 기존 Attempt가 `FAILED` 또는 `BLOCKED`이고 **sourceRevision이 달라진 새 READY 관측이 있을 때만** compare-and-replace로 덮어쓴다. 그 밖이면 `STOPPED / ALREADY_DISPATCHED`.
- 호출자가 준 `link`로 이벤트에 `next = {taskId, attemptId}`를 기록한다. 실패하면 runner를 부르지 않고 `STOPPED / EVENT_LINK_FAILED`.
- `runner(buildRequest(...))`를 호출한다. 예외, null, `INDETERMINATE`는 `UNKNOWN`으로 남기고 `RESULT_UNKNOWN`으로 멈춘다.
- runner 결과가 `FAILED`면 Attempt를 즉시 `FAILED`로 기록하고 `STOPPED / RUNNER_FAILED`로 멈춘다. 같은 sourceRevision으로는 재dispatch되지 않는다.
- `BLOCKED`는 `BLOCKED`로 기록한다. 코드가 `WRITER_LEASE_HELD | WRITER_WORKTREE_HELD | WRITER_TASK_BOUND_ELSEWHERE`이면 `WRITER_CONFLICT`, 그 밖이면 `RUNNER_BLOCKED`로 멈춘다.
- 그 밖의 결과는 runner 상태(`runnerStatus`)와 함께 `DISPATCHED`로 기록한다. `DISPATCHED`는 결과가 있을 때만 존재한다.
- **명시 dispatch 순서 규칙**: 외부(Owner/운영자)가 부르는 `dispatch()`는 승인된 다른 업무의 Attempt가 `STARTING`·`DISPATCHED`·`UNKNOWN`(미정산)이면 `STOPPED / NOT_AFTER_COMPLETION`으로 멈추고 runner를 부르지 않는다 (Attempt도 만들지 않는다). 단, 그 업무 자기 Attempt가 `STARTING`이면 dispatch가 `RECOVERY_REQUIRED`를 낸다. 자동 연쇄(`onCompletion`/`resume`)는 선행 Attempt가 `COMPLETED`인 상태에서만 진행하므로 이 검사를 거치지 않는다.

## 중복 방지

- **이벤트**: `<stateRoot>/f4-continue/event-<sha256(key)>.json`을 `wx`(O_EXCL)로 만든다. 먼저 쓴 쪽이 이기고, 재전달은 `DUPLICATE_EVENT`가 된다.
- **프로세스 안의 직렬화**: taskId별 promise chain(`locked`)으로 processOne·resume·dispatch의 장부 전환을 한 줄로 세운다. 같은 프로세스에서 같은 Attempt에 app-server와 cli-runner 이벤트가 동시에 와도 하나만 이어 간다. 단, 이 장치는 프로세스 간 잠금이 아니다 (한계 절 참고).
- **Attempt**: `attempt-<taskId>.json`은 task당 하나다. 생성은 O_EXCL, 변경은 "읽은 값과 같을 때만 임시 파일 후 rename"하는 compare-and-replace다. 임시 파일명은 `<file>.<pid>.<uuid>.tmp`로 호출마다 유일하다.
- **Writer 잠금**: `buildRequest`가 만든 요청에 #239 writerLease를 싣고, `runCodexRequest`가 잠금 여부를 판정한다. 잠금 충돌은 `WRITER_CONFLICT`로 멈추고 자동 재시도하지 않는다.

## Stale callback 거부 조건

다음 중 하나면 `STALE_CALLBACK`으로 거부한다.

- taskId의 Attempt 기록이 없다.
- `attemptId`가 기록된 Attempt와 다르다 (이전 Attempt의 callback).
- `sourceRevision`이 기록된 Attempt와 다르다.
- Attempt 상태가 `DISPATCHED`가 아니다 (이미 COMPLETED, FAILED, BLOCKED 등). 이 경우 `STALE_CALLBACK`이다.
- compare-and-replace가 실패했다 (읽은 뒤 상태가 바뀌었다).

`UNKNOWN`, `STARTING`, runner 결과 없는 `DISPATCHED` Attempt에 대한 callback은 `STALE_CALLBACK`이 아니라 `RECOVERY_REQUIRED`로 거부한다 (아래 응답 유실 절).

## 응답 유실과 UNKNOWN

- runner가 예외를 던지거나 결과가 `INDETERMINATE`/null이면 Attempt를 `UNKNOWN`으로 남기고 `RESULT_UNKNOWN`으로 멈춘다.
- `UNKNOWN` 상태에서 자동 재dispatch하지 않는다.
- `UNKNOWN` Attempt에 대한 callback (`onCompletion`, `resume` 모두)은 `RECOVERY_REQUIRED`로 거부하고 체인을 잇지 않는다. 사람이 실제 실행 여부를 확인해야 한다.
- `STARTING` Attempt는 runner 호출 전후 어디서 죽었는지 알 수 없다. 자동 재실행하지 않고 `RECOVERY_REQUIRED`로 멈춘다 (`dispatch`, `resume`, `inspect` 모두).
- `inspect(taskId)`는 Attempt 상태를 읽기 전용으로 보여 준다. `RECOVERY_REQUIRED`면 사람이 실행 여부를 확인해야 한다.

## 재개 (`resume`)

프로세스 재시작 후 같은 이벤트로 `resume()`을 호출한다. 이미 실행된 dispatch는 다시 실행하지 않고, 중간에 멈춘 단계만 이어 간다. 호출자의 이벤트 사본은 검증용이고, 이어 가기는 저장된 이벤트로 한다.

| 조건 | 결과 |
|------|------|
| 저장된 이벤트와 호출자 이벤트의 필드 (`source, eventId, taskId, attemptId, sourceRevision, status, prHead`) 중 하나라도 다름 | `REJECTED / EVENT_MISMATCH`. 기록과 runner를 건드리지 않는다 |
| Attempt가 복구 필요 상태(`UNKNOWN`, `STARTING`, 결과 없는 `DISPATCHED`)이고 attemptId 일치 | `STOPPED / RECOVERY_REQUIRED` |
| 이벤트 기록 없음 | 처음부터 처리 (`onCompletion`) |
| 이벤트 `CONTINUED`이고 `next` Attempt가 복구 필요 상태 (또는 없음) | `STOPPED / RECOVERY_REQUIRED`. runner를 다시 부르지 않는다 |
| 이벤트 `RECEIVED`, Attempt `DISPATCHED`, attemptId 일치 (COMPLETED 쓰기 전 crash) | `STOPPED / RECOVERY_REQUIRED`. runner를 다시 부르지 않는다 |
| 이벤트 `RECEIVED`/`SAVING`/`SAVED`, Attempt `COMPLETED`이지만 `completedBy`가 없는 이전 버전 기록, attemptId 일치 | `STOPPED / RECOVERY_REQUIRED`. 이벤트 기록을 `REJECTED_STALE`로 바꾸지 않고 그대로 둔다. 사람이 완료 주체를 확인한다 |
| 이벤트 `RECEIVED`/`SAVING`/`SAVED`, Attempt `COMPLETED`, attemptId 일치 | `continueFrom` 재실행. `SAVING`이면 저장이 됐는지 재조회로 확인하고 안 됐으면 한 번 재저장, `SAVED`면 저장을 건너뛴다. 저장된 Checkpoint의 다음 READY는 이번 호출의 source 관측에서 다시 READY여야 dispatch하고, 아니면 `STOPPED / NEXT_NOT_READY`. 동기 CLI completion이 SUCCEEDED면 `onCompletion`으로 이어 간다. 결과 `steps`에 모두 포함 |
| 그 밖 (`CONTINUED` 정상, `STOPPED`, `REJECTED_*`) | `IGNORED / ALREADY_PROCESSED` |

`CONTINUED` 이벤트의 `next` Attempt가 `DISPATCHED`(결과 있음)이고 completion이 아직 처리되지 않았다면, 호출자는 그 completion (`eventId = cli:<attemptId>`)을 `onCompletion()`에 넘긴다. runner는 다시 부르지 않는다.

## B 실행 전 승인 확인

`dispatch()`는 runner를 부르기 전에 Owner 승인을 확인한다. 승인 기록(`readOwnerApproval`)이 유일한 기준이며, `buildRequest`가 만든 승인 값은 믿지 않는다.

- 기록된 승인이 없거나 읽기가 throw하면 `OWNER_APPROVAL_REQUIRED` (fail closed).
- 요청의 `writerLease.ownerApproval`이 기록된 승인 (`taskId`, `worktreePath`, `revision`, `scope`)과 다르거나, `ownerApprovalRef`가 `ownerApprovalDigest(기록된 승인)`과 다르면 `OWNER_APPROVAL_MISMATCH`.
- 기록된 `revision`이 worktree HEAD (`readWorktreeHead`)와 다르면 `OWNER_APPROVAL_STALE`. 승인이 A 이전 HEAD에 기록된 경우가 여기 해당한다.
- 확인은 `buildRequest` 직후와 runner 호출 직전에 두 번 한다. 두 번째 확인에서 실패하면 runner를 부르지 않는다.
- Writer 프로세스를 띄우기 직전(두 Writer lock 획득 뒤, HEAD·dirty 검사 뒤)에 `request.preStartCheck`로 승인·HEAD를 한 번 더 확인한다. 실패하거나 throw하면 `runCodexWriter`가 `OWNER_APPROVAL_CHANGED`로 BLOCKED하고 Codex를 띄우지 않으며 lock을 푼다. 엔진은 이를 `OWNER_APPROVAL_MISMATCH`로 Attempt에 기록한다.
- 실패하면 Attempt를 `BLOCKED`로 기록하고 `code`와 `approvalRevision`(본 승인 revision)을 남긴다. `STOPPED`로 멈추며 `UNKNOWN`이 아니므로 `resume()` 대상이 아니다.
- `OWNER_APPROVAL_*`로 `BLOCKED`된 Attempt는 **기록된 승인 revision이 저장된 `approvalRevision`과 달라졌을 때만** 재dispatch된다. 같은 revision으로는 재시도하지 않는다. 이 규칙은 `FAILED`/`BLOCKED`의 sourceRevision 규칙과 별도로 동작한다.

단위 검증: `scripts/test-f4-approval-gate.mjs` (`make test-f4-approval-gate`).

## Writer 커밋: 검사 후 커밋 (RPL-228)

배경: Codex `workspace-write` 샌드박스는 linked worktree 밖의 공통 git 디렉터리(`index.lock`, objects)에 쓰지 못해 Writer가 커밋을 만들지 못했다(`f4-auto-continue-wsl-runbook.md` 11.3). 그래서 Main이 A와 B 사이에 손으로 커밋했고, 무인 A→B가 막혔다. 이 단계는 `runCodexWriter`가 Codex 실행 뒤 Main 프로세스에서 변경을 커밋해 이 수작업을 없앤다. 샌드박스 안의 자식 프로세스는 여전히 커밋하지 않는다.

- **옵트인**: `request.writerCommit === true`일 때만 동작한다. 기본값은 `false`이며 커밋하지 않는다. 아래 filter 끄기와 중첩 저장소 거부는 옵션과 관계없이 모든 Writer 실행에 적용한다. 옵션이 boolean이 아니면 `REQUEST_INVALID`로 spawn 전에 막는다.
- **메시지**: `request.writerCommitMessage`, 기본값 `chore(writer): <taskId> 시도 <attemptId> 변경 반영`. 한 줄, 200자 이하, 빈 문자열 금지. 잘못되면 spawn 전에 `REQUEST_INVALID`.
- **실행 조건**: 기존 검사를 모두 통과한 뒤에만 실행한다. 원격 ref 불변, scope 통과(변경 파일이 전부 `scope` 안), `processTreeUnconfirmed` 아님, `SUCCEEDED`, 미커밋 변경(tracked·staged·untracked)이 1개 이상. 변경이 없으면 커밋하지 않고 결과는 그대로 둔다.
- **커밋 전 검사(add 이전)**: 아래를 모두 통과해야만 `git add`를 실행한다. 속성·filter·중첩 저장소 검사는 commit 직전에 한 번 더 한다. 하나라도 실패하면 아무것도 stage·커밋하지 않는다.
  - HEAD가 실행 후 HEAD(`postHead`)와 같다.
  - index가 HEAD와 같다(`git diff --cached` 비어 있음). 이미 stage된 변경(Writer가 stage했거나, 다른 곳에서 남긴 변경)이 있으면 실패한다. 이 검사가 없으면 `git commit`이 index 전체를 커밋해 검사하지 않은 변경이 들어간다.
  - 변경 파일(worktree 기준, untracked 포함)이 전부 `scope` 안이고, `.gitattributes`(대소문자 무시)가 아니다.
  - 변경 파일의 모든 상위 디렉터리에 있는 `.gitattributes`가 Writer 실행 전 커밋에 있는 내용과 같다. ignore 규칙으로 숨긴 파일도 디렉터리를 직접 읽어 찾는다. 다르거나 추적되지 않으면 거부하고 `attributesBlocked`에 경로를 적는다.
  - 변경 경로가 디렉터리(중첩 저장소)나 gitlink(mode 160000)가 아니다.
  - 변경 파일에 clean·process 명령이 설정된 filter가 걸려 있지 않다(아래 clean filter 항목).
  - identity(`user.name`·`user.email`)가 설정되어 있다.
- **커밋 방식**: 변경 파일 전체를 `git add -- <경로...>`로 한 번에 stage한다(`git add -A` 금지). `git add` 뒤 index의 경로 집합이 변경 파일 집합과 같고, 각 경로의 index 내용이 worktree와 같아야 한다(`git diff` 비어 있음, untracked 없음). 그다음 `git commit --no-verify -m <메시지>`를 실행한다. identity는 worktree의 `user.name`·`user.email`을 쓴다. push는 하지 않는다.
- **훅·fsmonitor를 실행하지 않는 이유**: Writer가 만든 내용은 신뢰하지 않는 입력이다. Main identity로 레포 훅이나 fsmonitor 명령이 돌면 안 된다. 실측으로 `git add`는 `post-index-change` 훅과 `core.fsmonitor` 명령을 실행한다(git 2.43). 그래서 Main이 Writer 실행에서 부르는 모든 git 호출에 공통 함수 한 곳에서 `-c core.hooksPath=<빈 디렉터리> -c core.fsmonitor=false`를 준다. `--no-verify`는 pre-commit과 commit-msg만 건너뛰고 post-commit은 건너뛰지 않으므로 빈 `core.hooksPath`가 필요하다.
- **커밋 뒤 재검증**: 새 HEAD의 부모가 `postHead`와 같아야 하고, 커밋된 경로 집합이 커밋 전 변경 집합과 같아야 하며(모두 scope 안), 커밋 뒤 worktree가 깨끗해야 한다. 통과하면 `outcome.writer.commit`에 새 SHA를, `outcome.writer.postHead`에 새 HEAD를 기록한다. 커밋 뒤 검사가 실패하면 커밋은 이미 만들어진 뒤이므로 `INDETERMINATE`로 닫힌다.
- **실패**: 커밋 실패나 재검증 실패는 모두 `INDETERMINATE`, `WRITER_COMMIT_FAILED`, `retryAllowed: false`다. 성공으로 기록하지 않는다. `git add` 뒤 index에 Writer 변경만 있고 내용이 worktree와 같다고 확인한 다음 거부하면 index를 add 이전으로 되돌린다. 그 확인 전에 거부하거나, 그 뒤 다른 곳에서 index를 바꿨거나, `index.lock`이 있으면 되돌리지 않는다. 다른 사람이 stage한 변경을 지우지 않기 위해서다. 이때는 일부 파일이 stage된 채 남을 수 있다. 작업 파일은 어느 경우에도 바꾸지 않는다. Writer의 변경은 worktree에 남으므로 다음 실행은 `WRITER_WORKTREE_DIRTY`로 막히고, 사람이 확인한 뒤 정리한다.
- **잠금**: 커밋은 `finally`의 잠금 해제 전에 끝난다. 잠금 해제 규칙은 바뀌지 않는다.
- **한계**: worktree의 git 설정(예: `commit.gpgsign`)은 그대로 적용된다. 서명이 필요한 레포에서는 커밋이 실패하고 `WRITER_COMMIT_FAILED`로 닫힌다. 변경 파일이 아주 많으면 argv 길이 제한에 걸릴 수 있으며, 이 경우에도 `WRITER_COMMIT_FAILED`다. F4 `buildRequest`가 `writerCommit: true`를 설정하도록 바꾸는 일은 이 단계에 포함하지 않는다(후속).
- **clean filter 거부 (RPL-238)**: `git add`는 속성이 가리키는 filter의 clean·process 명령을 Main 권한으로 실행한다. 그래서 커밋할 파일에 이런 filter가 걸려 있으면 `git add` 전에 `WRITER_COMMIT_FAILED`로 거부하고, 결과의 `filterBlocked`에 파일과 드라이버 이름을 최대 50개 적는다. 속성의 위치(루트·하위 디렉터리 `.gitattributes`, `info/attributes`, 사용자 전역 속성 파일)는 가리지 않는다.
  - 명령이 없는 filter 이름, smudge만 있는 filter, 삭제된 파일, symlink는 막지 않는다. `required`가 켜졌는데 명령이 없으면 거부한다.
  - `git diff` 같은 조회도 바뀐 파일을 비교할 때 filter를 실행한다. 그래서 모든 Writer 실행에서 Codex 실행 전후의 조회·add·commit에 filter를 끄는 `-c` 옵션을 준다. 끈 채로 원본이 커밋되지 않도록 commit 직전에 같은 검사를 한 번 더 한다.
  - git-lfs 대상 파일을 바꾼 Writer 결과는 자동 커밋되지 않는다. 사람이 확인하고 커밋한다. 내용이 같아도 다시 저장한 파일은 바뀐 것으로 본다.
  - 이름에 `=`가 들었거나 이름이 UTF-8이 아닌 filter 드라이버는 `-c`로 끌 수 없어 Codex 실행 전에 `WRITER_GUARD_UNAVAILABLE`로 막는다.
- **실행 전 dirty 검사 (RPL-238)**: 이 검사도 filter를 실행하지 않는다. filter를 끄면 손대지 않은 git-lfs 파일도 변경으로 나올 수 있다. 그런 파일은 index가 기록한 시각(나노초)·inode·크기와 정확히 같을 때만 깨끗하다고 본다. 그 밖의 변경은 모두 `WRITER_WORKTREE_DIRTY`다.
  - 내용은 같지만 시각이나 inode가 바뀐 filter 대상 파일(`touch`, 디렉터리 복사 등)도 막힌다. 사람이 직접 만든 상태가 맞는지 확인하고 `git status`를 한 번 실행하면 index가 갱신되어 풀린다. 이 명령은 filter를 사람 권한으로 실행하므로, 앞선 Writer 실행이 남긴 변경이 있으면 먼저 내용을 확인한다.
- **중첩 저장소 (RPL-238)**: 중첩 저장소의 git 설정은 Writer가 고칠 수 있어 그 안의 filter도 Main 권한으로 실행될 수 있다. 그래서 모든 Writer 실행의 `git diff`에 `--ignore-submodules=dirty`를 명령줄로 준다(`.gitmodules`가 `-c` 설정보다 우선하기 때문). 이 옵션 때문에 안쪽의 미커밋 변경을 볼 수 없으므로, 내용이 있는 gitlink가 하나라도 있으면 Codex 실행 전에 `WRITER_NESTED_REPOSITORY`로 막고 `nestedRepositories`에 경로를 최대 50개 적는다. `.git` 없이 파일만 있어도 막는다. 이 확인은 Codex를 띄우기 직전에 한 번 더 한다. 확인하다 오류가 나거나 gitlink 이름이 UTF-8이 아니면 `WRITER_GUARD_UNAVAILABLE`로 막는다. 초기화되지 않은(비어 있는) gitlink만 있으면 정상 진행한다. 실행 중 gitlink가 채워지거나 새 중첩 저장소가 생기면 커밋하지 않는다. 이 거부는 `writerCommit`을 끈 실행에도 적용한다. 초기화된 submodule이 있는 worktree에서는 Writer를 실행할 수 없으므로, submodule을 비운 별도 worktree를 쓴다.
- **git 설정이나 표시로 가려진 변경 (RPL-622)**: 모든 git 호출에 `core.trustctime=true`, `core.checkStat=default`, `core.ignoreStat=false`를 명령줄로 준다. 사용자가 이 설정을 느슨하게 두었어도 변경을 놓치지 않기 위해서다. 사용자의 설정 파일은 바꾸지 않는다.
  - index에 assume-unchanged나 skip-worktree 표시가 있는 파일은 git이 변경을 알려 주지 않는다. 그래서 실행 전 상태(시각·inode·크기)를 적어 두고 실행 뒤 비교한다. 달라졌으면 변경으로 보고, 범위 안이어도 커밋하지 않는다(`WRITER_COMMIT_FAILED`). 그대로면 영향이 없으므로 sparse checkout은 계속 쓸 수 있다.
  - 실행 전부터 그런 파일에 있던 사용자의 변경은 알리지 않는다.
  - `core.trustctime=false`를 쓰는 환경에서 git-lfs 파일의 ctime만 바뀌면 실행 전 검사에 걸리고, 일반 `git status`로는 풀리지 않는다. `git -c core.trustctime=true -c core.checkStat=default status`를 한 번 실행한다.
  - 일부 파일 속성 변화는 구성에 따라 보이지 않을 수 있다(후속에서 다룬다).
- **저장소 안에서 온 git 설정 (RPL-623)**: git 설정이 worktree 안 파일을 include하면 Writer가 그 파일로 Main의 git 동작을 바꿀 수 있다. 그래서 설정의 출처를 Codex 실행 전과 종료 직후, 변경 조회와 원격 확인보다 먼저 검사한다.
  - 이 저장소의 linked worktree 안에서 온 설정은 허용 목록에 있는 것만 통과한다. 그 밖의 설정이 하나라도 있으면 `WRITER_CONFIG_UNTRUSTED`로 막는다. 실행 전이면 `BLOCKED`이고 Codex를 띄우지 않는다. 종료 뒤면 `INDETERMINATE`이고 커밋하지 않는다.
  - 허용 목록: `color`, `core.quotePath`, 그리고 같은 worktree 안 파일을 가리키는 조건 없는 include. 조건부 include(`includeIf`)는 거부한다. 그 밖의 설정은 커밋 내용·작성자, 변경 조회, 원격 확인이나 사용자가 둔 명령의 동작을 바꿀 수 있어 허용하지 않는다.
  - 설정 파일 경로에 링크가 있으면 한 단계씩 따라간다. 도중에 한 번이라도 worktree 안을 거치면 worktree에서 온 것으로 본다.
  - `configBlocked`에는 설정 이름만 최대 50개 적는다. 주소나 경로가 들어갈 수 있는 가운데 부분은 `credential.*.helper`처럼 가린다.
  - worktree 밖에서 온 설정(`.git/config`, 전역, 시스템, 주 checkout의 파일)은 사용자의 것으로 보고 그대로 쓴다. 단, trace2 기록은 실행기의 git 호출에서 항상 끈다. 설정을 읽지 못하면 `WRITER_GUARD_UNAVAILABLE`(실행 전) 또는 `WRITER_REMOTE_UNVERIFIED`(종료 뒤)다. 설정 파일이 깨져 다른 git 호출이 먼저 실패하면 그 단계의 코드로 거부한다.
  - 풀려면 그 설정을 `.git/config`나 전역 설정으로 옮긴다. 앞선 Writer 실행이 남긴 것이면 먼저 내용을 확인한다.
- **UTF-8이 아닌 이름 (RPL-238)**: git 출력을 UTF-8로 읽으므로 그런 이름은 정확히 알 수 없다. 안전 판단에 쓰는 경로가 이런 이름이면 없는 파일로 보지 않고 거부한다. 추적 파일에 이런 이름이 있으면 `git add` 뒤 거부할 때 index를 되돌리지 않는다.
- **잔여 위험 (추적 디렉터리 안의 `.git`)**: Codex가 추적 중인 디렉터리 안에 `.git`을 만들어도 드러나지 않고 성공으로 끝날 수 있다. 이 실행은 그 안에서 명령을 실행하지 않지만, 나중에 사람이 그 디렉터리에서 git을 쓰면 심어진 설정이 실행될 수 있다.
- **잔여 위험 (clean filter)**: 드라이버 목록을 읽은 직후 새 드라이버가 git 설정에 추가되면 그 명령은 막지 못한다. 파일 시스템의 시각 단위 안에서 checkout 직후 같은 크기로 바뀐 filter 대상 파일은 실행 전 검사가 구별하지 못할 수 있다.

단위 검증: `scripts/test-cross-runtime-codex-writer.mjs` 섹션 J (T1–T6), 섹션 K (K1–K18).
- K1 숨은 staged 변경(worktree에서 되돌린 out-of-scope 파일)이 커밋되지 않는다.
- K2 staged 내용이 worktree와 다른 in-scope 파일은 `WRITER_COMMIT_FAILED`로 거부된다.
- K3 `git add`·`commit`이 `post-index-change` 훅과 fsmonitor를 실행하지 않는다.
- K4–K6 커밋 뒤 부모 불일치·경로 집합 불일치·커밋 뒤 dirty는 모두 `INDETERMINATE`, `WRITER_COMMIT_FAILED`다.
- K7 Writer가 만든 `.gitattributes`는 add 이전에 거부된다.
- K8 이미 있던 속성의 clean·process filter가 실행되지 않고, 거부하면 index가 시작 전과 같다.
- K9 중첩 저장소 안의 filter가 실행되지 않고, 내용이 있는 gitlink는 Codex 실행 전에 거부되며, 초기화되지 않은 gitlink만 있으면 정상 커밋된다.
- K10 Writer 경로의 어떤 git 호출도 fsmonitor를 실행하지 않는다.
- K11 ignore로 숨긴 `.gitattributes`는 거부된다.
- K12 `git add` 전후에 다른 곳에서 stage한 변경은 지워지지 않는다.
- K13 이름이 UTF-8이 아닌 gitlink와 filter 드라이버는 Codex 실행 전에 거부된다.
- K15 앞선 실행이 남긴 속성·드라이버 스크립트·include 설정·중첩 저장소 설정으로 filter가 실행되지 않는다(`writerCommit` 켬·끔, 첫 실행과 다음 실행).
- K16 깨끗한 git-lfs worktree는 막히지 않고, 사용자의 미커밋 변경과 범위 밖 변경은 계속 막힌다.
- K17 느슨한 git 설정(저장소·전역·환경변수)이나 index 표시가 있어도 범위 밖 변경은 `WRITER_SCOPE_VIOLATION`이다.
- K18 worktree에서 온 설정은 허용 목록 밖이면 첫 실행과 다음 실행 모두에서 거부되고, 사용자가 직접 둔 설정은 계속 동작한다.

## 재사용 계약

- **Checkpoint**: RPL-120 `createF4ScopePreservingCheckpoint` 투영과 revision CAS store (`readCheckpoint`, `compareAndSetCheckpoint`). 새 Checkpoint 스키마를 만들지 않는다.
- **Writer**: #239 `runCodexRequest`와 writerLease. 새 잠금을 만들지 않는다.
- **완료 근거**: App Server `turn/completed` 또는 CLI Runner 결과. 완료 판정 자체는 `observeSource`의 신뢰된 소스가 한다.

## 상태 저장

- 위치: `<stateRoot>/f4-continue/` (`event-<sha256>.json`, `attempt-<taskId>.json`)
- 쓰기: `<file>.<pid>.<uuid>.tmp`에 쓴 뒤 rename.
- Checkpoint는 `checkpointStore`(RPL-120 store)가 저장한다. 이 모듈은 Checkpoint 파일을 직접 쓰지 않는다.

### Attempt 상태

| 상태 | 의미 |
|------|------|
| `STARTING` | createAttempt 후 runner 호출 전 (runner 결과 없음). 복구 필요 |
| `DISPATCHED` | runner가 결과(`runnerStatus`)를 돌려줌. completion 대기 |
| `COMPLETED` / `FAILED` | completion 확인 후 정리됨 |
| `BLOCKED` | Writer 잠금 등으로 runner가 막힘 |
| `UNKNOWN` | runner 결과가 유실되거나 불명확함. 복구 필요 |

### Event 상태

`RECEIVED` → `SAVING` (expectedRevision 기록) → `SAVED` → `CONTINUED` (`next = {taskId, attemptId}`).
`REJECTED_STALE`, `REJECTED_RECOVERY`, `STOPPED`는 종결 기록이다.

## 한계와 미검증 항목

- **실행 검증 없음**: 실제 Codex App Server 연동은 WSL 기기에서 미검증이다. 상태: NOT_RUN.
- **신뢰된 reader 필수**: `observeSource`에 신뢰된 Jira/GitHub reader를 주입해야 한다. 없으면 DONE을 확인할 수 없어 진행하지 않는다 (fail closed).
- **프로세스 간 원자성은 보장하지 않는다 (알려진 한계)**: 직렬화는 프로세스 안의 taskId별 promise chain만 한다. Attempt 쓰기는 읽기 → 비교 → rename 순서라, 두 orchestrator 프로세스가 같은 Attempt나 Checkpoint를 동시에 바꾸면 경쟁할 수 있다. 임시 파일명은 pid + randomUUID로 유일하므로 임시 파일 충돌은 없다. 다만 비교-교체 자체는 원자적이지 않으므로 단일 Main orchestrator를 전제한다. 추천 후속: RPL-95 atomic record provider로 옮긴다. `--execute` 경로는 아래 "--execute 1단계"의 실행 잠금으로 이 전제를 강제한다. 라이브러리를 직접 부르는 코드에는 적용되지 않는다.
- **Checkpoint 저장 응답 유실**: 저장 후 응답이 유실되면 재조회로 저장 여부를 확인한다 (처리 순서 7). 재조회도 실패하면 이벤트가 `SAVING`으로 남고, `resume()`이 저장 여부를 다시 판정한다. 저장 전 실패였다면 한 번 재저장한다.
- **dispatch 후 중단**: runner가 돌기 전에 죽으면 Attempt는 `STARTING`으로 남는다. `resume()`과 `dispatch()` 모두 `RECOVERY_REQUIRED`로 멈추고 runner를 다시 부르지 않는다. 사람이 실행 여부를 확인해야 한다.
- **runner 결과 기록 전 중단**: runner가 결과를 준 뒤 Attempt를 `DISPATCHED`로 기록하기 전에 죽으면 `STARTING`으로 남는다. 위와 같이 복구 필요로 멈춘다.
- **이벤트 기록 후 중단**: 이벤트가 `RECEIVED`이고 Attempt가 `DISPATCHED`(COMPLETED 쓰기 전 중단)이면 `resume()`이 `RECOVERY_REQUIRED`로 멈춘다. runner 결과를 알 수 없으므로 자동으로 이어 가지 않는다.
- **늦은 callback 거부**: `UNKNOWN` Attempt에 도착한 callback은 authoritative 결과로 인정하지 않고 `RECOVERY_REQUIRED`로 거부한다. 결과 유실 뒤 실제로 성공했는지는 사람이 확인해야 하며, 이를 callback으로 정하는 정책은 Owner 결정이 필요하다.
- **재dispatch 기준**: `FAILED`/`BLOCKED` Attempt의 재dispatch는 checkpoint row의 sourceRevision이 바뀐 새 READY 관측이 있을 때만 허용한다. 같은 관측으로는 재시도하지 않는다. 이 규칙은 단위 테스트(test 5)로 확인했다. 재dispatch 판정의 sourceRevision은 **저장된 Checkpoint row**에서만 읽으며, 호출자가 넘긴 사본의 row sourceRevision은 무시한다 (위조 revision으로 재실행 불가, 테스트 V1).
- **재관측 진입점 (RPL-240)**: 실패·차단된 업무를 다시 실행하려면 운영자가 `await engine.reobserve(taskId)`를 부른 뒤 기존 `dispatch()`를 따로 부른다. 입력은 `taskId`뿐이고, 주입된 `observeSource`의 전체 관측만 Checkpoint에 revision CAS로 저장한다. 실행하지 않고 Attempt도 바꾸지 않는다. `FAILED`/`BLOCKED`만 받으며 실행 중·완료·결과 불명 업무, 다른 업무의 실행·완료 저장이 끝나지 않은 경우, 장부 정지, 부분 관측, 이전과 같은 revision은 저장 없이 `STOPPED`다. READY가 아닌 새 관측은 오래된 READY가 실행되지 않도록 저장하되 `OBSERVED_NOT_READY`로 알린다. `REOBSERVED`는 실행 승인이 아니다. 순서 규칙, Owner 승인 gate, 반복 실패 정지는 `dispatch()`에서 그대로 적용되며, 승인 gate로 막힌 업무는 여전히 새 승인 revision이 있어야 한다. 한계: 호출자가 사람인지 확인하지 않으며, 실제 reader를 연결한 CLI는 없다. 메모리 revision만 쓰는 observer는 저장하지 못한 관측 뒤 다음 완료 처리에서 revision 충돌이 나므로 `readPriorRevision`에 저장된 revision을 연결해야 한다.
  - 관측이 해당 업무 행에 반영되지 않으면(예: 승인 범위 밖 `sourceUri`) 저장 없이 `OBSERVATION_NOT_APPLIED`로 멈춘다.
- **CLI completion 전달 누락**: `dispatch()`가 돌려준 CLI completion을 호출자가 `onCompletion()`에 넘기지 않으면 Attempt는 `DISPATCHED`로 남는다. 이 경우 `resume(completion)`으로 저장된 결과를 처리할 수 있고, runner는 다시 부르지 않는다.
- 위 규칙의 단위 검증은 `scripts/test-f4-auto-continue.mjs`(fake runner/source, 실제 ledger 파일)로 한다. 실제 App Server 연동은 여전히 NOT_RUN이다.

## 반복 실패 장부 연결 (RPL-534)

장부 계약은 [F4 Execution Capability](f4-execution-capability.md)의 "반복 실패 장부"를 따른다. 장부 API(`recordFailure`, `evaluateFailure`)와 판정 `decideTwoFailureStop`은 그대로 쓰고 새 판정기를 만들지 않는다. 이 절은 장부를 실행 경로 두 곳에 연결하는 규칙만 정한다.

- **기록 (Writer 실행 실패)**: `runCodexWriter`가 결과 `status: "FAILED"`를 돌려주기 직전에, `deps.failureLedger.record`가 주입된 경우에만 장부에 1건을 기록한다.
  - scope는 `writerLease.taskId`, source는 `writer`다.
  - invariant_key는 `writer:<결과 code 소문자>`다. 같은 code의 실패를 같은 원인으로 센다. 원인이 다른데 code가 같으면 과잉 정지가 날 수 있다(알려진 한계).
  - 성공(`SUCCEEDED`), `BLOCKED`, `INDETERMINATE`는 기록하지 않는다. 결과를 알 수 없는 실패를 "실패 횟수"로 세지 않기 위해서다.
  - 기록 결과는 결과 객체에 `ledgerKey`(기록한 key)와 `failureLedger`(판정 status·code·occurrences)로 붙는다.
  - 기록은 `await`하며, 결과가 `recorded === true`일 때만 기록된 것으로 본다(RPL-543).
  - 기록이 throw·reject하거나(예: scope 형식 거부, 장부 손상), 결과에 `recorded === true`가 없으면 결과를 `INDETERMINATE / FAILURE_LEDGER_WRITE_FAILED`(`retryAllowed: false`)로 바꾼다. 기록되지 않은 실패를 재시도 가능으로 두지 않는다(fail closed).
  - **App Server 완료 경로의 FAILED도 장부에 기록한다(RPL-543).** `f4-auto-continue`의 `onCompletion`이 App Server `FAILED` 완료를 받으면, Attempt를 `FAILED`로 바꾸기 전에 `deps.failureLedger.record({scope: taskId, source: "writer", invariantKey, strategy, headSha})`를 작업 잠금 안에서 `await`한다(주입된 경우에만).
    - invariant_key는 `appserver:<event.code 또는 failed>`를 소문자로 만들고 `INVARIANT_KEY_PATTERN`(`^[a-z0-9:_-]{1,128}$`)에 맞지 않는 문자는 `_`로 바꾼다.
    - `recorded === true`면 Attempt를 `FAILED`와 `invariantKey`로 저장한다. 그 뒤 재dispatch는 아래 "정지" 규칙을 그대로 따른다.
    - 기록이 throw하거나 `recorded === true`가 아니면 Attempt를 `UNKNOWN`(`needsRecovery`가 인식하는 복구 상태)으로 두고 `STOPPED / FAILURE_LEDGER_WRITE_FAILED`로 멈춘다. 같은 Attempt는 다시 보내지 않고 `resume`은 `RECOVERY_REQUIRED`로 멈춘다.
    - `deps.failureLedger`가 없으면 기존 동작(키 없는 `FAILED`)을 그대로 둔다. 이 경우 아래 "정지" 항목에 따라 `FAILURE_LEDGER_UNAVAILABLE`로 멈춘다.
    - 알려진 한계: `normalizeEvent`가 `event.code`를 버리므로 현재 실제 키는 항상 `appserver:failed`다. 같은 업무의 App Server 실패는 원인 종류와 무관하게 한 키로 센다(보수적으로 정지 쪽). 원인별 key 분리는 App Server 이벤트 계약에 `code`를 정하고 나서 후속으로 한다. 실제 App Server 연동 검증은 NOT_RUN이다.
- **정지 (자동 이어가기 전 확인)**: `deps.failureGate({taskId, invariantKey})`가 주입된 경우 다음 두 지점에서 장부를 읽는다.
  1. `continueFrom`: 다음 READY 업무를 dispatch하기 전. 그 업무의 Attempt가 `FAILED`일 때만 검사한다.
  2. `dispatchLocked`의 재dispatch 분기: 새 READY 관측으로 `FAILED` Attempt를 다시 시작하기 전.
  - 판정 `STOP` 또는 `CHECKPOINT`면 `STOPPED / FAILURE_LEDGER_STOP`으로 멈춘다. runner를 부르지 않는다. 자동 재시도 금지 원칙과 같다.
  - `ALLOW`(같은 원인 1회)면 기존 규칙을 그대로 따른다.
  - 장부 읽기가 throw하거나(`ledger_corrupt` 포함) `UNKNOWN`(key 없음), 그 밖의 판정이면 `STOPPED / FAILURE_LEDGER_UNAVAILABLE`로 멈춘다. 손상된 장부를 빈 장부로 보고 이어가지 않는다(fail closed).
  - `FAILED` Attempt에 `invariantKey`가 없으면(이 연결 이전 기록) 판정 불가이므로 같은 방식으로 멈춘다.
- **Attempt 기록**: runner가 `FAILED`를 돌려주면 Attempt에 `invariantKey`(결과의 `ledgerKey`가 있을 때만)를 함께 기록해 정지 판정이 key를 찾을 수 있게 한다. App Server `FAILED` 완료도 같은 방식으로 기록한다(위 항목).
- **기본값**: `deps.failureLedger`와 `deps.failureGate`가 모두 없으면 기존 동작과 같다. 운영에서 F4 자동 이어가기를 만드는 진입점은 현재 없다(테스트에서만 생성). Writer 실행 경로의 정지 게이트는 RPL-542에서 `scripts/cross-runtime-codex-run.mjs`에 연결했다. 장부 경로는 저장소 단위 anchor(main worktree)이며 계약은 `f4-execution-capability.md` "CLI gate"를 따른다.
- **범위 밖**: 승인 레벨 Owner Gate, 전역 설치, 훅 연결(Slice 3·4)은 포함하지 않는다.

## 막힌 업무 분리 (RPL-168)

완료 뒤 다음 READY 업무의 dispatch가 막히면(`WRITER_CONFLICT`, `RUNNER_BLOCKED`, `RESULT_UNKNOWN`, `RUNNER_FAILED`, `OWNER_APPROVAL_*`) 전체를 멈추지 않고 그 업무만 막힌 것으로 본다.

- 막힌 업무의 Attempt는 `BLOCKED`/`UNKNOWN`/`FAILED`로 남고, 자동 체인은 그 업무를 다시 dispatch하지 않는다. `RESULT_UNKNOWN`도 자동 재시도하지 않는다.
- 다음 후보는 승인 범위 안의 `READY` 업무 중에서 고른다. 위 `dispatch(taskId)`의 의존성 규칙을 똑같이 적용한다. 순서상 다음 업무가 의존성으로 거부된 경우에도 이 절차로 다음 후보를 고른다. 거부된 업무는 Attempt가 없으므로 선행 업무가 `DONE`이 된 뒤 같은 체인에서 실행될 수 있다.
  - `dependsOn`이 없거나 형식이 잘못된 업무 → `DEPENDENCY_UNKNOWN`으로 건너뛰고 실행하지 않는다 (의존 관계가 확인되지 않으면 독립으로 보지 않는다).
  - `dependsOn`에 아직 `DONE`이 아닌 업무가 있으면 → `DEPENDS_ON_UNFINISHED`로 건너뛴다 (막힌 업무에 의존하는 업무도 여기 해당한다).
  - 관측(source)에서 `READY`가 아니면 → `NOT_READY_IN_SOURCE`로 건너뛴다.
- 후보가 없으면 `stopCode: "NO_INDEPENDENT_READY"`로 멈추고, `blocked`(막힌 업무 목록)와 `skipped`(건너뛴 업무와 사유)를 반환한다. `dispatched`는 기존 호출자 호환을 위해 처음 막힌 결과를 그대로 담는다.
- `dependsOn`은 승인 범위(`approvedScope.items[]`)의 필드이며 이 모듈만 읽는다. 없는 업무는 실행하지 않는다. Checkpoint 투영에는 전달하지 않는다 (RPL-120 스키마 불변).
- 장부 정지 규칙(RPL-534)은 그대로다. 첫 후보가 `FAILED`였던 Attempt이면 `FAILURE_LEDGER_*` 판정을 먼저 받는다. 이 판정이 `ALLOW`여도 `FAILED` 업무는 재실행하지 않는다.
- 명시 `dispatch()`(Owner/운영자)의 재dispatch 규칙(새 READY 관측 필요)은 바꾸지 않는다. 자동 체인만 막힌 업무를 건너뛴다.

한계:

- **Checkpoint 행 상태는 `READY`로 남는다.** `BLOCKED` 기록은 Attempt 장부(`attempt-<taskId>.json`의 `state`, `code`)에만 있다. Checkpoint 행의 `status`는 신뢰된 source 관측으로만 바뀌므로, 이 모듈이 직접 `BLOCKED`로 바꾸지 않는다. 행 상태를 BLOCKED로 남기는 것은 Owner 결정 사항이다.
- 막힌 업무에 대한 approval 재관측이나 Writer lock 해제는 자동으로 일어나지 않는다.
- 명시 `dispatch()`는 Checkpoint의 `nextReadyId`만 받는다. 그 업무가 뒤에 적힌 업무에 의존하면 둘 다 명시로 시작할 수 없다. 승인 범위의 업무는 선행 업무부터 적는다.
- 독립성은 `dependsOn`으로만 판정한다. 명시되지 않은 파일 충돌·공유 worktree는 판정하지 않는다. 같은 worktree에 두 업무를 동시에 두지 않는 것은 #239 Writer lock이 막는다.
- 실제 App Server·Codex 연동에서의 동작은 검증하지 않았다 (NOT_RUN).

## --execute 1단계 (RPL-168)

`node scripts/f4-e2e-driver.mjs --execute --input <파일>`은 입력에 `execution` 블록이 있을 때 실제 Checkpoint 저장소, Jira·GitHub 읽기, Codex Runner, 실패 장부를 이 엔진에 연결한다(`scripts/lib/f4-execute-wiring.mjs`). 블록이 없으면 `EXECUTE_WIRING_REQUIRED`로 끝난다.

**한 번 호출에 업무는 최대 1건이다.** Codex가 끝나면 `TASK_FINISHED`로 돌아온다. 그 업무는 아직 DONE이 아니다. 다음 호출이 "Jira 완료 + PR 병합 + 체크 전부 success"를 읽었을 때 DONE으로 저장하고, 다음 업무를 고른다. 호출 사이에 Owner가 새 HEAD로 다음 업무를 승인한다.

`execution` 필드:

| 필드 | 뜻 |
|---|---|
| `worktreePath` | Writer 작업 폴더. 모든 업무가 같은 폴더를 쓴다 |
| `stateBinding` | 상태 폴더 고정값. 첫 호출이 `STATE_BINDING_REQUIRED`와 `observedStateBinding`을 돌려주면 운영자가 한 번 복사한다 |
| `jira` | `cloudId`, `ownerAccountId`, `approvalLine`(Owner 댓글의 본문 문단에서 한 줄 전체가 같아야 승인으로 읽는 문구. 인용·코드·목록·취소선·멘션이 든 줄은 승인으로 읽지 않음) |
| `github` | `repository`, `base`(이 브랜치로 병합된 PR만 완료 근거) |
| `codex` | `configuredExecutablePath`, `model`, `effort`, `modelMode?`(`standard`\|`fast`, 생략하면 `standard`), `timeoutMs`, `usageCeilingPercent`, `writerCommit?` |
| `tasks.<id>` | `branch`(업무마다 다름), `promptFile` |

- **모델 모드 (RPL-120)**: `modelMode`는 모델 정책의 mode다. 실행기는 요청한 모드 그대로 정책에 묻고, 거부되면(`MODE_DISABLED`) 다른 모드로 바꾸지 않는다. 다른 값은 `EXECUTION_CODEX_INVALID`다.
  - 새 실행은 항상 `--service-tier`를 붙인다(`standard`는 `default`, `fast`는 `fast`). 사용자 `config.toml`의 `service_tier`가 모드를 바꾸지 못한다. 이 옵션은 codex-cli 0.180.0에서 확인했다. 옵션이 없는 옛 버전은 실행이 실패한다.
  - 재개(`codex exec resume`)는 이 옵션을 받지 않고 대화에 저장된 tier를 이어 쓴다. 저장된 tier가 요청과 다르면 `RESUME_MODE_MISMATCH`, 저장 기록이 없는데 `fast`를 요청하면 `RESUME_MODE_UNKNOWN`으로 시작 전에 멈춘다.
  - 실행 뒤 rollout에 저장된 tier가 요청과 다르면 `MODE_MISMATCH`(INDETERMINATE)다. 결과의 `effective.selectedMode`는 대화가 고른 tier이고 기록이 없으면 `UNKNOWN`이다. 서버가 실제로 적용한 tier는 Codex 기록에 없어 `effectiveMode`는 항상 `UNKNOWN`이다.
  - 목표 승인에서는 `approved_scope.runtime.modelMode`가 입력과 같아야 한다(`GOAL_RUNTIME_CHANGED`). 둘 다 생략하면 `standard`이고 기존 승인 해시가 그대로다. 건별 승인은 모델·강도와 마찬가지로 모드를 담지 않으며, 정책 검사만 적용된다.
- **Jira 인증**: 환경 변수 `F4_JIRA_READ_EMAIL`, `F4_JIRA_READ_TOKEN`만 읽는다. 읽기 범위 토큰(`read:jira-work`)을 쓴다. 요청은 `api.atlassian.com`에 GET만 보내고 리다이렉트를 따르지 않는다. 토큰은 Codex 환경, 증거, 상태 파일에 넣지 않는다. GitHub는 운영자의 `gh` 로그인으로 GET만 한다.
- **실행 잠금**: 같은 저장소·작업 폴더·상태 폴더에서는 한 프로세스만 진행한다. 같은 로컬 저장소에 잠금을 하나 더 두어, 작업 폴더나 상태 폴더가 달라도 `--execute` Writer는 동시에 하나다(RPL-229). 겹치면 `EXECUTE_ALREADY_RUNNING`이다. 같은 호스트의 죽은 프로세스가 남긴 잠금은 이어받는다. 그래서 다른 `--execute` 호출이 선행 업무의 DONE을 바꾸는 동안 다음 Writer가 시작되는 일이 없다.
- **DONE 불변**: 저장된 DONE이 출처에서 DONE이 아니게 되면 `DONE_REGRESSED`로 멈추고 Checkpoint를 바꾸지 않는다.
- **재개**: 상태 폴더의 경로·inode·생성 시각, 저장소, 작업 폴더가 `stateBinding`과 같을 때만 이어 간다. 다르면 `STATE_BINDING_MISMATCH`다. 폴더는 그대로인데 내용만 지워진 경우는 이 값으로 알 수 없다. 그래서 업무별 마지막 실행 번호를 상태 폴더 밖(실패 장부와 같은 위치)에도 남기고, 그 번호의 Attempt가 없거나 다르면 `ATTEMPT_RECORD_DAMAGED`로 멈춘다. 이 이력이 상태 폴더 안에 놓이는 설정은 `STATE_ROOT_HOLDS_RUN_HISTORY`로 거부한다. 같은 목표를 처음부터 다시 하려면 새 `objectiveId`와 빈 상태 폴더(새 `stateBinding`)를 함께 쓴다. `STARTING`·`UNKNOWN` Attempt는 `RECOVERY_REQUIRED`, 읽을 수 없는 Attempt는 `ATTEMPT_RECORD_DAMAGED`로 멈춘다.
- **재시도**: FAILED·BLOCKED 업무는 `--retry <taskId>`로 요청할 때만 다시 실행한다. 새 관찰(승인 거부였으면 다른 승인 revision)과 실패 장부의 허용이 함께 필요하다.
- **쓰기 분리**: 입력 파일, 프롬프트, 상태, 증거가 작업 폴더나 임시 폴더 안에 있으면 `EXECUTION_PATH_WRITABLE_BY_WRITER`로 시작하지 않는다. Codex `workspace-write`가 그 두 곳에 쓸 수 있어서다.
- **종료 코드**: `PLANNED`, `TASK_FINISHED`, `EXECUTION_VERIFIED`, `GOAL_DONE`, `CONTINUED`만 0이고 나머지는 2다.

1단계의 한계:

- 실제 Codex와 실제 Jira 토큰으로는 실행하지 않았다(NOT_RUN). 테스트는 `scripts/fake-codex.mjs`와 가짜 Jira·GitHub 응답을 쓴다.
- `RECOVERY_REQUIRED`를 푸는 명령은 없다. 사람이 확인해야 한다.
- 출처는 호출마다 한 번 읽는다. 읽은 뒤 Codex 시작 전에 Jira·GitHub가 바뀌면 다음 호출에서 드러난다. 승인 기록과 HEAD는 시작 직전에 다시 읽는다.
- 체크 결과가 `skipped`·`neutral`인 PR은 완료로 보지 않는다(기존 observer 기준).
- 실패하거나 막힌 업무를 두고 뒤의 독립 업무로 넘어가지 않는다.
- 사용자 Codex 설정이 샌드박스 쓰기 범위를 넓혀 두었으면 위 쓰기 분리 검사가 그 폴더를 알지 못한다.
- 프로세스 번호가 재사용되거나 호스트 이름이 바뀌면(컨테이너 재생성 등) 죽은 실행의 잠금이 풀리지 않는다. 실행하지 않는 쪽으로 멈추며, 결과의 `holder`가 가리키는 실행이 없는지 사람이 확인해야 한다. 푸는 명령은 없다.
- 작업 폴더의 현재 브랜치가 `tasks.<id>.branch`와 같은지 확인하지 않는다. 운영자가 다음 업무를 승인하기 전에 맞춘다.
- 상태 폴더와 실행 이력을 함께 지우면 이전 실행을 알 수 없다.

## 목표 단위 승인 (RPL-229)

Owner가 목표 하나를 한 번 승인하면, 그 안의 **서로 무관한** 업무를 차례로 실행한다. 업무마다 다시 승인받는 일을 줄이기 위한 것이다. 입력 파일에 `approvals` 대신 `goalApproval`을 넣고 `--execute`로 실행한다. 판단은 `scripts/lib/f4-goal-approval.mjs`에 모여 있다.

**지금은 실제로 쓸 수 없다.** Owner 신원을 확인해 주는 Host 연결(`deps.verifyOwnerApproval`)이 아직 없다. CLI는 이 연결을 넘기지 않으므로 항상 `OWNER_IDENTITY_UNVERIFIED`로 멈춘다.

바뀌지 않는 것:

- DONE은 여전히 Jira 완료 + PR 병합 + CI 성공이다.
- 건별 승인(1단계)의 승인 규칙과 Checkpoint 상태값은 그대로다.

### 승인 기록

필드 이름은 Foundation `execution-policy-contract`(draft)를 따른다. 정의되지 않은 필드가 있거나 빠진 필드가 있으면 거부한다.

| 필드 | 내용 |
|---|---|
| `approval_schema_version`, `approval_type`, `approval_status` | `f4-goal-approval/v1`, `execution_scope`, `active` |
| `approval_ref`, `approval_artifact_version` | 승인 번호와 버전 |
| `approved_by`, `approved_at`, `expires_at` | 승인자, 승인 시각, 만료 시각(UTC) |
| `approved_actions` | 정확히 `action.files.modify`, `action.git.commit`. push·merge·배포는 넣을 수 없다 |
| `approved_scope` | 목표와 범위 버전, 업무 번호·Jira·의존 관계의 해시(`items_sha256`), 저장소, Codex 실행 조건, 사용자 설정 해시(`environment_sha256`), 한도(`limits`), 업무 목록(`tasks`) |
| `tasks[]` | 업무 번호, 작업 폴더, 브랜치, 시작 커밋, 허용 경로, 프롬프트 해시, `independent_of`(무관하다고 Owner가 밝힌 업무) |
| `limits` | `max_runs`, `max_total_tokens`(없으면 `null`), `max_concurrent_writers`(항상 1) |

### Owner 신원

- 승인 기록은 주장일 뿐이다. Host가 "인증된 Owner가 정확히 이 내용을 승인했고 지금도 유효하다"고 답해야 효력이 생긴다.
- Host에는 승인 번호, 버전, 내용 해시, 목표, 범위 버전, 승인자, 만료를 넘긴다. 답은 `verified: true`, `status: "active"`, 인증된 `owner_id`와 같은 값들을 담아야 한다. 하나라도 다르거나 오류가 나면 거부한다.
- Host는 요청 값을 그대로 돌려주면 안 된다. 자신이 보관한 승인과 대조해야 한다. 이것은 Host 구현의 책임이며 F4가 확인할 수 없다.
- 승인은 시작할 때, Writer 시작 직전, 커밋 직전, 실행 뒤에 다시 확인한다.
- Jira 댓글은 읽지 않는다. F4는 신원 확인 기능을 직접 만들지 않는다.

### 실행 확인 (`EXECUTION_VERIFIED`)

승인된 실행기가 시작 커밋 위에 커밋 하나를 만들었고, 바뀐 파일이 모두 허용 경로 안이며 보호 파일이 아니라는 뜻이다. 업무 완료가 아니다. `<stateRoot>/f4-goals/<승인 해시>/`에만 기록하고 Checkpoint에는 넣지 않는다.

### 다음 업무를 시작하는 조건

이 승인으로 앞서 실행한 **모든** 업무에 대해 아래를 확인한다. 하나라도 확인하지 못하면 멈춘다. 업무마다 작업 폴더가 따로이고 시작 커밋이 승인 때 고정되므로, 앞 업무의 미병합 코드는 다음 업무에 들어가지 않는다.

| 확인 | 멈춤 코드 |
|---|---|
| 서로 `dependsOn`에 없고, Owner가 `independent_of`에 적었다 | `INDEPENDENCE_UNKNOWN` |
| 허용 경로와 실제 변경 파일이 겹치지 않는다 | `PATHS_OVERLAP` |
| 앞 업무가 의존성·빌드·설정·지침 파일을 바꾸지 않았다 | `SHARED_FILES_CHANGED` |
| 두 작업 폴더가 승인된 브랜치에 있고 다른 커밋이 없다 | `GOAL_BRANCH_MISMATCH`, `FOREIGN_COMMIT` |
| 프롬프트, 모델 정책, Codex 설정·실행 파일이 승인 때와 같다 | `GOAL_PROMPT_CHANGED`, `GOAL_RUNTIME_CHANGED` |
| 확인되지 않은 채 끝난 실행이 목표 안에 없다(승인 버전과 관계없음. 그 업무가 DONE이면 예외) | `PRIOR_RUN_UNPROVEN` |
| 실행 횟수, 토큰, 남은 시간이 한도 안이다 | `BUDGET_EXCEEDED`, `BUDGET_UNKNOWN`, `GOAL_TIME_INSUFFICIENT` |

- `dependsOn`이 있는 업무는 목표 승인으로 실행하지 않는다. 시작 커밋에 선행 결과가 없기 때문이다. 건별 승인을 쓴다.
- 보호 파일이 범위에 있으면 목표 전체를 시작하지 않는다(`GOAL_PROTECTED_PATH`). 실행 중 새로 생기면 커밋하지 않는다.
- 시작한 실행이 확인되지 않으면 그 승인은 끝난다(`GOAL_HALTED`). 자동 재시도는 없다. 새 승인 버전으로도 같은 업무를 다시 실행하지 않는다. 사람이 확인한 뒤 건별 승인과 `--retry`를 쓴다.

### 한계

- 실제 Codex, Jira 토큰, Host로는 실행하지 않았다(NOT_RUN). Codex에 넘기는 쓰기 제한 설정의 실제 효과도 확인하지 않았다.
- "의미상 무관함"은 코드로 증명할 수 없다. Owner가 `independent_of`로 밝힌 것을 믿고, 코드는 파일·커밋·환경 겹침만 확인한다.
- 공용 파일 판정은 파일 이름 목록이다. 목록에 없는 공용 파일은 Owner의 `independent_of`에 달려 있다.
- 토큰 수는 실행 뒤에야 알 수 있어 마지막 한 번은 한도를 넘을 수 있다.
- 실행 중 다른 사람이 허용 경로 안의 파일을 저장만 하고 커밋하지 않으면 Codex의 변경과 구분하지 못한다.
- 같은 컴퓨터 계정의 다른 프로그램은 로컬 기록을 바꿀 수 있다.
- 건별 승인(1단계)에는 아직 Host 신원 확인이 없다.
- 실행 잠금은 로컬 저장소와 사용자 상태 폴더(`XDG_STATE_HOME`) 단위다. 같은 GitHub 저장소의 다른 복제본에서 따로 실행하거나 `cross-runtime-codex-run.mjs`를 직접 실행하는 것은 막지 못한다.
- `environment_sha256`은 모델 정책, 실행 가능 목록, `CODEX_HOME`의 `config.toml`·`AGENTS.md`·`AGENTS.override.md`, Codex 실행 파일의 경로·크기·수정 시각만 본다. 시스템 설정과 그 밖의 파일은 보지 않는다.
- Host 응답에는 시간 제한이 없다. Host가 답하지 않으면 실행하지 않은 채 기다린다.
- 승인이 만료되었거나 업무 폴더를 지운 뒤에는 목표 모드로 DONE을 기록할 수 없다. 모든 업무가 병합된 뒤라면 `goalApproval`을 빼고 `approvals: []`로 한 번 실행한다.

## RPL-164 대응 관계

[RPL-164](https://ranikunlabs.atlassian.net/browse/RPL-164)의 목표는 승인된 Goal의 사전 점검, 다음 업무 실행, 최종 보고를 사용자가 매번 다시 요청하지 않아도 이어지게 하는 것입니다. 이 문서가 다루는 범위는 그중 F3·F4의 "완료 뒤 다음 승인 READY 선택"입니다.

| RPL-164 항목 | 이 PR(RPL-168) | 상태 |
|---|---|---|
| 사전 점검 1회 (F2·F5, Prompt Preflight #217) | 연결하지 않음 | 남은 범위 |
| 일반 질문·인용·에이전트 반환에는 실행하지 않음 | 처리하는 입력은 완료 이벤트(app-server, cli-runner)뿐 | 부분 |
| 기존 실행기·승인·체크포인트 재사용 | RPL-120 Checkpoint와 CAS, #239 Runner·Writer 잠금 재사용 | 충족(대역 시험) |
| 완료 뒤 다음 승인 READY 선택 | `onCompletion` → `advance` → `dispatch` | 충족(대역 시험) |
| 막힌 작업을 분리하고 독립 작업 계속 | 막힌 업무는 Attempt에 BLOCKED/UNKNOWN으로 남기고 재실행하지 않는다. `dependsOn`으로 독립이 명시된 READY만 dispatch (아래 "막힌 업무 분리" 절) | 충족(대역 시험) |
| 테스트·독립 검수·인수/병합·기록 확인 | 하지 않음. merge 금지는 유지 | 남은 범위 |
| 중요 차단 즉시 전달, 최종 F1 1회 (F1·F6) | 차단은 STOPPED 결과로 반환만 함. F1 취합 연결 없음 | 남은 범위 |
| 별도 실행기·Coordinator 추가 금지 | 추가 없음 | 충족 |
| 실제 환경 승인 Goal 한 건 관측 | 실제 Codex App Server에서 확인 안 함 | NOT_RUN(WSL 기기 필요) |

## 전역 Codex 지침 사전 검사 (RPL-120)

Codex 자식 프로세스를 띄우기 전에 전역 공통 지침(`AGENTS.override.md`가 내용이 있으면 그 파일, 없으면 `AGENTS.md`)을 검사한다. 검사 폴더는 자식이 받는 환경의 `CODEX_HOME`, 없으면 `HOME/.codex`다. 읽기 전용·Writer·RESUME 모두 같은 검사를 지난다.

- `INSTRUCTIONS_MISSING`: 파일이 없거나, 일반 파일이 아니거나, 읽을 수 없거나, 비어 있다.
- `INSTRUCTIONS_INCOMPLETE`: UTF-8이 아니거나, 1 MiB를 넘거나, 필수 절이나 필수 줄이 없거나 본문이 비었거나, 하네스 원본의 앞부분만 있다. `missing`에 빠진 절 이름이나 줄 접두사가 들어간다.
- `INSTRUCTIONS_CHANGED`: exec 실행 직전 동기 재검사에서 파일 이름이나 해시가 달랐다. 자식 프로세스는 exec로 시작하지 않는다.
- 결과에 `instructions`(파일 이름, sha256, 원본과 같은지)가 붙는다. 실패는 자식을 띄우기 전이라 자식 프로세스가 0개다.
- 필수 절 목록(`REQUIRED_INSTRUCTION_SECTIONS`)과 필수 줄 접두사는 `scripts/lib/codex-instruction-check.mjs`에 한 곳만 있다. `scripts/test-codex-agents-size.mjs`의 MUST_KEEP과 맞는지 계약 시험(`scripts/test-codex-instruction-check.mjs`)이 확인한다.
- 해결: 전역 지침을 설치한다(`make install-shared`). 사용자 파일을 쓴다면 필수 절과 줄을 모두 넣는다.
- 한계: 이 검사는 지침 파일이 준비됐음만 확인한다. Codex가 실제로 로딩했는지는 증명하지 않는다. 끄는 환경 변수나 요청 옵션은 없다.
- 폴더 규칙: `CODEX_HOME`은 절대 경로여야 한다. 상대 경로나 절대가 아닌 `HOME`이면 `INSTRUCTIONS_MISSING`으로 거부한다. Windows에서는 `HOME`을 보지 않고 OS 홈을 쓴다. 정해진 폴더는 검사·자식 실행·rollout 읽기에 같이 쓰이고 자식 환경의 `CODEX_HOME`으로 전달된다.
- 빈 파일 판정: ASCII 공백만 빈 것으로 본다. BOM·NBSP·전각 공백만 든 override는 빈 파일이 아니므로 AGENTS.md로 넘어가지 않고 거부된다.
- 펜스 규칙: 닫는 줄은 여는 줄과 같은 문자, 같거나 더 긴 길이, 뒤에 글자 없음일 때만 인정한다. 필수 절·줄 검사는 펜스 밖 줄만 본다. CRLF는 비교 전에 LF로 맞춘다.
- 알려진 한계: HTML 주석(`<!-- -->`)은 해석하지 않아, 주석 안에 든 제목·필수 줄도 있는 것으로 센다. 옛 버전의 마지막 절이 중간에서 잘린 경우는 하네스 원본의 앞부분과 일치하지 않으면 잡지 못한다.
- 직접 실행 경로: `scripts/codex-app-server-f1.mjs`를 직접 실행하면 이 검사를 지나지 않는다.
- 검사: `node scripts/test-codex-instruction-check.mjs`.

## 상태 목록 (RPL-120)

`scripts/f4-status.mjs`는 F4 업무가 지금 멈춰 있는 이유를 읽기 전용으로 보여준다. 저장된 체크포인트, Attempt 파일, 저장소별 실행 이력, 입력 파일만 읽고 아무것도 쓰지 않는다. 잠금·폴더 생성·권한 변경·네트워크를 쓰지 않는다. 자식 프로세스는 작업 폴더 경로를 읽을 수 있을 때만 `git rev-parse` 두 번(저장소 공통 경로 1회, HEAD 1회)이고, 그 밖에는 없다.
엔진과 같은 판단은 `scripts/lib/f4-execute-wiring.mjs`의 공유 함수를 두 쪽이 함께 쓴다(입력 검사 `loadConfig`, Checkpoint의 dependsOn 형식 규칙, 업무 ID 규칙, Owner 승인 선택, 실행 기록 손상 판정, 복구 필요 판정, 다음 업무 선택). 입력 검사는 네트워크·잠금·쓰기가 없어 상태 목록도 그대로 호출한다. 드라이버(`f4-e2e-driver.mjs`)와 자동 연속 모듈(`f4-auto-continue.mjs`)의 업무 ID 규칙은 보호 파일이라 그대로 두고, 같은 규칙인지 테스트가 확인한다.
아직 복사해 둔 규칙과 이유: 선행 업무 판정(엔진의 `dependencyBlock`은 내보내져 있지 않은 보호 파일 안에 있다), 승인 HEAD·작업 폴더 비교(엔진의 `checkOwnerApproval`도 같은 이유), objectiveId 형식(드라이버와 같은 값을 쓰고 테스트가 확인하지는 않는다), 파일 이름과 실행 이력 스키마(엔진 저장 모듈은 잠금을 잡고 쓰므로 읽기 전용 도구가 부를 수 없다). 파일 이름은 드리프트 테스트가 묶는다.
이 도구는 목표 범위 변경(scopeRevision·owner·업무 제거), 승인 기록의 scope 형식, 목표 정의 형식(source, scopeRevision, 업무 항목 키)을 확인하지 않는다. 이 항목들은 준비됨으로 보일 수 있고, 그때도 엔진은 같은 검사로 멈춘다. 엔진은 목표 범위 변경을 체크포인트와 비교하고, Runner는 승인 scope 형식을 검사하지만, 이 도구는 그 검사를 옮기지 않았다. 엔진의 승인 게이트(`f4-auto-continue.mjs`의 `checkOwnerApproval`)는 내보내져 있지 않고 보호 파일이라 고치지 않았다. `runDir`은 입력 파일의 값만 읽고 실제 폴더 상태는 확인하지 않는다. 출력의 `notChecked` 문구도 같은 내용이다.

```
node scripts/f4-status.mjs --input <입력 파일> --state-root <상태 폴더> [--json]
```

- 입력 파일은 `f4-e2e-driver.mjs --execute`가 읽는 파일과 같다.
- 업무마다 한 줄이다. 분류는 `완료`, `결과 대기`, `Owner 대기`, `사람 확인 필요`, `중단`, `선행 대기`, `준비 안 됨`, `확인 안 됨`, `준비됨` 중 하나다.
- 체크포인트 파일이 없으면 `checkpoint: missing`으로 보인다. 그래도 실행 기록(Attempt)이 있는 업무는 그 기록대로 판정한다. 기록이 없는 업무만 `준비 안 됨`(`NOT_OBSERVED`)이다.
- 체크포인트 파일이 있는데 읽을 수 없거나 권한이 넓으면 빈 목록으로 보이지 않고 `CHECKPOINT_UNREADABLE`(종료 코드 2)로 멈춘다.
- `확인 안 됨`(`UNVERIFIED`)은 기록만으로 "준비됨"이라고 말할 수 없을 때다. 엔진이 멈추는지 확인할 수 없으면 준비됨으로 보지 않는다.
  - `WORKTREE_HEAD_UNREADABLE`: 작업 폴더 HEAD를 읽을 수 없다.
  - `RUN_HISTORY_UNREADABLE`: 저장소별 실행 이력을 읽을 수 없다.
  - `BLOCKED_BY_OTHER_TASK`: 다른 업무에 실행 기록(Attempt 파일 또는 실행 이력)이 있어 엔진이 그 업무에서 먼저 멈출 수 있다. 완료된 업무라도 기록이 손상되었거나, 이력과 맞지 않거나, 시작(STARTING) 상태이거나, 복구가 필요한 기록(UNKNOWN, 결과 없는 DISPATCHED)이면 같다. 엔진은 완료된 업무의 기록도 먼저 읽기 때문이다. 사유에 그 업무 ID가 나온다.
  - 입력 검사(`loadConfig`)가 내는 코드(`NOT_READY`): 예를 들어 `EXECUTION_TASK_INVALID`, `JIRA_KEY_INVALID`, `PROMPT_UNREADABLE`, `EXECUTION_PATH_WRITABLE_BY_WRITER`(프롬프트나 상태가 작업 폴더·임시 폴더 안에 있음). 엔진은 이 검사에서 실행 전에 멈추므로, 이름이 나온 업무(없으면 전체)가 거부되고 같은 저장소의 다른 준비 업무는 `BLOCKED_BY_OTHER_TASK`다. 검사 자체를 못 하면 `INPUT_CHECK_UNAVAILABLE`로 전체를 준비 안 됨으로 본다.
  - `INVALID_CHECKPOINT_INPUT`: 업무의 `dependsOn` 키가 있는데 비어 있지 않은 문자열의 배열이 아니면(null, 문자열, `[1]`, `[""]`) 엔진은 순서와 무관하게 전체를 이 코드로 멈춘다. 그래서 준비 행은 모두 `확인 안 됨`이다. `dependsOn` 키가 아예 없는 것은 이 경우가 아니다(선행 업무가 없는 것으로 읽히고, 엔진이 그 업무에서 DEPENDENCY_UNKNOWN으로 멈춘다).
  - `NEXT_TASK_UNKNOWN`: 다음 업무를 고를 수 없는 드문 경우를 이 도구가 확정할 수 없다.
  - `AFTER_OTHER_TASK`: 저장된 체크포인트 순서로 처음 고를 수 있는 업무(준비됨 또는 승인 대기)가 엔진의 다음 순서를 차지한다. 그 뒤의 준비 업무는 준비됨이 아니다. 출력 줄은 입력 순서를 따르지만, 순서 판단은 체크포인트 순서를 따른다.
  - `WAITING_REASON_NOT_RECORDED`: `WAITING` 행인데, Owner 승인 댓글·PR·CI 중 무엇을 기다리는지 기록에 없다. `Owner 대기`로 추측하지 않는다.
- Owner 승인은 업무마다 정확히 하나여야 하고, 같은 작업 폴더·같은 HEAD에 대한 것이어야 `준비됨`이다. 아니면 `OWNER_APPROVAL_AMBIGUOUS`, `OWNER_APPROVAL_OTHER_WORKTREE`, `OWNER_APPROVAL_STALE`로 `Owner 대기`다.
- 실행 이력은 일반 사용자 상태 폴더의 저장소별 파일이다. `--state-root`로 바꾸지 않는다. Attempt 파일에는 저장소 정보가 없으므로, 이 저장소의 이력이 확인하지 않는 Attempt는 이 저장소 결과로 보지 않는다. 완료 등 끝난 기록은 `ATTEMPT_RECORD_DAMAGED`로 두고, 시작 기록(`STARTING`)은 `RUNNING_OR_INTERRUPTED`로 두며 사유에 다른 저장소 기록일 수 있다고 적는다.
- 저장된 기록 기준이다. 확인하지 않는 것: 실패 장부(failure ledger), 상태 폴더 바인딩(State Binding), Jira, GitHub의 현재 상태. 출력은 실행 승인이 아니다.
- 검사: `make test-f4-status`.
