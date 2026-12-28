#!/usr/bin/env bash
# Lambda 배포 ZIP을 제품별로 결정적으로 만든다 (RPL-459, build 단계 전용). 배포하지 않는다.
#
# 사용법: scripts/deploy/build-lambda-zip.sh --product mcp|oauth --out <zip 경로>
#   --product  mcp 또는 oauth. 그 밖의 값은 거부한다.
#   --out      zip을 쓸 경로. 이미 있으면 덮어쓰지 않고 중단한다.
# 출력(stdout): head_sha, package_zip, package_sha256, package_bytes 네 줄. 로그는 stderr.
#
# 계약
# - AWS 호출·토큰·환경변수 비밀을 쓰지 않는다.
# - 입력은 git HEAD에 추적되는 파일뿐이다(git archive). 패키지 입력에 수정·추적 안 된 파일이 있으면 중단한다.
# - 같은 HEAD면 시간대·umask·복제 위치와 상관없이 같은 zip(같은 sha256)이 나와야 한다.
#   고정 값: TZ=UTC, mtime epoch 0, 디렉터리 755·파일 644, 항목 순서(C locale), 디렉터리 항목 없음(-D), 추가 속성 없음(-X).
# - 운영 의존성은 잠금 파일(server/package-lock.json) 기준 npm ci --omit=dev --ignore-scripts 로 설치한다.
# - mcp: scripts/deploy/build-package.sh 를 그대로 부른다(입력 목록·zip 구성은 그 스크립트가 맡는다).
# - oauth: server/deploy/oauth-lambda-deploy.sh 의 build_package()와 같은 입력 목록·설치 옵션·진입점을 쓴다.
#   두 파일 목록이 어긋나면 scripts/test-lambda-zip-repro.mjs 가 실패한다.
# - 만든 zip은 올리기 전에 검사한다: 비밀·환경 파일·시험 파일이 없는지, 진입점이 실제로 불러와지는지.
#
# 환경변수: BUILD_PACKAGE_SKIP_NPM=1 이면 의존성 설치를 건너뛴다. 오프라인 시험 전용이다.
#   이 경우 진입점은 불러오지 않고 문법만 검사하며, 출력에 deps=skipped 가 남는다(운영 패키지와 비교하지 않는다).
set -euo pipefail
export TZ=UTC LC_ALL=C
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

# server/deploy/oauth-lambda-deploy.sh 의 PACKAGE_PATHS·HANDLER 와 같아야 한다. 바꾸면 두 곳을 함께 고친다.
OAUTH_PACKAGE_PATHS=(server/oauth server/src/request-guard.mjs server/package.json server/package-lock.json)
OAUTH_ENTRY_FILE="server/oauth/lambda-handler.mjs"
MCP_ENTRY_FILE="server/src/lambda.mjs"

PRODUCT=""
OUT=""

log() { printf '%s\n' "$*" >&2; }
die() { printf '중단: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --product) [ $# -ge 2 ] || die "--product 값이 없습니다."; PRODUCT="$2"; shift 2 ;;
    --out) [ $# -ge 2 ] || die "--out 값이 없습니다."; OUT="$2"; shift 2 ;;
    -h|--help) sed -n '2,4p' "$0" >&2; exit 0 ;;
    *) die "알 수 없는 옵션: $1" ;;
  esac
done

case "$PRODUCT" in
  mcp|oauth) ;;
  "") die "--product가 없습니다 (mcp 또는 oauth)." ;;
  *) die "지원하지 않는 product입니다: $PRODUCT (mcp 또는 oauth만 가능)" ;;
