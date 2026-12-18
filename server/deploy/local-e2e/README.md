# 로컬 통합 E2E 환경 (RPL-547 LOCAL E2E)

## 무엇을 위한 것인가

아직 병합되지 않은 여러 브랜치(Identity 인증 API, Identity Lambda 실행부, OAuth·MCP 서버, FE)를 **고정 SHA로 조합**해 한 컨테이너 안에서 실제로 띄우고, 가입 → 인증 → 로그인 → refresh → 로그아웃과 OAuth 시작, 실패 시나리오를 실제 호출로 확인한다. 통합 결함을 배포 전에 찾는 것이 목적이다.

- 이 문서의 모든 결과는 **LOCAL E2E**다. 실제 SES, IAM, API Gateway, SnapStart, 배포 도메인·TLS·CORS 설정, 실제 외부 OAuth 클라이언트(Claude·ChatGPT)는 **DEV E2E** 항목이며 여기서 PASS로 만들지 않는다 (`server/deploy/open-beta-e2e.md`).
- 가짜 응답·mock으로 PASS 처리하지 않는다. 실제 기동한 프로세스에 실제 HTTP/브라우저 요청을 보낸 결과만 PASS다.
- AWS를 호출하지 않는다. 자격증명은 시험용 더미 값(`local`)이다.

결과: `RESULTS-LOCAL.md`. 조합한 SHA: `lock.env`.

## 구성

| 구성 | 방식 | 실제인가 |
|---|---|---|
| DynamoDB | `amazon/dynamodb-local:2.5.2` 컨테이너(`compose.yml`, in-memory) | 실제 DynamoDB Local 엔진 |
| Redis 호환 | `valkey/valkey:9.1.2-alpine`(platform-services `docker-compose.identity-e2e.yml`과 같은 이미지·설정) | 실제 Valkey. 이 조합의 Identity(dynamodb 저장소)는 Redis를 쓰지 않는다 |
| Identity | platform-services `StreamLambdaHandler`(lambda 프로필, 실제 Spring 컨텍스트)를 `identity-shim/LocalApiGatewayShim.java`가 API Gateway 프록시 이벤트(payload 1.0)로 호출 | 실제 Lambda 실행부. API Gateway만 대역 |
| OAuth | `server/oauth/lambda-handler.mjs`와 같은 조립 경로(`createOAuthLambdaEntry` + `buildOAuthDeps`)를 `local-gateway.mjs`가 Function URL 이벤트(payload 2.0)로 호출 | 실제 oidc-provider·DynamoDB Local. SSM만 로컬 키로 대체 |
| MCP | `server/src/lambda.mjs`의 `handler`(OAuth Bearer 모드) | 실제 핸들러·검증기 |
| FE | FE 저장소의 Vite 개발 서버. 소스 스위치 두 개는 `fe-vite.config.mjs`가 변환으로만 켠다(저장소 파일 무수정) | 실제 FE 코드 |
| 브라우저 | Playwright Chromium. 호스트 매핑과 자체 서명 인증서 무시는 이 브라우저 컨텍스트에만 적용 | 실제 브라우저 |
| 이메일 인증 | Identity의 `sender=dev` 시험 전용 어댑터(`DevVerificationMailbox`). 코드는 하네스 보조 클래스가 여는 진단 경로로 꺼낸다 | 시험 전용 어댑터(요구 사항). 실제 SES는 DEV E2E |

### 호스트 이름과 TLS (왜 실제 도메인 이름을 쓰나)

FE는 `https://api.devai.ranikunlabs.com` 문자열과 정확히 같은 API Origin만, MCP는 `mcp.devai.ranikunlabs.com`만, OAuth issuer는 https만 받는다. 코드를 고치지 않으려고 **같은 이름**을 쓰고, DNS가 아니라 클라이언트 쪽 매핑으로 `127.0.0.1:443`(로컬 게이트웨이)에 보낸다. 이 이름들은 실제 DEV와 접속하지 않는다.

