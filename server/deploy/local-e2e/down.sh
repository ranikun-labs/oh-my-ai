#!/usr/bin/env bash
# up.sh가 띄운 프로세스와 컨테이너를 정리한다 (RPL-547). dockerd 자체는 건드리지 않는다.
# 사용: RUN_DIR=<..> bash down.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="${RUN_DIR:?}"
for n in fe gateway identity; do
  if [ -f "$RUN_DIR/$n.pid" ]; then
    pid="$(cat "$RUN_DIR/$n.pid")"
    # bash 래퍼가 exec로 대체되므로 PID가 실제 프로세스다. 자식이 있으면 함께 정리한다.
    pkill -P "$pid" 2>/dev/null || true
    kill "$pid" 2>/dev/null || true
    rm -f "$RUN_DIR/$n.pid"
  fi
done
docker compose --env-file "$HERE/lock.env" -f "$HERE/compose.yml" down -v
rm -f "$RUN_DIR/gateway-key.pem" "$RUN_DIR/gateway-cert.pem"
echo "down 완료"
