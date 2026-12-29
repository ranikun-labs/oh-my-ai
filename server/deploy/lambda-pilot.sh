#!/usr/bin/env bash
# 원격 하네스 시범 서버(server/)를 AWS Lambda Function URL로 배포·정지·삭제한다 (RPL-292).
#
# 사용법: server/deploy/lambda-pilot.sh <명령> --account <AWS 계정 ID 12자리> [옵션]
# 명령: deploy | status | stop | resume | delete-url | destroy | fetch-token | check-config
# 계정·리전·프로필·이름은 옵션 또는 환경변수(LAMBDA_PILOT_ACCOUNT, LAMBDA_PILOT_REGION,
# LAMBDA_PILOT_PROFILE, LAMBDA_PILOT_NAME)로 준다. 계정 ID는 저장소에 적지 않는다.
#
# 안전 규칙
# - AWS 조회 오류는 "찾을 수 없음"(ResourceNotFound·NoSuchEntity·NotFound)일 때만 없음으로 본다. 그 밖의 오류는 중단한다.
# - 기존 리소스는 소유 태그(Project=remote-harness-pilot, ManagedBy=script)가 맞을 때만 고치거나 지운다.
#   배포·삭제는 바꾸기 전에 필요한 소유 확인을 전부 끝낸다.
# - 역할·Budgets 이름에는 리전을 넣는다. 리전이 다른 배포가 서로의 정책을 덮어쓰지 않게 하기 위해서다.
# - 패키지는 git HEAD에 있는 파일만 담는다. 패키지 입력에 커밋되지 않은 변경이 있으면 배포하지 않는다.
#
# 비밀 취급: 토큰은 Lambda 환경변수에만 있다. 이 스크립트는 토큰을 stdout·stderr·명령행 인자에 쓰지 않는다.
# 환경변수 값은 umask 077 임시 파일(file://)로 AWS CLI에 넘기고, 종료 시 trap으로 지운다.
# Lambda의 create/update 응답은 환경변수 값을 돌려주므로 그 출력은 버린다.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
SERVER_DIR="$REPO_DIR/server"

TAG_PROJECT="remote-harness-pilot"
TAG_MANAGED="script"
# OAuth 모드에서만 인정하는 인프라(Terraform) 소유 로그 그룹 태그 (RPL-446). OAuth 배포 스크립트의 소유 기준과 같다.
OAUTH_TF_TAG_KEY="RanikunRuntime"
OAUTH_TF_TAG_VALUE="password-dev"
RESERVED_CONCURRENCY=2     # 동시 실행 상한. 비용 상한이 아니다 (README 참고).
LOG_RETENTION_DAYS=7
FUNCTION_TIMEOUT=10        # 초. 근거: Tech Hive 검사 Worker 시간 제한 2초 + 콜드 스타트·직렬화 여유 (런북 §13)
FUNCTION_MEMORY=256        # MB
RUNTIME="nodejs22.x"
ARCHITECTURE="arm64"
# 패키지 루트 기준. server/src/tools 가 ../../../scripts/lib 를 import하므로 zip 안에서도 같은 상대 위치를 유지한다.
HANDLER="server/src/lambda.handler"
PERMISSION_SID="pilot-public-url"          # lambda:InvokeFunctionUrl (FunctionUrlAuthType NONE)
PERMISSION_SID_INVOKE="pilot-invoke-via-url" # lambda:InvokeFunction (--invoked-via-function-url)
BUDGET_REGION="us-east-1"  # Budgets API 호출 리전 (실행 전 확인 필요: UNKNOWN)
PACKAGE_PATHS=(server/src server/oauth server/document-hub server/package.json server/package-lock.json scripts/lib/knowledge-core.mjs \
  scripts/lib/knowledge-github.mjs \
  scripts/lib/knowledge-init-contract.mjs \
  scripts/lib/knowledge-init-plan.mjs \
  scripts/lib/knowledge-local.mjs \
  scripts/lib/knowledge-resolve.mjs \
  scripts/lib/knowledge-tarball.mjs \
  scripts/lib/korean-report-guard.mjs \
  scripts/lib/model-policy.mjs \
  scripts/lib/pending-handoff-identity.mjs \
  scripts/lib/remote-redaction.mjs \
  scripts/lib/routing-clauses.mjs \
  scripts/lib/tech-hive-publish-check.mjs \
  scripts/f1-report-advisory.mjs \
  contracts/model-policy.schema.json contracts/tech-hive-check.schema.json contracts/knowledge-resolve.schema.json \
  contracts/knowledge-init-plan.schema.json \
  contracts/harness-route.schema.json contracts/harness-procedure.schema.json contracts/harness-check.schema.json \
  contracts/harness-procedures.v1.json contracts/document-hub-tools.schema.json \
  skills/skill-index.json capabilities/runtime-capabilities.json \
  config/knowledge-repos.json)

# 옵션·환경 기본값
ACCOUNT="${LAMBDA_PILOT_ACCOUNT:-}"
REGION="${LAMBDA_PILOT_REGION:-ap-northeast-2}"
PROFILE="${LAMBDA_PILOT_PROFILE:-}"
PILOT_DEFAULT_NAME="ranikun-remote-harness-pilot"
NAME="${LAMBDA_PILOT_NAME:-$PILOT_DEFAULT_NAME}"
RESERVED_CONCURRENCY_IN=""   # --reserved-concurrency 값(검사 전 원문)
CONC_EXPLICIT=0              # 1이면 --reserved-concurrency를 받았다
BUDGET_EMAIL=""
BUDGET_LOW_USD="1"
BUDGET_HIGH_USD="5"
TOKEN_FILE="${HOME}/.config/remote-harness/pilot-token"
ASSUME_YES=0
SKIP_ROLE_WRITE=0

# 실행 중 상태 (set_names가 리전 포함 이름을 채운다)
COMMAND=""
TMP_DIR=""
TOKEN_TMP=""
PKG_ZIP=""
ENV_FILE=""
ROLE=""
ROLE_ARN=""
LOG_GROUP=""
BUDGET_LOW_NAME=""
BUDGET_HIGH_NAME=""
TOKEN=""
GITHUB_TOKEN_VALUE=""   # 선택: knowledge_resolve 읽기 토큰(OHMYAI_GITHUB_TOKEN). 값은 출력하지 않는다.
KNOW_ALLOWLIST=""       # 공개 베타 허용 목록(OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST, owner/repo 쉼표 목록). 값은 출력하지 않고 개수만 남긴다 (RPL-357)
# OAuth MCP 인증 설정 (RPL-545). 기본은 꺼짐이며, 꺼진 배포는 환경변수 줄을 기존과 같게 쓴다.
OAUTH_ON=0              # 1이면 이번 배포가 OAuth 모드를 켠다 (OAUTH_MCP_AUTH가 on·true·1)
OAUTH_EXTRA=""          # 환경변수 JSON 조각(앞쪽 쉼표 포함). 꺼짐이면 빈 문자열
DOCUMENT_EXTRA=""       # 문서 허브 환경변수 JSON 조각(앞쪽 쉼표 포함). 설정이 없으면 빈 문자열 (RPL-633)
DOCUMENT_NOTICE_DATE=""  # 문서 도구를 처음 켤 때 사람이 확인했다고 적는 개인정보 안내의 시행일(YYYY-MM-DD). 값은 출력하지 않는다 (RPL-633)
DOCUMENT_SEEN="|||||"     # 이 배포가 마지막으로 확인한 문서 허브 설정(document_state 형식). 값이라 출력하지 않는다
FUNCTION_REVISION=""    # 쓰기 직전에 읽은 함수 RevisionId. 그 뒤 함수가 바뀌었으면 AWS가 쓰기를 거부한다
NAME_EXPLICIT=0         # 1이면 함수 이름을 --name 또는 LAMBDA_PILOT_NAME으로 직접 줬다 (OAuth 모드는 기본값을 허용하지 않는다)
[ -n "${LAMBDA_PILOT_NAME:-}" ] && NAME_EXPLICIT=1
EXTERNAL_ROLE_ARN=""    # --role-arn: 이미 있는 실행 역할 ARN. 지정하면 역할을 만들거나 정책을 쓰지 않는다 (U-10 역할 등)
EXTERNAL_ROLE=0         # 1이면 EXTERNAL_ROLE_ARN을 쓴다
NO_FUNCTION_URL=0       # 1이면 Function URL과 공개 호출 권한을 만들지 않는다 (API Gateway 뒤에 둘 때). 허용 호스트를 꼭 준다 (RPL-446)
ALLOWED_HOSTS_IN="${LAMBDA_PILOT_ALLOWED_HOSTS:-}"   # 허용 호스트 입력(쉼표 목록). 주면 Function URL 호스트 대신 이 값을 쓴다 (RPL-446)
BETA_MODE_VALUE=""      # 공개 베타 모드(OH_MY_AI_BETA_MODE). 값은 출력하지 않는다 (RPL-357)
CUR_HOSTS=""
URL_HOST=""
DEPLOY_SHA=""           # deploy가 패키지로 만드는 git HEAD 전체 SHA. 함수 Description "src=<SHA>"로 남긴다
WROTE_ANY=0             # 1이면 이번 실행이 AWS에 쓰기를 시작했다. 실패 문구를 쓰기 전·후로 나누는 데 쓴다
CREATED_LIST=""
RETRY_SLEEP="${LAMBDA_PILOT_RETRY_SLEEP:-5}"

usage() {
  cat >&2 <<'EOF'
사용법: lambda-pilot.sh <명령> --account <AWS 계정 ID> [옵션]

명령
  deploy        배포 (여러 번 실행해도 같은 상태). 정지(동시 실행 0) 중이면 중단한다. 동시 실행 값은 바꾸지 않는다
  status        함수·URL·동시 실행·로그 보관·역할·Budgets 상태 (토큰 값은 가린다)
  stop          긴급 정지: 동시 실행 0 (확인 없이 바로 실행)
  resume        정지 해제: 시범 함수는 동시 실행 2, 시범 함수가 아니면 --reserved-concurrency 필수 (공개 함수는 5)
  delete-url    Function URL과 공개 호출 권한 2개 제거
  destroy       함수·URL·로그 그룹·역할·Budgets 삭제 (확인 문구 또는 --yes 필요)
  fetch-token   Lambda 환경변수의 토큰을 로컬 파일에 쓴다 (stdout에는 아무것도 쓰지 않는다)
  check-config  배포 전 설정 검사. AWS 읽기만 하고 아무것도 쓰지 않는다 (OAuth 설정 포함)

옵션
  --account ID       기대 계정 (필수, 또는 LAMBDA_PILOT_ACCOUNT). 실제 계정이 다르면 중단한다.
  --region R         기본 ap-northeast-2 (또는 LAMBDA_PILOT_REGION)
  --profile P        AWS 프로필 (또는 LAMBDA_PILOT_PROFILE)
  --name N           기본 ranikun-remote-harness-pilot (또는 LAMBDA_PILOT_NAME)
  --reserved-concurrency N  최초 생성과 resume에만. 1~10 정수. 시범 함수가 아니면 필수 (공개 함수는 5). 재배포·stop에는 거부한다.
  --budget-email E   Budgets 알림 수신 이메일. 없으면 Budgets 단계를 건너뛰고 경고한다.
  --budget-low USD   낮은 기준 월 예산, 기본 1
  --budget-high USD  높은 기준 월 예산, 기본 5
  --token-file P     fetch-token 저장 경로, 기본 ~/.config/remote-harness/pilot-token
  --skip-role-write  deploy가 실행 역할을 만들거나 고치지 않는다 (역할이 미리 있고 소유 태그가 맞아야 하며, 아니면 변경 전에 중단).
                     CI처럼 IAM 쓰기 권한이 없는 배포용. 기본은 꺼짐.
  --role-arn ARN     이미 있는 실행 역할 ARN(계정 일치). 지정하면 역할을 만들거나 정책을 쓰지 않고, destroy도 지우지 않는다.
                     OAuth 모드에서는 필수다 (DynamoDB 읽기 권한이 있는 역할, 예: U-10 mcp_resource 역할).
  --yes              destroy 확인 문구를 생략한다
  --no-function-url  Function URL과 공개 호출 권한을 만들지 않는다 (API Gateway 뒤에 둘 때). --allowed-hosts가 필요하다.
                     Function URL이 이미 있으면 중단한다 (공개 URL을 남기지 않는다. 먼저 delete-url로 지운다).
  --allowed-hosts H  허용 호스트(쉼표 목록, 또는 LAMBDA_PILOT_ALLOWED_HOSTS). 주면 Function URL 호스트 대신 이 값을 쓴다.
                     Function URL을 함께 쓰면 그 호스트도 이 목록에 넣어야 한다. 값은 출력하지 않는다.
  --document-notice-date D  문서 도구(OHMYAI_DOCUMENT_HUB_TOOLS)를 꺼짐에서 켤 때 필수. YYYY-MM-DD, 지난 날짜 또는 오늘.
                     문서 저장을 설명하는 개인정보 안내를 공개했고 그 시행일을 확인했다는 사람의 기록이다.
                     법률 적합성을 보증하지 않는다. 이미 켜진 함수의 재배포, 끄기, 스위치를 쓰지 않는 배포에는 필요 없다.

OAuth MCP 설정 (RPL-545, 기본 꺼짐). 환경변수로 준다. 값은 출력하지 않는다.
  OAUTH_MCP_AUTH=on                        켜기 (on·true·1). off면 끈다. 없으면 함수에 있던 값을 유지한다.
  OAUTH_RESOURCE_ID=https://...            MCP 리소스 주소 (MCP URL과 같다)
  OAUTH_RESOURCE_METADATA_URL=https://...  Protected Resource Metadata 주소
  OAUTH_TOKEN_TABLE=<테이블>               토큰·grant 테이블 이름
  OAUTH_ACCOUNT_STATUS_TABLE=<테이블>      계정 상태 테이블 이름
  OAUTH_ISSUER=https://<호스트>            (선택) 발급자 주소. 있으면 MCP 주소에서도 Protected Resource Metadata 문서를 낸다.
  켜진 상태에서 앞의 5개 중 하나라도 없거나 형식이 틀리면, 또는 --role-arn이나 --name이 없으면 AWS 쓰기 전에 중단한다.
  OAUTH_ISSUER는 없어도 되지만, 있는데 형식이 틀리면 똑같이 중단한다.

문서 허브 설정 (RPL-633, 발효 전, 기본 꺼짐). 환경변수로 준다. 없으면 함수에 있던 값을 유지한다. 값은 출력하지 않는다.
  OAUTH_DOCUMENT_SCOPES=on|off             MCP 함수가 토큰의 문서 권한을 인정할지
  OAUTH_DOCUMENT_SCOPES_SINCE=<epoch 초>   이 시각 뒤의 동의만 인정한다. 꺼짐에서 켤 때 필수이며 OAuth 함수와 같은 값을 준다.
  OHMYAI_DOCUMENT_HUB_TOOLS=on|off         문서 도구 6개를 보일지. on이면 위 권한과 아래 이름이 모두 있어야 한다.
  OHMYAI_DOCUMENT_HUB_FUNCTION=<이름>      허브 함수 이름 (ARN과 별칭 없이)
  OAuth가 꺼진 채 on이 남거나, 값이 빠지거나 틀리거나, 이 스크립트가 모르는 문서 허브 설정이 있으면 AWS 쓰기 전에 중단한다.
  OHMYAI_DOCUMENT_HUB_TOOLS를 꺼짐에서 켜면 --document-notice-date(개인정보 안내 시행일 확인 기록)가 필요하다. 없거나 형식이 틀리면 AWS 쓰기 전에 중단한다.
  이 기록은 사람이 확인했다는 표시일 뿐이며, 안내 내용의 법률 적합성을 보증하지 않는다.
EOF
}

