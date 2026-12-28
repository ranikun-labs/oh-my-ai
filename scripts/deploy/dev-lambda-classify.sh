#!/usr/bin/env bash
# DEV Lambda 배포·되돌리기 결과 분류(RPL-647). 사용법: dev-lambda-classify.sh <작업 result> <deploy_state>
# 출력: SUCCESS | SKIPPED | BLOCKED | FAILED 중 하나. 정의: platform-infra 고정 커밋 b96bfd2d의 dev-lambda-release.yml
# outputs.deploy_state 설명(12.2절과 같은 값).
#   SUCCESS: deployed(새 버전 배포), rolled_back(되돌리기 완료)
#   SKIPPED (작업 result가 success일 때만, 실패로 만들지 않는다. 배포 성공으로도 적지 않는다):
#     already_deployed(같은 파일이 이미 배포돼 있어 새로 배포하지 않음), already_at_target(이미 그 버전임, 되돌리지 않음),
#     superseded(dev에 더 새 커밋이 있어 그 실행이 처리)
#   BLOCKED: blocked_db_migration (쓰기 전 멈춤), 빈 상태 + 작업 result failure (쓰기 전 거절)
#   FAILED : deployed_unverified, reverted, failed_manual_required, 그 밖의 모든 값, 빈 상태 + success/cancelled 등
# 모르는 값은 FAILED다(fail closed). SKIPPED와 BLOCKED를 성공으로 적지 않는다.
set -euo pipefail
result="${1:-}"
state="${2:-}"
case "$state" in
  deployed|rolled_back)
    if [[ "$result" == "success" ]]; then echo SUCCESS; else echo FAILED; fi ;;
  already_deployed|already_at_target|superseded)
    if [[ "$result" == "success" ]]; then echo SKIPPED; else echo FAILED; fi ;;
  blocked_db_migration)
    if [[ "$result" == "failure" ]]; then echo BLOCKED; else echo FAILED; fi ;;
  deployed_unverified|reverted|failed_manual_required)
    echo FAILED ;;
  "")
    if [[ "$result" == "failure" ]]; then echo BLOCKED; else echo FAILED; fi ;;
  *)
    echo FAILED ;;
esac
