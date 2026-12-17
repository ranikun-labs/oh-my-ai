#!/usr/bin/env bash
# Beta Lambda 4개 배포 경로 (RPL-525). 기본 꺼짐, 기능 OFF 고정. OAuth 배포(oauth-lambda-deploy.sh)와 같은 방식.
#
# 사용법: server/deploy/beta-lambda-deploy.sh deploy --enable --account <12자리> --env <env> --function <apply|operator|invite-accept|signup-link|all> [--region R] [--profile P]
#   --enable 또는 BETA_LAMBDA_ENABLE=1 이 있어야 실행된다. 없으면 AWS를 부르지 않고 0으로 끝난다.
#
# 안전 규칙
# - 기능 플래그 BETA_PUBLIC_API는 OFF로 고정한다. 켜는 값(true·1·on·yes 등)이 들어오면 거부한다.
# - 진입점(export handler)이 없는 함수는 배포하지 않는다. 검사는 AWS 호출 전에 한다. 누락이면 아무 쓰기도 하지 않는다.
# - 공개 URL을 만들지 않는다. create-function-url-config·add-permission·API Gateway 명령을 쓰지 않는다.
#   함수에 Function URL이 이미 있으면 중단한다. operator 함수는 API Gateway 경로와 공개 호출 권한을 받지 않는다.
# - 실행 역할은 Terraform이 만든 것을 쓴다(이름 <함수>-exec). 이 스크립트는 IAM을 바꾸지 않는다. ARN은 조회해서 쓴다(하드코딩 없음).
# - 로그 그룹은 Terraform이 만든다(/aws/lambda/<함수>). 이 스크립트는 만들지 않고 존재만 확인한다.
# - 계정 ID·ARN·실제 URL은 이 파일에 쓰지 않는다.
#
# 진입점 상태: apply·invite-accept는 server/beta/lambda-public.mjs, operator는 server/beta/lambda-operator.mjs가 handler를 export한다.
# signup-link는 진입점이 없어 항상 거부된다. 쓰기 단계(함수 생성·갱신)는 아직 연결하지 않았다(아래 main 끝 참고).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

TAG_PROJECT="remote-harness-pilot"
TAG_MANAGED="script"
TAG_COMPONENT="beta-lambda"
RUNTIME="nodejs22.x"
ARCHITECTURE="arm64"
FUNCTION_MEMORY=256
FUNCTION_TIMEOUT=10
# 패키지 입력: server/beta와 운영 의존성만. scripts/deploy/build-package.sh(MCP 전용 입력)는 쓰지 않는다.
PACKAGE_PATHS=(server/beta server/package.json server/package-lock.json)
FUNCTION_SHORT_NAMES=(apply operator invite-accept signup-link)

# 함수별 진입점 파일. apply와 invite-accept는 같은 공개 진입점(lambda-public.mjs)을 쓴다(라우트 분리는 Infra·Order 결정 대기).
# signup-link는 HTTP 경로와 진입점이 모두 없다(Identity 가입 완료 A8과 묶여 별도 배정). 그래서 배포하지 않는다.
entry_file_for() {
  case "$1" in
    apply|invite-accept) echo "server/beta/lambda-public.mjs" ;;
    operator) echo "server/beta/lambda-operator.mjs" ;;
    signup-link) echo "" ;;
    *) return 1 ;;
  esac
}

ENV_NAME=""
OUT_PATH=""
ACCOUNT="${LAMBDA_PILOT_ACCOUNT:-}"
REGION="${LAMBDA_PILOT_REGION:-ap-northeast-2}"
PROFILE="${LAMBDA_PILOT_PROFILE:-}"
ENABLED="${BETA_LAMBDA_ENABLE:-0}"
FUNCTION_SEL=""
COMMAND=""
TMP_DIR=""
SELECTED=()

log() { printf '%s\n' "$*" >&2; }
die() { printf '중단: %s\n' "$*" >&2; exit 1; }