log() { printf '%s\n' "$*" >&2; }
warn() { printf '경고: %s\n' "$*" >&2; }
die() { printf '중단: %s\n' "$*" >&2; exit 1; }
# 쓰기 전 실패는 "아무것도 바꾸지 않았다"고, 쓰기 후 실패는 "이미 갱신됐을 수 있으니 status로 확인"하라고 안내한다.
die_safe() {
  if [ "$WROTE_ANY" -eq 0 ]; then
    die "$1 아무것도 바꾸지 않았습니다."
  fi
  die "$1 코드·설정은 이미 갱신됐을 수 있다. status로 확인하라."
}

# 공개 저장소의 Actions 로그에 Function URL 호스트가 남지 않게, 호스트를 알게 된 즉시(로그보다 먼저)
# 워크플로 명령 ::add-mask::를 stdout으로 낸다. workflow command는 stdout만 처리하므로 log()(stderr)를 쓰지 않는다.
# GITHUB_ACTIONS=true일 때만 동작하고, 호스트 형식([a-z0-9.-])을 통과한 값에만 낸다. 쉼표 목록이면 각각 가린다.
mask_host() {
  [ "${GITHUB_ACTIONS:-}" = "true" ] || return 0
  local h
  while IFS= read -r h; do
    case "$h" in
      ""|*[!a-z0-9.-]*) continue ;;
    esac
    printf '::add-mask::%s\n' "$h"
  done <<EOF_MASK
$(printf '%s' "${1:-}" | tr ',' '\n')
EOF_MASK
}
record() { CREATED_LIST="${CREATED_LIST}  - $*"$'\n'; }

on_exit() {
  local rc=$?
  if [ -n "$TOKEN_TMP" ]; then rm -f "$TOKEN_TMP"; fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
  if [ "$rc" -ne 0 ] && [ -n "$CREATED_LIST" ]; then
    printf '이번 실행에서 만든 리소스 (resume 후 deploy하면 이어서 맞춰진다. 정리하려면 status 확인 후 destroy):\n%s' "$CREATED_LIST" >&2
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

# AWS CLI 호출. 계정·리전·프로필을 항상 명시한다.
aws_cli() {
  if [ -n "$PROFILE" ]; then
    aws --profile "$PROFILE" --region "$REGION" "$@"
  else
    aws --region "$REGION" "$@"
  fi
}

# Budgets 전용 호출 (리전은 BUDGET_REGION 고정)
aws_budgets() {
  if [ -n "$PROFILE" ]; then
    aws --profile "$PROFILE" --region "$BUDGET_REGION" budgets "$@"
  else
    aws --region "$BUDGET_REGION" budgets "$@"
  fi
}

# 조회 실행. 성공하면 결과를 stdout으로 낸다.
# 반환 3: 찾을 수 없음(ResourceNotFound·NoSuchEntity·NotFound)만. 그 밖의 모든 오류는 즉시 중단한다.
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
  die_safe "AWS 조회가 실패했습니다 (찾을 수 없음이 아닌 오류). 권한·리전·네트워크를 확인하세요."
}

# 존재 확인: 0=있음, 1=없음. 그 밖의 오류는 aws_probe가 중단한다.
exists_by() {
  local rc=0
  aws_probe "$@" >/dev/null || rc=$?
  case "$rc" in
    0) return 0 ;;
    3) return 1 ;;
    *) exit "$rc" ;;
  esac
}

check_account() {
  local actual
  actual="$(aws_cli sts get-caller-identity --query Account --output text)" \
    || die "자격 증명을 확인하지 못했습니다 (sts get-caller-identity 실패). 프로필과 로그인 상태를 확인하세요."
  if [ "$actual" != "$ACCOUNT" ]; then
    die "계정이 기대값과 다릅니다 (실제 계정: $actual). 프로필이나 --account를 확인하세요. 아무 변경도 하지 않았습니다."
  fi
  log "계정 확인: 일치 (리전 $REGION)"
}

function_exists() { exists_by aws_cli lambda get-function-configuration --function-name "$NAME" --query FunctionArn --output text; }
url_exists() { exists_by aws_cli lambda get-function-url-config --function-name "$NAME" --query FunctionUrl --output text; }
role_exists() { exists_by aws_cli iam get-role --role-name "$ROLE"; }
budget_exists() { exists_by aws_budgets describe-budget --account-id "$ACCOUNT" --budget-name "$1"; }

# 명령 치환 안의 aws_probe 중단은 부모 셸을 멈추지 않는다. 그래서 rc를 받아 부모에서 판단한다.
# if 조건 안에서는 set -e가 꺼지므로, 여기서 빠뜨리면 조회 실패가 '없음'으로 바뀐다.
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

# 소유 확인: 0=소유 태그 일치, 1=불일치. 조회 오류는 중단한다.
function_owned() {
  local arn p m
  arn="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" --query FunctionArn --output text)" \
    || die "함수 ARN을 읽지 못했습니다."
  p="$(aws_probe aws_cli lambda list-tags --resource "$arn" --query Tags.Project --output text)" || die "함수 태그를 읽지 못했습니다."
  m="$(aws_probe aws_cli lambda list-tags --resource "$arn" --query Tags.ManagedBy --output text)" || die "함수 태그를 읽지 못했습니다."
  [ "$p" = "$TAG_PROJECT" ] && [ "$m" = "$TAG_MANAGED" ]
}

role_owned() {
  local p m
  p="$(aws_probe aws_cli iam list-role-tags --role-name "$ROLE" --query "Tags[?Key=='Project'].Value | [0]" --output text)" || die "역할 태그를 읽지 못했습니다."
  m="$(aws_probe aws_cli iam list-role-tags --role-name "$ROLE" --query "Tags[?Key=='ManagedBy'].Value | [0]" --output text)" || die "역할 태그를 읽지 못했습니다."
  [ "$p" = "$TAG_PROJECT" ] && [ "$m" = "$TAG_MANAGED" ]
}

# 이 스크립트가 만든 로그 그룹(Project·ManagedBy 태그).
log_group_pilot_owned() {
  local arn p m
  arn="arn:aws:logs:$REGION:$ACCOUNT:log-group:$LOG_GROUP"
  p="$(aws_probe aws_cli logs list-tags-for-resource --resource-arn "$arn" --query tags.Project --output text)" || die "로그 그룹 태그를 읽지 못했습니다."
  m="$(aws_probe aws_cli logs list-tags-for-resource --resource-arn "$arn" --query tags.ManagedBy --output text)" || die "로그 그룹 태그를 읽지 못했습니다."
  [ "$p" = "$TAG_PROJECT" ] && [ "$m" = "$TAG_MANAGED" ]
}

# OAuth 모드에서만: Terraform이 만든 로그 그룹(RanikunRuntime=password-dev 태그)을 소유로 인정한다 (RPL-446).
# 보관 기간 쓰기는 ensure_log_group이 따로 막는다.
log_group_oauth_tf_owned() {
  local arn r
  [ "$OAUTH_ON" -eq 1 ] || return 1
  arn="arn:aws:logs:$REGION:$ACCOUNT:log-group:$LOG_GROUP"
  r="$(aws_probe aws_cli logs list-tags-for-resource --resource-arn "$arn" --query "tags.$OAUTH_TF_TAG_KEY" --output text)" || die "로그 그룹 태그를 읽지 못했습니다."
  [ "$r" = "$OAUTH_TF_TAG_VALUE" ]
}

log_group_owned() { log_group_pilot_owned || log_group_oauth_tf_owned; }

# Budgets는 이름과 필터(TagKeyValue)가 모두 맞아야 소유로 본다.
budget_owned() {
  local filter
  filter="$(aws_probe aws_budgets describe-budget --account-id "$ACCOUNT" --budget-name "$1" \
    --query Budget.CostFilters.TagKeyValue --output text)" || die "Budgets 필터를 읽지 못했습니다."
  case "$filter" in
    *"user:Project\$$TAG_PROJECT"*) return 0 ;;
    *) return 1 ;;
  esac
}

# CloudFormation이 만든 역할이면 스택 이름을 낸다. 아니면 빈 문자열. 조회 오류는 중단한다.
role_cfn_stack() {
  local v
  v="$(aws_probe aws_cli iam list-role-tags --role-name "$ROLE" --query "Tags[?Key=='aws:cloudformation:stack-name'].Value | [0]" --output text)" \
    || die "역할 태그를 읽지 못했습니다."
  if [ "$v" = "None" ]; then v=""; fi
  printf '%s' "$v"
}

owned_fail() {
  die "$1: 이 스크립트가 만든 리소스가 아닙니다 (소유 태그 또는 필터 불일치). 건드리지 않았습니다."
}

assert_function_owned() { function_owned || owned_fail "함수 $NAME"; }
assert_role_owned() { role_owned || owned_fail "역할 $ROLE"; }
assert_log_group_owned() { log_group_owned || owned_fail "로그 그룹 $LOG_GROUP"; }
assert_budget_owned() { budget_owned "$1" || owned_fail "Budgets $1"; }

# 함수 환경변수 한 개를 읽는다. 조회 오류는 중단한다 (토큰을 조용히 새로 만들지 않는다). 없으면 빈 문자열.
existing_var() {
  local v
  v="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" \
    --query "Environment.Variables.$1" --output text)" || die "함수 환경변수를 읽지 못했습니다 ($1). 중단합니다."
  if [ "$v" = "None" ]; then v=""; fi
  printf '%s' "$v"
}

