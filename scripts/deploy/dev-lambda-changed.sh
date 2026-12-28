#!/usr/bin/env bash
# DEV Lambda 자동 배포(RPL-647)의 경로 필터. 바뀐 파일 목록을 stdin으로 받아 GITHUB_OUTPUT 형식(oauth=true|false, mcp=true|false)을 stdout에 쓴다.
# 배포하지 않는다. AWS·네트워크를 부르지 않는다.
#
# 규칙: 해당 함수 패키지 입력(oauth는 build-lambda-zip.sh의 OAuth 입력, mcp는 build-package.sh의 PACKAGE_PATHS)과
# 빌더·호출 workflow가 바뀌면 그 함수만 true다. 목록을 좁히려다 실제 입력을 빠뜨리지 않도록 넓게 잡는다(잘못 넓으면 배포가 한 번 더 돌 뿐이다).
# 바뀐 파일이 하나도 없으면 두 값 모두 false다.
set -euo pipefail

CALLER_WF=".github/workflows/dev-lambda-auto-deploy.yml"
oauth=false
mcp=false

while IFS= read -r p; do
  [ -n "$p" ] || continue
  case "$p" in
    server/oauth/*|server/src/request-guard.mjs|server/package.json|server/package-lock.json|scripts/deploy/*|"$CALLER_WF")
      oauth=true ;;
  esac
  case "$p" in
    server/src/*|server/oauth/*|server/document-hub/*|server/package.json|server/package-lock.json|scripts/lib/*|scripts/deploy/*|"$CALLER_WF")
      mcp=true ;;
  esac
done

printf 'oauth=%s\n' "$oauth"
printf 'mcp=%s\n' "$mcp"
