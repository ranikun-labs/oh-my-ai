#!/usr/bin/env bash
# up.sh가 띄운 프로세스와 컨테이너를 정리한다 (RPL-547). dockerd 자체는 건드리지 않는다.
# 이 RUN_DIR의 pid 파일에 적힌 프로세스만, /proc/<pid>/cmdline이 up.sh가 띄운 명령과 맞을 때만 죽인다(다른 실행의 프로세스를 건드리지 않기 위해).
# 사용: RUN_DIR=<..> bash down.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="${RUN_DIR:?}"
expect_pattern() {
  case "$1" in
    fe) echo "run-fe.sh|vite" ;;
    gateway) echo "local-gateway.mjs" ;;
    identity) echo "run-identity.sh|LocalApiGatewayShim" ;;
  esac
}
matches() { # $1=pid $2=정규식: cmdline 또는 자식 cmdline 중 하나가 맞으면 참
  local pat="$2" p
  for p in "$1" $(pgrep -P "$1" 2>/dev/null); do
    if tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -Eq "$pat"; then return 0; fi
  done
  return 1
}
for n in fe gateway identity; do
  if [ -f "$RUN_DIR/$n.pid" ]; then
    pid="$(cat "$RUN_DIR/$n.pid")"
    if [ -d "/proc/$pid" ] && matches "$pid" "$(expect_pattern "$n")"; then
      pkill -P "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
    else
      echo "건너뜀: $n pid=$pid 는 이 실행의 프로세스가 아니거나 이미 없다"
    fi
    rm -f "$RUN_DIR/$n.pid"
  fi
done
docker compose -p "rpl547-$(basename "$RUN_DIR")" --env-file "$HERE/lock.env" -f "$HERE/compose.yml" down -v
rm -f "$RUN_DIR/gateway-key.pem" "$RUN_DIR/gateway-cert.pem"
echo "down 완료"
