#!/usr/bin/env bash
# L-OAUTH-1: Identity 없이 가능한 OAuth 구간 실제 호출 (RPL-547 LOCAL E2E).
#   /authorize 시작 -> interaction 303 -> 로그인 프롬프트가 Identity 로그인 주소로 302 + 바인딩 쿠키(__Host-devai_bind) 발급
# 쿠키·bindingHash 값은 출력하지 않는다(이름과 존재 여부만). 실제 호출만 PASS로 센다.
# 사용: LOCAL_E2E_RUN_DIR=<run 디렉터리> bash probe-oauth-start.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
JAR="$(mktemp)"; trap 'rm -f "$JAR"' EXIT
CLIENT_ID="${LOCAL_TEST_CLIENT_ID:-local-e2e-test-client}"
fail() { echo "FAIL: $1"; exit 1; }

H1="$(bash "$DIR/curl-local.sh" -c "$JAR" -b "$JAR" -D - -o /dev/null \
  "https://oauth.devai.ranikunlabs.com/authorize?client_id=${CLIENT_ID}&response_type=code&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&scope=mcp%3Aread&resource=https%3A%2F%2Fmcp.devai.ranikunlabs.com%2Fmcp&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=local-e2e")"
echo "$H1" | head -1 | grep -q ' 303' || fail "/authorize가 303이 아니다: $(echo "$H1" | head -1)"
LOC="$(echo "$H1" | tr -d '\r' | sed -n 's/^location: //Ip' | head -1)"
case "$LOC" in /interaction/*) ;; *) fail "interaction 경로로 가지 않았다";; esac
echo "PASS step1: /authorize -> 303 /interaction/<uid>"

H2="$(bash "$DIR/curl-local.sh" -c "$JAR" -b "$JAR" -D - -o /dev/null "https://oauth.devai.ranikunlabs.com${LOC}")"
echo "step2 status: $(echo "$H2" | head -1 | tr -d '\r')"
LOC2="$(echo "$H2" | tr -d '\r' | sed -n 's/^location: //Ip' | head -1)"
echo "step2 location host/path: $(echo "$LOC2" | sed -E 's/\?.*//')"
echo "step2 query keys: $(echo "$LOC2" | sed -n 's/^[^?]*?//p' | tr '&' '\n' | cut -d= -f1 | sort | tr '\n' ' ')"
echo "step2 cookies set (names only): $(echo "$H2" | tr -d '\r' | sed -n 's/^set-cookie: \([^=]*\)=.*/\1/Ip' | tr '\n' ' ')"
echo "$H2" | head -1 | grep -q ' 302' || fail "로그인 리다이렉트(302)가 아니다"
echo "$LOC2" | grep -q '^https://devai.ranikunlabs.com/login?' || fail "로그인 주소가 설정과 다르다"
echo "$H2" | tr -d '\r' | grep -qi '^set-cookie: __Host-devai_bind=' || fail "바인딩 쿠키가 없다"
echo "PASS step2: /interaction -> 302 Identity 로그인 주소 + __Host-devai_bind 쿠키"

# L-MCP-1: MCP는 OAuth Bearer 없이는 열리지 않는다(실제 Lambda 핸들러 + 실제 DynamoDB Local 검증기). 토큰을 지어내지 않는다.
M1="$(bash "$DIR/curl-local.sh" -D - -o /dev/null -X POST -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  https://mcp.devai.ranikunlabs.com/mcp -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')"
echo "$M1" | head -1 | grep -q ' 401' || fail "MCP 무토큰이 401이 아니다"
echo "$M1" | tr -d '\r' | grep -qi '^www-authenticate: Bearer resource_metadata="https://oauth.devai.ranikunlabs.com/.well-known/oauth-protected-resource"' || fail "WWW-Authenticate PRM 안내가 없다"
echo "PASS mcp-1: 무토큰 401 + PRM 안내"
M2="$(bash "$DIR/curl-local.sh" -D - -o /dev/null -X POST -H 'authorization: Bearer not-a-real-token' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  https://mcp.devai.ranikunlabs.com/mcp -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')"
echo "$M2" | head -1 | grep -q ' 401' || fail "MCP 잘못된 토큰이 401이 아니다: $(echo "$M2" | head -1)"
echo "PASS mcp-2: 존재하지 않는 토큰 401(DynamoDB Local 조회 후 거부)"
