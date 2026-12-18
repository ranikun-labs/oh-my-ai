#!/usr/bin/env bash
# Identity(실제 StreamLambdaHandler)를 로컬 API Gateway 대역으로 띄운다 (RPL-547). 비밀값은 만들지도 쓰지도 않는다.
# (서명·이메일 키는 하네스 보조 클래스(local.e2e.enabled 프로퍼티로 켠다)가 프로세스 안에서 무작위로 만든다.)
# 사용: RUN_DIR=<run> [AUTH=1] bash run-identity.sh   (백그라운드 실행은 호출자가 한다)
#   AUTH=1: 인증 API 설정(platform.identity.dev-ai-auth.*)을 켠다. 인증 API 브랜치가 조합되어 있을 때만 의미가 있다.
# 값은 DEV Lambda와 같은 환경변수 경로(Spring relaxed binding)로 넣는다. issuer·audience·Origin은 로컬 가정이다.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="${RUN_DIR:?}"
X="$RUN_DIR/lambda-x"
export AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local AWS_REGION=ap-northeast-2
export PLATFORM_IDENTITY_ACCOUNT_STATUS_REGION=ap-northeast-2
# P1(예정): lambda가 PLATFORM_ENVIRONMENT=dev 정확 일치를 요구한다. 지금 값을 넣어 둔다(로컬은 DEV 값을 흉내 낼 뿐 DEV 검증이 아니다).
export PLATFORM_ENVIRONMENT=dev
# 연결 해제 핸드오프 스위치(계약 §10.2.b 2·3단계). LOCAL_DISCONNECT=true일 때만 켠다.
[ "${LOCAL_DISCONNECT:-false}" = "true" ] && export PLATFORM_IDENTITY_DISCONNECT_ENABLED=true
export PLATFORM_IDENTITY_ACCOUNT_STATUS_TABLE="${LOCAL_TABLE_PREFIX:-local}-platform-account-status"
export PLATFORM_IDENTITY_HANDOFF_TABLE="${LOCAL_TABLE_PREFIX:-local}-platform-identity-handoff"
export PLATFORM_IDENTITY_ACCOUNT_STATUS_CLOCK_SKEW_SECONDS=30
export PLATFORM_IDENTITY_ACCOUNT_STATUS_ENDPOINT_OVERRIDE="${DDB_ENDPOINT:-http://127.0.0.1:18000}"
CP="$X:$X/lib/*"
if [ "${AUTH:-0}" = "1" ]; then
  CP="$CP:$RUN_DIR/local-profile"
  # 기동 방식(LOCAL_IDENTITY_MODE). 실행한 방식은 $RUN_DIR/identity-mode에 남기고 RUN-LOG 머리말로 옮겨진다(RESULTS에 적는다).
  #   lambda(기본): 우회 없음. 제품 진입점(StreamLambdaHandler, lambda 프로필) 그대로 + PLATFORM_ENVIRONMENT=dev + dev-ai-auth.environment=dev.
  #   bypass: 기존 우회 경로(결함 D-6 우회). SHIM_PROFILE_ONLY=local + SPRING_CONFIG_IMPORT. 비교·재현용으로 남겨 둔다.
  MODE="${LOCAL_IDENTITY_MODE:-lambda}"
  case "$MODE" in
    lambda) DEVAI_ENV=dev ;;
    bypass)
      export SHIM_PROFILE_ONLY=local   # lambda 프로필 대신 local 하나만(결함 D-6). lambda 설정은 아래 import로 가져온다.
      export SPRING_CONFIG_IMPORT=classpath:application-lambda.yml
      DEVAI_ENV=local ;;
    *) echo "LOCAL_IDENTITY_MODE는 lambda 또는 bypass여야 한다: $MODE" >&2; exit 2 ;;
  esac
  echo "$MODE" > "$RUN_DIR/identity-mode"
  # 하네스 보조 클래스(SecretFetcher, 우편함 진단)는 프로필이 아니라 이 시스템 프로퍼티로 켠다.
  JAVA_OPTS_LOCAL="-Dlocal.e2e.enabled=true"
  export PLATFORM_IDENTITY_DEVAIAUTH_ENABLED=true
  export PLATFORM_IDENTITY_DEVAIAUTH_ENVIRONMENT="$DEVAI_ENV"
  # 인증 코드 시도 상한 뒤 임시 제한 시간(998210e 이상, 기본 900). 지정했을 때만 넘긴다(기본값을 흉내 내지 않는다).
  [ -n "${ATTEMPT_LOCKOUT_SECONDS:-}" ] && export PLATFORM_IDENTITY_DEVAIAUTH_ATTEMPTLOCKOUTSECONDS="$ATTEMPT_LOCKOUT_SECONDS"
  # 로그인 비밀번호 실패 잠금 시간(a7ca0e65 이상, 기본 900, 최소 1). 14차 잠금 만료 시험 전용 스위치이며 기본은 꺼짐(지정했을 때만 넘긴다).
  [ -n "${LOGIN_LOCKOUT_SECONDS:-}" ] && export PLATFORM_IDENTITY_DEVAIAUTH_LOGINLOCKOUTSECONDS="$LOGIN_LOCKOUT_SECONDS"
  export PLATFORM_IDENTITY_DEVAIAUTH_IDENTITYTABLE="${LOCAL_TABLE_PREFIX:-local}-platform-identity"
  # 확정안 값(Owner 문자열 확인 전). 로컬 가정으로 쓴다.
  export PLATFORM_IDENTITY_DEVAIAUTH_ISSUER=urn:ranikunlabs:identity:devai
  export PLATFORM_IDENTITY_DEVAIAUTH_AUDIENCE=devai-identity-api
  # Secret 이름(값 아님). 값은 local 프로필이 실행마다 무작위로 만든다.
  export PLATFORM_IDENTITY_DEVAIAUTH_SIGNINGSECRETID=local-e2e/signing
  export PLATFORM_IDENTITY_DEVAIAUTH_EMAILKEYSECRETID=local-e2e/email-hmac
  export PLATFORM_IDENTITY_DEVAIAUTH_EMAILKEYID=k1
  export PLATFORM_IDENTITY_DEVAIAUTH_ALLOWEDORIGINS_0="${LOCAL_FE_ORIGIN:-https://devai.ranikunlabs.com}"
  export PLATFORM_IDENTITY_DEVAIAUTH_SENDER=dev
  export PLATFORM_IDENTITY_DEVAIAUTH_PENDINGWINDOWSECONDS="${PENDING_WINDOW_SECONDS:-900}"
  export PLATFORM_IDENTITY_DEVAIAUTH_CODETTLSECONDS="${CODE_TTL_SECONDS:-600}"
  export PLATFORM_IDENTITY_DEVAIAUTH_MAXATTEMPTS="${MAX_ATTEMPTS:-5}"
  export PLATFORM_IDENTITY_DEVAIAUTH_RESENDCOOLDOWNSECONDS="${RESEND_COOLDOWN_SECONDS:-1}"
  # 동의 확인(G4 토큰 발급·G2 확정). runbook docs/runbooks/dev-ai-auth-config.md. clientId는 로컬 시험 전용 값이다(실제 Claude·ChatGPT 값 아님).
  export PLATFORM_IDENTITY_DEVAI_CONSENTCONFIRM_ENABLED=true
  export PLATFORM_IDENTITY_DEVAI_FEORIGIN="${LOCAL_FE_ORIGIN:-https://devai.ranikunlabs.com}"
  export PLATFORM_IDENTITY_DEVAI_CONSENTCLIENTS_0_CLIENTID="${LOCAL_TEST_CLIENT_ID:-local-e2e-test-client}"
  export PLATFORM_IDENTITY_DEVAI_CONSENTCLIENTS_0_NAME="Local E2E Test Client"
  export PLATFORM_IDENTITY_DEVAI_CONSENTCLIENTS_0_SCOPESCAP="mcp:read"
fi
exec java ${JAVA_OPTS_LOCAL:-} -cp "$CP" "$HERE/LocalApiGatewayShim.java" "${IDENTITY_SHIM_PORT:-18081}"
