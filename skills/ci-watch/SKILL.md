---
name: ci-watch
description: Use right after a git push or PR creation starts CI, or when the hook notice "CI가 시작됐을 수 있습니다. ci-watch 스킬로 백그라운드 대기" appears — start `oh-my-ai pr-finish` in the background to wait for CI on the exact HEAD SHA and, only when merge rules are already met, finish with a SHA-pinned rebase merge. Execution aid only; it never decides merge permission.
metadata:
  source: born-here
  summary: push·PR 생성 뒤 CI 완료를 백그라운드로 기다리고, 이미 병합 조건을 충족한 PR만 검수 SHA에 고정해 마무리하는 절차
---

# ci-watch — CI 대기와 마무리

목표: push나 PR 생성 뒤 CI를 사람이 지켜보지 않아도, AI가 백그라운드로 기다렸다가 결과에 맞게 마무리한다.
역할 분리: hook은 알림만, 이 스킬은 절차, `oh-my-ai pr-finish`는 실행이다. 병합 "허용 여부"는 이 스킬이 정하지 않는다.

## 언제
- `git push` 또는 PR 생성 직후.
- hook 안내(`CI가 시작됐을 수 있습니다…`)가 보일 때. 안내는 추정이므로 PR이 없거나 CI가 없는 브랜치면 건너뛴다.

## GitHub 조회 순서 (RPL-685)
- 코드·변경분·커밋은 로컬 Git, PR·CI는 `gh api` REST GET으로 읽는다.
- GraphQL은 REST로 할 수 없는 작업(예: Draft 해제, 검수 대화 닫기)에만 쓴다. `gh pr`·`gh issue`·`gh repo view`는 내부에서 GraphQL을 쓸 수 있으니 조회에 기본으로 쓰지 않는다.
- 같은 HEAD에서 이미 확인한 결과는 다시 조회하지 않는다. `pr-finish`가 기다리는 PR에 별도 반복 조회를 만들지 않는다. 단, 병합 직전 HEAD·체크 재확인은 생략하지 않는다.

## 실행
1. 대상 확인: `<owner/repo>`, PR 번호, HEAD 전체 SHA(40자리 소문자 hex, `git rev-parse HEAD`).
2. 백그라운드로 실행한다(Bash `run_in_background`). 세션을 막지 않는다.
   - 대기만: `oh-my-ai pr-finish --repo <o/r> --pr <n> --sha <sha> --dry-run`
   - 병합까지: `oh-my-ai pr-finish --repo <o/r> --pr <n> --sha <sha>`
   - CI 확인 간격(RPL-522): 기본은 5·5·3·2·1분 일정이고, 일정을 다 쓰면 2분 간격으로 반복한다. 조회는 약 3~5회다. `--schedule 5,5,3,2,1`로 바꾸고, 고정 간격이 필요하면 `--interval-sec 30`을 쓴다(둘은 함께 쓸 수 없다). 상한은 `--timeout-min`(기본 25분)이다.
3. 병합까지 쓰는 경우는 아래 둘 중 하나가 이미 있을 때만이다. 하나라도 불확실하면 `--dry-run`이다.
   - `보고만 하는 병합` 대상이다. required 저장소면 같은 SHA의 검수 기록(Review: MERGE_READY, Writer·Reviewer 분리)도 있다. advisory 저장소는 검수 기록을 요구하지 않는다(RPL-401).
   - Owner 확인 대상 변경에 대해 Owner가 직접 병합을 승인했다.
4. 병합까지 쓰는 경우 3번과 별개로, 아래를 모두 충족해야 한다(3번의 선택지가 아니라 항상 적용된다).
   - 보호 규칙 파일(정본 스냅샷, 승인 검사 스크립트·워크플로, 계약 테스트)을 바꾼 PR은 병합 직전 Owner 승인 재평가(rules-snapshot 승인 검사)를 통과한 뒤에만 실제 병합한다.
   - 필수 체크와 저장소 규칙을 검수한 같은 HEAD에서 충족해야 한다.

## 종료 코드별 행동
| 코드 | 의미 | 행동 |
|---|---|---|
| 0 | 완료(dry-run이면 CI 통과, 아니면 병합까지) | 결과 보고. Jira 코멘트·전이는 Main이 MCP로 한다 |
| 11 | check_failed | 실패 job 로그 요약을 만들어 같은 Writer에게 보낸다. Main은 고치지 않는다 |
| 12 | timeout | 보고하고 재실행은 최대 1회 |
| 10 | sha_mismatch | 중단. 검수한 SHA가 낡았으니 Delta 재검수를 요청한다 |
| 그 외 | 병합 불가·API 오류 등 | 코드와 사유를 blocker로 보고한다 |

## 하지 않는 것
- 병합 권한을 스스로 판단하거나 만들지 않는다. 세션 간 전달도 승인이 아니다.
- 결과가 모호한 병합(16 merge_failed 등)을 자동 재시도하지 않는다.
- main(승격) 병합에 쓰지 않는다. 대상은 저장소별 통합 브랜치(기본 dev, oh-my-ai도 dev이며 master는 허용 목록에 남아 있음)뿐이다.
- hook과 이 스킬은 CI를 기다리는 것 외의 일(수정·재push)을 하지 않는다.

## 보고
한국어로, 한 줄에 사실 하나. 결과(종료 코드와 이름), 대상 PR·SHA, 다음 행동 순서로 쓴다.
