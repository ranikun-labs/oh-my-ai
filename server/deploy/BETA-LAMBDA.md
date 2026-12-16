# Beta Lambda 배포 경로 (RPL-525)

> **상태: Owner Gate — not applied.** 이 경로는 진입점·스크립트·시험만 있다. 어떤 AWS 계정에도 배포하지 않았다. 실제 배포, 기능 활성화, `devai_beta_function_arn` 입력, Infra Apply는 Owner 결정 뒤 별도 작업이다.

## 1. 무엇을 하는가

베타 함수를 **기능 OFF 상태**로 배포할 수 있도록 준비한다. 인프라 생성과 외부 사용자 기능 활성화는 분리한다(Owner 판정, 2026-12-16).

- 배포 스크립트: `server/deploy/beta-lambda-deploy.sh`. `--enable` 또는 `BETA_LAMBDA_ENABLE=1`이 있어야 동작한다. 없으면 AWS를 부르지 않고 0으로 끝난다.
- 기능 플래그 `BETA_PUBLIC_API`는 정확히 `on`일 때만 켜진다. 이 배포 경로는 그 값을 넣지 않으며, 켜는 값이 들어오면 스크립트가 거부한다.
- 공개 URL, 공개 호출 권한(`add-permission`), API Gateway 연결은 만들지 않는다.
- 함수 이름: `<env>-platform-devai-beta-<함수>` (`apply`, `operator`, `invite-accept`, `signup-link`).

## 2. 현재 상태

- 진입점 2개 추가:
  - `server/beta/lambda-public.mjs`: apply와 invite-accept가 같이 쓴다. 기존 `createBetaHttpHandlers`를 조립한다.
  - `server/beta/lambda-operator.mjs`: 운영자 동작. 직접 invoke만 받고 API 이벤트는 거부한다.
- signup-link: 진입점 없음. HTTP 경로와 Identity 가입 완료(A8)가 묶여 있어 별도 배정이다. 스크립트는 이 함수를 항상 거부한다.
- 스크립트는 AWS를 부르기 전에 진입점을 검사한다. 누락이면 아무 쓰기도 하지 않는다.
- 함수 생성·갱신 쓰기 단계는 아직 연결하지 않았다. 스크립트 끝에서 중단 메시지만 낸다. 실제 AWS 호출 경로는 실행하지 않았다(NOT_RUN).

## 3. 근거 표 (file:line)

| # | 항목 | 근거 | 상태 |
|---|---|---|---|
| F1 | 함수 이름 규칙 (4개) | platform-infra `environments/dev/platform/beta-devai-iam.tf:12-15` (`origin/main` 기준. 로컬 master 체크아웃에는 없다) | 확인됨 |
| F2 | 실행 역할 `<함수>-exec`, 로그 그룹은 Terraform 소유 | `beta-devai-iam.tf:4` (주석) | 확인됨 |
| F3 | API Gateway 한 경로(`devai_beta_function_arn`), apply·invite-accept·signup-link만 허용, operator 금지 | platform-infra `environments/dev/platform/devai-api-domains.tf:133-134`, `:190-191` | 확인됨 (Infra 입력 전까지 연결 없음) |
| E-public | 공개 진입점 | `server/beta/lambda-public.mjs` (`export async function handler`), 조립 `createPublicHandler` | 추가됨 |
| E-http | 신청·확인·수락 핸들러 | `server/beta/http-handlers.mjs:114` (`handleApply`), `:138` (`handleInspect`), `:161` (`handleAccept`), 팩토리 `:105` | 팩토리 안의 함수. 라우팅은 `lambda-public.mjs`가 맡는다 |
| E-operator | 운영자 진입점 | `server/beta/lambda-operator.mjs` (`export async function handler`), 조립 `createOperatorHandler`, 내부 `createOperatorEntry` `operator-entry.mjs:27` | 추가됨 |
| E-signup-link | 가입 링크 핸들러 | `server/beta`에 대응 코드 없음 (검색 0건) | **진입점 없음, 미구현 (A8과 묶임)** |

## 4. 환경변수 표 (이름만 적는다. 값은 문서·커밋에 넣지 않는다)

| 이름 | 읽는 곳 | 필수 | 기본·동작 |
|---|---|---|---|
| `BETA_TABLE_NAME` | lambda-public.mjs, lambda-operator.mjs | 필수 | 공개 진입점은 설정 오류로 만들어지지 않는다. 운영자 진입점은 `not_configured`를 돌려준다 |
| `BETA_ALLOWED_ORIGINS` | lambda-public.mjs | 선택 (쉼표 목록) | 없으면 Origin 검사에서 모두 거부된다 |
| `BETA_PUBLIC_API` | lambda-public.mjs | 선택 | 정확히 `on`일 때만 켜진다. 그 밖의 값과 미지정은 404. 배포 스크립트는 넣지 않는다 |
| `BETA_LAMBDA_ENABLE` | beta-lambda-deploy.sh | 선택 | `1`이어야 스크립트가 동작한다. 기본 꺼짐 |
| `LAMBDA_PILOT_ACCOUNT`, `LAMBDA_PILOT_REGION`, `LAMBDA_PILOT_PROFILE` | 배포 스크립트 | 선택 | `--account`, `--region`, `--profile`과 같다 |
| `OAUTH_MCP_AUTH` | lambda-pilot.sh (MCP 함수) | 선택 (on·off) | 입력이 없으면 함수 환경에 넣지 않는다. 기본 OFF |
| `OAUTH_RESOURCE_METADATA_URL` | lambda-pilot.sh (MCP 함수) | 선택 (https URL) | 입력이 없으면 함수 환경에 넣지 않는다 |

