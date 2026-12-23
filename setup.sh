#!/usr/bin/env bash
set -euo pipefail

REPO="$(cd "$(dirname "$0")" && pwd)"
CLAUDE_DIR="${CLAUDE_DIR:-$HOME/.claude}"
CODEX_DIR="${CODEX_DIR:-$HOME/.codex}"
AGENT_DIR="${AGENT_DIR:-$HOME/.agents}"
LOCAL_BIN="${LOCAL_BIN:-$HOME/.local/bin}"
# 원자성 probe 캐시(내부 전용). 상속된 환경변수를 믿지 않도록 비공개 이름을 쓰고 시작 시 항상 초기화한다.
_owner_atomic_cache=""
MODE="install-shared"
PROFILE_NAME="${PROFILE:-}"
DRY_RUN=0
STRICT=0
DOCTOR_FAIL_COUNT=0
INSTALL_FAILURE=0
GIT_HOOK_INCOMPLETE=0
DEV_MAIN_WITH_HANDOFF=0
DEV_MAIN_WITH_RECORD_SYNC=0
DEV_MAIN_WITH_SPEC=0
WITH_IDS=""
CORE_FAIL=0
CORE_LINKED=0
CORE_READY=0
CORE_PLANNED=0
CORE_SKIPPED=0
SHARED_CORE_INCOMPLETE=0
CORE_SOURCE_MISSING=""
FORCE=0
OWNER_LINKED=0
OWNER_FORCED=0
OWNER_UNCHANGED=0
OWNER_CONFLICT=0
OWNER_SKIPPED=0
OWNER_FAILED=0
OWNER_PLANNED=0
# Owner 프로필(RPL-205)이 Claude·Codex 양쪽에 반드시 있어야 하는 Skill. 기준: instructions/harness.md Core + rule-bearing jira-ticket.
OWNER_REQUIRED_SKILLS="dev-main-flow adaptive-goal-closure senior f1 work-start engineering-communication-ko project-context handoff-prompt jira-ticket"

usage() {
  cat <<'EOF'
usage:
  setup.sh --doctor [--strict]
  setup.sh --doctor-dev-main-flow
  setup.sh --install-shared [--dry-run]
  setup.sh --install-core [--with <skill-id>]... [--dry-run]
  setup.sh --install-dev-main-flow [--with-handoff] [--with-record-sync] [--with-spec] [--dry-run]
  setup.sh --install-owner-skills [--dry-run] [--force]   (opt-in: links every skills/ Skill into Claude and Codex)
  setup.sh --doctor-owner-skills [--strict]              (read-only: required Owner Skills in both roots)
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
    --install-owner-skills) MODE="install-owner-skills" ;;
    --doctor-owner-skills) MODE="doctor-owner-skills" ;;
    --force) FORCE=1 ;;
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

