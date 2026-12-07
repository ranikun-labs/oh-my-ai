#!/usr/bin/env bash
# 원격 하네스 시범 서버(server/)를 AWS Lambda Function URL로 배포·정지·삭제한다 (RPL-292).
#
# 사용법: server/deploy/lambda-pilot.sh <명령> --account <AWS 계정 ID 12자리> [옵션]
# 명령: deploy | status | stop | resume | delete-url | destroy | fetch-token
# 계정·리전·프로필·이름은 옵션 또는 환경변수(LAMBDA_PILOT_ACCOUNT, LAMBDA_PILOT_REGION,
# LAMBDA_PILOT_PROFILE, LAMBDA_PILOT_NAME)로 준다. 계정 ID는 저장소에 적지 않는다.
#
# 비밀 취급: 토큰은 Lambda 환경변수에만 있다. 이 스크립트는 토큰을 stdout·stderr·명령행 인자에 쓰지 않는다.
# 환경변수 값은 umask 077 임시 파일(file://)로 AWS CLI에 넘기고, 종료 시 trap으로 지운다.
# Lambda의 create/update 응답은 환경변수 값을 돌려주므로 그 출력은 버린다.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
SERVER_DIR="$REPO_DIR/server"

TAG_PROJECT="remote-harness-pilot"
RESERVED_CONCURRENCY=2     # 동시 실행 상한. 비용 상한이 아니다 (런북 참고).
LOG_RETENTION_DAYS=7
FUNCTION_TIMEOUT=10        # 초. 근거: Tech Hive 검사 Worker 시간 제한 2초 + 콜드 스타트·직렬화 여유 (런북 §13)
FUNCTION_MEMORY=256        # MB
RUNTIME="nodejs22.x"
ARCHITECTURE="arm64"
# 패키지 루트 기준. server/src/tools 가 ../../../scripts/lib 를 import하므로 zip 안에서도 같은 상대 위치를 유지한다.
HANDLER="server/src/lambda.handler"
PERMISSION_SID="pilot-public-url"
BUDGET_REGION="us-east-1"  # Budgets API 호출 리전 (실행 전 확인 필요: UNKNOWN)

# 옵션·환경 기본값
ACCOUNT="${LAMBDA_PILOT_ACCOUNT:-}"
REGION="${LAMBDA_PILOT_REGION:-ap-northeast-2}"
PROFILE="${LAMBDA_PILOT_PROFILE:-}"
NAME="${LAMBDA_PILOT_NAME:-ranikun-remote-harness-pilot}"
BUDGET_EMAIL=""
BUDGET_LOW_USD="1"
BUDGET_HIGH_USD="5"
TOKEN_FILE="${HOME}/.config/remote-harness/pilot-token"
ASSUME_YES=0

# 실행 중 상태
COMMAND=""
TMP_DIR=""
TOKEN_TMP=""
PKG_ZIP=""
ENV_FILE=""
ROLE=""
ROLE_ARN=""
LOG_GROUP=""
TOKEN=""
CUR_HOSTS=""
URL_HOST=""
CREATED_LIST=""
RETRY_SLEEP="${LAMBDA_PILOT_RETRY_SLEEP:-5}"

usage() {
  cat >&2 <<'EOF'
사용법: lambda-pilot.sh <명령> --account <AWS 계정 ID> [옵션]

명령
  deploy        배포 (여러 번 실행해도 같은 상태. 동시 실행을 2로 설정하므로 정지를 해제한다)
  status        함수·URL·동시 실행·로그 보관·Budgets 상태 (토큰 값은 가린다)
  stop          긴급 정지: 동시 실행 0 (확인 없이 바로 실행)
  resume        정지 해제: 동시 실행 2
  delete-url    Function URL과 공개 호출 권한 제거
  destroy       함수·URL·역할·로그 그룹·Budgets 삭제 (확인 문구 또는 --yes 필요)
  fetch-token   Lambda 환경변수의 토큰을 로컬 파일에 쓴다 (stdout에는 아무것도 쓰지 않는다)

옵션
  --account ID       기대 계정 (필수, 또는 LAMBDA_PILOT_ACCOUNT). 실제 계정이 다르면 중단한다.
  --region R         기본 ap-northeast-2 (또는 LAMBDA_PILOT_REGION)
  --profile P        AWS 프로필 (또는 LAMBDA_PILOT_PROFILE)
  --name N           기본 ranikun-remote-harness-pilot (또는 LAMBDA_PILOT_NAME)
  --budget-email E   Budgets 알림 수신 이메일. 없으면 Budgets 단계를 건너뛰고 경고한다.
  --budget-low USD   낮은 기준 월 예산, 기본 1
  --budget-high USD  높은 기준 월 예산, 기본 5
  --token-file P     fetch-token 저장 경로, 기본 ~/.config/remote-harness/pilot-token
  --yes              destroy 확인 문구를 생략한다
EOF
}