# 환경변수 파일(JSON)을 만든다. 토큰은 printf 내장 명령으로만 쓰고, 파일 권한은 600이다.
# 값이 비어 있는 선택 변수는 넣지 않는다. 그 변수가 없는 것과 같다.
write_env_file() {
  local hosts="$1" extra=""
  ENV_FILE="$TMP_DIR/env.json"
  if [ -n "$GITHUB_TOKEN_VALUE" ]; then extra="$extra,\"OHMYAI_GITHUB_TOKEN\":\"$GITHUB_TOKEN_VALUE\""; fi
  if [ -n "$KNOW_ALLOWLIST" ]; then extra="$extra,\"OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST\":\"$KNOW_ALLOWLIST\""; fi
  if [ -n "$BETA_MODE_VALUE" ]; then extra="$extra,\"OH_MY_AI_BETA_MODE\":\"$BETA_MODE_VALUE\""; fi
  (
    umask 077
    printf '{"Variables":{"REMOTE_HARNESS_PILOT_TOKEN":"%s","REMOTE_HARNESS_ALLOWED_HOSTS":"%s"%s%s%s}}' \
      "$TOKEN" "$hosts" "$extra" "$OAUTH_EXTRA" "$DOCUMENT_EXTRA" > "$ENV_FILE"
  )
}

# GitHub 읽기 토큰 결정: 실행 환경에 값이 있으면 그 값, 없으면 함수에 이미 있는 값을 유지, 둘 다 없으면 넣지 않는다(비인증 동작).
# $1: 함수가 이미 있으면 1. 값은 변수에만 두고 출력하지 않는다.
resolve_github_token() {
  GITHUB_TOKEN_VALUE=""
  if [ -n "${OHMYAI_GITHUB_TOKEN:-}" ]; then
    GITHUB_TOKEN_VALUE="$OHMYAI_GITHUB_TOKEN"
  elif [ "$1" = "1" ]; then
    GITHUB_TOKEN_VALUE="$(existing_var OHMYAI_GITHUB_TOKEN)"
  fi
  if [ -n "$GITHUB_TOKEN_VALUE" ]; then
    [[ "$GITHUB_TOKEN_VALUE" =~ ^[A-Za-z0-9_]+$ ]] || die "함수에 있는 OHMYAI_GITHUB_TOKEN 형식이 올바르지 않습니다. 값은 출력하지 않았습니다. 확인 후 다시 실행하세요."
    log "OHMYAI_GITHUB_TOKEN: 설정 유지 또는 갱신 (값은 출력하지 않는다)"
  else
    log "OHMYAI_GITHUB_TOKEN: 없음. knowledge_resolve는 비인증으로 동작한다"
  fi
}

# 공개 베타 설정 두 개를 정한다 (RPL-357). 우선순위: 실행 환경 값 > 함수에 이미 있는 값 > 없음.
# 실행 환경 값이 비어 있으면 기존 값을 유지한다. 그래서 배포할 때마다 설정이 사라지지 않는다.
# 허용 목록이 끝까지 비면 배포를 막는다. 빈 목록이면 knowledge_resolve가 모든 레포를 거부하기 때문이다.
# ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST=1을 줄 때만 빈 목록으로 진행한다. 이 검사는 AWS 쓰기 전에 끝난다.
# $1: 함수가 이미 있으면 1. 값은 출력하지 않는다(허용 목록은 개수만 남긴다).
resolve_knowledge_env() {
  local exists="$1" count
  KNOW_ALLOWLIST="${OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST:-}"
  if [ -z "$KNOW_ALLOWLIST" ] && [ "$exists" = "1" ]; then KNOW_ALLOWLIST="$(existing_var OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST)"; fi
  BETA_MODE_VALUE="${OH_MY_AI_BETA_MODE:-}"
  if [ -z "$BETA_MODE_VALUE" ] && [ "$exists" = "1" ]; then BETA_MODE_VALUE="$(existing_var OH_MY_AI_BETA_MODE)"; fi

  # 쉼표 뒤 공백은 정규화한다("a/b, c/d" → "a/b,c/d"). 그 밖의 공백은 아래 형식 검사에서 거부한다.
  KNOW_ALLOWLIST="$(printf '%s' "$KNOW_ALLOWLIST" | sed -E 's/,[[:space:]]+/,/g')"
  if [ -n "$KNOW_ALLOWLIST" ]; then
    [[ "$KNOW_ALLOWLIST" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+/[A-Za-z0-9._-]+)*$ ]] \
      || die "OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST 형식이 올바르지 않습니다(owner/repo를 쉼표로 구분). 값은 출력하지 않았습니다."
    count=$(( $(printf '%s' "$KNOW_ALLOWLIST" | tr -cd ',' | wc -c) + 1 ))
    log "OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST: 레포 ${count}개 설정 (값은 출력하지 않는다)"
  elif [ "${ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST:-0}" = "1" ]; then
    log "경고: OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST가 빈 값입니다. ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST=1이라 진행하며, knowledge_resolve는 모든 레포를 거부합니다."
  else
    die "OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST가 비어 있습니다(실행 환경과 함수 모두 없음). 빈 목록이면 knowledge_resolve가 전부 거부됩니다. 의도했다면 ALLOW_EMPTY_KNOWLEDGE_ALLOWLIST=1을 주고 다시 실행하세요."
  fi

  if [ -n "$BETA_MODE_VALUE" ]; then
    [[ "$BETA_MODE_VALUE" =~ ^[A-Za-z0-9]+$ ]] \
      || die "OH_MY_AI_BETA_MODE 형식이 올바르지 않습니다(영숫자만). 값은 출력하지 않았습니다."
    log "OH_MY_AI_BETA_MODE: 설정 유지 또는 갱신 (값은 출력하지 않는다)"
  else
    log "OH_MY_AI_BETA_MODE: 없음 (Beta 모드 꺼짐)"
  fi
}

# OAuth MCP 인증 설정 (RPL-545). 기본은 끔이다. 켜면 MCP 함수가 Access Token을 DynamoDB로 검증한다.
# 우선순위: 실행 환경 값 > 함수에 이미 있는 값 > 없음. 그래서 재배포해도 OAuth 설정이 사라지지 않는다.
# 켜진 상태에서는 아래를 모두 AWS 쓰기 전에 확인하고, 하나라도 없거나 형식이 틀리면 중단한다 (fail-closed).
#   - 실행 역할을 --role-arn으로 지정해야 한다 (생성되는 기본 역할에는 토큰 검증용 DynamoDB 읽기 권한이 없다)
#   - 함수 이름을 --name 또는 LAMBDA_PILOT_NAME으로 직접 줘야 한다 (기본값 없음)
#   - OAUTH_MCP_AUTH·OAUTH_RESOURCE_ID·OAUTH_RESOURCE_METADATA_URL·OAUTH_TOKEN_TABLE·OAUTH_ACCOUNT_STATUS_TABLE
#   - OAUTH_ISSUER는 선택이다(RPL-547). 없으면 MCP 주소의 well-known 경로는 404로 남는다. 있는데 형식이 틀리면 중단한다.
# 값은 출력하지 않는다. 형식 검사로 안전한 문자만 통과하므로 JSON 조각에 그대로 넣어도 깨지지 않는다.
# $1: 함수가 이미 있으면 1.
resolve_oauth_env() {
  local exists="$1" flag_in flag rid meta tok acct issuer
  flag_in="${OAUTH_MCP_AUTH:-}"
  if [ -z "$flag_in" ] && [ "$exists" = "1" ]; then flag_in="$(existing_var OAUTH_MCP_AUTH)"; fi
  flag="$(printf '%s' "$flag_in" | tr '[:upper:]' '[:lower:]')"
  case "$flag" in
    ""|off|0|false)
      OAUTH_ON=0
      OAUTH_EXTRA=""
      if [ -n "$flag" ]; then log "OAUTH_MCP_AUTH: 끔 (OAuth 설정을 넣지 않는다)"; else log "OAUTH_MCP_AUTH: 없음 (OAuth 모드 꺼짐)"; fi
      return 0 ;;
    on|true|1) ;;
    *) die "OAUTH_MCP_AUTH 값이 올바르지 않습니다 (on 또는 off). 값은 출력하지 않았습니다." ;;
  esac
  OAUTH_ON=1
  [ "$NAME_EXPLICIT" -eq 1 ] || die "OAuth 모드는 함수 이름을 --name 또는 LAMBDA_PILOT_NAME으로 직접 줘야 합니다 (기본값 없음). 아무것도 바꾸지 않았습니다."
  [ "$EXTERNAL_ROLE" -eq 1 ] || die "OAuth 모드는 실행 역할을 --role-arn으로 지정해야 합니다 (토큰 검증용 DynamoDB 읽기 권한이 있는 역할). 아무것도 바꾸지 않았습니다."

  rid="${OAUTH_RESOURCE_ID:-}"; meta="${OAUTH_RESOURCE_METADATA_URL:-}"
  tok="${OAUTH_TOKEN_TABLE:-}"; acct="${OAUTH_ACCOUNT_STATUS_TABLE:-}"
  issuer="${OAUTH_ISSUER:-}"
  if [ "$exists" = "1" ]; then
    [ -n "$rid" ] || rid="$(existing_var OAUTH_RESOURCE_ID)"
    [ -n "$meta" ] || meta="$(existing_var OAUTH_RESOURCE_METADATA_URL)"
    [ -n "$tok" ] || tok="$(existing_var OAUTH_TOKEN_TABLE)"
    [ -n "$acct" ] || acct="$(existing_var OAUTH_ACCOUNT_STATUS_TABLE)"
    [ -n "$issuer" ] || issuer="$(existing_var OAUTH_ISSUER)"
  fi
  [[ "$rid" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$ ]] \
    || die "OAUTH_RESOURCE_ID가 없거나 https 주소 형식이 아닙니다 (query·fragment 없이). 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
  [[ "$meta" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$ ]] \
    || die "OAUTH_RESOURCE_METADATA_URL이 없거나 https 주소 형식이 아닙니다 (query·fragment 없이). 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
  [[ "$tok" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] \
    || die "OAUTH_TOKEN_TABLE이 없거나 테이블 이름 형식이 아닙니다. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
  [[ "$acct" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] \
    || die "OAUTH_ACCOUNT_STATUS_TABLE이 없거나 테이블 이름 형식이 아닙니다. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."

  OAUTH_EXTRA=",\"OAUTH_MCP_AUTH\":\"on\",\"OAUTH_RESOURCE_ID\":\"$rid\",\"OAUTH_RESOURCE_METADATA_URL\":\"$meta\",\"OAUTH_TOKEN_TABLE\":\"$tok\",\"OAUTH_ACCOUNT_STATUS_TABLE\":\"$acct\""
  # 발급자 형식은 OAuth 함수 배포 스크립트와 같다(https origin).
  if [ -n "$issuer" ]; then
    [[ "$issuer" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] \
      || die "OAUTH_ISSUER가 https origin 형식이 아닙니다. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
    OAUTH_EXTRA="$OAUTH_EXTRA,\"OAUTH_ISSUER\":\"$issuer\""
    log "OAUTH_ISSUER: 설정함 (MCP 주소에서 Protected Resource Metadata 문서를 낸다, 값은 출력하지 않는다)"
  else
    log "OAUTH_ISSUER: 없음 (MCP 주소의 Protected Resource Metadata 문서는 404다)"
  fi
  log "OAuth MCP 설정: 켬 (값 5개 확인, 값은 출력하지 않는다)"
}

# 문서 허브 설정 (RPL-633, 발효 전). 기본은 꺼짐이다. 우선순위: 실행 환경 값 > 함수에 이미 있는 값 > 없음.
# 배포는 함수 환경을 통째로 새로 쓴다. 그래서 여기서 옮기지 못하는 설정이 있으면 지우지 않고 중단한다.
# 새 설정이 생기면 DOCUMENT_ENV_NAMES와 아래 검사에 함께 넣는다. 그 전까지 그 설정이 있는 함수는 배포가 멈춘다.
# 값은 출력하지 않는다. on·off와 함수 이름 형식만 통과하므로 JSON 조각에 그대로 넣어도 깨지지 않는다.
# resolve_oauth_env 뒤에 부른다(OAUTH_ON을 본다). $1: 함수가 이미 있으면 1.
DOCUMENT_ENV_NAMES="OAUTH_DOCUMENT_SCOPES OAUTH_DOCUMENT_SCOPES_SINCE OHMYAI_DOCUMENT_HUB_TOOLS OHMYAI_DOCUMENT_HUB_FUNCTION OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES"
# 허용 계정 목록(RPL-633): 계정 해시의 쉼표 목록(64자 소문자 16진수). all은 없다. 값은 출력하지 않고 개수만 적는다.
accounts_list_ok() { [[ "$1" =~ ^[0-9a-f]{64}(,[0-9a-f]{64})*$ ]]; }
accounts_list_count() { printf '%s\n' "$1" | tr ',' '\n' | sort -u | wc -l | tr -d ' '; }
# 기준 시각: 숫자 10자리이고 아직 오지 않은 시각이 아니어야 한다 (로그인 서버 배포 스크립트와 같은 규칙).
document_since_ok() { [[ "$1" =~ ^[1-9][0-9]{9}$ ]] && [ "$1" -le "$(date +%s)" ]; }
# 개인정보 안내 시행일 확인 함수(document_notice_ok)는 OAuth 배포 스크립트와 함께 쓰려고 한 파일에 둔다 (RPL-633).
source "$(dirname "${BASH_SOURCE[0]}")/document-notice-check.sh"

# 함수에 있는 문서 허브 설정을 읽는다: 이름 전체(모르는 이름 포함)와 아는 값 네 개.
# 부모 셸에서 부른다(결과를 변수에 두고, 조회가 실패하면 배포가 멈춘다).
read_document_state() {
  local names
  names="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" \
    --query 'keys(Environment.Variables || `{}`)' --output text)" || die_safe "함수 환경변수 이름을 읽지 못했습니다."
  CUR_DOC_NAMES="$(printf '%s' "$names" | tr '[:space:]' '\n' | sed -n -E '/^(OAUTH|OHMYAI)_DOCUMENT_/p' | sort | tr '\n' ' ')"
  CUR_DOC_SCOPES="$(existing_var OAUTH_DOCUMENT_SCOPES)"
  CUR_DOC_SINCE="$(existing_var OAUTH_DOCUMENT_SCOPES_SINCE)"
  CUR_DOC_TOOLS="$(existing_var OHMYAI_DOCUMENT_HUB_TOOLS)"
  CUR_DOC_FUNCTION="$(existing_var OHMYAI_DOCUMENT_HUB_FUNCTION)"
  CUR_DOC_ACCOUNTS="$(existing_var OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES)"
  CUR_MCP_AUTH="$(existing_var OAUTH_MCP_AUTH)"
}
CUR_DOC_NAMES=""; CUR_DOC_SCOPES=""; CUR_DOC_SINCE=""; CUR_DOC_TOOLS=""; CUR_DOC_FUNCTION=""; CUR_MCP_AUTH=""; CUR_DOC_ACCOUNTS=""
document_state() { printf '%s|%s|%s|%s|%s|%s' "$CUR_DOC_NAMES" "$CUR_DOC_SCOPES" "$CUR_DOC_SINCE" "$CUR_DOC_TOOLS" "$CUR_DOC_FUNCTION" "$CUR_DOC_ACCOUNTS"; }

# 함수 코드나 설정을 쓰기 직전에 부른다. 배포하는 동안 누가 스위치를 끄거나 기준 시각을 올렸으면 옛 값으로 덮지 않고 멈춘다.
# RevisionId를 먼저 읽고 값을 확인한다. 쓰기에 이 RevisionId를 조건으로 붙이므로, 확인한 뒤 바뀐 것은 AWS가 거부한다.
guard_document_env() {
  FUNCTION_REVISION="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" \
    --query RevisionId --output text)" || die_safe "함수 RevisionId를 읽지 못했습니다."
  case "$FUNCTION_REVISION" in ""|None) die_safe "함수 RevisionId가 비어 있습니다." ;; esac
  read_document_state
  [ "$(document_state)" = "$DOCUMENT_SEEN" ] \
    || die_safe "문서 허브 설정이 배포하는 동안 바뀌었습니다. 바뀐 값을 지키려고 덮어쓰지 않았습니다 (값은 출력하지 않음). 확인하고 다시 배포하세요."
}

