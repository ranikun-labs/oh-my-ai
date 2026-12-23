#!/usr/bin/env bash
# oh-my-ai 한 줄 설치(./install, oh-my-ai install/update) 픽스처. install은 ./install 부트스트랩, update는 master CLI 규칙을 검증한다.
# 모든 실행은 임시 HOME에서 env -i로 격리하고, 실제 ~/.claude·~/.local/bin 은 건드리지 않는다.
set -euo pipefail

REPO="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oh-my-ai-one-command.XXXXXX")"
cleanup() {
  [ "${KEEP_ONE_COMMAND_ARTIFACTS:-}" = "1" ] || rm -rf -- "$TEMP_ROOT"
}
trap cleanup EXIT

NODE_BIN="$(command -v node)" || { echo "node is required" >&2; exit 1; }
NODE_DIR="$(dirname "$NODE_BIN")"
CORE_SKILLS="dev-main-flow adaptive-goal-closure senior f1 project-context engineering-communication-ko"

fail() {
  echo "fixture failure: $*" >&2
  exit 1
}

# 임시 HOME 안에서 명령을 실행한다. PATH에는 ~/.local/bin을 넣지 않는 것이 기본이다.
run_isolated() {
  local home_dir="$1"
  local path_prefix="$2"
  shift 2
  env -i HOME="$home_dir" PATH="${path_prefix:+$path_prefix:}$NODE_DIR:/usr/bin:/bin" TMPDIR="$TEMP_ROOT" "$@"
}

# 현재 작업 트리를 임시 저장소로 복제하고 커밋해 깨끗한 상태로 만든다 (실행 파일 모드 보존).
make_clone() {
  local name="$1"
  local clone="$TEMP_ROOT/$name/repo"
  mkdir -p "$(dirname "$clone")"
  git clone --quiet --local --no-hardlinks "$REPO" "$clone"
  if ! git diff --quiet HEAD --; then
    git diff --binary HEAD -- | git -C "$clone" apply
  fi
  git ls-files --others --exclude-standard -z | while IFS= read -r -d '' file; do
    mkdir -p "$clone/$(dirname "$file")"
    cp -p "$REPO/$file" "$clone/$file"
  done
  git -C "$clone" add -A
  if ! git -C "$clone" diff --cached --quiet; then
    git -C "$clone" -c user.name=fixture -c user.email=fixture@example.invalid commit --quiet -m "fixture snapshot"
  fi
  printf '%s\n' "$clone"
}

assert_link() {
  local path="$1"
  local target="$2"
  [ -L "$path" ] || fail "expected symlink: $path"
  [ "$(readlink "$path")" = "$target" ] || fail "unexpected target for $path: $(readlink "$path")"
  [ -e "$path" ] || fail "dangling symlink: $path"
}

assert_contains() {
  local text="$1"
  local file="$2"
  grep -q -F -- "$text" "$file" || { cat "$file" >&2; fail "missing text in output: $text"; }
}

assert_not_contains() {
  local text="$1"
  local file="$2"
  if grep -q -F -- "$text" "$file"; then cat "$file" >&2; fail "unexpected text in output: $text"; fi
}

snapshot() {
  # 링크 대상과 파일 내용 체크섬으로 HOME 상태를 비교한다 (mtime 제외).
  local home_dir="$1"
  { find "$home_dir" -type l -printf '%p -> %l\n'
    find "$home_dir" -type f -exec cksum {} +
  } | sort
}

echo "== A. fresh ./install"
clone="$(make_clone fresh)"
home_a="$TEMP_ROOT/fresh-home"
mkdir -p "$home_a"
run_isolated "$home_a" "" "$clone/install" > "$TEMP_ROOT/fresh-1.out" 2>&1 \
  || { cat "$TEMP_ROOT/fresh-1.out" >&2; fail "fresh ./install exited nonzero"; }
