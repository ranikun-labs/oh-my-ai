# 원격 하네스 시범 서버 배포 (AWS Lambda Function URL)

`server/`의 MCP 서버를 개인 시범용으로 AWS Lambda Function URL에 올리는 스크립트다 (RPL-292).
스크립트는 `lambda-pilot.sh` 하나이고, 명령은 `deploy`, `status`, `stop`, `resume`, `delete-url`, `destroy`, `fetch-token`이다.
이 문서는 배포 절차가 아니라 **긴급 정지 절차**와 **각 단계가 실제로 하는 일**, 그리고 **알아 두어야 할 한계**를 적는다.
배포 후 연결 절차는 `docs/architecture/remote-harness-local-client-test.md` 13절을 본다.

## 먼저 알아 둘 사실

- 동시 실행 상한(reserved concurrency)은 비용 상한이 아니다. 동시에 돌 수 있는 실행 수를 제한할 뿐이고, 시간이 지나며 쌓이는 호출 비용은 막지 못한다.
- 비용 알림(Budgets)은 실시간이 아니다. 실제 비용이 기준을 넘은 뒤 알림이 늦게 올 수 있다.
- 비용 알림의 필터는 태그(`Project=remote-harness-pilot`)다. 이 태그를 비용 할당 태그로 켜야 동작하며, 켠 뒤 반영까지 최대 24시간 걸린다. 켜기 전 비용은 필터에 안 잡힌다. 태그가 붙지 않은 비용(예: 일부 데이터 전송)도 빠질 수 있다 (UNKNOWN: 실제 청구 항목별 태그 적용 범위는 실행 후 확인 필요).
- 태그 필터를 고른 이유: 이 계정에 다른 Lambda가 있어도 시범 비용만 본다. 대안인 Lambda 서비스 필터(`AWS Lambda`)는 계정 안의 모든 Lambda 비용을 합산하므로 더 넓게 잡히고, 다른 작업의 비용에도 알림이 울린다.
- 함수 URL은 공개(AuthType NONE)다. 인증은 서버 코드의 고정 토큰(Bearer)이 맡는다. 토큰이 새면 누구나 도구를 호출할 수 있으므로, 토큰은 Lambda 환경변수와 Owner 로컬 파일 외 어디에도 두지 않는다.
- `deploy`는 동시 실행을 2로 다시 맞춘다. 그래서 `stop` 뒤에 `deploy`를 다시 돌리면 정지가 풀린다. 정지를 유지하려면 `deploy` 대신 `stop`을 다시 실행한다.
- 함수 URL 호스트는 만든 뒤에야 정해진다. 그 전까지 허용 호스트가 비어 있어 서버는 모든 요청에 고정 500을 돌려준다(fail closed). 배포 마지막 단계에서 호스트를 넣으면 정상 응답한다.
- Lambda 함수 URL의 공개 호출 권한은 `lambda:InvokeFunctionUrl`(조건 `FunctionUrlAuthType NONE`)만 추가한다. 실제 호출이 403이면 AWS가 추가 권한(`lambda:InvokeFunction`)을 요구하는 경우다 (UNKNOWN: 실행 전 공식 문서 확인 필요. 런북 13절의 401 확인으로 판별한다).
- 신규 계정은 계정 동시 실행 한도가 낮아 reserved concurrency 설정이 실패할 수 있다 (UNKNOWN: 실제 계정 한도는 실행 전 확인 필요). 실패하면 스크립트는 중단하고 이미 만든 리소스 목록을 보여준다. 다시 `deploy`하면 이어서 맞춘다.

## 긴급 정지 절차

순서대로 한다. 각 단계는 앞 단계보다 강하다.