# 이 배포가 설정을 쓴 뒤 부른다. 다음 확인은 방금 쓴 값과 비교한다.
remember_document_env() { DOCUMENT_SEEN="$DOCUMENT_WRITTEN"; }
DOCUMENT_WRITTEN="|||||"

resolve_document_env() {
  local exists="$1" names n scopes tools fn since
  names="$(compgen -e)"
  if [ "$exists" = "1" ]; then
    read_document_state
    DOCUMENT_SEEN="$(document_state)"
    names="$names $CUR_DOC_NAMES"
  fi
  for n in $names; do
    # 셸에서 준 확인 날짜는 함수 환경의 설정이 아니므로 "모르는 설정"으로 막지 않는다. 함수 환경에 같은 이름이 있으면 아래에서 막는다 (PR 840).
    if [ "$n" = OAUTH_DOCUMENT_NOTICE_DATE ] && [[ " $CUR_DOC_NAMES " != *" $n "* ]]; then continue; fi
    case "$n" in
      OAUTH_DOCUMENT_*|OHMYAI_DOCUMENT_*)
        case " $DOCUMENT_ENV_NAMES " in
          *" $n "*) ;;
          *) die "이 스크립트가 모르는 문서 허브 설정이 있습니다 ($n). 배포하면 지워지므로 중단합니다. 아무것도 바꾸지 않았습니다." ;;
        esac ;;
    esac
  done

  scopes="${OAUTH_DOCUMENT_SCOPES:-}"; tools="${OHMYAI_DOCUMENT_HUB_TOOLS:-}"; fn="${OHMYAI_DOCUMENT_HUB_FUNCTION:-}"
  since="${OAUTH_DOCUMENT_SCOPES_SINCE:-}"
  [ -n "$scopes" ] || scopes="$CUR_DOC_SCOPES"
  [ -n "$tools" ] || tools="$CUR_DOC_TOOLS"
  [ -n "$fn" ] || fn="$CUR_DOC_FUNCTION"
  case "$scopes" in ""|on|off) ;; *) die "OAUTH_DOCUMENT_SCOPES 값이 올바르지 않습니다 (on 또는 off). 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다." ;; esac
  case "$tools" in ""|on|off) ;; *) die "OHMYAI_DOCUMENT_HUB_TOOLS 값이 올바르지 않습니다 (on 또는 off). 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다." ;; esac
  if [ -n "$fn" ]; then
    [[ "$fn" =~ ^[A-Za-z0-9_-]{1,64}$ ]] \
      || die "OHMYAI_DOCUMENT_HUB_FUNCTION이 함수 이름 형식이 아닙니다 (ARN과 별칭 없이). 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
  fi
  # 기준 시각 규칙은 OAuth 함수 배포와 같다. 껐다 켤 때 옛 동의가 되살아나지 않게 새 값을 받고, 켜진 동안 앞으로 되돌리지 않는다.
  if [ "$scopes" != "on" ]; then
    [ -z "$since" ] || die "OAUTH_DOCUMENT_SCOPES_SINCE는 OAUTH_DOCUMENT_SCOPES=on과 함께 줘야 합니다. 아무것도 바꾸지 않았습니다."
  elif [ -n "$since" ]; then
    document_since_ok "$since" || die "OAUTH_DOCUMENT_SCOPES_SINCE는 지금이거나 지난 시각의 epoch 초(숫자 10자리)여야 합니다. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
    if [ "$CUR_DOC_SCOPES" = "on" ] && document_since_ok "$CUR_DOC_SINCE" && [ "$since" -lt "$CUR_DOC_SINCE" ]; then
      die "OAUTH_DOCUMENT_SCOPES_SINCE를 함수에 있는 값보다 앞으로 되돌릴 수 없습니다. 옛 문서 동의가 되살아납니다. 아무것도 바꾸지 않았습니다."
    fi
  else
    [ "$CUR_DOC_SCOPES" = "on" ] || die "OAUTH_DOCUMENT_SCOPES를 켜려면 OAUTH_DOCUMENT_SCOPES_SINCE가 필요합니다. OAuth 함수에 준 값과 같은 값을 주세요. 아무것도 바꾸지 않았습니다."
    document_since_ok "$CUR_DOC_SINCE" || die "함수에 있는 OAUTH_DOCUMENT_SCOPES_SINCE가 없거나 형식이 틀립니다. 올바른 값을 주거나 끄세요. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
    since="$CUR_DOC_SINCE"
  fi
  # 허용 계정 목록(RPL-633): 도구를 켜면 목록이 있어야 한다. 실행 환경 값이 없으면 함수에 있던 값을 유지하되, 쓰기 전에 형식을 확인한다.
  accounts="${OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES:-}"
  [ -n "$accounts" ] || accounts="$CUR_DOC_ACCOUNTS"
  if [ "$tools" = "on" ]; then
    accounts_list_ok "$accounts" \
      || die "OHMYAI_DOCUMENT_HUB_TOOLS를 켜려면 OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES(허용 계정 해시 목록)가 필요하고 형식이 맞아야 합니다. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
    log "문서 허브: 허용 계정 $(accounts_list_count "$accounts")개"
    # 이미 켜진 함수의 목록이 바뀌었는지 값 없이 알린다(RPL-633).
    if [ -n "$CUR_DOC_ACCOUNTS" ]; then
      if [ "$accounts" = "$CUR_DOC_ACCOUNTS" ]; then log "허용 계정 목록: 그대로"; else log "허용 계정 목록: 바뀜"; fi
    fi
  fi
  if [ "$OAUTH_ON" -ne 1 ] && { [ "$scopes" = "on" ] || [ "$tools" = "on" ]; }; then
    die "OAuth 모드가 꺼져 있는데 문서 허브 설정이 켜져 있습니다. 함께 끄려면 OAUTH_DOCUMENT_SCOPES=off와 OHMYAI_DOCUMENT_HUB_TOOLS=off를 직접 주세요. 아무것도 바꾸지 않았습니다."
  fi
  if [ "$tools" = "on" ]; then
    [ "$scopes" = "on" ] || die "OHMYAI_DOCUMENT_HUB_TOOLS를 켜려면 OAUTH_DOCUMENT_SCOPES도 on이어야 합니다 (없으면 모든 문서 도구가 다시 연결하라고 답한다). 아무것도 바꾸지 않았습니다."
    [ -n "$fn" ] || die "OHMYAI_DOCUMENT_HUB_TOOLS를 켜려면 OHMYAI_DOCUMENT_HUB_FUNCTION이 필요합니다. 아무것도 바꾸지 않았습니다."
    # 개인정보 안내 확인 기록은 처음 켜거나 함수 이름이 바뀔 때 요구한다. 이미 켜진 재배포는 면제한다 (RPL-633).
    # 면제는 도구 스위치·문서 권한·OAuth 모드·함수 이름이 모두 현재 함수와 같을 때만 인정한다.
    # 면제는 함수의 현재 값으로 판정한다: 도구·권한 스위치 on, OAuth 모드 on, 기준 시각이 올바르고, 함수 이름이 같을 때만 (PR 840).
    if [ "$CUR_DOC_TOOLS" != "on" ] || [ "$CUR_DOC_SCOPES" != "on" ] || [ "$CUR_MCP_AUTH" != "on" ] || ! document_since_ok "$CUR_DOC_SINCE" || [ "$CUR_DOC_FUNCTION" != "$fn" ]; then
      [ -n "$DOCUMENT_NOTICE_DATE" ] \
        || die "문서 도구를 처음 켜려면 --document-notice-date YYYY-MM-DD(공개한 개인정보 안내의 시행일)가 필요합니다. 아무것도 바꾸지 않았습니다."
      document_notice_ok "$DOCUMENT_NOTICE_DATE" \
        || die "--document-notice-date는 지난 날짜 또는 오늘(UTC 기준 날짜)의 YYYY-MM-DD 날짜여야 합니다. 한국 시간 날짜와 하루 차이가 날 수 있습니다. 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
    fi
  fi

  # 넣을 값과, 쓴 뒤 함수에서 읽힐 모습(이름은 정렬 순서)을 함께 만든다.
  DOCUMENT_EXTRA=""
  names=""
  [ "$scopes" = "on" ] || scopes=""
  [ "$tools" = "on" ] || tools=""
  if [ "$scopes" = "on" ]; then
    names="OAUTH_DOCUMENT_SCOPES OAUTH_DOCUMENT_SCOPES_SINCE "
    log "문서 허브: 기준 시각은 OAuth 함수의 값과 같아야 한다. 값을 출력하지 않고 비교하는 방법은 server/deploy/README.md에 있다"
    DOCUMENT_EXTRA="$DOCUMENT_EXTRA,\"OAUTH_DOCUMENT_SCOPES\":\"on\",\"OAUTH_DOCUMENT_SCOPES_SINCE\":\"$since\""
  fi
  if [ "$tools" = "on" ]; then DOCUMENT_EXTRA="$DOCUMENT_EXTRA,\"OHMYAI_DOCUMENT_HUB_TOOLS\":\"on\",\"OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES\":\"$accounts\""; fi
  if [ "$tools" = "on" ]; then names="${names}OHMYAI_DOCUMENT_HUB_ACCOUNT_HASHES "; fi
  if [ -n "$fn" ]; then DOCUMENT_EXTRA="$DOCUMENT_EXTRA,\"OHMYAI_DOCUMENT_HUB_FUNCTION\":\"$fn\""; names="${names}OHMYAI_DOCUMENT_HUB_FUNCTION "; fi
  if [ "$tools" = "on" ]; then names="${names}OHMYAI_DOCUMENT_HUB_TOOLS "; fi
  written_accounts=""
  if [ "$tools" = "on" ]; then written_accounts="$accounts"; fi
  DOCUMENT_WRITTEN="$names|$scopes|$since|$tools|$fn|$written_accounts"
  log "문서 허브: 권한 $([ "$scopes" = "on" ] && echo 켬 || echo 끔), 도구 $([ "$tools" = "on" ] && echo 켬 || echo 끔) (함수 이름과 기준 시각은 출력하지 않는다)"
}

