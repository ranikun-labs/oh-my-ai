#!/usr/bin/env bash
# lambda-pilot.sh 로컬 검증. 실제 AWS·네트워크를 호출하지 않는다.
# aws·curl·npm은 PATH의 stub으로 바꾸고, 모든 호출을 calls.log에 남긴다.
# 확인하는 것: 입력 확인(yes) 없이는 아무 쓰기도 안 함, 토큰이 출력·명령줄 인자·로그에 안 나옴,
#             재배포 때 토큰 유지, rotate-token·destroy도 yes를 요구함, verify 판정.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/lambda-pilot.sh"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

FAILS=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAILS=$((FAILS + 1)); }
check() { # 설명, 명령... (성공이면 PASS)
  local desc="$1"; shift
  if "$@"; then pass "$desc"; else fail "$desc"; fi
}

export HOME="$SCRATCH/home"
export TMPDIR="$SCRATCH/tmp"
export LAMBDA_PACKAGE_PATH="$SCRATCH/pkg/remote-harness-pilot.zip"
export AWS_REGION="ap-northeast-2"
export BUDGET_EMAIL="pilot-test@example.com"
export STUB_STATE="$SCRATCH/state"
export PATH="$SCRATCH/bin:$PATH"
mkdir -p "$HOME" "$TMPDIR" "$STUB_STATE" "$SCRATCH/bin"
TOKEN_FILE="$HOME/.config/oh-my-ai/remote-harness-pilot.token"
CALLS="$STUB_STATE/calls.log"

# ---- stub: aws ----
cat >"$SCRATCH/bin/aws" <<'STUB'
#!/usr/bin/env bash
S="$STUB_STATE"
echo "aws $*" >>"$S/calls.log"
args=("$@")
if [[ "${args[0]:-}" == "--region" ]]; then args=("${args[@]:2}"); fi
svc="${args[0]}"; op="${args[1]}"
nf() { echo "$1: stub 없음" >&2; exit 254; }
arg_after() { # 옵션 값 찾기
  local i
  for ((i = 0; i < ${#args[@]}; i++)); do
    if [[ "${args[i]}" == "$1" ]]; then echo "${args[i+1]}"; return 0; fi
  done
  return 1
}
case "$svc:$op" in
  sts:get-caller-identity) echo 123456789012 ;;
  iam:get-role) [[ -f $S/role ]] || nf NoSuchEntity; echo arn:aws:iam::123456789012:role/stub-exec ;;
  iam:create-role) touch "$S/role" ;;
  iam:attach-role-policy|iam:detach-role-policy) ;;
  iam:delete-role) rm -f "$S/role" ;;
  logs:*) ;;
  lambda:get-function) [[ -f $S/fn ]] || nf ResourceNotFoundException ;;
  lambda:create-function) touch "$S/fn" ;;
  lambda:update-function-configuration)
    # 실제 AWS처럼 응답에 환경변수 전체(토큰 포함)를 돌려준다. 스크립트가 이 stdout을 버리는지 본다.
    if [[ "$*" == *--cli-input-json* ]]; then cat "$(arg_after --cli-input-json | sed 's#^file://##')"; fi ;;
  lambda:update-function-code|lambda:put-function-concurrency|lambda:add-permission) ;;
  lambda:wait) ;;
  lambda:get-function-url-config) [[ -f $S/url ]] || nf ResourceNotFoundException; echo "https://stubhost.lambda-url.ap-northeast-2.on.aws/" ;;
  lambda:create-function-url-config) touch "$S/url"; echo "https://stubhost.lambda-url.ap-northeast-2.on.aws/" ;;
  lambda:get-function-concurrency) echo "${STUB_CONCURRENCY:-2}" ;;
  lambda:delete-function-url-config) rm -f "$S/url" ;;
  lambda:delete-function) rm -f "$S/fn" ;;
  budgets:describe-budget) name="$(arg_after --budget-name)"; [[ -f $S/budget-$name ]] || nf NotFoundException ;;
  budgets:create-budget)
    bf="$(arg_after --budget)"; bf="${bf#file://}"
    name="$(sed -n 's/.*"BudgetName":"\([^"]*\)".*/\1/p' "$bf")"
    touch "$S/budget-$name" ;;
  budgets:delete-budget) name="$(arg_after --budget-name)"; rm -f "$S/budget-$name" ;;
  *) echo "stub: 처리 안 한 호출 $svc $op" >&2; exit 97 ;;
esac
STUB
chmod +x "$SCRATCH/bin/aws"

# ---- stub: curl (HTTP 코드만 돌려준다) ----
cat >"$SCRATCH/bin/curl" <<'STUB'
#!/usr/bin/env bash
echo "curl $*" >>"$STUB_STATE/calls.log"
for a in "$@"; do
  if [[ "$a" == "-w" ]]; then printf '%s' "${STUB_HTTP:-401}"; exit 0; fi
