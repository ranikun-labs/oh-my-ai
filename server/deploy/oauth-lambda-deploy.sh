#!/usr/bin/env bash
# OAuth Lambda(server/oauth/lambda-handler.mjs) 배포 경로 (RPL-521 part 2). 기본 꺼짐. MCP 배포(lambda-pilot.sh)와 따로 돈다.
#
# 사용법: server/deploy/oauth-lambda-deploy.sh deploy --enable --account <AWS 계정 ID 12자리> [--region R] [--profile P]
#   --enable 또는 OAUTH_LAMBDA_ENABLE=1 이 있어야 실행된다. 없으면 아무것도 하지 않고 0으로 끝난다(AWS 호출 0건).
#
# 안전 규칙
# - 공개 URL을 만들지 않는다. create-function-url-config·add-permission을 부르지 않는다.
#   함수에 공개 URL이 이미 있으면 바꾸기 전에 중단한다. 커스텀 도메인 연결은 후속 PR이다.
# - IAM 쓰기를 하지 않는다. 실행 역할은 미리 있어야 하고(소유 태그 RanikunRuntime=password-dev 고정, 함수 이름 dev-platform-oauth 고정. 환경변수로 바꿀 수 없고 거부한다),
#   없으면 아무것도 바꾸지 않고 중단한다. 역할 정책은 server/deploy/OAUTH-LAMBDA.md의 Owner 게이트로 따로 적용한다.
# - 동시 실행 상한을 쓰지 않는다(put-function-concurrency 없음). 정지 기능도 없다.
# - 환경변수는 RPL-448 조립(server/oauth/assemble.mjs)이 읽는 이름만 넣는다. 필수 11개 + 선택(아래). 값은 출력하지 않는다.
#   필수: OAUTH_ISSUER OAUTH_RESOURCE_ID OAUTH_CLIENT_ID OAUTH_TOKEN_TABLE OAUTH_ACCOUNT_STATUS_TABLE OAUTH_CONSENT_TABLE OAUTH_PROVIDER_JWK_PARAM OAUTH_COOKIE_KEYS_PARAM
#         OAUTH_CONSENT_PATH(상호작용 주소 기준) OAUTH_IDENTITY_LOGIN_URL(Identity 로그인 주소, https, query 없음) OAUTH_HANDOFF_TABLE(Identity 핸드오프 테이블, RPL-447 G3)
#   선택(연결 해제, RPL-447): OAUTH_DISCONNECT_ENABLED(true|false), OAUTH_ORIGIN·OAUTH_DISCONNECT_RETURN_URL(둘이 함께). 기본 꺼짐.
#         주지 않으면 함수에 있던 값을 유지한다. 켜기·끄기는 true·false를 명시할 때만 되고, true면 주소 두 개도 함께 줘야 한다.
#   선택: OAUTH_CHATGPT_CLIENT_ID (RPL-605, ChatGPT 전용 클라이언트. 주지 않으면 함수에 있던 값을 유지하고, 함수에도 없으면 ChatGPT는 꺼진 상태). 비밀값은 넣지 않는다. 키는 SSM Parameter 이름으로만 전달한다.
#   선택: OAUTH_CHATGPT_CLIENT_OFF=true (RPL-605, ChatGPT 끄기. 정확히 true일 때만 함수의 ID를 뺀다. ID와 함께 주면 중단한다. 함수 값이 깨졌어도 뺄 수 있다).
#   선택: OAUTH_RECONSENT_URL (재동의 주소, https. 서버가 읽는다. 주지 않으면 함수에 있던 값을 유지한다). 서버 검사(readOAuthEnv)에 어긋나면 쓰기 전에 중단한다.
#   이름 목록(SERVER_ENV_NAMES)은 서버가 읽는 이름과 같아야 한다. scripts/test-oauth-lambda-deploy.mjs가 대조한다.
# - 패키지는 git HEAD에 있는 server/oauth와 server/package*.json만 담는다. 커밋되지 않은 변경이 있으면 배포하지 않는다.
# - 함수 Description에 src=<git HEAD SHA>를 남기고 배포 뒤 그 값을 확인한다.
#
# 이 스크립트는 MCP 배포의 헬퍼를 가져다 쓰지 않는다. lambda-pilot.sh는 source할 수 없다(마지막 줄이 main을 바로 호출한다).
# 대신 필요한 최소 헬퍼만 옮겼다. 두 파일의 PACKAGE_PATHS가 어긋나지 않는지는 scripts/test-oauth-lambda-deploy.mjs가 검사한다.
set -euo pipefail

# O472-R11-M03: 소유 기준(태그·함수 이름)을 환경변수로 바꾸는 입력은 AWS를 부르기 전에 거부한다. 값은 출력하지 않는다.
for _pinned in OAUTH_TAG_KEY OAUTH_TAG_VALUE LAMBDA_PILOT_OAUTH_NAME; do
  if [ -n "${!_pinned+x}" ]; then
    echo "중단: 환경변수 $_pinned 는 쓸 수 없다. 소유 기준은 스크립트에 고정돼 있다(값은 출력하지 않음)." >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

# 소유 기준은 스크립트 상수로 고정한다(RPL-448 O472-R11-M03). 환경변수·옵션으로 바꿀 수 없다.
# 함수·실행 역할·로그 그룹은 이 태그 하나(Infra 확인값)를 가져야 하며, 같은 태그를 가진 다른 대상은 이 경로로 바꾸지 않는다.
readonly OAUTH_TAG_KEY="RanikunRuntime"
readonly OAUTH_TAG_VALUE="password-dev"
readonly OAUTH_FUNCTION_NAME="dev-platform-oauth"
TAG_COMPONENT="oauth-lambda"
FUNCTION_TIMEOUT=10        # 초. 예약 폐기 재처리는 남은 시간에 맞춰 스스로 멈춘다. lambda-entry.mjs의 응답 목표 10초와 맞춘다 (RESPONSE_DEADLINE_MS 9000)
FUNCTION_MEMORY=256        # MB
RUNTIME="nodejs22.x"
ARCHITECTURE="arm64"
HANDLER="server/oauth/lambda-handler.handler"
# 새로 만들 때만 쓰는 보관 기간. 인프라(Terraform, environments/dev/platform/lambda-dynamodb-iam.tf의 u10 로그 그룹)와 같은 값이다.
# 기존 로그 그룹의 보관 기간은 이 스크립트가 바꾸지 않는다(정본은 인프라 쪽, RPL-647).
LOG_RETENTION_DAYS=14
# 패키지 입력. lambda-pilot.sh의 PACKAGE_PATHS 중 OAuth 핸들러가 import하는 범위만 담는다.
# server/oauth는 server/src/request-guard.mjs 하나를 server/ 밖에서 import한다(lambda-entry.mjs). 그 파일을 함께 담는다.
# 새 상대 import가 생기면 scripts/test-oauth-lambda-package-closure.mjs가 실패시킨다.
PACKAGE_PATHS=(server/oauth server/src/request-guard.mjs server/package.json server/package-lock.json)

ACCOUNT="${LAMBDA_PILOT_ACCOUNT:-}"
REGION="${LAMBDA_PILOT_REGION:-ap-northeast-2}"
PROFILE="${LAMBDA_PILOT_PROFILE:-}"
NAME="$OAUTH_FUNCTION_NAME"
ENABLED="${OAUTH_LAMBDA_ENABLE:-0}"