# 패키지 입력에 커밋되지 않은 변경이나 추적되지 않은 파일이 있으면 배포하지 않는다 (패키지는 HEAD 기준).
check_package_inputs_clean() {
  local dirty
  dirty="$(git -C "$REPO_DIR" status --porcelain -- "${PACKAGE_PATHS[@]}")" \
    || die "git 상태를 확인하지 못했습니다. 저장소 안에서 실행하세요."
  if [ -n "$dirty" ]; then
    printf '%s\n' "$dirty" >&2
    die "패키지 입력에 커밋되지 않은 변경이나 추적되지 않은 파일이 있어 배포하지 않습니다. 커밋하거나 치운 뒤 다시 실행하세요."
  fi
}

build_package() {
  local stage="$TMP_DIR/stage"
  PKG_ZIP="$TMP_DIR/lambda.zip"
  mkdir -p "$stage"
  # 추적 중인 파일만 DEPLOY_SHA 커밋에서 꺼낸다. 작업 트리를 복사하지 않으므로 untracked 파일이 섞이지 않는다.
  # DEPLOY_SHA를 패키지와 Description에 같이 쓴다. 실행 중 HEAD가 움직여도 두 값이 어긋나지 않게 한다.
  git -C "$REPO_DIR" archive --format=tar "$DEPLOY_SHA" "${PACKAGE_PATHS[@]}" | tar -x -C "$stage"
  ( cd "$stage/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >&2 )
  ( cd "$stage" && zip -qr -X "$PKG_ZIP" server scripts contracts config skills capabilities )
  log "패키지 생성 완료 (HEAD 기준, 운영 의존성만 포함)"
}

# 올리기 전에 같은 패키지로 핸들러를 한 번 돌린다. 모듈 누락·계약 파일 누락이면 배포하지 않는다.
# 주의: 점검은 일반 .mjs 파일을 평범하게 실행한다. node --input-type 같은 실행 옵션은
# Worker에 그대로 넘어가(execArgv) 도구 Worker가 실패하므로 쓰지 않는다. Lambda 실행 조건과 맞춘다.
smoke_check_package() {
  local stage="$TMP_DIR/stage" smoke_file="$TMP_DIR/smoke.mjs" smoke_token
  if [ "${LAMBDA_PILOT_SKIP_SMOKE:-0}" = "1" ]; then
    warn "LAMBDA_PILOT_SKIP_SMOKE=1: 패키지 실행 점검을 건너뛴다 (시험 전용)."
    return 0
  fi
  smoke_token="$(openssl rand -hex 16)"
  cat > "$smoke_file" <<'SMOKE_JS'
const { createLambdaHandler } = await import(process.env.SMOKE_LAMBDA_URL);
const tok = process.env.SMOKE_TOKEN;
// ON/OFF 두 점검 환경(build-package.sh와 같은 구조). 플래그는 이 점검 프로세스의 env 객체에만 둔다.
// 운영 함수 환경변수(write_env_file)에는 넣지 않는다. 운영 베타 함수는 OFF 상태가 정상이다.
const base = {
  REMOTE_HARNESS_PILOT_TOKEN: tok,
  REMOTE_HARNESS_ALLOWED_HOSTS: "smoke.example.invalid",
  XDG_CONFIG_HOME: "/nonexistent-smoke",
};
const handler = createLambdaHandler({ ...base, OHMYAI_KNOWLEDGE_TOOL: "on" });
const handlerOff = createLambdaHandler({ ...base });
const req = (body) => ({
  rawPath: "/mcp", rawQueryString: "", isBase64Encoded: false,
  headers: { host: "smoke.example.invalid", authorization: "Bearer " + tok,
    "content-type": "application/json", accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18" },
  requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
  body: JSON.stringify(body),
});
const post = (body) => handler(req(body));
const postOff = (body) => handlerOff(req(body));
const list = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const check = await post({ jsonrpc: "2.0", id: 2, method: "tools/call",
  params: { name: "tech_hive_check_draft", arguments: { draft: "점검 초안" } } });
const policy = await post({ jsonrpc: "2.0", id: 3, method: "tools/call",
  params: { name: "model_policy", arguments: {} } });
// ON: knowledge_resolve가 빠지면 도구는 조용히 등록에서 빠진다(격리). 패키지 누락을 여기서 잡는다.
const ok = list.statusCode === 200 && check.statusCode === 200 && check.body.includes("verdict")
  && list.body.includes('"knowledge_resolve"')
  && !check.body.includes('"isError":true') && policy.statusCode === 200;
// OFF: 목록에 없고, 직접 호출은 "알 수 없는 도구"로 거부돼야 한다(미노출 회귀와 거부 사유를 구분한다).
const listOff = await postOff({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
const callOff = await postOff({ jsonrpc: "2.0", id: 5, method: "tools/call",
  params: { name: "knowledge_resolve", arguments: { topic: "retriever" } } });
const offOk = listOff.statusCode === 200 && !listOff.body.includes('"knowledge_resolve"')
  && callOff.body.includes('"isError":true') && callOff.body.includes("알 수 없는 도구: knowledge_resolve");
// 토큰 검증기: 핸들러가 늦게 읽으므로 위 점검으로는 읽기 실패가 드러나지 않는다. 가짜 설정으로 만들기만 한다(AWS 호출 없음).
const { createRuntimeVerifier } = await import(new URL("../oauth/runtime-verifier.mjs", process.env.SMOKE_LAMBDA_URL));
const verifier = await createRuntimeVerifier({
  OAUTH_TOKEN_TABLE: "smoke-token", OAUTH_ACCOUNT_STATUS_TABLE: "smoke-status", OAUTH_RESOURCE_ID: "https://smoke.example.invalid/mcp",
});
if (typeof verifier !== "function") {
  console.error("smoke failed: token verifier");
  process.exit(1);
}
if (!ok || !offOk) {
  console.error("smoke failed: " + [list.statusCode, check.statusCode, policy.statusCode].join(" ")
    + " off: " + [listOff.statusCode, listOff.body.includes('"knowledge_resolve"'), callOff.statusCode].join(" "));
  process.exit(1);
}
SMOKE_JS
  if ! ( cd "$stage" && SMOKE_TOKEN="$smoke_token" SMOKE_LAMBDA_URL="file://$stage/server/src/lambda.mjs" node "$smoke_file" >&2 ); then
    die "패키지 실행 점검 실패. 모듈이나 계약 파일이 빠졌을 수 있어 배포를 중단했습니다."
  fi
  log "패키지 실행 점검 통과 (tools/list, tech_hive_check_draft, model_policy, 토큰 검증기 읽기)"
}

# 배포 전 소유 확인. 기존 리소스가 하나라도 남의 것이면 아무것도 만들거나 바꾸지 않는다.
preflight_deploy_ownership() {
  if function_exists; then assert_function_owned; fi
  if [ "$EXTERNAL_ROLE" -eq 1 ]; then
    # 지정 역할: 이 스크립트가 만들지도 고치지도 않는다. 있고 ARN이 입력과 같을 때만 쓴다.
    role_exists || die "지정한 실행 역할 $ROLE 이(가) 없습니다 (--role-arn). 아무것도 바꾸지 않았습니다."
    local actual_arn
    actual_arn="$(aws_probe aws_cli iam get-role --role-name "$ROLE" --query Role.Arn --output text)" \
      || die "지정한 실행 역할을 읽지 못했습니다. 아무것도 바꾸지 않았습니다."
    [ "$actual_arn" = "$EXTERNAL_ROLE_ARN" ] || die "지정한 역할 ARN과 실제 역할이 다릅니다. 아무것도 바꾸지 않았습니다."
  elif [ "$SKIP_ROLE_WRITE" -eq 1 ]; then
    # 역할을 만들지 않는 모드: 역할이 없거나 남의 것이면 아무것도 바꾸기 전에 중단한다.
    role_exists || die "--skip-role-write: 실행 역할 $ROLE 이(가) 없습니다. 먼저 CloudFormation 스택으로 만드세요. 아무것도 바꾸지 않았습니다."
    assert_role_owned
  elif role_exists; then
    assert_role_owned
  fi
  if log_group_exists; then assert_log_group_owned; fi
  if [ -n "$BUDGET_EMAIL" ]; then
    local b
    for b in "$BUDGET_LOW_NAME" "$BUDGET_HIGH_NAME"; do
      if budget_exists "$b"; then assert_budget_owned "$b"; fi
    done
  fi
}

ensure_role() {
  if [ "$EXTERNAL_ROLE" -eq 1 ]; then
    # 지정 역할: create-role·put-role-policy를 부르지 않는다. 존재·ARN은 preflight에서 확인했다.
    ROLE_ARN="$EXTERNAL_ROLE_ARN"
    log "지정한 실행 역할 사용(역할·정책 쓰기 없음): $ROLE"
    return 0
  fi
  if [ "$SKIP_ROLE_WRITE" -eq 1 ]; then
    # create-role·tag-role·put-role-policy를 부르지 않는다. 존재·소유는 preflight에서 확인했다.
    ROLE_ARN="$(aws_cli iam get-role --role-name "$ROLE" --query Role.Arn --output text)"
    log "실행 역할 사용(쓰기 생략): $ROLE"
    return 0
  fi
  local trust="$TMP_DIR/trust.json" policy="$TMP_DIR/role-policy.json"
  cat > "$trust" <<'EOF'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}
EOF
  cat > "$policy" <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["logs:CreateLogStream","logs:PutLogEvents"],"Resource":"arn:aws:logs:$REGION:$ACCOUNT:log-group:$LOG_GROUP:*"}]}
EOF
  if role_exists; then
    log "실행 역할 존재: $ROLE (소유 확인 통과)"
  else
    aws_cli iam create-role --role-name "$ROLE" --assume-role-policy-document "file://$trust" \
      --tags "Key=Project,Value=$TAG_PROJECT" "Key=ManagedBy,Value=$TAG_MANAGED" >/dev/null
    record "IAM 역할 $ROLE"
  fi
  # 인라인 정책은 덮어쓰기라서 여러 번 실행해도 같은 결과다. 역할 이름에 리전이 들어 있어 다른 리전과 섞이지 않는다.
  aws_cli iam put-role-policy --role-name "$ROLE" --policy-name logs-write \
    --policy-document "file://$policy" >/dev/null
  ROLE_ARN="$(aws_cli iam get-role --role-name "$ROLE" --query Role.Arn --output text)"
}

ensure_log_group() {
  local cur
  if log_group_exists; then
    log "로그 그룹 존재: $LOG_GROUP (소유 확인 통과)"
    if ! log_group_pilot_owned; then
      # Terraform 소유(OAuth 모드)면 보관 기간을 바꾸지 않는다. 인프라 쪽 값이 정본이다 (RPL-446).
      log "인프라 소유 로그 그룹: 보관 기간은 기존 값을 그대로 둔다"
      return 0
    fi
    # 자기 소유 그룹은 보관 기간이 있으면 배포마다 다시 쓰지 않는다. 없을 때만 설정한다 (만들다 실패한 뒤 재배포 복구 포함, PR 840).
    cur="$(aws_probe aws_cli logs describe-log-groups --log-group-name-prefix "$LOG_GROUP" \
      --query "logGroups[?logGroupName=='$LOG_GROUP'].retentionInDays" --output text)" \
      || die "로그 그룹 보관 기간을 읽지 못했습니다. 아무것도 바꾸지 않았습니다."
    if [ -n "$cur" ] && [ "$cur" != None ]; then
      log "로그 그룹 보관 기간 ${cur}일 유지 (바꾸지 않음)"
      return 0
    fi
  else
    aws_cli logs create-log-group --log-group-name "$LOG_GROUP" \
      --tags "Project=$TAG_PROJECT,ManagedBy=$TAG_MANAGED"
    record "로그 그룹 $LOG_GROUP"
  fi
  # OAuth 모드의 새 로그 그룹은 OAuth 배포 스크립트와 같은 14일로 만든다. MCP 모드는 기존 7일을 쓴다 (RPL-647).
  local days="$LOG_RETENTION_DAYS"
  if [ "$OAUTH_ON" -eq 1 ]; then days=14; fi
  aws_cli logs put-retention-policy --log-group-name "$LOG_GROUP" --retention-in-days "$days"
}

