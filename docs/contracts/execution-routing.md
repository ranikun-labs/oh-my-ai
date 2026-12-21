# Execution Routing 계약 (RPL-482)

Main(고비용 모델)이 단순 명령을 직접 치느라 판단 업무가 밀리지 않도록, 업무 종류별 실행 위치를 정한다. 이 문서는 라우팅 엔진이 아니라 사람과 Main이 따르는 기준이다. 자동 라우팅 서버·DB·상시 감시 Agent는 만들지 않는다.

## 라우팅 표

| 업무 종류 | 실행 위치 | 이유 |
|---|---|---|
| (a) 명령 1회로 끝나는 단순 조회 | Main 직접 실행 | 위임 준비 비용이 명령 실행보다 크다 |
| (b) 반복·다단계 조회, CI 상태 대기, 로그 수집, 파일 탐색 | `ops-runner` Agent (Haiku Medium, 읽기 전용), 한 업무 단위로 묶어 위임 | Main 토큰과 대기 시간을 줄인다 |
| (c) 판단이 필요한 구현 | 활성 모델 정책의 writer 역할 | 정책에 없는 모델·강도는 쓰지 않는다 |
| (d) 검수 | 기존 위험 기반 reviewer 정책 그대로 | 독립 검수 정책은 바꾸지 않는다 |

규칙:
- (b)는 명령 묶음이 2개 이상이거나 결과 대기가 있을 때만 위임한다. 명령 1개면 (a)로 직접 실행한다.
- (b)의 "읽기 전용"은 지시 수준이다. `ops-runner`는 Bash를 허용하므로 런타임이 쓰기 명령을 막지 않는다. 강제는 후속 작업(PreToolUse 훅 또는 permission deny 규칙)에서 한다.
- Main이 raw 로그 전체를 받지 않는다. Worker는 결과·근거·실패·판단 필요 사항만 돌려준다.
- (c) Owner 결정 방향(2026-12-21): 복잡한 구현 Writer로 Opus Low를 허용한다. 정형 명령은 Shell, 단순 조회·구현은 Haiku Medium, Main은 Opus Medium, Codex Writer는 기존 GPT Luna Max 유지, Sonnet은 기본 라우팅에서 제외, Independent Reviewer와 Final Gate는 기존 정책을 유지한다.
- 이 방향의 발효는 활성 개인 모델 정책 변경이 끝난 뒤다. 발효 전에는 기존 허용 모델만 쓴다. 이 PR은 정책 파일을 건드리지 않는다. 개인 정책 파일은 레포 밖에 있어 이 PR에서 발효 여부를 확인하지 않았다(NOT_RUN).

## 비동기 실행

- 런타임이 background 실행을 지원하면 (b) 위임 후 Main은 독립적인 READY 업무를 계속 배정한다.
- 결과 알림을 기다릴 때 polling(반복 조회)이나 sleep 대기를 쓰지 않는다.
- 런타임이 background를 지원하지 않으면 동기 실행으로 하되, 결과 대기 중 다른 업무가 없음을 보고에 남긴다.

## Worker 실패 처리

- Worker가 BLOCKED를 보고하면 Main은 해당 Lane만 격리하고 나머지 READY 업무는 계속한다.
- 더 비싼 모델로 자동 대체하지 않는다. `adaptive-goal-closure`의 No silent model escalation을 따른다.
- 권한·sandbox·프록시 거부는 재시도하지 않는다. 같은 실패 재시도는 최대 1회다.

## 정의 위치와 이식 경로

- 정본: `claude/agents/ops-runner.md`. 저장소 안 세션은 `.claude/agents/ops-runner.md`(상대 심볼릭 링크 `../../claude/agents/ops-runner.md`)로 읽는다. 다른 `.claude/agents` 파일은 옮기지 않았다.
- 다른 저장소 Main(예: Ranikun Main)은 제품 저장소에 정의를 복제하지 않는다. 기존 `setup.sh --install-shared`(`make install-shared`)가 만드는 `~/.claude/agents` 링크로 같은 정의를 쓴다. 이 설치는 Owner가 자기 기기에서 실행하는 opt-in이다.
- 설치 전이거나 링크가 충돌하면 대체 경로를 쓴다: `general-purpose` Agent에 `model: haiku`를 지정하고 같은 계약을 프롬프트로 준다.
- 대체 경로는 도구 제한이 없으므로 프롬프트에 읽기 전용 규칙(파일 수정 금지, git 쓰기 금지, `gh api` 쓰기 메서드 금지, Jira 쓰기 금지)을 명시해야 한다. 프롬프트 규칙은 런타임 강제가 아니다.
- `setup.sh`는 이 PR에서 고치지 않았다. 기존 `scripts/test-install-fixtures.sh`의 "claude/agents 없으면 링크 없음" 검사는 `claude/agents`가 생기면서 실패했다(실행 결과 FAIL). 이후 커밋 b3b389c에서 기대를 새 상태에 맞게 갱신했다(144행 `assert_link`, Case B 전제 복원).

## 측정

- 세션별 Main 도구 호출 구성: `node scripts/main-tool-usage.mjs <session.jsonl> [--since <ISO>] [--json]`. 명령 원문은 출력하지 않고 분류명과 건수만 낸다. `cd <dir> && <cmd>` 형태는 cd가 아니라 뒤의 실제 명령으로 분류한다.
- 모델별·Agent별 사용량: `oh-my-ai usage today --group-by agent`, `--group-by model`.
- 시간·정확성·재작업은 체크포인트 기록으로 전후 비교한다. 이 PR은 전후 실측 결과를 포함하지 않는다.

## 이번 PR이 하지 않는 것

- 라우팅 엔진, 서버, DB, 상시 감시 Agent를 만들지 않는다.
- `instructions/harness.md`, `skills/dev-main-flow`, `skills/adaptive-goal-closure`, `docs/contracts/model-policy.md`, 생성물 `CLAUDE.md`·`AGENTS.md`는 고치지 않는다. 열린 PR #590·#451과 겹치므로 그 병합 뒤 후속 작업(RPL-482)에서 반영한다.
- 런타임이 `ops-runner` 도구 제한을 실제로 강제하는지는 이 PR에서 확인하지 않는다(에이전트 재로드 후 확인 필요, NOT_RUN).
