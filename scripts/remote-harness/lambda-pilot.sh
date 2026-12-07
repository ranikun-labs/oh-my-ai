#!/usr/bin/env bash
# RPL-292 람다 파일럿 배포 스크립트. Owner 맥에서 직접 실행한다.
# 이 파일은 AWS에 쓰는 명령을 담고 있다. 에이전트 세션에서 실행하지 않는다 (Writer 검증은 로컬 정적 검사와 stub 테스트만).
#
# 사용법:
#   AWS_REGION=<리전> BUDGET_EMAIL=<알림 이메일> scripts/remote-harness/lambda-pilot.sh deploy
#   AWS_REGION=<리전> scripts/remote-harness/lambda-pilot.sh verify
#   AWS_REGION=<리전> scripts/remote-harness/lambda-pilot.sh stop | start
#   AWS_REGION=<리전> BUDGET_EMAIL=... scripts/remote-harness/lambda-pilot.sh destroy   (삭제 전 yes 입력)
#   AWS_REGION=<리전> scripts/remote-harness/lambda-pilot.sh rotate-token              (yes 입력)
#   scripts/remote-harness/lambda-pilot.sh package   (로컬 zip만 만든다, AWS 호출 없음)
#
# 토큰: 값은 출력하지도, 저장소에 쓰지도, 명령줄 인자로 넘기지도 않는다.
#   저장 위치 ~/.config/oh-my-ai/remote-harness-pilot.token (권한 600). 값은 JSON 임시 파일로만 AWS CLI에 넘긴다.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SERVER_DIR="$REPO_ROOT/server"

FUNCTION_NAME="${FUNCTION_NAME:-oh-my-ai-remote-harness-pilot}"
ROLE_NAME="${FUNCTION_NAME}-exec"
LOG_GROUP="/aws/lambda/${FUNCTION_NAME}"
BUDGET_1_NAME="${FUNCTION_NAME}-cost-1usd"
BUDGET_5_NAME="${FUNCTION_NAME}-cost-5usd"
TOKEN_DIR="$HOME/.config/oh-my-ai"
TOKEN_FILE="$TOKEN_DIR/remote-harness-pilot.token"
PACKAGE_PATH="${LAMBDA_PACKAGE_PATH:-$HOME/.cache/oh-my-ai/remote-harness-pilot.zip}"
# 패키지는 저장소 구조를 그대로 옮긴 형태다. server/src가 ../../../scripts/lib, ../../../contracts를 상대 경로로 읽기 때문이다.
HANDLER="server/src/lambda.handler"
RUNTIME="nodejs22.x"
CONCURRENCY=2
POLICY_ARN="arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"

WORK=""
ACCOUNT_ID=""
ROLE_ARN=""
TOKEN_VALUE=""

die() {
  echo "오류: $*" >&2
  exit 1
}

require_cmds() {
  local c
  for c in "$@"; do
    command -v "$c" >/dev/null 2>&1 || die "$c 명령이 필요합니다."
  done
}

