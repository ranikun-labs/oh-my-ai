#!/usr/bin/env bash
# RPL-205: 커밋 전 훅(.git/hooks/pre-commit) 연결 시험. 임시 clone 과 임시 HOME 만 바꾼다.
# 커밋된 HEAD 만 복제한다. 원본 작업 트리를 읽지 않으므로 다른 시험과 동시에 돌아도 된다.
# 고친 내용을 시험하려면 먼저 커밋한다.
# 도우미 함수는 scripts/test-install-fixtures.sh 에서 필요한 것만 가져왔다.
set -euo pipefail

REPO="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oh-my-ai-git-hook-link.XXXXXX")"
export OH_MY_AI_STATE_ROOT="$TEMP_ROOT/user-local-state"
trap 'rm -rf -- "$TEMP_ROOT"' EXIT

clone_fixture_repo() {
  local clone="$TEMP_ROOT/$1/repo"
  mkdir -p "$(dirname "$clone")"
  git clone --quiet --local --no-hardlinks "$REPO" "$clone"
  printf '%s\n' "$clone"
}

fail() {
  echo "fixture failure: $*" >&2
  exit 1
}

require_fixed() {
  local text="$1"
  local value="$2"
  grep -q -F -- "$text" <<<"$value" || fail "missing text '$text'"
}

require_not_fixed() {
  local text="$1"
  local value="$2"
  if grep -q -F -- "$text" <<<"$value"; then fail "unexpected text '$text'"; fi
}

run_setup() {
  local clone="$1"
  local home_dir="$2"
  shift 2
  env \
    HOME="$home_dir" \
    CLAUDE_DIR="$home_dir/.claude" \
    CODEX_DIR="$home_dir/.codex" \
    AGENT_DIR="$home_dir/.agents" \
    LOCAL_BIN="$home_dir/.local/bin" \
    "$clone/setup.sh" "$@"
}

assert_link() {
  local path="$1"
  local target="$2"
  [ -L "$path" ] || fail "expected symlink: $path"
  [ "$(readlink "$path")" = "$target" ] || fail "unexpected symlink target for $path"
  [ -e "$path" ] || fail "dangling symlink after install: $path"
}

assert_resolved_link() {
  local path="$1"
  local target="$2"
  [ -L "$path" ] || fail "expected symlink: $path"
  node -e 'const fs = require("fs"); process.exit(fs.realpathSync(process.argv[1]) === fs.realpathSync(process.argv[2]) ? 0 : 1)' "$path" "$target" \
    || fail "unexpected resolved symlink target for $path"
  [ -e "$path" ] || fail "dangling symlink after install: $path"
}

doctor_strict_status() {
  local clone="$1"
  local home_dir="$2"
  local status
  set +e
  run_setup "$clone" "$home_dir" --doctor --strict >/dev/null 2>&1
  status=$?
  set -e
  printf '%s' "$status"
}

setup_status() {
  local status=0
  run_setup "$@" >/dev/null 2>&1 || status=$?
  printf '%s\n' "$status"
}

check_git_hook_links_in_clone() {
  local clone home_dir hook output commit_output

  clone="$(clone_fixture_repo git-hook-clone)"
  home_dir="$TEMP_ROOT/git-hook-clone/home"
  hook="$clone/.git/hooks/pre-commit"

  run_setup "$clone" "$home_dir" --install-shared --dry-run >/dev/null
  [ ! -e "$hook" ] && [ ! -L "$hook" ] || fail "dry-run created the git pre-commit hook"

  (cd "$clone" && run_setup "$clone" "$home_dir" --install-shared >/dev/null)
  assert_resolved_link "$hook" "$clone/hooks/pre-commit"
  output="$(run_setup "$clone" "$home_dir" --doctor --strict)" || fail "strict doctor failed with a linked git hook"
  require_fixed "managed: $hook -> " "$output"
  output="$(run_setup "$clone" "$home_dir" --install-shared)"
  require_fixed "ok: git pre-commit hook already managed" "$output"
  require_fixed "=== done: " "$output"

  # 링크가 있는 것만이 아니라 git 이 실제로 실행하는지 본다.
  printf '\n' >>"$clone/skills/f1/SKILL.md"
  git -C "$clone" add skills/f1/SKILL.md
  commit_output="$(git -C "$clone" -c user.name=fixture -c user.email=fixture@example.invalid commit -m fixture 2>&1)" \
    || fail "commit with the linked hook failed: $commit_output"
  require_fixed "harness source changed" "$commit_output"

  # 저장소 밖에서 실행해도 결과가 같다.
  rm -f -- "$hook"
  (cd / && run_setup "$clone" "$home_dir" --install-shared >/dev/null)
  assert_resolved_link "$hook" "$clone/hooks/pre-commit"

  echo "passed: git pre-commit hook is linked, runs on commit, and reinstall is idempotent"
  check_git_hook_missing_is_not_success "$clone" "$home_dir"
}

