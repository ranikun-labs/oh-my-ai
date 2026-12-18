#!/usr/bin/env bash
# FE 개발 서버를 로컬 E2E 설정으로 띄운다 (RPL-547). 백그라운드 실행은 호출자가 한다.
# 사용: FE_DIR=<oh-my-ai-fe worktree> bash run-fe.sh
# VITE_* 값은 FE가 정확히 같은 문자열만 받는다(origin.ts). 로컬에서도 같은 값을 쓰고 이름은 게이트웨이가 로컬로 돌린다.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
FE_DIR="${FE_DIR:?}"
export FE_DIR
export VITE_APP_ORIGIN=https://devai.ranikunlabs.com
export VITE_BETA_API_ORIGIN=https://api.devai.ranikunlabs.com
export VITE_OAUTH_ISSUER_ORIGIN=https://oauth.devai.ranikunlabs.com
export VITE_MCP_SERVER_URL=https://mcp.devai.ranikunlabs.com/mcp
cd "$FE_DIR"
exec node node_modules/vite/bin/vite.js --config "$HERE/fe-vite.config.mjs" --host 127.0.0.1 --port "${FE_PORT:-15173}"