- 재배포 때 두 OAuth 입력을 주지 않으면 기존 값은 남지 않는다. 환경 파일을 다시 쓰기 때문이다. 의도된 동작이다(기본 OFF).
- 역할 ARN은 스크립트가 `aws iam get-role`로 조회한다. 하드코딩하지 않는다. 계정 ID는 `--account`로만 받으며 출력하지 않는다.

### Identity 연결 (미연결, A8)

- identityPort(가입 예약·계정 조회·가입 상태)는 이번 PR에서 만들지 않는다.
- 미연결 포트(`unconnectedIdentityPort`)는 호출되면 던진다. 가입 예약이 실패로 끝나며 거짓 성공을 내지 않는다.
- 운영자 재발송(SES)도 연결하지 않는다. `resend-invite`는 `not_configured`로 거부된다.

## 5. 시험

- `server/test/beta-lambda-entry.test.mjs` (7건): 공개 진입점 플래그 미지정 404, `true`·`1`·`ON`·`yes`도 404(정확히 `on`만 켬), `on`이면 경로가 열림, 운영자 API 이벤트 거부, 직접 invoke 허용, 재시도 없음 검사, 미연결 포트 실패.
- `scripts/test-lambda-pilot-script.mjs` P1–P3 (3건): 선택 OAuth 입력 미지정 시 미전달, 지정 시 전달, 잘못된 값 거부.
- `scripts/test-beta-lambda-deploy.mjs` (10건):
  - T1 기본값은 no-op, AWS 호출 0건
  - T2 `BETA_PUBLIC_API`가 켜진 값이면 거부, AWS 호출 0건
  - T2b 꺼진 값은 플래그 때문에 거부하지 않음
  - T3 실행 줄에 `add-permission`, `create-function-url-config`, API Gateway, `create-log-group`이 없음
  - T3b operator 선택 시 쓰기 호출 0건
  - T4 허용 목록 밖 함수·잘못된 환경 이름 거부, 정규 이름 사용
  - T5 `all`은 signup-link 누락으로 거부, 쓰기 호출 0건. T5b signup-link 단독도 거부
  - T6 계정 ID·ARN 리터럴과 기능 ON 값이 스크립트에 없음
  - T7 쓰기 호출이 생기면 진입점 검사 뒤에만 옴

## 6. 아직 안 된 것 (미구현·불명)

- 패키지 입력에 `server/beta` 추가 (`scripts/deploy/build-package.sh`): **보류**. 기존 시험 "build-package.sh의 입력 목록은 lambda-pilot.sh와 같다"가 두 목록의 일치를 요구한다. 추가하려면 MCP 패키지(lambda-pilot.sh)도 함께 바뀌어야 한다. Owner·Order 결정이 필요하다.
- 함수 생성·갱신 쓰기 단계: 미구현 (NOT_RUN).
- signup-link 진입점과 HTTP 경로: 없음 (A8과 묶여 별도 배정).
- 공개 함수 라우트 분리 (apply·invite-accept를 함수별로 나눌지 하나로 묶을지): Order·Infra 결정 대기. 현재는 같은 진입점을 쓴다.
- `devai_beta_function_arn` 입력, 기능 활성화, Infra Apply: 범위 밖.

## 7. Beta 전용 패키지 (RPL-525 추가)

- 명령: `server/deploy/beta-lambda-deploy.sh package --out <zip 경로>`. AWS를 부르지 않는다. `--enable`도 필요 없다.
- 내용: `server/beta`와 운영 의존성만. 추적 파일만 HEAD에서 꺼낸다. 커밋되지 않은 변경이 있으면 만들지 않는다.
- 공유 패키지 목록(`scripts/deploy/build-package.sh`, `server/deploy/lambda-pilot.sh`)은 바꾸지 않는다. MCP 패키지와 두 목록의 일치 시험은 그대로다.
- 오프라인 시험: `BETA_PACKAGE_SKIP_NPM=1`이면 의존성을 설치하지 않는다. 그 패키지는 운영용이 아니다.
- 함수 이름 예: DEV 이름은 `dev-platform-devai-beta-<함수>`이고, 역할은 Terraform 규칙 `<함수 이름>-exec`이다(`beta-devai-iam.tf:4`).