# 함수 설정(환경변수 포함)을 맞춘다. ENV_FILE을 먼저 써 둬야 한다.
apply_config() {
  guard_document_env
  aws_cli lambda update-function-configuration --function-name "$NAME" \
    --role "$ROLE_ARN" --runtime "$RUNTIME" --handler "$HANDLER" \
    --memory-size "$FUNCTION_MEMORY" --timeout "$FUNCTION_TIMEOUT" \
    --description "src=$DEPLOY_SHA" \
    --revision-id "$FUNCTION_REVISION" --environment "file://$ENV_FILE" >/dev/null \
    || die_safe "함수 설정을 쓰지 못했습니다. 함수가 그 사이 바뀌었으면(PreconditionFailed) 확인하고 다시 배포하세요."
  aws_cli lambda wait function-updated --function-name "$NAME"
  remember_document_env
}

create_function() {
  local err="$TMP_DIR/create-err.txt" attempt=1 max=6
  # 새 역할은 Lambda가 맡을 수 있을 때까지 잠시 걸린다. 그 오류만 재시도한다.
  while ! aws_cli lambda create-function --function-name "$NAME" \
      --role "$ROLE_ARN" --runtime "$RUNTIME" --handler "$HANDLER" \
      --architectures "$ARCHITECTURE" --memory-size "$FUNCTION_MEMORY" --timeout "$FUNCTION_TIMEOUT" \
      --zip-file "fileb://$PKG_ZIP" --environment "file://$ENV_FILE" --description "src=$DEPLOY_SHA" \
      --tags "Project=$TAG_PROJECT,ManagedBy=$TAG_MANAGED" >/dev/null 2>"$err"; do
    if grep -q "cannot be assumed" "$err" && [ "$attempt" -lt "$max" ]; then
      attempt=$((attempt + 1))
      sleep "$RETRY_SLEEP"
    else
      cat "$err" >&2
      die "함수 생성 실패"
    fi
  done
  record "Lambda 함수 $NAME"
  aws_cli lambda wait function-active --function-name "$NAME"
  remember_document_env
}

update_function() {
  guard_document_env
  aws_cli lambda update-function-code --function-name "$NAME" --zip-file "fileb://$PKG_ZIP" \
    --revision-id "$FUNCTION_REVISION" >/dev/null \
    || die_safe "함수 코드를 올리지 못했습니다. 함수가 그 사이 바뀌었으면(PreconditionFailed) 확인하고 다시 배포하세요."
  aws_cli lambda wait function-updated --function-name "$NAME"
  apply_config
}

# 동시 실행 쓰기 호출 지점은 이 함수 하나다. 호출처는 세 곳뿐이다:
#   cmd_stop(0), cmd_resume(RESERVED_CONCURRENCY), cmd_deploy의 최초 생성 분기(RESERVED_CONCURRENCY).
# deploy의 기존 함수 경로는 여기를 부르지 않는다. 그래서 정지 값을 양수로 되돌리지 않는다.
set_concurrency() {
  aws_cli lambda put-function-concurrency --function-name "$NAME" \
    --reserved-concurrent-executions "$1" >/dev/null
}

read_concurrency() {
  aws_probe aws_cli lambda get-function-concurrency --function-name "$NAME" \
    --query ReservedConcurrentExecutions --output text
}

# 동시 실행을 정수로 읽는다. 값이 없거나(None) 숫자가 아니면 중단한다 (fail-closed).
read_concurrency_strict() {
  local v
  # 읽기 실패(권한·조절·네트워크·NotFound)는 여기서 끝낸다. resume 안내를 내면 안 된다(정지 상태의 일시 오류에서 사람이 정지를 풀 수 있다).
  v="$(read_concurrency)" || die_safe "동시 실행 값을 읽지 못했다(권한·네트워크 확인). resume하지 말 것."
  if [ "$v" = "None" ]; then
    die_safe "동시 실행이 설정돼 있지 않다. resume으로 설정한 뒤 다시 deploy하라."
  fi
  if [ -z "$v" ]; then
    die_safe "동시 실행 값을 읽지 못했다(빈 응답). resume하지 말 것."
  fi
  [[ "$v" =~ ^[0-9]+$ ]] || die_safe "동시 실행 값을 확인하지 못했습니다 (값: $v)."
  printf '%s' "$v"
}

# 긴급 정지 보존: 기존 함수가 정지(0) 상태면 deploy를 시작하지 않는다. 정지를 풀지 않는다.
guard_not_stopped() {
  local conc
  conc="$(read_concurrency_strict)"
  if [ "$conc" = "0" ]; then
    die_safe "긴급 정지 중: deploy를 중단한다. resume을 명시적으로 실행한 뒤 다시 배포하라."
  fi
}

# 배포 SHA는 패키지를 만든 git HEAD와 같아야 한다. 40자리 소문자 hex만 받는다.
deploy_source_sha() {
  local sha
  sha="$(git -C "$REPO_DIR" rev-parse HEAD)" || die "git HEAD를 읽지 못했습니다."
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "git HEAD SHA 형식이 올바르지 않습니다."
  printf '%s' "$sha"
}

# 배포 후 확인: 함수 Description이 src=<이번 배포 SHA>인지 본다. 다르면 중단한다.
verify_deploy_sha() {
  local desc
  desc="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" \
    --query Description --output text)" || die_safe "함수 Description을 읽지 못했습니다."
  if [ "$desc" = "None" ]; then desc=""; fi
  [ "$desc" = "src=$DEPLOY_SHA" ] || die_safe "배포 SHA 확인 실패: 함수 Description이 src=$DEPLOY_SHA 와 다르다 (실제: ${desc:-없음})."
  log "배포 SHA 확인 통과: src=$DEPLOY_SHA"
}

# 허용 호스트 입력 검사 (RPL-446). 값은 출력하지 않는다. 호스트 문자(영숫자·점·하이픈)와 쉼표만 통과한다.
validate_allowed_hosts_input() {
  [ -n "$ALLOWED_HOSTS_IN" ] || return 0
  # 호스트명은 대소문자를 구분하지 않는다. 소문자로 맞춰야 mask_host가 같은 값을 가린다.
  ALLOWED_HOSTS_IN="$(printf '%s' "$ALLOWED_HOSTS_IN" | tr '[:upper:]' '[:lower:]')"
  [[ "$ALLOWED_HOSTS_IN" =~ ^[A-Za-z0-9.-]+(,[A-Za-z0-9.-]+)*$ ]] \
    || die "허용 호스트 형식이 올바르지 않습니다 (호스트명을 쉼표로 구분). 값은 출력하지 않았습니다. 아무것도 바꾸지 않았습니다."
  mask_host "$ALLOWED_HOSTS_IN"
}

# URL 없는 배포는 허용 호스트가 필수다. Function URL 호스트로 대신할 수 없다 (RPL-446). 쓰기 전에 확인한다.
validate_url_mode() {
  if [ "$NO_FUNCTION_URL" -eq 1 ] && [ -z "$ALLOWED_HOSTS_IN" ]; then
    die "--no-function-url에는 --allowed-hosts(또는 LAMBDA_PILOT_ALLOWED_HOSTS)가 필요합니다. 아무것도 바꾸지 않았습니다."
  fi
}

# URL 생략 모드에서 Function URL이 남아 있으면 중단한다. 공개 URL을 그대로 두지 않는다. 읽기만 한다.
preflight_url_mode() {
  [ "$NO_FUNCTION_URL" -eq 1 ] || return 0
  if url_exists; then
    die "--no-function-url인데 Function URL이 이미 있습니다. 공개 URL을 남기지 않으려면 먼저 delete-url로 지우세요. 아무것도 바꾸지 않았습니다."
  fi
  # 이전 배포가 남긴 공개 호출 권한(이 스크립트의 두 Sid)이 있으면 그대로 두지 않는다 (RPL-446).
  local pol rc=0
  pol="$(aws_probe aws_cli lambda get-policy --function-name "$NAME" --query Policy --output text)" || rc=$?
  case "$rc" in
    0) ;;
    3) return 0 ;;
    *) exit "$rc" ;;
  esac
  if printf '%s' "$pol" | grep -Eq "\"Sid\":\"($PERMISSION_SID|$PERMISSION_SID_INVOKE)\""; then
    die "--no-function-url인데 이 스크립트가 남긴 공개 호출 권한이 있습니다. 공개 권한을 남기지 않으려면 먼저 delete-url로 지우세요. 아무것도 바꾸지 않았습니다."
  fi
}

# 옵션을 빠뜨린 재배포 차단 (RPL-545). 읽기만 하고, 첫 AWS 쓰기 전에 부른다. 값은 출력하지 않는다.
# 대상: 이미 있는 함수이고, 지금 OAuth가 켜져 있거나 이번에 켜지며, 지금 허용 호스트에 Function URL이 아닌 호스트가 있는 경우.
# 이 경우 URL 모드 재배포는 허용 호스트를 Function URL 호스트로 덮고 공개 URL·권한을 만들 수 있다.
# $1: 함수가 이미 있으면 1. resolve_oauth_env 뒤에 부른다(OAUTH_ON을 본다).
preflight_redeploy_exposure() {
  [ "$1" = "1" ] || return 0
  local raw cur_flag cur_on=0 cur_hosts lower h has_custom=0
  local url_there=0 pol rc=0 pub_url=0 pub_invoke=0
  raw="$(existing_var OAUTH_MCP_AUTH)"
  cur_flag="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$cur_flag" in on|true|1) cur_on=1 ;; esac
  if [ "$cur_on" -eq 0 ] && [ "$OAUTH_ON" -ne 1 ]; then return 0; fi

  cur_hosts="$(existing_var REMOTE_HARNESS_ALLOWED_HOSTS)"
  lower="$(printf '%s' "$cur_hosts" | tr '[:upper:]' '[:lower:]')"
  while IFS= read -r h; do
    h="${h// /}"
    [ -n "$h" ] || continue
    [[ "$h" =~ ^[a-z0-9]+\.lambda-url\.[a-z0-9-]+\.on\.aws$ ]] || has_custom=1
  done <<EOF_REDEPLOY
$(printf '%s' "$lower" | tr ',' '\n')
EOF_REDEPLOY
  [ "$has_custom" -eq 1 ] || return 0

  # URL 없이 배포하는 옵션 조합은 validate_url_mode와 preflight_url_mode가 본다.
  if [ "$NO_FUNCTION_URL" -eq 1 ]; then return 0; fi

  # 읽기 실패는 통과시키지 않는다 (aws_probe·exists_by가 중단한다).
  if url_exists; then url_there=1; fi
  pol="$(aws_probe aws_cli lambda get-policy --function-name "$NAME" --query Policy --output text)" || rc=$?
  case "$rc" in
    0) ;;
    3) pol="" ;;
    *) exit "$rc" ;;
  esac
  if grep -Eq "\"Sid\":\"$PERMISSION_SID\"" <<< "$pol"; then pub_url=1; fi
  if grep -Eq "\"Sid\":\"$PERMISSION_SID_INVOKE\"" <<< "$pol"; then pub_invoke=1; fi

  if [ -z "$ALLOWED_HOSTS_IN" ]; then
    if [ "$url_there" -eq 1 ]; then
      die "기존 함수는 커스텀 허용 호스트를 쓰고 있습니다. 옵션 없이 재배포하면 허용 호스트가 Function URL 호스트로 덮어써집니다. --allowed-hosts(또는 LAMBDA_PILOT_ALLOWED_HOSTS)로 입력 값을 함께 주세요. 아무것도 바꾸지 않았습니다."
    fi
    die "기존 함수는 커스텀 허용 호스트를 쓰고 있습니다. 옵션 없이 재배포하면 공개 Function URL과 공개 호출 권한이 새로 생기고 허용 호스트가 바뀝니다. --allowed-hosts(또는 LAMBDA_PILOT_ALLOWED_HOSTS)와 --no-function-url을 함께 주세요. 아무것도 바꾸지 않았습니다."
  fi
  if [ "$url_there" -eq 0 ]; then
    die "--allowed-hosts만 주면 공개 Function URL과 공개 호출 권한이 새로 생깁니다. URL을 만들지 않으려면 --no-function-url을 함께 주세요. 아무것도 바꾸지 않았습니다."
  fi
  if [ "$pub_url" -ne 1 ] || [ "$pub_invoke" -ne 1 ]; then
    die "공개 Function URL은 있지만 공개 호출 권한이 전부 또는 일부 없습니다. --allowed-hosts만 주면 없던 공개 호출 권한이 새로 생깁니다. 공개 URL을 delete-url로 정리한 뒤 --no-function-url과 --allowed-hosts를 함께 주세요. 아무것도 바꾸지 않았습니다."
  fi
}