check_git_hook_preserves_user_hook() {
  local clone home_dir hook output

  clone="$(clone_fixture_repo git-hook-user)"
  home_dir="$TEMP_ROOT/git-hook-user/home"
  hook="$clone/.git/hooks/pre-commit"
  mkdir -p "$(dirname "$hook")"
  printf '#!/bin/sh\n# user hook\n' >"$hook"
  output="$(run_setup "$clone" "$home_dir" --install-shared)" || fail "a user git hook made install fail"
  require_fixed "leaving your manual pre-commit hook in place" "$output"
  require_fixed "=== done: " "$output"
  [ ! -L "$hook" ] && [ "$(cat "$hook")" = "$(printf '#!/bin/sh\n# user hook')" ] || fail "user git hook was changed"
  output="$(run_setup "$clone" "$home_dir" --doctor --strict)" || fail "a user git hook made strict doctor fail"
  require_fixed "info: $hook is your own pre-commit hook" "$output"

  mv "$hook" "$TEMP_ROOT/git-hook-user/my-hook"
  ln -s "$TEMP_ROOT/git-hook-user/my-hook" "$hook"
  [ "$(setup_status "$clone" "$home_dir" --install-shared)" = "0" ] || fail "a user git hook symlink made install fail"
  assert_link "$hook" "$TEMP_ROOT/git-hook-user/my-hook"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] || fail "a user git hook symlink made strict doctor fail"

  echo "passed: user git pre-commit hooks (file and symlink) are preserved"
}

check_git_hook_dangling_link() {
  local clone home_dir hook output status=0

  clone="$(clone_fixture_repo git-hook-dangling)"
  home_dir="$TEMP_ROOT/git-hook-dangling/home"
  hook="$clone/.git/hooks/pre-commit"
  mkdir -p "$(dirname "$hook")"
  ln -s "$TEMP_ROOT/git-hook-dangling/gone" "$hook"
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || status=$?
  [ "$status" = "1" ] || fail "dangling git hook link: install exited $status, expected 1"
  require_fixed "FAIL: git pre-commit hook has a dangling link" "$output"
  [ "$(readlink "$hook")" = "$TEMP_ROOT/git-hook-dangling/gone" ] || fail "dangling git hook link was changed"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" = "1" ] || fail "dangling git hook link: strict doctor exited $status, expected 1"
  require_fixed "dangling: $hook" "$output"
  require_not_fixed "is also missing" "$output"

  echo "passed: a dangling git hook link is preserved and reported as a failure"
}

check_git_hook_skips_linked_worktree() {
  local clone home_dir worktree output

  clone="$(clone_fixture_repo git-hook-worktree)"
  home_dir="$TEMP_ROOT/git-hook-worktree/home"
  worktree="$TEMP_ROOT/git-hook-worktree/linked"
  git -C "$clone" worktree add --quiet --detach "$worktree"
  output="$(run_setup "$worktree" "$home_dir" --install-shared)" || fail "install from a linked worktree failed"
  require_fixed "not linked from a linked worktree" "$output"
  require_fixed "=== done: " "$output"
  [ ! -L "$clone/.git/hooks/pre-commit" ] || fail "worktree install left a link in the shared hooks folder"
  output="$(run_setup "$worktree" "$home_dir" --doctor --strict)" || fail "strict doctor failed in a linked worktree"
  require_fixed "not linked from a linked worktree" "$output"

  echo "passed: a linked worktree does not touch the shared git hooks folder"
}