done
STUB
# ---- stub: npm (실제 설치 없이 node_modules 흉내) ----
cat >"$SCRATCH/bin/npm" <<'STUB'
#!/usr/bin/env bash
echo "npm $*" >>"$STUB_STATE/calls.log"
mkdir -p node_modules/stub && echo '{}' >node_modules/stub/package.json
STUB
chmod +x "$SCRATCH/bin/curl" "$SCRATCH/bin/npm"

# 실제 터미널(pty)에서 입력 답을 넣고 스크립트를 실행한다. (stdin이 터미널이어야 통과한다)
run_pty() { # 답, 명령 인자..., 출력 파일은 OUT
  local answer="$1"; shift
  local cmd="bash '$SCRIPT' $*"
  if script --version >/dev/null 2>&1; then
    printf '%s\n' "$answer" | script -qec "$cmd" /dev/null >"$OUT" 2>&1
  else
    printf '%s\n' "$answer" | script -q /dev/null bash -c "$cmd" >"$OUT" 2>&1
  fi
}
run_plain() { # stdin을 파이프로 준다 (터미널 아님)
  local answer="$1"; shift
  printf '%s\n' "$answer" | bash "$SCRIPT" "$@" >"$OUT" 2>&1
}

OUT="$SCRATCH/out.txt"
rc=0

# 설정 갱신(update-function-code·update-function-configuration) 뒤에는 다음 갱신 전에 wait가 있어야 한다.
waits_between_updates() {
  awk '
    /lambda (update-function-code|update-function-configuration)/ { if (pending) bad = 1; pending = 1 }
    /lambda wait function-updated-v2/ { pending = 0 }
    END { exit (bad || pending) ? 1 : 0 }
  ' "$1"
}

# ---- T0: 문법과 정적 검사 ----
check "bash -n 통과" bash -n "$SCRIPT"
if command -v shellcheck >/dev/null 2>&1; then
  check "shellcheck 통과 (스크립트)" shellcheck "$SCRIPT"
  check "shellcheck 통과 (테스트)" shellcheck "$HERE/test-lambda-pilot.sh"
else
  echo "NOT_RUN: shellcheck 미설치 (brew install shellcheck 후 다시 실행)"
fi

# ---- T1: 파이프로 들어온 yes는 확인으로 치지 않는다 ----
: >"$CALLS"
rc=0; printf 'yes\n' | bash "$SCRIPT" deploy >"$OUT" 2>&1 || rc=$?
check "파이프 yes로는 deploy가 중단됨" test "$rc" -ne 0
check "파이프 deploy 중단 메시지 출력" grep -q "대화형 터미널" "$OUT"
check "파이프 deploy: AWS 쓰기·npm 호출 없음" bash -c "! grep -Eq 'create|update|put-|delete|attach|add-permission|wait|^npm' '$CALLS'"
check "파이프 deploy: 토큰 파일 안 만듦" test ! -e "$TOKEN_FILE"

# ---- T2: 터미널에서 no를 치면 중단 ----
: >"$CALLS"
rc=0; run_pty "no" deploy || rc=$?
check "터미널 no로 deploy 중단" test "$rc" -ne 0
check "터미널 no: 쓰기 호출 없음" bash -c "! grep -Eq 'create|update|put-|delete|attach|add-permission|^npm' '$CALLS'"
check "터미널 no: 토큰 파일 안 만듦" test ! -e "$TOKEN_FILE"

# ---- T3: 터미널에서 yes로 첫 배포 ----
: >"$CALLS"
rc=0; run_pty "yes" deploy || rc=$?
check "터미널 yes로 deploy 성공" test "$rc" -eq 0
check "토큰 파일 생성 (64자 hex)" bash -c "grep -Eq '^[0-9a-f]{64}$' '$TOKEN_FILE'"
check "토큰 파일 권한 600" bash -c "[[ \$(ls -l '$TOKEN_FILE' | cut -c1-10) == '-rw-------' ]]"
TOKEN="$(cat "$TOKEN_FILE")"
check "토큰이 스크립트 출력(stdout·stderr)에 없음" bash -c "! grep -Fq '$TOKEN' '$OUT'"
check "토큰이 호출 기록(명령줄 인자)에 없음" bash -c "! grep -Fq '$TOKEN' '$CALLS'"
check "환경변수는 --cli-input-json 파일로 넘김" grep -q "update-function-configuration --cli-input-json file://" "$CALLS"
check "예약 동시성 2 설정" grep -q "put-function-concurrency.*--reserved-concurrent-executions 2" "$CALLS"
check "함수 URL 공개 호출 권한 2개 (InvokeFunctionUrl + InvokeFunction 경유)" bash -c "grep -q FunctionURLAllowPublicAccess '$CALLS' && grep -q FunctionURLInvokeAllowPublicAccess '$CALLS' && [[ \$(grep -c add-permission '$CALLS') -eq 2 ]]"
check "예산 생성 2회 (1·5 USD)" bash -c "[[ \$(grep -c 'create-budget' '$CALLS') -eq 2 ]]"
check "IAM 역할은 기본 실행 정책 1개만 연결" bash -c "grep -q 'attach-role-policy.*AWSLambdaBasicExecutionRole' '$CALLS' && [[ \$(grep -c 'attach-role-policy' '$CALLS') -eq 1 ]]"
check "함수 생성은 arm64 지정" grep -q -- "--architectures arm64" "$CALLS"
check "임시 디렉터리 정리됨" bash -c "[[ -z \$(ls -A '$TMPDIR') ]]"
check "패키지 zip에 server/src·contracts·scripts/lib 포함" bash -c "unzip -Z1 '$LAMBDA_PACKAGE_PATH' | grep -q '^server/src/lambda.mjs$' && unzip -Z1 '$LAMBDA_PACKAGE_PATH' | grep -q '^contracts/model-policy.schema.json$' && unzip -Z1 '$LAMBDA_PACKAGE_PATH' | grep -q '^scripts/lib/model-policy.mjs$'"
check "패키지 zip에 test/ 없음" bash -c "! unzip -Z1 '$LAMBDA_PACKAGE_PATH' | grep -q '/test/'"

