# Beta Lambda 배포 경로 (RPL-525)

> **상태: Owner Gate — not applied.** 이 경로는 스크립트와 시험만 있다. 어떤 AWS 계정에도 배포하지 않았다. 실제 배포·기능 활성화·`devai_beta_function_arn` 입력과 Infra Apply는 Owner 결정 뒤 별도 작업이다.

## 1. 무엇을 하는가

베타 함수 4개를 **기능 OFF 상태**로 배포할 수 있는 경로를 준비한다. 인프라 생성과 외부 사용자 기능 활성화는 분리한다(Owner 판정, 2026-12-16).

- 스크립트: `server/deploy/beta-lambda-deploy.sh`. `--enable` 또는 `BETA_LAMBDA_ENABLE=1`이 있어야 동작한다. 없으면 AWS를 부르지 않고 0으로 끝난다.
- 기능 플래그 `BETA_PUBLIC_API`는 OFF로 고정한다. 켜는 값이 들어오면 거부한다.
- 공개 URL, 공개 호출 권한(`add-permission`), API Gateway 연결은 만들지 않는다.
- 함수 이름: `<env>-platform-devai-beta-<함수>` (`apply`, `operator`, `invite-accept`, `signup-link`).

### 현재 상태: 배포되는 함수 0개

- 이 HEAD의 `server/beta`에는 Lambda 진입점(`export const handler`)이 없다.
- 그래서 스크립트는 AWS를 부르기 전에 진입점 누락을 보고하고 중단한다. 아무 쓰기도 하지 않는다.
- 쓰기 단계(함수 생성·갱신)는 진입점이 추가된 뒤의 후속 PR에서 연결한다. 이 PR에는 쓰기 단계가 없고, 그 자리에서 중단 메시지만 낸다.

## 2. 근거 표

| # | 항목 | 근거 (file:line) | 상태 |
|---|---|---|---|
| F1 | 함수 이름 규칙 (4개) | platform-infra `environments/dev/platform/beta-devai-iam.tf:12-15` (`origin/main` 기준. 로컬 master 체크아웃에는 없다) | 확인됨 |
| F2 | 실행 역할 이름 `<함수>-exec`, 로그 그룹 Terraform 소유 | `beta-devai-iam.tf:4` (주석) | 확인됨 |
| F3 | API Gateway는 한 경로(`devai_beta_function_arn`)만 쓰며 apply·invite-accept·signup-link만 허용, operator 금지 | platform-infra `environments/dev/platform/devai-api-domains.tf:133-134`, `:190-191` | 확인됨 (Infra 입력 전까지 연결 없음) |
| E-apply | 신청 접수 핸들러 | `server/beta/http-handlers.mjs:114` (`handleApply`) | **Lambda 진입점 아님**: `createBetaHttpHandlers` 안의 함수이고 `handler` export가 없다 (`:181`) |
| E-invite-accept | 초대 확인·수락 핸들러 | `server/beta/http-handlers.mjs:138` (`handleInspect`), `:161` (`handleAccept`) | 같은 이유로 **진입점 없음** |
| E-operator | 운영자 동작 처리 | `server/beta/operator-entry.mjs:27` (`createOperatorEntry`), `:187` (`handle`), `:209` | 팩토리만 있다. Lambda `handler` export 없음. 저장소 클라이언트 주입 필요 |
| E-signup-link | 가입 링크 핸들러 | `server/beta`에 대응 코드 없음 (검색 0건) | **진입점 없음, 미구현** |

- 네 함수 모두 `export const handler` 진입점이 없다. 스크립트의 진입점 검사가 이를 막는다.
- 진입점 예정 경로(`server/beta/lambda-*.mjs`)는 스크립트에 있는 자리표시다. 실제 파일은 만들지 않았다(지시: 누락이면 보고만).

## 3. 환경변수와 역할 (값은 문서·커밋에 넣지 않는다)

- 기능 플래그: `BETA_PUBLIC_API=false` (스크립트가 고정으로 넣을 값. 쓰기 단계가 생기면 적용).
- 역할 ARN: 스크립트가 `aws iam get-role`로 조회한다. 하드코딩하지 않는다.
- 계정 ID: `--account` 또는 `LAMBDA_PILOT_ACCOUNT`. 값은 출력하지 않는다.
- 진입점 쪽 환경변수 이름(테이블·SSM 등): **UNKNOWN**. 진입점이 없으므로 아직 정하지 않았다.

## 4. 시험 (`scripts/test-beta-lambda-deploy.mjs`, 9건)

- T1 기본값은 no-op, AWS 호출 0건
- T2 `BETA_PUBLIC_API`가 켜진 값이면 거부, AWS 호출 0건 (`1`, `true`, `TRUE`, `on`, `yes`)
- T2b 꺼진 값(`false`, `0`, 빈 값)은 플래그 때문에 거부하지 않음
- T3 스크립트 실행 줄에 `add-permission`, `create-function-url-config`, API Gateway, `create-log-group`이 없음
- T3b operator 선택 시에도 진입점 누락으로 AWS 호출 전에 거부
- T4 허용 목록 밖 함수와 잘못된 환경 이름을 거부, 정규 이름을 씀
- T5 `all`일 때 네 함수 모두 누락으로 보고, AWS 호출 0건
- T6 계정 ID·ARN 리터럴과 기능 ON 값이 스크립트에 없음
- T7 쓰기 호출이 생기면 진입점 검사 뒤에만 옴

## 5. 아직 안 된 것 (미구현·불명)

- 함수 생성·갱신 쓰기 단계: 미구현 (진입점 필요). 실제 AWS 호출 경로는 한 번도 실행하지 않았다 (NOT_RUN).
- Function URL 존재 시 중단 검사: 쓰기 단계와 함께 구현 예정. 현재는 진입점 검사에서 먼저 멈춘다.
- 진입점 파일 4개: 없음. signup-link는 대응 코드 자체가 없다.
- 기능 활성화, `devai_beta_function_arn` 입력, Infra Apply: 범위 밖.
- 패키지 digest 검증: 쓰기 단계와 함께 구현 예정. `scripts/deploy/build-package.sh`는 MCP 입력만 담아 재사용하지 않았다 (beta 입력 `server/beta`가 빠져 있다).
