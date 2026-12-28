# 개인정보 안내 시행일 확인 (RPL-633). lambda-pilot.sh와 oauth-lambda-deploy.sh가 함께 source한다. 이 파일은 실행하지 않는다.
# 시행일: YYYY-MM-DD 형식이고 실제 날짜이며, 기준 날짜(UTC)와 같거나 그 이전이어야 한다.
# 날짜 계산은 node로 한다. date -d는 GNU 전용이라 BSD(macOS) date에서는 모든 날짜를 거부하게 된다.
# node가 없으면 실패(거부)로 끝난다.
document_notice_ok() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
  node -e '
    const s = process.argv[1];
    const d = new Date(s + "T00:00:00Z");
    const today = new Date().toISOString().slice(0, 10);
    const ok = !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s && s <= today;
    process.exit(ok ? 0 : 1);
  ' "$1"
}
