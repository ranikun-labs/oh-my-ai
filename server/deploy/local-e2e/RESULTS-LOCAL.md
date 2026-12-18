# LOCAL E2E 결과 (RPL-547)

- 범위: 로컬 통합 E2E만. 실제 SES·IAM·API Gateway·SnapStart·배포 도메인·실제 외부 OAuth 클라이언트는 **DEV E2E**이며 이 표에 PASS로 넣지 않는다.
- 당시 lock 값(1차 실행 시점, 현재 lock.env와 다름): platform-services 인증 API `6b861c43` + Lambda 실행부 `914c76c1`의 로컬 merge `e08e7da1`(충돌 없음, push 안 함) / oh-my-ai 서버 `035af491`(#501 `8fa3a009` 위) / FE `82030d17`.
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

---

# 2차 결과 (새 HEAD)

- 당시 lock 값(2차 실행 시점, 현재 lock.env와 다름): platform-services 인증 API `e1a30ca09fb8d6a05ff101a634bc0488037cc4a6` + Lambda 실행부 `914c76c1`의 로컬 merge `356722f993165e20c8836097dfee3862caa69240`(`integ/RPL-446-local-auth2`, 충돌 없음, push 안 함) / FE `24702174847fb8c74334255832cc5e3267627995` / oh-my-ai 서버 `035af491`(1차와 같음). 당시 lock.env가 이 값이었다(현재 lock.env는 다르다).
- 게이트웨이는 `CORS=0`(CORS 가정 끔)로 띄웠다. 로컬 게이트웨이는 CORS 헤더를 덧붙이지 않는다.
- 1차 결과(위)는 그대로 둔다. 1차와 2차 사이에 인증 API가 바뀐 사항: CORS를 Identity가 직접 응답, 인증 코드 시도 상한·쿨다운 추가.

## 2.1 D-1 CORS 해결 여부: 해결됨 (LOCAL 기준)

| ID | 확인 | 결과 | 근거 |
|---|---|---|---|
| R2-CORS-1 | 게이트웨이가 CORS 헤더를 덧붙이지 않고, 응답 헤더가 중복되지 않음 | PASS | `CORS=0`로 curl: 허용 Origin의 프리플라이트 200에 `access-control-allow-origin`·`-credentials: true`·`-methods: POST,OPTIONS`·`-headers: content-type`·`-max-age: 600`이 각 1개씩. 실제 POST(401)에도 ACAO 1개 |
| R2-CORS-2 | 허용되지 않은 Origin | PASS | 프리플라이트 403, POST 403 평문 `Invalid CORS request`, ACAO 없음 |
| R2-CORS-3 | CORS 가정 없이 브라우저 가입부터 로그아웃까지 | PASS | 아래 2.3(B3a~B5c 전부 PASS) |

변경 관측: 허용되지 않은 Origin의 응답이 이전의 JSON `CSRF_INVALID`에서 CORS 필터의 평문 403으로 바뀌었다(Origin 없는 요청 F2b는 이전처럼 403). 시험 F2 기준을 "403 + 쿠키 없음 + ACAO 없음"으로 바꿨다(거부 판정은 같고 응답 형식 변경에 맞춘 것). 계약이 `CSRF_INVALID` 본문을 요구하면 불일치다(계약 확인 필요).

## 2.2 인증 HTTP API 다시 실행 (`auth-e2e.mjs`): 21/21 PASS

1차와 같은 21건이 모두 PASS했다(가입, 중복 가입 3종, 인증 전 거부, 틀린 코드, 인증, 틀린 비밀번호, Origin 거부 2종, 로그인·쿠키 속성·JWT 형식, refresh 회전, 옛 refresh 재사용과 가족 폐기, 로그아웃과 그 뒤 거부, 동시 refresh 8회 중 200 정확히 1회, 로그아웃·refresh 경쟁). F4b가 약한 증거라는 점도 같다.

## 2.3 브라우저 (`fe-browser-e2e.mjs`, CORS 가정 끔): 11/11 PASS

| ID | 결과 | 비고 |
|---|---|---|
| B1·B2·B2b | PASS | 1차와 같음 |
| B2c FE가 OAuth 진입 쿼리(scope 포함)를 받아들임 | **PASS** (1차 FAIL) | 알려진 결함 K-1 해결 확인 |
| B3a·B3b 브라우저 fetch 가입·인증 | PASS | CORS 가정 없이 통과 |
| B4a 로그인 제출 → refresh 쿠키 | PASS | HttpOnly·Secure·SameSite=Lax·Path=/api/v1/auth/dev-ai/session |
| B4b 로그인 뒤 `/oauth/consent` 이동 | **PASS** (1차 NOT_RUN) | OAuth 진입값이 FE까지 이어짐 |
| B5a~c refresh·로그아웃·로그아웃 뒤 거부 | PASS | 200, 쿠키 삭제, 401 |

OAuth 시작 구간(`probe-oauth-start.sh`)도 4건 PASS(1차와 같음).

## 2.4 시도 상한·쿨다운·코드 만료 (`attempts-e2e.mjs`, MAX_ATTEMPTS=3, COOLDOWN=1초, CODE_TTL=6초)

| ID | 시나리오 | 결과 | 근거 |
|---|---|---|---|
| T1a | 동시 오답 9회 | PASS | 전부 400 |
| T1b | 상한(3회) 소진 뒤 올바른 코드 | PASS | 400(거부) |
| T2a~c | 소진 뒤 재발급 시도 | 관측(INFO) | 쿨다운 경과 후 재요청은 202지만 **새 코드가 발급되지 않았고**, 그 뒤 올바른 코드 확인은 400. 코드 TTL이 지난 뒤 재요청·확인도 복구되지 않았다. 즉 상한을 소진한 계정은 이 관측 시간(약 8초 이상) 안에서 재발급으로 풀리지 않는다("재발급 뒤에도 누적" 쪽). 영구 잠금인지는 확인하지 못했다 |
| T3a | 쿨다운 안 즉시 재요청 | PASS | 202, 코드 불변 |
| T3b | 쿨다운 경과 뒤 재요청 | PASS | 코드 변경 |
| T4a | 코드 만료(6초) 뒤 올바른 코드 | PASS | 400 |
| T4b | 대조군: 만료 전 올바른 코드 | PASS | 200 |

## 2.5 OAuth 동의 단계 (한 번만 시도, `consent-attempt.mjs`): BLOCKED

- 브라우저로 OAuth 시작 → 로그인(UI) → `/oauth/consent` 도착까지 PASS(`authorize 303 → interaction 302 → session/login 200`).
- 동의 화면의 버튼이 `허용하기 · 준비 중`, `거부하기 · 준비 중`으로 **비활성**이다. 클릭이 30초 타임아웃으로 실패했고, 그 사이 브라우저는 동의 관련 API·OAuth 요청을 한 번도 보내지 않았다. 즉 막힌 구간은 FE 동의 화면의 준비 중 상태(FE 가용성 상수 계열, 이 하네스는 해당 상수를 켜지 않았다)이며 Identity 동의 컨트롤러까지 가지 못했다.
- 따라서 Identity 동의 컨트롤러(Bearer 연결 미완)는 이번에도 도달하지 못했다. 이후(코드 발급·토큰·MCP 도구 호출·OAuth refresh·회수)는 BLOCKED이며 진단을 반복하지 않았다.

## 2.6 D-2 집계 health: 그대로 (FAIL)

`/actuator/health` 503, liveness·readiness는 UP. 1차와 같다.

## 2.7 2차에서 새로 찾은 결함

| ID | 위치 | 증상 | 추정 원인 |
|---|---|---|---|
| D-6 | platform-services `DevAiEnvironmentGuard` × `StreamLambdaHandler` | `StreamLambdaHandler`가 lambda 프로필을 강제하는데, 새 인증 API는 `sender=dev`일 때 "모든 활성 프로필이 dev·local·test"를 요구한다. 그래서 **Lambda 핸들러 그대로는 `sender=dev`로 기동하지 못한다**(메시지: the DEV-only verification sender must not start unless every active profile is dev, local, or test). DEV Lambda에서 시험 전용 발송 어댑터를 쓰는 경로가 이대로는 불가능하다 | 프로필 목록이 lambda 하나로 고정됨. 해결은 제품 쪽 설계 몫이다 |
| D-7 | 인증 API 시도 상한 | 시도 상한을 소진하면 재요청(202)에도 새 코드가 나가지 않고 확인이 계속 거부된다(관측 약 8초). 영구 잠금이면 loginId를 아는 제3자가 미인증 계정을 잠가 가입을 방해할 수 있다 | 확인 필요(계약의 잠금 해제 조건) |

D-6 우회(하네스 쪽): `SHIM_PROFILE_ONLY=local`로 같은 `SpringBootLambdaContainerHandler`를 local 프로필 하나로 만들고 `SPRING_CONFIG_IMPORT=classpath:application-lambda.yml`로 lambda 설정을 가져왔다. 이 실행은 `StreamLambdaHandler` 클래스 자체가 아니라 같은 컨테이너·같은 앱을 쓴다.

## 2.8 2차 요약

| 구간 | PASS | FAIL | NOT_RUN/BLOCKED |
|---|---|---|---|
| 인증 API | 21 | 0 | 0 |
| 브라우저(CORS 가정 끔) | 11 | 0 | 0 |
| OAuth 시작·MCP 거부 | 4 | 0 | 0 |
| 시도 상한·쿨다운·만료 | 6(+INFO 3) | 0 | 0 |
| 집계 health | 0 | 1 | 0 |
| 동의 이후(코드·토큰·MCP 호출·OAuth refresh·회수) | 0 | 0 | BLOCKED(FE 동의 화면 준비 중 + Identity 동의 Bearer 미연결) |

## 3차 (인증 API ca13f10 + #107 재병합, FE 24702174, OAuth 035af491) — API 수준

고정: PS_AUTH_API_SHA=ca13f10435b9b0e21deb4fa995570e7aee27b412, integ 로컬 브랜치 integ/RPL-446-local-auth3 (085ef4b8, push 안 함).
동의 설정(런북 dev-ai-auth-config.md): CONSENTCONFIRM_ENABLED=true, FEORIGIN, CONSENTCLIENTS_0_CLIENTID=local-e2e-test-client(로컬 테스트 전용), SCOPESCAP=mcp:read.
D-6 우회(SHIM_PROFILE_ONLY=local + SPRING_CONFIG_IMPORT)는 이번에도 사용했다.
실행: `LOCAL_E2E_RUN_DIR=<run> node full-flow-e2e.mjs` (실제 HTTP, 실제 DynamoDB Local, 가짜 응답 없음).

| ID | 결과 | 근거 |
|---|---|---|
| N1 로그인 → Dev AI JWT | PASS | |
| N2 OAuth 시작 uid·bindingHash | PASS | |
| N3 consent/token(G4) | PASS | 200, expiresIn 300 |
| N4 consent/confirm(G2) | PASS | 200 + nonce |
| F-CT 동의 토큰 재사용 | PASS | 403 CSRF_INVALID |
| F-SC confirm 범위 불일치, F-SC2 token 범위 상한 초과 | PASS | 400, 400 |
| F-CL 미등록 clientId | PASS | 400 |
| F-AU Bearer 없음 | PASS | 401 |
| F-MCP0 MCP 무토큰 | PASS | 401 |
| N5a 로그인 콜백(브라우저 쿠키 Path 규칙) | FAIL (결함 D-8) | 403 login_denied |
| N5b 대조(첫 요청만 Path 무시) | BLOCKED (결함 D-9) | 303 3회 후 claude.ai로 error=access_denied, "동의를 다시 받아야 한다". 코드 없음 |
| N6 토큰 교환, N7 MCP 도구, N8 refresh, N9 회수 후 거부 | BLOCKED | 코드 발급 불가 |
| F-RR refresh 재사용, F-RC 회수 경쟁, F-EX 만료 토큰 | BLOCKED | 코드 발급 불가 |
| 브라우저 수준 동의 | BLOCKED | FE 동의 버튼 "준비 중"(FE 수정 대기) |
| D-2 집계 health | 여전히 503 | 변동 없음 |

새 결함(수정하지 않고 보고만):
- D-8 (OAuth identity-bridge.mjs createLoginInteractionHandler): `_interaction` 쿠키는 Path=/interaction/<uid>인데 콜백은 /oauth/login/callback이라 브라우저가 쿠키를 보내지 않는다. 쿠키가 없으면 login_denied. 실제 브라우저에서도 실패할 가능성이 높다.
- D-9 (OAuth consent-flow.mjs deny 경로와 Identity 동의 기록): D-8을 우회해 콜백을 통과시켜도 로그인 뒤 동의 판정에서 access_denied. DynamoDB에는 Consent# 기록이 있고 AuthTx는 boundAt, boundRef까지 고정된 뒤 closedAt이 찍혔다. 고정 비교 또는 발급 예약(claimAuthorizationIssue)에서 거부된 것으로 보이나 정확한 분기는 UNKNOWN.
- 만료 토큰 시험은 OAuth access TTL(30분)을 설정할 수 없어 DynamoDB Local의 저장된 토큰 만료 필드를 직접 수정하는 방식으로만 가능하다(실행 시 그렇게 표기). 이번 라운드는 코드 미발급으로 미실행.

DEV E2E로 남는 것: 실제 SES, IAM, API Gateway(CORS 포함), SnapStart, 배포 도메인, 실제 외부 OAuth 클라이언트(Claude/ChatGPT).

## 4차 (브라우저 수준 정상 흐름 + 실패 시나리오)

고정 HEAD (lock.env):
- platform-services 인증 API 14af8b4b95ec2aea82d58a63e9bc871ff0d97824 (Q1 반영) + #107 914c76c 병합(로컬 integ/RPL-446-local-auth6 = 4952dd19, push 안 함)
- oh-my-ai OAuth/MCP f3cb5ed022c1dcf649b89970eba195c3417c423e (D-8 콜백 쿠키, D-10 /token 500 수정 포함)
- FE 81c434e60a8e0baafc92426984405f8eb3267535 (issuer 승인 상수 그대로. VITE_OAUTH_ISSUER_ORIGIN=https://oauth.devai.ranikunlabs.com, 빌드 때 상수를 바꾸지 않음. host-resolver-rules + 로컬 TLS 게이트웨이로 로컬 OAuth에 연결)

기동 env (Identity): PLATFORM_ENVIRONMENT=dev, PLATFORM_IDENTITY_DEVAIAUTH_ENVIRONMENT=local, SHIM_PROFILE_ONLY=local, SPRING_CONFIG_IMPORT=classpath:application-lambda.yml.
- D-6 우회(SHIM_PROFILE_ONLY)는 계속 사용했다. 이유: 하네스의 로컬 프로필 클래스(SecretFetcher·우편함 진단)를 켜기 위해서다. 우회 없이 기동되는지는 NOT_RUN.
- platform.environment, platform.metrics.environment 표지는 하네스가 넣지 않는다. 가드 통과(기동 성공)를 확인했다.
- 우편함 진단은 devMailbox() 접근자 대신 DevVerificationMailbox Bean 주입으로 바꿨다(하네스 쪽만 변경).

실행: `LOCAL_E2E_RUN_DIR=<run> node browser-full-e2e.mjs` (Chromium, 실제 HTTP, 가짜 응답 없음). claude.ai로 가는 마지막 이동은 외부로 보내지 않고 abort하여 URL만 읽었다(DEV E2E 항목). 가입·인증 제출은 브라우저 fetch, 로그인·동의는 FE 화면 조작.
결과: PASS 21, FAIL 2, INFO 1, NOT_RUN 1 (스크립트 개발 중 하네스 버그 3건 수정 후 최종 1회).

| ID | 결과 | 근거 |
|---|---|---|
| B-N1 가입 + 인증 | PASS | 201, 200 |
| B-F1 중복 가입 | PASS | 409 |
| B-N2 FE 로그인 + 동의 허용 클릭 | PASS | session/login 200, consent/token 200, consent/confirm 200, callback 303 (D-8 해소) |
| B-N5b-1 첫 흐름 | PASS (계약 해석 근거, 검수 판정 대기) | claude.ai/settings/connectors(재동의 안내)로 이동. 코드 없음. access_denied 쿼리가 아니라 재동의 안내 URL로 간 점이 지시서 서술과 다름(관측) |
| B-N5b-2 같은 브라우저 새 /authorize | PASS (계약 해석 근거, 검수 판정 대기) | 화면 조작 없이 코드 발급 |
| B-N6 /token (PKCE, resource) | PASS | 200, scope mcp:read, expires_in 1800 (D-10 해소) |
| B-N7a MCP tools/list | PASS | 200, 도구 6개 |
| B-N7b MCP tools/call 1건 | PASS(주의) | model_policy 호출, HTTP 200, 결과 isError=true (인자 없는 호출이라 도구가 오류 반환. 호출 경로 자체는 성공) |
| B-F6 잘못된 토큰 | PASS | 401 |
| B-N8 OAuth refresh | PASS | 200 |
| B-F2a/b 회전된 refresh 재사용, Family 폐기 | PASS | 400, 400 invalid_grant |
| B-F2c 폐기 뒤 access token | PASS | MCP 401 |
| B-N8b Identity refresh | PASS | 200 |
| B-N9a/b 로그아웃, 뒤 Identity refresh | PASS | 200, 401 |
| B-N9c 로그아웃 뒤 MCP | **FAIL** | 직전 200, 직후 200 (거부 안 됨) |
| B-N9d 로그아웃 뒤 OAuth refresh | **FAIL** | 200 (거부 안 됨) |
| B-F3a 동시 refresh 2건 | PASS | 성공 1, 실패 1 |
| B-F3c 회수 대 refresh 동시 | NOT_RUN | /token/revocation 404(제공 안 됨). 연결 해제(/disconnect/*)는 기본 꺼짐 스위치라 켜지 않음 |
| B-F4 만료 토큰 거부 | PASS(대체 절차) | 저장된 실제 access token의 expiresAt을 DynamoDB Local에서 과거로 수정. 직전 200, 직후 401 |
| B-F5 코드 재사용, B-F5b 재사용 뒤 먼저 발급 토큰 | PASS | 400 invalid_grant, 이전 토큰 MCP 200 -> 401 |
| B-F7 resource 불일치 | PASS | 400 invalid_target |
| D-2 집계 health | 여전히 503 | readiness 200 |

이전 BLOCKED 8건 재판정: 토큰 교환, MCP 도구 호출, OAuth refresh, 회수 후 MCP 거부(아래 FAIL), refresh 재사용, 회수 경쟁(일부 NOT_RUN), 만료 토큰은 모두 실행됨. 회수 후 MCP 거부와 회수 경쟁 일부만 PASS가 아니다.

새 결함 후보 (수정하지 않음)
- D-11 Identity 로그아웃이 OAuth 토큰을 회수하지 않는다(MCP access token, OAuth refresh 모두 계속 유효). 기대 근거는 지시서 문구("로그아웃·회수 뒤 거부")이며 계약상 로그아웃이 MCP 회수를 포함하는지는 UNKNOWN. 재현: browser-full-e2e.mjs B-N9c/d.
- D-12 OAuth 회수 경로 부재: /token/revocation 404. 연결 해제 경로(/disconnect/*)는 스위치 꺼짐이라 회수 경쟁을 검증하지 못했다.
- 하네스 쪽 교훈(결함 아님): 인증 코드 재사용은 먼저 발급된 토큰을 회수한다(B-F5b). 시나리오 순서에 영향.

DEV E2E로 남는 것: 실제 SES, IAM, API Gateway(CORS 포함), SnapStart, 배포 도메인, 실제 Claude/ChatGPT 클라이언트(첫 흐름 access_denied 뒤 자동 재시작 여부 UNKNOWN), 실제 FE 배포 호스트.

### 4차 후속 (하네스 기대값 정정, 같은 고정 HEAD)

실행 환경: 4차와 같은 고정 HEAD. 연결 해제 스위치를 로컬에서만 켰다: OAuth `OAUTH_DISCONNECT_ENABLED=true`(게이트웨이 환경, LOCAL_DISCONNECT=true일 때), Identity `PLATFORM_IDENTITY_DISCONNECT_ENABLED=true`(run-identity.sh). 기본값은 꺼짐.
오염 점검: OAuth 조사 쪽 실행이 같은 포트를 써서 겹쳤다. 겹친 실행 결과는 버리고 포트가 비어 있음을 확인한 뒤 새로 띄워 이 결과를 얻었다.
최종 실행: PASS 23, INFO 1, BLOCKED 2 (FAIL 0).

바뀐 판정
| ID | 이전 | 이후 | 이유 |
|---|---|---|---|
| B-N9c 로그아웃 뒤 MCP | FAIL (기대: 거부) | PASS (기대: 유지, 200) | 계약 T58·DEC-159(L96, L452, L1053): 로그아웃은 현재 Dev AI 로그인 Family만 폐기, MCP는 별개 Use Case. 기대값이 계약과 달랐다. FAIL을 숨긴 것이 아니라 기대값을 계약에 맞춤 |
| B-N9d 로그아웃 뒤 OAuth refresh | FAIL | PASS (기대: 유지, 200) | 위와 같음 |
| B-N5b-1 첫 흐름 | PASS(재동의 URL 허용) | PASS (기대: redirect_uri 콜백에 error=access_denied와 원래 state, 계약 RC-2(b)) | 관측: error=access_denied, state 일치. 이전 `settings/connectors` 관측은 하네스가 첫 번째 요청이 아닌 마지막 요청을 읽은 탓이다(서버 응답이 아님) |
| B-D1 연결 해제 뒤 MCP·refresh 거부 | NOT_RUN(D-12 오해) | BLOCKED | 아래 |
| B-D2 연결 해제 consume 대 refresh 동시 | NOT_RUN | BLOCKED | 아래 |
| D-11 | 결함 후보 | 결함 아님(기대값 오류) | 위 |
| D-12 | 결함 후보 | 결함 아님. /token/revocation은 계약에 없고 회수 경로는 연결 해제 | |

B-D1/B-D2 BLOCKED 이유(재현 근거): OAuth 연결 해제 시작(`GET /disconnect/start`)은 303 Location 조각(#)으로 interactionUid·bindingHash를 정상 반환했다. 그 다음 Identity 해제 핸드오프 발급(`POST /api/v1/auth/dev-ai/disconnect/handoff`, Dev AI JWT)이 빈 본문 404였다. 이 컨트롤러는 IdentityHttpConfiguration에 속하고, 이 설정은 `platform.identity.auth.enabled=true`(Redis·JPA 제품 스택)일 때만 마운트되는데, 그 값은 Dev AI 동의 경로와 함께 켤 수 없다(O1, 기동 거부). 스위치 PLATFORM_IDENTITY_DISCONNECT_ENABLED=true는 켜졌지만 경로가 마운트되지 않는다. 즉 Dev AI 단독 구성에서는 연결 해제 핸드오프를 발급할 방법이 없다(통합 결함 후보 D-13: Dev AI 구성에 해제 핸드오프 경로 부재). 핸드오프 레코드를 직접 DynamoDB에 써서 우회하면 발명한 토큰이 되므로 하지 않았다. 따라서 연결 해제 뒤 MCP 거부·refresh 거부, 연결 해제 대 refresh 경쟁은 이번 구성에서 검증하지 못했다.

외부 접속 차단: Chromium에 `MAP claude.ai ~NOTFOUND`(이름 해석 실패)와 route abort를 둘 다 적용했다. 로그: 응답을 받은 claude.ai 요청 0건, 시도한 경로는 /api/mcp/auth_callback 하나(이름 해석 실패). 실제 claude.ai의 settings/connectors 이동은 외부 서비스 동작이므로 관측 대상이 아니다.


### 4차 검수 반영 + D-13 수정 HEAD (같은 하네스, 인증 API 66ee051)

고정: platform-services 인증 API `66ee051f1a4ca1181753f0f73bac5a772b8411ec`(D-13 수정, 동의 CORS 정렬) + #107 `914c76c` 병합(로컬 `integ/RPL-446-local-auth7` = `bccbc708`, push 안 함). OAuth `f3cb5ed`, FE `81c434e`는 그대로.
실행: LOCAL_RECONSENT_URL=https://devai.ranikunlabs.com/reconsent(로컬 FE 호스트, 외부 아님), LOCAL_DISCONNECT=true(OAuth OAUTH_DISCONNECT_ENABLED, Identity PLATFORM_IDENTITY_DISCONNECT_ENABLED). 요약 로그 원문은 `RUN-LOG.md`(비밀값 제외). 최종 1회: PASS 24, FAIL 3, INFO 1 (정정 전 라벨 기준, 새 라벨로는 PASS 23 / INFO 2). 이 HEAD에서도 동의 구간(G4, G2)은 회귀 없이 200이다. 기동은 PLATFORM_ENVIRONMENT=dev, SHIM_PROFILE_ONLY=local 우회 유지.

M1 실행 결과: 재동의 URL이 설정된 상태에서 첫 흐름(로그인 직후 같은 uid 재개)의 종착은 재동의 URL이 아니라 `https://claude.ai/api/mcp/auth_callback?error=access_denied&error_description=...&state=first&iss=https%3A%2F%2Foauth.devai.ranikunlabs.com`이었다(브라우저 요청 URL 체인의 해석값). 재동의 URL 303은 나오지 않았고 access_denied+state가 나왔다. 관측만 기록한다(B-N5b-1i INFO, 계약 판단 대기). RC-2(b)는 이전 uid에 다시 접근하는 경우의 규칙이고, 관측된 것은 uid를 처음 방문했을 때의 응답이라 어느 계약 분기를 탔는지는 OAuth Writer 조사 결과를 기다린다. 재동의 URL 미설정 구성의 이전 관측(같은 access_denied+state)은 INFO.
(ii) 이미 종료된 uid에 같은 브라우저로 다시 접근: access_denied+state가 아니라 OAuth가 403을 냈다(B-N5b-1ii FAIL). 계약 판단 필요: 종료된 interaction 재접근이 403이어도 되는지. 본문은 브라우저 수준이라 기록하지 못했다.
이전 "settings/connectors" 서술은 철회한다. 하네스가 마지막 요청을 읽은 오류였고 서버 응답이 아니다.

연결 해제 (D-13 수정 뒤 처음으로 끝까지 진행)
| 단계 | 실제 상태 |
|---|---|
| OAuth GET /disconnect/start | 303 (Location 조각에 interactionUid, bindingHash) |
| Identity POST /api/v1/auth/dev-ai/disconnect/handoff (Dev AI JWT) | 200 (nonce 발급, D-13 해소) |
| OAuth POST /disconnect/consume | 200, 본문 status=`incomplete` |
| 해제 뒤 MCP (먼저 발급된 access token) | 200 (거부되지 않음) |
| 해제 뒤 OAuth refresh | 200 (거부되지 않음) |

B-D1 FAIL(관측): 연결 해제 consume이 200이지만 status가 incomplete이고 토큰이 회수되지 않는다. OAuth 코드 주석(disconnect.mjs L7)이 "현재 운영 주입에는 열거 경로가 없어 completed가 나오지 않는다(P3 차단)"고 적고 있어 알려진 제품 쪽 차단 상태와 일치하나, 하네스 기대("해제 뒤 MCP·refresh 거부")는 충족되지 않았다. 통합 결함 후보 D-14: 연결 해제가 completed로 끝나지 않아 회수가 효력이 없다.
B-D2 FAIL이지만 판정 불가에 가깝다: 해제가 회수 효력이 없으므로(위) 경쟁 결과를 평가할 수 없다. 또한 하네스가 동시 refresh 뒤 이미 회전된 옛 refresh token을 다시 써서 재사용 탐지로 Family를 폐기시킨 부작용이 섞여 있다(동시 refresh로 받은 토큰 MCP=401, refresh=400은 그 때문). 해제가 completed가 되는 구성에서 이 시나리오를 다시 설계해야 한다.

바뀐 판정(이번 반영)
| ID | 이전 | 이후 |
|---|---|---|
| B-N5b-1 | PASS (재동의 URL 미설정, 근거 불명) | B-N5b-1i INFO (재동의 303 미발생, 계약 판단 대기), B-N5b-1ii FAIL (관측: 403) |
| B-N5b-2 | 코드 없으면 BLOCKED | 코드 없으면 FAIL (이번 실행 PASS) |
| B-N7b | 인자 없는 호출(isError=true였음) PASS | harness_route, 스키마 기반 필수 인자(request), isError!==true까지 판정, PASS |
| B-N2 | 화면 단계만 | login, consent/token, consent/confirm 세 API 200을 판정식에 포함, PASS |
| B-X | INFO | 응답 받은 claude.ai 요청 0이어야 PASS, PASS |
| B-D1 | BLOCKED (D-13) | FAIL (consume incomplete, 토큰 유지) |
| B-D2 | BLOCKED (D-13) | FAIL (판정 불가에 가까움, 위 설명) |

기타 수정: consent-attempt.mjs 폐기 표기, down.sh는 pid cmdline 확인 후 종료, compose 프로젝트 이름은 rpl547-<RUN_DIR 이름>, lock.env 주석 정정, 1차·2차 머리말을 "당시 lock 값"으로 정정, OMA_SERVER_DIR 필수, README에 스위치와 만료 대체 절차의 한계(발급 TTL 30분은 증명하지 않음) 추가.

#### 정정 (1c454c9 Delta 재검수 반영, 정적 수정만, 재실행 없음)

- B-N5b-1i는 PASS가 아니라 INFO(재동의 303 미발생, 계약 판단 대기)다. 위의 "RC-2(b) 경로로 판정" 문구는 철회했다. 이유: RC-2(b)는 이전 uid 재접근 규칙이고 관측은 uid 첫 방문 응답이다. 어느 분기를 탔는지는 OAuth Writer 조사 대기.
- B-D2: 경쟁에서 동시 refresh가 200이면 살아남은 토큰만 판정하고 원래 refresh를 다시 쓰지 않는다(스크립트 수정). D-14가 풀리기 전까지 "경쟁 판정 불가(D-14)"를 함께 적는다. 판정은 FAIL 유지(근거: 해제 뒤 MCP 200). 위 표의 D-2 수치는 수정 전 스크립트 실행값이다.
- LOCAL_RECONSENT_URL은 시작할 때 https이고 하네스 로컬 해석 호스트(devai, api.devai, oauth.devai, mcp.devai)인지 검사하며, 아니면 종료한다.
- 실행 요약은 RUN_DIR에만 쓴다. 저장소의 RUN-LOG.md는 수동으로 옮긴 요약이다.
- B-X는 안전장치(외부 접속 차단) 확인 항목이며 기능 시험이 아니다.


## 5차 (OAuth D-14 수정 HEAD, 인증 API 1071f83)

고정 HEAD (lock.env): OAuth `5f38f5fe7f97c5075d6d6028521f0c5b13bd883d`(D-14 수정), 인증 API `1071f8317d2e5d04d91b22a4f4a31a38b25809d8`(66ee051과 제품 코드 같음, 시험만 추가) + #107 `914c76c` 병합(로컬 `integ/RPL-446-local-auth8` = `84e9e3e6`, push 안 함), FE `81c434e60a8e0baafc92426984405f8eb3267535`. 기동 env는 4차와 같다(PLATFORM_ENVIRONMENT=dev, SHIM_PROFILE_ONLY=local 우회 유지, LOCAL_DISCONNECT=true, LOCAL_RECONSENT_URL=https://devai.ranikunlabs.com/reconsent).
실행: `browser-full-e2e.mjs`. 요약 원문은 `RUN-LOG.md`(수동으로 옮긴 요약). 최종 실행: PASS 23, INFO 3, FAIL 2 (하네스 안정화 수정 뒤의 마지막 실행. 앞선 두 번은 같은 결과의 같은 연결 해제 구간이었고, 한 번은 이동 경쟁 하네스 예외로 중단됐다).

B-N5b-1ii 판정 변경: FAIL → INFO(계약 RC-2(c) 해당 판단, 독립 검수 대기). 이유: 이미 종료된 uid에 다시 접근했을 때 OAuth가 403을 내는 동작이 계약 RC-2(c)에 해당한다고 OAuth 쪽 판단이 나왔고 독립 재검수가 진행 중이다. 관측값(403)은 그대로 기록하고, 판정만 검수 결과가 나올 때까지 INFO로 둔다. access_denied+state가 나오면 PASS로 판정한다.

연결 해제 (핵심 확인 항목)
| 단계 | 브라우저 흐름 실행(browser-full-e2e) | API 수준 별도 실행(disconnect-api-e2e.mjs, 같은 게이트웨이) |
|---|---|---|
| OAuth GET /disconnect/start | 303 | 303 |
| Identity POST disconnect/handoff | 200 | 200 |
| OAuth POST /disconnect/consume | 200, status=`incomplete` | 200, status=`completed` |
| 해제 뒤 MCP | 200 (거부 안 됨) | 401 |
| 해제 뒤 OAuth refresh | 200 (거부 안 됨) | 400 |

- B-D1 FAIL: 브라우저 흐름 실행에서는 5차에서도 consume이 `incomplete`로 끝나고 토큰이 거부되지 않았다(세 번의 실행 모두).
- 같은 게이트웨이를 다시 띄워 브라우저 없이 API로 같은 흐름을 두 번 돌리면 `completed`, MCP 401, refresh 400이었다. 즉 D-14 수정은 적어도 이 경로에서 효력이 있다. 게이트웨이 진단 로그(GATEWAY_DIAG)에서 시계 판독은 항상 `synced`였다.
- 열거도 실제 흐름에서 완료됨: Consent 레코드에 grantIds 백링크가 3개 생기고(`backlinkTracked=true`), 제품의 `createBacklinkEnumerator`를 같은 테이블에 직접 호출하면 `complete:true`, `createFamilyRevoke`는 `{ok:true}`였다(진단 스크립트, 레코드를 심지 않음). 따라서 열거 자체는 실제 흐름에서 완료된다.
- 브라우저 흐름 실행과 API 수준 실행의 차이 원인은 확인하지 못했다(UNKNOWN). 가능한 후보: 브라우저 실행 쪽의 사용자·세션 상태 또는 순서 차이. 다음 차수에서 같은 사용자 흐름으로 맞춰 재현해야 한다.
- B-D2 FAIL, 판정 불가(consume이 incomplete로 끝남). 새 race 판정식(살아남은 토큰의 MCP와 refresh)은 실행됐으나 결과(MCP=200, refresh=200)는 consume이 incomplete라는 사실의 반영이다. API 수준의 race는 이번에 돌리지 않았다(NOT_RUN).

새 하네스 수정: 게이트웨이에 해제 경로 진단 로그, `disconnect-api-e2e.mjs` 추가, `gotoApp()` 재시도로 이동 경쟁 예외를 줄임.


## 5차 진단: 브라우저 흐름의 연결 해제 incomplete 원인 (하네스 결함, 해결)

결론: 원인은 제품이 아니라 **하네스 결함**이었다. 브라우저 컨텍스트(쿠키)를 사용자 사이에서 비우지 않아, 새 사용자의 로그인 이후에도 이전 사용자의 OAuth 인가 서버 세션이 남아 있었다. 그래서 OAuth 코드·토큰이 새 사용자(C)가 아니라 이전 사용자 계정으로 발급됐다. 연결 해제는 Identity JWT의 계정(C)으로 요청했는데 C에는 OAuth 쪽 Grant가 하나도 없어 폐기 열거가 `grant_ids_malformed`로 실패했고(consume `incomplete`), 이전 계정의 토큰은 그대로 살아 있었다. 그래서 5차의 B-D1 FAIL과 B-D2 판정 불가는 제품 결함이 아니다(5차 표의 해당 두 줄을 이 절로 정정한다).

증거
- 해제 직전 DynamoDB Local 읽기 전용 덤프(`dump-state.mjs`, DIAG_DUMP=1):
  - 수정 전 브라우저 실행: 해제 요청 계정(JWT sub)에 대해 accountId가 일치하는 OAuth 항목 0개(Grant, Consent, AccessToken 모두 없음). 계정 상태만 있음.
  - API 실행: Consent 1개(grantIds 1), Grant 1개(계정 일치)가 있고 consume이 `completed`.
  - 수정 후 브라우저 실행: API 실행과 같은 구조(Consent 1, grantIds 1, Grant 1)이고 consume이 `completed`.
- incomplete를 낸 분기(커밋하지 않은 로컬 임시 로그로 확인): `disconnect.mjs` consume의 familyRevoke 결과가 `{ok:false, reason:"grant_ids_malformed"}`(마커 쓰기는 통과). 임시 로그는 확인 뒤 `git checkout`으로 되돌렸다(OAuth worktree는 5f38f5f 그대로, 변경 없음).
- 같은 게이트웨이에서 API 흐름(쿠키 항상 새로 시작)은 처음부터 completed였고, 브라우저 흐름만 사용자 사이 쿠키가 남아 있었다.
- 수정(하네스): `registerVerified`가 시작할 때 `context.clearCookies()`를 호출한다.

수정 뒤 전체 실행 1회: PASS 25, INFO 3, FAIL 0.
| ID | 이전(5차) | 이후 |
|---|---|---|
| B-D1 연결 해제 뒤 MCP·refresh 거부 | FAIL | PASS (start 303, handoff 200, consume 200 `completed`, 해제 뒤 MCP 401, refresh 400) |
| B-D2 회수 경쟁(해제 consume과 refresh 동시) | FAIL(판정 불가) | PASS (동시 refresh 200이 살아남았으나 그 토큰의 MCP 401, refresh 400) |
INFO 3건: B-N5b-1i(계약 판단 대기), B-N5b-1ii(RC-2(c) 해당 판단, 검수 대기), B-F3b(관측).

이전 실행의 영향: 1~5차의 다른 항목은 사용자 A의 흐름이거나 새 사용자 쿠키 영향이 판정에 영향이 없는 것들이다. 다만 4차까지의 B-F3a(동시 refresh), B-F4(만료), B-F5/F5b/F7(코드 재사용, resource 불일치)는 새 사용자 흐름이므로 이번 수정 뒤 실행에서 모두 PASS를 다시 확인했다.
`dump-state.mjs`(진단용 읽기 전용)와 `DIAG_DUMP` 훅을 추가했다.

### 5차 진단 후속 (하네스 Delta 검수 MINOR 반영, 정적 수정, 아직 실행하지 않음)

- B-ACCT-SWITCH 추가(기존 흐름 끝, 다른 항목에 영향 없음): X 연결 -> Dev AI 로그아웃 -> Y 가입·인증(쿠키 유지) -> 쿠키를 지우지 않고 /authorize. 기록: 코드가 실제로 어느 계정에 발급되는지(토큰 항목 accountId와 두 계정 JWT sub 비교), 로그인 재요구 여부, 동의 화면에 계정 식별자가 보이는지. 판정: Y로 발급되거나 로그인을 다시 요구하면 PASS, X로 발급되면 FAIL(계정 혼동, OAuth 검수자의 계약 판단이 오면 라벨 확정), 그 밖은 INFO. 사용자 사이 쿠키를 비우는 수정은 사용자 분리를 바로잡은 것이고, 공용 기기에서 계정을 바꾸는 시나리오는 제품 위험으로 별도 항목에 그대로 남긴다.
- B-OWNER 추가: 새 사용자 흐름(B, C, D, E)에서 발급된 토큰 항목의 accountId가 그 사용자의 Dev AI JWT sub와 같은지 단언한다.
- dump-state의 disconnectId, family, clientId도 앞 6자만 출력한다.
- 근거: 진단 차수의 최종 실행(run13)은 `down.sh` 뒤 `up.sh`로 새로 기동한 환경에서 했다. 다음 최종 실행도 down -> up으로 새로 기동한 환경에서 하고 그 사실을 여기에 기록한다.
- 진단 중에 제품 함수를 직접 호출했다: 5차 진단에서 `createBacklinkEnumerator`, `createFamilyRevoke`, `createConsentStore().disconnect`를 하네스 밖의 진단 스크립트로 같은 DynamoDB Local 테이블에 직접 호출했다(레코드를 심지 않았고, 조회와 제품이 쓰는 폐기·마커 쓰기만 발생). 결과를 근거로 쓴 것은 열거 완료 여부뿐이며, 연결 해제 PASS 판정은 이 직접 호출이 아니라 실제 HTTP 흐름(consume `completed`)에 근거한다.

## 6차 추가 과제 (정적 수정, 아직 실행하지 않음)

실행 전이라 아래는 모두 NOT_RUN이다. 다음 전체 실행에서 처음 쓰인다.

1. 인증 API 998210e 반영
   - lock.env: `PS_AUTH_API_SHA` 1071f83 -> 998210ed088edd63ae860669448d1a92f7151186. 로컬 통합 브랜치 `integ/RPL-446-local-auth9`(998210e 위에 Lambda 실행부 914c76c merge, 충돌 없음, push 금지) `9df0b2d91ca950881bbf70b5150927e5fcbfa7c1`.
   - 가입 응답 동일화: 신규·이메일 중복·로그인 ID 중복이 모두 201 `{"status":"verification_required"}`이고 409는 없다. `B-F1`(409 기대)을 `B-F1a`~`B-F1f`로 바꿨다(삭제하지 않고 기대값 변경). 두 응답의 상태·본문 동일, DEV 우편함 noticeCount +1, 중복 쪽 자격으로 인증·로그인 불가(두 번째 계정 미생성), 중복 쪽 새 이메일로 인증 메일 미발송. `auth-e2e.mjs`의 F1·F1b도 같은 기대로 바꾸고 F1c·F1d를 더했다.
   - 시도 상한 뒤 임시 제한(`B-LOCK-1`~`5`): 상한 도달, 맞는 코드도 거부, 재발급해도 메일 수·코드 불변, 재발급 뒤에도 거부. 15분(900초) 경과는 시간을 앞당길 수 없어 INFO다. 서버·시험에 `ATTEMPT_LOCKOUT_SECONDS`를 줄여 주면 경과 뒤 재발급·인증까지 확인하지만, 그 경우 기본 900초 값을 검증한 것은 아니다.
   - 우편함 진단에 `GET /__local-e2e/mailbox-counts`(sent, notice 카운터)를 더했다. 코드 값은 없다.
2. 우회 없이 기동(D-6)
   - 하네스 보조 클래스(SecretFetcher, 우편함 진단)의 활성 조건을 `@Profile("local")`에서 `-Dlocal.e2e.enabled=true` 프로퍼티로 바꿨다. lambda 프로필 그대로도 기존 우회 경로도 같은 클래스로 뜬다.
   - `LOCAL_IDENTITY_MODE`(기본 `lambda`=우회 없음, `bypass`=기존 우회). 실행한 방식은 `$RUN_DIR/identity-mode`에 남고 RUN-LOG 머리말에 "Identity 기동 방식"으로 옮겨진다. 다음 실행 결과를 적을 때 그 값을 쓴다.
   - 근거: 제품 가드는 lambda 프로필에서 `PLATFORM_ENVIRONMENT=dev`와 `dev-ai-auth.environment`가 dev·local·test 중 하나일 것을 요구한다(`DevAiEnvironmentGuard`). lambda 모드는 `dev-ai-auth.environment`를 dev로 준다(bypass는 local).
   - 컴파일·기동 확인은 NOT_RUN이다(gradle 빌드와 기동을 하지 않았다).
3. FE 클라이언트 경로 항목(`B-FE-LOGIN`, `B-FE-REFRESH`, `B-FE-LOGOUT`, `B-FE-LOGOUT-FAMILY`)
   - 이유: 기존 B-N8b·B-N9a/b는 실행기가 `{}` 본문을 붙여 직접 호출해 FE 클라이언트 코드 경로를 증명하지 못했다. FE client.ts는 본문 없는 refresh·logout 요청에 Content-Type을 싣지 않는다. 서버가 이를 415로 거부하는지는 아직 관측하지 않았다(UNKNOWN).
   - 방법: 브라우저 안에서 FE 개발 서버가 내주는 FE 모듈(`/src/lib/devai-auth/index.ts`)의 `login`, `refreshSession`, `logout` 함수를 호출하고, 그 함수가 보낸 요청의 상태 코드·Content-Type·본문 길이를 브라우저 네트워크 이벤트에서 읽는다. 판정은 그 응답으로만 한다. 화면 버튼은 아직 없어(auth-session.ts 주석) 화면 조작이 아니라 FE 모듈 함수 호출이다.
   - `B-FE-LOGOUT-FAMILY`만 실행기가 보낸다: FE 로그아웃 뒤 옛 refresh 쿠키를 되돌려 refresh를 요청해 거부되는지 본다(FE 함수는 로그아웃 상태에서 요청을 보내지 않는다). 탐침이 유효한지 로그아웃 전 대조 호출(200 기대)을 같이 본다. 이 탐침과 대조 호출은 FE 경로 증명이 아니다.
   - 기존 B-N8b, B-N9a, B-N9b는 지우지 않고 이름에 "API 직접 호출"을 붙였다.
4. 하네스 한계: `attempts-e2e.mjs`는 이번에 고치지 않았다(998210e 기준 재확인 NOT_RUN).

## 7차 전체 실행 결과 (run14, 2026-12-17)

### 조합과 방식
- 고정 SHA: 인증 API 998210e + Lambda 실행부 914c76c(로컬 통합 `integ/RPL-446-local-auth9` 9df0b2d, push 금지), OAuth·MCP 53c250c8e120835b459128a9564c2247d0f69062(코드는 2c7fe1ac와 같고 문서만 바뀜), FE ffa8889722f2d5b0f4e63615f88d2dfef57b3f4c. 하네스 HEAD는 실행 시점 1a91ab89.
- 기동: `down.sh` -> `up.sh`로 새로 띄운 환경 1회. **Identity 기동 방식은 `lambda`(우회 없음)** 였다(`$RUN_DIR/identity-mode`=lambda, 활성 프로필 "lambda" 하나, SHIM_PROFILE_ONLY·SPRING_CONFIG_IMPORT 없음). 첫 기동에 성공해 bypass 방식은 실행하지 않았다(NOT_RUN). 기동 로그에 오류 0건, readiness UP.
- 실행 끝에 `down.sh`로 정리했다.
- 하네스 보조 클래스는 `-Dlocal.e2e.enabled=true`로 켰고 컴파일(javac)과 기동이 통과했다.

### 결과
| 실행 | PASS | FAIL | INFO | 비고 |
|---|---|---|---|---|
| browser-full-e2e | 42 | 1 | 5 | B-LOCK은 이 실행에서 PASS 4 + INFO 1(아래 거짓 PASS 점검 참고) |
| auth-e2e | 23 | 0 | 0 | F1c를 `===`로 고친 판정으로 PASS(이메일 중복 쪽 notice 0->2, 로그인 ID 중복 쪽 0->1) |
| lock-e2e(B-LOCK 단독, 같은 환경) | 4 | 0 | 1 | 거짓 PASS 방지(코드 확보·카운터 0 이상 확인)를 넣은 판정으로 재실행 |

주요 항목
- B-D1 PASS(start 303, handoff 200, consume 200 `completed`, 해제 뒤 MCP 401, refresh 400). B-D2 PASS(동시 refresh 200이 살아남았으나 그 토큰의 MCP 401, refresh 400).
- B-F1a~f 모두 PASS: 신규·이메일 중복·로그인 ID 중복 응답이 모두 201 `{"status":"verification_required"}`, noticeCount 0->1, 중복 쪽 자격 로그인 401, 인증 메일 수 불변, 기존 계정 자격은 200.
- B-FE-LOGIN, B-FE-REFRESH, B-FE-LOGOUT PASS: FE 모듈 함수가 보낸 요청이 모두 POST 200, Content-Type=application/json, 본문 2바이트(refresh·logout), login은 55바이트. FE 수정(ffa8889)으로 본문 없는 요청이 아니라 `{}` JSON을 보낸다. 415는 나오지 않았다.
- **B-FE-LOGOUT-FAMILY: PASS로 찍혔으나 증거로 인정하지 않는다(미확인).** 노트의 "되돌린 쿠키 수=0"이 보여 주듯, 로그아웃 직전 쿠키를 한 개도 확보하지 못했다(`context.cookies(API)`가 URL 경로와 맞는 쿠키만 돌려주는데 refresh 쿠키는 세션 경로 한정이라 빠졌다). 옛 쿠키 없이 보낸 요청의 401은 Family 폐기의 증거가 아니다. 대조 호출(로그아웃 전 같은 탐침 200)은 정상이었다. 하네스 결함이며 고쳤다(호스트로 쿠키를 거르고, 0개면 BLOCKED로 기록). 고친 판정은 아직 실행하지 않았다(NOT_RUN, 다음 실행에서 확인). 서버 쪽 로그아웃 뒤 Family 폐기는 API 직접 호출 항목(B-N9b, auth-e2e A8·F4b)이 확인한다.
- B-OWNER B, C(seq), C(race), D PASS(새 토큰 항목 1, 일치 1).
- B-ACCT-SWITCH PASS(조건 충족: 로그인 재요구)이나 근거가 약하다. 흐름이 `oauth.devai.../session/end/confirm`(OAuth 세션 종료 확인 화면)에서 멈췄고 코드는 발급되지 않았다(steps=login,consent,stuck@session/end/confirm, 동의 화면 표시 계정 X·Y 모두 false). 이전 계정으로 코드가 나가지는 않았다는 것만 확인했다. 새 OAuth(53c250c)의 세션 종료 확인 단계를 하네스가 처리하지 않는다. 이 화면을 처리해 Y 코드 발급까지 보는 보강은 하지 않았다(범위 밖, 후속).
- B-LOCK-1~4 PASS, B-LOCK-5 INFO(900초 경과는 앞당길 수 없음). 거짓 PASS 점검(검수 MINOR-1): 이 실행의 B-LOCK-1은 우편함에서 실제 코드를 꺼냈음(`실제 코드 확보=true`)을 조건에 포함한 PASS였고 카운터는 sent 1->1(0 이상)이었다. 따라서 B-LOCK-2~4의 "맞는 코드 거부(400)"와 "메일 수·코드 불변"은 실제 값 비교였다. 단독 재실행에서도 같다. 실제 코드나 카운터를 못 얻으면 이제 B-LOCK-2~5가 BLOCKED로 기록된다. 재발급 대기는 `RESEND_COOLDOWN_SECONDS`+1초로 바꿨다(이번 단독 실행 2초).
- INFO 5건: B-N5b-1i(첫 흐름 access_denied, 계약 판단 대기), B-N5b-1ii(종료된 uid 재접근 403, RC-2(c) 판단 대기), B-F3b(관측), B-F5b(아래 FAIL과 연관), B-LOCK-5.
- B-X PASS(claude.ai 응답 0건).

### FAIL 1건
| 항목 | 기대 | 실제 | 최초 실패 단계 | 구분 |
|---|---|---|---|---|
| B-OWNER E | 사용자 E의 `/token` 교환으로 새 AccessToken 항목 1개가 생기고 accountId가 E의 JWT sub와 같음 | 새 토큰 항목 0개 | E 사용자 블록: 같은 브라우저로 `/authorize`를 두 번 해서 코드 `ec`, `ec2`를 얻은 뒤(`ec2`는 resource 불일치 교환에 씀) `ec`를 교환하는 단계 | **미확정**(제품 변경 가능성과 하네스 시나리오 가정 모두 열려 있음) |

- 증거: DynamoDB Local 읽기 전용 조회에서 E 계정(2ab931)의 코드가 2개(grant gBk7SJ는 소비됨, EXolDH는 미소비)이고 AccessToken 항목이 없다. B-F5b는 `ec` 교환 직후 MCP가 401이었다(이전 실행 run13에서는 같은 단계가 PASS였고 그때 OAuth는 5f38f5f). 같은 계정이 새로 `/authorize`해서 새 grant가 생기면 이전 grant의 토큰이 쓸 수 없게 되는 동작이 53c250c(login-once 등 변경 포함)에서 들어왔을 가능성이 있다. 교환 응답의 상태·오류는 기록하지 않았다.
- 조치: 순서를 바꾸거나 시나리오를 빼지 않았다. 다음 실행에서 원인을 가르도록 B-OWNER 노트에 교환 응답 상태·오류 코드를 넣었다(NOT_RUN). OAuth 검수자의 판단이 필요하다(새 `/authorize`가 같은 계정의 이전 미교환 코드·grant를 무효화하는 것이 의도인지).
- 영향: 같은 블록의 B-F5(코드 재사용 거부 400 invalid_grant)와 B-F7(resource 불일치 400 invalid_target)은 PASS이나, B-F5는 `ec`가 처음부터 무효였다면 재사용 거부의 증거가 약하다. B-F5b는 INFO다.

### 하네스 수정 (이번 실행 뒤, 제품 코드 수정 없음)
- B-LOCK을 `lock-block.mjs`로 분리(browser-full과 단독 `lock-e2e.mjs`가 공유), 거짓 PASS 방지와 쿨다운 대기 수정.
- B-FE-LOGOUT-FAMILY: 항목 이름에 "(실행기 탐침, FE 경로 아님)" 추가, 쿠키 수집 결함 수정, 0개면 BLOCKED.
- auth-e2e F1c `===`. B-OWNER 노트에 교환 응답 기록.

## 8차 진단 재실행 결과 (run15, 2026-12-17, browser-full-e2e 1회)

- 조합: 인증 API 998210e(+914c76c, 통합 9df0b2d), OAuth ea1290c24b41eba45ac05ce9c7b326689829fc1b(문서만 바뀜, 코드는 53c250c와 같음), FE ffa8889. 하네스 HEAD 63fcb8d3. `down.sh` -> `up.sh`로 새로 띄웠고 Identity 기동 방식은 `lambda`(우회 없음)였다. 끝에 `down.sh`로 정리했다. auth-e2e는 실행하지 않았다.
- 결과: PASS 42, FAIL 1, INFO 10(기존 INFO 5 + 진단 INFO 5).

### B-FE-LOGOUT-FAMILY: 처음으로 유효하게 확인됨
- PASS. 로그아웃 전 대조 호출 200, FE `logout()` 뒤 옛 refresh 쿠키를 되돌려 refresh 요청 401, **되돌린 쿠키 수=1**. 쿠키를 실제로 되돌렸으므로 서버 Family 폐기의 증거로 인정한다. 단 이 요청은 실행기 탐침이고 FE 경로 증명은 아니다(FE 경로는 B-FE-LOGOUT의 POST 200).

### B-OWNER E: 원인 판단
증거(읽기 전용 조회와 응답)
- 두 번째 `/authorize`는 로그인도 동의도 다시 요구하지 않고 바로 새 코드를 냈다(steps 없음, oauth 303>303>303, LoginOnce 항목 0개로 소비 여부는 관측 불가). 새 Grant가 생겼다(첫 코드 `b54f76`/Grant `NirlM8`, 두 번째 코드 `7ddfc5`/Grant `Ex2whu`). 첫 Grant와 첫 코드는 사라지지 않고 남아 있다(코드는 미소비). Consent 항목은 계정당 1개(client)로 그대로다. AuthTx는 14에서 16, LoginInteraction은 7에서 8, Session은 새 것으로 교체(khgRKz -> ZjrYDp).
- 첫 코드 `ec` 교환은 **400 `invalid_grant` "grant request is invalid"** 이고, 코드는 소비되지 않았다. 재사용 시도도 같은 응답이다(첫 코드가 처음부터 교환 불가). 그래서 토큰이 생기지 않았다.
- 두 번째 코드 `ec2`를 resource 불일치로 교환하면 400 `invalid_target` "resource indicator is missing, or unknown"이고, 이 시도가 코드를 소비한다(`consumed`). 이어서 올바른 resource로 교환하면 `invalid_grant`가 나오는데, 이는 이미 소비된 탓이라 새 증거가 아니다(DIAG-5는 코드 소비 뒤 시도였다).
판단
- 하네스 결함이 아니라 **새 OAuth 동작과 하네스 시나리오 가정의 충돌**이다. 같은 계정·클라이언트로 두 번째 `/authorize`가 새 Grant를 만들면 아직 교환하지 않은 첫 코드는 `invalid_grant`가 된다(이전 OAuth 5f38f5f에서는 같은 단계가 PASS였다). 어느 저장 항목이나 검사가 첫 코드를 거부하는지(Grant 상태, Consent의 현재 grant 목록 등)는 읽기 전용 조회로 가르지 못했다(UNKNOWN).
- 실제 클라이언트가 코드를 받기 전에 두 번째 `/authorize`를 하는 일은 드물어 영향은 작지만, 이것이 의도된 동작인지는 OAuth 검수자 판단이 필요하다. 의도라면 하네스를 "코드를 받으면 곧바로 교환"하는 순서로 바꾸는 것이 맞는데, 순서 변경은 여기서 하지 않았다(PASS를 만들기 위한 변경 금지 원칙).
- 영향 항목: B-OWNER E FAIL 유지. B-F5는 첫 코드가 처음부터 무효라 "재사용 거부" 증거로 약하고, B-F5b는 INFO다.

### B-ACCT-SWITCH
- 7차와 같다: PASS(로그인 재요구 true)이나 흐름이 `oauth/session/end/confirm`에서 멈추고 코드는 발급되지 않았다. 이전 계정 X로 코드가 나가지 않은 것만 확인했다.

## 9차 최종 로컬 E2E 결과 (run16, 2026-12-17) — 이번 Goal의 최종 로컬 결과

### 조합과 방식
- 인증 API 998210e(+914c76c, 통합 9df0b2d), OAuth ea1290c24b41eba45ac05ce9c7b326689829fc1b(코드는 53c250c와 같음), FE ffa8889. 하네스 HEAD(실행 시점) `47b4a101a533e04d6f9a8e0448d27987ae4b8f39`.
- `down.sh` -> `up.sh`로 새로 띄운 환경 1회, **Identity 기동 방식 `lambda`(우회 없음)**. browser-full-e2e 1회, auth-e2e 1회 실행, 끝에 `down.sh`로 정리했다.
- 결과(당시 표기, **정정됨: 거짓 성공 표기, 11차 참고**): browser-full-e2e **PASS 45, FAIL 0, INFO 10**. auth-e2e **PASS 23, FAIL 0**.

### B-OWNER E 기대값 정정
- 정정 근거: OAuth 검수자의 정적 분석(확신도 높음)과 계약 platform-v2-auth-contract L1364 (b)(c), L1697(한 인가는 한 동의 세대에 속함). 같은 계정·클라이언트의 두 번째 `/authorize`는 재동의로 처리되어 새 Grant와 새 동의 세대(consentVersion)가 생기고 ClientEpoch가 +1 된다. 아직 교환하지 않은 첫 코드는 세션 결합(grantId 불일치)으로 `invalid_grant`가 되고 소비되지 않는다.
- 이전 기대(첫 코드를 교환해 토큰을 얻음)는 OAuth 5f38f5f 시절 동작을 전제로 한 하네스 가정 오류였다. 8차 관측도 이 경로와 일치한다. 제품 동작이며 제품 결함으로 보지 않는다(계약과 맞음).
- 새 기대와 결과(순서는 유지, 진단용 resource 불일치 교환은 올바른 교환 뒤로 옮김):
  - B-OWNER E-1 PASS: 첫 코드 ec 교환은 400 `invalid_grant`, ec 항목 1개가 소비되지 않음(소비됨 0).
  - B-OWNER E PASS: 두 번째 코드 ec2를 올바른 resource로 교환해 200, 새 AccessToken 1개의 accountId가 E의 sub와 같음.
  - B-F5 PASS(이제 실제 증거): 교환에 성공한 같은 ec2를 다시 쓰면 400 `invalid_grant`. B-F5b PASS(관측): 재사용 전 MCP 200, 후 401.
  - B-F7 PASS: resource 불일치 교환은 새 코드(ec3)로 하고 400 `invalid_target`(resource 불일치 시도가 코드를 소비하므로 다른 단계 앞에 두지 않는다).

### consentVersion, ClientEpoch, 세션 grantId 전후 값 (E, 읽기 전용)
| 시점 | consentVersion(뒤 8자) | ClientEpoch | 세션 grantId |
|---|---|---|---|
| 첫 /authorize 전 | Consent 없음 | epoch=3 | 세션 없음 |
| ec 직후(첫 연결) | rBhsYqMw | epoch=3 | 세션 항목에 grantId 속성 없음(속성: accountId, uid, issuedAt, expiresAt) |
| ec2 직후(두 번째 /authorize) | BtxnknsA(세대 바뀜) | epoch=4(+1) | 같음(grantId 속성 없음) |
| 마지막(세 번째 /authorize 뒤) | -0ZYVa4A(또 바뀜) | epoch=5(+1) | 같음 |
- 첫 연결은 Epoch를 올리지 않고(3 -> 3), 재연결(두 번째 이후 /authorize)마다 consentVersion이 새로 바뀌고 Epoch가 +1 이다. 검수자의 판단(재동의 때 Epoch +1)과 일치한다. 8차의 "Consent 그대로"는 항목 개수만 본 기록이었다.
- 세션 항목에는 grantId 속성이 없어(속성은 accountId, uid, issuedAt, expiresAt) 세션의 grantId는 이 조회로 가를 수 없다(UNKNOWN). 새 Grant는 `icyXk5` -> `YgfN6r`로 생겼고 세션 id가 `op4ub5` -> `PQXD4O`로 바뀐 것은 관측했다.
- ClientEpoch는 값이 하나뿐인 클라이언트 단위 행이다(E뿐 아니라 이전 사용자들의 재연결로도 3까지 올라와 있었다).

### B-PQ: 진행 중인 인가가 다른 사용자의 재연결로 거부되는가 (진단, INFO, 판정 아님)
- 방법: 사용자 P가 별도 브라우저 컨텍스트에서 `/authorize`를 시작해 로그인 화면까지 가고(AuthTx 고정), 그 사이 사용자 Q가 연결·재연결한 뒤(ClientEpoch 5 -> 6) P가 로그인·동의를 이어서 진행한다. 대조는 Q 개입 없이 같은 순서(B-PQ-1).
- 대조(Q 없음): P는 로그인·동의 뒤 `claude.ai`로 `error=access_denied`("동의를 다시 받아야 한다")로 리다이렉트된다(새 사용자의 첫 흐름이 원래 이렇게 끝난다).
- Q 개입: P는 `claude.ai`로 돌아가지 못하고 **`oauth.devai.../oauth/login/callback`에 JSON `{"error":"login_denied","guide":"연결이 완료되지 않았어요. Claude로 돌아가 다시 연결해 주세요."...}` 화면에서 멈췄다.** 즉 Q의 재연결(Epoch 상승) 뒤 P의 진행 중 인가는 클라이언트로 오류를 돌려주는 정상 종결이 아니라 다른 종착으로 거부되었다.
- 한계: 대조 P도 첫 흐름이라 어느 쪽이든 코드는 받지 못한다. 그래서 "Q가 없었다면 P가 성공했을 것"까지는 증명하지 못한다. 이미 한 번 연결한 사용자 P(재연결 흐름)로 같은 시험을 하면 더 분명해진다(미실행, 후속). 관측된 것은 종착이 다르다는 점(클라이언트 리다이렉트 없는 JSON 거부 화면)이다. 클라이언트 단위 ClientEpoch 때문에 다른 사용자의 진행이 거부되는 MAJOR 후보는 이 관측과 모순되지 않는다. 판정은 OAuth 검수자 몫이다.

### B-ACCT-SWITCH (보강 결과)
- PASS(로그인 재요구 true)이나 근거는 여전히 약하다. 이번에는 세션 종료 확인 화면(`/session/end/confirm`)을 실제 사용자처럼 처리하려 했다. 그런데 그 화면은 버튼이 있는 확인 화면이 아니라 JSON `{"error":"origin_not_allowed","error_description":"허용되지 않은 Origin이어서 거부합니다."}`였다. 코드는 발급되지 않았고 Y 발급 여부와 동의 화면 표시 계정은 확인하지 못했다(X, Y 모두 false).
- 원인은 미확정이다(UNKNOWN). 브라우저 최상위 이동에 Origin 헤더가 없어 제품이 거부하는 것일 수도 있고, 하네스 경로(게이트웨이)의 영향일 수도 있다. 이 판단과 보강은 OAuth 검수자와 후속 작업으로 넘긴다. 이전 계정 X로 코드가 나가지 않은 것만 확인했다.

### 그 밖의 결과
- B-D1 PASS, B-D2 PASS(7차와 같은 수치). B-FE-LOGIN·REFRESH·LOGOUT PASS. **B-FE-LOGOUT-FAMILY PASS, 되돌린 쿠키 수=1**(대조 200, 옛 쿠키 재사용 401).
- B-F1a~f, B-LOCK-1~4 PASS, B-LOCK-5 INFO. B-X PASS(claude.ai 응답 0건).
- INFO 10건: B-N5b-1i, B-N5b-1ii, B-F3b, B-LOCK-5(기존 4건)와 진단 6건(B-OWNER-E-DIAG-1, -2, -6, -7, B-PQ-1, B-PQ-2).

## 10차 증거력 보강 재실행 (run17, 2026-12-17, 9차 결과를 대체하는 최종 로컬 결과)

Delta 검수(4b6bbca, MERGE_READY standard, MINOR 4건) 반영. 하네스 HEAD(실행 시점) `9fd25cb04ff7f70c57bebc3482972151d938e99c`. 같은 조합(인증 API 998210e + 914c76c 통합 9df0b2d, OAuth ea1290c, FE ffa8889), `down.sh` -> `up.sh` lambda 모드(우회 없음) -> browser-full-e2e 1회 -> `down.sh`. auth-e2e는 바뀐 것이 없어 다시 돌리지 않았다(9차 PASS 23 유지).

> **정정(11차): 이 10차 요약의 "PASS 45, FAIL 0"과 9차의 "PASS 45, FAIL 0"은 거짓 성공 표기였다.** B-ACCT-SWITCH를 "로그인을 다시 요구하면 PASS"로 집계해, 세션 종료 화면의 403 origin_not_allowed 막다른 화면과 Y로 코드가 발급되지 않은 실제 연결 실패(제품 결함 MAJOR)를 가렸다. 11차에서 판정을 SAFE와 COMPLETE로 나눠 고쳤다. 최종 결과는 아래 11차를 본다.

결과(당시 표기, 정정 전): browser-full-e2e **PASS 45, FAIL 0, BLOCKED 0, INFO 11**(INFO는 9차 10건 + B-ACCT-SWITCH-NO 1건).

- **E-1(MINOR-1, 2) PASS, 이제 세 조건을 모두 확인**: (a) 첫 코드 ec 교환 400 `invalid_grant`이고 ec 항목 소비됨 0, (b) 소비 표시 대조: 교환에 성공한 ec2의 코드 항목이 어댑터가 쓰는 숫자 속성 `consumed`로 소비됨으로 보임(1/1) — 따라서 ec의 "미소비"는 같은 방식으로 소비를 읽을 수 있는 조건에서 나온 판정이다, (c) 같은 실행에서 세대 전환 관측: ClientEpoch 3 -> 4, consentVersion `0rNrDKaw` -> `z5FIwJXA`. `error_description`("grant request is invalid")은 기록만 한다. 대조가 안 되면 BLOCKED로 기록하게 했다.
- **B-FE-LOGOUT-FAMILY(MINOR-3) PASS**: 판정 조건을 쿠키 개수가 아니라 `__Secure-devai_refresh` 쿠키 존재로 바꿨다. 되돌린 쿠키 수=1, 이름=`__Secure-devai_refresh`(실제로 refresh 쿠키였다), 대조 200, 옛 쿠키 재사용 401. 9차(run16) 로그에는 쿠키 이름이 남아 있지 않아 그때의 1개가 무엇이었는지는 로그로 확인할 수 없다(UNKNOWN). 이번 실행에서 확인했다.
- **B-ACCT-SWITCH(MINOR-4) PASS(로그인 재요구)이나 근거는 약함, 변화 없음**: 세션 종료 화면은 JSON `{"error":"origin_not_allowed",...}`이고 **화면의 버튼은 없다**(버튼 목록 `[]`, 누른 버튼=없음). 그래서 사용자처럼 누를 수 있는 것이 없었고 코드는 발급되지 않았다. "아니오" 경로(B-ACCT-SWITCH-NO)는 선택할 버튼이 없어 시험할 수 없으므로 INFO(NOT_RUN)로 두었다. 원인(제품의 Origin 검사인지 하네스 경로인지)은 여전히 미확정(UNKNOWN)이다.
- B-PQ-2: 같은 결과(Q 재연결 뒤 P가 `login_denied` JSON 화면에서 멈춤, ClientEpoch 5 -> 6). B-D1, B-D2, B-F5(재사용 400), B-F5b(401), B-F7, B-OWNER B·C·D·E PASS는 9차와 같다.

## 11차 최종 로컬 E2E 결과 (run18, 2026-12-17) — 이번 Goal의 최종 로컬 결과

Delta 검수(82019c7 NOT_READY, MAJOR 1건) 반영. 하네스 HEAD(실행 시점) `0998091252c12af01382099191167ce61a7fb4ce`. 조합(인증 API 998210e + 914c76c 통합 9df0b2d, OAuth ea1290c, FE ffa8889)과 방식(`down.sh` -> `up.sh` lambda 모드(우회 없음) -> browser-full-e2e 1회 -> `down.sh`)은 10차와 같다. auth-e2e는 바뀐 것이 없어 다시 돌리지 않았다(9차 PASS 23).

### 정정
- 9차와 10차의 "PASS 45, FAIL 0"은 **거짓 성공 표기**였다. B-ACCT-SWITCH가 "로그인을 다시 요구하면 PASS"로 집계되어, 세션 종료 화면의 403 `origin_not_allowed` 막다른 화면과 Y로 코드가 발급되지 않은 실제 연결 실패를 가렸다. OAuth 검수자는 이를 제품 결함 MAJOR로 판정했다(oidc-provider가 form_post로 자동 POST하는데 lambda-entry가 Origin을 이유로 403을 냄).
- 판정을 둘로 나눴다. `B-ACCT-SWITCH-SAFE`: 이전 계정 X로 코드·토큰이 발급되지 않으면 PASS. `B-ACCT-SWITCH-COMPLETE`: Y로 코드가 발급되고 교환한 토큰의 accountId가 Y의 sub와 같을 때만 PASS이고 그 외에는 FAIL이다. 결함이 고쳐지기 전에는 INFO·BLOCKED로 낮추지 않는다.
- `genChanged`(E-1의 세대 전환 조건)는 ClientEpoch와 consentVersion이 **둘 다** 바뀌었을 때만 참이 되게 했다. 이번 실행에서 둘 다 바뀌었다(Epoch 3 -> 4, consentVersion `B24bp1jA` -> `BFLE0hcQ`), E-1은 PASS다.

### 결과: browser-full-e2e PASS 45, FAIL 1, BLOCKED 0, INFO 11
FAIL 1건
| 항목 | 기대 | 실제 | 구분 |
|---|---|---|---|
| B-ACCT-SWITCH-COMPLETE | Y로 코드 발급, 토큰 교환 200, 토큰 accountId가 Y의 sub | 코드 없음, 교환 없음. 종착 요청 `POST oauth/session/end/confirm 403`, 화면 JSON `{"error":"origin_not_allowed","error_description":"허용되지 않은 Origin이어서 거부합니다."}`, 버튼 없음(막다른 화면). 동의 화면 표시 계정은 확인하지 못함 | **제품 결함 MAJOR**(OAuth 검수 판정: lambda-entry Origin 403). 하네스 결함 아님(요청은 브라우저가 보낸 form_post 이동이며 하네스는 누를 버튼이 없었다) |

- B-ACCT-SWITCH-SAFE PASS: 이전 계정 X로 코드·토큰이 발급되지 않았다(코드 없음).
- B-ACCT-SWITCH-NO INFO(NOT_RUN): 선택할 버튼이 없는 화면이라 시험할 수 없다.
- 나머지는 10차와 같다: B-D1, B-D2, B-FE-LOGIN·REFRESH·LOGOUT·LOGOUT-FAMILY(쿠키 `__Secure-devai_refresh` 1개), B-OWNER B·C·D·E와 E-1(소비 대조 1/1, 세대 전환 둘 다), B-F5, B-F5b, B-F7, B-F1a~f, B-LOCK-1~4 PASS. INFO 11건은 B-N5b-1i, B-N5b-1ii, B-F3b, B-LOCK-5, B-OWNER-E-DIAG-1, -2, -6, -7, B-PQ-1, B-PQ-2와 B-ACCT-SWITCH-NO다.

## 12차 시나리오 추가 (정적 수정, 아직 실행하지 않음)

실행하지 않았다(node --check와 import 확인만). 아래는 모두 NOT_RUN이고, 제품 수정(OAuth 계정 전환, ClientEpoch A안)이 끝난 뒤 별도 지시로 전체 실행한다. 제품 수정 전에는 일부가 FAIL이어도 된다(결함을 드러내는 시나리오).

### 거짓 PASS 방지(코드로 보장)
- 판정 값은 `PASS, FAIL, INFO, BLOCKED, UNKNOWN, NOT_RUN`만 허용한다(그 밖은 예외). 집계의 PASS는 명시적 PASS 행만 세고, INFO·UNKNOWN·BLOCKED·NOT_RUN은 따로 센다(집계 끝에서 PASS 수와 PASS 행 수가 같은지 검사한다).
- PASS인데 노트가 "확인 불가"를 말하면 자동으로 UNKNOWN으로 낮춘다.
- `B-ACCT-SWITCH-SAFE`(검수 MINOR-1): 코드가 있는데 교환 결과로 발급 대상을 확인할 수 없으면(교환 실패, 새 토큰 항목 없음) PASS 대신 UNKNOWN("발급 대상 확인 불가")이다. 코드가 없으면 PASS, X로 발급되면 FAIL이다.
- 같은 패턴 점검: `B-F1a~f`는 응답 본문(`s.text`)이나 우편함 카운터(-1)를 못 얻었을 때 비교가 우연히 참이 될 수 있었다. 증거를 못 얻으면 BLOCKED("확인 불가")로 기록하게 했다(`okIf`). 나머지 PASS 조건은 응답 상태 코드·실제 항목 존재를 직접 요구해 같은 위험이 없음을 확인했다(B-LOCK은 이미 11차에서 같은 방식으로 고침).

### 추가·재사용 시나리오
| 항목 | 내용과 판정 조건 | 상태 |
|---|---|---|
| B-PQ-3 | 같은 client에서 재연결 이력이 있는 P·Q. Q가 로그인 화면에서 멈춘 진행 중 인가를 둔 사이 P가 재연결·재동의·해제. 판정: Q가 같은 흐름에서 코드를 받아 교환 200, 새 토큰 accountId가 Q의 sub일 때만 PASS. 대조(P 개입 없음)는 B-PQ-3-CONTROL(INFO)로 같이 기록 | 신규, NOT_RUN |
| B-REVOKE-RACE | 기존 토큰이 있는 사용자의 철회(disconnect consume)와 재연결을 동시에. 판정: consume `completed`, 철회 뒤 이전 Grant의 MCP 401, refresh 400 | 신규, NOT_RUN |
| B-REPLAY | 완료된 첫 흐름의 로그인 콜백(AuthTx·LoginOnce 표식)을 같은 브라우저로 재생. 판정: 새 코드가 나오면 FAIL, 코드 없이 오류 종착이면 PASS, 관측 못 하면 UNKNOWN. 이미 있는 B-N5b-1ii(종료된 interaction uid 재접근 403)는 그대로 재사용 | 신규, NOT_RUN |
| B-ACCT-SWITCH-NO | 세션 종료 확인 화면에 '아니오' 성격 버튼이 있으면 그 버튼을 눌러 같은 흐름을 다시 실행(이전 계정으로 발급되면 FAIL, 아니면 INFO). 버튼이 없으면 NOT_RUN. 제품 수정으로 버튼이 생기면 자동 실행 | 기존 개선, 실행 전 |
| B-ENUM-1~3 | 계정 열거 방지: 로그인, 인증 코드 재발급 요청, 코드 제출에서 존재하는 계정과 없는 계정의 응답(상태·본문)이 같은지. 가입은 B-F1a~f를 재사용 | 신규, NOT_RUN |
| Refresh rotation·reuse | auth-e2e의 A6(회전), F6(옛 refresh 재사용 거부), F6b(가족 폐기), F4a(동시 8회 중 1회)와 browser-full의 B-N8, B-F2a~c가 이미 확인한다. 새로 만들지 않았고 INFO 안내 행만 둔다(B-REFRESH-REGRESSION) | 재사용 |
| 속도 제한 | 로컬 API Gateway 대역은 스로틀을 재현하지 못한다. NOT_RUN(B-RATE). 앱 계층 잠금은 B-LOCK을 재사용 | NOT_RUN |

## 13차 실행 (출시 차단 결함 수정 포함 최종 조합, Identity lambda 모드)

로컬 통합 E2E다. 실제 AWS DEV E2E가 아니다(SES, IAM, API Gateway, SnapStart, 배포 도메인, 실제 Claude·ChatGPT 클라이언트는 DEV E2E 항목이며 PASS로 적지 않는다).

### 조합(lock.env에 고정)
- 인증 API: platform-services `feat/RPL-446-devai-auth-api` `a7ca0e65b73704deb76642d1554248622bc54c76` + Lambda 실행부 `914c76c1…` 로컬 통합 `integ/RPL-446-local-auth10` = `6fec1036463faa8e867a4796078e05be094fa945`(충돌 없음, push 안 함). 이메일 HMAC 키(`email-key-secret-id`)는 기존 로컬 SecretFetcher(무작위 키, 값은 기록하지 않음)가 제공한다.
- OAuth: oh-my-ai `feat/RPL-447-oauth-devai-login-binding` `7db9d3bf26636c2e7a45dd70775d6ab566d7c8f7`
- FE: `ffa8889722f2d5b0f4e63615f88d2dfef57b3f4c`(이전과 같음)
- 하네스 코드: RUN-LOG 머리말의 HEAD(`da595a27…`)로 실행했다. 이 값은 실행 시점의 로컬 커밋이며 푸시 전 한 커밋으로 합쳤다(하네스 코드 트리는 같고 이 문서·README만 다르다). 푸시된 HEAD는 보고서에 적는다.

### 실행 결과(최종 하네스, 같은 기동 1회, run19)
| 실행 | PASS | FAIL | BLOCKED | UNKNOWN | INFO | NOT_RUN |
|---|---|---|---|---|---|---|
| browser-full-e2e | 56 | 0 | 0 | 0 | 13 | 2 |
| auth-e2e | 23 | 0 | 0 | 0 | 0 | 0 |
| lock-e2e(단독) | 7 | 0 | 0 | 0 | 3 | 0 |

- NOT_RUN 2건: B-ACCT-SWITCH-NO(세션 종료 확인 화면이 이제 나타나지 않아 '아니오' 버튼이 없다), B-RATE(로컬 API Gateway 대역은 스로틀을 재현하지 못한다, DEV E2E 항목).
- 관측만(INFO) 중 판정 대기: B-N5b-1ii(종료된 uid 재접근 403, 계약 RC-2(c) 해당 판단은 검수 대기), B-LOCK-5·B-LOGIN-LOCK-4(900초 경과는 시간을 앞당길 수 없어 확인하지 않음), B-PQ-1·B-PQ-2(진단. 이번엔 ClientEpoch가 없고 두 흐름 모두 코드로 끝남).
- B-ACCT-SWITCH-COMPLETE는 관측으로 PASS: 로그인(login) → 동의(consent) 흐름에서 Y로 코드 발급, 교환 200, 토큰 accountId가 Y의 sub와 같다. 세션 종료 확인 화면(옛 403 지점)은 나타나지 않았다(이전 세션 분리가 서버에서 처리됨).
- 이 PASS 수는 같은 기동에서 3번째 실행 값이다. 앞선 두 번의 실행에서 FAIL이 있었고 아래에 모두 적는다(숨기지 않는다).

### 앞선 실행(같은 조합, 기대값 변경 전/중간 하네스)과 원인 분류
| 회차 | 항목 | 결과 | 원인 분류 |
|---|---|---|---|
| 1회차 | B-N5b-1i | FAIL | 하네스 기대값(제품 동작 변경). 아래 변경 1 |
| 1회차 | B-OWNER E-1 | FAIL | 하네스 기대값(제품 동작 변경). 아래 변경 2 |
| 2회차 | B-OWNER E-1 | FAIL | 하네스 결함: 새 기대의 소유자 확인에 OAuth access_token을 JWT로 읽었다(JWT가 아님). 토큰 항목의 accountId로 판정하도록 고침 |
| 2회차 | B-LOGIN-LOCK-3 | FAIL | 하네스 기대 과도(신규 시나리오 첫 작성): 동시 10건 중 401 9건 + 503 1건이면 실패로 센 시도가 9회라 맞는 비밀번호 200은 설계상 정상. 401 합계가 상한 이상일 때만 판정하고 못 채우면 UNKNOWN으로 바꿈. 503 경합 건수는 B-LOGIN-LOCK-3-OBS(INFO)로 남김. 3회차에서는 503 0건 |

### 기대값 변경 목록(옛 → 새, 근거. 약화하지 않았다)
1. B-N5b-1i 첫 흐름: 옛 = 새 사용자의 첫 /authorize는 access_denied로 끝나고 두 번째 /authorize에서 코드. 새 = 로그인 + 명시 동의(DEC-168)가 같은 흐름에서 이어져 state를 유지한 채 코드로 끝남(PASS는 `code`, `state=first`, 단계에 login·consent가 모두 있을 때만). 근거: 7db9d3b R5-m1 (ii) 재개 트랜잭션(`continuationTxId`), DEC-168(새 /authorize마다 Identity 재로그인 + 명시 동의). access_denied 분기와 "기대하지 않은 종착 = FAIL" 분기는 그대로 남아 있다.
2. B-OWNER E-1 두 번째 인가 뒤 먼저 받은 미교환 코드(ec): 옛 = 항상 400 invalid_grant, 미소비(두 번째 /authorize가 동의 세대를 바꾼다는 전제, 계약 L1364 b·c, L1697). 새 = 세대(ClientEpoch·consentVersion)가 실제로 안 바뀐 재인가에서는 ec가 유효하고 E 계정으로 교환됨. 관측: Epoch (없음)→(없음), consentVersion 동일, ec 교환 200. 근거: 7db9d3b `consent-store.mjs`("클라이언트 에폭은 올리지 않는다", B-PQ), 이미 유효한 동의는 다시 쓰지 않음. 세대가 바뀐 경우의 옛 기대는 삭제하지 않고 새 시나리오 B-GEN-CHANGE-CODE(해제 → 재연결 뒤 먼저 받은 미교환 코드가 400 invalid_grant)로 계속 확인한다(PASS). **계약 L1364 b·c가 "세대가 안 바뀐 재인가에서 옛 코드를 유지"를 허용하는지는 계약 판단 대기다(이 하네스가 정하지 않는다).**
3. B-ACCT-SWITCH-COMPLETE: 옛 = FAIL 기록(제품 결함 MAJOR, session/end/confirm 403). 새 = PASS 기대. 판정 조건은 그대로(코드·교환 200·accountId=Y)이며 관측으로 PASS.
4. 로그인 1회 표식 제거: B-REPLAY의 LoginOnce 0→0 확인은 그대로이고 B-OWNER-E-DIAG의 `LoginOnce=0`이 이 변경과 일치한다.

### 신규 시나리오(13차 추가)
- B-LOGIN-LOCK-1~4(lock-block.mjs `runLoginLock`): 틀린 비밀번호 10회 뒤 11번째에 맞는 비밀번호도 거부(PASS, 실패 전 대조 200), 다른 계정은 200(PASS), 동시 전송으로도 상한 뒤 거부(PASS), 900초 경과는 INFO.
- B-GEN-CHANGE-CODE(extra-scenarios.mjs): 위 변경 2 참고(PASS).

### 검수 MINOR 3건 반영
- RUN-LOG 머리말에 차수(`LOCAL_E2E_ROUND`)와 하네스 HEAD를 넣는다. 커밋된 `RUN-LOG.md`를 이 13차 실행(run19, browser-full 최종 3회차)의 로그로 교체했다(구판 11차 요약 대체). 줄 끝 공백만 제거했고 내용은 그대로다.
- FAIL이 1건 이상이면 browser-full-e2e와 lock-e2e의 종료 코드가 1이다(auth-e2e는 원래 그렇다).
- 집계 검사(PASS 수 = PASS 행 수)는 같은 배열을 두 번 세는 항등 점검이므로 코드 주석에 "보조 점검(독립 판정 아님)"으로 명시했다.

### 아직 확인하지 않은 것(NOT_RUN/UNKNOWN)
- 실제 SES·IAM·API Gateway 스로틀·SnapStart·배포 도메인·실제 외부 클라이언트(DEV E2E).
- 로그인 잠금 900초 경과 뒤 재허용, 인증 코드 15분 경과(시간을 앞당길 수 없음).
- bypass 모드(이번에도 lambda 모드만 실행).
- 동시 로그인 실패 시 503 경합이 의도된 응답인지(2회차에서 1건 관측, 3회차 0건).
- 계약 L1364 b·c 해석(변경 2).

### 13차 재실행 (검수 MINOR 2건 수정 후, 이전 수치는 위에 그대로 둔다)
- 실행 커밋: `c9c245f475588baaea796d83172f6258a80f8e5b`(작업 트리 깨끗함, RUN-LOG 머리말에 실제 SHA와 작업 트리 상태가 찍힘). 조합 lock.env는 그대로(인증 API 6fec103, OAuth 7db9d3b, FE ffa8889), lambda 모드. 커밋된 `RUN-LOG.md`는 이 재실행 로그다.
- browser-full-e2e 1회: PASS 56, FAIL 0, BLOCKED 0, UNKNOWN 0, INFO 13, NOT_RUN 2(B-ACCT-SWITCH-NO, B-RATE. 사유는 위와 같다). auth-e2e·lock-e2e는 이 수정과 무관해 다시 돌리지 않았다(NOT_RUN, 위 수치 유효).
- B-OWNER E-1 판정 수정: 옛 = 에폭·consentVersion이 둘 다 바뀌어야 "세대 전환"(consentVersion만 바뀌면 "미전환"으로 보아 교환 200을 PASS로 셀 수 있음). 새 = 둘 다 같을 때만 같은 세대. 같은 세대면 200 + E 계정 PASS(400이면 FAIL). 하나라도 바뀌면 400 invalid_grant + 미소비 PASS, 200 FAIL, 그 밖은 UNKNOWN. 관측: 두 값 모두 동일, 교환 200, E 계정 일치 → PASS.
- 계약 근거: §10.2.c-4 "모든 인가 시작은 정확히 한 동의 세대에 속한다"(88c8e3e 기준 L1737). 이 해석은 발효 묶음 A19·A20(hfd #120) 발효 대기다(앞 절의 "계약 판단 대기"를 이 문구로 대체한다).

## 14차 (잠금 만료 보강)

로컬 통합 E2E다. **잠금 시간을 5초로 줄여 띄운 별도 기동에서 경과 동작을 확인한 것이며, 900초 자체 경과를 확인한 것이 아니다.** 기본(900초) 기동의 B-LOGIN-LOCK-4·B-LOCK-5는 계속 INFO이고 판정을 바꾸지 않았다.

- 실행 커밋: `d7f4f281ab1722c70d1ade827f5bd368a473d00c`(작업 트리 깨끗함, 실행 로그 `RUN-LOG-lock-expire.md` 머리말에 SHA와 상태가 찍힘). 조합 lock.env 그대로(인증 API 6fec103, OAuth 7db9d3b, FE ffa8889), lambda 모드.
- 기동: `LOGIN_LOCKOUT_SECONDS=5`(`PLATFORM_IDENTITY_DEVAIAUTH_LOGINLOCKOUTSECONDS`), `ATTEMPT_LOCKOUT_SECONDS=5`. 스위치는 환경변수뿐이고 기본은 꺼짐이다.
- lock-e2e 1회: PASS 2, FAIL 0, BLOCKED 0, UNKNOWN 0, INFO 0, NOT_RUN 0.
  - B-LOGIN-LOCK-EXPIRE PASS: 실패 전 대조 200, 틀린 10회(401) 뒤 맞는 비밀번호 401(잠금), 7초 경과 뒤 200, 이후 틀린 1회 401 뒤 맞는 비밀번호 200(카운터 초기화).
  - B-LOCK-EXPIRE PASS: 시도 5회 초과 뒤 맞는 코드 400, 경과 전 재발송은 메일 수 1→1·코드 유지, 경과 뒤 재발송은 1→2와 새 코드, 새 코드 인증 200.
- 거짓 PASS 방지: 서버가 단축되지 않은 900초 기동이면 "경과 뒤 200"이 맞지 않아 FAIL이 된다. 우편함 코드·카운터를 못 얻으면 BLOCKED다. 잠금 시간이 재발급 쿨다운 대기와 겹치는 값은 NOT_RUN/BLOCKED로 처리한다.
- 아직 확인하지 않은 것: 실제 900초 경과(DEV 또는 장시간 실행), 잠금 중 운영자 해제 절차(제품에 있는지 확인 대기), 단축 기동에서 기본 시나리오 전체를 다시 돌리지 않음(기본 기동 결과 13차가 유효).