# ---- T4: 재배포는 토큰을 유지한다 ----
cp "$TOKEN_FILE" "$SCRATCH/token.before"
: >"$CALLS"
rc=0; run_pty "yes" deploy || rc=$?
check "재배포 성공 (멱등)" test "$rc" -eq 0
check "재배포: 설정 갱신마다 다음 갱신 전에 wait 호출" waits_between_updates "$CALLS"
check "재배포 후 토큰 값 그대로" cmp -s "$TOKEN_FILE" "$SCRATCH/token.before"
check "재배포 출력에 예산 건너뜀 표시" grep -q "이미 있어 건너뜁니다" "$OUT"
check "재배포 출력에 토큰 값 없음" bash -c "! grep -Fq '$TOKEN' '$OUT'"

# ---- T5~T7: verify ----
rc=0; STUB_HTTP=401 STUB_CONCURRENCY=2 run_plain "" verify || rc=$?
check "verify: 401 + 동시성 2 → 통과" test "$rc" -eq 0
check "verify 출력에 토큰 없음" bash -c "! grep -Fq '$TOKEN' '$OUT'"
rc=0; STUB_HTTP=200 STUB_CONCURRENCY=2 run_plain "" verify || rc=$?
check "verify: 200이면 실패" test "$rc" -ne 0
rc=0; STUB_HTTP=401 STUB_CONCURRENCY=0 run_plain "" verify || rc=$?
check "verify: 동시성 0이면 실패" test "$rc" -ne 0

# ---- T8: stop/start ----
: >"$CALLS"
run_plain "" stop >/dev/null 2>&1
check "stop: 예약 동시성 0 설정" grep -q "reserved-concurrent-executions 0" "$CALLS"
run_plain "" start >/dev/null 2>&1
check "start: 예약 동시성 2 설정" bash -c "tail -1 '$CALLS' | grep -q 'reserved-concurrent-executions 2'"

# ---- T9: rotate-token은 yes 없이 바꾸지 않는다 ----
cp "$TOKEN_FILE" "$SCRATCH/token.pre-rotate"
rc=0; run_pty "no" rotate-token || rc=$?
check "rotate-token: no면 중단" test "$rc" -ne 0
check "rotate-token: no면 토큰 그대로" cmp -s "$TOKEN_FILE" "$SCRATCH/token.pre-rotate"
rc=0; run_pty "yes" rotate-token || rc=$?
check "rotate-token: yes면 성공" test "$rc" -eq 0
check "rotate-token: 값이 바뀜" bash -c "! cmp -s '$TOKEN_FILE' '$SCRATCH/token.pre-rotate'"
NEW_TOKEN="$(cat "$TOKEN_FILE")"
check "rotate-token 출력에 새 토큰 없음" bash -c "! grep -Fq '$NEW_TOKEN' '$OUT'"
check "rotate-token 호출 기록에 새 토큰 없음" bash -c "! grep -Fq '$NEW_TOKEN' '$CALLS'"

# ---- T10: destroy는 yes 없이 지우지 않는다 ----
: >"$CALLS"
rc=0; run_plain "no" destroy || rc=$?
check "destroy 파이프 입력은 중단" test "$rc" -ne 0
check "destroy 중단 시 삭제 호출 없음" bash -c "! grep -Eq 'delete-' '$CALLS'"
rc=0; run_pty "yes" destroy || rc=$?
check "destroy: 터미널 yes면 성공" test "$rc" -eq 0
check "destroy: 함수·URL·로그·역할·예산 삭제 호출" bash -c "grep -q 'delete-function-url-config' '$CALLS' && grep -q 'delete-function ' '$CALLS' && grep -q 'delete-log-group' '$CALLS' && grep -q 'delete-role' '$CALLS' && [[ \$(grep -c 'delete-budget' '$CALLS') -eq 2 ]]"

echo
if [[ $FAILS -eq 0 ]]; then
  echo "전체 통과"
else
  echo "실패 ${FAILS}건"
  exit 1
fi