assert_link "$home_a/.claude/CLAUDE.md" "$clone/claude/CLAUDE.md"
assert_link "$home_a/.codex/AGENTS.md" "$clone/AGENTS.md"
assert_link "$home_a/.local/bin/oh-my-ai" "$clone/scripts/oh-my-ai.mjs"
assert_link "$home_a/.local/bin/harness-event" "$clone/scripts/harness-event.mjs"
for skill in $CORE_SKILLS; do
  [ -L "$home_a/.claude/skills/$skill" ] || fail "missing Claude core skill link: $skill"
  [ -L "$home_a/.agents/skills/$skill" ] || fail "missing Codex core skill link: $skill"
  [ -e "$home_a/.claude/skills/$skill/SKILL.md" ] || fail "dangling Claude core skill: $skill"
  [ -e "$home_a/.agents/skills/$skill/SKILL.md" ] || fail "dangling Codex core skill: $skill"
done
assert_contains "=== oh-my-ai 설치 완료" "$TEMP_ROOT/fresh-1.out"
assert_contains "/hooks" "$TEMP_ROOT/fresh-1.out"
# ~/.local/bin 이 PATH에 없으면 한 줄 안내가 나와야 한다.
assert_contains 'export PATH="$HOME/.local/bin:$PATH"' "$TEMP_ROOT/fresh-1.out"
echo "ok: fresh install links (CLAUDE.md, AGENTS.md, CLI, 6 core skills x 2 runtimes) and PATH hint"

echo "== A2. CLI on PATH after install"
run_isolated "$home_a" "$home_a/.local/bin" oh-my-ai > "$TEMP_ROOT/cli-help.out" 2>&1 || true
assert_contains "oh-my-ai install" "$TEMP_ROOT/cli-help.out"
assert_contains "oh-my-ai update" "$TEMP_ROOT/cli-help.out"
echo "ok: ~/.local/bin/oh-my-ai resolves and lists install/update"

echo "== B. second run is idempotent"
before="$(snapshot "$home_a")"
run_isolated "$home_a" "$home_a/.local/bin" "$clone/install" > "$TEMP_ROOT/fresh-2.out" 2>&1 \
  || { cat "$TEMP_ROOT/fresh-2.out" >&2; fail "second ./install exited nonzero"; }
after="$(snapshot "$home_a")"
[ "$before" = "$after" ] || { diff <(printf '%s\n' "$before") <(printf '%s\n' "$after") >&2 || true; fail "second run changed HOME state"; }
assert_not_contains "linked: " "$TEMP_ROOT/fresh-2.out"
assert_not_contains "PATH" "$TEMP_ROOT/fresh-2.out"
assert_contains "=== oh-my-ai 설치 완료" "$TEMP_ROOT/fresh-2.out"
echo "ok: second run exits 0, changes nothing, and no PATH hint when ~/.local/bin is on PATH"

echo "== C. conflict stops before any change"
clone_c="$(make_clone conflict)"
home_c="$TEMP_ROOT/conflict-home"
mkdir -p "$home_c/.claude" "$home_c/.local/bin"
printf 'USER-OWN-INSTRUCTIONS\n' > "$home_c/.claude/CLAUDE.md"
other_cli="$TEMP_ROOT/other-cli.mjs"
printf '// another checkout\n' > "$other_cli"
ln -s "$other_cli" "$home_c/.local/bin/oh-my-ai"
if run_isolated "$home_c" "" "$clone_c/install" > "$TEMP_ROOT/conflict.out" 2>&1; then
  cat "$TEMP_ROOT/conflict.out" >&2
  fail "conflicting install unexpectedly exited 0"
fi
assert_contains "중단" "$TEMP_ROOT/conflict.out"
assert_contains "exists-local" "$TEMP_ROOT/conflict.out"
assert_contains "exists-symlink" "$TEMP_ROOT/conflict.out"
[ -f "$home_c/.claude/CLAUDE.md" ] && [ ! -L "$home_c/.claude/CLAUDE.md" ] || fail "user CLAUDE.md was replaced"
[ "$(cat "$home_c/.claude/CLAUDE.md")" = "USER-OWN-INSTRUCTIONS" ] || fail "user CLAUDE.md content changed"
[ "$(readlink "$home_c/.local/bin/oh-my-ai")" = "$other_cli" ] || fail "existing CLI symlink was repointed"
[ ! -e "$home_c/.codex/AGENTS.md" ] || fail "install wrote Codex files despite conflict"
[ ! -e "$home_c/.agents/skills/dev-main-flow" ] || fail "install wrote skills despite conflict"
echo "ok: conflicts stop the install, nothing is overwritten or created"

