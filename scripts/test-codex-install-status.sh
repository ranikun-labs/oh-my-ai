#!/usr/bin/env bash
# RPL-482: Codex 지시문이 닿지 않는데 설치기가 "Codex: configured"로 보고하던 결함의 회귀 시험.
# 모델을 부르지 않는다. 설치기 출력과 개인 파일 보존만 본다.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
TEMP_PARENT="${TMPDIR:-/tmp}"
TEMP_ROOT="$(mktemp -d "${TEMP_PARENT%/}/oh-my-ai-codex-install-status.XXXXXX")"
trap 'rm -rf -- "$TEMP_ROOT"' EXIT
export OH_MY_AI_STATE_ROOT="$TEMP_ROOT/user-local-state"
OWN="# My own rules"

fail() { echo "fixture failure: $*" >&2; exit 1; }
# 파이프(printf | grep -q)는 pipefail에서 SIGPIPE로 간헐 실패하므로 here-string으로 비교한다.
require_fixed() { grep -q -F -- "$1" <<<"$2" || fail "[$scenario] missing text '$1'"; }
require_not_fixed() { if grep -q -F -- "$1" <<<"$2"; then fail "[$scenario] unexpected text '$1'"; fi; }

run_setup() {
  env HOME="$home_dir" CLAUDE_DIR="$home_dir/.claude" CODEX_DIR="$home_dir/.codex" \
    AGENT_DIR="$home_dir/.agents" LOCAL_BIN="$home_dir/.local/bin" CODEX_HOME="$codex_home" \
    "$CLONE/setup.sh" "$@"
}

# 복제본에서 실행해 원본 작업 트리를 쓰지 않는다. 커밋 전 setup.sh도 시험하도록 그 파일만 덮는다.
CLONE="$TEMP_ROOT/repo"
git clone --quiet --local --no-hardlinks "$REPO" "$CLONE"
cp "${CODEX_STATUS_SETUP:-$REPO/setup.sh}" "$CLONE/setup.sh"

for scenario in own-file installed copied override blank-override other-home missing; do
  home_dir="$TEMP_ROOT/$scenario"
  codex_home=""
  expected="$scenario"
  mkdir -p "$home_dir/.codex"
  case "$scenario" in
    copied) cp "$CLONE/AGENTS.md" "$home_dir/.codex/AGENTS.md"; expected=installed ;;
    own-file) printf '%s\n' "$OWN" >"$home_dir/.codex/AGENTS.md" ;;
    override) printf '%s\n' "$OWN" >"$home_dir/.codex/AGENTS.override.md" ;;
    blank-override) printf ' \n' >"$home_dir/.codex/AGENTS.override.md"; expected=installed ;; # Codex는 빈 override를 건너뛴다.
    other-home) codex_home="$home_dir/elsewhere" ;;
  esac

  install_output="$(run_setup --install-shared)" || fail "[$scenario] install exit code changed"
  if [ "$scenario" = "missing" ]; then
    rm "$home_dir/.codex/AGENTS.md"
    install_output=""
  fi
  doctor_output="$(run_setup --doctor)" || fail "[$scenario] doctor exit code changed"

  for text in "$install_output" "$doctor_output"; do
    [ -n "$text" ] || continue
    if [ "$expected" = "installed" ]; then
      require_fixed "Codex: configured" "$text"
      require_fixed "Codex instructions: Installed=yes, Loaded=NOT_CHECKED, Compliant=NOT_RUN, Enforced=NOT_CHECKED" "$text"
    else
      # 규칙이 Codex에 닿지 않는데 성공(configured)으로 보이면 안 된다.
      require_not_fixed "Codex: configured" "$text"
      require_fixed "Codex: partial" "$text"
      require_fixed "Codex instructions: Installed=no ($expected), Loaded=NOT_CHECKED, Compliant=NOT_RUN, Enforced=NOT_CHECKED" "$text"
    fi
  done

  # 개인 파일은 그대로 두고, Codex 설정(신뢰 포함)도 만들지 않는다.
  case "$scenario" in
    own-file) [ ! -L "$home_dir/.codex/AGENTS.md" ] && [ "$(cat "$home_dir/.codex/AGENTS.md")" = "$OWN" ] || fail "own AGENTS.md changed" ;;
    override) [ "$(cat "$home_dir/.codex/AGENTS.override.md")" = "$OWN" ] || fail "own AGENTS.override.md changed" ;;
  esac
  [ ! -e "$home_dir/.codex/config.toml" ] || fail "[$scenario] installer wrote Codex config"
  echo "ok: $scenario"
done

echo "passed: Codex instruction state is reported separately from hook readiness"