ensure_url() {
  if ! url_exists; then
    aws_cli lambda create-function-url-config --function-name "$NAME" --auth-type NONE >/dev/null
    record "Function URL"
  fi
  local url
  url="$(aws_probe aws_cli lambda get-function-url-config --function-name "$NAME" --query FunctionUrl --output text)" \
    || die "Function URL을 읽지 못했습니다."
  url="${url#https://}"
  url="${url%/}"
  case "$url" in
    ""|*[!a-z0-9.-]*) die "Function URL 호스트 형식을 확인하지 못했습니다." ;;
  esac
  mask_host "$url"
  URL_HOST="$url"
}

# 공개 호출 권한 1개를 추가한다. 이미 있으면(ResourceConflictException) 그대로 둔다.
add_permission_once() {
  local sid="$1" out
  shift
  if out="$(aws_cli lambda add-permission --function-name "$NAME" --statement-id "$sid" "$@" 2>&1)"; then
    record "공개 호출 권한 $sid"
  else
    case "$out" in
      *ResourceConflictException*) ;;
      *) printf '%s\n' "$out" >&2; die "공개 호출 권한 추가 실패 ($sid)" ;;
    esac
  fi
}

ensure_url_permission() {
  add_permission_once "$PERMISSION_SID" --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE
  add_permission_once "$PERMISSION_SID_INVOKE" --action lambda:InvokeFunction --principal '*' --invoked-via-function-url
}

# 권한 1개를 지운다. 없으면(ResourceNotFound) 건너뛰고, 그 밖의 오류는 중단한다.
remove_permission_if_any() {
  local sid="$1" rc=0
  aws_probe aws_cli lambda remove-permission --function-name "$NAME" --statement-id "$sid" >/dev/null || rc=$?
  case "$rc" in
    0) log "공개 호출 권한 삭제: $sid" ;;
    3) log "공개 호출 권한 없음: $sid (건너뜀)" ;;
    *) exit "$rc" ;;
  esac
}

# 메일 형식을 리소스를 만들기 전에 검사한다 (시작 직후 validate_common에서 호출).
validate_email() {
  local re='^[^[:space:]"@]+@[^[:space:]"@]+\.[^[:space:]"@]+$'
  [[ "$1" =~ $re ]] || die "--budget-email 형식이 올바르지 않습니다."
}

write_budget() {
  local budget_name="$1" limit="$2"
  local budget_file="$TMP_DIR/budget-$budget_name.json" notif_file="$TMP_DIR/notif-$budget_name.json"
  (
    umask 077
    printf '{"BudgetName":"%s","BudgetLimit":{"Amount":"%s","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST","CostFilters":{"TagKeyValue":["user:Project$%s"]}}' \
      "$budget_name" "$limit" "$TAG_PROJECT" > "$budget_file"
    printf '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"%s"}]}]' \
      "$BUDGET_EMAIL" > "$notif_file"
  )
  if budget_exists "$budget_name"; then
    assert_budget_owned "$budget_name"
    aws_budgets update-budget --account-id "$ACCOUNT" --new-budget "file://$budget_file" >/dev/null
    log "Budgets 갱신: $budget_name (구독자 이메일은 바뀌지 않는다)"
  else
    aws_budgets create-budget --account-id "$ACCOUNT" --budget "file://$budget_file" \
      --notifications-with-subscribers "file://$notif_file" >/dev/null
    record "Budgets $budget_name"
  fi
}

ensure_budgets() {
  if [ -z "$BUDGET_EMAIL" ]; then
    warn "--budget-email이 없어 Budgets 비용 알림을 만들지 않았다. 지금 배포는 비용 알림 없이 돌아간다."
    return 0
  fi
  write_budget "$BUDGET_LOW_NAME" "$BUDGET_LOW_USD"
  write_budget "$BUDGET_HIGH_NAME" "$BUDGET_HIGH_USD"
  warn "Budgets 태그 필터는 비용 할당 태그 'Project' 활성화가 있어야 동작한다 (Billing 콘솔에서 켜야 하고 반영까지 최대 24시간)."
}

print_deploy_summary() {
  local arn conc
  arn="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" --query FunctionArn --output text)" \
    || die "함수 ARN을 읽지 못했습니다."
  conc="$(read_concurrency)"
  log "배포 결과 (리전 $REGION)"
  log "  함수 ARN: $arn"
  if [ -n "$URL_HOST" ]; then
    log "  Function URL: https://$URL_HOST/"
  else
    log "  Function URL: 없음 (--no-function-url)"
  fi
  log "  동시 실행 상한(reserved): $conc"
  log "  토큰: 출력하지 않는다. 로컬 파일은 fetch-token으로 만든다."
  log "  배포 SHA: src=$DEPLOY_SHA"
  log "  주의: deploy는 동시 실행 값을 바꾸지 않는다. 정지(stop) 상태면 시작 전에 중단한다 (resume으로 해제)."
}

cmd_deploy() {
  check_account
  require_cmd aws zip npm node openssl git tar
  DEPLOY_SHA="$(deploy_source_sha)"
  check_package_inputs_clean
  validate_allowed_hosts_input
  validate_url_mode
  # OAuth 설정은 소유 확인 전에 정한다. TF 소유 로그 그룹 인정 여부가 OAuth 모드에 달려 있다 (RPL-446). 읽기만 한다.
  local oauth_exists=0
  if function_exists; then oauth_exists=1; fi
  # 동시 실행 옵션은 최초 생성과 resume에만 있다. 재배포에 주면 조용히 무시하지 않고 거부한다.
  if [ "$oauth_exists" -eq 1 ] && [ "$CONC_EXPLICIT" -eq 1 ]; then
    die "기존 함수의 재배포에는 --reserved-concurrency를 줄 수 없습니다. 동시 실행 값은 resume으로만 정합니다. 아무것도 바꾸지 않았습니다."
  fi
  # 시범 함수가 아닌 함수를 새로 만들 때는 값을 직접 지정해야 한다(공개 함수는 5). 쓰기 전에 중단한다.
  if [ "$oauth_exists" -eq 0 ] && [ "$NAME" != "$PILOT_DEFAULT_NAME" ] && [ "$CONC_EXPLICIT" -eq 0 ]; then
    die "시범 함수가 아닌 함수를 새로 만들려면 --reserved-concurrency를 지정하세요(공개 함수는 5). 아무것도 바꾸지 않았습니다."
  fi
  resolve_oauth_env "$oauth_exists"
  resolve_document_env "$oauth_exists"
  preflight_deploy_ownership
  preflight_url_mode
  preflight_redeploy_exposure "$oauth_exists"
  if function_exists; then guard_not_stopped; fi
  # 공개 베타 설정은 쓰기 전에 정한다(빈 허용 목록 거부 포함). 함수 존재 여부는 읽기만 한다.
  local know_exists=0
  if function_exists; then know_exists=1; fi
  resolve_knowledge_env "$know_exists"
  build_package
  smoke_check_package
  WROTE_ANY=1   # 역할·로그 그룹 쓰기가 시작된다. 이후 실패 문구는 "갱신됐을 수 있다"를 쓴다.
  ensure_role
  ensure_log_group

  # 토큰: 함수가 이미 있으면 기존 값을 그대로 쓴다. 없을 때만 새로 만든다 (재배포로 토큰이 바뀌지 않게).
  local exists=0 cur_host=""
  if function_exists; then
    exists=1
    TOKEN="$(existing_var REMOTE_HARNESS_PILOT_TOKEN)"
    CUR_HOSTS="$(existing_var REMOTE_HARNESS_ALLOWED_HOSTS)"
    cur_host="$CUR_HOSTS"
  fi
  if [ -z "$TOKEN" ]; then
    TOKEN="$(openssl rand -hex 32)"
    log "새 토큰을 만들었다 (값은 출력하지 않는다)"
  fi

  resolve_github_token "$exists"
  # 시작 시점 허용 호스트: 입력이 있으면 그 값, 없으면 함수에 있던 값. URL 모드에서 입력이 없으면 아래에서 URL 호스트로 맞춘다.
  if [ -n "$ALLOWED_HOSTS_IN" ]; then CUR_HOSTS="$ALLOWED_HOSTS_IN"; fi
  write_env_file "$CUR_HOSTS"
  if [ "$exists" -eq 1 ]; then
    # 코드 업로드 직전 한 번 더 확인한다. 시작 확인 뒤 정지가 들어온 경쟁 구간을 줄인다.
    guard_not_stopped
    update_function
  else
    create_function
    # 최초 생성 분기에서만 동시 실행 초기값을 둔다. 기존 함수의 동시 실행 값은 건드리지 않는다.
    set_concurrency "$RESERVED_CONCURRENCY"
    record "동시 실행 상한 $RESERVED_CONCURRENCY"
  fi

  if [ "$NO_FUNCTION_URL" -eq 1 ]; then
    log "Function URL 생략 (--no-function-url): 공개 호출 URL·권한을 만들지 않는다"
  else
    ensure_url
    ensure_url_permission
    # 입력이 없을 때만 Function URL 호스트를 허용 목록으로 맞춘다. 입력이 있으면 그 값을 그대로 쓴다 (RPL-446).
    # 허용 목록이 비어 있는 동안 핸들러는 고정 500을 낸다 (fail closed).
    if [ -z "$ALLOWED_HOSTS_IN" ] && [ "$URL_HOST" != "$CUR_HOSTS" ]; then
      write_env_file "$URL_HOST"
      apply_config
      CUR_HOSTS="$URL_HOST"
    fi
  fi

  ensure_budgets
  verify_deploy_sha
  # 상태 역전 방지: 코드·설정 갱신 뒤 다시 읽는다. 배포 중 정지가 들어왔으면 0을 그대로 두고 중단한다.
  local end_conc
  end_conc="$(read_concurrency_strict)"
  if [ "$end_conc" = "0" ]; then
    die_safe "배포 중 정지가 들어왔다. 동시 실행 0을 그대로 둔다 (deploy는 정지를 풀지 않는다). 해제하려면 resume을 명시적으로 실행하라."
  fi
  print_deploy_summary
}

# 배포 전 설정 검사 (RPL-545). AWS 읽기만 하고 아무것도 쓰지 않는다.
cmd_check_config() {
  check_account
  validate_allowed_hosts_input
  validate_url_mode
  local exists=0
  if function_exists; then exists=1; fi
  resolve_oauth_env "$exists"
  resolve_document_env "$exists"
  preflight_deploy_ownership
  preflight_url_mode
  preflight_redeploy_exposure "$exists"
  if [ "$OAUTH_ON" -eq 1 ]; then
    log "설정 검사 통과 (AWS 쓰기 없음): OAuth MCP 켬, 실행 역할 지정, 함수 $NAME (리전 $REGION)"
  else
    log "설정 검사 통과 (AWS 쓰기 없음): OAuth MCP 끔"
  fi
}

cmd_status() {
  check_account
  local cfg conc tok hosts retention b
  if function_exists; then
    cfg="$(aws_probe aws_cli lambda get-function-configuration --function-name "$NAME" \
      --query '[State,LastUpdateStatus,Runtime,Architectures[0],MemorySize,Timeout,Handler]' --output text)" \
      || die "함수 설정을 읽지 못했습니다."
    log "함수: $NAME (리전 $REGION)"
    log "  상태·갱신 상태·런타임·아키텍처·메모리·timeout·핸들러: $cfg"
    if function_owned; then log "  소유 태그: 일치"; else log "  소유 태그: 불일치 (이 스크립트 소유가 아님)"; fi
    tok="$(existing_var REMOTE_HARNESS_PILOT_TOKEN)"
    if [ -n "$tok" ]; then log "  토큰: 설정됨 (값은 가린다)"; else log "  토큰: 없음"; fi
    hosts="$(existing_var REMOTE_HARNESS_ALLOWED_HOSTS)"
    mask_host "$hosts"
    log "  허용 호스트: ${hosts:-없음}"
    conc="$(read_concurrency)"
    log "  동시 실행 상한(reserved): $conc"
  else
    log "함수: 없음 ($NAME, 리전 $REGION). 리전이 맞는지 확인하세요."
  fi
  if url_exists; then
    local url_now
    url_now="$(aws_probe aws_cli lambda get-function-url-config --function-name "$NAME" --query FunctionUrl --output text)" \
      || die "Function URL을 읽지 못했습니다."
    local url_h="${url_now#https://}"
    mask_host "${url_h%/}"
    log "Function URL: $url_now"
  else
    log "Function URL: 없음"
  fi
  if log_group_exists; then
    retention="$(aws_probe aws_cli logs describe-log-groups --log-group-name-prefix "$LOG_GROUP" \
      --query "logGroups[?logGroupName=='$LOG_GROUP'].retentionInDays" --output text)" \
      || die "로그 보관 기간을 읽지 못했습니다."
    log "로그 보관 기간(일): $retention"
  else
    log "로그 그룹: 없음"
  fi
  if role_exists; then log "실행 역할 $ROLE: 있음"; else log "실행 역할 $ROLE: 없음"; fi
  for b in "$BUDGET_LOW_NAME" "$BUDGET_HIGH_NAME"; do
    if budget_exists "$b"; then log "Budgets $b: 있음"; else log "Budgets $b: 없음"; fi
  done
}