echo "== C2. existing user skill directory is preserved"
home_s="$TEMP_ROOT/skill-conflict-home"
mkdir -p "$home_s/.agents/skills/senior"
printf 'USER-SKILL\n' > "$home_s/.agents/skills/senior/SKILL.md"
if run_isolated "$home_s" "" "$clone_c/install" > "$TEMP_ROOT/skill-conflict.out" 2>&1; then
  cat "$TEMP_ROOT/skill-conflict.out" >&2
  fail "skill conflict install unexpectedly exited 0"
fi
assert_contains "senior: conflict" "$TEMP_ROOT/skill-conflict.out"
[ "$(cat "$home_s/.agents/skills/senior/SKILL.md")" = "USER-SKILL" ] || fail "user skill directory was modified"
[ ! -L "$home_s/.agents/skills/senior" ] || fail "user skill directory was replaced by a symlink"
echo "ok: existing user skill directory is reported as conflict and preserved"

echo "== C3. Core skill root conflict (found only by install-core) stops before any write"
home_r="$TEMP_ROOT/core-root-home"
mkdir -p "$home_r/.claude"
printf 'USER-FILE\n' > "$home_r/.claude/skills"
if run_isolated "$home_r" "" "$clone_c/install" > "$TEMP_ROOT/core-root.out" 2>&1; then
  cat "$TEMP_ROOT/core-root.out" >&2
  fail "core skill root conflict unexpectedly exited 0"
fi
assert_contains "중단" "$TEMP_ROOT/core-root.out"
[ "$(cat "$home_r/.claude/skills")" = "USER-FILE" ] || fail "user skills file was modified"
for written in .claude/CLAUDE.md .codex/AGENTS.md .codex/hooks.json .local/bin/oh-my-ai .local/bin/harness-event .agents; do
  [ ! -e "$home_r/$written" ] && [ ! -L "$home_r/$written" ] || fail "install wrote $written despite a conflict found by install-core"
done
echo "ok: core-root conflict is detected before any HOME write"

echo "== C4. conflict found only by install-shared (work-start skill) stops before any write"
home_w="$TEMP_ROOT/work-start-conflict-home"
mkdir -p "$home_w/.claude/skills/work-start"
printf 'USER-WORK-START\n' > "$home_w/.claude/skills/work-start/SKILL.md"
if run_isolated "$home_w" "" "$clone_c/install" > "$TEMP_ROOT/work-start-conflict.out" 2>&1; then
  cat "$TEMP_ROOT/work-start-conflict.out" >&2
  fail "work-start skill conflict unexpectedly exited 0"
fi
assert_contains "중단" "$TEMP_ROOT/work-start-conflict.out"
assert_contains "work-start" "$TEMP_ROOT/work-start-conflict.out"
[ "$(cat "$home_w/.claude/skills/work-start/SKILL.md")" = "USER-WORK-START" ] || fail "user work-start skill was modified"
for written in .claude/CLAUDE.md .claude/settings.json .codex/AGENTS.md .codex/hooks.json .local/bin/oh-my-ai .local/bin/ohmyai .local/bin/harness-event .agents; do
  [ ! -e "$home_w/$written" ] && [ ! -L "$home_w/$written" ] || fail "install wrote $written despite a conflict found by install-shared"
done
echo "ok: install-shared-only conflict is detected before any HOME write"

echo "== C5. Claude hooks disabled by user settings (found only after install-shared writes) stops before any write"
home_d="$TEMP_ROOT/hooks-disabled-home"
mkdir -p "$home_d/.claude"
printf '{"disableAllHooks": true}\n' > "$home_d/.claude/settings.json"
if run_isolated "$home_d" "" "$clone_c/install" > "$TEMP_ROOT/hooks-disabled.out" 2>&1; then
  cat "$TEMP_ROOT/hooks-disabled.out" >&2
  fail "disabled-hooks install unexpectedly exited 0"
