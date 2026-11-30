#!/usr/bin/env bash
set -euo pipefail

REPO="$(cd "$(dirname "$0")" && pwd)"
CLAUDE_DIR="${CLAUDE_DIR:-$HOME/.claude}"
CODEX_DIR="${CODEX_DIR:-$HOME/.codex}"
AGENT_DIR="${AGENT_DIR:-$HOME/.agents}"
LOCAL_BIN="${LOCAL_BIN:-$HOME/.local/bin}"
MODE="install-shared"
PROFILE_NAME="${PROFILE:-}"
DRY_RUN=0
STRICT=0
DOCTOR_FAIL_COUNT=0
INSTALL_FAILURE=0
DEV_MAIN_WITH_HANDOFF=0
DEV_MAIN_WITH_RECORD_SYNC=0
DEV_MAIN_WITH_SPEC=0
WITH_IDS=""
CORE_FAIL=0
CORE_LINKED=0
CORE_READY=0
CORE_PLANNED=0
CORE_SKIPPED=0

usage() {
  cat <<'EOF'
usage:
  setup.sh --doctor [--strict]
  setup.sh --doctor-dev-main-flow
  setup.sh --install-shared [--dry-run]
  setup.sh --install-core [--with <skill-id>]... [--dry-run]
  setup.sh --install-dev-main-flow [--with-handoff] [--with-record-sync] [--with-spec] [--dry-run]
  setup.sh --init-profile --profile <name> [--dry-run]
  setup.sh --install-profile --profile <name> [--dry-run]

Profile onboarding flow:
  1. make init-profile PROFILE=<name>   — scaffold profiles/local/<name>/ from example
  2. edit profiles/local/<name>/        — fill in <placeholder> values
  3. make install-profile PROFILE=<name> — link executable scripts to ~/.local/bin/
  4. make doctor                         — verify install state

Policy:
  - Existing ~/.claude/skills and ~/.agents/skills are never overwritten.
  - Existing JSON settings are preserved; only recognised oh-my-ai Hook operations are merged.
  - A disabled Runtime is reported as incomplete and is never enabled automatically.
  - Codex hook trust is not readable from the CLI; verify it manually with /hooks.
  - Profiles are opt-in. Use profiles/example for templates and profiles/local/<name> for private local profiles.
  - profiles/local/ is gitignored. Never commit real account values or tokens.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --doctor) MODE="doctor" ;;
    --doctor-dev-main-flow) MODE="doctor-dev-main-flow" ;;
    --install-shared) MODE="install-shared" ;;
    --install-core) MODE="install-core" ;;
    --with)
      shift
      if [ -z "${1:-}" ]; then echo "--with requires a skill id" >&2; exit 2; fi
      WITH_IDS="$WITH_IDS$1
"
      ;;
    --install-dev-main-flow) MODE="install-dev-main-flow" ;;
    --with-handoff) DEV_MAIN_WITH_HANDOFF=1 ;;
    --with-record-sync) DEV_MAIN_WITH_RECORD_SYNC=1 ;;
    --with-spec) DEV_MAIN_WITH_SPEC=1 ;;
    --init-profile) MODE="init-profile" ;;
    --install-profile) MODE="install-profile" ;;
    --profile) shift; PROFILE_NAME="${1:-}" ;;
    --dry-run) DRY_RUN=1 ;;
    --strict) STRICT=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if { [ "$DEV_MAIN_WITH_HANDOFF" -eq 1 ] || [ "$DEV_MAIN_WITH_RECORD_SYNC" -eq 1 ] || [ "$DEV_MAIN_WITH_SPEC" -eq 1 ]; } && [ "$MODE" != "install-dev-main-flow" ]; then
  echo "--with-handoff, --with-record-sync and --with-spec require --install-dev-main-flow" >&2
  exit 2
fi
if [ -n "$WITH_IDS" ] && [ "$MODE" != "install-core" ]; then
  echo "--with requires --install-core" >&2
  exit 2
fi

say() { printf '%s\n' "$*"; }
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    say "DRY-RUN: $*"
  else
    "$@"
  fi
}

same_link() {
  [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]
}

same_managed_path() {
  src="$1"
  dest="$2"
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const fs = require("fs"); process.exit(fs.realpathSync(process.argv[1]) === fs.realpathSync(process.argv[2]) ? 0 : 1)' "$src" "$dest" >/dev/null 2>&1
}

entrypoint_status() {
  src="$1"
  dest="$2"
  if [ ! -f "$src" ] || [ ! -x "$src" ]; then
    printf '%s\n' "incomplete"
  elif same_managed_path "$src" "$dest" && [ -x "$dest" ]; then
    printf '%s\n' "ready"
  elif [ -L "$dest" ] && [ ! -e "$dest" ]; then
    printf '%s\n' "incomplete"
  elif [ -e "$dest" ] || [ -L "$dest" ]; then
    printf '%s\n' "conflict"
  else
    printf '%s\n' "incomplete"
  fi
}

# Skill Source 디렉터리는 discovery CLI(--resolve)로만 찾는다. skills/<id> 경로를 직접 조립하지 않는다.
# 실패(없음·중복·발견 오류·node 없음)면 빈 출력과 비정상 종료를 돌려준다.
resolve_skill_source() {
  command -v node >/dev/null 2>&1 || return 1
  node "$REPO/scripts/lib/skill-discovery.mjs" --resolve "$1" --root "$REPO"
}

# 이동된 Skill의 옛 flat 경로(skills/<id>)를 가리키는 링크인지. 옛 경로 != 현재 Source 일 때만 참이다.
# 참이면 자동 재연결하지 않고 stale-source로 보고만 한다(조용한 덮어쓰기 금지).
is_stale_source_link() {
  dest="$1"
  skill_id="$2"
  resolved="$3"
  [ -L "$dest" ] || return 1
  [ -n "$resolved" ] || return 1
  old="$REPO/skills/$skill_id"
  [ "$(readlink "$dest")" = "$old" ] && [ "$resolved" != "$old" ]
}