COMMAND=""
TMP_DIR=""
PKG_ZIP=""
ENV_FILE=""
ROLE=""
ROLE_ARN=""
LOG_GROUP=""
DEPLOY_SHA=""
CREATED_LIST=""
OAUTH_TOKEN_TABLE="${OAUTH_TOKEN_TABLE:-}"
OAUTH_ACCOUNT_STATUS_TABLE="${OAUTH_ACCOUNT_STATUS_TABLE:-}"
OAUTH_RESOURCE_ID="${OAUTH_RESOURCE_ID:-}"
OAUTH_ISSUER="${OAUTH_ISSUER:-https://oauth.devai.ranikunlabs.com}"
OAUTH_CLIENT_ID="${OAUTH_CLIENT_ID:-}"
OAUTH_CONSENT_TABLE="${OAUTH_CONSENT_TABLE:-dev-platform-oauth-state}"
OAUTH_PROVIDER_JWK_PARAM="${OAUTH_PROVIDER_JWK_PARAM:-}"   # SSM Parameter 이름(값 아님)
OAUTH_COOKIE_KEYS_PARAM="${OAUTH_COOKIE_KEYS_PARAM:-}"     # SSM Parameter 이름(값 아님)
OAUTH_ORIGIN="${OAUTH_ORIGIN:-}"
OAUTH_DISCONNECT_RETURN_URL="${OAUTH_DISCONNECT_RETURN_URL:-}"
OAUTH_DISCONNECT_ENABLED="${OAUTH_DISCONNECT_ENABLED:-}"    # 연결 해제 스위치 입력(true|false). 비면 함수의 현재 상태를 유지한다
OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES="${OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES:-}"  # 해제를 처리할 계정(해시 쉼표 목록 또는 단독 all). 계정 ID 원문은 받지 않는다. 비면 함수에 있던 값을 유지한다
OAUTH_CONSENT_PATH="${OAUTH_CONSENT_PATH:-}"              # 상호작용 주소 기준 경로(예: /oauth/interaction). 값은 운영 설정에서 받는다
OAUTH_IDENTITY_LOGIN_URL="${OAUTH_IDENTITY_LOGIN_URL:-}"    # Identity 로그인 주소(https, query·fragment 없음). 코드에 기본값 없음
OAUTH_HANDOFF_TABLE="${OAUTH_HANDOFF_TABLE:-}"              # Identity 핸드오프 테이블 이름
OAUTH_CHATGPT_CLIENT_ID="${OAUTH_CHATGPT_CLIENT_ID:-}"      # RPL-605: ChatGPT 전용 클라이언트 식별자(선택). 비면 함수에 있던 값을 유지한다
OAUTH_CHATGPT_CLIENT_OFF="${OAUTH_CHATGPT_CLIENT_OFF:-}"    # RPL-605: ChatGPT 끄기 스위치. 정확히 true일 때만 함수의 값을 뺀다(깨진 값도 뺀다). 비면 이어받는다. 그 밖의 값은 거부한다
CHATGPT_DROPPED=0     # 명시 끄기로 ChatGPT 클라이언트 값을 빼기로 했으면 1
OAUTH_RECONSENT_URL="${OAUTH_RECONSENT_URL:-}"              # 재동의 주소(https, 선택). 비면 함수에 있던 값을 유지한다
OAUTH_REVOKE_RETRY_ENABLED="${OAUTH_REVOKE_RETRY_ENABLED:-}"  # 예약 폐기 재처리 스위치(true|false, RPL-448 M-20). 비면 함수의 현재 상태를 유지한다
OAUTH_DOCUMENT_SCOPES="${OAUTH_DOCUMENT_SCOPES:-}"              # 문서 권한 스위치(on|off, RPL-633, 발효 전). 비면 함수의 현재 상태를 유지한다
OAUTH_DOCUMENT_SCOPES_SINCE="${OAUTH_DOCUMENT_SCOPES_SINCE:-}"  # 문서 권한 기준 시각(epoch 초 10자리). 꺼짐→켜짐이면 필수다. 비면 함수에 있던 값을 유지한다
OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES="${OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES:-}"  # 문서 허브 허용 계정 해시 목록(RPL-633). 권한을 켤 때 형식이 맞아야 한다. 비면 함수에 있던 값을 유지한다. 값은 출력하지 않는다
OAUTH_DOCUMENT_NOTICE_DATE="${OAUTH_DOCUMENT_NOTICE_DATE:-}"    # 개인정보 안내 시행일(YYYY-MM-DD, UTC 기준). 꺼짐→켜짐과 새 함수 켜기에 필수다. 함수 환경에는 넣지 않는다
# 서버가 읽는 환경변수 이름(assemble.mjs의 OAUTH_ENV_NAMES·OAUTH_OPTIONAL_ENV_NAMES·OAUTH_DISCONNECT_ENV_NAME·OAUTH_DISCONNECT_ALLOW_ENV_NAME, scheduled-event.mjs의 REVOKE_RETRY_ENV_NAME, document-scopes.mjs의 두 이름, 20개).
# 배포는 함수 환경을 통째로 쓰므로 이 목록의 이름이 환경 파일에서 빠지면 조용히 지워진다. guard_known_names가 막는다.
SERVER_ENV_NAMES=(OAUTH_ISSUER OAUTH_RESOURCE_ID OAUTH_CLIENT_ID OAUTH_TOKEN_TABLE OAUTH_ACCOUNT_STATUS_TABLE OAUTH_CONSENT_TABLE OAUTH_PROVIDER_JWK_PARAM OAUTH_COOKIE_KEYS_PARAM OAUTH_CONSENT_PATH OAUTH_RECONSENT_URL OAUTH_IDENTITY_LOGIN_URL OAUTH_HANDOFF_TABLE OAUTH_ORIGIN OAUTH_DISCONNECT_RETURN_URL OAUTH_DISCONNECT_ENABLED OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES OAUTH_CHATGPT_CLIENT_ID OAUTH_REVOKE_RETRY_ENABLED OAUTH_DOCUMENT_SCOPES OAUTH_DOCUMENT_SCOPES_SINCE)
# 연결 해제 켜기(꺼짐→켜짐)와 허용 계정 변경의 사람 확인 표시. PASS 증명이 아니다. 함수 환경에는 저장하지 않는다.
# 서버 게이트(assemble.mjs 활성화 게이트, backlink-proof.mjs)는 백링크 점검 PASS 기록과 Owner 승인 뒤에만 켜라고 정한다.
readonly DISC_ACTIVATION_PHRASE="backlink-pass-owner-approved"
# 전체 계정(all)은 시험용 목록과 다른 문구를 요구한다. 시험 때 쓰던 명령으로 모든 사용자에게 열리는 실수를 막는다.
readonly DISC_ALL_PHRASE="all-accounts-p1-p4-closed-owner-approved"
OAUTH_DISCONNECT_ACTIVATION_CONFIRM="${OAUTH_DISCONNECT_ACTIVATION_CONFIRM:-}"
DISC_ALLOW_DROPPED=0  # 명시 꺼짐에서 함수의 깨진 허용 계정 값을 넣지 않기로 했으면 1
DISC_ADDR_DROPPED=0   # 꺼짐 상태에서 깨졌거나 한쪽만 남은 연결 해제 주소를 넣지 않기로 했으면 1
SNAP_FIRST=""         # 이어받는 함수 값의 첫 읽기 결과 (쓰기 직전 재확인용)

usage() {
  cat <<'EOF'
사용법: server/deploy/oauth-lambda-deploy.sh deploy --enable --account <12자리> [옵션]
  --enable           배포 경로를 켠다. 없으면(또는 OAUTH_LAMBDA_ENABLE=1이 아니면) 아무것도 하지 않는다.
  --account A        AWS 계정 ID (또는 LAMBDA_PILOT_ACCOUNT)
  --region R         리전, 기본 ap-northeast-2 (또는 LAMBDA_PILOT_REGION)
  --profile P        AWS 프로필 (또는 LAMBDA_PILOT_PROFILE)
환경변수(값은 출력하지 않는다): 필수 OAUTH_ISSUER(기본 https://oauth.devai.ranikunlabs.com) OAUTH_RESOURCE_ID OAUTH_CLIENT_ID OAUTH_TOKEN_TABLE OAUTH_ACCOUNT_STATUS_TABLE OAUTH_CONSENT_TABLE OAUTH_PROVIDER_JWK_PARAM OAUTH_COOKIE_KEYS_PARAM OAUTH_CONSENT_PATH OAUTH_IDENTITY_LOGIN_URL OAUTH_HANDOFF_TABLE
선택(주지 않으면 함수에 있던 값을 유지): OAUTH_CHATGPT_CLIENT_ID OAUTH_RECONSENT_URL OAUTH_REVOKE_RETRY_ENABLED(true 또는 false)
ChatGPT 끄기: OAUTH_CHATGPT_CLIENT_OFF=true (ID와 함께 주면 중단. 값은 함수 환경에서 빠지고, 깨진 값도 뺄 수 있다)
문서 권한(발효 전, 기본 꺼짐, 주지 않으면 함수에 있던 값을 유지): OAUTH_DOCUMENT_SCOPES(on 또는 off) OAUTH_DOCUMENT_SCOPES_SINCE(epoch 초). 꺼짐→켜짐이면 최근 10분 안의 시각(지금)을 함께 준다. MCP 함수에도 같은 값을 준다.
  꺼짐→켜짐과 새 함수 켜기에는 OAUTH_DOCUMENT_NOTICE_DATE=YYYY-MM-DD(공개한 개인정보 안내의 시행일, UTC 기준, 오늘 이전이거나 오늘)도 함께 준다. 이미 켜진 재배포와 끄기에는 필요 없다.
연결 해제(선택, 주지 않으면 함수에 있던 값을 유지): OAUTH_DISCONNECT_ENABLED(true 또는 false) OAUTH_ORIGIN OAUTH_DISCONNECT_RETURN_URL OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES(계정 해시 목록 또는 all). true면 주소 두 개와 허용 계정도 함께 준다.
  꺼짐→켜짐과 허용 계정 변경은 OAUTH_DISCONNECT_ACTIVATION_CONFIRM=backlink-pass-owner-approved 도 함께 줘야 한다(사람 확인 표시, PASS 증명 아님).
  허용 계정이 all이면 문구가 다르다: OAUTH_DISCONNECT_ACTIVATION_CONFIRM=all-accounts-p1-p4-closed-owner-approved
EOF
}

log() { printf '%s\n' "$*" >&2; }
warn() { printf '경고: %s\n' "$*" >&2; }
die() { printf '중단: %s\n' "$*" >&2; exit 1; }
record() { CREATED_LIST="${CREATED_LIST}  - $*"$'\n'; }

on_exit() {
  local rc=$?
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
  if [ "$rc" -ne 0 ] && [ -n "$CREATED_LIST" ]; then
    printf '이번 실행에서 만든 리소스 (정리는 수동으로 한다. 이 스크립트에는 삭제 명령이 없다):\n%s' "$CREATED_LIST" >&2
  fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

require_cmd() {
  local c
  for c in "$@"; do
    command -v "$c" >/dev/null 2>&1 || die "필요한 명령이 없습니다: $c"
  done
}

aws_cli() {
  if [ -n "$PROFILE" ]; then
    aws --profile "$PROFILE" --region "$REGION" "$@"
  else
    aws --region "$REGION" "$@"
  fi
}

# 조회 실행. 반환 3: 찾을 수 없음(ResourceNotFound·NoSuchEntity·NotFound)만. 그 밖의 오류는 중단한다.
aws_probe() {
  local err="$TMP_DIR/probe-err.txt" out rc=0
  out="$("$@" 2>"$err")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '%s' "$out"
    return 0
  fi
  if grep -Eq 'ResourceNotFoundException|NoSuchEntity|NotFoundException' "$err"; then
    return 3
  fi
  cat "$err" >&2
  die "AWS 조회가 실패했습니다 (찾을 수 없음이 아닌 오류). 아무것도 바꾸지 않았습니다. 권한·리전·네트워크를 확인하세요."
}

exists_by() {
  local rc=0
  aws_probe "$@" >/dev/null || rc=$?
  case "$rc" in
    0) return 0 ;;
    3) return 1 ;;
    *) exit "$rc" ;;
  esac
}