fi
assert_contains "중단" "$TEMP_ROOT/hooks-disabled.out"
assert_contains "disableAllHooks" "$TEMP_ROOT/hooks-disabled.out"
[ "$(cat "$home_d/.claude/settings.json")" = '{"disableAllHooks": true}' ] || fail "user settings.json was modified"
for written in .claude/CLAUDE.md .codex/AGENTS.md .codex/hooks.json .local/bin/oh-my-ai .local/bin/ohmyai .local/bin/harness-event .agents .claude/skills; do
  [ ! -e "$home_d/$written" ] && [ ! -L "$home_d/$written" ] || fail "install wrote $written although Claude hooks are disabled"
done
echo "ok: disabled Claude hooks are reported before any HOME write"

echo "== F. settings hook pre-check must judge with the same logic as the real install (stop before any write)"
# 쓰기 전 점검(judgeBeforeWrite)과 실제 설치(install-shared의 hook merge)가 같은 판단을 써야 한다.
# 점검이 통과했는데 설치가 중간에 실패하면 링크·스킬만 쓰이고 훅은 빠진 부분 설치가 남는다.
check_hook_precheck_stops_before_write() {
  local label="$1"
  local home_dir="$TEMP_ROOT/$label-home"
  local out="$TEMP_ROOT/$label.out"
  local clone_label
  clone_label="$(make_clone "$label")"
  mkdir -p "$home_dir/.claude"
  shift
  "$@" "$home_dir"
  if run_isolated "$home_dir" "" "$clone_label/install" > "$out" 2>&1; then
    cat "$out" >&2
    fail "$label: install unexpectedly exited 0"
  fi
  assert_contains "중단" "$out"
  assert_contains "claude managed hooks" "$out"
  assert_not_contains "충돌 없음." "$out"
  [ ! -e "$home_dir/.claude/CLAUDE.md" ] && [ ! -L "$home_dir/.claude/CLAUDE.md" ] || fail "$label: install wrote CLAUDE.md before stopping"
  [ ! -e "$home_dir/.local/bin/oh-my-ai" ] && [ ! -L "$home_dir/.local/bin/oh-my-ai" ] || fail "$label: install wrote the CLI before stopping"
  [ ! -e "$home_dir/.agents" ] || fail "$label: install wrote skills before stopping"
}

# (a) ~/.claude/settings.json 이 올바른 JSON을 가리키는 심볼릭 링크이고 관리 훅이 없다.
#     설치의 merge 모드는 심볼릭 링크 대상에 훅을 추가하지 않고 거부한다. 점검이 이를 같은 방식으로 판정해야 한다.
set_symlink_settings() {
  local home_dir="$1"
  printf '{}\n' > "$home_dir/real-settings.json"
  ln -s "$home_dir/real-settings.json" "$home_dir/.claude/settings.json"
}
check_hook_precheck_stops_before_write "repro-symlink-settings" set_symlink_settings
[ -L "$TEMP_ROOT/repro-symlink-settings-home/.claude/settings.json" ] || fail "symlink settings was replaced"
[ "$(cat "$TEMP_ROOT/repro-symlink-settings-home/real-settings.json")" = "{}" ] || fail "symlink target settings was modified"
echo "ok: symlinked settings.json with missing hooks is reported before any HOME write"

# (b) SessionEnd 항목이 잘못됐다(hooks 가 배열이 아님). 점검은 앞 항목에서 멈춰 이를 보지 못하고,
#     설치는 SessionEnd 단계에서 실패한다.
set_invalid_sessionend() {
  local home_dir="$1"
  printf '%s\n' '{"hooks":{"SessionEnd":[{"hooks":"not-an-array"}]}}' > "$home_dir/.claude/settings.json"
}
check_hook_precheck_stops_before_write "repro-invalid-sessionend" set_invalid_sessionend
[ "$(cat "$TEMP_ROOT/repro-invalid-sessionend-home/.claude/settings.json")" = '{"hooks":{"SessionEnd":[{"hooks":"not-an-array"}]}}' ] || fail "user settings.json was modified"
echo "ok: invalid SessionEnd entry is reported before any HOME write"