on_exit() {
  local rc=$?
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

usage() {
  cat <<'EOF'
사용법: server/deploy/beta-lambda-deploy.sh deploy --enable --account <12자리> --env <env> --function <apply|operator|invite-accept|signup-link|all> [--region R] [--profile P]
  --enable       배포 경로를 켠다. 없으면 아무것도 하지 않는다(AWS 호출 0건).
  --env E        함수 이름 앞 환경 이름(예: dev). 함수 이름은 <env>-platform-devai-beta-<함수>.
  --function F   함수 하나 또는 all.
  --account A    AWS 계정 ID (또는 LAMBDA_PILOT_ACCOUNT). 값은 출력하지 않는다.
  --region R     리전, 기본 ap-northeast-2.
  --profile P    AWS 프로필.
기능 플래그 BETA_PUBLIC_API는 OFF로 고정한다. 켜는 값이면 거부한다.
EOF
}

parse_options() {
  need_value() { [ $# -ge 2 ] || die "$1 옵션에 값이 필요합니다."; }
  while [ $# -gt 0 ]; do
    case "$1" in
      --enable) ENABLED=1; shift ;;
      --env) need_value "$@"; ENV_NAME="$2"; shift 2 ;;
      --function) need_value "$@"; FUNCTION_SEL="$2"; shift 2 ;;
      --account) need_value "$@"; ACCOUNT="$2"; shift 2 ;;
      --region) need_value "$@"; REGION="$2"; shift 2 ;;
      --profile) need_value "$@"; PROFILE="$2"; shift 2 ;;
      --out) need_value "$@"; OUT_PATH="$2"; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      *) die "알 수 없는 옵션입니다. 사용법은 -h로 확인하세요." ;;
    esac
  done
}

# 기능 플래그: 꺼진 값만 허용한다. 값은 메시지에 넣지 않는다.
check_feature_flag() {
  case "${BETA_PUBLIC_API:-}" in
    ""|false|0) return 0 ;;
    *) die "BETA_PUBLIC_API가 켜진 값입니다. 이 배포 경로는 기능을 켜지 않는다. 값을 지우거나 false로 두세요. (값은 출력하지 않음)" ;;
  esac
}