work_start_skill_status() {
  dest="$1"
  src="$(resolve_skill_source work-start 2>/dev/null)" || src=""
  if [ ! -f "$src/SKILL.md" ]; then
    printf '%s\n' "incomplete"
  elif same_managed_path "$src" "$dest"; then
    printf '%s\n' "ready"
  elif is_stale_source_link "$dest" work-start "$src"; then
    printf '%s\n' "stale-source"
  elif [ -L "$dest" ] && [ ! -e "$dest" ]; then
    printf '%s\n' "incomplete"
  elif [ -e "$dest" ] || [ -L "$dest" ]; then
    printf '%s\n' "conflict"
  else
    printf '%s\n' "incomplete"
  fi
}

work_start_engine_status() {
  entry_status="$(entrypoint_status "$REPO/scripts/oh-my-ai.mjs" "$LOCAL_BIN/oh-my-ai")"
  engine="$REPO/scripts/work-start.sh"
  if [ "$entry_status" != "ready" ] || [ ! -f "$engine" ] || [ ! -x "$engine" ]; then
    printf '%s\n' "incomplete"
    return 0
  fi

  # Read-only behavior probe: a managed entry must reject an empty task with
  # the documented parser status before it can resolve or execute the Engine.
  set +e
  "$LOCAL_BIN/oh-my-ai" work-start >/dev/null 2>&1
  entry_probe_status=$?
  set -e
  if [ "$entry_probe_status" -ne 2 ]; then
    printf '%s\n' "incomplete"
  else
    printf '%s\n' "ready"
  fi
}

work_start_runtime_contract_status() {
  runtime="$1"
  skill_dir="$2"
  skill="$skill_dir/SKILL.md"
  if [ ! -f "$skill" ] || ! command -v node >/dev/null 2>&1 \
    || [ ! -f "$REPO/scripts/check-work-start-runtime-contract.mjs" ]; then
    printf '%s\n' "incomplete"
  elif node "$REPO/scripts/check-work-start-runtime-contract.mjs" --runtime "$runtime" --skill "$skill" >/dev/null 2>&1; then
    printf '%s\n' "ready"
  else
    printf '%s\n' "incomplete"
  fi
}

runtime_hook_status() {
  runtime="$1"
  source="$2"
  target="$3"
  if ! command -v node >/dev/null 2>&1 || [ ! -f "$REPO/scripts/merge-runtime-hooks.mjs" ]; then
    printf '%s\n' "incomplete"
    return 0
  fi
  if ! status="$(node "$REPO/scripts/merge-runtime-hooks.mjs" --mode check --runtime "$runtime" --source "$source" --target "$target" 2>/dev/null)"; then
    status="conflict"
  fi
  case "$status" in
    ready|incomplete|conflict) printf '%s\n' "$status" ;;
    *) printf '%s\n' "conflict" ;;
  esac
}

runtime_hooks_enabled_status() {
  runtime="$1"
  target="$2"
  if ! command -v node >/dev/null 2>&1 || [ ! -f "$REPO/scripts/merge-runtime-hooks.mjs" ]; then
    printf '%s\n' "unknown"
    return 0
  fi
  if [ "$runtime" = "codex" ]; then
    config="$CODEX_DIR/config.toml"
  else
    config=""
  fi
  if ! status="$(node "$REPO/scripts/merge-runtime-hooks.mjs" --mode enabled --runtime "$runtime" --target "$target" --config "$config" 2>/dev/null)"; then
    status="unknown"
  fi
  case "$status" in
    enabled|disabled|unknown) printf '%s\n' "$status" ;;
    *) printf '%s\n' "unknown" ;;
  esac
}

combined_status() {
  has_incomplete=0
  for status in "$@"; do
    [ "$status" != "conflict" ] || { printf '%s\n' "conflict"; return 0; }
    [ "$status" != "ready" ] && has_incomplete=1
  done
  [ "$has_incomplete" -eq 0 ] && printf '%s\n' "configured" || printf '%s\n' "incomplete"
}

runtime_status() {
  runtime="$1"
  cli_status="$(entrypoint_status "$REPO/scripts/oh-my-ai.mjs" "$LOCAL_BIN/oh-my-ai")"
  engine_status="$(work_start_engine_status)"
  if [ "$runtime" = "claude" ]; then
    event_status="$(entrypoint_status "$REPO/scripts/harness-event.mjs" "$LOCAL_BIN/harness-event")"
    hook_status="$(runtime_hook_status claude "$REPO/claude/settings.json" "$CLAUDE_DIR/settings.json")"
    activation_status="$(runtime_hooks_enabled_status claude "$CLAUDE_DIR/settings.json")"
    skill_status="$(work_start_skill_status "$CLAUDE_DIR/skills/work-start")"
    skill_contract_status="$(work_start_runtime_contract_status claude "$CLAUDE_DIR/skills/work-start")"
    [ "$activation_status" = "enabled" ] && activation_status="ready" || activation_status="incomplete"
    combined_status "$cli_status" "$engine_status" "$event_status" "$hook_status" "$skill_status" "$skill_contract_status" "$activation_status"
  else
    hook_status="$(runtime_hook_status codex "$REPO/codex/hooks.json" "$CODEX_DIR/hooks.json")"
    activation_status="$(runtime_hooks_enabled_status codex "$CODEX_DIR/hooks.json")"
    skill_status="$(work_start_skill_status "$AGENT_DIR/skills/work-start")"
    skill_contract_status="$(work_start_runtime_contract_status codex "$AGENT_DIR/skills/work-start")"
    [ "$activation_status" = "enabled" ] && activation_status="ready" || activation_status="incomplete"
    combined_status "$cli_status" "$engine_status" "$hook_status" "$skill_status" "$skill_contract_status" "$activation_status"
  fi
}

install_runtime_hooks() {
  runtime="$1"
  source="$2"
  target="$3"
  label="$4"
  if [ "$DRY_RUN" -eq 1 ]; then
    say "DRY-RUN: node $REPO/scripts/merge-runtime-hooks.mjs --mode merge --runtime $runtime --source $source --target $target"
    return 0
  fi
  if ! command -v node >/dev/null 2>&1; then
    say "conflict: $label requires node to safely merge managed hooks"
    INSTALL_FAILURE=1
    return 0
  fi
  if result="$(node "$REPO/scripts/merge-runtime-hooks.mjs" --mode merge --runtime "$runtime" --source "$source" --target "$target" 2>&1)"; then
    say "$label: $result"
  else
    say "conflict: $label was not changed"
    say "      $result"
    INSTALL_FAILURE=1
  fi
}