| 이름 | 로컬 대상 |
|---|---|
| `api.devai.ranikunlabs.com` | Identity(API Gateway 대역, 18081) |
| `oauth.devai.ranikunlabs.com` | OAuth Lambda 핸들러 |
| `mcp.devai.ranikunlabs.com` | MCP Lambda 핸들러 |
| `devai.ranikunlabs.com` | FE 개발 서버(15173). **가정**: 실제 DEV FE 도메인은 UNKNOWN이다. api·oauth와 같은 사이트(same-site)가 되도록 고른 자리 이름이다 |

- 자체 서명 인증서는 실행 시 `RUN_DIR`에 만든다(2일 유효, 커밋 금지). curl은 `--cacert`+`--resolve`(`curl-local.sh`), 브라우저는 `--host-resolver-rules` + `ignoreHTTPSErrors`(컨텍스트 한정)를 쓴다.
- 이 방식은 DEV의 도메인·인증서·TLS 검증을 **대신하지 않는다**.

### DEV와 다른 점

- API Gateway: DEV는 HTTP API payload 1.0 + 라우트 키 + 스로틀 + (설정에 따라) CORS다. 로컬 대역은 모든 경로를 `/{proxy+}`로 보내고 스로틀·한도·CORS가 없다. payload 모양(1.0)은 DEV와 같다(platform-infra `identity-lambda/main.tf` `payload_format_version = "1.0"`).
- CORS: 현재 코드·인프라에는 Identity Lambda 경로의 CORS 설정이 없다(`RESULTS-LOCAL.md` 결함 D-1). 기본은 CORS 없음이고, `CORS=1`(`LOCAL_GATEWAY_CORS=1`)은 **"DEV HTTP API에 이렇게 켠다"는 가정**을 게이트웨이에서 흉내 낸다(정확한 FE Origin 하나, credentials 허용, POST·Content-Type). 이 가정은 DEV 설정이 아니며 Owner 결정(G-9) 전이다.
- Lambda Function URL/함수 호출: OAuth·MCP는 이벤트를 핸들러에 직접 넘긴다(콜드 스타트·SnapStart·IAM 없음).
- SSM/Secrets Manager: OAuth 키 2개는 실행 시 생성한 값을 `getParameter`로 주입한다. Identity 서명·이메일 키는 하네스 보조 클래스(`identity-shim/local-profile`)가 실행마다 무작위 48바이트로 만든다. 저장소 소스는 고치지 않았고, Spring Boot AutoConfiguration 파일을 classpath에 얹는 방식이다. 값은 파일·로그에 쓰지 않는다.
- 이메일: 시험 전용 우편함. 진단 경로(`GET /__local-e2e/mailbox`, 카운터 `GET /__local-e2e/mailbox-counts`)는 하네스 classpath에만 있고 시스템 프로퍼티 `-Dlocal.e2e.enabled=true`(run-identity.sh가 넣는다)가 있을 때만 열리며 게이트웨이가 공개 호스트로 전달하지 않는다(shim 18081 직접 접속만). 제품 코드에 코드 반환 엔드포인트를 추가하지 않았다.
- 재시작: 컨테이너 `-inMemory`라 DynamoDB Local을 내리면 데이터가 사라진다.

## 테이블 정의 출처

모두 저장소 코드·시험·Terraform에 있는 정의를 `tables.mjs`에 그대로 옮겼다(이름 접두사 `local-platform-*`는 DEV의 `${env}-platform-*` 규칙을 따름).

