# 원격 하네스 람다 파일럿 실행 절차 (RPL-292)

이 문서는 Owner 맥에서 원격 하네스 MCP 서버를 AWS Lambda 함수 URL로 올리는 절차다. 목적은 인터넷에서 토큰 없이 호출하면 막히고, 토큰이 있을 때만 도구가 응답하는지 실제 환경에서 확인하는 것이다.

현재 상태
- 이 문서와 `scripts/remote-harness/lambda-pilot.sh`는 작성과 로컬 정적 검사만 끝났다.
- AWS에서 실행한 적은 없다 (NOT_RUN). 실행은 Owner가 맥에서 직접 한다.
- 실계정에서 함수 URL이 401을 돌려주는지는 아직 확인되지 않았다 (NOT_RUN).

관련 문서: 로컬 클라이언트 연결 시험은 `docs/architecture/remote-harness-local-client-test.md`, 람다 연결부 구현은 `server/README.md`의 "람다 연결부" 절.

## 1. 준비

- AWS CLI v2가 맥에 설치되어 있고, 대상 계정에 로그인되어 있어야 한다 (`aws sts get-caller-identity`가 계정 ID를 돌려줘야 한다).
- 필요한 권한: Lambda, IAM 역할 생성과 정책 연결, CloudWatch Logs 로그 그룹, AWS Budgets, `sts:GetCallerIdentity`.
- `zip`, `npm`(Node 22 이상), `openssl`, `curl`이 필요하다.
- 저장소를 최신 `master` 기준으로 맞춘다. 패키지는 저장소의 `server/`, `scripts/lib/`, `contracts/`에서 만든다.
- 리전은 직접 고른다. 기본값은 없다 (예: `ap-northeast-2`).
- 예산 알림을 받을 이메일을 정한다. 문서·커밋에 쓰지 않고 환경변수로만 넘긴다.

## 2. 명령 순서

모든 명령은 저장소 루트에서 실행한다. 환경변수 값은 명령 앞에 붙이고, 셸 히스토리에 남기기 싫으면 `read -s`로 따로 넣는다.

```bash
# 1) 로컬 패키지만 만들기 (AWS 호출 없음, 선택)
scripts/remote-harness/lambda-pilot.sh package

# 2) 배포 (계정·리전·리소스 목록을 먼저 보여 준다, 마지막에 yes 입력)
AWS_REGION=ap-northeast-2 BUDGET_EMAIL=<알림 이메일> scripts/remote-harness/lambda-pilot.sh deploy

# 3) 검증 (토큰 없이 401, 예약 동시성 2)
AWS_REGION=ap-northeast-2 scripts/remote-harness/lambda-pilot.sh verify
```

- verify가 401이 아니라 403을 내면 공개 호출 권한 누락을 먼저 의심한다. 권한은 `lambda:InvokeFunctionUrl`과 `lambda:InvokeFunction`(함수 URL 경유) 두 개가 필요하다.

- `deploy`는 다시 실행해도 된다. 코드와 설정을 갱신하고, 이미 있는 리소스는 건너뛴다.
- 배포 중 토큰을 새로 만든다 (`~/.config/oh-my-ai/remote-harness-pilot.token`, 권한 600). 값은 화면에 나오지 않는다.
- 재배포는 기존 토큰을 유지한다. 토큰을 바꾸는 것은 `rotate-token`뿐이다.
- `deploy`와 `destroy`, `rotate-token`은 터미널에서 `yes`를 직접 입력해야 진행한다. 파이프나 `yes |` 같은 방식은 막힌다. 옵션으로 건너뛰는 플래그는 없다.

토큰을 쓰는 클라이언트 설정(로컬 클라이언트 시험 문서 참고)에는 파일 내용을 셸로 읽어 넣는다.

```bash
export REMOTE_HARNESS_PILOT_TOKEN="$(cat ~/.config/oh-my-ai/remote-harness-pilot.token)"
```

토큰 값을 채팅, 이슈, 커밋, 문서에 붙여 넣지 않는다.

## 3. 긴급 중지 순서

문제가 보이면 아래 순서를 따른다.

1. `stop`: 예약 동시성을 0으로 낮춘다. 이후 호출은 모두 스로틀된다 (HTTP 429). 함수는 남아 있다.
2. 함수 URL 삭제: 공개 주소 자체를 없앤다. `destroy`를 쓰거나 콘솔·CLI로 함수 URL 설정만 지운다.
3. 필요하면 `destroy`로 나머지를 전부 지운다.