check_git_hook_missing_is_not_success() {
  # 훅이 연결된 clone 을 받아 이어 쓴다(설치 횟수를 줄이기 위해서다). 훅만 빠진 상태로 만든다.
  local clone="$1" home_dir="$2" output status=0
  local hook="$clone/.git/hooks/pre-commit"

  rm -f -- "$hook"
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" = "1" ] || fail "missing git hook: strict doctor exited $status, expected 1"
  require_fixed "missing: $hook" "$output"
  [ "$(setup_status "$clone" "$home_dir" --doctor)" = "0" ] || fail "non-strict doctor must stay report-only"

  # 훅 폴더를 만들 수 없다: 중간에 멈추지 않고 끝까지 간 뒤 경고로 끝난다.
  mv "$clone/.git/hooks" "$clone/.git/hooks-backup"
  printf 'not a folder\n' >"$clone/.git/hooks"
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || fail "an unwritable git hooks folder stopped install"
  require_fixed "Git pre-commit hook: incomplete" "$output"
  require_fixed "=== done with warnings: " "$output"
  require_not_fixed "linked: git pre-commit hook" "$output"
  rm -f -- "$clone/.git/hooks"

  rm -f -- "$clone/hooks/pre-commit"
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || fail "a missing hook source made install fail"
  require_fixed "Git pre-commit hook: incomplete" "$output"
  require_fixed "=== done with warnings: " "$output"
  require_not_fixed "=== done: " "$output"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "a missing hook source passed strict doctor"

  echo "passed: an unlinked git hook ends with a warning and fails strict doctor"
}

check_git_hook_outside_own_hooks_folder() {
  local clone home_dir parent plain shared output

  # 다른 저장소 안에 풀어 둔 압축본: 바깥 저장소의 훅 폴더를 건드리지 않는다.
  clone="$(clone_fixture_repo git-hook-outside)"
  home_dir="$TEMP_ROOT/git-hook-outside/home"
  parent="$TEMP_ROOT/git-hook-outside/parent"
  plain="$parent/oh-my-ai"
  mkdir -p "$plain"
  (cd "$clone" && tar --exclude=./.git -cf - .) | tar -xf - -C "$plain"
  output="$(run_setup "$plain" "$home_dir" --install-shared)" || fail "install outside a git repository failed"
  require_fixed "skip: not inside a git repository" "$output"
  [ "$(doctor_strict_status "$plain" "$home_dir")" = "0" ] || fail "strict doctor failed outside a git repository"
  git init --quiet "$parent"
  output="$(run_setup "$plain" "$home_dir" --install-shared)" || fail "install inside another repository failed"
  require_fixed "skip: not inside a git repository" "$output"
  [ ! -L "$parent/.git/hooks/pre-commit" ] || fail "install linked a hook into the enclosing repository"

  # 여러 저장소가 함께 쓰는 훅 폴더(core.hooksPath)
  shared="$TEMP_ROOT/git-hook-outside/shared-hooks"
  home_dir="$TEMP_ROOT/git-hook-outside/home-shared"
  mkdir -p "$shared"
  git -C "$clone" config core.hooksPath "$shared"
  output="$(run_setup "$clone" "$home_dir" --install-shared)" || fail "install with core.hooksPath failed"
  require_fixed "git uses a hooks folder other than this repository's .git/hooks" "$output"
  [ ! -L "$shared/pre-commit" ] || fail "install linked a hook into a shared hooks folder"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] || fail "strict doctor failed with core.hooksPath"

  echo "passed: hooks folders of other repositories are left alone"
}

check_git_hook_without_relative_realpath() {
  local clone home_dir hook fake_bin output

  clone="$(clone_fixture_repo git-hook-realpath)"
  home_dir="$TEMP_ROOT/git-hook-realpath/home"
  hook="$clone/.git/hooks/pre-commit"
  fake_bin="$TEMP_ROOT/git-hook-realpath/bin"
  mkdir -p "$fake_bin"
  printf '#!/bin/sh\nexit 1\n' >"$fake_bin/realpath"
  chmod +x "$fake_bin/realpath"
  PATH="$fake_bin:$PATH" run_setup "$clone" "$home_dir" --install-shared >/dev/null
  assert_link "$hook" "$clone/hooks/pre-commit"
  # 같은 원본을 가리키는 절대 링크는 realpath 가 있는 환경에서도 이미 연결된 것으로 본다.
  output="$(run_setup "$clone" "$home_dir" --install-shared)"
  require_fixed "ok: git pre-commit hook already managed" "$output"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] || fail "absolute git hook link failed strict doctor"

  echo "passed: git hook is linked without realpath --relative-to"
}

check_git_hook_links_in_clone
check_git_hook_preserves_user_hook
check_git_hook_dangling_link
check_git_hook_skips_linked_worktree
check_git_hook_outside_own_hooks_folder
check_git_hook_without_relative_realpath

echo "all git hook link fixtures passed"
