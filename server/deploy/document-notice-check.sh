# 개인정보 안내 시행일 확인 (RPL-633). lambda-pilot.sh와 oauth-lambda-deploy.sh가 함께 source한다. 이 파일은 실행하지 않는다.
# 시행일: YYYY-MM-DD 형식이고 실제 날짜이며, 기준 날짜(UTC)와 같거나 그 이전이어야 한다.
document_notice_ok() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
  [ "$(date -u -d "$1" +%F 2>/dev/null)" = "$1" ] || return 1
  [[ "$1" < "$(date -u +%F)" || "$1" = "$(date -u +%F)" ]]
}