install_work_start_skill() {
  runtime="$1"
  dest="$2"
  source="$(resolve_skill_source work-start 2>/dev/null)" || source=""
  label="$runtime work-start skill"
  if [ ! -f "$source/SKILL.md" ]; then
    say "incomplete: $label source missing or not resolvable by skill-discovery"
    INSTALL_FAILURE=1
    return 0
  fi
  if same_managed_path "$source" "$dest"; then
    say "ok: $label already managed"
    return 0
  fi
  if is_stale_source_link "$dest" work-start "$source"; then
    say "stale-source: $label was $(readlink "$dest") (old flat path; skill now at $source)"
    say "      preserving it; remove the old link intentionally, then re-run install"
    INSTALL_FAILURE=1
    return 0
  fi
  if [ -L "$dest" ] && [ ! -e "$dest" ]; then
    say "stale: $label was $(readlink "$dest") (missing) — relinking to $source"
    run rm -f "$dest"
    run ln -s "$source" "$dest"
    if [ "$DRY_RUN" -eq 1 ]; then say "would link: $label -> $source"; else say "linked: $label -> $source"; fi
    return 0
  fi
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    say "conflict: $label exists and does not point to this repository ($dest)"
    say "      preserving the existing skill; choose a different name or replace it intentionally"
    INSTALL_FAILURE=1
    return 0
  fi
  run mkdir -p "$(dirname "$dest")"
  run ln -s "$source" "$dest"
  if [ "$DRY_RUN" -eq 1 ]; then say "would link: $label -> $source"; else say "linked: $label -> $source"; fi
}

path_state() {
  path="$1"
  target="${2:-}"
  if [ -L "$path" ]; then
    link="$(readlink "$path")"
    if [ ! -e "$path" ]; then
      # install-shared can only relink when the managed source still exists.
      # If the source is gone it skips, so recommending it would leave the user
      # stuck in strict failure with no way out. Branch on source existence.
      if [ -n "$target" ] && [ -e "$target" ]; then
        say "dangling: $path -> $link (missing) — link preserved; resolve the conflict yourself before running make install-shared"
      elif [ -n "$target" ]; then
        say "dangling: $path -> $link (missing) — source $target is also missing; install-shared will skip this path"
        say "      to clear it: rm '$path'   (then restore $target and run make install-shared to re-create the link)"
      else
        say "dangling: $path -> $link (missing) — unmanaged link with no known source"
        say "      to clear it: rm '$path'"
      fi
      DOCTOR_FAIL_COUNT=$((DOCTOR_FAIL_COUNT + 1))
    elif [ -n "$target" ] && [ "$link" = "$target" ]; then
      say "managed: $path -> $link"
    else
      say "exists-symlink: $path -> $link"
    fi
  elif [ -e "$path" ]; then
    say "exists-local: $path"
  else
    say "missing: $path"
  fi
}

report_runtime_readiness() {
  runtime="$1"
  status="$(runtime_status "$runtime")"
  case "$runtime" in
    claude) runtime_label="Claude" ;;
    codex) runtime_label="Codex" ;;
    *) runtime_label="$runtime" ;;
  esac
  case "$status" in
    configured)
      say "$runtime_label: configured"
      if [ "$runtime" = "codex" ]; then
        say "      trust: unverified — review the installed hook in Codex /hooks; oh-my-ai does not auto-approve trust"
      fi
      ;;
    incomplete)
      say "$runtime_label: incomplete"
      activation_status="$(runtime_hooks_enabled_status "$runtime" "$([ "$runtime" = "claude" ] && printf '%s' "$CLAUDE_DIR/settings.json" || printf '%s' "$CODEX_DIR/hooks.json")")"
      case "$activation_status" in
        disabled)
          if [ "$runtime" = "claude" ]; then
            say "      hooks are disabled by $CLAUDE_DIR/settings.json (disableAllHooks=true); set it to false or remove it, then retry"
          else
            say "      hooks are disabled by $CODEX_DIR/config.toml ([features] hooks = false); set it to true or remove it, then retry"
          fi
          ;;
        unknown)
          say "      hook activation could not be verified from the Runtime configuration"
          ;;
        *)
          say "      required oh-my-ai entrypoint, installed work-start Engine boundary, managed hooks, or work-start skill is missing"
          ;;
      esac
      DOCTOR_FAIL_COUNT=$((DOCTOR_FAIL_COUNT + 1))
      ;;
    conflict)
      say "$runtime_label: conflict"
      say "      an existing config or work-start path was preserved because it is not managed by this repository"
      DOCTOR_FAIL_COUNT=$((DOCTOR_FAIL_COUNT + 1))
      ;;
  esac
}