log() { printf '%s\n' "$*" >&2; }
warn() { printf '경고: %s\n' "$*" >&2; }
die() { printf '중단: %s\n' "$*" >&2; exit 1; }
record() { CREATED_LIST="${CREATED_LIST}  - $*"$'\n'; }

on_exit() {
  local rc=$?
  if [ -n "$TOKEN_TMP" ]; then rm -f "$TOKEN_TMP"; fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
  if [ "$rc" -ne 0 ] && [ -n "$CREATED_LIST" ]; then
    printf '이번 실행에서 만든 리소스 (다시 deploy하면 이어서 맞춰진다. 정리하려면 status 확인 후 destroy):\n%s' "$CREATED_LIST" >&2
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

check_account() {
  local actual
  actual="$(aws_cli sts get-caller-identity --query Account --output text)" \
    || die "자격 증명을 확인하지 못했습니다 (sts get-caller-identity 실패). 프로필과 로그인 상태를 확인하세요."
  if [ "$actual" != "$ACCOUNT" ]; then
    die "계정이 기대값과 다릅니다 (실제 계정: $actual). 프로필이나 --account를 확인하세요. 아무 변경도 하지 않았습니다."
  fi
  log "계정 확인: 일치 (리전 $REGION)"
}

function_exists() {
  aws_cli lambda get-function-configuration --function-name "$NAME" >/dev/null 2>&1
}

# 함수 환경변수 한 개를 읽는다. 값은 호출한 쪽 변수로만 간다. 없으면 빈 문자열.
existing_var() {
  local v
  v="$(aws_cli lambda get-function-configuration --function-name "$NAME" \
    --query "Environment.Variables.$1" --output text)"
  if [ "$v" = "None" ]; then v=""; fi
  printf '%s' "$v"
}

# 환경변수 파일(JSON)을 만든다. 토큰은 printf 내장 명령으로만 쓰고, 파일 권한은 600이다.
write_env_file() {
  local hosts="$1"
  ENV_FILE="$TMP_DIR/env.json"
  (
    umask 077
    printf '{"Variables":{"REMOTE_HARNESS_PILOT_TOKEN":"%s","REMOTE_HARNESS_ALLOWED_HOSTS":"%s"}}' \
      "$TOKEN" "$hosts" > "$ENV_FILE"
  )
}

build_package() {
  local stage="$TMP_DIR/stage"
  PKG_ZIP="$TMP_DIR/lambda.zip"
  mkdir -p "$stage/server" "$stage/scripts"
  cp -R "$SERVER_DIR/src" "$stage/server/src"
  cp "$SERVER_DIR/package.json" "$SERVER_DIR/package-lock.json" "$stage/server/"
  # server/src/tools 는 ../../../scripts/lib 를 import한다. 같은 상대 위치로 함께 넣는다.
  cp -R "$REPO_DIR/scripts/lib" "$stage/scripts/lib"
  # 도구 계약 스키마는 런타임에 ../../../contracts 로 읽는다. 없으면 도구 호출이 모두 500이 된다.
  mkdir -p "$stage/contracts"
  cp "$REPO_DIR/contracts/model-policy.schema.json" "$REPO_DIR/contracts/tech-hive-check.schema.json" "$stage/contracts/"
  ( cd "$stage/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >&2 )
  ( cd "$stage" && zip -qr -X "$PKG_ZIP" server scripts contracts )
  log "패키지 생성 완료 (운영 의존성만 포함)"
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
const handler = createLambdaHandler({
  REMOTE_HARNESS_PILOT_TOKEN: tok,
  REMOTE_HARNESS_ALLOWED_HOSTS: "smoke.example.invalid",
  XDG_CONFIG_HOME: "/nonexistent-smoke",
});
const post = (body) => handler({
  rawPath: "/mcp", rawQueryString: "", isBase64Encoded: false,
  headers: { host: "smoke.example.invalid", authorization: "Bearer " + tok,
    "content-type": "application/json", accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18" },
  requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
  body: JSON.stringify(body),
});
const list = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const check = await post({ jsonrpc: "2.0", id: 2, method: "tools/call",
  params: { name: "tech_hive_check_draft", arguments: { draft: "점검 초안" } } });
const policy = await post({ jsonrpc: "2.0", id: 3, method: "tools/call",
  params: { name: "model_policy", arguments: {} } });
const ok = list.statusCode === 200 && check.statusCode === 200 && check.body.includes("verdict")
  && !check.body.includes('"isError":true') && policy.statusCode === 200;
if (!ok) {
  console.error("smoke failed: " + [list.statusCode, check.statusCode, policy.statusCode].join(" "));
  process.exit(1);
}
SMOKE_JS
  if ! ( cd "$stage" && SMOKE_TOKEN="$smoke_token" SMOKE_LAMBDA_URL="file://$stage/server/src/lambda.mjs" node "$smoke_file" >&2 ); then
    die "패키지 실행 점검 실패. 모듈이나 계약 파일이 빠졌을 수 있어 배포를 중단했습니다."
  fi
  log "패키지 실행 점검 통과 (tools/list, tech_hive_check_draft, model_policy)"
}

ensure_role() {
  local trust="$TMP_DIR/trust.json" policy="$TMP_DIR/role-policy.json"
  ROLE="$NAME-exec"
  LOG_GROUP="/aws/lambda/$NAME"
  cat > "$trust" <<'EOF'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}
EOF
  cat > "$policy" <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["logs:CreateLogStream","logs:PutLogEvents"],"Resource":"arn:aws:logs:$REGION:$ACCOUNT:log-group:$LOG_GROUP:*"}]}
