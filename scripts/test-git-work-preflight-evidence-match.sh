#!/usr/bin/env bash
# RPL-472: git-work-preflight 증거 항목 판정(evidence_has_marker, evidence_contains_fragment) 회귀 테스트.
# 기존 판정 의미(콤마·줄바꿈으로 나눈 항목의 완전 일치, 고정 문자열 부분 일치)가 그대로인지 기준 구현과 비교한다.
# 또 기존 구현(printf | tr | grep -q)이 pipefail 아래에서 SIGPIPE(141)로 거짓 실패를 내는 상황을 결정적으로 재현한다.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME="$REPO/scripts/git-work-preflight.sh"

fail() {
  echo "git-work-preflight evidence match: $*" >&2
  exit 1
}

# 런타임에서 함수 본문만 꺼낸다. 함수가 없으면 빈 결과로 조용히 통과하지 않도록 실패한다.
extract_function() {
  local name="$1" body
  body="$(awk -v name="$name" '$0 ~ ("^" name "\\(\\) \\{") {p = 1} p {print} p && /^\}$/ {exit}' "$RUNTIME")"
  [ -n "$body" ] || fail "function not found in runtime: $name"
  printf '%s\n' "$body"
}
eval "$(extract_function evidence_has_marker)"
eval "$(extract_function evidence_contains_fragment)"

# 기준 구현: 기존 판정과 같은 파이프라인이되, grep -c로 입력을 끝까지 읽어 SIGPIPE가 생기지 않게 한다.
reference_marker() {
  local count
  count="$(printf '%s' "$provided_evidence" | tr ',' '\n' | grep -F -x -c -- "$1" || true)"
  [ "${count:-0}" -gt 0 ]
}
reference_fragment() {
  local count
  count="$(printf '%s' "$provided_evidence" | tr ',' '\n' | grep -F -c -- "$1" || true)"
  [ "${count:-0}" -gt 0 ]
}

inputs=(
  ""
  "repository-naming-rule-verified"
  "repository-naming-rule-verified,issue-association-verified:RPL-TEST:feat/shared-git-preflight"
  "issue-association-verified:RPL-TEST:feat/shared-git-preflight"
  "x,repository-naming-rule-verified-x"
  "repository-naming-rule-verifiedX"
  "Xrepository-naming-rule-verified"
  " repository-naming-rule-verified"
  "repository-naming-rule-verified "
  "repository-naming-rule-verified"$'\r'
  $'a\nrepository-naming-rule-verified'
  "a,,repository-naming-rule-verified"
  "aXb"
  "a.b"
  "xissue-association-verified:RPL-1:b"
  "issue-association-verified"
  "a*,[x],(y)"
)
markers=(
  "repository-naming-rule-verified"
  "issue-association-verified:RPL-TEST:feat/shared-git-preflight"
  "a.b"
  "a*"
  "[x]"
  "(y)"
  ""
)
fragments=(
  "issue-association-verified:"
  "a.b"
  "a*"
  ""
)

checks=0
for provided_evidence in "${inputs[@]}"; do
  for marker in "${markers[@]}"; do
    checks=$((checks + 1))
    expected=0; reference_marker "$marker" || expected=$?
    actual=0; evidence_has_marker "$marker" || actual=$?
    [ "$expected" -eq "$actual" ] || fail "marker mismatch: input=[$provided_evidence] marker=[$marker] expected=$expected actual=$actual"
  done
  for fragment in "${fragments[@]}"; do
    checks=$((checks + 1))
    expected=0; reference_fragment "$fragment" || expected=$?
    actual=0; evidence_contains_fragment "$fragment" || actual=$?
    [ "$expected" -eq "$actual" ] || fail "fragment mismatch: input=[$provided_evidence] fragment=[$fragment] expected=$expected actual=$actual"
  done
done

# 긴 입력: 마커가 맨 앞이고 입력이 파이프 버퍼(64KB)보다 크다. 기존 구현은 grep -q가 먼저 끝나 tr이 SIGPIPE(141)로 죽고,
# pipefail 때문에 "없음"으로 판정했다. 새 구현은 같은 입력에서 참을 돌려야 한다.
provided_evidence="repository-naming-rule-verified$(head -c 300000 /dev/zero | tr '\0' ',')"
set +e
printf '%s' "$provided_evidence" | tr ',' '\n' | grep -F -x -q -- repository-naming-rule-verified
old_stages=("${PIPESTATUS[@]}")
set -e
# pipefail과 같은 규칙: 실패한 단계 중 가장 오른쪽 상태가 파이프라인 상태다.
old_status=0
for stage in "${old_stages[@]}"; do
  [ "$stage" -eq 0 ] || old_status="$stage"
done
[ "$old_status" -ne 0 ] || fail "legacy pipeline unexpectedly matched; the regression input no longer reproduces SIGPIPE"
case " ${old_stages[*]} " in
  *" 141 "*) ;;
  *) fail "legacy pipeline did not fail with SIGPIPE (141): stages=[${old_stages[*]}]" ;;
esac
evidence_has_marker repository-naming-rule-verified || fail "large input with leading marker must match without SIGPIPE false negative"
checks=$((checks + 1))

echo "passed: git-work-preflight evidence match ($checks checks, legacy SIGPIPE stages=[${old_stages[*]}] reproduced)"
