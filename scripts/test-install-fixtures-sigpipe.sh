#!/usr/bin/env bash
# RPL-538: scripts/test-install-fixtures.sh의 require_fixed / require_not_fixed가 큰 입력에서
# SIGPIPE(141)로 거짓 실패하지 않는지 결정적으로 확인한다.
# 실제 헬퍼 함수 본문을 fixture 스크립트에서 꺼내 그대로 실행하므로, 헬퍼를 고치면 이 테스트가 바로 판정한다.
# 기존 구현(printf | grep -q)은 grep -q가 첫 일치에서 끝나고 printf가 SIGPIPE로 죽어, pipefail 아래에서
# 있는 텍스트를 "missing text"로 잘못 판정한다. 입력을 1MB로 두면 이 경쟁이 항상 드러난다.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE_SCRIPT="$REPO/scripts/test-install-fixtures.sh"

fail() {
  echo "install fixtures sigpipe: $*" >&2
  exit 1
}

# fixture 스크립트에서 함수 하나의 본문만 꺼낸다. 함수가 없으면 조용히 통과하지 않도록 실패한다.
extract_function() {
  local name="$1" body
  body="$(awk -v name="$name" '$0 ~ ("^" name "\\(\\) \\{") {p = 1} p {print} p && /^\}$/ {exit}' "$FIXTURE_SCRIPT")"
  [ -n "$body" ] || fail "function not found in fixture script: $name"
  printf '%s\n' "$body"
}
eval "$(extract_function fail)"
eval "$(extract_function require_fixed)"
eval "$(extract_function require_not_fixed)"

# 1MB 이상, needle은 맨 앞 줄. 파이프 버퍼(64KB)보다 훨씬 커서 grep -q 조기 종료가 확실히 일어난다.
needle="needle-rpl538-at-head"
big="$(printf '%s\n' "$needle"; head -c 1048576 /dev/zero | tr '\0' 'y')"
[ "${#big}" -gt 1048576 ] || fail "regression input must be larger than 1MB"

checks=0

# 1) 큰 입력의 맨 앞 needle은 있다고 판정되어야 한다 (기존 구현은 여기서 거짓 실패한다).
checks=$((checks + 1))
require_fixed "$needle" "$big"

# 2) 큰 입력에 없는 needle은 require_not_fixed를 통과해야 한다.
checks=$((checks + 1))
require_not_fixed "absent-rpl538-needle" "$big"

# 3) 음성 검증: 없는 텍스트를 require_fixed에 넣으면 반드시 실패해야 한다 (서브셸에서 종료 코드 확인).
checks=$((checks + 1))
if ( require_fixed "absent-rpl538-needle" "$big" ) 2>/dev/null; then
  fail "require_fixed accepted an absent needle on a large input"
fi

# 4) 음성 검증: 있는 텍스트를 require_not_fixed에 넣으면 반드시 실패해야 한다.
checks=$((checks + 1))
if ( require_not_fixed "$needle" "$big" ) 2>/dev/null; then
  fail "require_not_fixed accepted a present needle on a large input"
fi

# 5) 고정 문자열 의미 유지: 정규식 메타문자 '.'는 임의 문자로 해석되면 안 된다.
checks=$((checks + 1))
if ( require_fixed "a.b" "axb" ) 2>/dev/null; then
  fail "require_fixed treated the needle as a regex"
fi

# 6) 여러 줄 값의 둘째 줄에 있는 텍스트도 찾아야 한다.
checks=$((checks + 1))
require_fixed "second-line-rpl538" $'first-line\nsecond-line-rpl538\nthird-line'

echo "passed: install fixtures sigpipe ($checks checks, 1MB+ input with needle at head)"