EOF
  if aws_cli iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
    log "실행 역할 존재: $ROLE"
  else
    aws_cli iam create-role --role-name "$ROLE" --assume-role-policy-document "file://$trust" \
      --tags "Key=Project,Value=$TAG_PROJECT" "Key=ManagedBy,Value=script" >/dev/null
    record "IAM 역할 $ROLE"
  fi
  # 인라인 정책은 덮어쓰기라서 여러 번 실행해도 같은 결과다. 권한은 이 로그 그룹으로 한정한다.
  aws_cli iam put-role-policy --role-name "$ROLE" --policy-name logs-write \
    --policy-document "file://$policy" >/dev/null
  ROLE_ARN="$(aws_cli iam get-role --role-name "$ROLE" --query Role.Arn --output text)"
}

ensure_log_group() {
  local found
  found="$(aws_cli logs describe-log-groups --log-group-name-prefix "$LOG_GROUP" \
    --query "logGroups[?logGroupName=='$LOG_GROUP'].logGroupName" --output text)"
  if [ -z "$found" ] || [ "$found" = "None" ]; then
    aws_cli logs create-log-group --log-group-name "$LOG_GROUP" \
      --tags "Project=$TAG_PROJECT,ManagedBy=script"
    record "로그 그룹 $LOG_GROUP"
  fi
  aws_cli logs put-retention-policy --log-group-name "$LOG_GROUP" --retention-in-days "$LOG_RETENTION_DAYS"
}

# 함수 설정(환경변수 포함)을 맞춘다. ENV_FILE을 먼저 써 둬야 한다.
apply_config() {
  aws_cli lambda update-function-configuration --function-name "$NAME" \
    --role "$ROLE_ARN" --runtime "$RUNTIME" --handler "$HANDLER" \
    --memory-size "$FUNCTION_MEMORY" --timeout "$FUNCTION_TIMEOUT" \
    --environment "file://$ENV_FILE" >/dev/null
  aws_cli lambda wait function-updated --function-name "$NAME"
}