esac
[ -n "$OUT" ] || die "--out이 없습니다."
case "$OUT" in
  /*) ;;
  *) OUT="$PWD/$OUT" ;;
esac
if [ -e "$OUT" ] || [ -L "$OUT" ]; then
  die "--out 파일이 이미 있어 중단합니다. 기존 파일은 덮어쓰지 않습니다: $OUT"
fi

command -v git >/dev/null 2>&1 || die "git이 필요합니다."
command -v zip >/dev/null 2>&1 || die "zip이 필요합니다."
command -v unzip >/dev/null 2>&1 || die "unzip이 필요합니다(zip 검사용)."
command -v node >/dev/null 2>&1 || die "node가 필요합니다."

HEAD_SHA="$(git -C "$REPO_DIR" rev-parse --verify HEAD)" || die "HEAD를 읽지 못했습니다."
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rh-lambda-zip.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$(dirname "$OUT")"

# 의존성 설치 뒤에 같은 방식으로 메타데이터를 고정한다. 설치된 node_modules도 포함된다.
normalize_tree() {
  local stage="$1"
  find "$stage" -exec touch -h -d @0 {} +
  find "$stage" -type d -exec chmod 755 {} +
  find "$stage" -type f -exec chmod 644 {} +
}

# 결정적 zip: 파일 목록을 C locale로 정렬하고, 디렉터리 항목(-D)과 추가 속성(-X)을 뺀다.
# npm ci 가 node_modules/.bin 에 만드는 심볼릭 링크는 zip이 따라가 내용을 넣는다(기존 배포 스크립트 zip -qr 과 같은 결과).
# 끊어진 링크와 디렉터리를 가리키는 링크는 결정성을 보장할 수 없으므로 중단한다.
make_zip() {
  local stage="$1" roots="$2"
  local dangling dirlinks
  dangling="$(cd "$stage" && find $roots -xtype l)"
  [ -z "$dangling" ] || die "끊어진 심볼릭 링크가 있어 중단합니다: $dangling"
  dirlinks="$(cd "$stage" && find $roots -type l -xtype d)"
  [ -z "$dirlinks" ] || die "디렉터리를 가리키는 심볼릭 링크가 있어 중단합니다: $dirlinks"
  rm -f "$OUT"
  ( cd "$stage" && find $roots \( -type f -o -type l \) | LC_ALL=C sort | zip -X -D -q -@ "$OUT" )
}

build_oauth() {
  local dirty stage="$WORK/stage"
  dirty="$(git -C "$REPO_DIR" status --porcelain --untracked-files=all -- "${OAUTH_PACKAGE_PATHS[@]}")" \
    || die "git 상태를 확인하지 못했습니다."
  if [ -n "$dirty" ]; then
    printf '%s\n' "$dirty" >&2
    die "OAuth 패키지 입력에 커밋되지 않은 변경이나 추적되지 않은 파일이 있어 중단합니다. zip은 커밋된 HEAD에만 묶습니다."
  fi
  mkdir -p "$stage"
  # 추적 중인 파일만 HEAD에서 꺼낸다.
  git -C "$REPO_DIR" archive --format=tar HEAD "${OAUTH_PACKAGE_PATHS[@]}" | tar -x -C "$stage"
  if [ "${BUILD_PACKAGE_SKIP_NPM:-0}" = "1" ]; then
    DEPS_MODE="skipped"
    log "경고: BUILD_PACKAGE_SKIP_NPM=1 이라 운영 의존성을 설치하지 않는다 (오프라인 시험 전용)."
  else
    command -v npm >/dev/null 2>&1 || die "npm이 필요합니다."
    ( cd "$stage/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >&2 )
    DEPS_MODE="npm-ci"
  fi
  normalize_tree "$stage"
  make_zip "$stage" "server"
  ENTRY_FILE="$OAUTH_ENTRY_FILE"
}

build_mcp() {
  local pkg_out
  # build-package.sh 가 같은 검사(커밋되지 않은 입력 중단)와 zip 구성을 맡는다. --out 이 없는 경로만 넘어온다.
  pkg_out="$(bash "$SCRIPT_DIR/build-package.sh" --out "$OUT")" || die "build-package.sh 가 실패했습니다."
  local got_head
  got_head="$(printf '%s\n' "$pkg_out" | sed -n 's/^head_sha=//p')"
  [ "$got_head" = "$HEAD_SHA" ] || die "build-package.sh 의 HEAD가 래퍼의 HEAD와 다릅니다."
  DEPS_MODE="$(printf '%s\n' "$pkg_out" | sed -n 's/^package_deps=//p')"
  ENTRY_FILE="$MCP_ENTRY_FILE"
}

if [ "$PRODUCT" = "oauth" ]; then
  build_oauth
else
  build_mcp
fi
log "zip 생성 완료: product=$PRODUCT deps=$DEPS_MODE"

# 만든 zip 검사 1: 비밀·환경 파일·시험 파일이 없는지. node_modules 안의 패키지 내부 시험 파일은 대상이 아니다.
LIST="$(unzip -Z1 "$OUT")" || die "zip을 읽지 못했습니다."
BAD_SECRET="$(printf '%s\n' "$LIST" | grep -E '(^|/)\.env([.][^/]*)?$|(^|/)\.git(/|$)|(^|/)\.aws(/|$)|(^|/)\.npmrc$|\.(pem|key|p12)$' || true)"
BAD_TEST="$(printf '%s\n' "$LIST" | grep -v '/node_modules/' | grep -E '\.(test|spec)\.m?js$|(^|/)__tests__/|(^|/)test/' || true)"
if [ -n "$BAD_SECRET" ] || [ -n "$BAD_TEST" ]; then
  printf '%s\n%s\n' "$BAD_SECRET" "$BAD_TEST" | sed '/^$/d' >&2
  rm -f "$OUT"
  die "zip에 비밀·환경 파일 또는 시험 파일이 들어 있어 삭제했습니다."
fi
case $'\n'"$LIST"$'\n' in
  *$'\n'"$ENTRY_FILE"$'\n'*) ;;
  *) die "zip에 진입점 파일이 없습니다: $ENTRY_FILE" ;;
esac

# 만든 zip 검사 2: 진입점을 실제로 불러온다. 의존성이 없으면 문법만 본다.
EXTRACT="$WORK/extract"
mkdir -p "$EXTRACT"
( cd "$EXTRACT" && unzip -q "$OUT" ) || die "zip 풀기에 실패했습니다."
if [ "$DEPS_MODE" = "npm-ci" ]; then
  cat > "$WORK/entry-check.mjs" <<'ENTRY_JS'
const mod = await import(process.env.ENTRY_URL);
if (typeof mod.handler !== "function") {
  console.error("entry check failed: handler export is not a function");
  process.exit(1);
}
ENTRY_JS
  ( cd "$EXTRACT" && env -i PATH="$PATH" HOME="$WORK" ENTRY_URL="file://$EXTRACT/$ENTRY_FILE" node "$WORK/entry-check.mjs" ) >&2 \
    || die "zip 안의 진입점을 불러오지 못했습니다: $ENTRY_FILE"
  log "진입점 불러오기 통과: $ENTRY_FILE"
else
  ( cd "$EXTRACT" && node --check "$ENTRY_FILE" ) >&2 || die "진입점 문법 검사 실패: $ENTRY_FILE"
  log "의존성 생략(오프라인): 진입점 문법만 확인했다: $ENTRY_FILE"
fi

if command -v sha256sum >/dev/null 2>&1; then
  DIGEST="$(sha256sum "$OUT" | cut -d' ' -f1)"
else
  DIGEST="$(shasum -a 256 "$OUT" | cut -d' ' -f1)"
fi
BYTES="$(wc -c < "$OUT" | tr -d ' ')"

printf 'head_sha=%s\n' "$HEAD_SHA"
printf 'package_zip=%s\n' "$OUT"
printf 'package_sha256=%s\n' "$DIGEST"
printf 'package_bytes=%s\n' "$BYTES"
