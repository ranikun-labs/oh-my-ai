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
# - 환경변수는 RPL-448 조립(server/oauth/assemble.mjs)이 읽는 이름만 넣는다. 필수 11개 + 연결 해제용 선택 2개. 값은 출력하지 않는다.
#   필수: OAUTH_ISSUER OAUTH_RESOURCE_ID OAUTH_CLIENT_ID OAUTH_TOKEN_TABLE OAUTH_ACCOUNT_STATUS_TABLE OAUTH_CONSENT_TABLE OAUTH_PROVIDER_JWK_PARAM OAUTH_COOKIE_KEYS_PARAM
#         OAUTH_CONSENT_PATH(상호작용 주소 기준) OAUTH_IDENTITY_LOGIN_URL(Identity 로그인 주소, https, query 없음) OAUTH_HANDOFF_TABLE(Identity 핸드오프 테이블, RPL-447 G3)
#   선택(둘이 함께): OAUTH_ORIGIN OAUTH_DISCONNECT_RETURN_URL. 비밀값은 넣지 않는다. 키는 SSM Parameter 이름으로만 전달한다.
#   연결 해제 스위치: OAUTH_DISCONNECT_ENABLED=true일 때만 넣는다(정확히 true. 비우면 꺼짐). true면 위 두 값이 필수다. 그 밖의 값은 쓰기 전에 중단한다.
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
FUNCTION_TIMEOUT=10        # 초. lambda-entry.mjs의 응답 목표 10초와 맞춘다 (RESPONSE_DEADLINE_MS 9000)
FUNCTION_MEMORY=256        # MB
RUNTIME="nodejs22.x"
ARCHITECTURE="arm64"
HANDLER="server/oauth/lambda-handler.handler"
LOG_RETENTION_DAYS=7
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
OAUTH_DISCONNECT_ENABLED="${OAUTH_DISCONNECT_ENABLED:-}"    # 연결 해제 스위치. 정확히 true일 때만 함수에 넣는다(값은 출력하지 않음)
OAUTH_CONSENT_PATH="${OAUTH_CONSENT_PATH:-}"                # 상호작용 주소 기준 경로(예: /oauth/interaction). 값은 운영 설정에서 받는다
OAUTH_IDENTITY_LOGIN_URL="${OAUTH_IDENTITY_LOGIN_URL:-}"    # Identity 로그인 주소(https, query·fragment 없음). 코드에 기본값 없음
OAUTH_HANDOFF_TABLE="${OAUTH_HANDOFF_TABLE:-}"              # Identity 핸드오프 테이블 이름