create_function() {
  local err="$TMP_DIR/create-err.txt" attempt=1 max=6
  # 새 역할은 Lambda가 맡을 수 있을 때까지 잠시 걸린다. 그 오류만 재시도한다.
  while ! aws_cli lambda create-function --function-name "$NAME" \
      --role "$ROLE_ARN" --runtime "$RUNTIME" --handler "$HANDLER" \
      --architectures "$ARCHITECTURE" --memory-size "$FUNCTION_MEMORY" --timeout "$FUNCTION_TIMEOUT" \
      --zip-file "fileb://$PKG_ZIP" --environment "file://$ENV_FILE" \
      --tags "Project=$TAG_PROJECT,ManagedBy=script" >/dev/null 2>"$err"; do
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
}

update_function() {
  aws_cli lambda update-function-code --function-name "$NAME" --zip-file "fileb://$PKG_ZIP" >/dev/null
  aws_cli lambda wait function-updated --function-name "$NAME"
  apply_config
}

set_concurrency() {
  aws_cli lambda put-function-concurrency --function-name "$NAME" \
    --reserved-concurrent-executions "$1" >/dev/null
}

read_concurrency() {
  aws_cli lambda get-function-concurrency --function-name "$NAME" \
    --query ReservedConcurrentExecutions --output text
}

ensure_url() {
  if ! aws_cli lambda get-function-url-config --function-name "$NAME" >/dev/null 2>&1; then
    aws_cli lambda create-function-url-config --function-name "$NAME" --auth-type NONE >/dev/null
    record "Function URL"
  fi
  local url
  url="$(aws_cli lambda get-function-url-config --function-name "$NAME" --query FunctionUrl --output text)"
  url="${url#https://}"
  url="${url%/}"
  case "$url" in
    ""|*[!a-z0-9.-]*) die "Function URL 호스트 형식을 확인하지 못했습니다." ;;
  esac
  URL_HOST="$url"
}

ensure_url_permission() {
  local out
  if out="$(aws_cli lambda add-permission --function-name "$NAME" --statement-id "$PERMISSION_SID" \
      --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE 2>&1)"; then
    record "공개 호출 권한 ($PERMISSION_SID)"
  else
    case "$out" in
      *ResourceConflictException*) ;; # 이미 있음
      *) printf '%s\n' "$out" >&2; die "공개 호출 권한 추가 실패" ;;
    esac
  fi
}

validate_email() {
  case "$1" in
    *" "*|*@*.*) ;;
    *) die "--budget-email 형식이 올바르지 않습니다." ;;
  esac
  case "$1" in
    *@) die "--budget-email 형식이 올바르지 않습니다." ;;
  esac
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
  if aws_budgets describe-budget --account-id "$ACCOUNT" --budget-name "$budget_name" >/dev/null 2>&1; then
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
  write_budget "$NAME-budget-low" "$BUDGET_LOW_USD"
  write_budget "$NAME-budget-high" "$BUDGET_HIGH_USD"
  warn "Budgets 태그 필터는 비용 할당 태그 'Project' 활성화가 있어야 동작한다 (Billing 콘솔에서 켜야 하고 반영까지 최대 24시간)."
}

print_deploy_summary() {
  local arn conc
  arn="$(aws_cli lambda get-function-configuration --function-name "$NAME" --query FunctionArn --output text)"
  conc="$(read_concurrency)"
  log "배포 결과"
  log "  함수 ARN: $arn"
  log "  Function URL: https://$URL_HOST/"
  log "  동시 실행 상한(reserved): $conc"
  log "  토큰: 출력하지 않는다. 로컬 파일은 fetch-token으로 만든다."
  log "  주의: deploy는 동시 실행을 2로 맞추므로, 정지(stop) 상태였다면 이 실행으로 풀린다."
}