| 단계 | 명령 | 하는 일 | 되돌리기 |
|---|---|---|---|
| 1. 정지 | `lambda-pilot.sh stop --account <ID>` | 동시 실행을 0으로 바꾼다. 새 요청은 Lambda 단계에서 거부된다(429). 함수·URL·토큰은 그대로다. 확인 질문 없이 바로 실행한다. | `resume` (동시 실행 2) |
| 2. URL 제거 | `lambda-pilot.sh delete-url --account <ID>` | Function URL과 공개 호출 권한을 지운다. 외부에서 주소로 접근할 길이 없어진다. 함수와 토큰은 남는다. | `deploy` 재실행 (새 URL이 생기며 주소가 바뀐다) |
| 3. 완전 삭제 | `lambda-pilot.sh destroy --account <ID>` | 함수·URL·실행 역할·로그 그룹(로그 포함)·Budgets를 지운다. `DESTROY <이름>` 문구를 입력해야 실행하고, `--yes`로 생략할 수 있다. | 되돌릴 수 없다. 다시 쓰려면 `deploy`로 새로 만든다. |

- 토큰을 폐기해야 하면 3단계 뒤에 Lambda 쪽에 남은 값이 없는지 `status`로 확인한다. 새 토큰은 다음 `deploy`에서 만들어진다.
- 로컬 토큰 파일(`~/.config/remote-harness/pilot-token`)은 스크립트가 지우지 않는다. 정지 뒤에 직접 지운다.
- 클라이언트 쪽 등록(`claude mcp remove`, `codex mcp remove`)은 런북 9절을 따른다. 스크립트 범위 밖이다.

## 명령 요약

| 명령 | 동작 |
|---|---|
| `deploy` | 패키지(운영 의존성, `server/`·`scripts/lib/`·`contracts/`)를 만들고, 올리기 전에 같은 패키지로 실행 점검(tools/list, tech_hive_check_draft, model_policy)을 한다. 점검이 실패하면 배포하지 않는다. 역할·로그 그룹(보관 7일)·함수(nodejs22.x, arm64, 256MB, timeout 10초)·동시 실행 2·Function URL·공개 권한·허용 호스트·Budgets 순으로 맞춘다. 같은 명령을 다시 실행해도 결과가 같다. 토큰은 처음에만 만들고 이후에는 기존 값을 유지한다. |
| `status` | 함수 상태, 토큰 설정 여부(값은 가림), 허용 호스트, 동시 실행, URL, 로그 보관, Budgets 존재 여부를 보여준다. |
| `stop` / `resume` | 동시 실행을 0 / 2로 바꾸고 값을 다시 읽어 확인한다. |
| `delete-url` | URL과 공개 권한을 지운다. |
| `destroy` | 위 긴급 정지 3단계. |
| `fetch-token` | 함수 환경변수의 토큰을 `~/.config/remote-harness/pilot-token`(권한 600)에 쓴다. stdout에는 아무것도 쓰지 않는다. |

공통 옵션: `--account`(필수, 또는 `LAMBDA_PILOT_ACCOUNT`), `--region`(기본 `ap-northeast-2`), `--profile`, `--name`(기본 `ranikun-remote-harness-pilot`).
Budgets: `--budget-email`(없으면 건너뛰고 경고), `--budget-low`(기본 1 USD), `--budget-high`(기본 5 USD).

## 비밀 취급

- 토큰은 stdout·stderr·명령행 인자·로그에 나오지 않는다. 환경변수 값은 umask 077 임시 파일(`file://`)로 넘기고 종료 시 지운다.
- Lambda의 create·update 응답은 환경변수 값을 돌려주므로, 그 출력은 버린다.
- `set -x`를 쓰지 않는다. 시험(`scripts/test-lambda-pilot-script.mjs`)이 이를 확인한다.
- 계정 ID와 Budgets 이메일은 저장소에 적지 않는다. 이메일은 `--budget-email` 인자로만 받는다.

## 시험

`scripts/test-lambda-pilot-script.mjs`가 가짜 `aws`·`npm`·`zip`·`openssl`을 PATH 앞에 두고 호출 인자를 기록해 검증한다. AWS를 실제로 호출하지 않는다.
검증 항목: 토큰 비노출, 계정 불일치 시 중단, stop·resume 값, destroy 확인 문구, Budgets 이메일 없음 건너뜀, 재배포 시 토큰 유지, fetch-token 권한, 중간 실패 시 리소스 목록.
실제 AWS 배포와 실제 URL 호출은 이 시험에 없다 (NOT_RUN: Main이 검수 후 dev 계정에서 실행한다).