validate_inputs() {
  [[ "$ENV_NAME" =~ ^[a-z][a-z0-9]{1,11}$ ]] || die "--env는 소문자로 시작하는 2~12자 영문·숫자여야 합니다."
  [[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] || die "--account(또는 LAMBDA_PILOT_ACCOUNT)는 12자리 계정 ID여야 합니다."
  [[ "$REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]$ ]] || die "리전 형식이 올바르지 않습니다."
  if [ "$FUNCTION_SEL" = "all" ]; then
    SELECTED=("${FUNCTION_SHORT_NAMES[@]}")
  else
    local ok=0 f
    for f in "${FUNCTION_SHORT_NAMES[@]}"; do [ "$FUNCTION_SEL" = "$f" ] && ok=1; done
    [ "$ok" = "1" ] || die "--function은 apply, operator, invite-accept, signup-link, all 중 하나여야 합니다."
    SELECTED=("$FUNCTION_SEL")
  fi
}

full_name_for() { printf '%s-platform-devai-beta-%s' "$ENV_NAME" "$1"; }

# 진입점 검사. AWS를 부르기 전에 한다. 누락이 하나라도 있으면 전부 보고하고 중단한다.
check_entry_points() {
  local f file missing=()
  for f in "${SELECTED[@]}"; do
    local rel; rel="$(entry_file_for "$f")"
    file="$REPO_DIR/$rel"
    if [ -z "$rel" ] || [ ! -f "$file" ] || ! grep -Eq 'export (const|async function|function) handler\b' "$file"; then
      missing+=("$(full_name_for "$f")")
    fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    printf '진입점(export handler)이 없어 배포하지 않습니다. 아무 AWS 호출도 하지 않았습니다.\n' >&2
    for f in "${missing[@]}"; do printf '  - 없음: %s\n' "$f" >&2; done
    exit 1
  fi
  log "진입점 확인 통과 (배포 대상: $(for f in "${SELECTED[@]}"; do printf '%s ' "$(full_name_for "$f")"; done))"
}

aws_cli() {
  if [ -n "$PROFILE" ]; then
    aws --profile "$PROFILE" --region "$REGION" "$@"
  else
    aws --region "$REGION" "$@"
  fi
}

check_account() {
  local actual
  actual="$(aws_cli sts get-caller-identity --query Account --output text)" || die "자격 증명을 확인하지 못했습니다."
  [ "$actual" = "$ACCOUNT" ] || die "계정이 기대값과 다릅니다. 아무 변경도 하지 않았습니다."
  log "계정 확인: 일치 (리전 $REGION)"
}

require_cmd() {
  local c
  for c in "$@"; do command -v "$c" >/dev/null 2>&1 || die "필요한 명령이 없습니다: $c"; done
}

# Beta 전용 패키지 (RPL-525). 공유 패키지 목록(build-package.sh·lambda-pilot.sh)은 바꾸지 않는다.
# OAuth 배포 스크립트와 같은 방식: 추적 파일만 HEAD에서 꺼내고, 운영 의존성만 설치한 뒤 zip을 만든다. AWS를 부르지 않는다.
# BETA_PACKAGE_SKIP_NPM=1이면 의존성 설치를 건너뛴다(오프라인 시험 전용, 그 패키지에는 node_modules가 없다).
build_beta_package() {
  require_cmd git zip tar
  [ -n "$OUT_PATH" ] || die "package에는 --out <zip 경로>가 필요합니다."
  local dirty
  dirty="$(git -C "$REPO_DIR" status --porcelain -- "${PACKAGE_PATHS[@]}")" || die "git 상태를 확인하지 못했습니다."
  if [ -n "$dirty" ]; then
    printf '%s\n' "$dirty" >&2
    die "Beta 패키지 입력에 커밋되지 않은 변경이나 추적되지 않은 파일이 있어 만들지 않습니다."
  fi
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/beta-lambda-package.XXXXXX")"
  local stage="$TMP_DIR/stage" head_sha
  mkdir -p "$stage"
  head_sha="$(git -C "$REPO_DIR" rev-parse HEAD)" || die "git HEAD를 읽지 못했습니다."
  git -C "$REPO_DIR" archive --format=tar HEAD "${PACKAGE_PATHS[@]}" | tar -x -C "$stage"
  if [ "${BETA_PACKAGE_SKIP_NPM:-0}" != "1" ]; then
    require_cmd npm
    ( cd "$stage/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >&2 )
  fi
  rm -f "$OUT_PATH"
  ( cd "$stage" && zip -qr -X "$OUT_PATH" server )
  local digest
  if command -v sha256sum >/dev/null 2>&1; then digest="$(sha256sum "$OUT_PATH" | cut -d' ' -f1)"; else digest="$(shasum -a 256 "$OUT_PATH" | cut -d' ' -f1)"; fi
  printf 'head_sha=%s\n' "$head_sha"
  printf 'package_zip=%s\n' "$OUT_PATH"
  printf 'package_sha256=%s\n' "$digest"
  log "Beta 패키지 생성 완료 (AWS 호출 없음)"
}

main() {
  COMMAND="${1:-}"
  if [ -z "$COMMAND" ] || [ "$COMMAND" = "-h" ] || [ "$COMMAND" = "--help" ]; then
    usage
    exit 0
  fi
  shift
  parse_options "$@"
  if [ "$COMMAND" = "package" ]; then
    build_beta_package
    exit 0
  fi
  if [ "$ENABLED" != "1" ]; then
    log "꺼짐: --enable 또는 BETA_LAMBDA_ENABLE=1이 없어 아무것도 하지 않았다 (AWS 호출 0건)."
    exit 0
  fi
  [ "$COMMAND" = "deploy" ] || die "이 스크립트는 deploy와 package만 지원합니다."
  check_feature_flag
  validate_inputs
  check_entry_points
  require_cmd aws zip npm node git tar
  check_account
  # 아래 쓰기 단계는 진입점 검사 뒤에만 온다. 현재 HEAD에는 진입점이 없어 여기까지 오지 못한다.
  die "쓰기 단계는 진입점이 추가된 뒤의 후속 PR에서 연결한다. 아무것도 바꾸지 않았습니다."
}

main "$@"
