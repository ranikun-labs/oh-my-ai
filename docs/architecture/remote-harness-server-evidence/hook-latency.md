# oh-my-ai 훅 1회 실행 비용 측정

측정 기준일: 2026-12-04 (UTC 12:11 전후). 측정 전용이며 레포 파일과 ~/.claude, ~/.codex 설정은 수정하지 않았다.

## 환경

- 클라우드 컨테이너(Linux VM, `linux 6.18.44-fc-v1252`)다. 사용자 Mac이 아니므로 절대값은 달라질 수 있다.
- CPU: 4 vCPU, Intel Xeon 2.10GHz, 메모리 16GB, 측정 시작 시 load average 0.56
- Node: v22.23.5
- 측정 방식: 이벤트별 2회 워밍업 후 20회 측정. 중앙값과 p95(20개 중 상위 5%, 실질적으로 상위 1~2개 값)를 기록했다.
- 훅 명령은 `settings.json`/`hooks.json`의 명령 문자열을 `sh -c`로 그대로 실행했다. 따라서 sh 기동 비용(약 6ms)이 포함된다.
- 상태 파일은 `XDG_STATE_HOME`을 scratchpad로 돌려 `~/.local/state`에 쓰지 않았다. `OH_MY_AI_AUTO_UPDATE`는 unset(기본값)으로 뒀다.
- 실패·재시도: 전 항목 exit 0, 오류 0건, 재시도 0건.

## 훅 실행 시간

| 이벤트 | 런타임 | 중앙값 ms | p95 ms | 비고 |
|---|---|---|---|---|
| SessionStart #1 (`oh-my-ai hook`) | claude | 66.5 | 73.3 | import 약 52ms가 대부분, 로직 약 10ms |
| SessionStart #2 (docs/context find) | claude | 6.0 | 6.7 | node 없음, sh+find만 |
| UserPromptSubmit | claude | 118.7 | 133.3 | 자식 node 프로세스(prompt-routing-hook) 1회 추가, 단독 약 62ms |
| PreToolUse (Bash) | claude | 83.4 | 106.9 | 자식 node(tech-hive-publish-check) 1회 추가, 단독 약 35ms |
| PostToolUse (Bash) | claude | 48.3 | 62.6 | node 1회, 자식 없음 |
| PostToolUse (Edit) | claude | 47.3 | 67.4 | PostToolUse Bash와 동일 명령 |
| PostToolUse (Skill) → harness-event | claude | 58.5 | 68.8 | jq + node(harness-event) |
| SessionEnd | claude | 59.7 | 72.5 | timeout 설정 1초, 실측은 여유 있음 |
| SessionStart (codex) | codex | 60.3 | 66.7 | |
| UserPromptSubmit (codex) | codex | 113.6 | 139.6 | 자식 node 프로세스(prompt-routing-hook) 1회 추가, 코드상 확인 |
| PostToolUse (codex, Bash) | codex | 46.8 | 62.7 | |
| SessionEnd (codex) | codex | 65.0 | 76.9 | |

## Node 시작 비중 (기준선)

| 항목 | 중앙값 ms | p95 ms | 의미 |
|---|---|---|---|
| `node --version` | 5.5 | 7.5 | 부트스트랩 전 종료, 바이너리 기동 하한 |
| `node -e 0` | 27.5 | 30.6 | Node 기동 기본값 |
| 빈 ESM 스크립트 | 30.0 | 35.5 | `.mjs` 기동 기준 |
| 상단 모듈 15개 import만 수행 | 51.6 | 54.9 | 모듈 로딩 약 22ms 추가 |

분해(근사치, ±10ms 오차):

- 단일 훅 프로세스 기준 Node 기동 약 28ms + 모듈 로딩 약 22ms + sh 약 6ms = 약 56ms가 고정비다.
- 고정비가 전체의 대략 절반 이상이다. SessionStart #1(66ms)은 로직이 약 10ms뿐이다.
- 로직은 거의 무시할 수준이다. 비용은 대부분 "프로세스를 띄우는 것"과 "모듈을 읽는 것"이다.
- UserPromptSubmit(119ms)은 고정비 약 56ms + 자식 node 약 62ms로 설명된다. PreToolUse Bash(83ms)도 고정비 + 자식 약 35ms로 근사된다.
- PostToolUse 계열(47~58ms)은 고정비만 남는다. 이 중 PostToolUse(Skill)의 추가 약 10ms는 jq와 harness-event 기동이다.

## 측정 스크립트

- `/tmp/claude-0/s/127723048111/scratchpad/hook-bench/bench.mjs`: 이벤트별 실측 러너, 결과는 `hook-bench/results.json`
- `/tmp/claude-0/s/127723048111/scratchpad/hook-bench/imports-only.mjs`: 모듈 import만 수행하는 기준선
- `/tmp/claude-0/s/127723048111/scratchpad/hook-bench/noop.mjs`: 빈 ESM 기준선
- `/tmp/claude-0/s/127723048111/scratchpad/hook-bench/child.mjs`: 자식 node 훅 2종 단독 측정, 결과는 `hook-bench/child-results.json`

## 네트워크

- 훅 실행 경로에서 네트워크 호출은 정적 검색 기준으로 확인되지 않았다. 측정도 네트워크 없이 이뤄졌다.
- 예외: `scripts/lib/session-start-auto-update.mjs`는 `OH_MY_AI_AUTO_UPDATE=1`일 때만 SessionStart에서 `git fetch`(timeout 3초, 6시간 throttle)를 실행한다. 이 경로는 **미측정**이다. 기본값(unset)에서는 호출되지 않는다.
- Jira·Confluence 관련 가드는 MCP 호출이 아니라 입력 검사다. 이 측정 범위에는 포함되지 않았다.

## 판단에 쓸 수치

- 이벤트당 로컬 훅 비용은 이 VM에서 약 50~120ms(중앙값), p95 약 140ms 이하다. 훅 타임아웃 5초(SessionEnd 1초)보다 한참 작다.
- 원격 서버로 옮기면 로컬에 남는 것은 Node 기동과 모듈 로딩이므로 약 50ms가 하한이다. 네트워크 왕복을 추가하면 그 이상으로 늘어난다.
- 줄일 여지가 큰 곳: UserPromptSubmit과 PreToolUse(Bash)의 자식 node 프로세스 2개(합계 약 35~60ms). 이를 한 프로세스로 합치면 가장 큰 절감이 된다. 이 절감 크기는 추정이며 실제 합치기 전에는 측정되지 않는다.

## 한계

- 클라우드 컨테이너 VM 측정이다. 사용자 Mac의 CPU·디스크·Node 빌드와 다르므로 절대값은 달라질 수 있다. 상대 비중(고정비 대 로직 대 자식 프로세스)은 같은 방향일 가능성이 높으나 확인되지 않았다.
- 입력 JSON은 최소 형식으로 만들었다. 실제 Claude Code·Codex가 보내는 전체 payload와 크기가 다를 수 있다.
- 분해 수치는 측정값의 차이로 근사한 것이다. 오차 ±10ms를 감안해야 한다.
- 20회는 통계적으로 충분하지 않다. p95는 상위 1개 값에 가깝다.
- 정상 경로만 측정했다. 상태 파일이 많이 쌓인 뒤의 비용, 체크포인트 활성 상태의 비용은 측정하지 않았다.
- 상태 파일 쓰기는 scratchpad로 격리했다. 레포 `.oh-my-ai/` 디렉터리는 생성되지 않았고 `git status`는 깨끗했다.
