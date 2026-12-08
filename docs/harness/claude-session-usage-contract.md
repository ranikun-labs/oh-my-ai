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

## 한계

- 어드바이저 토큰 필드명과 `iterations` 구조는 공식 문서 기준이며, 이 환경의 실제 JSONL에서는 `advisorModel`만 확인했다. 토큰 필드는 실측 전까지 UNKNOWN일 수 있다.
- 비용은 여전히 UNKNOWN이다(공식 청구 아님).