show_profile_skills() {
  profile_dir="$1"
  skills_dir="$profile_dir/skills"
  rel_skills_dir="${skills_dir#$REPO/}"

  if [ -d "$skills_dir" ]; then
    say "profile private skills: $rel_skills_dir (exists)"
    found_skill=0
    for d in "$skills_dir"/*; do
      [ -d "$d" ] || continue
      if [ -f "$d/SKILL.md" ]; then
        found_skill=1
        say "  private skill: $(basename "$d")"
      fi
    done
    if [ "$found_skill" -eq 0 ]; then
      say "  no private skills with SKILL.md found"
    fi
    say "  note: private skills are gitignored and not automatically installed or linked."
    say "        connect them manually or add an explicit opt-in installer later."
  else
    say "missing: $rel_skills_dir (optional private skills)"
  fi
}

safe_link() {
  src="$1"
  dest="$2"
  label="${3:-$dest}"
  if [ ! -e "$src" ]; then
    say "skip: $label source missing ($src)"
    return 0
  fi
  if same_link "$dest" "$src"; then
    say "ok: $label already managed"
    return 0
  fi
  # A missing target does not establish who owns a link. Preserve it.
  if [ -L "$dest" ] && [ ! -e "$dest" ]; then
    say "FAIL: $label has a dangling link at $dest -> $(readlink "$dest") (preserved; resolve the conflict yourself)"
    INSTALL_FAILURE=1
    return 0
  fi
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    say "skip: $label exists; not overwriting ($dest)"
    say "      manual options: keep as-is, back it up yourself, or merge/link intentionally"
    return 0
  fi
  run mkdir -p "$(dirname "$dest")"
  run ln -s "$src" "$dest"
  if [ "$DRY_RUN" -eq 1 ]; then say "would link: $label -> $src"; else say "linked: $label -> $src"; fi
}

git_hook_path() {
  hp="$(git -C "$REPO" rev-parse --git-path hooks/pre-commit 2>/dev/null || true)"
  [ -n "$hp" ] || return 1
  case "$hp" in
    /*) printf '%s\n' "$hp" ;;
    *) printf '%s\n' "$REPO/$hp" ;;
  esac
}

git_hook_relative_target() {
  # $1 = directory the symlink will live in
  if command -v realpath >/dev/null 2>&1 && rel="$(realpath --relative-to="$1" "$REPO/hooks/pre-commit" 2>/dev/null)"; then
    printf '%s\n' "$rel"
  else
    printf '%s\n' "$REPO/hooks/pre-commit"
  fi
}

install_git_hook() {
  hook_src="$REPO/hooks/pre-commit"
  if [ ! -f "$hook_src" ]; then
    say "skip: git pre-commit hook source missing ($hook_src)"
    return 0
  fi

  hook_path="$(git_hook_path)" || {
    say "skip: not inside a git repository; cannot install git pre-commit hook"
    return 0
  }
  hook_dir="$(dirname "$hook_path")"
  run mkdir -p "$hook_dir"

  if [ -e "$hook_path" ] && [ ! -L "$hook_path" ]; then
    say "warn: $hook_path exists and is not a symlink; leaving your manual pre-commit hook in place"
    return 0
  fi

  hook_target="$(git_hook_relative_target "$hook_dir")"
  safe_link "$hook_target" "$hook_path" "git pre-commit hook"
}

# 디렉터리 전체 링크(<root> -> $REPO/skills)인지. 그런 링크는 core/, library/ 그룹 디렉터리를 가짜 Skill로 노출한다.
# 읽기만 한다. 참이어도 링크를 고치거나 지우지 않는다.
is_legacy_dir_link() {
  dir="$1"
  [ -L "$dir" ] || return 1
  link="$(readlink "$dir")"
  if [ "$link" = "$REPO/skills" ]; then
    return 0
  fi
  if real_target="$(cd "$(dirname "$dir")" 2>/dev/null && cd -P "$link" 2>/dev/null && pwd -P)" \
    && [ "$real_target" = "$(cd -P "$REPO/skills" && pwd -P)" ]; then
    return 0
  fi
  return 1
}

# 발견된 Skill ID 목록(한 줄에 하나). 실패하면 비정상 종료한다.
repo_skill_names() {
  command -v node >/dev/null 2>&1 || return 1
  node "$REPO/scripts/lib/skill-discovery.mjs" --list --format names --root "$REPO"
}

# 한 Skill ID의 노출 링크 상태 (read-only). 출력: ready | absent | stale-source | dangling | conflict
skill_link_state() {
  dest="$1"
  skill_id="$2"
  source="$3"
  if [ -L "$dest" ]; then
    if [ -n "$source" ] && [ "$(readlink "$dest")" = "$source" ]; then
      printf '%s\n' "ready"
    elif is_stale_source_link "$dest" "$skill_id" "$source"; then
      printf '%s\n' "stale-source"
    elif [ ! -e "$dest" ]; then
      printf '%s\n' "dangling"
    else
      printf '%s\n' "conflict"
    fi
  elif [ -e "$dest" ]; then
    printf '%s\n' "conflict"
  else
    printf '%s\n' "absent"
  fi
}

# Runtime Skill 루트($1 = 라벨, $2 = 루트 경로)의 Skill별 링크 상태를 보고한다.
# 설치된(absent가 아닌) Skill만 상태를 출력하고, 나머지는 개수만 센다. 실패 상태는 strict 실패로 센다.
doctor_skill_links() {
  label="$1"
  root="$2"
  say "$label skill links ($root):"
  if is_legacy_dir_link "$root"; then
    say "  legacy-dir-link: $root -> $(readlink "$root") (warning: grouped dirs core/ and library/ would be exposed as bogus skills)"
    say "      per-skill links are not checked under a directory link; remove that link yourself, then re-run install (doctor never changes it)"
    return 0
  fi
  if ! skill_names="$(repo_skill_names 2>/dev/null)"; then
    say "  discovery: failed (run: node scripts/lib/skill-discovery.mjs --check)"
    DOCTOR_FAIL_COUNT=$((DOCTOR_FAIL_COUNT + 1))
    return 0
  fi
  absent_count=0
  installed_count=0
  while IFS= read -r skill_id; do
    [ -n "$skill_id" ] || continue
    source_dir="$(resolve_skill_source "$skill_id" 2>/dev/null)" || source_dir=""
    state="$(skill_link_state "$root/$skill_id" "$skill_id" "$source_dir")"
    if [ "$state" = "absent" ]; then
      absent_count=$((absent_count + 1))
      continue
    fi
    installed_count=$((installed_count + 1))
    say "  $skill_id: $state"
    if [ "$state" != "ready" ]; then
      DOCTOR_FAIL_COUNT=$((DOCTOR_FAIL_COUNT + 1))
    fi
  done <<SKILL_NAMES
$skill_names
SKILL_NAMES
  say "  installed: $installed_count, not installed: $absent_count (optional)"
}

doctor() {
  say "=== oh-my-ai doctor (read-only) ==="
  path_state "$CLAUDE_DIR/CLAUDE.md" "$REPO/claude/CLAUDE.md"
  path_state "$CLAUDE_DIR/agents" "$REPO/claude/agents"
  path_state "$CODEX_DIR/AGENTS.md" "$REPO/AGENTS.md"
  doctor_skill_links "Claude" "$CLAUDE_DIR/skills"
  doctor_skill_links "Codex" "$AGENT_DIR/skills"
  path_state "$LOCAL_BIN/oh-my-ai" "$REPO/scripts/oh-my-ai.mjs"
  path_state "$LOCAL_BIN/ohmyai" "$REPO/scripts/oh-my-ai.mjs"
  path_state "$LOCAL_BIN/harness-event" "$REPO/scripts/harness-event.mjs"
  if [ -f "$REPO/scripts/work-start.sh" ] && [ -x "$REPO/scripts/work-start.sh" ]; then
    say "work-start engine: $REPO/scripts/work-start.sh (executable)"
  else
    say "work-start engine: incomplete ($REPO/scripts/work-start.sh must exist and be executable)"
  fi
  say ""
  say "=== Runtime readiness ==="
  report_runtime_readiness claude
  report_runtime_readiness codex
  hook_path="$(git_hook_path 2>/dev/null || true)"
  if [ -n "$hook_path" ]; then
    hook_dir="$(dirname "$hook_path")"
    path_state "$hook_path" "$(git_hook_relative_target "$hook_dir")"
  fi
  say ""
  say "Core hooks are merged additively; work-start is installed as an individual skill path. Codex trust remains a manual /hooks check."
  say ""
  if [ -n "${HARNESS_PROFILE:-}" ]; then
    profile_local="$REPO/profiles/local/$HARNESS_PROFILE"
    if [ -d "$profile_local" ]; then
      say "profile: profiles/local/$HARNESS_PROFILE (exists)"
      show_profile_skills "$profile_local"
      for f in "$profile_local"/*.sh; do
        [ -f "$f" ] || continue
        script_name="$(basename "$f")"
        path_state "$LOCAL_BIN/$script_name" "$f"
      done
    else
      say "missing: profiles/local/$HARNESS_PROFILE — run: make init-profile PROFILE=$HARNESS_PROFILE"
    fi
  else
    say "hint: set HARNESS_PROFILE=<name> to use a local profile (optional — see profiles/example/)"
  fi

  if [ "$STRICT" -eq 1 ] && [ "$DOCTOR_FAIL_COUNT" -gt 0 ]; then
    return 1
  fi
}

install_shared() {
  say "=== oh-my-ai install-shared (non-destructive) ==="
  run "$REPO/scripts/render-instructions.sh"
  run mkdir -p "$CLAUDE_DIR" "$CODEX_DIR" "$AGENT_DIR" "$LOCAL_BIN"

  safe_link "$REPO/claude/CLAUDE.md" "$CLAUDE_DIR/CLAUDE.md" "Claude instruction"
  safe_link "$REPO/AGENTS.md" "$CODEX_DIR/AGENTS.md" "Codex instruction"
  if [ "$DRY_RUN" -ne 1 ]; then
    for instruction_pair in claude codex; do
      if [ "$instruction_pair" = claude ]; then
        instruction_source="$REPO/claude/CLAUDE.md"; instruction_target="$CLAUDE_DIR/CLAUDE.md"
      else
        instruction_source="$REPO/AGENTS.md"; instruction_target="$CODEX_DIR/AGENTS.md"
      fi
      if ! same_managed_path "$instruction_source" "$instruction_target"; then
        say "FAIL: $instruction_pair instruction is not linked; existing path preserved ($instruction_target)"
        INSTALL_FAILURE=1
      fi
    done
  fi
  safe_link "$REPO/scripts/oh-my-ai.mjs" "$LOCAL_BIN/oh-my-ai" "oh-my-ai"
  safe_link "$REPO/scripts/oh-my-ai.mjs" "$LOCAL_BIN/ohmyai" "ohmyai"
  if [ "$DRY_RUN" -ne 1 ] && ! same_managed_path "$REPO/scripts/oh-my-ai.mjs" "$LOCAL_BIN/ohmyai"; then
    say "FAIL: ohmyai entry is not linked; existing path preserved ($LOCAL_BIN/ohmyai)"
    INSTALL_FAILURE=1
  fi
  safe_link "$REPO/scripts/harness-event.mjs" "$LOCAL_BIN/harness-event" "harness-event"
  install_runtime_hooks claude "$REPO/claude/settings.json" "$CLAUDE_DIR/settings.json" "Claude managed hooks"
  install_runtime_hooks codex "$REPO/codex/hooks.json" "$CODEX_DIR/hooks.json" "Codex managed hooks"
  install_work_start_skill Claude "$CLAUDE_DIR/skills/work-start"
  install_work_start_skill Codex "$AGENT_DIR/skills/work-start"
  safe_link "$REPO/claude/agents" "$CLAUDE_DIR/agents" "Claude shared agents"
  install_git_hook

  if [ "$DRY_RUN" -eq 1 ]; then
    say "Claude: dry-run"
    say "Codex: dry-run"
    [ "$INSTALL_FAILURE" -eq 0 ]
    return
  fi

  say "=== Runtime installation summary ==="
  claude_status="$(runtime_status claude)"
  codex_status="$(runtime_status codex)"
  say "Claude: $claude_status"
  say "Codex: $codex_status"
  if [ "$claude_status" = "incomplete" ] && [ "$(runtime_hooks_enabled_status claude "$CLAUDE_DIR/settings.json")" = "disabled" ]; then
    say "      Claude hooks are disabled by $CLAUDE_DIR/settings.json (disableAllHooks=true); preserving the setting"
  fi
  if [ "$codex_status" = "incomplete" ] && [ "$(runtime_hooks_enabled_status codex "$CODEX_DIR/hooks.json")" = "disabled" ]; then
    say "      Codex hooks are disabled by $CODEX_DIR/config.toml ([features] hooks = false); preserving the setting"
  fi
  if [ "$claude_status" != "configured" ] || [ "$codex_status" != "configured" ]; then
    INSTALL_FAILURE=1
  fi
  if [ "$INSTALL_FAILURE" -ne 0 ]; then
    say "=== incomplete: existing user files were preserved; no manual merge was applied automatically ==="
    return 1
  fi
  say "=== done: Runtime hook definitions are configured and work-start was installed without replacing existing directories ==="
  say "Codex trust: unverified — review the installed hook in Codex /hooks before relying on execution."
}

# Core Skill 노출 링크 (install --apply 의 2단계). Tier 목록은 skill-discovery 가 준다. 이 파일에는 목록이 없다.
# 규칙: absent 만 새로 링크한다. ready 는 그대로 둔다. 그 밖(사용자 디렉터리·파일, 옛 링크, 깨진 링크)은
#       FAIL 로 보고만 하고 건드리지 않는다. 실패가 하나라도 있으면 exit 1.
# 출력: FAIL: 줄 = 실패 목록 (ohmyai 가 PARTIAL 요약에 모은다), 마지막 줄 CORE-LINKS: 요약.
core_root_check() {
  label="$1"
  root="$2"
  # 루트가 막히면 그 런타임의 Core 링크는 전부 건너뛰므로, 실패 1건으로 집계해 exit 1 이 되게 한다.
  if is_legacy_dir_link "$root"; then
    say "FAIL: $label skills root is a legacy directory link ($root -> $(readlink "$root")); remove that link yourself, then re-run install"
    CORE_FAIL=$((CORE_FAIL + 1))
    return 1
  fi
  if [ -e "$root" ] && [ ! -d "$root" ]; then
    say "FAIL: $label skills root is not a directory ($root)"
    CORE_FAIL=$((CORE_FAIL + 1))
    return 1
  fi
  return 0
}

# Codex 는 명시 전용(disable-model-invocation: true) Skill 을 암묵 호출할 수 있다.
# 그래서 Skill 디렉터리에 agents/openai.yaml 의 allow_implicit_invocation: false 가 없으면 Codex 루트 링크를 건너뛴다.
# 반환 0 = 정책 공백. 읽기만 한다. (scripts/lib/oh-my-ai-facade.mjs codexPolicyGap 과 같은 규칙)
codex_policy_gap() {
  skill_dir="$1"
  if ! awk 'NR>1 && /^---[ \t]*$/ {exit} NR>1 && /^disable-model-invocation:[ \t]*true[ \t]*$/ {found=1} END {exit found ? 0 : 1}' "$skill_dir/SKILL.md" 2>/dev/null; then
    return 1
  fi
  if [ -f "$skill_dir/agents/openai.yaml" ] \
    && grep -Eq '^[[:space:]]+allow_implicit_invocation:[[:space:]]*false[[:space:]]*(#.*)?$' "$skill_dir/agents/openai.yaml"; then
    return 1
  fi
  return 0
}

core_link_one() {
  runtime="$1"
  root="$2"
  skill_id="$3"
  dest="$root/$skill_id"
  source_dir="$(resolve_skill_source "$skill_id" 2>/dev/null)" || source_dir=""
  if [ -z "$source_dir" ]; then
    say "FAIL: $runtime $skill_id source is not resolvable (run: node scripts/lib/skill-discovery.mjs --check)"
    CORE_FAIL=$((CORE_FAIL + 1))
    return 0
  fi
  state="$(skill_link_state "$dest" "$skill_id" "$source_dir")"
  if [ "$runtime" = "Codex" ] && codex_policy_gap "$source_dir"; then
    if [ "$state" = "absent" ]; then
      CORE_SKIPPED=$((CORE_SKIPPED + 1))
      say "skip: Codex $skill_id not linked (disable-model-invocation: true without agents/openai.yaml allow_implicit_invocation: false; Codex would invoke it implicitly)"
      return 0
    fi
    CORE_FAIL=$((CORE_FAIL + 1))
    say "FAIL: Codex $skill_id has $state at $dest without an explicit-only policy file (preserved; add agents/openai.yaml allow_implicit_invocation: false or resolve the link yourself)"
    return 0
  fi
  case "$state" in
    ready)
      CORE_READY=$((CORE_READY + 1))
      say "ok: $runtime $skill_id already linked"
      ;;
    absent)
      if [ "$DRY_RUN" -eq 1 ]; then
        CORE_PLANNED=$((CORE_PLANNED + 1))
        say "plan: $runtime $skill_id  $dest -> $source_dir"
      elif mkdir -p "$root" && ln -s "$source_dir" "$dest"; then
        CORE_LINKED=$((CORE_LINKED + 1))
        say "linked: $runtime $skill_id -> $source_dir"
      else
        CORE_FAIL=$((CORE_FAIL + 1))
        say "FAIL: $runtime $skill_id link could not be created ($dest)"
      fi
      ;;
    *)
      CORE_FAIL=$((CORE_FAIL + 1))
      say "FAIL: $runtime $skill_id $state at $dest (not overwritten; move or remove it yourself, then re-run install)"
      ;;
  esac
  return 0
}

install_core_skills() {
  say "=== oh-my-ai install-core (links only; existing user files are never overwritten) ==="
  if ! command -v node >/dev/null 2>&1; then
    say "FAIL: node is required to read the Core tier from skill-discovery"
    return 1
  fi
  if ! core_names="$(node "$REPO/scripts/lib/skill-discovery.mjs" --list --tier core --format names --root "$REPO" 2>/dev/null)"; then
    say "FAIL: skill discovery failed (run: node scripts/lib/skill-discovery.mjs --check)"
    return 1
  fi
  ids="$(printf '%s\n%s\n' "$core_names" "$WITH_IDS" | sed '/^$/d' | sort -u)"
  claude_root="$CLAUDE_DIR/skills"
  codex_root="$AGENT_DIR/skills"
  claude_blocked=0
  codex_blocked=0
  core_root_check Claude "$claude_root" || claude_blocked=1
  core_root_check Codex "$codex_root" || codex_blocked=1
  count=0
  while IFS= read -r skill_id; do
    [ -n "$skill_id" ] || continue
    count=$((count + 1))
    if [ "$claude_blocked" -eq 0 ]; then core_link_one Claude "$claude_root" "$skill_id"; fi
    if [ "$codex_blocked" -eq 0 ]; then core_link_one Codex "$codex_root" "$skill_id"; fi
  done <<IDS
$ids
IDS
  say "CORE-LINKS: ids=$count linked=$CORE_LINKED ready=$CORE_READY planned=$CORE_PLANNED skipped=$CORE_SKIPPED fail=$CORE_FAIL"
  if [ "$CORE_FAIL" -gt 0 ]; then
    return 1
  fi
  return 0
}

dev_main_flow_root_status() {
  if [ -L "$AGENT_DIR" ]; then
    printf '%s\n' "conflict: AGENT_DIR is a symlink ($AGENT_DIR)"
  elif [ -e "$AGENT_DIR" ] && [ ! -d "$AGENT_DIR" ]; then
    printf '%s\n' "conflict: AGENT_DIR is not a directory ($AGENT_DIR)"
  elif [ -L "$AGENT_DIR/skills" ]; then
    printf '%s\n' "conflict: skills path is a symlink ($AGENT_DIR/skills)"
  elif [ -e "$AGENT_DIR/skills" ] && [ ! -d "$AGENT_DIR/skills" ]; then
    printf '%s\n' "conflict: skills path is not a directory ($AGENT_DIR/skills)"
  else
    printf '%s\n' "safe"
  fi
}

dev_main_flow_skill_status() {
  skill_name="$1"
  target_path="$AGENT_DIR/skills/$skill_name"
  root_status="$(dev_main_flow_root_status)"
  source_path=""
  if [ "$root_status" = "safe" ]; then
    source_path="$(resolve_skill_source "$skill_name" 2>/dev/null)" || source_path=""
  fi

  if [ "$root_status" != "safe" ]; then
    printf '%s\n' "blocked: $root_status"
  elif [ -z "$source_path" ] || [ ! -f "$source_path/SKILL.md" ]; then
    printf '%s\n' "source-missing: $skill_name is not resolvable to exactly one Skill source (node scripts/lib/skill-discovery.mjs --check)"
  elif [ -L "$target_path" ]; then
    if [ "$(readlink "$target_path")" = "$source_path" ]; then
      printf '%s\n' "ready"
    elif is_stale_source_link "$target_path" "$skill_name" "$source_path"; then
      printf '%s\n' "stale-source: $(readlink "$target_path") (skill moved to $source_path)"
    elif [ ! -e "$target_path" ]; then
      printf '%s\n' "dangling: $(readlink "$target_path")"
    else
      printf '%s\n' "conflict: symlink points to $(readlink "$target_path")"
    fi
  elif [ -e "$target_path" ]; then
    if [ -d "$target_path" ]; then
      printf '%s\n' "conflict: existing directory"
    else
      printf '%s\n' "conflict: existing file"
    fi
  else
    printf '%s\n' "missing"
  fi
}

dev_main_flow_doctor() {
  local root_status skill_name status source_path target_path core_failures
  core_failures=0
  say "=== dev-main-flow Codex skill paths (read-only) ==="
  root_status="$(dev_main_flow_root_status)"
  if [ "$root_status" = "safe" ]; then
    say "Codex skills root: safe ($AGENT_DIR/skills)"
  else
    say "Codex skills root: $root_status"
  fi

  say "Core skills (required for this install):"
  for skill_name in dev-main-flow adaptive-goal-closure engineering-communication-ko; do
    status="$(dev_main_flow_skill_status "$skill_name")"
    say "  $skill_name: $status"
    if [ "$status" != "ready" ]; then
      core_failures=$((core_failures + 1))
    fi
  done

  say "Optional skills (reported separately; install only when selected):"
  for skill_name in handoff-prompt work-record-sync spec-to-implementation; do
    status="$(dev_main_flow_skill_status "$skill_name")"
    if [ "$status" = "missing" ]; then
      status="not installed (optional)"
    fi
    say "  $skill_name: $status"
  done
  say "Native Skill loading/invocation: NOT_RUN (filesystem links do not prove runtime discovery or execution)"

  if [ "$core_failures" -gt 0 ]; then
    return 1
  fi
}

dev_main_flow_install_one() {
  local skill_name source_path target_path status root_status
  skill_name="$1"
  source_path="$(resolve_skill_source "$skill_name" 2>/dev/null)" || source_path=""
  target_path="$AGENT_DIR/skills/$skill_name"
  status="$(dev_main_flow_skill_status "$skill_name")"

  if [ "$status" = "ready" ]; then
    say "ready: $skill_name already links to this source"
    return 0
  fi
  case "$status" in
    source-missing:*)
      say "blocked: $skill_name source is missing; no target changed"
      INSTALL_FAILURE=1
      return 0
      ;;
    blocked:*)
      say "blocked: $skill_name target root is unsafe; preserving all paths"
      INSTALL_FAILURE=1
      return 0
      ;;
    stale-source:*)
      say "stale-source: $skill_name link points to the old flat path; preserving it (no automatic relink)"
      say "      $status"
      say "      remove that link intentionally, then re-run install"
      INSTALL_FAILURE=1
      return 0
      ;;
    conflict:*|dangling:*)
      say "conflict: $skill_name target is $status; preserving it"
      INSTALL_FAILURE=1
      return 0
      ;;
    missing) ;;
    *)
      say "blocked: unrecognized $skill_name state: $status"
      INSTALL_FAILURE=1
      return 0
      ;;
  esac

  if [ "$DRY_RUN" -eq 1 ]; then
    say "DRY-RUN: would link $target_path -> $source_path"
    return 0
  fi

  root_status="$(dev_main_flow_root_status)"
  if [ "$root_status" != "safe" ]; then
    say "blocked: install root changed before linking $skill_name ($root_status)"
    INSTALL_FAILURE=1
    return 0
  fi
  if ! mkdir -p "$AGENT_DIR/skills"; then
    say "failed: could not create $AGENT_DIR/skills; no link created for $skill_name"
    INSTALL_FAILURE=1
    return 0
  fi
  root_status="$(dev_main_flow_root_status)"
  if [ "$root_status" != "safe" ]; then
    say "blocked: install root changed while preparing $skill_name ($root_status)"
    INSTALL_FAILURE=1
    return 0
  fi
  if ln -s "$source_path" "$target_path"; then
    status="$(dev_main_flow_skill_status "$skill_name")"
    if [ "$status" = "ready" ]; then
      say "linked: $skill_name -> $source_path"
    else
      say "failed: $skill_name link was not ready after creation ($status); existing paths preserved"
      INSTALL_FAILURE=1
    fi
  else
    status="$(dev_main_flow_skill_status "$skill_name")"
    say "conflict: could not create $target_path ($status); existing paths preserved"
    INSTALL_FAILURE=1
  fi
}

install_dev_main_flow() {
  local skill_name
  say "=== install-dev-main-flow for Codex (explicit opt-in; non-destructive) ==="
  say "Target: $AGENT_DIR/skills (no hooks, settings, Runtime discovery, or other installation)"
  say "Core: dev-main-flow, adaptive-goal-closure, engineering-communication-ko"
  say "Optional selection: handoff-prompt=$DEV_MAIN_WITH_HANDOFF, work-record-sync=$DEV_MAIN_WITH_RECORD_SYNC, spec-to-implementation=$DEV_MAIN_WITH_SPEC"
  INSTALL_FAILURE=0

  for skill_name in dev-main-flow adaptive-goal-closure engineering-communication-ko; do
    dev_main_flow_install_one "$skill_name"
  done
  if [ "$DEV_MAIN_WITH_HANDOFF" -eq 1 ]; then
    dev_main_flow_install_one handoff-prompt
  fi
  if [ "$DEV_MAIN_WITH_RECORD_SYNC" -eq 1 ]; then
    dev_main_flow_install_one work-record-sync
  fi
  if [ "$DEV_MAIN_WITH_SPEC" -eq 1 ]; then
    dev_main_flow_install_one spec-to-implementation
  fi

  say "Native Skill loading/invocation: NOT_RUN"
  if [ "$INSTALL_FAILURE" -ne 0 ]; then
    say "=== incomplete: conflicting paths were preserved; successful links remain in place ==="
    return 1
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    say "=== dry-run complete: no directories or links were created ==="
  else
    say "=== done: selected Skill source links are ready; Runtime discovery remains unverified ==="
  fi
}

init_profile() {
  if [ -z "$PROFILE_NAME" ]; then
    echo "PROFILE is required for init-profile" >&2
    usage >&2
    exit 2
  fi
  dest_dir="$REPO/profiles/local/$PROFILE_NAME"
  if [ -d "$dest_dir" ]; then
    say "skip: profiles/local/$PROFILE_NAME already exists — not overwriting"
    say "      to reinitialize, remove the directory first:"
    say "        rm -rf profiles/local/$PROFILE_NAME"
    return 0
  fi

  src_dir="$REPO/profiles/example"
  say "=== oh-my-ai init-profile: $PROFILE_NAME ==="
  run mkdir -p "$dest_dir"

  if [ -f "$src_dir/PROFILE.md" ]; then
    run cp "$src_dir/PROFILE.md" "$dest_dir/PROFILE.md"
    say "created: profiles/local/$PROFILE_NAME/PROFILE.md"
  fi

  for f in "$src_dir"/*.example; do
    [ -f "$f" ] || continue
    dest_name="$(basename "${f%.example}")"
    run cp "$f" "$dest_dir/$dest_name"
    say "created: profiles/local/$PROFILE_NAME/$dest_name"
  done

  if [ -d "$src_dir/skills" ]; then
    run mkdir -p "$dest_dir/skills"
    for f in "$src_dir/skills"/*.example; do
      [ -f "$f" ] || continue
      dest_name="$(basename "${f%.example}")"
      run cp "$f" "$dest_dir/skills/$dest_name"
      say "created: profiles/local/$PROFILE_NAME/skills/$dest_name"
    done
  fi

  for script in "$dest_dir"/*.sh; do
    [ -f "$script" ] || continue
    run chmod +x "$script"
    say "chmod +x: $(basename "$script")"
  done

  say ""
  say "Next steps:"
  say "  1. Edit profiles/local/$PROFILE_NAME/ — fill in <placeholder> values"
  say "     (commit-helper.sh, push-guard.sh, claude-settings.json)"
  say "  2. Export in your shell: export HARNESS_PROFILE=$PROFILE_NAME"
  say "     (add to ~/.bashrc or ~/.zshrc to persist)"
  say "  3. Run: make install-profile PROFILE=$PROFILE_NAME"
  say "  4. Run: make doctor"
  say ""
  say "profiles/local/ is gitignored. Do not commit real account values or tokens."
}

install_profile() {
  if [ -z "$PROFILE_NAME" ]; then
    echo "PROFILE is required for install-profile" >&2
    usage >&2
    exit 2
  fi
  profile_dir="$REPO/profiles/local/$PROFILE_NAME"
  if [ ! -d "$profile_dir" ]; then
    profile_dir="$REPO/profiles/$PROFILE_NAME"
  fi
  if [ ! -d "$profile_dir" ]; then
    echo "profile not found: $PROFILE_NAME" >&2
    echo "  create it first: make init-profile PROFILE=$PROFILE_NAME" >&2
    exit 1
  fi

  say "=== oh-my-ai install-profile: $PROFILE_NAME (opt-in, non-destructive) ==="
  if [ -f "$profile_dir/PROFILE.md" ]; then
    say "profile doc: $profile_dir/PROFILE.md"
  fi
  show_profile_skills "$profile_dir"
  run mkdir -p "$LOCAL_BIN"
  found=0
  for f in "$profile_dir"/*; do
    [ -f "$f" ] || continue
    [ "$(basename "$f")" != "PROFILE.md" ] || continue
    [ -x "$f" ] || continue
    found=1
    safe_link "$f" "$LOCAL_BIN/$(basename "$f")" "profile script $(basename "$f")"
  done
  if [ "$found" -eq 0 ]; then
    say "no executable profile scripts to install"
  fi
  if [ -f "$profile_dir/claude-settings.json" ]; then
    say ""
    say "note: claude-settings.json found — not auto-merged into ~/.claude/settings.json"
    say "      review and merge manually if you want profile-specific permissions or plugins:"
    say "        $profile_dir/claude-settings.json"
  fi
  say ""
  say "Profile scripts linked to ~/.local/bin/. Hooks and settings are NOT auto-enabled."
  say "Private skills under profiles/local/<profile>/skills/ are gitignored but NOT auto-merged into runtime skill paths."
  say "Connect private skills manually or wait for an explicit opt-in installer."
  say "To use push-guard.sh as a Claude PreToolUse hook, add it to your local settings.json manually."
}

case "$MODE" in
  doctor) doctor ;;
  doctor-dev-main-flow) dev_main_flow_doctor ;;
  install-shared) install_shared ;;
  install-core) install_core_skills ;;
  install-dev-main-flow) install_dev_main_flow ;;
  init-profile) init_profile ;;
  install-profile) install_profile ;;
  *) echo "invalid mode: $MODE" >&2; exit 2 ;;
esac