parse_options() {
  need_value() { [ $# -ge 2 ] || die "$1 옵션에 값이 필요합니다."; }
  while [ $# -gt 0 ]; do
    case "$1" in
      --enable) ENABLED=1; shift ;;
      --account) need_value "$@"; ACCOUNT="$2"; shift 2 ;;
      --region) need_value "$@"; REGION="$2"; shift 2 ;;
      --profile) need_value "$@"; PROFILE="$2"; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      *) die "알 수 없는 옵션입니다 (값은 출력하지 않는다). 사용법은 -h로 확인하세요." ;;
    esac
  done
}

# 연결 해제 주소의 모양 검사(입력과 함수의 기존 값에 같이 쓴다). JSON에 그대로 넣어도 안전한 문자만 허용한다.
# 최종 판정은 check_env_with_server가 서버의 검사 함수로 한다.
origin_shape_ok() { [[ "$1" =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ ]]; }
# 허용 계정: 소문자 16진수 64자의 쉼표 목록 또는 단독 all(서버 disconnect-allowlist.mjs와 같은 규칙).
allow_shape_ok() { [[ "$1" =~ ^(all|[0-9a-f]{64}(,[0-9a-f]{64})*)$ ]]; }
return_url_shape_ok() { [[ "$1" =~ ^https://[A-Za-z0-9._/-]+$ ]]; }

# AWS를 부르기 전에 입력을 검사한다. 환경변수 값은 오류 문구에 넣지 않는다.
validate_inputs() {
  [[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] || die "--account(또는 LAMBDA_PILOT_ACCOUNT)는 12자리 계정 ID여야 합니다."
  [[ "$REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]$ ]] || die "리전 형식이 올바르지 않습니다."
  # Terraform(platform-infra lambda-dynamodb-iam.tf)이 만드는 역할 이름은 <함수 이름>-exec이며 리전을 붙이지 않는다.
  local role="$NAME-exec"
  [ "${#role}" -le 64 ] || die "함수 이름이 너무 깁니다 (역할 이름 64자 제한)."
  [[ "$OAUTH_TOKEN_TABLE" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] || die "환경변수 OAUTH_TOKEN_TABLE이 없거나 형식이 올바르지 않습니다 (값은 출력하지 않음)."
  [[ "$OAUTH_ACCOUNT_STATUS_TABLE" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] || die "환경변수 OAUTH_ACCOUNT_STATUS_TABLE이 없거나 형식이 올바르지 않습니다 (값은 출력하지 않음)."
  [[ "$OAUTH_RESOURCE_ID" =~ ^https://[A-Za-z0-9._/-]+$ ]] || die "환경변수 OAUTH_RESOURCE_ID가 없거나 https URL 형식이 아닙니다 (값은 출력하지 않음)."
  [[ "$OAUTH_ISSUER" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die "환경변수 OAUTH_ISSUER가 https origin 형식이 아닙니다 (값은 출력하지 않음)."
  [[ "$OAUTH_CLIENT_ID" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || die "환경변수 OAUTH_CLIENT_ID가 없거나 형식이 올바르지 않습니다 (값은 출력하지 않음)."
  # RPL-605: 끄기 스위치는 정확히 true 또는 빈 값만 받는다. 켜기 입력과 함께 주면 어느 쪽을 따를지 정할 수 없으니 막는다.
  case "$OAUTH_CHATGPT_CLIENT_OFF" in
    ""|true) ;;
    *) die "환경변수 OAUTH_CHATGPT_CLIENT_OFF는 정확히 true이거나 비워 둬야 합니다 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다." ;;
  esac
  if [ "$OAUTH_CHATGPT_CLIENT_OFF" = true ] && [ -n "$OAUTH_CHATGPT_CLIENT_ID" ]; then
    die "OAUTH_CHATGPT_CLIENT_OFF=true와 OAUTH_CHATGPT_CLIENT_ID를 함께 줄 수 없습니다 (값은 출력하지 않음). 끄려면 ID를 빼고, 켜려면 OFF를 빼세요. 아무것도 바꾸지 않았습니다."
  fi
  # RPL-605: 선택 변수. 배포 때마다 함수 환경을 통째로 쓰므로 여기서 받지 않으면 다음 배포에 ChatGPT 설정이 지워진다.
  if [ -n "$OAUTH_CHATGPT_CLIENT_ID" ]; then
    [[ "$OAUTH_CHATGPT_CLIENT_ID" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || die "환경변수 OAUTH_CHATGPT_CLIENT_ID의 형식이 올바르지 않습니다 (값은 출력하지 않음)."
    [ "$OAUTH_CHATGPT_CLIENT_ID" != "$OAUTH_CLIENT_ID" ] || die "환경변수 OAUTH_CHATGPT_CLIENT_ID가 OAUTH_CLIENT_ID와 같습니다 (값은 출력하지 않음)."
  fi
  # 재동의 주소: 서버 판정(readOAuthEnv)은 check_env_with_server가 한다. 여기서는 JSON에 그대로 넣어도 안전한 모양만 본다.
  if [ -n "$OAUTH_RECONSENT_URL" ]; then
    return_url_shape_ok "$OAUTH_RECONSENT_URL" || die "환경변수 OAUTH_RECONSENT_URL은 https 주소(영문·숫자·. _ / - 만, query·fragment 없음)여야 합니다 (값은 출력하지 않음)."
  fi
  [[ "$OAUTH_CONSENT_TABLE" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] || die "환경변수 OAUTH_CONSENT_TABLE이 없거나 형식이 올바르지 않습니다 (값은 출력하지 않음)."
  [[ "$OAUTH_HANDOFF_TABLE" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] || die "환경변수 OAUTH_HANDOFF_TABLE이 없거나 형식이 올바르지 않습니다 (값은 출력하지 않음)."
  # 상호작용 주소 기준 경로: 슬래시로 나뉜 영문·숫자·-·_ 조각만 쓴다(query·fragment·.. 없음).
  [[ "$OAUTH_CONSENT_PATH" =~ ^/[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$ ]] || die "환경변수 OAUTH_CONSENT_PATH가 없거나 경로 형식이 아닙니다 (값은 출력하지 않음)."
  # Identity 로그인 주소: https, 자격 증명·query·fragment 없음.
  [[ "$OAUTH_IDENTITY_LOGIN_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~-]+)*/?$ ]] || die "환경변수 OAUTH_IDENTITY_LOGIN_URL이 없거나 https 주소 형식이 아닙니다 (값은 출력하지 않음)."
  [[ "$OAUTH_PROVIDER_JWK_PARAM" =~ ^/?[A-Za-z0-9_./-]{1,512}$ ]] || die "환경변수 OAUTH_PROVIDER_JWK_PARAM이 없거나 Parameter 이름 형식이 아닙니다 (값은 출력하지 않음)."
  [[ "$OAUTH_COOKIE_KEYS_PARAM" =~ ^/?[A-Za-z0-9_./-]{1,512}$ ]] || die "환경변수 OAUTH_COOKIE_KEYS_PARAM이 없거나 Parameter 이름 형식이 아닙니다 (값은 출력하지 않음)."
  # 연결 해제 스위치: 정확히 true·false만 받는다. 켤 때는 주소 두 개와 허용 계정을 같은 명령에 명시해야 한다.
  case "$OAUTH_DISCONNECT_ENABLED" in
    ""|false) ;;
    true) { [ -n "$OAUTH_ORIGIN" ] && [ -n "$OAUTH_DISCONNECT_RETURN_URL" ] && [ -n "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" ]; } || die "OAUTH_DISCONNECT_ENABLED=true이면 OAUTH_ORIGIN, OAUTH_DISCONNECT_RETURN_URL, OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES를 함께 줘야 합니다. 켜진 상태를 그대로 두려면 넷 다 비우세요." ;;
    *) die "환경변수 OAUTH_DISCONNECT_ENABLED는 정확히 true 또는 false여야 합니다 (값은 출력하지 않음)." ;;
  esac
  case "$OAUTH_REVOKE_RETRY_ENABLED" in
    ""|true|false) ;;
    *) die "환경변수 OAUTH_REVOKE_RETRY_ENABLED는 정확히 true 또는 false여야 합니다 (값은 출력하지 않음)." ;;
  esac
  case "$OAUTH_DOCUMENT_SCOPES" in
    ""|on|off) ;;
    *) die "환경변수 OAUTH_DOCUMENT_SCOPES는 정확히 on 또는 off여야 합니다 (값은 출력하지 않음)." ;;
  esac
  if [ -n "$OAUTH_DOCUMENT_SCOPES_SINCE" ]; then
    [ "$OAUTH_DOCUMENT_SCOPES" != off ] || die "OAUTH_DOCUMENT_SCOPES=off이면 OAUTH_DOCUMENT_SCOPES_SINCE를 주지 않습니다."
    since_ok "$OAUTH_DOCUMENT_SCOPES_SINCE" || die "환경변수 OAUTH_DOCUMENT_SCOPES_SINCE는 지금이거나 지난 시각의 epoch 초(숫자 10자리)여야 합니다 (값은 출력하지 않음)."
  fi
  # 연결 해제용 두 값은 함께 있거나 함께 없어야 한다.
  if [ -n "$OAUTH_ORIGIN$OAUTH_DISCONNECT_RETURN_URL" ]; then
    origin_shape_ok "$OAUTH_ORIGIN" || die "환경변수 OAUTH_ORIGIN은 https origin(경로 없음)이어야 하며 OAUTH_DISCONNECT_RETURN_URL과 함께 필요합니다 (값은 출력하지 않음)."
    return_url_shape_ok "$OAUTH_DISCONNECT_RETURN_URL" || die "환경변수 OAUTH_DISCONNECT_RETURN_URL은 https URL(query·fragment 없음)이어야 하며 OAUTH_ORIGIN과 함께 필요합니다 (값은 출력하지 않음)."
  fi
  if [ -n "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" ]; then
    allow_shape_ok "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" || die "환경변수 OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES는 소문자 16진수 64자의 쉼표 목록이거나 단독 all이어야 합니다. 계정 ID 원문은 넣지 않습니다 (값은 출력하지 않음)."
  fi
  ROLE="$role"
  LOG_GROUP="/aws/lambda/$NAME"
}

check_account() {
  local actual
  actual="$(aws_cli sts get-caller-identity --query Account --output text)" \
    || die "자격 증명을 확인하지 못했습니다 (sts get-caller-identity 실패)."
  if [ "$actual" != "$ACCOUNT" ]; then
    die "계정이 기대값과 다릅니다. 프로필이나 --account를 확인하세요. 아무 변경도 하지 않았습니다."
  fi
  log "계정 확인: 일치 (리전 $REGION)"
}

function_exists() { exists_by aws_cli lambda get-function-configuration --function-name "$NAME" --query FunctionArn --output text; }
url_exists() { exists_by aws_cli lambda get-function-url-config --function-name "$NAME" --query FunctionUrl --output text; }
role_exists() { exists_by aws_cli iam get-role --role-name "$ROLE"; }
log_group_exists() {
  local found rc=0
  found="$(aws_probe aws_cli logs describe-log-groups --log-group-name-prefix "$LOG_GROUP" \
    --query "logGroups[?logGroupName=='$LOG_GROUP'].logGroupName" --output text)" || rc=$?
  case "$rc" in
    0) ;;
    3) return 1 ;;
    *) die "로그 그룹을 조회하지 못했습니다. 아무것도 바꾸지 않았습니다." ;;
  esac
  [ -n "$found" ] && [ "$found" != "None" ]
}

function_owned() {
  local arn p
  arn="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" --query FunctionArn --output text)" \
    || die "함수 ARN을 읽지 못했습니다."
  p="$(aws_probe aws_cli lambda list-tags --resource "$arn" --query "Tags.$OAUTH_TAG_KEY" --output text)" || die "함수 태그를 읽지 못했습니다."
  [ "$p" = "$OAUTH_TAG_VALUE" ]
}

role_owned() {
  local p
  p="$(aws_probe aws_cli iam list-role-tags --role-name "$ROLE" --query "Tags[?Key=='$OAUTH_TAG_KEY'].Value | [0]" --output text)" || die "역할 태그를 읽지 못했습니다."
  [ "$p" = "$OAUTH_TAG_VALUE" ]
}

log_group_owned() {
  local arn p
  arn="arn:aws:logs:$REGION:$ACCOUNT:log-group:$LOG_GROUP"
  p="$(aws_probe aws_cli logs list-tags-for-resource --resource-arn "$arn" --query "tags.$OAUTH_TAG_KEY" --output text)" || die "로그 그룹 태그를 읽지 못했습니다."
  [ "$p" = "$OAUTH_TAG_VALUE" ]
}

# 쓰기 전 점검. 하나라도 어긋나면 아무것도 바꾸지 않고 중단한다.
preflight_oauth() {
  if function_exists; then
    function_owned || die "함수 $NAME 의 소유 태그가 다릅니다. 아무것도 바꾸지 않았습니다."
  fi
  if url_exists; then
    die "함수 $NAME 에 공개 Function URL이 있습니다. 이 경로는 URL을 만들지도 바꾸지도 않는다. URL을 먼저 정리한 뒤 다시 실행하세요. 아무것도 바꾸지 않았습니다."
  fi
  role_exists || die "실행 역할 $ROLE 이(가) 없습니다. server/deploy/OAUTH-LAMBDA.md의 Owner 게이트로 먼저 만드세요. 아무것도 바꾸지 않았습니다."
  role_owned || die "실행 역할 $ROLE 의 소유 태그가 다릅니다. 아무것도 바꾸지 않았습니다."
  if log_group_exists; then
    log_group_owned || die "로그 그룹 $LOG_GROUP 의 소유 태그가 다릅니다. 아무것도 바꾸지 않았습니다."
  fi
  ROLE_ARN="$(aws_probe aws_cli iam get-role --role-name "$ROLE" --query Role.Arn --output text)" || die "역할 ARN을 읽지 못했습니다."
  log "사전 점검 통과 (함수·역할·로그 그룹 소유 확인, 공개 URL 없음)"
}

# 함수 환경변수 한 개를 읽는다. 없으면 빈 문자열. 조회 오류는 중단한다(lambda-pilot.sh의 existing_var와 같은 규칙).
existing_var() {
  local v
  v="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" \
    --query "Environment.Variables.$1" --output text)" || die "함수의 환경변수를 읽지 못했습니다 ($1). 아무것도 바꾸지 않았습니다."
  if [ "$v" = "None" ]; then v=""; fi
  printf '%s' "$v"
}

# 이름, 이전 값, 이후 값을 받아 바뀌는지만 알린다. 값은 출력하지 않는다.
log_change() {
  if [ "$2" = "$3" ]; then
    if [ -n "$3" ]; then log "$1: 유지"; else log "$1: 없음"; fi
  elif [ -z "$2" ]; then log "$1: 새로 넣음"
  else log "$1: 바뀜"
  fi
}

# RPL-447: 배포는 함수 환경을 통째로 쓴다. 입력하지 않은 연결 해제 설정은 함수에 있던 값을 이어받아 말없이 지워지지 않게 한다.
# 이어받을 값이 일부뿐이거나 형식이 틀리면 추측하지 않고 중단한다. 읽기만 하며, 무엇이 바뀌는지 첫 쓰기 전에 알린다.
# 함수 환경변수를 읽을 수 있는지 확인한다. 복호화에 실패하면 Variables가 비어 보인다. "설정 없음"으로 오해해 지우지 않도록 먼저 본다.
function_env_readable() {
  local env_error
  env_error="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" \
    --query Environment.Error.ErrorCode --output text)" || die "함수의 환경변수를 읽지 못했습니다. 아무것도 바꾸지 않았습니다."
  { [ -z "$env_error" ] || [ "$env_error" = "None" ]; } || die "함수의 환경변수를 읽지 못했습니다 (AWS가 환경변수 오류를 돌려줌). 아무것도 바꾸지 않았습니다."
}

# 판정 플래그(전역). 입력이 명시했는지, 함수에서 이어받았는지, 실제로 뺐는지를 구분한다.
DISC_EXPLICIT_OFF=0    # OAUTH_DISCONNECT_ENABLED=false를 이번 명령에서 명시했다
DISC_ADDR_INHERITED=0  # 연결 해제 주소를 함수에서 이어받았다(입력 없음)
RECON_INHERITED=0      # 재동의 주소를 함수에서 이어받았다(입력 없음)
RECON_DROPPED=0        # 재동의 주소를 넣지 않기로 했다

snap_of() { printf '%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s\037%s' "$@"; }

# 이어받는 함수 값을 한 번만 읽는다. 판정과 쓰기 직전 재확인은 모두 이 첫 읽기를 기준으로 삼는다.
read_inherited() {
  CUR_FN=0
  CUR_ON=""
  CUR_ORIGIN=""
  CUR_RETURN=""
  CUR_ALLOW=""
  CUR_CHATGPT=""
  CUR_RECON=""
  CUR_ACCOUNTS=""
  CUR_RETRY=""
  CUR_DOC=""
  CUR_DOC_SINCE=""
  if function_exists; then
    CUR_FN=1
    function_env_readable
    CUR_ON="$(existing_var OAUTH_DISCONNECT_ENABLED)"
    CUR_ORIGIN="$(existing_var OAUTH_ORIGIN)"
    CUR_RETURN="$(existing_var OAUTH_DISCONNECT_RETURN_URL)"
    CUR_ALLOW="$(existing_var OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES)"
    CUR_CHATGPT="$(existing_var OAUTH_CHATGPT_CLIENT_ID)"
    CUR_RECON="$(existing_var OAUTH_RECONSENT_URL)"
    CUR_ACCOUNTS="$(existing_var OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES)"
    CUR_RETRY="$(existing_var OAUTH_REVOKE_RETRY_ENABLED)"
    CUR_DOC="$(existing_var OAUTH_DOCUMENT_SCOPES)"
    CUR_DOC_SINCE="$(existing_var OAUTH_DOCUMENT_SCOPES_SINCE)"
  fi
  SNAP_FIRST="$(snap_of "$CUR_FN" "$CUR_ON" "$CUR_ORIGIN" "$CUR_RETURN" "$CUR_CHATGPT" "$CUR_RECON" "$CUR_ALLOW" "$CUR_RETRY" "$CUR_DOC" "$CUR_DOC_SINCE" "$CUR_ACCOUNTS")"
}

# 쓰기 직전에 같은 값을 다시 읽는다. 값 자체는 비교에만 쓰고 출력하지 않는다.
snapshot_fresh() {
  local f=0 a="" b="" c="" d="" e="" g="" h="" i="" j="" k=""
  if function_exists; then
    f=1
    function_env_readable
    a="$(existing_var OAUTH_DISCONNECT_ENABLED)"
    b="$(existing_var OAUTH_ORIGIN)"
    c="$(existing_var OAUTH_DISCONNECT_RETURN_URL)"
    d="$(existing_var OAUTH_CHATGPT_CLIENT_ID)"
    e="$(existing_var OAUTH_RECONSENT_URL)"
    g="$(existing_var OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES)"
    h="$(existing_var OAUTH_REVOKE_RETRY_ENABLED)"
    i="$(existing_var OAUTH_DOCUMENT_SCOPES)"
    j="$(existing_var OAUTH_DOCUMENT_SCOPES_SINCE)"
    k="$(existing_var OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES)"
  fi
  snap_of "$f" "$a" "$b" "$c" "$d" "$e" "$g" "$h" "$i" "$j" "$k"
}

# 쓰기 직전 재확인. 첫 읽기와 다르면 아무것도 바꾸지 않고 중단한다.
# 재확인 뒤 update-function 호출 전까지 로그 그룹 확인·생성 호출이 한 번 있다. 그 사이에 바뀐 값은 이번 실행이 잡지 못한다(한계).
recheck_inherited() {
  [ "$(snapshot_fresh)" = "$SNAP_FIRST" ] \
    || die "함수의 연결 해제·선택 설정이 배포 준비 중에 바뀌었습니다. 아무것도 바꾸지 않았습니다. 다시 실행하세요 (값은 출력하지 않음)."
}

# 이번 배포 결과의 허용 계정에 맞는 확인 문구. 입력이 없으면 함수에 있던 값을 이어받으므로 그 값으로 정한다.
disc_confirm_phrase() {
  if [ "${OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES:-$CUR_ALLOW}" = all ]; then printf '%s' "$DISC_ALL_PHRASE"; else printf '%s' "$DISC_ACTIVATION_PHRASE"; fi
}

# 해제가 미치는 범위를 값 없이 개수로만 알린다(중복 해시는 하나로 센다).
log_disconnect_scope() {
  local n
  [ -n "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" ] || return 0
  if [ "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" = all ]; then log "범위: 전체 계정"; return 0; fi
  n="$(printf '%s\n' "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" | tr ',' '\n' | sort -u | wc -l | tr -d ' ')"
  log "범위: 허용 계정 ${n}개"
}

# 연결 해제 스위치와 주소를 정한다. 입력이 있으면 입력을, 없으면 함수의 첫 읽기 값을 쓴다.
resolve_disconnect_env() {
  local before="꺼짐" after="꺼짐" source="명시 입력" input_addr=0 pair_cur=0 pair_ok=0 phrase
  phrase="$(disc_confirm_phrase)"
  case "$CUR_ON" in
    true) before="켜짐" ;;
    ""|false) ;;
    *) before="알 수 없음" ;;
  esac
  DISC_EXPLICIT_OFF=0
  if [ "$OAUTH_DISCONNECT_ENABLED" = false ]; then DISC_EXPLICIT_OFF=1; fi
  if [ -z "$OAUTH_DISCONNECT_ENABLED" ]; then
    [ "$before" != "알 수 없음" ] || die "함수에 있는 연결 해제 스위치 값을 해석할 수 없습니다. OAUTH_DISCONNECT_ENABLED를 true 또는 false로 명시하세요. 아무것도 바꾸지 않았습니다."
    OAUTH_DISCONNECT_ENABLED="$CUR_ON"
    source="기존 값 유지"
  fi
  DISC_ADDR_INHERITED=0
  if [ -n "$OAUTH_ORIGIN" ]; then
    input_addr=1
  else
    OAUTH_ORIGIN="$CUR_ORIGIN"
    OAUTH_DISCONNECT_RETURN_URL="$CUR_RETURN"
    if [ -n "$CUR_ORIGIN$CUR_RETURN" ]; then DISC_ADDR_INHERITED=1; fi
  fi
  if origin_shape_ok "$CUR_ORIGIN" && return_url_shape_ok "$CUR_RETURN"; then pair_cur=1; fi
  if origin_shape_ok "$OAUTH_ORIGIN" && return_url_shape_ok "$OAUTH_DISCONNECT_RETURN_URL"; then pair_ok=1; fi
  if [ "$OAUTH_DISCONNECT_ENABLED" = true ]; then after="켜짐"; fi
  if [ "$after" = "켜짐" ]; then
    [ "$pair_ok" = 1 ] || die "연결 해제 주소가 일부만 있거나 형식이 틀려 켤 수 없습니다. OAUTH_ORIGIN과 OAUTH_DISCONNECT_RETURN_URL을 함께 명시하세요 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
    # 확인 표시는 꺼짐(또는 새 함수)→켜짐, 또는 주소가 없던 켜진 함수에 주소를 새로 주는 경우에만 요구한다.
    if [ "$before" != "켜짐" ] || { [ "$pair_cur" = 0 ] && [ "$input_addr" = 1 ]; }; then
      [ "$OAUTH_DISCONNECT_ACTIVATION_CONFIRM" = "$phrase" ] \
        || die "연결 해제를 켜려면 OAUTH_DISCONNECT_ACTIVATION_CONFIRM=$phrase 를 함께 주세요. 이 값은 사람의 확인 표시일 뿐 PASS 증명이 아니며 함수 환경에 저장하지 않습니다. 켜기 조건은 harness-foundation-docs의 docs/contracts/backend-service-foundation/platform-v2-auth-contract.md §10.2.a에 있습니다. 네 조건이 모두 닫히고, 점검 PASS 기록과 Owner 승인이 있어야 켭니다. 아무것도 바꾸지 않았습니다."
    fi
  elif [ -n "$OAUTH_ORIGIN$OAUTH_DISCONNECT_RETURN_URL" ] && [ "$pair_ok" = 0 ]; then
    # 끄기: 함수에서 이어받은 깨진 주소는 명시 false일 때만 뺀다. 입력 없는 재배포는 막힌 함수를 말없이 다시 열지 않도록 중단한다.
    if [ "$DISC_EXPLICIT_OFF" = 1 ] && [ "$DISC_ADDR_INHERITED" = 1 ]; then
      log "연결 해제 주소: 넣지 않음 (명시 꺼짐 + 함수의 깨진 값, 값은 출력하지 않음)"
      OAUTH_ORIGIN=""
      OAUTH_DISCONNECT_RETURN_URL=""
      DISC_ADDR_DROPPED=1
    else
      die "함수에 있는 연결 해제 주소가 깨졌거나 한쪽만 있어 그대로 둘 수 없습니다. 주소를 버리려면 OAUTH_DISCONNECT_ENABLED=false를 명시해 다시 배포하세요(주소 두 개가 빠지고 꺼짐으로 바뀝니다). 주소를 고치려면 OAUTH_ORIGIN과 OAUTH_DISCONNECT_RETURN_URL을 올바른 값으로 함께 주세요 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
    fi
  fi
  resolve_disconnect_allow "$after"
  log "연결 해제 스위치: $before → $after ($source)"
  log_disconnect_scope
  if [ "$DISC_ADDR_DROPPED" != 1 ]; then
    log_change OAUTH_ORIGIN "$CUR_ORIGIN" "$OAUTH_ORIGIN"
    log_change OAUTH_DISCONNECT_RETURN_URL "$CUR_RETURN" "$OAUTH_DISCONNECT_RETURN_URL"
  fi
  if [ "$DISC_ALLOW_DROPPED" != 1 ]; then log_change OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES "$CUR_ALLOW" "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES"; fi
}

# 해제를 처리할 계정을 정한다. 입력이 있으면 입력을, 없으면 함수의 값을 쓴다. 인자: 이번 배포 뒤의 스위치(켜짐|꺼짐).
resolve_disconnect_allow() {
  local phrase
  phrase="$(disc_confirm_phrase)"
  if [ -n "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" ]; then
    # 목록을 바꾸면 해제할 수 있는 사람이 바뀐다. all 전환도 여기에 걸린다. 스위치가 꺼져 있어도 다음 켜기에 쓰일 값이므로 같게 본다.
    if [ "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" != "$CUR_ALLOW" ] && [ "$OAUTH_DISCONNECT_ACTIVATION_CONFIRM" != "$phrase" ]; then
      die "OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES를 바꾸려면 OAUTH_DISCONNECT_ACTIVATION_CONFIRM=$phrase 를 함께 주세요. 끄기만 하려면 이 값을 빼고 OAUTH_DISCONNECT_ENABLED=false만 주세요 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
    fi
    return 0
  fi
  OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES="$CUR_ALLOW"
  if [ "$1" = "켜짐" ]; then
    allow_shape_ok "$CUR_ALLOW" || die "연결 해제가 켜진 함수에 허용 계정(OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES)이 없거나 형식이 틀립니다. 올바른 값을 명시하거나 OAUTH_DISCONNECT_ENABLED=false로 끄세요 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
  elif [ -n "$CUR_ALLOW" ] && ! allow_shape_ok "$CUR_ALLOW"; then
    # 깨진 주소와 같은 규칙: 명시 false일 때만 뺀다.
    [ "$DISC_EXPLICIT_OFF" = 1 ] || die "함수에 있는 연결 해제 허용 계정(OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES)의 형식이 틀립니다. 버리려면 OAUTH_DISCONNECT_ENABLED=false를 명시하고, 고치려면 올바른 값을 주세요 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
    log "연결 해제 허용 계정: 넣지 않음 (명시 꺼짐 + 함수의 깨진 값, 값은 출력하지 않음)"
    OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES=""
    DISC_ALLOW_DROPPED=1
  fi
}

# RPL-447 2차: 입력이 없는 선택 값(ChatGPT 클라이언트 ID, 재동의 주소)은 함수에 있던 값을 이어받는다(lambda-pilot.sh RPL-545와 같은 규칙).
# 이어받은 값도 환경 파일에 JSON으로 그대로 들어가므로 셸에서 모양을 본다. 서버 판정(readOAuthEnv)은 check_env_with_server가 한다.
resolve_optional_env() {
  local chatgpt_in="$OAUTH_CHATGPT_CLIENT_ID"
  CHATGPT_DROPPED=0
  if [ "$OAUTH_CHATGPT_CLIENT_OFF" = true ]; then
    # RPL-605 끄기: 명시 true면 함수 값을 이어받지 않는다. 함수 값이 깨졌어도 여기서 빠지므로 뺄 수 있다.
    OAUTH_CHATGPT_CLIENT_ID=""
    CHATGPT_DROPPED=1
  elif [ -z "$OAUTH_CHATGPT_CLIENT_ID" ]; then
    OAUTH_CHATGPT_CLIENT_ID="$CUR_CHATGPT"
  fi
  if [ "$CHATGPT_DROPPED" = 1 ]; then log "ChatGPT 클라이언트: 꺼짐 (끄기 입력, 값은 출력하지 않음)"
  elif [ -n "$chatgpt_in" ]; then log "ChatGPT 클라이언트: 켜짐 (입력한 값, 값은 출력하지 않음)"
  elif [ -n "$CUR_CHATGPT" ]; then log "ChatGPT 클라이언트: 이어받음 (함수 값 유지, 값은 출력하지 않음)"
  else log "ChatGPT 클라이언트: 꺼짐 (입력 없고 함수에도 없음)"
  fi
  RECON_INHERITED=0
  if [ -z "$OAUTH_RECONSENT_URL" ]; then
    OAUTH_RECONSENT_URL="$CUR_RECON"
    if [ -n "$CUR_RECON" ]; then RECON_INHERITED=1; fi
  fi
  if [ -n "$OAUTH_CHATGPT_CLIENT_ID" ]; then
    [[ "$OAUTH_CHATGPT_CLIENT_ID" =~ ^[A-Za-z0-9_-]{1,64}$ ]] && [ "$OAUTH_CHATGPT_CLIENT_ID" != "$OAUTH_CLIENT_ID" ] \
      || die "OAUTH_CHATGPT_CLIENT_ID(입력 또는 함수의 기존 값)가 형식에 어긋나거나 OAUTH_CLIENT_ID와 같습니다 (값은 출력하지 않음). 함수의 값이 깨졌다면 OAUTH_CHATGPT_CLIENT_OFF=true로 빼거나 올바른 값을 주세요. 아무것도 바꾸지 않았습니다."
  fi
  if [ -n "$OAUTH_RECONSENT_URL" ] && ! return_url_shape_ok "$OAUTH_RECONSENT_URL"; then
    if [ "$DISC_EXPLICIT_OFF" = 1 ] && [ "$RECON_INHERITED" = 1 ]; then
      log "재동의 주소: 넣지 않음 (명시 꺼짐 + 함수의 깨진 값, 값은 출력하지 않음)"
      OAUTH_RECONSENT_URL=""
      RECON_DROPPED=1
    else
      die "OAUTH_RECONSENT_URL의 모양이 https 주소가 아닙니다. 함수의 깨진 값이면 OAUTH_DISCONNECT_ENABLED=false를 명시해 다시 배포하면 빠집니다. 입력한 값이면 올바른 주소로 고치세요 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
    fi
  fi
  # 예약 폐기 재처리: 서버는 정확히 true만 켜짐으로 본다. 켜짐만 환경 파일에 넣으므로, 꺼짐과 이름 없음은 같다.
  if [ -z "$OAUTH_REVOKE_RETRY_ENABLED" ] && [ "$CUR_RETRY" = true ]; then OAUTH_REVOKE_RETRY_ENABLED=true; fi
  if [ "$OAUTH_REVOKE_RETRY_ENABLED" = true ]; then log "예약 폐기 재처리: 켜짐"; else log "예약 폐기 재처리: 꺼짐"; fi
  log_change OAUTH_CHATGPT_CLIENT_ID "$CUR_CHATGPT" "$OAUTH_CHATGPT_CLIENT_ID"
  if [ "$RECON_DROPPED" != 1 ]; then log_change OAUTH_RECONSENT_URL "$CUR_RECON" "$OAUTH_RECONSENT_URL"; fi
}

# 기준 시각 형식(서버의 documentScopesSince와 같다): epoch 초 10자리이고 아직 오지 않은 시각이 아니다.
since_ok() { [[ "$1" =~ ^[1-9][0-9]{9}$ ]] && [ "$1" -le "$(date +%s)" ]; }
# 개인정보 안내 시행일 확인 함수(document_notice_ok)는 lambda-pilot.sh와 같은 파일에 둔다 (RPL-633).
source "$(dirname "${BASH_SOURCE[0]}")/document-notice-check.sh"

# 문서 권한(RPL-633, 발효 전). 서버는 스위치가 정확히 on이고 기준 시각이 올바를 때만 켜짐으로 본다. 꺼짐이면 두 이름을 모두 넣지 않는다.
# 다시 켤 때 옛 동의가 되살아나지 않도록 꺼짐→켜짐에는 최근 10분 안의 기준 시각만 받고, 켜진 동안 기준 시각을 앞으로 되돌리지 않는다.
resolve_document_scopes() {
  local on=0
  if [ "$CUR_DOC" = on ]; then on=1; fi
  if [ "$on" = 1 ] && [ -z "$OAUTH_DOCUMENT_SCOPES" ]; then OAUTH_DOCUMENT_SCOPES=on; fi
  if [ "$OAUTH_DOCUMENT_SCOPES" != on ]; then
    [ -z "$OAUTH_DOCUMENT_SCOPES_SINCE" ] || die "문서 권한이 꺼져 있습니다. 켜려면 OAUTH_DOCUMENT_SCOPES=on을 OAUTH_DOCUMENT_SCOPES_SINCE와 함께 주세요. 아무것도 바꾸지 않았습니다."
    OAUTH_DOCUMENT_SCOPES=""
    log "문서 권한: 꺼짐"
    return 0
  fi
  if [ -z "$OAUTH_DOCUMENT_SCOPES_SINCE" ]; then
    [ "$on" = 1 ] || die "문서 권한을 켜려면 OAUTH_DOCUMENT_SCOPES_SINCE에 지금 시각(epoch 초)을 함께 주세요. 그 앞의 문서 동의는 인정하지 않습니다. 아무것도 바꾸지 않았습니다."
    since_ok "$CUR_DOC_SINCE" || die "함수에 있는 OAUTH_DOCUMENT_SCOPES_SINCE가 없거나 형식이 틀립니다. 올바른 값을 주거나 OAUTH_DOCUMENT_SCOPES=off로 끄세요 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
    OAUTH_DOCUMENT_SCOPES_SINCE="$CUR_DOC_SINCE"
  elif [ "$on" = 0 ] && [ "$OAUTH_DOCUMENT_SCOPES_SINCE" -lt "$(($(date +%s) - 600))" ]; then
    die "문서 권한을 켤 때 OAUTH_DOCUMENT_SCOPES_SINCE는 최근 10분 안의 시각이어야 합니다 (값은 출력하지 않음). 오래된 시각이면 옛 문서 동의가 되살아납니다. 지금 시각을 주세요. 아무것도 바꾸지 않았습니다."
  elif [ "$on" = 1 ] && since_ok "$CUR_DOC_SINCE" && [ "$OAUTH_DOCUMENT_SCOPES_SINCE" -lt "$CUR_DOC_SINCE" ]; then
    die "OAUTH_DOCUMENT_SCOPES_SINCE를 함수에 있는 값보다 앞으로 되돌릴 수 없습니다. 옛 문서 동의가 되살아납니다. 아무것도 바꾸지 않았습니다."
  fi
  # 꺼짐→켜짐과 새 함수 켜기는 개인정보 안내 시행일 확인이 필요하다. 이미 켜진 재배포는 필요 없다 (lambda-pilot.sh의 문서 도구 켜기와 같은 규칙).
  # 면제는 함수의 스위치가 on이고 현재 기준 시각이 올바를 때만 인정한다. 기준 시각이 깨졌으면 서버도 켜진 것으로 보지 않는다 (PR 840).
  if [ "$on" = 0 ] || ! since_ok "$CUR_DOC_SINCE"; then
    [ -n "$OAUTH_DOCUMENT_NOTICE_DATE" ] \
      || die "문서 권한을 처음 켜려면 OAUTH_DOCUMENT_NOTICE_DATE=YYYY-MM-DD(공개한 개인정보 안내의 시행일)가 필요합니다. 아무것도 바꾸지 않았습니다."
    document_notice_ok "$OAUTH_DOCUMENT_NOTICE_DATE" \
      || die "OAUTH_DOCUMENT_NOTICE_DATE는 지난 날짜 또는 오늘(UTC)의 YYYY-MM-DD 날짜여야 합니다. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
  fi
  # 허용 계정 목록(RPL-633): 권한을 켜면 목록이 있어야 한다. 입력이 없으면 함수에 있던 값을 유지하되 쓰기 전에 형식을 확인한다.
  OAUTH_DOC_ACCOUNTS="$OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES"
  [ -n "$OAUTH_DOC_ACCOUNTS" ] || OAUTH_DOC_ACCOUNTS="$CUR_ACCOUNTS"
  if [ "$OAUTH_DOCUMENT_SCOPES" = on ]; then
    [[ "$OAUTH_DOC_ACCOUNTS" =~ ^[0-9a-f]{64}(,[0-9a-f]{64})*$ ]] \
      || die "문서 권한을 켜려면 OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES(허용 계정 해시 목록)가 필요하고 형식이 맞아야 합니다. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
    log "문서 허브: 허용 계정 $(printf '%s\n' "$OAUTH_DOC_ACCOUNTS" | tr ',' '\n' | sort -u | wc -l | tr -d ' ')개"
    # 이미 켜진 함수의 목록이 바뀌었는지 값 없이 알린다(RPL-633).
    if [ -n "$CUR_ACCOUNTS" ]; then
      if [ "$OAUTH_DOC_ACCOUNTS" = "$CUR_ACCOUNTS" ]; then log "허용 계정 목록: 그대로"; else log "허용 계정 목록: 바뀜"; fi
    fi
  else
    OAUTH_DOC_ACCOUNTS=""
  fi
  log "문서 권한: 켜짐"
  log_change OAUTH_DOCUMENT_SCOPES_SINCE "$CUR_DOC_SINCE" "$OAUTH_DOCUMENT_SCOPES_SINCE"
}

# 함수에 값이 있는 서버 이름이 새 환경 파일에서 빠지면 배포를 막는다. 배포는 환경을 통째로 쓰므로 빠진 이름은 조용히 지워진다.
# 연결 해제 스위치는 이번 입력·유지 결과가 true가 아니면(끄기 명시, 이미 꺼짐) 파일에 넣지 않는 것이 맞으므로 예외다.
guard_known_names() {
  local n cur
  function_exists || return 0
  # 허용 계정 목록은 OAuth 서버 목록(OAUTH_ 접두사)이 아니라 문서 권한 옆에서 따로 지킨다(RPL-633).
  for n in "${SERVER_ENV_NAMES[@]}" OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES; do
    cur="$(existing_var "$n")"
    [ -n "$cur" ] || continue
    if [ "$n" = OAUTH_DISCONNECT_ENABLED ] && [ "$OAUTH_DISCONNECT_ENABLED" != true ]; then continue; fi
    if [ "$n" = OAUTH_REVOKE_RETRY_ENABLED ] && [ "$OAUTH_REVOKE_RETRY_ENABLED" != true ]; then continue; fi
    if [ "$OAUTH_DOCUMENT_SCOPES" != on ] && { [ "$n" = OAUTH_DOCUMENT_SCOPES ] || [ "$n" = OAUTH_DOCUMENT_SCOPES_SINCE ] || [ "$n" = OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES ]; }; then continue; fi
    if [ "$DISC_ADDR_DROPPED" = 1 ] && { [ "$n" = OAUTH_ORIGIN ] || [ "$n" = OAUTH_DISCONNECT_RETURN_URL ]; }; then continue; fi
    if [ "$DISC_ALLOW_DROPPED" = 1 ] && [ "$n" = OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES ]; then continue; fi
    if [ "$RECON_DROPPED" = 1 ] && [ "$n" = OAUTH_RECONSENT_URL ]; then continue; fi
    if [ "$CHATGPT_DROPPED" = 1 ] && [ "$n" = OAUTH_CHATGPT_CLIENT_ID ]; then continue; fi
    grep -q "\"$n\":" "$ENV_FILE" \
      || die "함수에 있는 $n 이(가) 새 환경 파일에 없습니다. 배포하면 지워지므로 중단합니다 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
  done
}

deploy_source_sha() {
  local sha
  sha="$(git -C "$REPO_DIR" rev-parse HEAD)" || die "git HEAD를 읽지 못했습니다."
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "git HEAD SHA 형식이 올바르지 않습니다."
  printf '%s' "$sha"
}

check_package_inputs_clean() {
  local dirty
  dirty="$(git -C "$REPO_DIR" status --porcelain -- "${PACKAGE_PATHS[@]}")" \
    || die "git 상태를 확인하지 못했습니다. 저장소 안에서 실행하세요."
  if [ -n "$dirty" ]; then
    printf '%s\n' "$dirty" >&2
    die "패키지 입력에 커밋되지 않은 변경이나 추적되지 않은 파일이 있어 배포하지 않습니다."
  fi
}

build_package() {
  local stage="$TMP_DIR/stage"
  PKG_ZIP="$TMP_DIR/oauth-lambda.zip"
  mkdir -p "$stage"
  # 추적 중인 파일만 DEPLOY_SHA 커밋에서 꺼낸다.
  git -C "$REPO_DIR" archive --format=tar "$DEPLOY_SHA" "${PACKAGE_PATHS[@]}" | tar -x -C "$stage"
  ( cd "$stage/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >&2 )
  ( cd "$stage" && zip -qr -X "$PKG_ZIP" server )
  log "패키지 생성 완료 (HEAD 기준, server/oauth와 운영 의존성만 포함)"
}

# 올리기 전에 핸들러를 한 번 돌린다. 현재 핸들러는 503 OAuthUnavailable을 돌려줘야 한다.
# 서비스 조립이 붙으면(후속 PR) 이 점검의 기대값도 함께 바꾼다.
smoke_check_oauth() {
  local stage="$TMP_DIR/stage" smoke_file="$TMP_DIR/smoke.mjs"
  # 1) 패키지 안의 server/oauth/*.mjs 전부를 동적으로 읽는다. 모듈 해석 실패(누락된 상대 import, 빠진 의존성)를
  #    배포 전에 잡는다. 과거 RPL-447: request-guard.mjs가 패키지에 없어 핸들러 조립이 실패했는데 503 점검이 이를 통과시켰다.
  # 2) 그다음 핸들러가 env 없이 503 OAuthUnavailable을 돌려주는지 본다(아래 env -i로 강제).
  cat > "$smoke_file" <<'SMOKE_JS'
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const oauthDir = path.join(process.cwd(), "server", "oauth");
for (const f of fs.readdirSync(oauthDir).filter((n) => n.endsWith(".mjs")).sort()) {
  try {
    await import(pathToFileURL(path.join(oauthDir, f)).href);
  } catch (e) {
    console.error("smoke failed: module " + f + " (" + (e && e.code ? e.code : "load error") + ")");
    process.exit(1);
  }
}
const mod = await import(process.env.SMOKE_OAUTH_URL);
const r = await mod.handler({ rawPath: "/authorize", requestContext: { http: { method: "GET", sourceIp: "127.0.0.1" } }, headers: {} });
if (r.statusCode !== 503 || !String(r.body).includes("OAuthUnavailable")) {
  console.error("smoke failed: " + r.statusCode);
  process.exit(1);
}
SMOKE_JS
  # 점검은 격리 환경(env -i)에서 돈다. 배포 쉘의 OAUTH_*·AWS_* 값이 넘어가면 조립이 실제 SSM·DynamoDB를 읽고
  # /authorize가 503이 아닌 값(예: 400)을 돌려줄 수 있다. 그래서 PATH·HOME과 점검 URL만 넘기고, 자격증명 경로(HOME 아래 ~/.aws)도 빈 임시 디렉터리로 바꾼다.
  if ! ( cd "$stage" && env -i PATH="$PATH" HOME="$TMP_DIR" SMOKE_OAUTH_URL="file://$stage/server/oauth/lambda-handler.mjs" node "$smoke_file" >&2 ); then
    die "OAuth 핸들러 실행 점검 실패. 배포를 중단했습니다."
  fi
  log "OAuth 핸들러 실행 점검 통과 (기본 응답 503)"
}

# 소유 확인(preflight_oauth)은 이 함수 전에 끝난다. 있으면 보관 기간을 읽기만 하고 쓰지 않는다.
ensure_log_group() {
  local days
  if log_group_exists; then
    days="$(aws_probe aws_cli logs describe-log-groups --log-group-name-prefix "$LOG_GROUP" \
      --query "logGroups[?logGroupName=='$LOG_GROUP'].retentionInDays" --output text)" \
      || die "로그 그룹 보관 기간을 읽지 못했습니다. 아무것도 바꾸지 않았습니다."
    # 기존 그룹은 보관 기간을 읽기만 한다. 이 도구의 소유 태그는 Terraform이 만든 그룹에도 붙어 있어 소유로 구분할 수 없으므로,
    # 보관 기간이 없어도 바꾸지 않고 경고만 한다 (인프라에서 정한다).
    if [ -z "$days" ] || [ "$days" = "None" ]; then
      warn "로그 그룹 $LOG_GROUP 의 보관 기간이 없습니다(무기한). 이 스크립트는 바꾸지 않습니다. 인프라에서 정합니다."
    else
      log "로그 그룹 존재: $LOG_GROUP (보관 ${days}일, 바꾸지 않음)"
    fi
    return 0
  fi
  aws_cli logs create-log-group --log-group-name "$LOG_GROUP" \
    --tags "$OAUTH_TAG_KEY=$OAUTH_TAG_VALUE" >/dev/null
  record "로그 그룹 $LOG_GROUP"
  aws_cli logs put-retention-policy --log-group-name "$LOG_GROUP" --retention-in-days "$LOG_RETENTION_DAYS" >/dev/null \
    || die "로그 그룹 $LOG_GROUP 은 만들어졌고(위 목록 참고) 보관 기간 ${LOG_RETENTION_DAYS}일 설정이 실패했습니다. 함수 코드·설정은 아직 쓰지 않았다. 다음 실행은 이 그룹을 기존 것으로 보고 보관 기간을 바꾸지 않으므로, 콘솔이나 CLI로 ${LOG_RETENTION_DAYS}일을 직접 설정하세요."
}

# 환경변수 파일. 조립이 읽는 이름만 넣는다. 값은 형식 검사를 통과한 문자열이라 JSON에 그대로 넣어도 안전하다.
write_env_file() {
  ENV_FILE="$TMP_DIR/env.json"
  (
    umask 077
    {
      printf '{"Variables":{'
      printf '"OAUTH_ISSUER":"%s","OAUTH_RESOURCE_ID":"%s","OAUTH_CLIENT_ID":"%s",' "$OAUTH_ISSUER" "$OAUTH_RESOURCE_ID" "$OAUTH_CLIENT_ID"
      printf '"OAUTH_TOKEN_TABLE":"%s","OAUTH_ACCOUNT_STATUS_TABLE":"%s","OAUTH_CONSENT_TABLE":"%s",' "$OAUTH_TOKEN_TABLE" "$OAUTH_ACCOUNT_STATUS_TABLE" "$OAUTH_CONSENT_TABLE"
      printf '"OAUTH_PROVIDER_JWK_PARAM":"%s","OAUTH_COOKIE_KEYS_PARAM":"%s",' "$OAUTH_PROVIDER_JWK_PARAM" "$OAUTH_COOKIE_KEYS_PARAM"
      printf '"OAUTH_CONSENT_PATH":"%s","OAUTH_IDENTITY_LOGIN_URL":"%s","OAUTH_HANDOFF_TABLE":"%s"' "$OAUTH_CONSENT_PATH" "$OAUTH_IDENTITY_LOGIN_URL" "$OAUTH_HANDOFF_TABLE"
      if [ -n "$OAUTH_CHATGPT_CLIENT_ID" ]; then
        printf ',"OAUTH_CHATGPT_CLIENT_ID":"%s"' "$OAUTH_CHATGPT_CLIENT_ID"
      fi
      if [ -n "$OAUTH_RECONSENT_URL" ]; then
        printf ',"OAUTH_RECONSENT_URL":"%s"' "$OAUTH_RECONSENT_URL"
      fi
      if [ -n "$OAUTH_ORIGIN" ]; then
        printf ',"OAUTH_ORIGIN":"%s","OAUTH_DISCONNECT_RETURN_URL":"%s"' "$OAUTH_ORIGIN" "$OAUTH_DISCONNECT_RETURN_URL"
      fi
      if [ -n "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" ]; then
        printf ',"OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES":"%s"' "$OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES"
      fi
      # 꺼짐이면 키를 넣지 않는다. true면 위 주소 두 개와 허용 계정이 있다는 것을 resolve_disconnect_env가 확인했다.
      if [ "$OAUTH_DISCONNECT_ENABLED" = "true" ]; then
        printf ',"OAUTH_DISCONNECT_ENABLED":"true"'
      fi
      if [ "$OAUTH_REVOKE_RETRY_ENABLED" = "true" ]; then
        printf ',"OAUTH_REVOKE_RETRY_ENABLED":"true"'
      fi
      if [ "$OAUTH_DOCUMENT_SCOPES" = on ]; then
        printf ',"OAUTH_DOCUMENT_SCOPES":"on","OAUTH_DOCUMENT_SCOPES_SINCE":"%s","OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES":"%s"' "$OAUTH_DOCUMENT_SCOPES_SINCE" "$OAUTH_DOC_ACCOUNTS"
      fi
      printf '}}'
    } > "$ENV_FILE"
  )
}

# 함수에 넣을 환경 파일을, 이번에 배포할 패키지의 서버 검사 함수(readOAuthEnv)로 확인한다. 규칙을 셸에 따로 복사하지 않는다.
# 서버는 OAUTH_ORIGIN이 틀리면 모든 요청을 403으로, 복귀 주소가 틀리면 연결 해제를 503으로 닫으므로 쓰기 전에 막는다.
check_env_with_server() {
  local stage="$TMP_DIR/stage" check_file="$TMP_DIR/env-check.mjs"
  cat > "$check_file" <<'CHECK_JS'
import fs from "node:fs";
const { readOAuthEnv } = await import(process.env.CHECK_ASSEMBLE_URL);
const vars = JSON.parse(fs.readFileSync(process.env.CHECK_ENV_FILE, "utf8")).Variables;
const cfg = readOAuthEnv(vars);
const usesDisconnect = "OAUTH_ORIGIN" in vars || vars.OAUTH_DISCONNECT_ENABLED === "true";
if (cfg === null || cfg.originInvalid || (usesDisconnect && (cfg.origin === null || cfg.disconnectReturnUrl === null))
  || (("OAUTH_DISCONNECT_ALLOWED_ACCOUNT_HASHES" in vars || vars.OAUTH_DISCONNECT_ENABLED === "true") && cfg.disconnectAccountAllowed === null)) process.exit(1);
CHECK_JS
  if ! run_env_check "$stage" "$check_file"; then
    # 서버 검사가 막혔을 때 빼도 되는 것은 명시 false + 함수에서 이어받은 값뿐이다. 입력한 값은 빼지 않고 중단한다.
    # 1단계: 이어받은 재동의 주소를 뺀다(서버가 이 주소를 깨진 것으로 보면 조립 전체가 503으로 닫힌다).
    if [ "$DISC_EXPLICIT_OFF" = 1 ] && [ "$RECON_INHERITED" = 1 ] && [ -n "$OAUTH_RECONSENT_URL" ] && [ "$RECON_DROPPED" != 1 ]; then
      log "재동의 주소: 서버 검사에서 막혀 넣지 않음 (명시 꺼짐 + 함수 값, 값은 출력하지 않음)"
      OAUTH_RECONSENT_URL=""
      RECON_DROPPED=1
      write_env_file
    fi
    if ! run_env_check "$stage" "$check_file"; then
      # 2단계: 이어받은 연결 해제 주소를 뺀다. 깨진 OAUTH_ORIGIN은 스위치와 상관없이 모든 요청을 403으로 막는다.
      if [ "$DISC_EXPLICIT_OFF" = 1 ] && [ "$DISC_ADDR_INHERITED" = 1 ] && [ -n "$OAUTH_ORIGIN$OAUTH_DISCONNECT_RETURN_URL" ] && [ "$DISC_ADDR_DROPPED" != 1 ]; then
        log "연결 해제 주소: 서버 검사에서 막혀 넣지 않음 (명시 꺼짐 + 함수 값, 값은 출력하지 않음)"
        OAUTH_ORIGIN=""
        OAUTH_DISCONNECT_RETURN_URL=""
        DISC_ADDR_DROPPED=1
        write_env_file
        run_env_check "$stage" "$check_file" \
          || die "서버 설정 검사를 통과하지 못했습니다 (이어받은 값을 뺀 뒤에도 실패). ChatGPT 클라이언트 ID 등 나머지 값을 확인하세요 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
      else
        die "서버 설정 검사를 통과하지 못했습니다. OAUTH_ORIGIN(기본 포트 443은 적지 않음)·OAUTH_DISCONNECT_RETURN_URL·OAUTH_RECONSENT_URL 등 입력한 값의 형식을 확인하세요. 함수에서 이어받은 값이면 OAUTH_DISCONNECT_ENABLED=false를 명시해 다시 배포하면 빠질 수 있습니다 (값은 출력하지 않음). 아무것도 바꾸지 않았습니다."
      fi
    fi
  fi
  log "서버 설정 검사 통과"
}

# 서버 검사 실행. 격리 환경(env -i)에서 돈다. 인자: 패키지 stage 경로, 검사 스크립트 경로.
run_env_check() {
  ( cd "$1" && env -i PATH="$PATH" HOME="$TMP_DIR" CHECK_ENV_FILE="$ENV_FILE" CHECK_ASSEMBLE_URL="file://$1/server/oauth/assemble.mjs" node "$2" >&2 )
}

create_function() {
  aws_cli lambda create-function --function-name "$NAME" \
    --role "$ROLE_ARN" --runtime "$RUNTIME" --handler "$HANDLER" \
    --architectures "$ARCHITECTURE" --memory-size "$FUNCTION_MEMORY" --timeout "$FUNCTION_TIMEOUT" \
    --zip-file "fileb://$PKG_ZIP" --environment "file://$ENV_FILE" --description "src=$DEPLOY_SHA" \
    --tags "$OAUTH_TAG_KEY=$OAUTH_TAG_VALUE,Component=$TAG_COMPONENT" >/dev/null \
    || die "함수 생성 실패. 자세한 오류는 위 AWS 출력을 보세요."
  record "Lambda 함수 $NAME (공개 URL 없음, 동시 실행 상한 없음)"
  aws_cli lambda wait function-active --function-name "$NAME"
}

update_function() {
  aws_cli lambda update-function-code --function-name "$NAME" --zip-file "fileb://$PKG_ZIP" >/dev/null
  aws_cli lambda wait function-updated --function-name "$NAME"
  aws_cli lambda update-function-configuration --function-name "$NAME" \
    --role "$ROLE_ARN" --runtime "$RUNTIME" --handler "$HANDLER" \
    --memory-size "$FUNCTION_MEMORY" --timeout "$FUNCTION_TIMEOUT" \
    --description "src=$DEPLOY_SHA" --environment "file://$ENV_FILE" >/dev/null
  aws_cli lambda wait function-updated --function-name "$NAME"
}

verify_deploy_sha() {
  local desc
  desc="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" --query Description --output text)" \
    || die "함수 Description을 읽지 못했습니다."
  if [ "$desc" = "None" ]; then desc=""; fi
  [ "$desc" = "src=$DEPLOY_SHA" ] || die "배포 SHA 확인 실패: 함수 Description이 src=$DEPLOY_SHA 와 다르다."
  log "배포 SHA 확인 통과: src=$DEPLOY_SHA"
}

cmd_deploy_oauth() {
  require_cmd aws zip npm node git tar
  validate_inputs
  check_account
  DEPLOY_SHA="$(deploy_source_sha)"
  check_package_inputs_clean
  preflight_oauth
  read_inherited
  resolve_disconnect_env
  resolve_optional_env
  resolve_document_scopes
  build_package
  smoke_check_oauth
  write_env_file
  guard_known_names
  check_env_with_server
  recheck_inherited
  ensure_log_group
  if function_exists; then
    update_function
    log "기존 함수 갱신: $NAME (생성하지 않음)"
  else
    create_function
  fi
  verify_deploy_sha
  cat >&2 <<EOF
배포 완료: 함수 $NAME, 핸들러 $HANDLER, 실행 역할 $ROLE.
공개 URL: 만들지 않았다 (의도). 외부 노출은 후속 PR의 커스텀 도메인 경로에서 한다.
동시 실행: 상한 없음 (의도). 실행 역할의 DynamoDB 권한은 아직 적용되지 않았다 (Owner 게이트, OAUTH-LAMBDA.md).
EOF
}

main() {
  COMMAND="${1:-}"
  if [ -z "$COMMAND" ] || [ "$COMMAND" = "-h" ] || [ "$COMMAND" = "--help" ]; then
    usage
    exit 0
  fi
  shift
  parse_options "$@"
  if [ "$ENABLED" != "1" ]; then
    log "꺼짐: --enable 또는 OAUTH_LAMBDA_ENABLE=1이 없어 아무것도 하지 않았다 (AWS 호출 0건)."
    exit 0
  fi
  [ "$COMMAND" = "deploy" ] || die "이 스크립트는 deploy만 지원합니다."
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oauth-lambda-deploy.XXXXXX")"
  cmd_deploy_oauth
}

main "$@"