require_region() {
  : "${AWS_REGION:?AWS_REGION을 지정하세요 (예: AWS_REGION=ap-northeast-2). 기본값은 없습니다.}"
  [[ "$AWS_REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || die "AWS_REGION 형식이 이상합니다: 리전 코드(예: ap-northeast-2)를 쓰세요."
}

check_function_name() {
  [[ "$FUNCTION_NAME" =~ ^[A-Za-z0-9_-]{1,50}$ ]] || die "FUNCTION_NAME은 영문·숫자·_·- 조합 50자 이하여야 합니다."
}

check_budget_email() {
  : "${BUDGET_EMAIL:?BUDGET_EMAIL을 지정하세요 (예산 알림을 받을 이메일)}"
  [[ "$BUDGET_EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || die "BUDGET_EMAIL 형식이 이상합니다."
}

# 모든 AWS 호출은 여기로 지나간다. Budgets는 us-east-1 엔드포인트를 쓴다 (실계정 확인은 NOT_RUN).
aws_r() { aws --region "$AWS_REGION" "$@"; }
aws_budgets() { aws --region us-east-1 "$@"; }

# 오류 메시지에서 토큰 값이 섞이면 지운 뒤 출력한다.
show_err() {
  local redact="${TOKEN_VALUE:-__no_token__}"
  sed "s/${redact}/<redacted>/g" "$WORK/err" >&2 || true
}

# 에러 파일에 있는 메시지가 "없음" 종류일 때만 참을 돌려준다.
err_has() { grep -q "$1" "$WORK/err" 2>/dev/null; }

confirm_typed_yes() {
  local prompt="$1"
  [[ -t 0 ]] || die "대화형 터미널에서만 실행할 수 있습니다. 파이프나 스크립트로 확인을 넘길 수 없습니다."
  local answer=""
  printf '%s\n> ' "$prompt"
  IFS= read -r answer || answer=""
  if [[ "$answer" != "yes" ]]; then
    echo "취소했습니다. 아무것도 바꾸지 않았습니다." >&2
    exit 1
  fi
}

load_token() {
  [[ -s "$TOKEN_FILE" ]] || die "토큰 파일이 없습니다: $TOKEN_FILE (deploy를 먼저 실행하세요)"
  TOKEN_VALUE="$(cat "$TOKEN_FILE")"
  [[ "$TOKEN_VALUE" =~ ^[0-9a-f]{64}$ ]] || die "토큰 파일 형식이 맞지 않습니다. rotate-token으로 새로 만드세요."
}

write_new_token() {
  mkdir -p "$TOKEN_DIR"
  chmod 700 "$TOKEN_DIR"
  local tmp
  tmp="$(mktemp "$TOKEN_DIR/.token.XXXXXX")"
  if ! openssl rand -hex 32 >"$tmp"; then
    rm -f "$tmp"
    die "토큰 생성에 실패했습니다."
  fi
  chmod 600 "$tmp"
  mv -f "$tmp" "$TOKEN_FILE"
  echo "토큰 파일을 만들었습니다: $TOKEN_FILE (값은 출력하지 않습니다)"
}

# 기존 토큰이 있으면 그대로 둔다. 재배포는 토큰을 바꾸지 않는다 (rotate-token만 바꾼다).
ensure_token() {
  if [[ -s "$TOKEN_FILE" ]]; then
    echo "기존 토큰 파일을 유지합니다: $TOKEN_FILE"
    return 0
  fi
  write_new_token
}

build_package() {
  local out="$1"
  local stage="$WORK/stage"
  mkdir -p "$stage/server" "$stage/scripts/lib" "$stage/contracts"
  cp -R "$SERVER_DIR/src" "$SERVER_DIR/package.json" "$SERVER_DIR/package-lock.json" "$stage/server/"
  cp "$REPO_ROOT/scripts/lib/model-policy.mjs" "$REPO_ROOT/scripts/lib/tech-hive-publish-check.mjs" "$stage/scripts/lib/"
  cp "$REPO_ROOT"/contracts/*.schema.json "$stage/contracts/"
  (cd "$stage/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >&2)
  mkdir -p "$(dirname "$out")"
  rm -f "$out"
  # test/와 package-lock.json은 넣지 않는다. 런타임에 필요한 것만 담는다.
  (cd "$stage" && zip -qr "$out" server/src server/package.json server/node_modules contracts scripts/lib)
  echo "패키지를 만들었습니다: $out"
}

print_deploy_preview() {
  cat <<EOF
== 배포 대상 (AWS에 쓰기 작업을 합니다) ==
계정 ID: $ACCOUNT_ID
리전: $AWS_REGION
Lambda 함수: $FUNCTION_NAME (런타임 $RUNTIME, arm64, 256MB, 제한 시간 10초, 예약 동시성 $CONCURRENCY)
함수 URL: 인증 NONE, 공개 호출 권한 2개 (lambda:InvokeFunctionUrl + lambda:InvokeFunction 함수 URL 경유, 대상 *)
IAM 역할: $ROLE_NAME (AWSLambdaBasicExecutionRole만 연결)
로그 그룹: $LOG_GROUP (보존 7일)
예산 2개: $BUDGET_1_NAME (월 1 USD), $BUDGET_5_NAME (월 5 USD), 실제 비용이 100%를 넘으면 이메일 (값은 표시하지 않음)
환경변수: REMOTE_HARNESS_ALLOWED_HOSTS (함수 URL 호스트), REMOTE_HARNESS_PILOT_TOKEN (값 표시 안 함)
토큰 파일: $TOKEN_FILE (없으면 새로 만들고, 있으면 유지)
주의: 예산은 계정 전체 비용 기준이다. 이 함수만 세지 않는다.
EOF
}

ensure_role() {
  if aws_r iam get-role --role-name "$ROLE_NAME" >/dev/null 2>"$WORK/err"; then
    :
  elif err_has NoSuchEntity; then
    printf '%s' '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >"$WORK/trust.json"
    aws_r iam create-role --role-name "$ROLE_NAME" --assume-role-policy-document "file://$WORK/trust.json" >/dev/null 2>"$WORK/err" || { show_err; die "IAM 역할 생성 실패"; }
  else
    show_err
    die "IAM 역할 확인 실패"
  fi
  aws_r iam attach-role-policy --role-name "$ROLE_NAME" --policy-arn "$POLICY_ARN" >/dev/null 2>"$WORK/err" || { show_err; die "IAM 정책 연결 실패"; }
  ROLE_ARN="$(aws_r iam get-role --role-name "$ROLE_NAME" --query Role.Arn --output text)"
}

ensure_log_group() {
  if ! aws_r logs create-log-group --log-group-name "$LOG_GROUP" >/dev/null 2>"$WORK/err"; then
    err_has ResourceAlreadyExistsException || { show_err; die "로그 그룹 생성 실패"; }
  fi
  aws_r logs put-retention-policy --log-group-name "$LOG_GROUP" --retention-in-days 7 >/dev/null 2>"$WORK/err" || { show_err; die "로그 보존 기간 설정 실패"; }
}

create_function() {
  local attempt
  for attempt in 1 2 3 4 5 6; do
    if aws_r lambda create-function --function-name "$FUNCTION_NAME" --runtime "$RUNTIME" \
      --role "$ROLE_ARN" --handler "$HANDLER" --architectures arm64 --memory-size 256 --timeout 10 \
      --zip-file "fileb://$PACKAGE_PATH" >/dev/null 2>"$WORK/err"; then
      return 0
    fi
    # 새로 만든 IAM 역할은 전파에 몇 초 걸린다. 그 동안의 실패만 다시 시도한다.
    if err_has "cannot be assumed" && [[ $attempt -lt 6 ]]; then
      sleep 10
      continue
    fi
    show_err
    die "Lambda 함수 생성 실패"
  done
}

ensure_function() {
  if aws_r lambda get-function --function-name "$FUNCTION_NAME" >/dev/null 2>"$WORK/err"; then
    echo "기존 함수를 갱신합니다: $FUNCTION_NAME"
    aws_r lambda update-function-code --function-name "$FUNCTION_NAME" --zip-file "fileb://$PACKAGE_PATH" \
      --architectures arm64 >/dev/null 2>"$WORK/err" || { show_err; die "코드 갱신 실패"; }
    aws_r lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
    aws_r lambda update-function-configuration --function-name "$FUNCTION_NAME" --runtime "$RUNTIME" \
      --role "$ROLE_ARN" --handler "$HANDLER" --memory-size 256 --timeout 10 >/dev/null 2>"$WORK/err" \
      || { show_err; die "함수 설정 갱신 실패"; }
    aws_r lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
  elif err_has ResourceNotFoundException; then
    echo "함수를 새로 만듭니다: $FUNCTION_NAME"
    create_function
    aws_r lambda wait function-active-v2 --function-name "$FUNCTION_NAME"
    aws_r lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
  else
    show_err
    die "함수 확인 실패"
  fi
}

ensure_concurrency() {
  aws_r lambda put-function-concurrency --function-name "$FUNCTION_NAME" \
    --reserved-concurrent-executions "$CONCURRENCY" >/dev/null 2>"$WORK/err" || { show_err; die "예약 동시성 설정 실패"; }
}

ensure_function_url() {
  if ! aws_r lambda get-function-url-config --function-name "$FUNCTION_NAME" >/dev/null 2>"$WORK/err"; then
    err_has ResourceNotFoundException || { show_err; die "함수 URL 확인 실패"; }
    aws_r lambda create-function-url-config --function-name "$FUNCTION_NAME" --auth-type NONE >/dev/null 2>"$WORK/err" \
      || { show_err; die "함수 URL 생성 실패"; }
  fi
  # NONE 인증 함수 URL은 권한 2개가 모두 필요하다 (AWS 문서 urls-auth, 2025-10 이후).
  # 둘 중 하나라도 없으면 공개 호출이 403으로 막힌다. 이미 있으면 ResourceConflictException이므로 무시한다.
  if ! aws_r lambda add-permission --function-name "$FUNCTION_NAME" --statement-id FunctionURLAllowPublicAccess \
    --action lambda:InvokeFunctionUrl --principal "*" --function-url-auth-type NONE >/dev/null 2>"$WORK/err"; then
    err_has ResourceConflictException || { show_err; die "공개 호출 권한(1/2) 설정 실패"; }
  fi
  if ! aws_r lambda add-permission --function-name "$FUNCTION_NAME" --statement-id FunctionURLInvokeAllowPublicAccess \
    --action lambda:InvokeFunction --principal "*" --invoked-via-function-url >/dev/null 2>"$WORK/err"; then
    err_has ResourceConflictException || { show_err; die "공개 호출 권한(2/2) 설정 실패"; }
  fi
}

function_url_host() {
  local url
  url="$(aws_r lambda get-function-url-config --function-name "$FUNCTION_NAME" --query FunctionUrl --output text)"
  url="${url#https://}"
  url="${url%/}"
  [[ "$url" =~ ^[a-z0-9.-]+$ ]] || die "함수 URL 형식을 읽지 못했습니다."
  printf '%s' "$url"
}

# 환경변수는 JSON 임시 파일로 넘긴다. 명령줄 인자에는 토큰이 들어가지 않는다.
set_env() {
  local host="$1"
  load_token
  printf '{"FunctionName":"%s","Environment":{"Variables":{"REMOTE_HARNESS_ALLOWED_HOSTS":"%s","REMOTE_HARNESS_PILOT_TOKEN":"%s"}}}\n' \
    "$FUNCTION_NAME" "$host" "$TOKEN_VALUE" >"$WORK/env.json"
  # 응답에는 환경변수 전체(토큰 포함)가 들어 있다. 화면에 내지 않도록 stdout은 버린다.
  aws_r lambda update-function-configuration --cli-input-json "file://$WORK/env.json" >/dev/null 2>"$WORK/err" \
    || { show_err; die "환경변수 설정 실패"; }
  aws_r lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
  echo "환경변수를 설정했습니다 (값은 출력하지 않음)."
}

ensure_budget() {
  local name="$1" amount="$2"
  if aws_budgets budgets describe-budget --account-id "$ACCOUNT_ID" --budget-name "$name" >/dev/null 2>"$WORK/err"; then
    echo "예산 $name: 이미 있어 건너뜁니다."
    return 0
  fi
  err_has NotFoundException || { show_err; die "예산 확인 실패 ($name)"; }
  printf '{"BudgetName":"%s","BudgetLimit":{"Amount":"%s","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}\n' \
    "$name" "$amount" >"$WORK/budget-$amount.json"
  printf '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"%s"}]}]\n' \
    "$BUDGET_EMAIL" >"$WORK/notif-$amount.json"
  aws_budgets budgets create-budget --account-id "$ACCOUNT_ID" --budget "file://$WORK/budget-$amount.json" \
    --notifications-with-subscribers "file://$WORK/notif-$amount.json" >/dev/null 2>"$WORK/err" || { show_err; die "예산 생성 실패 ($name)"; }
  echo "예산 $name: 만들었습니다."
}

# 없어서 실패한 경우만 넘기고, 다른 오류는 실패로 남긴다.
delete_tolerant() {
  local missing="$1"; shift
  if "$@" >/dev/null 2>"$WORK/err"; then
    return 0
  fi
  if err_has "$missing"; then
    echo "  (이미 없음: $missing)"
    return 0
  fi
  show_err
  die "삭제 실패"
}

cmd_package() {
  require_cmds npm zip
  build_package "$PACKAGE_PATH"
}

cmd_deploy() {
  require_cmds aws openssl zip npm
  require_region
  check_function_name
  check_budget_email
  ACCOUNT_ID="$(aws_r sts get-caller-identity --query Account --output text)"
  print_deploy_preview
  confirm_typed_yes "위 리소스를 만들거나 갱신합니다. 계속하려면 yes를 입력하세요:"

  build_package "$PACKAGE_PATH"
  ensure_token
  ensure_role
  ensure_log_group
  ensure_function
  ensure_concurrency
  ensure_function_url
  local host
  host="$(function_url_host)"
  set_env "$host"
  ensure_budget "$BUDGET_1_NAME" 1
  ensure_budget "$BUDGET_5_NAME" 5
  echo "배포를 마쳤습니다. 다음 단계: verify"
  echo "함수 URL 호스트: $host"
  echo "토큰 파일 위치: $TOKEN_FILE"
}

cmd_verify() {
  require_cmds aws curl
  require_region
  check_function_name
  local host code conc
  host="$(function_url_host)"
  # 토큰을 보내지 않는다. 막혀야 정상이다 (401).
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X POST "https://$host/mcp" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}')" || code="요청 실패"
  echo "토큰 없이 호출한 결과 HTTP 상태: $code"
  [[ "$code" == "401" ]] || die "401이 아닙니다. 인증 없이 막히지 않았거나 설정이 빠졌습니다."
  conc="$(aws_r lambda get-function-concurrency --function-name "$FUNCTION_NAME" \
    --query ReservedConcurrentExecutions --output text)"
  echo "예약 동시성: $conc"
  [[ "$conc" == "$CONCURRENCY" ]] || die "예약 동시성이 $CONCURRENCY이 아닙니다 (현재 $conc). 긴급 중지 상태면 start를 실행하세요."
  echo "검증 통과: 인증 없는 호출 401, 예약 동시성 $CONCURRENCY"
}

cmd_concurrency() {
  local value="$1"
  require_cmds aws
  require_region
  check_function_name
  aws_r lambda put-function-concurrency --function-name "$FUNCTION_NAME" \
    --reserved-concurrent-executions "$value" >/dev/null 2>"$WORK/err" || { show_err; die "동시성 변경 실패"; }
  echo "예약 동시성을 $value로 설정했습니다."
}

cmd_destroy() {
  require_cmds aws
  require_region
  check_function_name
  ACCOUNT_ID="$(aws_r sts get-caller-identity --query Account --output text)"
  cat <<EOF
== 삭제 대상 ==
계정 ID: $ACCOUNT_ID / 리전: $AWS_REGION
함수 URL, Lambda 함수($FUNCTION_NAME), 로그 그룹($LOG_GROUP), IAM 역할($ROLE_NAME), 예산 2개($BUDGET_1_NAME, $BUDGET_5_NAME)
토큰 파일은 지우지 않습니다. 필요하면 직접 지우세요: $TOKEN_FILE
EOF
  confirm_typed_yes "위 리소스를 삭제합니다. 되돌릴 수 없습니다. 계속하려면 yes를 입력하세요:"

  delete_tolerant ResourceNotFoundException aws_r lambda delete-function-url-config --function-name "$FUNCTION_NAME"
  delete_tolerant ResourceNotFoundException aws_r lambda delete-function --function-name "$FUNCTION_NAME"
  delete_tolerant ResourceNotFoundException aws_r logs delete-log-group --log-group-name "$LOG_GROUP"
  delete_tolerant NoSuchEntity aws_r iam detach-role-policy --role-name "$ROLE_NAME" --policy-arn "$POLICY_ARN"
  delete_tolerant NoSuchEntity aws_r iam delete-role --role-name "$ROLE_NAME"
  delete_tolerant NotFoundException aws_budgets budgets delete-budget --account-id "$ACCOUNT_ID" --budget-name "$BUDGET_1_NAME"
  delete_tolerant NotFoundException aws_budgets budgets delete-budget --account-id "$ACCOUNT_ID" --budget-name "$BUDGET_5_NAME"
  echo "삭제를 마쳤습니다."
}

cmd_rotate_token() {
  require_cmds aws openssl
  require_region
  check_function_name
  cat <<EOF
== 토큰 교체 ==
새 토큰을 만들어 함수 환경변수를 바꿉니다.
기존 토큰을 쓰던 클라이언트는 교체 뒤 401을 받습니다. 클라이언트 설정도 새 값으로 바꿔야 합니다.
교체 중 실패하면 로컬 토큰 파일과 함수 값이 달라질 수 있습니다. deploy를 다시 실행하면 파일 값으로 맞춰집니다.
EOF
  confirm_typed_yes "토큰을 교체합니다. 계속하려면 yes를 입력하세요:"
  write_new_token
  local host
  host="$(function_url_host)"
  set_env "$host"
  echo "토큰을 교체했습니다. 새 값은 $TOKEN_FILE 에 있습니다 (출력하지 않음)."
}

usage() {
  cat <<'EOF'
사용법: lambda-pilot.sh <package|deploy|verify|stop|start|destroy|rotate-token>
  package       로컬에서 zip만 만든다 (AWS 호출 없음)
  deploy        만들거나 갱신한다 (AWS_REGION, BUDGET_EMAIL 필요, yes 입력 필요)
  verify        토큰 없이 401 확인, 예약 동시성 2 확인
  stop          예약 동시성 0 (긴급 중지)
  start         예약 동시성 2 (재개)
  destroy       전부 삭제 (yes 입력 필요)
  rotate-token  토큰 교체 (yes 입력 필요)
EOF
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    package|deploy|verify|stop|start|destroy|rotate-token) ;;
    *) usage >&2; exit 2 ;;
  esac
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  : >"$WORK/err"
  case "$cmd" in
    package) cmd_package ;;
    deploy) cmd_deploy ;;
    verify) cmd_verify ;;
    stop) cmd_concurrency 0 ;;
    start) cmd_concurrency "$CONCURRENCY" ;;
    destroy) cmd_destroy ;;
    rotate-token) cmd_rotate_token ;;
  esac
}

main "$@"
