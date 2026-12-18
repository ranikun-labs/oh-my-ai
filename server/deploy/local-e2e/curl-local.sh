#!/usr/bin/env bash
# 로컬 게이트웨이(자체 서명 HTTPS)로 curl을 보낸다 (RPL-547). 실제 DNS를 쓰지 않고 호스트 이름만 127.0.0.1:GATEWAY_PORT로 매핑한다.
# 사용: bash curl-local.sh <curl 인자...>   예) bash curl-local.sh https://oauth.devai.ranikunlabs.com/.well-known/oauth-protected-resource
# URL에는 포트를 쓰지 않는다(FE·서버 코드의 origin 검사와 같은 형태). 기본 포트는 443이다(root로 127.0.0.1:443에 바인드).
set -euo pipefail
PORT="${GATEWAY_PORT:-443}"
CERT="${LOCAL_E2E_RUN_DIR:?LOCAL_E2E_RUN_DIR이 필요하다}/gateway-cert.pem"
exec curl -sS --noproxy '*' --cacert "$CERT" \
  --resolve "api.devai.ranikunlabs.com:443:127.0.0.1" \
  --resolve "oauth.devai.ranikunlabs.com:443:127.0.0.1" \
  --resolve "mcp.devai.ranikunlabs.com:443:127.0.0.1" \
  --resolve "devai.ranikunlabs.com:443:127.0.0.1" "$@"