usage() {
  cat <<'EOF'
사용법: server/deploy/oauth-lambda-deploy.sh deploy --enable --account <12자리> [옵션]
  --enable           배포 경로를 켠다. 없으면(또는 OAUTH_LAMBDA_ENABLE=1이 아니면) 아무것도 하지 않는다.
  --account A        AWS 계정 ID (또는 LAMBDA_PILOT_ACCOUNT)
  --region R         리전, 기본 ap-northeast-2 (또는 LAMBDA_PILOT_REGION)
  --profile P        AWS 프로필 (또는 LAMBDA_PILOT_PROFILE)
환경변수(값은 출력하지 않는다): 필수 OAUTH_ISSUER(기본 https://oauth.devai.ranikunlabs.com) OAUTH_RESOURCE_ID OAUTH_CLIENT_ID OAUTH_TOKEN_TABLE OAUTH_ACCOUNT_STATUS_TABLE OAUTH_CONSENT_TABLE OAUTH_PROVIDER_JWK_PARAM OAUTH_COOKIE_KEYS_PARAM OAUTH_CONSENT_PATH OAUTH_IDENTITY_LOGIN_URL OAUTH_HANDOFF_TABLE, 선택 OAUTH_ORIGIN OAUTH_DISCONNECT_RETURN_URL, 연결 해제 스위치 OAUTH_DISCONNECT_ENABLED(정확히 true일 때만, 위 둘 필요)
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
  [[ "$OAUTH_CONSENT_TABLE" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] || die "환경변수 OAUTH_CONSENT_TABLE이 없거나 형식이 올바르지 않습니다 (값은 출력하지 않음)."
  [[ "$OAUTH_HANDOFF_TABLE" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] || die "환경변수 OAUTH_HANDOFF_TABLE이 없거나 형식이 올바르지 않습니다 (값은 출력하지 않음)."
  # 상호작용 주소 기준 경로: 슬래시로 나뉜 영문·숫자·-·_ 조각만 쓴다(query·fragment·.. 없음).
  [[ "$OAUTH_CONSENT_PATH" =~ ^/[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$ ]] || die "환경변수 OAUTH_CONSENT_PATH가 없거나 경로 형식이 아닙니다 (값은 출력하지 않음)."
  # Identity 로그인 주소: https, 자격 증명·query·fragment 없음.
  [[ "$OAUTH_IDENTITY_LOGIN_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~-]+)*/?$ ]] || die "환경변수 OAUTH_IDENTITY_LOGIN_URL이 없거나 https 주소 형식이 아닙니다 (값은 출력하지 않음)."
  [[ "$OAUTH_PROVIDER_JWK_PARAM" =~ ^/?[A-Za-z0-9_./-]{1,512}$ ]] || die "환경변수 OAUTH_PROVIDER_JWK_PARAM이 없거나 Parameter 이름 형식이 아닙니다 (값은 출력하지 않음)."
  [[ "$OAUTH_COOKIE_KEYS_PARAM" =~ ^/?[A-Za-z0-9_./-]{1,512}$ ]] || die "환경변수 OAUTH_COOKIE_KEYS_PARAM이 없거나 Parameter 이름 형식이 아닙니다 (값은 출력하지 않음)."
  # 연결 해제 스위치: 비었거나 정확히 true만 허용한다. 다른 값(TRUE·1 등)은 쓰기 전에 거부한다.
  case "$OAUTH_DISCONNECT_ENABLED" in
    ""|true) ;;
    *) die "환경변수 OAUTH_DISCONNECT_ENABLED는 정확히 true이거나 비워 둬야 합니다 (값은 출력하지 않음)." ;;
  esac
  if [ "$OAUTH_DISCONNECT_ENABLED" = "true" ] && { [ -z "$OAUTH_ORIGIN" ] || [ -z "$OAUTH_DISCONNECT_RETURN_URL" ]; }; then
    die "OAUTH_DISCONNECT_ENABLED=true이면 OAUTH_ORIGIN과 OAUTH_DISCONNECT_RETURN_URL이 둘 다 필요합니다 (값은 출력하지 않음)."
  fi
  # 연결 해제용 두 값은 함께 있거나 함께 없어야 한다.
  if [ -n "$OAUTH_ORIGIN$OAUTH_DISCONNECT_RETURN_URL" ]; then
    [[ "$OAUTH_ORIGIN" =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ ]] || die "환경변수 OAUTH_ORIGIN은 https origin(경로 없음)이어야 하며 OAUTH_DISCONNECT_RETURN_URL과 함께 필요합니다 (값은 출력하지 않음)."
    [[ "$OAUTH_DISCONNECT_RETURN_URL" =~ ^https://[A-Za-z0-9._/-]+$ ]] || die "환경변수 OAUTH_DISCONNECT_RETURN_URL은 https URL(query·fragment 없음)이어야 하며 OAUTH_ORIGIN과 함께 필요합니다 (값은 출력하지 않음)."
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

ensure_log_group() {
  if log_group_exists; then
    log "로그 그룹 존재: $LOG_GROUP (소유 확인 통과)"
  else
    aws_cli logs create-log-group --log-group-name "$LOG_GROUP" \
      --tags "$OAUTH_TAG_KEY=$OAUTH_TAG_VALUE" >/dev/null
    record "로그 그룹 $LOG_GROUP"
  fi
  aws_cli logs put-retention-policy --log-group-name "$LOG_GROUP" --retention-in-days "$LOG_RETENTION_DAYS" >/dev/null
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
      if [ -n "$OAUTH_ORIGIN" ]; then
        printf ',"OAUTH_ORIGIN":"%s","OAUTH_DISCONNECT_RETURN_URL":"%s"' "$OAUTH_ORIGIN" "$OAUTH_DISCONNECT_RETURN_URL"
        # true는 검사에서 두 값이 있을 때만 통과하므로 이 블록 안에서만 넣는다. 꺼짐이면 키 자체가 없다.
        if [ "$OAUTH_DISCONNECT_ENABLED" = "true" ]; then
          printf ',"OAUTH_DISCONNECT_ENABLED":"true"'
        fi
      fi
      printf '}}'
    } > "$ENV_FILE"
  )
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
  build_package
  smoke_check_oauth
  ensure_log_group
  write_env_file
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