| 테이블 | 키·인덱스 | 출처 |
|---|---|---|
| `local-platform-account-status` | HASH `accountId`(S) | platform-infra `environments/dev/platform/dynamodb-platform.tf:23-42`, 시험 `DynamoDbLocalIntegrationTest.java:80`, OAuth 읽기 키 `server/oauth/dynamo-adapter.mjs:538` |
| `local-platform-identity-handoff` | HASH `nonceHash`(S), TTL `ttl` | `dynamodb-platform.tf:44-62` |
| `local-platform-oauth-state` | HASH `pk`(S), GSI `grantId-index`(KEYS_ONLY)·`uid-index`·`userCode-index`(ALL)·`revoke-retry-index`(`retryPending` S, `nextAt` N, KEYS_ONLY), TTL `ttl`. 동의 테이블도 같은 테이블 | `dynamodb-platform.tf:79-186`, `server/deploy/oauth-lambda-deploy.sh:69`(동의 테이블 기본값=oauth-state) |
| `local-platform-identity` | HASH `pk`(S), RANGE `sk`(S), TTL `ttl` | platform-infra `feat/RPL-446-identity-lambda-dev-infra`(da117f1) `environments/dev/identity-lambda/main.tf:59-89`, 시험 `DynamoDbLocalIntegrationTest.java:81` |

만들지 않은 것: `snapshot-session-revocation`(참조가 시험 코드뿐).

## 소스 준비 (고정 SHA)

`lock.env`가 정본이다. 각 저장소를 `SRC_DIR` 아래 별도 worktree로 둔다(다른 작업 worktree는 건드리지 않는다).

```
platform-services-auth  PS_AUTH_API_SHA 위에 PS_LAMBDA_SHA를 merge한 로컬 브랜치(push 금지) = PS_AUTH_INTEG_SHA
oh-my-ai                OMA_SERVER_SHA (cd server && npm ci)
oh-my-ai-fe             FE_SHA (pnpm install --frozen-lockfile)
```

`up.sh`는 worktree HEAD가 lock과 다르면 시작하지 않는다. **새 HEAD가 오면**: `lock.env`의 해당 SHA를 바꾸고, 해당 worktree에서 `git checkout --detach <SHA>`(Identity는 새 인증 API SHA 위에 Lambda 브랜치를 다시 merge해 `PS_AUTH_INTEG_SHA`를 갱신)한 뒤 `down.sh` → `up.sh`.

## 사용

```
export SRC_DIR=... RUN_DIR=...
CORS=1 bash up.sh                       # 컨테이너 + 테이블 + Identity + 게이트웨이 + FE (health는 시작 조건일 뿐 PASS 아님)
LOCAL_E2E_RUN_DIR=$RUN_DIR bash probe-oauth-start.sh   # OAuth 시작 + MCP 무토큰 거부
LOCAL_E2E_RUN_DIR=$RUN_DIR node auth-e2e.mjs           # 인증 API 실제 호출 시나리오(가입~로그아웃, 실패 시나리오)
LOCAL_E2E_RUN_DIR=$RUN_DIR node fe-browser-e2e.mjs     # 브라우저 시나리오(Playwright, HTTPS_PROXY 환경변수는 스크립트가 브라우저에서만 비운다)
RUN_DIR=$RUN_DIR bash down.sh
```

Identity 단독 시험(실제 DynamoDB 엔진): `./gradlew -p platform-core :identity:test --tests '*DynamoDbLocalIntegrationTest' --offline`(Testcontainers가 Docker로 `amazon/dynamodb-local:2.5.2`를 띄운다).

## 알려진 한계

- 동의 이후 흐름은 4차에서 `browser-full-e2e.mjs`로 실행했다(`RESULTS-LOCAL.md` 4차). 연결 해제는 consume이 incomplete로 끝나 회수 효력이 없다(`RESULTS-LOCAL.md`).
- 만료 토큰 시험은 저장된 토큰의 만료 필드를 DynamoDB Local에서 직접 과거로 바꾸는 대체 절차다. 발급 TTL(30분)이 실제로 그 값인지는 증명하지 않는다.
- 인증 시나리오의 시계 의존 항목(코드 만료, refresh 만료, 쿨다운)은 시간 주입 수단이 없어 만료를 기다려야 한다. 이번에는 돌리지 않았다.
- 동시성 시험은 8개 동시 요청 1회씩이다(통계적 보장이 아니다).