cmd_deploy() {
  check_account
  require_cmd aws zip npm node openssl
  if [ -n "$BUDGET_EMAIL" ]; then validate_email "$BUDGET_EMAIL"; fi
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lambda-pilot.XXXXXX")"

  build_package
  smoke_check_package
  ensure_role
  ensure_log_group

  # 토큰: 함수가 이미 있으면 기존 값을 그대로 쓴다. 없을 때만 새로 만든다 (재배포로 토큰이 바뀌지 않게).
  local exists=0 cur_host=""
  if function_exists; then
    exists=1
    TOKEN="$(existing_var REMOTE_HARNESS_PILOT_TOKEN)"
    CUR_HOSTS="$(existing_var REMOTE_HARNESS_ALLOWED_HOSTS)"
  fi
  if [ -z "$TOKEN" ]; then
    TOKEN="$(openssl rand -hex 32)"
    log "새 토큰을 만들었다 (값은 출력하지 않는다)"
  fi
  if [ "$exists" -eq 1 ]; then
    cur_host="$CUR_HOSTS"
  fi

  write_env_file "$cur_host"
  if [ "$exists" -eq 1 ]; then
    update_function
  else
    create_function
  fi
  set_concurrency "$RESERVED_CONCURRENCY"
  record "동시 실행 상한 $RESERVED_CONCURRENCY"

  ensure_url
  ensure_url_permission

  # URL 호스트가 허용 목록과 다르면 맞춘다. 허용 목록이 비어 있는 동안 핸들러는 고정 500을 낸다 (fail closed).
  if [ "$URL_HOST" != "$CUR_HOSTS" ]; then
    write_env_file "$URL_HOST"
    apply_config
    CUR_HOSTS="$URL_HOST"
  fi

  ensure_budgets
  print_deploy_summary
}

cmd_status() {
  check_account
  local cfg conc url tok hosts retention budget
  cfg="$(aws_cli lambda get-function-configuration --function-name "$NAME" \
    --query '[State,LastUpdateStatus,Runtime,Architectures[0],MemorySize,Timeout,Handler]' --output text 2>/dev/null || true)"
  if [ -z "$cfg" ] || [ "$cfg" = "None" ]; then
    log "함수: 없음 ($NAME)"
  else
    log "함수: $NAME"
    log "  상태·갱신 상태·런타임·아키텍처·메모리·timeout·핸들러: $cfg"
    tok="$(existing_var REMOTE_HARNESS_PILOT_TOKEN)"
    if [ -n "$tok" ]; then log "  토큰: 설정됨 (값은 가린다)"; else log "  토큰: 없음"; fi
    hosts="$(existing_var REMOTE_HARNESS_ALLOWED_HOSTS)"
    log "  허용 호스트: ${hosts:-없음}"
    conc="$(read_concurrency 2>/dev/null || echo "조회 실패")"
    log "  동시 실행 상한(reserved): ${conc:-없음}"
  fi
  url="$(aws_cli lambda get-function-url-config --function-name "$NAME" --query FunctionUrl --output text 2>/dev/null || true)"
  log "Function URL: ${url:-없음}"
  retention="$(aws_cli logs describe-log-groups --log-group-name-prefix "/aws/lambda/$NAME" \
    --query "logGroups[?logGroupName=='/aws/lambda/$NAME'].retentionInDays" --output text 2>/dev/null || true)"
  log "로그 보관 기간(일): ${retention:-없음}"
  for budget in "$NAME-budget-low" "$NAME-budget-high"; do
    if aws_budgets describe-budget --account-id "$ACCOUNT" --budget-name "$budget" >/dev/null 2>&1; then
      log "Budgets $budget: 있음"
    else
      log "Budgets $budget: 없음"
    fi
  done
}

cmd_stop() {
  check_account
  function_exists || die "함수가 없습니다: $NAME"
  set_concurrency 0
  local conc
  conc="$(read_concurrency)"
  [ "$conc" = "0" ] || die "정지가 반영되지 않았습니다 (동시 실행 값: $conc)."
  log "긴급 정지 완료: 동시 실행 0. 새 요청은 Lambda 단계에서 거부된다 (함수·URL·토큰은 그대로다)."
}

cmd_resume() {
  check_account
  function_exists || die "함수가 없습니다: $NAME"
  set_concurrency "$RESERVED_CONCURRENCY"
  local conc
  conc="$(read_concurrency)"
  [ "$conc" = "$RESERVED_CONCURRENCY" ] || die "정지 해제가 반영되지 않았습니다 (동시 실행 값: $conc)."
  log "정지 해제 완료: 동시 실행 $RESERVED_CONCURRENCY"
}

delete_url_quietly() {
  if aws_cli lambda get-function-url-config --function-name "$NAME" >/dev/null 2>&1; then
    aws_cli lambda delete-function-url-config --function-name "$NAME" >/dev/null
    log "Function URL 삭제"
  else
    log "Function URL 없음 (건너뜀)"
  fi
  if aws_cli lambda remove-permission --function-name "$NAME" --statement-id "$PERMISSION_SID" >/dev/null 2>&1; then
    log "공개 호출 권한 삭제"
  fi
}

