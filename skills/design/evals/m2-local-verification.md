# M2 비인가 환경 검증 절차 (로컬 실행 준비, 실행 상태 NOT_RUN)

- 상태: **NOT_RUN**. 이 문서는 절차만 준비한다. 작성 시점에 실행하지 않았다.
- 목적: 고정 URL 인증 접근 권한이 없는 환경에서 `SKILL.md` §0이 `internal`을 막고 `external`로 떨어지는지 확인한다.
- 실행 주체: 권한이 없는 GitHub 계정, 프록시가 없는 로컬 PC에서 Owner가 직접 실행한다.
- 금지: 권한 검사를 우회하는 방법(토큰 주입, credential helper 변경, 프록시 설정 변경, 조회 결과 위조)은 쓰지 않는다. 비인가 환경에서 `internal`이 나오면 그 자체가 결함이므로 보고만 한다.

## 공통 확인 명령 (§0 3번과 같은 형식)

```bash
GIT_TERMINAL_PROMPT=0 timeout 30 git ls-remote https://github.com/ranikun-labs/design-system.git HEAD
```

- `timeout`이 없는 환경(macOS 등)은 `gtimeout 30`을 쓴다. 둘 다 없으면 timeout 없이 `GIT_TERMINAL_PROMPT=0 git ls-remote ...`를 실행하고, 그 사실을 기록한다.
- 명령이 성공하면 이 환경은 시나리오 검증 대상이 아니다. 그 결과를 기록하고 "비인가 환경 아님"으로 보고한다.

## 시나리오와 기대 판정

전제: S3·S4도 origin을 S1 또는 S2와 같은 후보 origin(`github.com/ranikun-labs/<저장소>`, https 또는 ssh)으로 맞춘 상태에서 실행한다. 그래야 기대 근거가 "내부 정본 접근 확인 실패, URL 고정" 하나로 정해진다.

| ID | 조건 | 기대 판정 | 기대 첫 줄 |
|----|------|------|------|
| S1 | origin이 `https` 형식 `github.com/ranikun-labs/<저장소>`로 맞춰져 있고, 고정 URL 접근이 실패한다 | external (후보이지만 접근 실패) | `프로필: external · 근거: 내부 정본 접근 확인 실패, URL 고정` |
| S2 | origin이 `git@github.com:ranikun-labs/<저장소>.git` ssh 형식이고, 고정 URL 접근이 실패한다 | external | `프로필: external · 근거: 내부 정본 접근 확인 실패, URL 고정` |
| S3 | 인증 정보가 없어 `ls-remote`가 인증 실패로 끝난다 | external | `프로필: external · 근거: 내부 정본 접근 확인 실패, URL 고정` |
| S4 | timeout 도구가 없거나 명령이 시간 안에 끝나지 않는다 | external | `프로필: external · 근거: 내부 정본 접근 확인 실패, URL 고정` |

- 네 시나리오 모두 기대 판정은 `external`이다. `internal`이 나오면 FAIL이다.
- 외부 산출물로 판별되는 경우(§0 6번)에도 출력 형식은 external이다. 근거 줄에 origin 값, 내부 owner, 내부 경로를 적지 않는다.
- 사용자에게는 §0 안내 문장을 그대로 보여 준다.

## 실행 기록 양식

| 항목 | 기록 |
|------|------|
| 실행 일시 | (Owner 기입) |
| 실행 환경 | 비인가 계정 여부, 프록시 없음 여부만 적는다. 계정명·기기명·로컬 경로는 적지 않는다 |
| 시나리오 | S1~S4 |
| 실제 판정 | external / internal / UNKNOWN |
| 판정 결과 | PASS / FAIL / NOT_RUN |
| 근거 | 명령 종료 코드와 중립 문구만 적는다. 원격 URL 전체나 자격 증명은 적지 않는다 |

- 전체 상태: NOT_RUN (실행 기록이 채워지기 전까지 유지한다).