cmd_stop() {
  check_account
  function_exists || die "리전 $REGION에 함수 $NAME이(가) 없습니다. 리전을 확인하세요."
  assert_function_owned
  set_concurrency 0
  local conc
  conc="$(read_concurrency)"
  [ "$conc" = "0" ] || die "정지가 반영되지 않았습니다 (동시 실행 값: $conc)."
  log "긴급 정지 완료: 동시 실행 0. 새 요청은 Lambda 단계에서 거부된다 (함수·URL·토큰은 그대로다)."
}

cmd_resume() {
  check_account
  function_exists || die "리전 $REGION에 함수 $NAME이(가) 없습니다. 리전을 확인하세요."
  assert_function_owned
  # 시범 함수가 아니면 값을 직접 지정해야 한다. 옵션이 없으면 쓰기 전에 중단한다.
  if [ "$CONC_EXPLICIT" -eq 0 ] && [ "$NAME" != "$PILOT_DEFAULT_NAME" ]; then
    die "시범 함수가 아닌 함수는 resume에 --reserved-concurrency를 지정해야 합니다(공개 함수는 5). 아무것도 바꾸지 않았습니다."
  fi
  set_concurrency "$RESERVED_CONCURRENCY"
  local conc
  conc="$(read_concurrency)"
  [ "$conc" = "$RESERVED_CONCURRENCY" ] || die "정지 해제가 반영되지 않았습니다 (동시 실행 값: $conc)."
  log "정지 해제 완료: 동시 실행 $RESERVED_CONCURRENCY"
}

# URL과 공개 권한 2개를 지운다. 호출 전에 함수 존재와 소유를 확인해야 한다.
delete_url() {
  if url_exists; then
    aws_cli lambda delete-function-url-config --function-name "$NAME" >/dev/null
    log "Function URL 삭제"
  else
    log "Function URL 없음 (건너뜀)"
  fi
  remove_permission_if_any "$PERMISSION_SID"
  remove_permission_if_any "$PERMISSION_SID_INVOKE"
  if url_exists; then die "Function URL 삭제 후에도 남아 있습니다."; fi
}

cmd_delete_url() {
  check_account
  function_exists || die "리전 $REGION에 함수 $NAME이(가) 없습니다. 리전을 확인하세요. 아무것도 지우지 않았습니다."
  assert_function_owned
  delete_url
  log "URL 삭제 완료. 함수와 토큰은 남아 있다 (완전 삭제는 destroy)."
}

confirm_destroy() {
  local expected="DESTROY $NAME $REGION" answer=""
  if [ "$ASSUME_YES" -eq 1 ]; then return 0; fi
  log "destroy는 함수·URL·로그 그룹(로그 포함)·실행 역할·Budgets를 지운다. 되돌릴 수 없다."
  log "계속하려면 다음 문구를 정확히 입력하세요: $expected"
  read -r answer || true
  [ "$answer" = "$expected" ] || die "확인 문구가 맞지 않아 중단했다. 아무것도 지우지 않았다."
}

cmd_destroy() {
  check_account
  function_exists || die "리전 $REGION에 함수 $NAME이(가) 없습니다. 리전을 확인하세요. 아무것도 지우지 않았습니다."
  confirm_destroy
  # 지우기 전에 소유를 전부 확인한다. 일부만 지워진 상태를 막는다.
  assert_function_owned
  if [ "$EXTERNAL_ROLE" -eq 0 ] && role_exists; then assert_role_owned; fi
  if log_group_exists; then assert_log_group_owned; fi
  local b
  for b in "$BUDGET_LOW_NAME" "$BUDGET_HIGH_NAME"; do
    if budget_exists "$b"; then assert_budget_owned "$b"; fi
  done

  delete_url
  aws_cli lambda delete-function --function-name "$NAME" >/dev/null
  if function_exists; then die "함수 삭제 후에도 남아 있습니다. 역할·로그 그룹·Budgets는 건드리지 않았습니다."; fi
  log "함수 삭제 확인 (조회 시 없음)"

  # 전역에 가까운 리소스(역할·Budgets)는 함수 삭제를 확인한 뒤에만 지운다.
  if log_group_exists; then
    aws_cli logs delete-log-group --log-group-name "$LOG_GROUP"
    log "로그 그룹 삭제"
  fi
  if [ "$EXTERNAL_ROLE" -eq 1 ]; then
    log "지정한 실행 역할 $ROLE 은(는) 이 명령이 지우지 않는다 (--role-arn). 필요하면 역할 소유자가 직접 지운다."
  elif role_exists; then
    local cfn_stack
    cfn_stack="$(role_cfn_stack)"
    if [ -n "$cfn_stack" ]; then
      log "실행 역할 $ROLE 은(는) CloudFormation 스택 $cfn_stack 이(가) 관리하므로 지우지 않는다. 지우려면 그 스택을 삭제하세요."
    else
      local policies
      policies="$(aws_cli iam list-role-policies --role-name "$ROLE" --query PolicyNames --output text)"
      case "$policies" in
        *logs-write*) aws_cli iam delete-role-policy --role-name "$ROLE" --policy-name logs-write ;;
      esac
      aws_cli iam delete-role --role-name "$ROLE"
      if role_exists; then die "역할 삭제 후에도 남아 있습니다."; fi
      log "실행 역할 삭제"
    fi
  fi
  for b in "$BUDGET_LOW_NAME" "$BUDGET_HIGH_NAME"; do
    if budget_exists "$b"; then
      aws_budgets delete-budget --account-id "$ACCOUNT" --budget-name "$b"
      if budget_exists "$b"; then die "Budgets 삭제 후에도 남아 있습니다: $b"; fi
      log "Budgets 삭제: $b"
    fi
  done
  log "destroy 완료 (리전 $REGION). status로 남은 것이 없는지 확인하세요."
}

cmd_fetch_token() {
  check_account
  function_exists || die "리전 $REGION에 함수 $NAME이(가) 없습니다. 먼저 deploy를 실행하세요."
  assert_function_owned
  local token dir
  token="$(existing_var REMOTE_HARNESS_PILOT_TOKEN)"
  [ -n "$token" ] || die "함수에 토큰이 없습니다. deploy를 실행하세요."
  dir="$(dirname "$TOKEN_FILE")"
  if [ ! -d "$dir" ]; then
    mkdir -p "$dir"
    chmod 700 "$dir"
  fi
  TOKEN_TMP="$dir/.pilot-token.$$"
  (
    umask 077
    printf '%s' "$token" > "$TOKEN_TMP"
  )
  mv -f "$TOKEN_TMP" "$TOKEN_FILE"
  TOKEN_TMP=""
  log "토큰 파일을 썼다: $TOKEN_FILE (권한 600, 값은 출력하지 않는다)"
}

need_value() {
  [ $# -ge 2 ] || die "$1 옵션에 값이 필요합니다."
}

parse_options() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --account) need_value "$@"; ACCOUNT="$2"; shift 2 ;;
      --region) need_value "$@"; REGION="$2"; shift 2 ;;
      --profile) need_value "$@"; PROFILE="$2"; shift 2 ;;
      --name) need_value "$@"; NAME="$2"; NAME_EXPLICIT=1; shift 2 ;;
      --budget-email) need_value "$@"; BUDGET_EMAIL="$2"; shift 2 ;;
      --budget-low) need_value "$@"; BUDGET_LOW_USD="$2"; shift 2 ;;
      --budget-high) need_value "$@"; BUDGET_HIGH_USD="$2"; shift 2 ;;
      --token-file) need_value "$@"; TOKEN_FILE="$2"; shift 2 ;;
      --role-arn) need_value "$@"; EXTERNAL_ROLE_ARN="$2"; shift 2 ;;
      --skip-role-write) SKIP_ROLE_WRITE=1; shift ;;
      --no-function-url) NO_FUNCTION_URL=1; shift ;;
      --allowed-hosts) need_value "$@"; ALLOWED_HOSTS_IN="$2"; shift 2 ;;
      --document-notice-date) need_value "$@"; DOCUMENT_NOTICE_DATE="$2"; shift 2 ;;
      --reserved-concurrency) need_value "$@"; RESERVED_CONCURRENCY_IN="$2"; CONC_EXPLICIT=1; shift 2 ;;
      --yes) ASSUME_YES=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "알 수 없는 옵션입니다 (값은 출력하지 않는다). 사용법은 -h로 확인하세요." ;;
    esac
  done
}

# AWS를 부르기 전에 입력을 검사한다.
validate_common() {
  [[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] || die "--account(또는 LAMBDA_PILOT_ACCOUNT)는 12자리 계정 ID여야 합니다."
  [[ "$REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]$ ]] || die "리전 형식이 올바르지 않습니다: $REGION"
  [[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,39}$ ]] || die "--name은 영문·숫자·하이픈 40자 이내여야 합니다."
  [[ "$BUDGET_LOW_USD" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "--budget-low는 금액(숫자)이어야 합니다."
  [[ "$BUDGET_HIGH_USD" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "--budget-high는 금액(숫자)이어야 합니다."
  # 값이 있을 때만 형식을 본다(영숫자·밑줄, 예: fine-grained PAT). 값은 오류 문구에 넣지 않는다.
  if [ -n "${OHMYAI_GITHUB_TOKEN:-}" ] && ! [[ "$OHMYAI_GITHUB_TOKEN" =~ ^[A-Za-z0-9_]+$ ]]; then
    die "OHMYAI_GITHUB_TOKEN 형식이 올바르지 않습니다(영숫자·밑줄만). 값은 출력하지 않았습니다."
  fi
  if [ -n "$BUDGET_EMAIL" ]; then validate_email "$BUDGET_EMAIL"; fi
  if [ "$CONC_EXPLICIT" -eq 1 ]; then
    # 1~10의 정수만 받는다. 0, 빈 값, 앞자리 0, 부호는 거부한다. 값은 오류 문구에 넣지 않는다.
    [[ "$RESERVED_CONCURRENCY_IN" =~ ^([1-9]|10)$ ]] \
      || die "--reserved-concurrency는 1에서 10 사이의 정수여야 합니다(0·빈 값·앞자리 0·부호 불가). 아무것도 바꾸지 않았습니다."
    RESERVED_CONCURRENCY="$RESERVED_CONCURRENCY_IN"
  fi
  if [ -n "$EXTERNAL_ROLE_ARN" ]; then
    [[ "$EXTERNAL_ROLE_ARN" =~ ^arn:aws:iam::([0-9]{12}):role/([A-Za-z0-9+=,.@_-]{1,64})$ ]] \
      || die "--role-arn 형식이 올바르지 않습니다 (경로 없는 역할 ARN)."
    [ "${BASH_REMATCH[1]}" = "$ACCOUNT" ] || die "--role-arn의 계정이 --account와 다릅니다. 아무 변경도 하지 않았습니다."
    EXTERNAL_ROLE=1
    ROLE="${BASH_REMATCH[2]}"
  fi
  require_cmd aws
}

# 리전을 넣은 이름. 역할과 Budgets가 리전끼리 서로 덮어쓰지 않게 한다.
set_names() {
  if [ "$EXTERNAL_ROLE" -eq 0 ]; then ROLE="$NAME-$REGION-exec"; fi
  LOG_GROUP="/aws/lambda/$NAME"
  BUDGET_LOW_NAME="$NAME-$REGION-budget-low"
  BUDGET_HIGH_NAME="$NAME-$REGION-budget-high"
  [ "${#ROLE}" -le 64 ] || die "--name이 너무 깁니다 (역할 이름 64자 제한)."
}

main() {
  COMMAND="${1:-}"
  if [ -z "$COMMAND" ] || [ "$COMMAND" = "-h" ] || [ "$COMMAND" = "--help" ]; then
    usage
    exit 0
  fi
  shift
  parse_options "$@"
  validate_common
  if [ "$CONC_EXPLICIT" -eq 1 ] && [ "$COMMAND" != deploy ] && [ "$COMMAND" != resume ]; then
    die "--reserved-concurrency는 최초 생성(deploy)과 resume에만 씁니다. 아무것도 바꾸지 않았습니다."
  fi
  set_names
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lambda-pilot.XXXXXX")"
  case "$COMMAND" in
    deploy) cmd_deploy ;;
    status) cmd_status ;;
    stop) cmd_stop ;;
    resume) cmd_resume ;;
    delete-url) cmd_delete_url ;;
    destroy) cmd_destroy ;;
    fetch-token) cmd_fetch_token ;;
    check-config) cmd_check_config ;;
    *) usage; die "알 수 없는 명령입니다." ;;
  esac
}

main "$@"
