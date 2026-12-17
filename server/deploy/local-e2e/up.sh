#!/usr/bin/env bash
# 로컬 통합 E2E 환경 전체 기동 (RPL-547). AWS를 호출하지 않는다. 포트: 443(게이트웨이), 18000(DynamoDB Local), 16379(Valkey),
# 18081(Identity 대역), 15173(FE). 모두 127.0.0.1이다.
# 사전: 고정 SHA의 소스가 SRC_DIR 아래에 있어야 한다(README "소스 준비"). docker가 있어야 한다.
#   SRC_DIR/platform-services-auth  (lock.env의 PS_AUTH_INTEG_SHA: 인증 API + Lambda 실행부 merge)
#   SRC_DIR/oh-my-ai                (OMA_SERVER_SHA, server/에서 npm ci 완료)
#   SRC_DIR/oh-my-ai-fe             (FE_SHA, pnpm install 완료)
# 사용: SRC_DIR=<..> RUN_DIR=<..> [CORS=1] bash up.sh      (CORS=1은 DEV HTTP API CORS 가정, 기본 0)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC_DIR="${SRC_DIR:?}"; RUN_DIR="${RUN_DIR:?}"
mkdir -p "$RUN_DIR"
# shellcheck disable=SC1091
set -a; . "$HERE/lock.env"; set +a

# lock 일치 확인: 로컬 worktree HEAD가 lock과 다르면 멈춘다(다른 조합으로 결과를 읽지 않기 위해).
need() { [ "$(git -C "$1" rev-parse HEAD)" = "$2" ] || { echo "lock 불일치: $1 (기대 $2)"; exit 1; }; }
need "$SRC_DIR/platform-services-auth" "$PS_AUTH_INTEG_SHA"
need "$SRC_DIR/oh-my-ai" "$OMA_SERVER_SHA"
need "$SRC_DIR/oh-my-ai-fe" "$FE_SHA"

PROJECT="rpl547-$(basename "$RUN_DIR")"  # 실행 디렉터리마다 다른 compose 프로젝트(다른 실행의 컨테이너를 내리지 않는다)
docker compose -p "$PROJECT" --env-file "$HERE/lock.env" -f "$HERE/compose.yml" up -d
for i in $(seq 1 30); do curl -s --noproxy '*' -o /dev/null http://127.0.0.1:18000/ && break; sleep 1; done
node "$HERE/tables.mjs" "$SRC_DIR/oh-my-ai/server"

PS_DIR="$SRC_DIR/platform-services-auth" RUN_DIR="$RUN_DIR" bash "$HERE/identity-shim/build-identity.sh"
RUN_DIR="$RUN_DIR" AUTH=1 nohup bash "$HERE/identity-shim/run-identity.sh" > "$RUN_DIR/identity.log" 2>&1 &
echo $! > "$RUN_DIR/identity.pid"
OMA_SERVER_DIR="$SRC_DIR/oh-my-ai/server" LOCAL_E2E_RUN_DIR="$RUN_DIR" LOCAL_GATEWAY_CORS="${CORS:-0}" nohup node "$HERE/local-gateway.mjs" > "$RUN_DIR/gateway.log" 2>&1 &
echo $! > "$RUN_DIR/gateway.pid"
FE_DIR="$SRC_DIR/oh-my-ai-fe" nohup bash "$HERE/run-fe.sh" > "$RUN_DIR/fe.log" 2>&1 &
echo $! > "$RUN_DIR/fe.pid"

# health는 시작 조건일 뿐이다(E2E PASS가 아니다).
for i in $(seq 1 90); do
  curl -s --noproxy '*' -o /dev/null -w '%{http_code}' http://127.0.0.1:18081/actuator/health/readiness | grep -q 200 && break; sleep 2
done
echo "identity readiness: $(curl -s --noproxy '*' http://127.0.0.1:18081/actuator/health/readiness)"
echo "UP. 시나리오: bash probe-oauth-start.sh / node auth-e2e.mjs / node fe-browser-e2e.mjs (LOCAL_E2E_RUN_DIR=$RUN_DIR)"
