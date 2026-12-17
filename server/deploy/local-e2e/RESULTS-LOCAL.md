# LOCAL E2E 결과 (RPL-547)

- 범위: 로컬 통합 E2E만. 실제 SES·IAM·API Gateway·SnapStart·배포 도메인·실제 외부 OAuth 클라이언트는 **DEV E2E**이며 이 표에 PASS로 넣지 않는다.
- 조합한 SHA(`lock.env`): platform-services 인증 API `6b861c43` + Lambda 실행부 `914c76c1`의 로컬 merge `e08e7da1`(충돌 없음, push 안 함) / oh-my-ai 서버 `035af491`(#501 `8fa3a009` 위) / FE `82030d17`.
- 실행 환경: 이 컨테이너(Docker 29.9.3, Java 21.0.13, Node 22.23.5). 실행일 2026-12-17. 모든 PASS는 실제 프로세스에 실제 HTTP·브라우저 요청을 보낸 관측이다. 모의·가짜 응답 없음.
- 증거 규칙: 토큰·쿠키 값·코드·비밀번호는 기록하지 않았다.

## 1. 요약

| 구간 | PASS | FAIL | NOT_RUN/BLOCKED |
|---|---|---|---|
| 기동·health(시작 조건) | 4 | 1(집계 health 503) | 0 |
| DynamoDbLocalIntegrationTest(실제 엔진) | 6/6 | 0 | 0 |
| 인증 HTTP API 실제 호출(`auth-e2e.mjs`) | 21 | 0 | 0 |
| OAuth 시작·MCP 거부(`probe-oauth-start.sh`) | 4 | 0 | 0 |
| 브라우저(`fe-browser-e2e.mjs`, CORS 가정 켬) | 9 | 1(B2c) | 1(B4b) |
| 브라우저(CORS 없음 = 현재 코드·인프라) | 3 | 2(B2c, B3a) | 후속 전부 BLOCKED |
| OAuth 동의 이후 ~ MCP 도구 호출 ~ OAuth refresh ~ 회수 | 0 | 0 | BLOCKED(알려진 결함 1·2·3) |

## 2. 단계별 결과

### 2.1 기동 (시작 조건. E2E PASS 아님)

| ID | 확인 | 결과 | 근거 |
|---|---|---|---|
| L-0a | DynamoDB Local + Valkey 컨테이너 기동, 테이블 4개 생성 | PASS | `tables.mjs`: "테이블 4개 생성", `valkey-cli ping`=PONG |
| L-0b | Identity(lambda 프로필 + 인증 API 설정) 기동 | PASS | `/actuator/health/readiness` 200 `UP`, 로그 `LOCAL_API_GATEWAY_SHIM_READY` |
| L-0c | OAuth 공급자 조립(DynamoDB Local + 로컬 키) | PASS | `GET /.well-known/oauth-authorization-server` 200(메타데이터 본문), PRM 200 |
| L-0d | FE 개발 서버 + 게이트웨이 경유 첫 화면 | PASS | 브라우저 B1: 200, 제목 확인 |
| L-0e | Identity 집계 `/actuator/health` | **FAIL** | 503 `{"status":"DOWN"}`. liveness·readiness는 UP. 로그에 `DataRedisReactiveHealthIndicator: Redis health check failed`(결함 D-2) |

### 2.2 DynamoDbLocalIntegrationTest (실제 DynamoDB Local 엔진)

| ID | 결과 | 근거 |
|---|---|---|
| L-IT | **PASS 6/6** (인증 API+Lambda 합본 `e08e7da1`와 Lambda+기반 합본 `7c7d3d22` 두 조합 각각) | `./gradlew -p platform-core :identity:test --tests '*DynamoDbLocalIntegrationTest' --offline --rerun-tasks`, 결과 XML `tests=6 skipped=0 failures=0 errors=0`. 이 시험은 Testcontainers로 `amazon/dynamodb-local:2.5.2`를 직접 띄운다 |
| L-IT2 | 새 Dynamo 어댑터(가입·인증·로그인·refresh·로그아웃)를 실제 엔진에서 | PASS(아래 2.3). 정리: 계정·인증·refresh·감사 항목이 실제 DynamoDB Local에 쓰였음을 스캔으로 확인(identity 테이블 22개 항목: ACCT·RT·LOGIN·EMAIL·GRANT_PENDING 접두, account-status 1개) |

### 2.3 인증 HTTP API (실제 호출, `auth-e2e.mjs`, 21/21 PASS)

경로: 클라이언트 → 로컬 HTTPS 게이트웨이 → API Gateway 대역(payload 1.0) → 실제 `StreamLambdaHandler` → 실제 DynamoDB Local.

| ID | 시나리오 | 결과 | 관측 |
|---|---|---|---|
| A1 | 가입 | PASS | 201 `verification_required` |
| F1 | 중복 가입(같은 loginId·email) | PASS | 409 `CONFLICT` |
| F1b | 같은 email·다른 loginId / 같은 loginId·다른 email | PASS | 둘 다 409 |
| A2 | 인증 전 로그인 거부 | PASS | 403 `DEV_AI_NOT_GRANTED`, refresh 쿠키 없음 |
| A3a/b | 인증 코드 발송, 시험 우편함에서 코드 확인 | PASS | 202, 코드 존재 |
| F5 | 틀린 코드 | PASS | 400 `INVALID_REQUEST` |
| A4 | 올바른 코드로 인증 | PASS | 200 `verified` |
| F3 | 틀린 비밀번호 | PASS | 401 `UNAUTHENTICATED` |
| F2·F2b | 승인되지 않은/없는 Origin | PASS | 403 `CSRF_INVALID`, 쿠키 없음 |
| A5 | 로그인: Access + refresh 쿠키 | PASS | 200 |
| A5b | 쿠키 속성 | PASS | `__Secure-` 접두, HttpOnly, Secure, Path, SameSite=Lax, Max-Age |
| A5c | Access JWT 형식 | PASS | alg=HS256, iss·aud가 확정안과 일치, 수명 1800초, 클레임 키 aud,exp,iat,iss,jti,sub |
| A6 | refresh 회전 | PASS | 200, 새 쿠키 |
| F6 | 회전된 옛 refresh 재사용 | PASS | 401 `invalid_grant` |
| F6b | 재사용 감지 뒤 최신 쿠키도 무효(가족 폐기) | PASS | 401. 계약 기대(폐기)와 같은지는 계약 확인 필요 |
| A7·A8 | 로그아웃 → 쿠키 삭제, 로그아웃 뒤 refresh 거부 | PASS | 200 `refresh_session_closed`/삭제 쿠키, 401 |
| F4a | 같은 refresh 쿠키 동시 8회 | PASS | 200이 정확히 1회, 나머지 401 |
| F4b | 로그아웃·refresh 동시 경쟁 | PASS(약한 증거) | logout 200, refresh 401, 이후 어떤 쿠키로도 401. 이번 실행에서는 로그아웃이 먼저 이겨 "refresh가 먼저 이긴 뒤 로그아웃" 순서를 관측하지 못했다 |

주의: A2는 "인증 전 거부"이지만 응답 코드가 `DEV_AI_NOT_GRANTED`다(인증 여부를 구분하지 않음, 계약 문구 확인 필요).

### 2.4 OAuth 시작 구간·MCP 거부 (`probe-oauth-start.sh`, Identity 불필요 구간)

| ID | 확인 | 결과 | 관측 |
|---|---|---|---|
| L-OAUTH-1 | `/authorize` 시작 | PASS | 303 → `/interaction/<uid>`, 상호작용 쿠키 |
| L-OAUTH-2 | 로그인 프롬프트 → Identity(FE) 로그인 주소 302, 바인딩 쿠키 | PASS | 302 → `https://devai.ranikunlabs.com/login`, 쿼리 키 `bindingHash,clientId,interactionUid,scope`, 쿠키 `__Host-devai_bind` |
| L-MCP-1 | MCP 무토큰 | PASS | 401 + `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource"` |
| L-MCP-2 | MCP 존재하지 않는 Bearer | PASS | 401(실제 DynamoDB Local 조회 후 거부) |

### 2.5 브라우저 (Playwright Chromium, `fe-browser-e2e.mjs`)

CORS 가정을 켠 실행(`CORS=1`, DEV에는 없는 가정):

| ID | 시나리오 | 결과 | 관측 |
|---|---|---|---|
| B1 | FE 첫 화면 | PASS | 200 |
| B2 | 브라우저 OAuth 시작이 FE `/login`에 도착 | PASS | 쿼리 키 `bindingHash,clientId,interactionUid,scope` |
| B2b | 바인딩 쿠키 저장 | PASS | Secure·HttpOnly·Path=/, SameSite=Lax |
| B2c | FE가 OAuth 진입 쿼리를 받아들임 | **FAIL** | "연결 요청 정보가 올바르지 않아요" 표시 = 알려진 결함 1(FE `/login` 파서가 `scope` 쿼리를 거부) |
| B3a·B3b | 브라우저 fetch로 가입·인증(실제 CORS 경로) | PASS | 201, 200 |
| B4a | 로그인 화면에서 실제 제출 → refresh 쿠키 저장 | PASS | HttpOnly·Secure·SameSite=Lax·Path=/api/v1/auth/dev-ai/session |
| B4b | 로그인 성공 뒤 동의 화면 이동 | NOT_RUN | B2c 실패로 OAuth 진입값 없이 로그인만 확인 |
| B5a~c | 브라우저 refresh(쿠키 자동 전송) → 로그아웃(쿠키 삭제) → refresh 거부 | PASS | 200, 200+쿠키 삭제, 401 |

CORS 없음(현재 코드·인프라 그대로, `CORS=0`): B3a(브라우저 fetch 가입) **FAIL** — `blocked by CORS policy`(결함 D-1). 이후 단계는 BLOCKED.

### 2.6 OAuth 동의 이후 (BLOCKED)

| 항목 | 상태 | 사유 |
|---|---|---|
| 동의 화면·동의 토큰 확인 | BLOCKED | 알려진 결함 1(FE scope), 2(Identity G2·G4 scope 처리 없음), 3(Identity 동의 토큰 저장소가 Redis 구현뿐이며 `store=dynamodb`와 조합 불가: `IdentityDynamoStoreConfiguration.RELATIONAL_ONLY_FLAGS`, `IdentityAuthConfiguration`이 Redis 어댑터를 만듦) |
| 인가 코드 → 토큰 교환 | BLOCKED | 위 선행 단계 |
| MCP 도구 호출(성공 경로) | BLOCKED | 유효한 OAuth Access가 없다(지어낸 토큰은 쓰지 않는다) |
| 만료 토큰 거부(MCP) | NOT_RUN | 유효 토큰 발급 불가. 시간 주입 수단 없음 |
| OAuth refresh 재사용·회수 경쟁 | BLOCKED | 동일 |
| 연결 해제·회수 후 MCP 거부 | BLOCKED | 동일 |

## 3. 발견한 통합 결함

수정하지 않았다. 해당 저장소 Writer에게 전달할 목록이다.

| ID | 저장소·위치 | 증상 | 추정 원인 | 구분 |
|---|---|---|---|---|
| D-1 | platform-services Identity Lambda + platform-infra identity-lambda(API Gateway HTTP API) | 브라우저(FE Origin → API Origin) 요청이 `blocked by CORS policy`. 서버가 CORS 응답 헤더를 주지 않는다. refresh 쿠키 흐름은 `credentials:'include'`라 `Access-Control-Allow-Credentials: true`와 정확한 Origin이 필요하다 | Identity Lambda에도, `identity-lambda/main.tf`에도 CORS 설정이 없다. gateway-app의 `DevAiCorsConfiguration.kt`는 Lambda 경로를 거치지 않고 `allowCredentials=false`다. Owner 결정 G-9와 연결 | 신규 |
| D-2 | platform-services lambda 프로필 | 집계 `/actuator/health`가 항상 503(`DOWN`). liveness·readiness는 UP | 로그: `DataRedisReactiveHealthIndicator: Redis health check failed`. lambda 프로필은 Redis를 쓰지 않는데 Redis 헬스 지표가 켜져 있다(추정). 집계 health를 헬스체크로 쓰면 항상 실패 | 신규(원인 추정, Redis 제거로 UP 되는지는 확인 안 함) |
| D-3 | oh-my-ai-fe | FE 인증 연동 스위치 두 개(`DEVAI_AUTH_ENABLED`, `BETA_PUBLIC_API_ENABLED`)가 소스 상수라 빌드 변수로 켤 수 없다. 로컬 E2E는 빌드 변환(`fe-vite.config.mjs`)으로만 켰다 | 설계 | 정보 |
| D-4 | platform-services 문서 | `docs/runbooks/identity-lambda-runner.md`의 환경변수 표에 `platform.identity.dev-ai-auth.*`가 없다. 이 값들은 환경변수 `PLATFORM_IDENTITY_DEVAIAUTH_*`(대시 제거)로 정상 바인딩됨을 이번에 확인했다(`ALLOWEDORIGINS_0` 포함). platform-infra 주석의 "Spring relaxed binding NOT verified"는 이 키 형식에 한해 확인됨 | 문서 누락 | 정보 |
| D-5 | platform-services 인증 API | 현재 `sender=ses` 경로는 항상 `UnsupportedOperationException`(골격). DEV E2E S3(실제 SES)는 이 골격이 채워져야 가능 | 구현 전 | 정보 |
| K-1 | oh-my-ai-fe | 알려진 결함 1: `/login`이 `scope` 쿼리를 거부(B2c로 재현) | Writer 수정 중 | 알려진 |
| K-2 | platform-services | 알려진 결함 2: Identity G2·G4 scope 처리 없음 | Writer 수정 중 | 알려진(이번 환경에서는 K-3에 막혀 도달 못 함) |
| K-3 | platform-services | 알려진 결함 3: 동의 토큰 저장소가 Redis뿐 | 확인 중 | 알려진 |

## 4. DEV E2E로 분리된 항목 (여기서 PASS로 만들지 않음)

실제 SES 발송·도메인 인증, IAM 실행 역할·테이블 권한(`dynamodb:*` 최소 권한 포함), 실제 API Gateway(라우트·스로틀·payload 1.0 실동작·CORS 설정), Lambda/SnapStart(콜드 스타트·restore 후 `SecureRandom`·연결), 실제 배포 도메인과 TLS 인증서, Secrets Manager/SSM 실제 조회, 실제 외부 OAuth 클라이언트(Claude·ChatGPT)의 DCR·콜백·재동의, DEV PROD 분리(G-5 시험 어댑터 부재 확인), 실제 same-site 쿠키 동작(실제 FE 도메인 확정 후), 운영 지표·알람.

## 5. 이번에 실행하지 않은 시나리오(LOCAL로 가능하지만 미실행)

- 인증 코드 만료·최대 시도 횟수 초과·재발송 쿨다운, refresh 만료, Access 만료: 시간 경과 또는 시간 주입이 필요하다. `MAX_ATTEMPTS`·`CODE_TTL_SECONDS`·`RESEND_COOLDOWN_SECONDS` 환경변수로 짧게 줄여 후속 실행할 수 있다(`run-identity.sh`).
- 가입 후 `pending-window`(미인증 계정 선점 해제) 경과 시나리오.