cmd_delete_url() {
  check_account
  delete_url_quietly
  log "URL 삭제 완료. 함수와 토큰은 남아 있다 (완전 삭제는 destroy)."
}

confirm_destroy() {
  local expected="DESTROY $NAME" answer=""
  if [ "$ASSUME_YES" -eq 1 ]; then return 0; fi
  log "destroy는 함수·URL·실행 역할·로그 그룹(로그 포함)·Budgets를 지운다. 되돌릴 수 없다."
  log "계속하려면 다음 문구를 정확히 입력하세요: $expected"
  read -r answer || true
  [ "$answer" = "$expected" ] || die "확인 문구가 맞지 않아 중단했다. 아무것도 지우지 않았다."
}

cmd_destroy() {
  check_account
  confirm_destroy
  ROLE="$NAME-exec"
  LOG_GROUP="/aws/lambda/$NAME"
  delete_url_quietly
  if function_exists; then
    aws_cli lambda delete-function --function-name "$NAME" >/dev/null
    log "함수 삭제"
  else
    log "함수 없음 (건너뜀)"
  fi
  local found_group
  found_group="$(aws_cli logs describe-log-groups --log-group-name-prefix "$LOG_GROUP" \
    --query "logGroups[?logGroupName=='$LOG_GROUP'].logGroupName" --output text 2>/dev/null || true)"
  if [ -n "$found_group" ] && [ "$found_group" != "None" ]; then
    aws_cli logs delete-log-group --log-group-name "$LOG_GROUP"
    log "로그 그룹 삭제"
  fi
  if aws_cli iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
    aws_cli iam delete-role-policy --role-name "$ROLE" --policy-name logs-write >/dev/null 2>&1 || true
    aws_cli iam delete-role --role-name "$ROLE" >/dev/null
    log "실행 역할 삭제"
  fi
  local budget
  for budget in "$NAME-budget-low" "$NAME-budget-high"; do
    if aws_budgets describe-budget --account-id "$ACCOUNT" --budget-name "$budget" >/dev/null 2>&1; then
      aws_budgets delete-budget --account-id "$ACCOUNT" --budget-name "$budget"
      log "Budgets 삭제: $budget"
    fi
  done
  log "destroy 완료. status로 남은 것이 없는지 확인하세요."
}

cmd_fetch_token() {
  check_account
  function_exists || die "함수가 없습니다. 먼저 deploy를 실행하세요."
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
      --name) need_value "$@"; NAME="$2"; shift 2 ;;
      --budget-email) need_value "$@"; BUDGET_EMAIL="$2"; shift 2 ;;
      --budget-low) need_value "$@"; BUDGET_LOW_USD="$2"; shift 2 ;;
      --budget-high) need_value "$@"; BUDGET_HIGH_USD="$2"; shift 2 ;;
      --token-file) need_value "$@"; TOKEN_FILE="$2"; shift 2 ;;
      --yes) ASSUME_YES=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "알 수 없는 옵션입니다 (값은 출력하지 않는다). 사용법은 -h로 확인하세요." ;;
    esac
  done
}

validate_common() {
  [[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] || die "--account(또는 LAMBDA_PILOT_ACCOUNT)는 12자리 계정 ID여야 합니다."
  [[ "$REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]$ ]] || die "리전 형식이 올바르지 않습니다: $REGION"
  [[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,39}$ ]] || die "--name은 영문·숫자·하이픈 40자 이내여야 합니다."
  [[ "$BUDGET_LOW_USD" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "--budget-low는 금액(숫자)이어야 합니다."
  [[ "$BUDGET_HIGH_USD" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "--budget-high는 금액(숫자)이어야 합니다."
  require_cmd aws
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
  case "$COMMAND" in
    deploy) cmd_deploy ;;
    status) cmd_status ;;
    stop) cmd_stop ;;
    resume) cmd_resume ;;
    delete-url) cmd_delete_url ;;
    destroy) cmd_destroy ;;
    fetch-token) cmd_fetch_token ;;
    *) usage; die "알 수 없는 명령입니다." ;;
  esac
}

main "$@"