# 절대 경로로 정규화한다(디렉터리 부분만 cd -P로 해석, 마지막 이름은 그대로). 상대 링크 비교용.
abs_path_norm() {
  case "$1" in
    /*) abs="$1" ;;
    *) abs="$PWD/$1" ;;
  esac
  d="$(cd -P "$(dirname "$abs")" 2>/dev/null && pwd -P)" || return 1
  printf '%s/%s\n' "${d%/}" "$(basename "$abs")"
}

# 심링크 $1 이 가리키는 대상을 절대 경로로 낸다(상대 링크는 링크 위치 기준으로 푼다).
link_target_abs() {
  t="$(readlink "$1")" || return 1
  case "$t" in
    /*) abs_path_norm "$t" ;;
    *) abs_path_norm "$(dirname "$1")/$t" ;;
  esac
}

# $1 이 심링크이고 절대 경로 기준으로 $2 와 같은 대상을 가리키는지. 같은 Source를 가리키는 상대 링크도 참이다.
same_link_target() {
  [ -L "$1" ] || return 1
  a="$(link_target_abs "$1")" || return 1
  b="$(abs_path_norm "$2")" || return 1
  [ "$a" = "$b" ]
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
# Skill 마다 node 를 새로 띄우면 한 번 실행에 100번이 넘는다. 시작할 때 전체를 한 번 읽어 두고, 거기 없는 ID 만 따로 찾는다.
SKILL_SOURCES=""
TAB="$(printf '\t')"
NEWLINE="
"
load_skill_sources() {
  command -v node >/dev/null 2>&1 || return 0
  # 실패하면 비워 둔다. 그러면 모든 ID 를 하나씩 찾으므로 결과는 같다.
  SKILL_SOURCES="$NEWLINE$(node "$REPO/scripts/lib/skill-discovery.mjs" --resolve-all --root "$REPO" 2>/dev/null)$NEWLINE" || SKILL_SOURCES=""
}

resolve_skill_source() {
  local rest
  command -v node >/dev/null 2>&1 || return 1
  rest="${SKILL_SOURCES#*"$NEWLINE$1$TAB"}"
  if [ "$rest" != "$SKILL_SOURCES" ]; then
    printf '%s\n' "${rest%%"$NEWLINE"*}"
    return 0
  fi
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

# 심링크·끝 슬래시 차이를 없앤 실제 폴더 경로. 폴더가 없으면 적힌 경로에서 끝 슬래시만 뗀다.
real_dir_path() {
  (CDPATH="" cd -- "$1" 2>/dev/null && pwd -P) || printf '%s\n' "${1%/}"
}

# Codex 전역 지시문이 Codex가 읽는 자리에 놓였는지만 본다(파일 상태). Codex가 실제로 읽었는지·모델이 따르는지는 판정하지 않는다.
# Codex가 읽는 홈은 CODEX_HOME(없으면 ~/.codex)이고 CODEX_DIR은 이 설치기만 쓰는 값이다. 둘이 다르면 지시문도 Hook도 닿지 않는다.
# 같은 홈 안에서는 AGENTS.override.md(빈 파일 제외)가 AGENTS.md 보다 먼저 쓰인다.
codex_instruction_state() {
  codex_home="${CODEX_HOME:-$HOME/.codex}"
  if [ "$(real_dir_path "$codex_home")" != "$(real_dir_path "$CODEX_DIR")" ]; then
    printf '%s\n' "other-home"
  elif grep -q '[^[:space:]]' "$codex_home/AGENTS.override.md" 2>/dev/null; then
    printf '%s\n' "override"
  elif same_managed_path "$REPO/AGENTS.md" "$codex_home/AGENTS.md" || cmp -s "$REPO/AGENTS.md" "$codex_home/AGENTS.md"; then
    printf '%s\n' "installed"
  elif [ -e "$codex_home/AGENTS.md" ]; then
    printf '%s\n' "own-file"
  elif [ -L "$codex_home/AGENTS.md" ]; then
    printf '%s\n' "broken-link"
  else
    printf '%s\n' "missing"
  fi
}

# "configured" 는 설치 위치의 CLI·Hook·work-start Skill 만 본 결과다. 지시문이 닿지 않으면 성공으로 읽히지 않게 partial 로 표시한다(종료 코드는 그대로).
codex_status_label() {
  if [ "$1" != "configured" ]; then
    printf '%s\n' "$1"
    return 0
  fi
  case "$(codex_instruction_state)" in
    installed) printf '%s\n' "configured" ;;
    other-home) printf '%s\n' "partial (hooks and instructions were set up in a folder Codex does not read)" ;;
    *) printf '%s\n' "partial (CLI, hooks and work-start skill are ready; oh-my-ai instructions are not installed)" ;;
  esac
}

report_codex_instructions() {
  state="$(codex_instruction_state)"
  codex_home="${CODEX_HOME:-$HOME/.codex}"
  # 설치기가 아는 것은 Installed 뿐이다. 나머지는 추측하지 않고 확인 안 함으로 둔다.
  installed="yes"
  [ "$state" = "installed" ] || installed="no ($state)"
  say "Codex instructions: Installed=$installed, Loaded=NOT_CHECKED, Compliant=NOT_RUN, Enforced=NOT_CHECKED"
  case "$state" in
    override) say "      $codex_home/AGENTS.override.md takes precedence over AGENTS.md; your file was preserved" ;;
    own-file) say "      $codex_home/AGENTS.md is not the oh-my-ai file; it was preserved. To use both, copy the rules you want from $REPO/AGENTS.md yourself (hand-merged rules are not detected)" ;;
    other-home) say "      Codex reads $codex_home (CODEX_HOME, default ~/.codex) but this installer writes to CODEX_DIR=$CODEX_DIR; point both to the same folder and install again" ;;
    broken-link) say "      $codex_home/AGENTS.md is a broken symlink (target: $(readlink "$codex_home/AGENTS.md")); it was preserved. Check where it should point and fix it yourself before installing again" ;;
    missing) say "      $codex_home/AGENTS.md is missing; run make install-shared" ;;
  esac
  say "      Loaded: run in your project (no model call): codex debug prompt-input hello"
  say "      Enforced: only trusted hooks can block an action, instructions cannot; see the safe-hook section of oh-my-ai doctor"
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

# 저장소 Skill 하나를 런타임 Skill 경로에 개별 링크한다(work-start, work-assignment 공용). 기존 파일은 덮어쓰지 않는다.
install_repo_skill_link() {
  skill="$1"
  runtime="$2"
  dest="$3"
  source="$(resolve_skill_source "$skill" 2>/dev/null)" || source=""
  label="$runtime $skill skill"
  if [ ! -f "$source/SKILL.md" ]; then
    say "incomplete: $label source missing or not resolvable by skill-discovery"
    INSTALL_FAILURE=1
    return 0
  fi
  if same_managed_path "$source" "$dest"; then
    say "ok: $label already managed"
    return 0
  fi
  if is_stale_source_link "$dest" "$skill" "$source"; then
    say "stale-source: $label was $(readlink "$dest") (old flat path; skill now at $source)"
    say "      preserving it; remove the old link intentionally, then re-run install"
    INSTALL_FAILURE=1
    return 0
  fi
  if [ -L "$dest" ] && [ ! -e "$dest" ]; then
    say "FAIL: $label has a dangling link at $dest -> $(readlink "$dest") (preserved; resolve the conflict yourself)"
    INSTALL_FAILURE=1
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
  say "linked: $label -> $source"
}

path_state() {
  path="$1"
  target="${2:-}"
  target_check="${3:-$target}" # 상대 링크는 원본 존재를 절대 경로로 확인한다
  if [ -L "$path" ]; then
    link="$(readlink "$path")"
    if [ ! -e "$path" ]; then
      # install-shared can only relink when the managed source still exists.
      # If the source is gone it skips, so recommending it would leave the user
      # stuck in strict failure with no way out. Branch on source existence.
      if [ -n "$target" ] && [ -e "$target_check" ]; then
        say "dangling: $path -> $link (missing) — link preserved; resolve the conflict yourself before running make install-shared"
      elif [ -n "$target" ]; then
        say "dangling: $path -> $link (missing) — source $target_check is also missing; install-shared will skip this path"
        say "      to clear it: rm '$path'   (then restore $target_check and run make install-shared to re-create the link)"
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
      if [ "$runtime" = "codex" ]; then
        say "$runtime_label: $(codex_status_label configured)"
      else
        say "$runtime_label: configured"
      fi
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
  src_check="${4:-$src}" # 상대 링크는 원본 존재를 절대 경로로 확인한다
  if [ ! -e "$src_check" ]; then
    say "skip: $label source missing ($src_check)"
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
  run mkdir -p "$(dirname "$dest")" || return 1
  run ln -s "$src" "$dest" || return 1
  say "linked: $label -> $src"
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

# 이 체크아웃이 훅을 걸어도 되는 위치인지. 출력: own | none | worktree | external
#  none: git 저장소 루트가 아니다(압축본, 다른 저장소의 하위 폴더 포함).
#  worktree: 훅 폴더를 원 저장소와 함께 쓴다. 여기서 걸면 worktree를 지운 뒤 깨진 링크가 남는다.
#  external: core.hooksPath 등으로 .git/hooks 밖을 쓴다. 다른 저장소에도 영향을 줄 수 있어 걸지 않는다.
git_hook_scope() {
  prefix="$(git -C "$REPO" rev-parse --show-prefix 2>/dev/null)" || { printf 'none\n'; return 0; }
  git_dir="$(git -C "$REPO" rev-parse --absolute-git-dir 2>/dev/null)" || { printf 'none\n'; return 0; }
  hook_path="$(git_hook_path)" || { printf 'none\n'; return 0; }
  hook_dir="$(dirname "$hook_path")"
  if [ -n "$prefix" ]; then
    printf 'none\n'
  elif [ -f "$git_dir/commondir" ]; then
    printf 'worktree\n'
  elif [ -L "$hook_dir" ] || [ "$(abs_path_norm "$hook_dir" || true)" != "$(abs_path_norm "$git_dir/hooks" || true)" ]; then
    printf 'external\n'
  else
    printf 'own\n'
  fi
}

# 훅을 걸지 않는 위치의 안내(설치·점검 공용). 실패로 세지 않는다.
git_hook_scope_note() {
  case "$1" in
    none) say "skip: not inside a git repository; cannot install git pre-commit hook" ;;
    worktree)
      say "skip: git pre-commit hook is not linked from a linked worktree (it shares $(git_hook_path) with the main checkout)"
      say "      run make install-shared in the main checkout instead"
      ;;
    external)
      say "skip: git pre-commit hook is not linked because git uses a hooks folder other than this repository's .git/hooks ($(git_hook_path))"
      say "      link $REPO/hooks/pre-commit there yourself if you want it"
      ;;
  esac
}

install_git_hook() {
  hook_src="$REPO/hooks/pre-commit"
  hook_scope="$(git_hook_scope)"
  if [ "$hook_scope" != "own" ]; then
    git_hook_scope_note "$hook_scope"
    return 0
  fi
  hook_path="$(git_hook_path)"
  if [ -e "$hook_path" ] && same_link_target "$hook_path" "$hook_src"; then
    say "ok: git pre-commit hook already managed"
    return 0
  fi
  if [ -e "$hook_path" ]; then
    say "warn: $hook_path exists and is not managed by this checkout; leaving your manual pre-commit hook in place"
    return 0
  fi
  if [ ! -f "$hook_src" ]; then
    say "warn: git pre-commit hook source missing ($hook_src)"
    GIT_HOOK_INCOMPLETE=1
    return 0
  fi
  hook_target="$(git_hook_relative_target "$(dirname "$hook_path")")"
  if ! safe_link "$hook_target" "$hook_path" "git pre-commit hook" "$hook_src"; then
    say "warn: could not create the git pre-commit hook link ($hook_path)"
    GIT_HOOK_INCOMPLETE=1
  fi
}

# 훅 점검(읽기 전용). 이 체크아웃이 걸어야 하는데 걸리지 않은 경우만 실패로 센다.
# 사용자 훅 줄에는 exists-local 같은 충돌 표시를 쓰지 않는다. ./install 이 그 표시를 보면 설치를 중단한다.
doctor_git_hook() {
  hook_src="$REPO/hooks/pre-commit"
  hook_scope="$(git_hook_scope)"
  if [ "$hook_scope" != "own" ]; then
    git_hook_scope_note "$hook_scope"
    return 0
  fi
  hook_path="$(git_hook_path)"
  if [ -e "$hook_path" ] && same_link_target "$hook_path" "$hook_src"; then
    say "managed: $hook_path -> $(readlink "$hook_path")"
  elif [ -e "$hook_path" ]; then
    say "info: $hook_path is your own pre-commit hook; oh-my-ai leaves it in place"
  elif [ -L "$hook_path" ]; then
    path_state "$hook_path" "$(git_hook_relative_target "$(dirname "$hook_path")")" "$hook_src"
  else
    say "missing: $hook_path"
    if [ -f "$hook_src" ]; then
      say "      fix: make install-shared"
    else
      say "      source $hook_src is also missing; restore it (or update this checkout), then run make install-shared"
    fi
    DOCTOR_FAIL_COUNT=$((DOCTOR_FAIL_COUNT + 1))
  fi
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

# RPL-259 안내 전용 헬퍼. 파일·폴더를 자동으로 지우거나 옮기지 않고, 사람이 실행할 명령만 출력한다.

# 예전 설치 흔적(옛 디렉터리 링크)을 고치는 명령 안내. 인자: 루트 경로.
legacy_link_fix_hint() {
  root="$1"
  say "      fix (직접 실행): rm \"$root\"   # 링크만 지운다. -r 옵션은 쓰지 않는다"
  say "                      mkdir -p \"$root\""
}

# skill discovery 실패 원인과 조치를 출력한다. SKILL.md 없는 폴더(예: 데스크톱 동기화 폴더)는 저장소 밖으로 옮기라고 안내한다.
discovery_failure_guidance() {
  command -v node >/dev/null 2>&1 || return 0
  discovery_errors="$(node "$REPO/scripts/lib/skill-discovery.mjs" --check --root "$REPO" 2>&1 >/dev/null || true)"
  printf '%s\n' "$discovery_errors" | while IFS= read -r error_line; do
    case "$error_line" in
      "error: skills/"*"/: directory has no SKILL.md"*)
        dir_name="${error_line#error: skills/}"
        dir_name="${dir_name%%/: directory has no SKILL.md*}"
        say "  원인: skills/$dir_name/ 에 SKILL.md가 없어 Skill 탐색이 여기서 멈춤 (예: 데스크톱 동기화 폴더)"
        say "  조치: 저장소 밖으로 옮긴 뒤 설치를 다시 실행 (자동 이동·삭제 없음)"
        say "      mkdir -p \"$HOME/oh-my-ai-moved\" && mv \"$REPO/skills/$dir_name\" \"$HOME/oh-my-ai-moved/$(basename "$dir_name")\""
        ;;
      "error: "*)
        say "  원인: ${error_line#error: }"
        ;;
    esac
  done
  return 0
}

# CONFLICT 안내. 대상 위치에 실제 폴더·파일이 있을 때 구분한다.
# 같은 이름의 하네스 Skill(SKILL.md의 name이 같음)이면 예전 복사본: 백업 후 제거를 권장한다.
# 그 밖이면 외부 스킬: 그대로 둬도 된다. 링크(심링크)는 여기서 다루지 않는다.
conflict_guidance() {
  runtime_label="$1"
  dest="$2"
  skill_id="$3"
  [ -e "$dest" ] && [ ! -L "$dest" ] || return 0
  if [ -f "$dest/SKILL.md" ] && grep -Eq "^name:[[:space:]]*${skill_id}[[:space:]]*\$" "$dest/SKILL.md" 2>/dev/null; then
    say "      구분: 하네스 Skill과 같은 이름의 예전 복사본으로 보임. 백업 후 제거를 권장 (자동 삭제 없음)"
    say "      백업 (직접 실행): mkdir -p \"$HOME/oh-my-ai-backup\" && mv \"$dest\" \"$HOME/oh-my-ai-backup/$runtime_label-$skill_id\""
  else
    say "      구분: 외부 스킬로 보임 (하네스 Skill과 이름 또는 내용이 다름). 그대로 둬도 됨"
  fi
}

# 한 Skill ID의 노출 링크 상태 (read-only). 출력: ready | absent | stale-source | dangling | conflict
skill_link_state() {
  dest="$1"
  skill_id="$2"
  source="$3"
  if [ -L "$dest" ]; then
    if [ -n "$source" ] && same_link_target "$dest" "$source"; then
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
    legacy_link_fix_hint "$root"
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

# RPL-205: 필수(Core)인데 이 체크아웃에 원본이 없는 Skill ID를 CORE_SOURCE_MISSING 에 공백으로 이어 담는다.
# 목록과 판정은 skill-discovery 의 coreIdsOf() 하나다. 읽기만 하며 원본을 되돌리지 않는다. 확인하지 못하면 1.
read_missing_core_sources() {
  CORE_SOURCE_MISSING=""
  missing_ids="$(node "$REPO/scripts/lib/skill-discovery.mjs" --missing-core --root "$REPO" 2>/dev/null)" || return 1
  CORE_SOURCE_MISSING="$(printf '%s' "$missing_ids" | tr '\n' ' ')"
}

missing_core_source_hint() {
  say "      fix (직접 실행): git -C \"$REPO\" status -- skills   # 지워졌거나 옮겨진 Skill 폴더 확인"
  say "                      그 폴더를 원래 자리로 되돌리거나 체크아웃을 최신화한 뒤 make install-shared 재실행 (자동 복구 없음)"
}

# 원본 누락은 런타임과 무관하므로 한 번만 센다. node 없음·탐색 실패는 다른 점검이 이미 보고한다.
doctor_core_sources() {
  command -v node >/dev/null 2>&1 || return 0
  read_missing_core_sources || return 0
  [ -n "$CORE_SOURCE_MISSING" ] || return 0
  say "missing source: Core skills not in this checkout: $CORE_SOURCE_MISSING"
  missing_core_source_hint
  DOCTOR_FAIL_COUNT=$((DOCTOR_FAIL_COUNT + 1))
}

# RPL-205·RPL-481: 새 세션에서 Core Skill이 보이려면 런타임의 skills 루트($2)에 링크가 있어야 한다. $1 = Claude | Codex.
# 하나라도 없으면(absent) 실패로 센다. 충돌·끊어진 링크는 doctor_skill_links 가 이미 실패로 셌으므로 여기서는 이름만 모은다.
# Codex 정책 공백으로 설치기가 일부러 뺀 Skill은 누락이 아니라 skipped 로 표시만 한다.
doctor_core_skill_exposure() {
  runtime="$1"
  root="$2"
  is_legacy_dir_link "$root" && return 0
  command -v node >/dev/null 2>&1 || return 0
  core_names="$(node "$REPO/scripts/lib/skill-discovery.mjs" --list --tier core --format names --root "$REPO" 2>/dev/null)" || return 0
  missing=""
  unusable=""
  skipped=""
  while IFS= read -r skill_id; do
    [ -n "$skill_id" ] || continue
    source_dir="$(resolve_skill_source "$skill_id" 2>/dev/null)" || source_dir=""
    case "$(skill_link_state "$root/$skill_id" "$skill_id" "$source_dir")" in
      ready) ;;
      absent)
        if [ "$runtime" = "Codex" ] && [ -n "$source_dir" ] && codex_policy_gap "$source_dir"; then
          skipped="$skipped $skill_id"
        else
          missing="$missing $skill_id"
        fi
        ;;
      *) unusable="$unusable $skill_id" ;;
    esac
  done <<CORE_NAMES
$core_names
CORE_NAMES
  if [ -n "$skipped" ]; then
    say "  skipped: $runtime Core skills left out on purpose (no explicit-only policy file):$skipped"
  fi
  if [ -n "$missing" ]; then
    say "  missing: $runtime Core skills not reachable from new sessions:$missing"
    say "      fix: setup.sh --install-core (or make install-shared); existing files are never overwritten"
    DOCTOR_FAIL_COUNT=$((DOCTOR_FAIL_COUNT + 1))
  fi
  if [ -n "$unusable" ]; then
    say "  not linked to this repo: $runtime Core skills (see their state above; resolve those paths yourself):$unusable"
  fi
  if [ -z "$missing$unusable$CORE_SOURCE_MISSING" ]; then
    say "  core: all required Core skills linked for $runtime"
  fi
  # 링크가 있다고 런타임이 읽었다는 뜻은 아니다. 확인 범위를 밝혀 거짓 성공을 막는다.
  if [ "$runtime" = "Codex" ]; then
    say "  scope: links only; runtime discovery is not checked here (verify: codex debug prompt-input)"
    say "      explicit-only skills (agents/openai.yaml allow_implicit_invocation: false, e.g. senior) are not listed there even when healthy"
  else
    say "  scope: links only; runtime discovery is not checked here (verify: the skill list in a new session)"
  fi
}

doctor() {
  say "=== oh-my-ai doctor (read-only) ==="
  path_state "$CLAUDE_DIR/CLAUDE.md" "$REPO/claude/CLAUDE.md"
  path_state "$CLAUDE_DIR/agents" "$REPO/claude/agents"
  path_state "$CODEX_DIR/AGENTS.md" "$REPO/AGENTS.md"
  doctor_core_sources
  doctor_skill_links "Claude" "$CLAUDE_DIR/skills"
  doctor_core_skill_exposure Claude "$CLAUDE_DIR/skills"
  doctor_skill_links "Codex" "$AGENT_DIR/skills"
  doctor_core_skill_exposure Codex "$AGENT_DIR/skills"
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
  report_codex_instructions
  doctor_git_hook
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

# install-shared 전용: Core Skill을 Claude(~/.claude/skills)와 Codex(~/.agents/skills) 양쪽에 링크한다(RPL-481).
# 충돌·실패는 경고로만 남긴다(종료코드·INSTALL_FAILURE 불변). Cloud 세션 시작이 막히지 않게 하기 위해서다.
# 대신 연결하지 못한 것이 있으면 SHARED_CORE_INCOMPLETE=1 로 남겨 설치 요약이 성공처럼 보이지 않게 한다.
# 사용자 파일은 보존한다. --install-core 의 동작과 종료코드는 바꾸지 않는다.
install_shared_core_skills() {
  SHARED_CORE_INCOMPLETE=1
  command -v node >/dev/null 2>&1 || { say "warn: node is missing; Core skills were not linked into $CLAUDE_DIR/skills and $AGENT_DIR/skills"; return 0; }
  core_names="$(node "$REPO/scripts/lib/skill-discovery.mjs" --list --tier core --format names --root "$REPO" 2>/dev/null)" \
    || { say "warn: skill discovery failed; Core skills were not linked (run: node scripts/lib/skill-discovery.mjs --check)"; discovery_failure_guidance; return 0; }
  # 명령 치환은 subshell 이므로 CORE_FAIL 등 부모 상태를 바꾸지 않는다. FAIL 줄만 warn 으로 낮춘다.
  core_output="$({
    install_shared_core_root Claude "$CLAUDE_DIR/skills"
    install_shared_core_root Codex "$AGENT_DIR/skills"
  } 2>&1 | sed 's/^FAIL:/warn:/')"
  say "$core_output"
  if ! read_missing_core_sources; then
    say "warn: could not check whether every Core skill has a source in this checkout"
    return 0
  fi
  if [ -n "$CORE_SOURCE_MISSING" ]; then
    say "warn: Core skills with no source in this checkout: $CORE_SOURCE_MISSING"
    return 0
  fi
  if ! grep -q '^warn:' <<<"$core_output"; then SHARED_CORE_INCOMPLETE=0; fi
  return 0
}

install_shared_core_root() {
  core_root_check "$1" "$2" || return 0
  while IFS= read -r skill_id; do
    [ -n "$skill_id" ] || continue
    core_link_one "$1" "$2" "$skill_id"
  done <<CORE_IDS
$core_names
CORE_IDS
}

install_shared() {
  say "=== oh-my-ai install-shared (non-destructive) ==="
  run "$REPO/scripts/render-instructions.sh"
  run mkdir -p "$CLAUDE_DIR" "$CODEX_DIR" "$AGENT_DIR" "$LOCAL_BIN"

  safe_link "$REPO/claude/CLAUDE.md" "$CLAUDE_DIR/CLAUDE.md" "Claude instruction"
  safe_link "$REPO/AGENTS.md" "$CODEX_DIR/AGENTS.md" "Codex instruction"
  safe_link "$REPO/scripts/oh-my-ai.mjs" "$LOCAL_BIN/oh-my-ai" "oh-my-ai"
  safe_link "$REPO/scripts/oh-my-ai.mjs" "$LOCAL_BIN/ohmyai" "ohmyai"
  safe_link "$REPO/scripts/harness-event.mjs" "$LOCAL_BIN/harness-event" "harness-event"
  install_runtime_hooks claude "$REPO/claude/settings.json" "$CLAUDE_DIR/settings.json" "Claude managed hooks"
  install_runtime_hooks codex "$REPO/codex/hooks.json" "$CODEX_DIR/hooks.json" "Codex managed hooks"
  install_repo_skill_link work-start Claude "$CLAUDE_DIR/skills/work-start"
  install_repo_skill_link work-start Codex "$AGENT_DIR/skills/work-start"
  install_repo_skill_link work-assignment Claude "$CLAUDE_DIR/skills/work-assignment"
  install_repo_skill_link work-assignment Codex "$AGENT_DIR/skills/work-assignment"
  install_repo_skill_link ci-watch Claude "$CLAUDE_DIR/skills/ci-watch"
  install_repo_skill_link ci-watch Codex "$AGENT_DIR/skills/ci-watch"
  safe_link "$REPO/claude/agents" "$CLAUDE_DIR/agents" "Claude shared agents"
  # RPL-205·RPL-481: 어떤 저장소에서 새 세션을 열어도 Core Skill이 보이도록 Claude·Codex 양쪽에 링크한다(충돌은 보존하고 보고).
  install_shared_core_skills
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
  say "Codex: $(codex_status_label "$codex_status")"
  report_codex_instructions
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
  if [ "$GIT_HOOK_INCOMPLETE" -ne 0 ]; then
    say "Git pre-commit hook: incomplete — not linked (see the warn: lines above; check: setup.sh --doctor --strict)"
  fi
  if [ "$SHARED_CORE_INCOMPLETE" -ne 0 ]; then
    say "Core skills: incomplete — some required skills were not linked (see the warn: lines above; check: setup.sh --doctor)"
    if [ -n "$CORE_SOURCE_MISSING" ]; then
      say "      Core skills with no source in this checkout: $CORE_SOURCE_MISSING"
      missing_core_source_hint
    fi
    say "=== done with warnings: Runtime hook definitions are configured, but not every Core skill is linked; existing user files were preserved ==="
  else
    say "Core skills: linked for Claude and Codex (runtime discovery is not checked here)"
    if [ "$GIT_HOOK_INCOMPLETE" -ne 0 ]; then
      say "=== done with warnings: Runtime hook definitions are configured and Core skills were linked, but the git pre-commit hook is not linked; existing user files were preserved ==="
    else
      say "=== done: Runtime hook definitions are configured and Core skills were linked without replacing existing directories ==="
    fi
  fi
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
    legacy_link_fix_hint "$root"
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
      conflict_guidance "$runtime" "$dest" "$skill_id"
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
    discovery_failure_guidance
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

# ---- Owner 프로필 (RPL-205): 명시 옵트인 전용 ----
# 기본 install-shared 경로는 이 함수들을 호출하지 않는다. 기존 사용자 경로는 기본적으로 건드리지 않는다.
# 규칙: absent만 새로 링크. 같은 Source 심링크는 unchanged. 그 밖(실제 디렉터리·파일·다른 심링크)은 CONFLICT로 보고하고 보존.
#       FORCE=1 은 "심링크"만 교체한다(실제 디렉터리·파일은 절대 지우지 않는다).

# 원자적 rename(mv -T)과 ln -T 가 실제로 동작하는지 한 번 확인한다(OS 이름으로 추측하지 않는다). 결과는 캐시한다.
owner_atomic_ok() {
  if [ -z "$_owner_atomic_cache" ]; then
    _owner_atomic_cache=0
    pd="$(mktemp -d "${TMPDIR:-/tmp}/oh-my-ai-probe.XXXXXX" 2>/dev/null)" || pd=""
    if [ -n "$pd" ]; then
      : > "$pd/a"
      if mv -T "$pd/a" "$pd/b" 2>/dev/null && ln -sT "$pd/b" "$pd/c" 2>/dev/null; then
        _owner_atomic_cache=1
      fi
      rm -f -- "$pd/a" "$pd/b" "$pd/c"
      rmdir -- "$pd" 2>/dev/null || true
    fi
  fi
  [ "$_owner_atomic_cache" = "1" ]
}

# 없던 이름(dest)에 심링크를 만든다. 기존 dest 는 따라가지 않는다(원자 지원: ln -sT, 그 밖: ln -sn 후 owner_create_link 가 검증).
owner_ln_new() {
  if owner_atomic_ok; then
    ln -sT "$1" "$2" 2>/dev/null
  else
    ln -sn "$1" "$2" 2>/dev/null
  fi
}

# 없던 dest 에 링크를 만든 뒤 dest 자체가 기대 대상을 가리키는지 확인한다.
# rc 0: 성공 · rc 2: 그 사이 dest 에 다른 것이 생겨 보존(CONFLICT) · rc 1: 실패
owner_create_link() {
  src="$1"
  dest="$2"
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    return 2
  fi
  if ! owner_ln_new "$src" "$dest"; then
    if [ -e "$dest" ] || [ -L "$dest" ]; then return 2; fi
    return 1
  fi
  if [ -L "$dest" ] && [ "$(readlink "$dest")" = "$src" ]; then
    return 0
  fi
  # dest 가 디렉터리로 끼어들어 링크가 그 안에 생긴 경우: 우리가 만든 링크만 지운다(심링크 검증 후).
  stray="$dest/$(basename "$src")"
  if [ -d "$dest" ] && [ ! -L "$dest" ] && [ -L "$stray" ] && [ "$(readlink "$stray")" = "$src" ]; then
    rm -- "$stray"
  fi
  return 2
}

# 기존 심링크를 교체한다(FORCE). 실제 파일·디렉터리는 지우지 않는다.
# 원자적 rename(mv -T)을 쓸 수 없는 환경이면 교체하지 않는다(rc 3). ln -sfn 같은 비원자 대체는 쓰지 않는다.
# 지원 환경: 새 링크를 임시 이름으로 만들고, dest 를 bak 으로 rename(옮기기만 함)한다.
#      bak 이 심링크였으면 tmp 를 dest 로 no-clobber rename 하고 bak(옛 심링크)만 지운다.
#      bak 이 심링크가 아니었으면(점검 후 실제 파일이 끼어든 경쟁) 제자리로 되돌리고 tmp 만 지운다.
# rc 0: 교체 성공 · rc 2: 보존(CONFLICT) · rc 3: 이 환경에서 FORCE 미지원 · rc 1: 실패
owner_replace_symlink() {
  src="$1"
  dest="$2"
  if ! owner_atomic_ok; then
    return 3
  fi
  tmp="$dest.tmp.$$"
  bak="$dest.bak.$$"
  owner_ln_new "$src" "$tmp" || return 1
  if ! mv -T "$dest" "$bak" 2>/dev/null; then
    rm -- "$tmp"
    return 2
  fi
  if [ -L "$bak" ]; then
    if mv -nT "$tmp" "$dest" 2>/dev/null && [ -L "$dest" ] && [ "$(readlink "$dest")" = "$src" ]; then
      rm -- "$bak"
      return 0
    fi
    rm -- "$tmp"
    say "  previous symlink kept at $bak (dest changed during replacement)"
    return 2
  fi
  # 점검 후 실제 파일·디렉터리가 끼어든 경쟁: 덮어쓰지 않고 제자리로 되돌린다.
  if ! mv -nT "$bak" "$dest" 2>/dev/null; then
    say "  replaced content kept at $bak (dest reappeared during replacement)"
  fi
  rm -- "$tmp"
  return 2
}

owner_root_check() {
  label="$1"
  root="$2"
  if [ -L "$root" ]; then
    say "FAIL: $label skills root is a symlink ($root -> $(readlink "$root")); not linked (remove that link yourself, then re-run)"
    legacy_link_fix_hint "$root"
    return 1
  fi
  if [ -e "$root" ] && [ ! -d "$root" ]; then
    say "FAIL: $label skills root is not a directory ($root)"
    return 1
  fi
  owner_root_path_check "$label" "$root" || return 1
  return 0
}

# 절대 경로의 . 과 .. 을 문자열로 정리한다. 존재하지 않는 구간에는 심링크가 없어 문자열 정리가 커널 해석과 같다.
owner_lexical_path() {
  p="$1"
  case "$p" in
    /*) ;;
    *) p="$PWD/$p" ;;
  esac
  out=""
  old_ifs="$IFS"
  IFS=/
  set -f
  for seg in $p; do
    case "$seg" in
      ""|.) ;;
      ..) out="${out%/*}" ;;
      *) out="$out/$seg" ;;
    esac
  done
  set +f
  IFS="$old_ifs"
  [ -n "$out" ] || out="/"
  printf '%s\n' "$out"
}

# 실제 경로: 원본 경로에서 존재하는 가장 가까운 디렉터리를 cd -P 로 풀고(커널과 같은 심링크 해석), 나머지는 정리해 붙인다.
owner_realpath() {
  p="$1"
  case "$p" in
    /*) ;;
    *) p="$PWD/$p" ;;
  esac
  rest=""
  while [ ! -d "$p" ] && [ "$p" != "/" ]; do
    rest="/$(basename "$p")$rest"
    p="$(dirname "$p")"
  done
  base="$(cd -P "$p" 2>/dev/null && pwd -P)" || return 1
  full="${base%/}$rest"
  [ -n "$full" ] || full="/"
  owner_lexical_path "$full"
}

# 실제 경로 기준 가드(설치·DRY_RUN 공통). 부모 심링크 탈출과 / 프로필 경로를 막는다.
# 거부: 실제 경로가 / 또는 /skills, 또는 실제 HOME 밖. HOME 밖은 OWNER_SKILLS_ALLOW_OUTSIDE_HOME=1 일 때만 허용한다.
owner_root_path_check() {
  label="$1"
  root="$2"
  real="$(owner_realpath "$root")" || { say "FAIL: $label skills root cannot be resolved ($root)"; return 1; }
  case "$real" in
    /|/skills)
      say "FAIL: $label skills root resolves to $real; refusing (check CLAUDE_DIR/AGENT_DIR)"
      return 1
      ;;
  esac
  if [ "${OWNER_SKILLS_ALLOW_OUTSIDE_HOME:-0}" != "1" ]; then
    home_real="$(owner_realpath "$HOME")" || home_real=""
    if [ -z "$home_real" ] || [ "$home_real" = "/" ]; then
      say "FAIL: HOME resolves to '${home_real:-?}'; refusing to link Owner skills"
      return 1
    fi
    case "$real" in
      "$home_real"/*) ;;
      *)
        say "FAIL: $label skills root resolves outside HOME ($real); refusing (set OWNER_SKILLS_ALLOW_OUTSIDE_HOME=1 to allow)"
        return 1
        ;;
    esac
  fi
  # 없는 경로에 '..' 이 있으면 문자열 정리 결과가 mkdir 후 커널 해석과 달라질 수 있다(뒤의 심링크를 건너뜀). 그런 경로는 만들지 않고 거부한다.
  case "$root" in
    */../*|*/..|../*|..)
      if [ ! -e "$root" ]; then
        say "FAIL: $label skills root contains '..' under a missing directory ($root); refusing (use a path without '..')"
        return 1
      fi
      ;;
  esac
  return 0
}

owner_link_one() {
  runtime="$1"
  root="$2"
  skill_id="$3"
  dest="$root/$skill_id"
  source_dir="$(resolve_skill_source "$skill_id" 2>/dev/null)" || source_dir=""
  if [ -z "$source_dir" ] || [ ! -f "$source_dir/SKILL.md" ]; then
    say "FAIL: $runtime $skill_id source is not resolvable (run: node scripts/lib/skill-discovery.mjs --check)"
    OWNER_FAILED=$((OWNER_FAILED + 1))
    return 0
  fi
  state="$(skill_link_state "$dest" "$skill_id" "$source_dir")"
  if [ "$runtime" = "Codex" ] && codex_policy_gap "$source_dir"; then
    if [ "$state" = "absent" ]; then
      OWNER_SKIPPED=$((OWNER_SKIPPED + 1))
      say "skip: Codex $skill_id not linked (disable-model-invocation without agents/openai.yaml allow_implicit_invocation: false; Codex would invoke it implicitly)"
    else
      OWNER_FAILED=$((OWNER_FAILED + 1))
      say "FAIL: Codex $skill_id has $state at $dest and lacks an explicit-only policy file (preserved)"
    fi
    return 0
  fi
  case "$state" in
    ready)
      OWNER_UNCHANGED=$((OWNER_UNCHANGED + 1))
      say "unchanged: $runtime $skill_id already linked"
      ;;
    absent)
      if [ "$DRY_RUN" -eq 1 ]; then
        OWNER_PLANNED=$((OWNER_PLANNED + 1))
        say "plan: $runtime $skill_id  $dest -> $source_dir"
      else
        # root 를 만든 뒤 실제 경로(cd -P)를 다시 풀고 HOME 경계를 재검사한다. 검사한 실제 경로에만 링크를 만든다.
        st=0
        if mkdir -p "$root" && real_root="$(cd -P "$root" && pwd -P)" && owner_root_path_check "$runtime" "$real_root"; then
          owner_create_link "$source_dir" "$real_root/$skill_id" || st=$?
        else
          st=1
        fi
        case "$st" in
          0)
            OWNER_LINKED=$((OWNER_LINKED + 1))
            say "linked: $runtime $skill_id -> $source_dir"
            ;;
          2)
            OWNER_CONFLICT=$((OWNER_CONFLICT + 1))
            say "CONFLICT: $runtime $skill_id appeared at $dest during install; preserved (never replaced)"
            ;;
          *)
            OWNER_FAILED=$((OWNER_FAILED + 1))
            say "FAIL: $runtime $skill_id link could not be created or verified ($dest)"
            ;;
        esac
      fi
      ;;
    *)
      if [ -L "$dest" ] && [ "$FORCE" -eq 1 ]; then
        if [ "$DRY_RUN" -eq 1 ]; then
          OWNER_PLANNED=$((OWNER_PLANNED + 1))
          say "plan: $runtime $skill_id replace symlink $(readlink "$dest") -> $source_dir (FORCE=1)"
        else
            st=0
          owner_replace_symlink "$source_dir" "$dest" || st=$?
          case "$st" in
            0)
              OWNER_LINKED=$((OWNER_LINKED + 1))
              OWNER_FORCED=$((OWNER_FORCED + 1))
              say "linked (forced): $runtime $skill_id -> $source_dir (replaced symlink)"
              ;;
            2)
              OWNER_CONFLICT=$((OWNER_CONFLICT + 1))
              say "CONFLICT: $runtime $skill_id changed to a non-symlink during replacement at $dest; preserved"
              ;;
            3)
              OWNER_CONFLICT=$((OWNER_CONFLICT + 1))
              say "CONFLICT: $runtime $skill_id FORCE unsupported on this platform (no atomic rename); symlink at $dest preserved"
              ;;
            *)
              OWNER_FAILED=$((OWNER_FAILED + 1))
              say "FAIL: $runtime $skill_id could not replace symlink at $dest"
              ;;
          esac
        fi
      elif [ -L "$dest" ]; then
        OWNER_CONFLICT=$((OWNER_CONFLICT + 1))
        say "CONFLICT: $runtime $skill_id is a symlink to $(readlink "$dest") ($state); preserved. Re-run with --force (FORCE=1) to replace symlinks only"
      else
        OWNER_CONFLICT=$((OWNER_CONFLICT + 1))
        say "CONFLICT: $runtime $skill_id exists as a real $( [ -d "$dest" ] && echo directory || echo file ) at $dest; preserved (never replaced)"
        conflict_guidance "$runtime" "$dest" "$skill_id"
      fi
      ;;
  esac
  return 0
}

install_owner_skills() {
  say "=== oh-my-ai install-owner-skills (Owner profile, explicit opt-in; links only) ==="
  say "Targets: Claude $CLAUDE_DIR/skills, Codex $AGENT_DIR/skills"
  say "Existing real directories/files are never overwritten. FORCE=1 (--force) replaces conflicting symlinks only."
  if ! skill_names="$(repo_skill_names 2>/dev/null)" || [ -z "$skill_names" ]; then
    say "FAIL: skill discovery failed or found no skills (run: node scripts/lib/skill-discovery.mjs --check)"
    discovery_failure_guidance
    return 1
  fi
  claude_root="$CLAUDE_DIR/skills"
  codex_root="$AGENT_DIR/skills"
  claude_blocked=0
  codex_blocked=0
  owner_root_check Claude "$claude_root" || claude_blocked=1
  owner_root_check Codex "$codex_root" || codex_blocked=1
  count=0
  while IFS= read -r skill_id; do
    [ -n "$skill_id" ] || continue
    count=$((count + 1))
    if [ "$claude_blocked" -eq 0 ]; then owner_link_one Claude "$claude_root" "$skill_id"; fi
    if [ "$codex_blocked" -eq 0 ]; then owner_link_one Codex "$codex_root" "$skill_id"; fi
  done <<OWNER_IDS
$skill_names
OWNER_IDS
  if [ "$claude_blocked" -eq 1 ] || [ "$codex_blocked" -eq 1 ]; then
    OWNER_FAILED=$((OWNER_FAILED + 1))
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    say "OWNER-SKILL-LINKS (dry-run): skills=$count planned=$OWNER_PLANNED unchanged=$OWNER_UNCHANGED conflict=$OWNER_CONFLICT skipped=$OWNER_SKIPPED failed=$OWNER_FAILED"
    say "=== dry-run complete: no directories or links were created ==="
  else
    say "OWNER-SKILL-LINKS: skills=$count linked=$OWNER_LINKED (forced=$OWNER_FORCED) unchanged=$OWNER_UNCHANGED conflict=$OWNER_CONFLICT skipped=$OWNER_SKIPPED failed=$OWNER_FAILED"
  fi
  say "Native Skill loading/invocation: NOT_RUN (filesystem links do not prove runtime discovery or execution)"
  if [ "$OWNER_CONFLICT" -gt 0 ] || [ "$OWNER_FAILED" -gt 0 ]; then
    # CONTINUE_ON_CONFLICT=1: 충돌만 있을 때 exit 0 (클라우드 setup script용). CONFLICT 줄은 그대로 출력한다. FAIL 이 있으면 항상 1.
    if [ "$OWNER_FAILED" -eq 0 ] && [ "${CONTINUE_ON_CONFLICT:-0}" = "1" ]; then
      say "=== conflicts preserved; CONTINUE_ON_CONFLICT=1 so exit 0 (review the CONFLICT lines above) ==="
      return 0
    fi
    say "=== incomplete: conflicting paths were preserved; all other links were processed ==="
    return 1
  fi
  return 0
}

# 읽기 전용. Owner 필수 Skill이 Claude·Codex 양쪽에 Source 그대로 연결돼 있는지 본다.
# 기본은 경고만(exit 0). --strict 이면 하나라도 빠지면 exit 1.
doctor_owner_skills() {
  owner_missing=0
  owner_ready=0
  owner_total=0
  say "=== owner skill links (read-only) ==="
  for runtime_pair in "Claude:$CLAUDE_DIR/skills" "Codex:$AGENT_DIR/skills"; do
    runtime="${runtime_pair%%:*}"
    root="${runtime_pair#*:}"
    say "$runtime root: $root"
    for skill_id in $OWNER_REQUIRED_SKILLS; do
      owner_total=$((owner_total + 1))
      source_dir="$(resolve_skill_source "$skill_id" 2>/dev/null)" || source_dir=""
      if [ -z "$source_dir" ] || [ ! -f "$source_dir/SKILL.md" ]; then
        owner_missing=$((owner_missing + 1))
        say "  MISSING-SOURCE: $runtime $skill_id (not in skills/; restore it from the repo)"
        continue
      fi
      state="$(skill_link_state "$root/$skill_id" "$skill_id" "$source_dir")"
      if [ "$state" = "ready" ]; then
        owner_ready=$((owner_ready + 1))
        say "  ok: $runtime $skill_id"
      elif [ "$state" = "absent" ]; then
        owner_missing=$((owner_missing + 1))
        say "  MISSING: $runtime $skill_id (run: make install-owner-skills)"
      else
        owner_missing=$((owner_missing + 1))
        say "  NOT-READY: $runtime $skill_id ($state at $root/$skill_id; preserved)"
      fi
    done
  done
  say "OWNER-SKILL-DOCTOR: required=$owner_total ready=$owner_ready not-ready=$owner_missing"
  if [ "$owner_missing" -gt 0 ]; then
    if [ "$STRICT" -eq 1 ]; then
      say "FAIL: required Owner skills are missing or not ready (--strict)"
      return 1
    fi
    say "WARN: required Owner skills are missing or not ready (exit 0 without --strict)"
  fi
  return 0
}

# PROFILE 이름은 profiles/ 아래의 평범한 이름이어야 한다. "/", ".", "..", 경로 조각은 DRY_RUN 에서도 거부한다.
validate_profile_name() {
  case "$1" in
    ""|.|..|*/*)
      echo "invalid PROFILE name: '$1' (use a plain name without '/', not '.' or '..')" >&2
      exit 2
      ;;
  esac
}

