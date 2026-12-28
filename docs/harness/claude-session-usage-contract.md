# Claude 세션 사용량 계약 (usage today · usage session)

관련 구현: `scripts/lib/claude-session-usage.mjs`, 테스트: `scripts/test-claude-session-usage.mjs` (`make test-claude-session-usage`).

## 실행자와 어드바이저를 따로 센다

- 실행자(executor) 토큰은 Claude 세션 JSONL의 요청 `message.usage` 최상위 값이다. 합계와 F1 "출력·입력" 줄은 이 값만 쓴다.
- 어드바이저(advisor) 토큰은 `message.usage.iterations[]` 중 `type: "advisor_message"` 항목에서 읽는다. 실행자 합계에는 더하지 않는다.
- 어드바이저 모델 id는 행의 최상위 `advisorModel`과 advisor 항목의 `model`에서 모은다.
- 실제 JSONL은 advisor를 쓰지 않은 요청에도 `iterations`(type `message` 등)를 남긴다. `iterations`가 있다는 사실만으로는 관측으로 치지 않는다.

## 값의 의미

| 상황 | 표시 |
|---|---|
| 관측 근거 없음: `advisorModel` 없고 `advisor_message` 항목 0건 (`iterations`만 있는 일반 요청 포함) | 집계 제외, 줄 생략, 출력은 advisor 없는 기존 출력과 동일 |
| 근거 있음 + `iterations` 있음 | 호출 수 = `advisor_message` 항목 수 (0건이면 관측된 0) |
| `advisorModel`만 있음 (`iterations` 없음) | 호출 수·토큰 UNKNOWN, 모델만 표시 |
| advisor 항목에 토큰 필드 누락 | 그 필드만 UNKNOWN, 나머지는 합산 |
| 캐시 쓰기 | 1h + 5m. 한쪽이라도 없으면 UNKNOWN |

- 미확인은 0으로 채우지 않는다. 합계에서 빼고 `(미확인 N건 제외)`로 건수를 보인다.
- 요청 중복 제거(requestId 기준)는 실행자와 어드바이저에 같이 적용된다.

## 실험 arm 태그 (저장 없음)

- `--arm <name>` 또는 환경변수 `HARNESS_EXPERIMENT_ARM`을 요약 출력(`--json`의 `experiment.arm`, F1 블록의 `- 실험 arm:`)에만 그대로 넣는다.
- 이름은 영문·숫자로 시작하는 영문·숫자·`._-` 1~32자만 허용한다. 틀리면 종료 코드 2이고 값을 출력에 되쓰지 않는다.
- 플래그가 환경변수보다 우선한다. 저장소나 DB에는 아무것도 쓰지 않는다. 비교·집계는 호출하는 쪽의 몫이다.

## 깨어난 원인과 main 도구 (RPL-141)

- 메인 세션 파일(하위 에이전트 파일 제외)을 행 순서대로 읽으며 현재 원인을 들고 있다가, 뒤따르는 assistant 요청을 그 원인에 붙인다. 요청은 requestId(없으면 message.id)로 한 번만 센다.
- 원인 판정(user 행, 위에서 아래 순서):
  - `tool_result` 블록이 있으면 원인을 바꾸지 않는다.
  - `isCompactSummary` → `compaction`(압축 요약)
  - `origin.kind = human` → `owner`(사용자 입력), `peer` → `agent_message`(다른 에이전트 메시지)
  - `origin.kind = task-notification` → 본문에 `queued-remote-notifications`가 있으면 `remote_notification`, 아니면 `agent_notification`(하위 에이전트 완료 알림)
  - `isMeta`이고 본문이 `Stop hook feedback`으로 시작 → `stop_hook`. 그 밖의 `isMeta`(스킬 본문 등)는 원인을 바꾸지 않는다.
  - 그 밖 → `unknown`. 첫 원인이 나오기 전 요청도 `unknown`.
- `isSidechain: true` 행은 원인·요청·도구 집계에서 모두 뺀다. 본문은 판정에만 쓰고 출력에 넣지 않는다.
- 원인별 항목: 깨어난 횟수(`turns`, 그 원인으로 바뀐 user 행 수), 요청 수, 토큰(입력·출력·캐시 읽기·캐시 쓰기 1h+5m). 관측되지 않은 값은 UNKNOWN과 미확인 건수로 둔다(기존 규칙과 같다).
- 요청이 없는 원인(깨어났지만 요청이 없었던 경우)은 `wakeCauses`에서 뺀다. 그래서 원인별 요청 합은 메인 요청 수와 같다.
- 도구: assistant `tool_use`를 `id`로 중복 제거하고 이름별로 센다(같은 요청이 여러 행으로 나뉘어도 도구는 읽는다). `id`가 없으면 요청 키와 이름으로 묶는다. `mcp__서버__도구`는 `mcp__서버`까지만 묶는다.
- 출력: `--json`의 `wakeCauses`(요청 수 내림차순)와 `mainTools`(추가 필드). F1 블록은 `- 깨어난 원인별(main): …`과 `- main 도구: …`(상위 5개) 한 줄씩이다. 메인 요청이 없으면 두 줄을 빼서 기존 출력을 그대로 둔다.
- 한계: 원인 판정은 현재 Claude Code JSONL 형식(`origin`·`isMeta`·`isCompactSummary`)에 기대며, 형식이 바뀌면 `unknown`으로 떨어진다. 도구 이름은 출력에 나가므로 원문 입력이나 경로를 이름에 넣지 않는다는 전제를 둔다.

## 한계

- 어드바이저 토큰 필드명과 `iterations` 구조는 공식 문서 기준이며, 이 환경의 실제 JSONL에서는 `advisorModel`만 확인했다. 토큰 필드는 실측 전까지 UNKNOWN일 수 있다.
- 비용은 여전히 UNKNOWN이다(공식 청구 아님).