`stop`을 먼저 쓰는 이유: 동시성 0이면 URL을 지우기 전에도 모든 호출이 스로틀된다. 재개는 `start`(동시성 2)다. 동시성 0 상태에서 `verify`는 실패하는 것이 정상이다.

```bash
AWS_REGION=ap-northeast-2 scripts/remote-harness/lambda-pilot.sh stop
AWS_REGION=ap-northeast-2 BUDGET_EMAIL=<알림 이메일> scripts/remote-harness/lambda-pilot.sh destroy
```

## 4. 토큰 교체

```bash
AWS_REGION=ap-northeast-2 scripts/remote-harness/lambda-pilot.sh rotate-token
```

- 교체 즉시 이전 토큰은 401이 된다. 클라이언트 설정도 새 값으로 바꿔야 한다.
- 교체 중 실패하면 로컬 파일과 함수 값이 달라질 수 있다. `deploy`를 다시 실행하면 파일 값으로 맞춰진다.
- 이전 토큰 백업은 만들지 않는다.

## 5. 비용 주의

- 예약 동시성은 속도 상한(rate cap)이다. 비용 상한(cost cap)이 아니다. 동시 실행 수만 막고, 요청 수나 실행 시간 합계는 막지 않는다.
- 예산 알림은 실시간이 아니다. 비용 집계 지연이 있어서 한도를 넘은 뒤 알림이 올 수 있다.
- 예산 알림은 실제 비용이 100%를 넘을 때(초과) 보낸다. 100%에 정확히 도달했을 때는 보내지 않는다.
- 예산은 계정 전체 비용 기준이다. 이 함수만 따로 세지 않는다. 같은 계정의 다른 비용도 포함된다.
- 함수 URL은 인증 없이 열리므로, 토큰이 틀린 요청도 함수 호출 비용과 동시성 슬롯을 쓴다 (`server/README.md` 한계 항목 참고).
- 로그 보존은 7일이다. 그 이상 보관이 필요하면 별도 결정이 필요하다.

## 6. 확인되지 않은 항목

아래는 이 문서를 쓴 시점에 실계정에서 확인하지 않았다.

- 함수 URL 공개 호출 권한은 두 개(`lambda:InvokeFunctionUrl`, `lambda:InvokeFunction` 함수 URL 경유)를 AWS 문서(urls-auth) 기준으로 설정한다. 실계정에서 두 권한으로 401이 나오는지는 아직 확인하지 않았다 (NOT_RUN).
- Budgets API의 엔드포인트 리전(스크립트는 `us-east-1`을 쓴다). 실계정 확인 전이다.
- 패키지는 저장소 상대 경로(`server/src`, `scripts/lib`, `contracts`)를 그대로 담는다. `server/src/tools`가 이 경로를 상대로 읽기 때문이다. 람다 핸들러는 `server/src/lambda.handler`다.

## 7. 이번 변경의 한계

- 실제 배포와 함수 URL 검증은 하지 않았다 (NOT_RUN).
- 테스트 스크립트(`scripts/remote-harness/test-lambda-pilot.sh`)는 AWS·curl·npm을 stub으로 바꿔 실행한다. `scripts/test-*` 자동 탐지 대상이 아니므로 CI에서는 돌지 않는다.
- 토큰은 Lambda 환경변수에 들어간다. 함수 설정을 읽을 수 있는 IAM 주체는 토큰을 읽을 수 있다. 로그인 도입(5단계) 전까지의 시범용 구성이다.
- 예산은 계정 전체 비용 기준이라 이 함수만 세지 않는다. 같은 계정의 다른 비용이 알림을 울릴 수 있다.
- destroy는 예산을 고정 이름(`<함수명>-cost-1usd`, `<함수명>-cost-5usd`)으로만 찾아 지운다. FUNCTION_NAME을 바꿔 만든 예산은 자동으로 지워지지 않는다.
- verify의 401은 서버가 인증을 막는다는 뜻일 뿐이다. 토큰 값이 맞는지는 증명하지 않는다. 200 경로(토큰 있는 호출)는 로컬 클라이언트 연결 시험 문서의 단계로 확인한다.