## 선택 스위치 (로컬 전용, 기본 꺼짐)

- `LOCAL_DISCONNECT=true bash up.sh`: 연결 해제 스위치를 켠다(OAuth `OAUTH_DISCONNECT_ENABLED`, Identity `PLATFORM_IDENTITY_DISCONNECT_ENABLED`). 인증 API 66ee051부터 Dev AI 단독 구성에서도 핸드오프가 열린다(`RESULTS-LOCAL.md`).
- `LOCAL_RECONSENT_URL=https://devai.ranikunlabs.com/reconsent bash up.sh`: OAuth `OAUTH_RECONSENT_URL`을 설정한다. 로컬로 해석되는 https 주소만 쓴다(외부 주소 금지). 브라우저 시험은 같은 값을 환경변수로 받아 판정을 나눈다.
- 브라우저 시험은 `OMA_SERVER_DIR=<SRC_DIR>/oh-my-ai/server`가 필수다(기본 경로 없음). 실행 요약은 `$LOCAL_E2E_RUN_DIR/RUN-LOG.md`에 쓰인다(비밀값 제외). 저장소의 `RUN-LOG.md`는 그 요약을 수동으로 옮긴 것이다.
- `LOCAL_IDENTITY_MODE=lambda|bypass bash up.sh`: Identity 기동 방식. 기본 `lambda`는 우회 없이 제품 진입점(StreamLambdaHandler, lambda 프로필)을 그대로 쓰고 `PLATFORM_ENVIRONMENT=dev`, `dev-ai-auth.environment=dev`로 가드를 통과한다(하네스 보조 클래스는 프로필이 아니라 `-Dlocal.e2e.enabled=true`로 켠다). `bypass`는 기존 D-6 우회(`SHIM_PROFILE_ONLY=local` + `SPRING_CONFIG_IMPORT`)를 그대로 남긴 경로다. 실행한 방식은 `$RUN_DIR/identity-mode`에 남고 브라우저 시험의 `RUN-LOG.md` 머리말로 옮겨진다. RESULTS에는 그 값을 적는다. `lambda`로 실제 기동한 적은 아직 없다(NOT_RUN, 첫 실행에서 확인).
- `ATTEMPT_LOCKOUT_SECONDS=<초> bash up.sh`(인증 API 998210e 이상): 인증 코드 시도 상한 뒤 임시 제한 시간(제품 기본 900초)을 줄여 경과 구간을 확인한다. 브라우저 시험에도 같은 값을 주면 B-LOCK-5가 경과 뒤 재발급·인증까지 확인한다. 값을 주지 않으면 B-LOCK-5는 INFO다. `MAX_ATTEMPTS`(기본 5)는 서버와 시험이 같은 값이어야 한다.
- `LOGIN_LOCKOUT_SECONDS=<초> ATTEMPT_LOCKOUT_SECONDS=<초> bash up.sh`(a7ca0e65 이상, 기본 꺼짐): 로그인 실패 잠금·인증 코드 시도 잠금 시간을 줄여 띄운다. 같은 값으로 `lock-e2e.mjs`를 실행하면 기본 시나리오 대신 만료 시나리오(B-LOGIN-LOCK-EXPIRE, B-LOCK-EXPIRE)만 실행한다. 900초 자체 경과 검증은 아니다(5 이상 60 이하만 허용).
- compose 프로젝트 이름은 `rpl547-<RUN_DIR 이름>`이다. `down.sh`는 pid 파일의 프로세스 cmdline이 맞을 때만 종료한다.
- 예전 compose 이름(`rpl547-local-e2e`)으로 남은 컨테이너는 `docker compose -p rpl547-local-e2e down -v`로 정리한다.
