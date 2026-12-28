#!/usr/bin/env bash
# DEV Lambda 배포·되돌리기 결과 분류(RPL-647). 사용법: dev-lambda-classify.sh <작업 result> <deploy_state>
# 출력: SUCCESS | SKIPPED | BLOCKED | FAILED 중 하나. 정의: platform-infra 고정 커밋 b96bfd2d의 dev-lambda-release.yml
# outputs.deploy_state 설명(12.2절과 같은 값).
#   SUCCESS: deployed, already_deployed(배포), rolled_back, already_at_target(되돌리기)
#   SKIPPED: superseded (작업 result가 success일 때만). 이 실행은 별칭을 옮기지 않았다. 배포 성공이 아니다.
#   BLOCKED: blocked_db_migration (쓰기 전 멈춤), 빈 상태 + 작업 result failure (쓰기 전 거절)
#   FAILED : deployed_unverified, reverted, failed_manual_required, 그 밖의 모든 값, 빈 상태 + success/cancelled 등
# 모르는 값은 FAILED다(fail closed). SKIPPED와 BLOCKED를 성공으로 적지 않는다.
set -euo pipefail
result="${1:-}"
state="${2:-}"
case "$state" in
  deployed|already_deployed|rolled_back|already_at_target)
    if [[ "$result" == "success" ]]; then echo SUCCESS; else echo FAILED; fi ;;
  superseded)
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