init_profile() {
  if [ -z "$PROFILE_NAME" ]; then
    echo "PROFILE is required for init-profile" >&2
    usage >&2
    exit 2
  fi
  validate_profile_name "$PROFILE_NAME"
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
  validate_profile_name "$PROFILE_NAME"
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
  if [ "$INSTALL_FAILURE" -ne 0 ]; then
    say "FAIL: some profile scripts were not linked; existing links were preserved."
  else
    say "Profile scripts linked to ~/.local/bin/. Hooks and settings are NOT auto-enabled."
  fi
  say "Private skills under profiles/local/<profile>/skills/ are gitignored but NOT auto-merged into runtime skill paths."
  say "Connect private skills manually or wait for an explicit opt-in installer."
  say "To use push-guard.sh as a Claude PreToolUse hook, add it to your local settings.json manually."
  [ "$INSTALL_FAILURE" -eq 0 ]
}

case "$MODE" in
  init-profile|install-profile) ;;
  *) load_skill_sources ;;
esac

case "$MODE" in
  doctor) doctor ;;
  doctor-dev-main-flow) dev_main_flow_doctor ;;
  install-shared) install_shared ;;
  install-core) install_core_skills ;;
  install-dev-main-flow) install_dev_main_flow ;;
  install-owner-skills) install_owner_skills ;;
  doctor-owner-skills) doctor_owner_skills ;;
  init-profile) init_profile ;;
  install-profile) install_profile ;;
  *) echo "invalid mode: $MODE" >&2; exit 2 ;;
esac