echo "== C5. git pre-commit hook result reaches the last line"
[ -e "$clone/.git/hooks/pre-commit" ] || fail "fresh ./install did not link the git pre-commit hook"
clone_g="$(make_clone git-hook)"
home_g="$TEMP_ROOT/git-hook-home"
mkdir -p "$home_g" "$clone_g/.git/hooks"
printf '#!/bin/sh\n# user hook\n' > "$clone_g/.git/hooks/pre-commit"
run_isolated "$home_g" "" "$clone_g/install" > "$TEMP_ROOT/git-hook-user.out" 2>&1 \
  || { cat "$TEMP_ROOT/git-hook-user.out" >&2; fail "a user git hook stopped ./install"; }
grep -q '# user hook' "$clone_g/.git/hooks/pre-commit" || fail "user git hook was replaced"
rm -f -- "$clone_g/.git/hooks/pre-commit" "$clone_g/hooks/pre-commit"
run_isolated "$home_g" "" "$NODE_BIN" "$clone_g/scripts/oh-my-ai.mjs" install --apply > "$TEMP_ROOT/git-hook-missing.out" 2>&1 \
  || { cat "$TEMP_ROOT/git-hook-missing.out" >&2; fail "a missing hook source made install --apply fail"; }
assert_contains "ohmyai install: WARN (" "$TEMP_ROOT/git-hook-missing.out"
assert_not_contains "ohmyai install: OK" "$TEMP_ROOT/git-hook-missing.out"
echo "ok: user git hook does not stop ./install, and an unlinked hook is not reported as OK"

echo "== D. oh-my-ai update --apply refuses a dirty tree"
# update의 안전 규칙은 scripts/lib/oh-my-ai-facade.mjs(master)가 정본이다. 여기서는 그 규칙이 설치 경로와 함께 유지되는지만 확인한다.
clone_u="$(make_clone update)"
home_u="$TEMP_ROOT/update-home"
mkdir -p "$home_u"
git -C "$clone_u" checkout -q -B master
head_before="$(git -C "$clone_u" rev-parse HEAD)"
printf 'local edit\n' >> "$clone_u/README.md"
if run_isolated "$home_u" "" "$NODE_BIN" "$clone_u/scripts/oh-my-ai.mjs" update --apply > "$TEMP_ROOT/update-dirty.out" 2>&1; then
  cat "$TEMP_ROOT/update-dirty.out" >&2
  fail "update --apply on dirty tree exited 0"
fi
assert_contains "working tree is dirty" "$TEMP_ROOT/update-dirty.out"
[ "$(git -C "$clone_u" rev-parse HEAD)" = "$head_before" ] || fail "update moved HEAD on dirty tree"
[ ! -e "$home_u/.local/bin/oh-my-ai" ] || fail "update linked CLI on dirty tree"
echo "ok: update --apply refuses a dirty tree without moving HEAD or linking anything"

echo "== E. oh-my-ai update (check only) is read-only"
git -C "$clone_u" checkout -q -- README.md
snap_before="$(snapshot "$home_u")"
run_isolated "$home_u" "" "$NODE_BIN" "$clone_u/scripts/oh-my-ai.mjs" update > "$TEMP_ROOT/update-check.out" 2>&1 \
  || { cat "$TEMP_ROOT/update-check.out" >&2; fail "update check exited nonzero"; }
assert_contains "update check" "$TEMP_ROOT/update-check.out"
[ "$(snapshot "$home_u")" = "$snap_before" ] || fail "update check changed HOME"
[ "$(git -C "$clone_u" rev-parse HEAD)" = "$head_before" ] || fail "update check moved HEAD"
echo "ok: update without --apply only reports and changes nothing"

echo "PASS: one-command install/update fixtures"
