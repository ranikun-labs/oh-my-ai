#!/usr/bin/env bash
set -euo pipefail

REPO="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO"

FIXTURE_ROOT="fixtures/install"
FIXTURE_TEMP_PARENT="${TMPDIR:-/tmp}"
TEMP_ROOT="$(mktemp -d "${FIXTURE_TEMP_PARENT%/}/oh-my-ai-install-fixtures.XXXXXX")"
export OH_MY_AI_STATE_ROOT="$TEMP_ROOT/user-local-state"

cleanup() {
  [ "${KEEP_INSTALL_FIXTURE_ARTIFACTS:-}" = "1" ] || rm -rf -- "$TEMP_ROOT"
}
trap cleanup EXIT

run_isolated_check() {
  "$@"
  if [ "${KEEP_INSTALL_FIXTURE_ARTIFACTS:-}" != "1" ]; then
    find "$TEMP_ROOT" -mindepth 1 -depth -delete
  fi
}

fail() {
  echo "fixture failure: $*" >&2
  exit 1
}

require_file() {
  [ -f "$1" ] || fail "missing file: $1"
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

clone_fixture_repo() {
  local name="$1"
  local clone="$TEMP_ROOT/$name/repo"

  mkdir -p "$(dirname "$clone")"
  git clone --quiet --local --no-hardlinks "$REPO" "$clone"

  # Let the runner validate the current working tree before its changes are committed.
  if ! git diff --quiet HEAD --; then
    git diff --binary HEAD -- | git -C "$clone" apply
  fi
  git ls-files --others --exclude-standard -z | while IFS= read -r -d '' file; do
    mkdir -p "$clone/$(dirname "$file")"
    cp "$REPO/$file" "$clone/$file"
  done
  printf '%s\n' "$clone"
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

assert_managed_hooks_once() {
  local runtime="$1"
  local target="$2"

  # Verify final JSON independently of the installer's operation classifier.
  node -e '
    const fs = require("fs");
    const runtime = process.argv[1];
    const installed = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const normalise = (value) => String(value).trim()
      .replace(/"\$(?:HOME|\{HOME\})\/\.local\/bin\/oh-my-ai"|\$(?:HOME|\{HOME\})\/\.local\/bin\/oh-my-ai/g, "<oh>")
      .replace(/"\$(?:HOME|\{HOME\})\/\.local\/bin\/harness-event"|\$(?:HOME|\{HOME\})\/\.local\/bin\/harness-event/g, "<event>")
      .replace(/\s+/g, " ");
    const matcher = (group) => {
      if (group.matcher === undefined) return "none";
      if (typeof group.matcher !== "string") return "other";
      const value = group.matcher.trim();
      if (["Skill", "^Skill$"].includes(value)) return "skill";
      if (value === "Write|Edit|MultiEdit|NotebookEdit|Bash") return "context-activity";
      if (value === "apply_patch|Bash") return "codex-context-activity";
      if (value === "startup|resume|clear") return "codex-session-start";
      return "other";
    };
    const count = (event, requiredMatcher, predicate) => (installed.hooks[event] || []).flatMap((group) => matcher(group) === requiredMatcher ? (group.hooks || []) : []).filter(predicate).length;
    const wrapper = (event) => (hook) => hook.type === "command" && normalise(hook.command) === `if [ -x <oh> ]; then <oh> hook ${runtime} ${event}; else cat >/dev/null 2>&1 || :; fi`;
    if (runtime === "claude") {
      if (count("SessionStart", "none", wrapper("SessionStart")) !== 1) process.exit(1);
      if (count("UserPromptSubmit", "none", (hook) => wrapper("UserPromptSubmit")(hook) || (hook.type === "command" && /prompt-routing-hook\.mjs/.test(hook.command) && /claude-json/.test(hook.command))) !== 1) process.exit(1);
      if (count("PostToolUse", "context-activity", wrapper("PostToolUse")) !== 1) process.exit(1);
      if (count("PostToolUse", "skill", (hook) => hook.type === "command" && /harness-event/.test(hook.command) && /emit\s+skill-start/.test(hook.command) && /--runtime\s+claude/.test(hook.command)) !== 1) process.exit(1);
      if (count("SessionEnd", "none", wrapper("SessionEnd")) !== 1) process.exit(1);
    } else {
      if (count("UserPromptSubmit", "none", (hook) => wrapper("UserPromptSubmit")(hook) || (hook.type === "command" && /prompt-routing-hook\.mjs/.test(hook.command) && /--format(?:=|\s+)text/.test(hook.command))) !== 1) process.exit(1);
      if (count("SessionStart", "codex-session-start", wrapper("SessionStart")) !== 1) process.exit(1);
      if (count("PostToolUse", "codex-context-activity", wrapper("PostToolUse")) !== 1) process.exit(1);
      if (count("SessionEnd", "none", wrapper("SessionEnd")) !== 1) process.exit(1);
    }
  ' "$runtime" "$target" || fail "managed Hook operations were not installed exactly once in $target"
}

assert_shared_install() {
  local clone="$1"
  local home_dir="$2"

  assert_link "$home_dir/.claude/CLAUDE.md" "$clone/claude/CLAUDE.md"
  [ -f "$home_dir/.claude/settings.json" ] || fail "missing Claude settings config"
  [ ! -L "$home_dir/.claude/settings.json" ] || fail "Claude settings must be merged, not linked"
  [ "$(node "$clone/scripts/merge-runtime-hooks.mjs" --mode check --runtime claude --source "$clone/claude/settings.json" --target "$home_dir/.claude/settings.json")" = "ready" ] \
    || fail "Claude managed hooks are not ready"
  assert_managed_hooks_once claude "$home_dir/.claude/settings.json"
  assert_link "$home_dir/.claude/skills/work-start" "$clone/skills/work-start"
  assert_link "$home_dir/.claude/agents" "$clone/claude/agents"
  assert_link "$home_dir/.codex/AGENTS.md" "$clone/AGENTS.md"
  [ -f "$home_dir/.codex/hooks.json" ] || fail "missing Codex hooks config"
  [ ! -L "$home_dir/.codex/hooks.json" ] || fail "Codex hooks must be merged, not linked"
  [ "$(node "$clone/scripts/merge-runtime-hooks.mjs" --mode check --runtime codex --source "$clone/codex/hooks.json" --target "$home_dir/.codex/hooks.json")" = "ready" ] \
    || fail "Codex managed hooks are not ready"
  assert_managed_hooks_once codex "$home_dir/.codex/hooks.json"
  assert_link "$home_dir/.agents/skills/work-start" "$clone/skills/work-start"
  assert_link "$home_dir/.local/bin/oh-my-ai" "$clone/scripts/oh-my-ai.mjs"
  assert_resolved_link "$home_dir/.local/bin/harness-event" "$clone/scripts/harness-event.mjs"
}

assert_work_start_artifact() {
  local target="$1"
  local source="$2"
  local output="$3"
  local invocation_log="$4"
  local artifact

  artifact="$(printf '%s\n' "$output" | sed -n 's/^work-start artifact created: //p' | tail -1)"
  [ -n "$artifact" ] || fail "installed public entry did not report an artifact"
  case "$artifact" in
    .oh-my-ai/work-start/*) ;;
    *) fail "installed public entry reported unsafe artifact path: $artifact" ;;
  esac
  [ -d "$target/$artifact" ] || fail "artifact was not created in target repository: $target/$artifact"
  for file in context-manifest.yaml sources.md context-gap-report.md starter-prompt.md handoff-candidate.md; do
    require_file "$target/$artifact/$file"
  done
  [ ! -e "$source/.oh-my-ai/work-start" ] || fail "artifact leaked into oh-my-ai source repository"
  [ "$(artifact_directory_count "$target/.oh-my-ai/work-start")" = "1" ] \
    || fail "installed public entry did not create exactly one artifact"
  [ "$(engine_invocation_count "$invocation_log")" = "1" ] \
    || fail "installed public entry did not invoke the Engine exactly once"
}

artifact_directory_count() {
  node -e '
    const fs = require("fs"); const root = process.argv[1];
    if (!fs.existsSync(root)) { console.log(0); process.exit(0); }
    console.log(fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length);
  ' "$1"
}

engine_invocation_count() {
  node -e '
    const fs = require("fs"); const file = process.argv[1];
    if (!fs.existsSync(file)) { console.log(0); process.exit(0); }
    console.log(fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).length);
  ' "$1"
}

make_target_repo() {
  local target="$1"
  mkdir -p "$target"
  git -C "$target" init --quiet
  printf '%s\n' '# target repository' >"$target/README.md"
  git -C "$target" add README.md
  git -C "$target" -c user.name=fixture -c user.email=fixture@example.invalid commit --quiet -m fixture
}

run_installed_work_start() {
  local target="$1"
  local entry="$2"
  local task="$3"
  local invocation_log="$4"
  local runtime="${5:-}"
  local session_id="${6:-}"
  (
    cd "$target"
    case "$runtime" in
      claude)
        OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" CLAUDE_CODE_SESSION_ID="$session_id" "$entry" work-start -- "$task"
        ;;
      codex)
        OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" OH_MY_AI_WORK_START_RUNTIME=codex OH_MY_AI_WORK_START_SESSION_ID="$session_id" "$entry" work-start -- "$task"
        ;;
      "")
        # An ambient agent session (e.g. this fixture running inside Claude
        # Code itself) must not leak into a Fixture that asserts "no Engine
        # Session". Strip it explicitly rather than relying on a clean shell.
        # (Safe to unset here: we are already inside this function's own
        # subshell, so it cannot affect the caller's environment.)
        unset CLAUDE_CODE_SESSION_ID CLAUDE_CODE_CHILD_SESSION OH_MY_AI_WORK_START_SESSION_ID OH_MY_AI_WORK_START_RUNTIME
        OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" "$entry" work-start -- "$task"
        ;;
      *) fail "unsupported fixture runtime: $runtime" ;;
    esac
  )
}

run_installed_prompt_hook() {
  local target="$1"
  local entry="$2"
  local runtime="$3"
  local prompt="$4"
  local session_id="${5:-fixture-session}"
  local payload

  payload="$(node -e 'const payload = { prompt: process.argv[1] }; if (process.argv[2] !== "__missing__") payload.session_id = process.argv[2]; process.stdout.write(JSON.stringify(payload));' "$prompt" "$session_id")"
  (
    cd "$target"
    printf '%s' "$payload" | "$entry" hook "$runtime" UserPromptSubmit
  )
}

resolve_user_state_file() {
  local target="$1"
  local relative_path="$2"
  local library_path="$3"
  node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const [target, relativePath, libraryPath] = process.argv.slice(1);
    const { resolveUserLocalStateLocation } = await import(pathToFileURL(libraryPath).href);
    process.stdout.write(resolveUserLocalStateLocation(target, relativePath).filePath);
  ' "$target" "$relative_path" "$library_path"
}

assert_post_execution_hook_suppressed() {
  local output="$1"
  local runtime="$2"

  [ -z "$output" ] || fail "$runtime post-execution hook emitted routing output: $output"
}

assert_post_execution_hook_not_suppressed() {
  local output="$1"
  local runtime="$2"

  grep -q -F -- 'Suggested by oh-my-ai: Work-start' <<<"$output" \
    || fail "$runtime hook was incorrectly suppressed: $output"
}

hash_files() {
  node -e '
    const crypto = require("crypto"); const fs = require("fs");
    const hash = crypto.createHash("sha256");
    for (const file of process.argv.slice(1)) { hash.update(file); hash.update("\0"); hash.update(fs.readFileSync(file)); hash.update("\0"); }
    console.log(hash.digest("hex"));
  ' "$@"
}

file_hash() { hash_files "$1"; }

link_manifest() {
  node -e '
    const fs = require("fs"); const path = require("path"); const root = process.argv[1]; const links = [];
    function visit(directory) { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) { const item = path.join(directory, entry.name); const stat = fs.lstatSync(item); if (stat.isSymbolicLink()) links.push(`${item} -> ${fs.readlinkSync(item)}`); else if (stat.isDirectory()) visit(item); } }
    if (fs.existsSync(root)) visit(root); console.log(links.sort().join("\n"));
  ' "$1"
}

check_fixture_metadata() {
  local fixture="$1"
  require_file "$fixture/fixture.yaml"
  require_file "$fixture/README.md"
}

check_fresh_install() {
  local fixture="$FIXTURE_ROOT/FX-INS-001-fresh-install"
  local clone home_dir dry_run_output doctor_output
  local before after

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo fresh-install)"
  home_dir="$TEMP_ROOT/fresh-install/home"
  before="$(hash_files "$clone/CLAUDE.md" "$clone/claude/CLAUDE.md" "$clone/AGENTS.md" "$clone/MINE.md")"
  dry_run_output="$(run_setup "$clone" "$home_dir" --install-shared --dry-run)"
  after="$(hash_files "$clone/CLAUDE.md" "$clone/claude/CLAUDE.md" "$clone/AGENTS.md" "$clone/MINE.md")"

  [ "$before" = "$after" ] || fail "dry-run changed generated repository instructions"
  [ ! -e "$home_dir/.claude" ] && [ ! -e "$home_dir/.codex" ] && [ ! -e "$home_dir/.agents" ] && [ ! -e "$home_dir/.local" ] \
    || fail "dry-run created a user configuration path"
  require_fixed "DRY-RUN: $clone/scripts/render-instructions.sh" "$dry_run_output"

  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  assert_shared_install "$clone" "$home_dir"
  doctor_output="$(run_setup "$clone" "$home_dir" --doctor --strict)"
  if grep -q -E '^dangling:' <<<"$doctor_output"; then
    fail "healthy fresh install reported a dangling symlink"
  fi

  echo "passed: FX-INS-001 fresh-install"
}

check_reinstall_idempotency() {
  local fixture="$FIXTURE_ROOT/FX-INS-010-reinstall-idempotency"
  local clone home_dir before after config_before config_after output relative_target

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo reinstall-idempotency)"
  home_dir="$TEMP_ROOT/reinstall-idempotency/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  relative_target="$(node -e 'const path = require("path"); console.log(path.relative(path.dirname(process.argv[1]), process.argv[2]))' "$home_dir/.local/bin/harness-event" "$clone/scripts/harness-event.mjs")"
  rm -f -- "$home_dir/.local/bin/harness-event"
  ln -s "$relative_target" "$home_dir/.local/bin/harness-event"
  before="$(link_manifest "$home_dir")"
  config_before="$(hash_files "$home_dir/.claude/settings.json" "$home_dir/.codex/hooks.json")"
  output="$(run_setup "$clone" "$home_dir" --install-shared)"
  after="$(link_manifest "$home_dir")"
  config_after="$(hash_files "$home_dir/.claude/settings.json" "$home_dir/.codex/hooks.json")"

  [ "$before" = "$after" ] || fail "reinstall changed managed symlinks"
  [ "$config_before" = "$config_after" ] || fail "reinstall changed merged hook config"
  require_fixed "already managed" "$output"
  require_fixed "Claude managed hooks: ready" "$output"
  require_fixed "Codex managed hooks: ready" "$output"
  assert_shared_install "$clone" "$home_dir"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] \
    || fail "relative managed entrypoint did not remain strict-ready"

  echo "passed: FX-INS-010 reinstall-idempotency"
}

check_healthy_doctor() {
  local fixture="$FIXTURE_ROOT/FX-INS-020-healthy-doctor"
  local clone home_dir output

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo healthy-doctor)"
  home_dir="$TEMP_ROOT/healthy-doctor/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  output="$(run_setup "$clone" "$home_dir" --doctor --strict)"

  require_fixed "=== oh-my-ai doctor (read-only) ===" "$output"
  if grep -q -E '^dangling:' <<<"$output"; then
    fail "healthy doctor reported a dangling symlink"
  fi

  echo "passed: FX-INS-020 healthy-doctor"
}

check_broken_install() {
  local fixture="$FIXTURE_ROOT/FX-INS-030-broken-install"
  local clone home_dir default_output strict_output strict_status

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo broken-install)"
  home_dir="$TEMP_ROOT/broken-install/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null

  rm -rf -- "$clone/skills"
  rm -f -- "$clone/claude/CLAUDE.md"

  default_output="$(run_setup "$clone" "$home_dir" --doctor)"
  require_fixed "dangling: $home_dir/.claude/CLAUDE.md" "$default_output"
  require_fixed "Claude: incomplete" "$default_output"
  require_fixed "Codex: incomplete" "$default_output"

  set +e
  strict_output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)"
  strict_status=$?
  set -e
  [ "$strict_status" -eq 1 ] || fail "strict doctor exit code was $strict_status, expected 1"
  require_fixed "dangling: $home_dir/.claude/CLAUDE.md" "$strict_output"

  echo "passed: FX-INS-030 broken-install"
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

# Doctor guidance is only useful if following it literally clears strict failure.
# Case A: a dangling link is preserved until the user resolves it.
# Case B: managed source is gone      -> install-shared skips, so it must tell the
#         user to remove the dangling link instead.
check_dangling_link_recovery() {
  local fixture="$FIXTURE_ROOT/FX-INS-040-dangling-link-recovery"
  local clone home_dir output link_path

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo dangling-link-recovery)"
  home_dir="$TEMP_ROOT/dangling-link-recovery/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null

  # --- Case A: source present, link broken by repointing it at a missing path.
  link_path="$home_dir/.claude/CLAUDE.md"
  rm -f -- "$link_path"
  ln -s "$clone/claude/CLAUDE.md.missing" "$link_path"

  output="$(run_setup "$clone" "$home_dir" --doctor)"
  require_fixed "dangling: $link_path" "$output"
  require_fixed "link preserved; resolve the conflict yourself" "$output"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "case A: strict doctor did not fail on dangling link"

  # Verify preservation, then resolve the conflict explicitly.
  if run_setup "$clone" "$home_dir" --install-shared >/dev/null; then fail "case A: dangling link was accepted"; fi
  [ "$(readlink "$link_path")" = "$clone/claude/CLAUDE.md.missing" ] || fail "case A: link changed"
  rm -- "$link_path"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] \
    || fail "case A: strict doctor still fails after following install-shared guidance"

  # --- Case B: an optional managed source is absent, so install-shared cannot help.
  # Core runtime readiness remains healthy after the user follows the printed
  # guidance, which makes this a host pre-existing dangling-link check.
  rm -rf -- "$clone/claude/agents" "$home_dir/.claude/agents" # TEMP_ROOT 아래 fixture 복제본·home에서만 소스 부재 전제를 되살리고 Case A 링크를 치운다
  link_path="$home_dir/.claude/agents"
  ln -s "$clone/claude/agents.missing" "$link_path"

  output="$(run_setup "$clone" "$home_dir" --doctor)"
  require_fixed "dangling: $link_path" "$output"
  require_fixed "source $clone/claude/agents is also missing" "$output"
  require_fixed "to clear it: rm '$link_path'" "$output"
  if grep -q -E "source exists; run: make install-shared to relink" <<<"$output"; then
    fail "case B: doctor recommended install-shared although the source is missing"
  fi
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "case B: strict doctor did not fail on dangling link"

  # Following install-shared must NOT be enough here; the link is still dangling.
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] \
    || fail "case B: expected install-shared to be insufficient while the source is missing"

  # Follow the printed guidance instead.
  rm -- "$link_path"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] \
    || fail "case B: strict doctor still fails after removing the dangling link as instructed"

  echo "passed: FX-INS-040 dangling-link-recovery"
}

check_existing_claude_settings_merge() {
  local fixture="$FIXTURE_ROOT/FX-INS-050-existing-claude-settings"
  local clone home_dir output

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo existing-claude-settings)"
  home_dir="$TEMP_ROOT/existing-claude-settings/home"
  mkdir -p "$home_dir/.claude" "$home_dir/.codex"
  node -e '
    const fs = require("fs");
    const settings = {
      theme: "user-theme",
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "user-session-hook" }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "user-prompt-hook" }] }],
        Stop: [{ hooks: [{ type: "command", command: "user-completion-notify-stop-hook" }] }],
      },
    };
    fs.writeFileSync(process.argv[1], `${JSON.stringify(settings, null, 2)}\n`);
  ' "$home_dir/.claude/settings.json"
  node -e '
    const fs = require("fs");
    const hooks = {
      userSetting: "preserved",
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "user-codex-session-hook" }] }],
        PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "user-codex-post-tool-hook" }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "user-codex-session-end-hook" }] }],
      },
    };
    fs.writeFileSync(process.argv[1], `${JSON.stringify(hooks, null, 2)}\n`);
  ' "$home_dir/.codex/hooks.json"

  output="$(run_setup "$clone" "$home_dir" --install-shared)"
  require_fixed "Claude managed hooks: updated" "$output"
  require_fixed "Claude: configured" "$output"
  require_fixed '"theme": "user-theme"' "$(cat "$home_dir/.claude/settings.json")"
  require_fixed "user-session-hook" "$(cat "$home_dir/.claude/settings.json")"
  require_fixed "user-prompt-hook" "$(cat "$home_dir/.claude/settings.json")"
  # RPL-340: 사용자 Stop 훅은 보존하고 oh-my-ai Stop 훅은 재설치해도 정확히 1개여야 한다(temp HOME 한정).
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  node -e '
    const settings = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const cmds = (settings.hooks.Stop || []).flatMap((g) => g.hooks || []).map((h) => String(h.command));
    const user = cmds.filter((c) => c === "user-completion-notify-stop-hook").length;
    const ours = cmds.filter((c) => /hook claude Stop/.test(c)).length;
    if (user !== 1 || ours !== 1) { console.error(`Stop hooks user=${user} oh-my-ai=${ours}`); process.exit(1); }
  ' "$home_dir/.claude/settings.json" || fail "Stop hook merge not idempotent or user Stop hook lost"
  require_fixed '"userSetting": "preserved"' "$(cat "$home_dir/.codex/hooks.json")"
  require_fixed "user-codex-session-hook" "$(cat "$home_dir/.codex/hooks.json")"
  require_fixed "user-codex-post-tool-hook" "$(cat "$home_dir/.codex/hooks.json")"
  require_fixed "user-codex-session-end-hook" "$(cat "$home_dir/.codex/hooks.json")"
  assert_managed_hooks_once claude "$home_dir/.claude/settings.json"
  assert_managed_hooks_once codex "$home_dir/.codex/hooks.json"

  echo "passed: FX-INS-050 existing-claude-settings"
}

check_existing_skill_directories() {
  local fixture="$FIXTURE_ROOT/FX-INS-060-existing-skill-directories"
  local clone home_dir

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo existing-skill-directories)"
  home_dir="$TEMP_ROOT/existing-skill-directories/home"
  mkdir -p "$home_dir/.claude/skills/user-skill" "$home_dir/.agents/skills/user-skill"
  printf '%s\n' 'user Claude skill' >"$home_dir/.claude/skills/user-skill/SKILL.md"
  printf '%s\n' 'user Codex skill' >"$home_dir/.agents/skills/user-skill/SKILL.md"

  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  require_fixed "user Claude skill" "$(cat "$home_dir/.claude/skills/user-skill/SKILL.md")"
  require_fixed "user Codex skill" "$(cat "$home_dir/.agents/skills/user-skill/SKILL.md")"
  assert_link "$home_dir/.claude/skills/work-start" "$clone/skills/work-start"
  assert_link "$home_dir/.agents/skills/work-start" "$clone/skills/work-start"

  echo "passed: FX-INS-060 existing-skill-directories"
}

check_work_start_conflict() {
  local fixture="$FIXTURE_ROOT/FX-INS-070-work-start-conflict"
  local clone home_dir output status

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo work-start-conflict)"
  home_dir="$TEMP_ROOT/work-start-conflict/home"
  mkdir -p "$home_dir/.claude/skills/work-start"
  printf '%s\n' 'user-owned work-start skill' >"$home_dir/.claude/skills/work-start/SKILL.md"

  set +e
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "work-start collision install exit code was $status, expected 1"
  require_fixed "Claude work-start skill exists and does not point to this repository" "$output"
  require_fixed "Claude: conflict" "$output"
  require_fixed "user-owned work-start skill" "$(cat "$home_dir/.claude/skills/work-start/SKILL.md")"

  echo "passed: FX-INS-070 work-start-conflict"
}

check_invalid_existing_json() {
  local fixture="$FIXTURE_ROOT/FX-INS-080-invalid-existing-json"
  local clone home_dir output status before after

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo invalid-existing-json)"
  home_dir="$TEMP_ROOT/invalid-existing-json/home"
  mkdir -p "$home_dir/.claude"
  printf '%s\n' '{ invalid JSON' >"$home_dir/.claude/settings.json"
  before="$(file_hash "$home_dir/.claude/settings.json")"

  set +e
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)"
  status=$?
  set -e
  after="$(file_hash "$home_dir/.claude/settings.json")"
  [ "$status" -eq 1 ] || fail "invalid JSON install exit code was $status, expected 1"
  [ "$before" = "$after" ] || fail "invalid existing Claude JSON was changed"
  require_fixed "hook merge conflict" "$output"
  require_fixed "Claude: conflict" "$output"

  echo "passed: FX-INS-080 invalid-existing-json"
}

check_semantic_hook_dedup() {
  local fixture="$FIXTURE_ROOT/FX-INS-050-existing-claude-settings"
  local clone home_dir output

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo semantic-hook-dedup)"
  home_dir="$TEMP_ROOT/semantic-hook-dedup/home"
  mkdir -p "$home_dir/.claude" "$home_dir/.codex"

  node -e '
    const fs = require("fs");
    const claude = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const codex = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const claudePrompt = claude.hooks.UserPromptSubmit[0].hooks[0];
    claudePrompt.command = `REPO="$(dirname "$(dirname "$(readlink -f ~/.claude/settings.json)")")"; node "$REPO/scripts/prompt-routing-hook.mjs" --format claude-json || true`;
    claude.hooks.UserPromptSubmit[0].hooks.push({ type: "command", command: "echo oh-my-ai is only a user hook" });
    claude.hooks.PostToolUse.find((group) => group.matcher === "Skill").matcher = " ^Skill$ ";
    claude.hooks.SessionStart[0].hooks[0].command = claude.hooks.SessionStart[0].hooks[0].command.replace(/\s+/g, "   ").replace(/"\$HOME\/\.local\/bin\/oh-my-ai"/g, "$HOME/.local/bin/oh-my-ai") + "   ";
    codex.hooks.UserPromptSubmit[0].hooks[0].command = codex.hooks.UserPromptSubmit[0].hooks[0].command.replace(/; then/g, ";    then").replace(/"\$HOME\/\.local\/bin\/oh-my-ai"/g, "$HOME/.local/bin/oh-my-ai") + " ";
    fs.writeFileSync(process.argv[3], `${JSON.stringify(claude, null, 2)}\n`);
    fs.writeFileSync(process.argv[4], `${JSON.stringify(codex, null, 2)}\n`);
  ' "$clone/claude/settings.json" "$clone/codex/hooks.json" "$home_dir/.claude/settings.json" "$home_dir/.codex/hooks.json"

  output="$(run_setup "$clone" "$home_dir" --install-shared)"
  require_fixed "Claude managed hooks: updated" "$output"
  require_fixed "Codex managed hooks: updated" "$output"
  require_fixed "echo oh-my-ai is only a user hook" "$(cat "$home_dir/.claude/settings.json")"
  assert_managed_hooks_once claude "$home_dir/.claude/settings.json"
  assert_managed_hooks_once codex "$home_dir/.codex/hooks.json"
  [ "$(node "$clone/scripts/merge-runtime-hooks.mjs" --mode check --runtime claude --source "$clone/claude/settings.json" --target "$home_dir/.claude/settings.json")" = "ready" ] \
    || fail "Claude semantic variants were not canonicalised"
  [ "$(node "$clone/scripts/merge-runtime-hooks.mjs" --mode check --runtime codex --source "$clone/codex/hooks.json" --target "$home_dir/.codex/hooks.json")" = "ready" ] \
    || fail "Codex semantic variants were not canonicalised"

  echo "passed: semantic hook dedup variants"
}

check_legacy_customization_preservation() {
  local fixture="$FIXTURE_ROOT/FX-INS-050-existing-claude-settings"
  local clone canonical_home home_dir output status before after scenario

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo legacy-customization-preservation)"

  # The historic official command is accepted and canonicalised to one current
  # operation. The assertion below is independent of merge-runtime-hooks.mjs.
  canonical_home="$TEMP_ROOT/legacy-canonical/home"
  mkdir -p "$canonical_home/.claude"
  node -e '
    const fs = require("fs");
    const settings = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    settings.hooks.UserPromptSubmit[0].hooks[0].command = `REPO="$(dirname "$(dirname "$(readlink -f ~/.claude/settings.json)")")"; node "$REPO/scripts/prompt-routing-hook.mjs" --format=claude-json || true`;
    fs.writeFileSync(process.argv[2], `${JSON.stringify(settings, null, 2)}\n`);
  ' "$clone/claude/settings.json" "$canonical_home/.claude/settings.json"
  run_setup "$clone" "$canonical_home" --install-shared >/dev/null
  assert_managed_hooks_once claude "$canonical_home/.claude/settings.json"
  [ "$(node "$clone/scripts/merge-runtime-hooks.mjs" --mode check --runtime claude --source "$clone/claude/settings.json" --target "$canonical_home/.claude/settings.json")" = "ready" ] \
    || fail "official legacy Hook was not canonicalised"

  for scenario in prefix suffix and fallback extra-env; do
    home_dir="$TEMP_ROOT/legacy-custom-$scenario/home"
    mkdir -p "$home_dir/.claude"
    node -e '
      const fs = require("fs");
      const scenario = process.argv[3];
      const settings = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const legacy = `REPO="$(dirname "$(dirname "$(readlink -f ~/.claude/settings.json)")")"; node "$REPO/scripts/prompt-routing-hook.mjs" --format=claude-json`;
      const commands = {
        prefix: `echo USER_BEFORE; ${legacy}`,
        suffix: `${legacy}; echo USER_AFTER`,
        and: `${legacy} && custom-command`,
        fallback: `${legacy} || fallback-command`,
        "extra-env": `CUSTOM=value ${legacy}`,
      };
      settings.hooks.UserPromptSubmit[0].hooks[0].command = commands[scenario];
      fs.writeFileSync(process.argv[2], `${JSON.stringify(settings, null, 2)}\n`);
    ' "$clone/claude/settings.json" "$home_dir/.claude/settings.json" "$scenario"
    before="$(file_hash "$home_dir/.claude/settings.json")"
    set +e
    output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)"
    status=$?
    set -e
    after="$(file_hash "$home_dir/.claude/settings.json")"
    [ "$status" -eq 1 ] || fail "legacy $scenario install exit code was $status, expected 1"
    [ "$before" = "$after" ] || fail "legacy $scenario customization was changed"
    require_fixed "Claude: conflict" "$output"
    [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "legacy $scenario conflict did not fail strict doctor"
  done

  # A plain text reference is not a legacy operation and stays alongside the
  # newly added managed Hook instead of creating a false conflict.
  home_dir="$TEMP_ROOT/legacy-incidental/home"
  mkdir -p "$home_dir/.claude"
  node -e '
    const fs = require("fs");
    const settings = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    settings.hooks.UserPromptSubmit[0].hooks[0].command = "echo scripts/prompt-routing-hook.mjs is a user note";
    fs.writeFileSync(process.argv[2], `${JSON.stringify(settings, null, 2)}\n`);
  ' "$clone/claude/settings.json" "$home_dir/.claude/settings.json"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  require_fixed "echo scripts/prompt-routing-hook.mjs is a user note" "$(cat "$home_dir/.claude/settings.json")"
  assert_managed_hooks_once claude "$home_dir/.claude/settings.json"

  echo "passed: legacy customization preservation"
}

check_disabled_runtime_states() {
  local fixture="$FIXTURE_ROOT/FX-INS-090-runtime-strict-readiness"
  local clone home_dir output status claude_before codex_before

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo disabled-runtime-states)"
  home_dir="$TEMP_ROOT/disabled-runtime-states/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null

  node -e 'const fs = require("fs"); const p = process.argv[1]; const settings = JSON.parse(fs.readFileSync(p, "utf8")); settings.disableAllHooks = true; fs.writeFileSync(p, `${JSON.stringify(settings, null, 2)}\n`);' "$home_dir/.claude/settings.json"
  claude_before="$(file_hash "$home_dir/.claude/settings.json")"
  set +e
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "disabled Claude install exit code was $status, expected 1"
  require_fixed "Claude: incomplete" "$output"
  require_fixed "disableAllHooks=true" "$output"
  [ "$claude_before" = "$(file_hash "$home_dir/.claude/settings.json")" ] || fail "disabled Claude settings were changed"
  claude_before="$(file_hash "$home_dir/.claude/settings.json")"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "strict doctor accepted disabled Claude hooks"
  [ "$claude_before" = "$(file_hash "$home_dir/.claude/settings.json")" ] || fail "doctor changed disabled Claude settings"

  node -e 'const fs = require("fs"); const p = process.argv[1]; const settings = JSON.parse(fs.readFileSync(p, "utf8")); settings.disableAllHooks = false; fs.writeFileSync(p, `${JSON.stringify(settings, null, 2)}\n`);' "$home_dir/.claude/settings.json"
  printf '%s\n' '[features]' 'hooks = false' >"$home_dir/.codex/config.toml"
  codex_before="$(file_hash "$home_dir/.codex/config.toml")"
  set +e
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "disabled Codex install exit code was $status, expected 1"
  require_fixed "Codex: incomplete" "$output"
  require_fixed "[features] hooks = false" "$output"
  [ "$codex_before" = "$(file_hash "$home_dir/.codex/config.toml")" ] || fail "disabled Codex config was changed"
  codex_before="$(file_hash "$home_dir/.codex/config.toml")"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "strict doctor accepted disabled Codex hooks"
  [ "$codex_before" = "$(file_hash "$home_dir/.codex/config.toml")" ] || fail "doctor changed disabled Codex config"

  node -e 'const fs = require("fs"); const p = process.argv[1]; const settings = JSON.parse(fs.readFileSync(p, "utf8")); settings.disableAllHooks = true; fs.writeFileSync(p, `${JSON.stringify(settings, null, 2)}\n`);' "$home_dir/.claude/settings.json"
  set +e
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "both disabled Runtime install exit code was $status, expected 1"
  require_fixed "Claude: incomplete" "$output"
  require_fixed "Codex: incomplete" "$output"

  node -e 'const fs = require("fs"); const p = process.argv[1]; const settings = JSON.parse(fs.readFileSync(p, "utf8")); settings.disableAllHooks = false; fs.writeFileSync(p, `${JSON.stringify(settings, null, 2)}\n`);' "$home_dir/.claude/settings.json"
  printf '%s\n' '[features]' 'hooks = true' >"$home_dir/.codex/config.toml"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] || fail "strict doctor rejected enabled Runtime hooks"

  echo "passed: disabled Claude and Codex runtime states"
}

check_core_requirement_matrix() {
  local fixture="$FIXTURE_ROOT/FX-INS-090-runtime-strict-readiness"
  local scenario clone home_dir output

  check_fixture_metadata "$fixture"
  for scenario in missing-cli missing-harness missing-claude-hook missing-codex-hook missing-claude-skill missing-codex-skill; do
    clone="$(clone_fixture_repo "$scenario")"
    home_dir="$TEMP_ROOT/$scenario/home"
    run_setup "$clone" "$home_dir" --install-shared >/dev/null
    case "$scenario" in
      missing-cli) rm -f -- "$home_dir/.local/bin/oh-my-ai" ;;
      missing-harness) rm -f -- "$home_dir/.local/bin/harness-event" ;;
      missing-claude-hook) node -e 'require("fs").writeFileSync(process.argv[1], "{\"hooks\":{}}\n")' "$home_dir/.claude/settings.json" ;;
      missing-codex-hook) node -e 'require("fs").writeFileSync(process.argv[1], "{\"hooks\":{}}\n")' "$home_dir/.codex/hooks.json" ;;
      missing-claude-skill) rm -f -- "$home_dir/.claude/skills/work-start" ;;
      missing-codex-skill) rm -f -- "$home_dir/.agents/skills/work-start" ;;
    esac
    [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "$scenario did not fail strict doctor"
    output="$(run_setup "$clone" "$home_dir" --doctor)"
    case "$scenario" in
      missing-cli) require_fixed "Claude: incomplete" "$output"; require_fixed "Codex: incomplete" "$output" ;;
      missing-harness|missing-claude-hook|missing-claude-skill) require_fixed "Claude: incomplete" "$output"; require_fixed "Codex: configured" "$output" ;;
      missing-codex-hook|missing-codex-skill) require_fixed "Claude: configured" "$output"; require_fixed "Codex: incomplete" "$output" ;;
    esac
  done

  echo "passed: CLI, entrypoint, Hook, and work-start strict matrix"
}

break_runtime_contract() {
  local skill="$1"
  local runtime="$2"
  local comment_only="$3"
  node -e '
    const fs = require("fs");
    const [skill, runtime, commentOnly] = process.argv.slice(1);
    const heading = runtime === "claude" ? "## Claude Code Runtime Entry" : "## Codex Runtime Entry";
    const content = fs.readFileSync(skill, "utf8");
    const start = content.indexOf(`${heading}\n`);
    const end = content.indexOf("\n## ", start + heading.length + 1);
    if (start < 0) process.exit(2);
    const sectionEnd = end < 0 ? content.length : end;
    let section = content.slice(start, sectionEnd)
      .replaceAll("public_entry = \"$HOME/.local/bin/oh-my-ai\" work-start -- \"<single task argument>\"", "public_entry = scripts/work-start.sh")
      .replaceAll("\"$HOME/.local/bin/oh-my-ai\" work-start -- \"<single task argument>\"", "scripts/work-start.sh");
    if (commentOnly === "comment-only") {
      section += "\n<!-- example only: \\\"$HOME/.local/bin/oh-my-ai\\\" work-start -- \\\"<single task argument>\\\" -->\n";
    }
    fs.writeFileSync(skill, content.slice(0, start) + section + content.slice(sectionEnd));
  ' "$skill" "$runtime" "$comment_only"
}

check_work_start_runtime_contracts() {
  local fixture="$FIXTURE_ROOT/FX-INS-100-work-start-runtime-contract"
  local scenario clone home_dir output expected_runtime other_runtime

  check_fixture_metadata "$fixture"
  for scenario in claude-relative-path codex-relative-path claude-comment-only codex-comment-only; do
    clone="$(clone_fixture_repo "work-start-contract-$scenario")"
    home_dir="$TEMP_ROOT/work-start-contract-$scenario/home"
    run_setup "$clone" "$home_dir" --install-shared >/dev/null
    [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] || fail "$scenario baseline was not strict-ready"
    case "$scenario" in
      claude-*) expected_runtime="claude"; other_runtime="Codex" ;;
      codex-*) expected_runtime="codex"; other_runtime="Claude" ;;
    esac
    case "$scenario" in
      *comment-only) break_runtime_contract "$clone/skills/work-start/SKILL.md" "$expected_runtime" comment-only ;;
      *) break_runtime_contract "$clone/skills/work-start/SKILL.md" "$expected_runtime" relative-path ;;
    esac
    [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "$scenario did not fail doctor-strict"
    output="$(run_setup "$clone" "$home_dir" --doctor)"
    if [ "$expected_runtime" = "claude" ]; then
      require_fixed "Claude: incomplete" "$output"
      require_fixed "Codex: configured" "$output"
    else
      require_fixed "Claude: configured" "$output"
      require_fixed "Codex: incomplete" "$output"
    fi
  done

  echo "passed: FX-INS-100 runtime-specific Work-start Skill contracts"
}

check_runtime_strict_readiness() {
  local fixture="$FIXTURE_ROOT/FX-INS-090-runtime-strict-readiness"
  local clone home_dir output status

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo runtime-strict-readiness)"
  home_dir="$TEMP_ROOT/runtime-strict-readiness/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] || fail "strict doctor did not accept a complete install"

  rm -f -- "$home_dir/.agents/skills/work-start"
  set +e
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "strict doctor exit code was $status, expected 1 for missing Codex work-start"
  require_fixed "Codex: incomplete" "$output"

  echo "passed: FX-INS-090 runtime-strict-readiness"
}

check_installed_work_start_e2e() {
  local clone home_dir target output task fixture invocation_log status

  fixture="$FIXTURE_ROOT/FX-WS-E2E-001-claude-installed-explicit-invocation"
  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo work-start-e2e-claude)"
  home_dir="$TEMP_ROOT/work-start-e2e-claude/home"
  target="$TEMP_ROOT/work-start-e2e-claude/target repository"
  make_target_repo "$target"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  assert_link "$home_dir/.claude/skills/work-start" "$clone/skills/work-start"
  node "$clone/scripts/check-work-start-runtime-contract.mjs" --runtime claude --skill "$home_dir/.claude/skills/work-start/SKILL.md" \
    || fail "installed Claude Skill does not reference the public Work-start entry"
  task='quoted task: preserve "spaces" $ dollar ; semicolon * star 한글 work-start'
  invocation_log="$TEMP_ROOT/work-start-e2e-claude/engine-invocations.log"
  output="$(run_installed_work_start "$target" "$home_dir/.local/bin/oh-my-ai" "$task" "$invocation_log" claude claude-installed-e2e)"
  assert_work_start_artifact "$target" "$clone" "$output" "$invocation_log"
  grep -r -q -F -- "$task" "$target/.oh-my-ai/work-start" || fail "Claude public entry changed the single task argument"
  output="$(run_installed_prompt_hook "$target" "$home_dir/.local/bin/oh-my-ai" claude "$task" claude-installed-e2e)"
  assert_post_execution_hook_suppressed "$output" "Claude"
  [ "$(engine_invocation_count "$invocation_log")" = "1" ] || fail "Claude post-execution hook invoked the Engine"
  [ "$(artifact_directory_count "$target/.oh-my-ai/work-start")" = "1" ] || fail "Claude post-execution hook created an artifact"
  echo "passed: FX-WS-E2E-001 Claude installed explicit invocation"

  fixture="$FIXTURE_ROOT/FX-WS-E2E-002-codex-installed-explicit-invocation"
  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo work-start-e2e-codex)"
  home_dir="$TEMP_ROOT/work-start-e2e-codex/home"
  target="$TEMP_ROOT/work-start-e2e-codex/target repository"
  make_target_repo "$target"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  assert_link "$home_dir/.agents/skills/work-start" "$clone/skills/work-start"
  node "$clone/scripts/check-work-start-runtime-contract.mjs" --runtime codex --skill "$home_dir/.agents/skills/work-start/SKILL.md" \
    || fail "installed Codex Skill does not reference the public Work-start entry"
  task='$work-start quoted task: preserve "spaces" $ dollar ; semicolon * star 한글 work-start'
  invocation_log="$TEMP_ROOT/work-start-e2e-codex/engine-invocations.log"
  # Strip an ambient Claude session (this fixture may itself run inside
  # Claude Code) so it cannot outrank the Codex runtime this call simulates.
  output="$(cd "$target" && unset CLAUDE_CODE_SESSION_ID CLAUDE_CODE_CHILD_SESSION && HOME="$home_dir" OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" OH_MY_AI_WORK_START_SESSION_ID=codex-installed-e2e "$clone/scripts/codex-work-start-entry.sh" "$task")"
  assert_work_start_artifact "$target" "$clone" "$output" "$invocation_log"
  if grep -q -F -- '$work-start quoted' <<<"$output"; then
    fail "Codex entry leaked the explicit invocation token into its artifact"
  fi
  grep -r -q -F -- 'quoted task: preserve "spaces" $ dollar ; semicolon * star 한글 work-start' "$target/.oh-my-ai/work-start" \
    || fail "Codex entry changed the task body after removing its explicit token"
  output="$(run_installed_prompt_hook "$target" "$home_dir/.local/bin/oh-my-ai" codex 'quoted task: preserve "spaces" $ dollar ; semicolon * star 한글 work-start' codex-installed-e2e)"
  assert_post_execution_hook_suppressed "$output" "Codex"
  [ "$(engine_invocation_count "$invocation_log")" = "1" ] || fail "Codex post-execution hook invoked the Engine"
  [ "$(artifact_directory_count "$target/.oh-my-ai/work-start")" = "1" ] || fail "Codex post-execution hook created an artifact"

  set +e
  (cd "$target" && HOME="$home_dir" OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" "$clone/scripts/codex-work-start-entry.sh" '$work-start first' second) >/dev/null 2>&1
  status=$?
  set -e
  [ "$status" -eq 2 ] || fail "Codex entry accepted multiple task argv"
  [ "$(engine_invocation_count "$invocation_log")" = "1" ] || fail "Codex multi-argv rejection invoked the Engine"
  echo "passed: FX-WS-E2E-002 Codex installed explicit invocation"
}

check_installed_external_repository_notice_e2e() {
  local clone home_dir target cache_dir config_dir manifest output first_artifact second_artifact
  local cache_file lock_file waited_ms=0

  clone="$(clone_fixture_repo work-start-external-repository-notice)"
  home_dir="$TEMP_ROOT/work-start-external-repository-notice/home"
  target="$TEMP_ROOT/work-start-external-repository-notice/user-project"
  cache_dir="$TEMP_ROOT/work-start-external-repository-notice/xdg-cache"
  config_dir="$TEMP_ROOT/work-start-external-repository-notice/xdg-config"
  manifest="$TEMP_ROOT/work-start-external-repository-notice/manifest.json"
  cache_file="$cache_dir/oh-my-ai/notice-manifest.json"
  lock_file="$cache_dir/oh-my-ai/notice-refresh.lock"

  make_target_repo "$target"
  mkdir -p "$cache_dir" "$config_dir"
  cat >"$manifest" <<'JSON'
{
  "schema_version": 1,
  "notices": [
    {
      "notice_id": "fx-external-repository-v1-1-0",
      "message": "fixture: v1.1.0 update available.",
      "action_url": "https://github.com/aixion1506/oh-my-ai/releases/tag/v1.1.0",
      "min_version": "1.0.0",
      "max_version": "1.1.0"
    }
  ]
}
JSON

  run_setup "$clone" "$home_dir" --install-shared >/dev/null

  output="$(
    cd "$target"
    HOME="$home_dir" XDG_CACHE_HOME="$cache_dir" XDG_CONFIG_HOME="$config_dir" \
      NOTICE_MANIFEST_URL="file://$manifest" \
      "$home_dir/.local/bin/oh-my-ai" work-start -- "first notice run"
  )"
  grep -q -F -- "oh-my-ai notice:" <<<"$output" \
    && fail "external repository first Work-start displayed a newly refreshed Notice"
  first_artifact="$(printf '%s\n' "$output" | sed -n 's/^work-start artifact created: //p' | tail -1)"
  [ -n "$first_artifact" ] || fail "external repository first Work-start did not report an artifact"
  [ -f "$target/$first_artifact/handoff-candidate.md" ] \
    || fail "external repository first Candidate was not created under the user project"
  [ ! -e "$clone/.oh-my-ai/work-start" ] \
    || fail "external repository first Candidate leaked into the Engine source"

  while [ ! -s "$cache_file" ] && [ "$waited_ms" -lt 3000 ]; do
    sleep 0.02
    waited_ms=$((waited_ms + 20))
  done
  [ -s "$cache_file" ] || fail "external repository first Work-start did not refresh the Notice cache"
  while [ -e "$lock_file" ] && [ "$waited_ms" -lt 6000 ]; do
    sleep 0.02
    waited_ms=$((waited_ms + 20))
  done
  [ ! -e "$lock_file" ] || fail "external repository Notice refresh lock did not clear"

  output="$(
    cd "$target"
    HOME="$home_dir" XDG_CACHE_HOME="$cache_dir" XDG_CONFIG_HOME="$config_dir" \
      NOTICE_MANIFEST_URL="file://$manifest" \
      "$home_dir/.local/bin/oh-my-ai" work-start -- "second notice run"
  )"
  grep -q -F -- "oh-my-ai notice:" <<<"$output" \
    || fail "external repository second Work-start did not display the cached Notice"
  grep -q -F -- "fixture: v1.1.0 update available." <<<"$output" \
    || fail "external repository second Work-start omitted the Notice message"
  grep -q -F -- "https://github.com/aixion1506/oh-my-ai/releases/tag/v1.1.0" <<<"$output" \
    || fail "external repository second Work-start omitted the Notice action URL"
  [ "$(printf '%s\n' "$output" | tail -4 | sed -n '1p')" = "oh-my-ai notice:" ] \
    || fail "external repository Notice was not emitted at the Work-start output tail"

  second_artifact="$(printf '%s\n' "$output" | sed -n 's/^work-start artifact created: //p' | tail -1)"
  [ -f "$target/$second_artifact/handoff-candidate.md" ] \
    || fail "external repository second Candidate was not created under the user project"
  if grep -r -q -F -- "fixture: v1.1.0 update available." \
    "$target/$first_artifact" "$target/$second_artifact"; then
    fail "external repository Notice text leaked into a Candidate Artifact"
  fi
  [ ! -e "$target/VERSION" ] || fail "fixture unexpectedly placed VERSION in the user project"
  [ ! -e "$target/scripts/notice.mjs" ] || fail "fixture unexpectedly placed notice.mjs in the user project"

  echo "passed: FX-WS-E2E-008 external repository installed Product Notice"
}

check_work_start_post_execution_boundary() {
  local fixture="$FIXTURE_ROOT/FX-WS-E2E-007-post-execution-human-review"
  local clone home_dir target_a target_b target_symlink invocation_log task other_task output continuation_output other_repo_output expired_task expired_output session_a session_b session_codex engine_only_task no_session_task external_state state_a_exec state_a_sugg state_b_exec state_b_sugg state_symlink_exec legacy_b_exec engine_state_error_log

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo work-start-post-execution-boundary)"
  home_dir="$TEMP_ROOT/work-start-post-execution-boundary/home"
  target_a="$TEMP_ROOT/work-start-post-execution-boundary/target repository a"
  target_b="$TEMP_ROOT/work-start-post-execution-boundary/target repository b"
  target_symlink="$TEMP_ROOT/work-start-post-execution-boundary/target repository symlink"
  invocation_log="$TEMP_ROOT/work-start-post-execution-boundary/engine-invocations.log"
  task='구현을 시작하기 전에 관련 코드와 영향 범위를 먼저 모아줘. POST-EXECUTION-BOUNDARY'
  other_task='구현을 시작하기 전에 관련 코드와 영향 범위를 먼저 모아줘. OTHER-POST-EXECUTION-TASK'
  session_a='claude-session-a'
  session_b='claude-session-b'
  session_codex='codex-session-a'
  make_target_repo "$target_a"
  make_target_repo "$target_b"
  make_target_repo "$target_symlink"
  state_a_exec="$(resolve_user_state_file "$target_a" work-start/execution.json "$clone/scripts/lib/user-local-state.mjs")"
  state_a_sugg="$(resolve_user_state_file "$target_a" work-start/suggestions.json "$clone/scripts/lib/user-local-state.mjs")"
  state_b_exec="$(resolve_user_state_file "$target_b" work-start/execution.json "$clone/scripts/lib/user-local-state.mjs")"
  state_b_sugg="$(resolve_user_state_file "$target_b" work-start/suggestions.json "$clone/scripts/lib/user-local-state.mjs")"
  state_symlink_exec="$(resolve_user_state_file "$target_symlink" work-start/execution.json "$clone/scripts/lib/user-local-state.mjs")"
  legacy_b_exec="$target_b/.oh-my-ai/state/work-start-execution-state.json"
  engine_state_error_log="$TEMP_ROOT/work-start-post-execution-boundary/engine-state-error.log"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null

  # Two Sessions can invoke an identical Task. An Engine without a verifiable
  # Session must not infer either Session from invocation order.
  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" claude "/work-start $task" "$session_a")"
  assert_post_execution_hook_suppressed "$output" "Claude explicit payload"
  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" claude "/work-start $task" "$session_b")"
  assert_post_execution_hook_suppressed "$output" "Claude second explicit payload"

  output="$(run_installed_work_start "$target_a" "$home_dir/.local/bin/oh-my-ai" "$task" "$invocation_log")"
  assert_work_start_artifact "$target_a" "$clone" "$output" "$invocation_log"
  [ ! -e "$state_a_exec" ] \
    || fail "missing Engine Session created an execution marker"
  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" claude "$task" "$session_a")"
  assert_post_execution_hook_not_suppressed "$output" "Claude Session A without Engine Session"
  rm -f -- "$state_a_sugg"
  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" claude "$task" "$session_b")"
  assert_post_execution_hook_not_suppressed "$output" "Claude Session B without Engine Session"
  rm -f -- "$state_a_sugg"

  output="$(run_installed_work_start "$target_a" "$home_dir/.local/bin/oh-my-ai" "$task" "$invocation_log" claude "$session_a")"
  [ "$(engine_invocation_count "$invocation_log")" = "2" ] || fail "Claude exact-session Engine did not run"
  [ "$(artifact_directory_count "$target_a/.oh-my-ai/work-start")" = "2" ] || fail "Claude exact-session Engine did not create one artifact"
  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" claude "$task" "$session_a")"
  assert_post_execution_hook_suppressed "$output" "Claude transformed exact-session payload"
  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" codex "$task" "$session_a")"
  assert_post_execution_hook_not_suppressed "$output" "Codex different Runtime"
  rm -f -- "$state_a_sugg"
  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" claude "$task" "$session_b")"
  assert_post_execution_hook_not_suppressed "$output" "Claude different Session"
  rm -f -- "$state_a_sugg"

  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" claude "$other_task" "$session_a")"
  assert_post_execution_hook_not_suppressed "$output" "Claude different Task"
  rm -f -- "$state_a_sugg"

  continuation_output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" claude 'Gather Context로 진행해줘.' "$session_a")"
  if grep -q -F -- 'Suggested by oh-my-ai: Work-start' <<<"$continuation_output"; then
    fail "explicit continuation prompt was re-routed to Work-start"
  fi
  [ "$(engine_invocation_count "$invocation_log")" = "2" ] || fail "continuation prompt invoked the Engine"
  [ "$(artifact_directory_count "$target_a/.oh-my-ai/work-start")" = "2" ] || fail "continuation prompt created an artifact"

  other_repo_output="$(run_installed_prompt_hook "$target_b" "$home_dir/.local/bin/oh-my-ai" claude "$task" "$session_a")"
  assert_post_execution_hook_not_suppressed "$other_repo_output" "Claude different Repository"

  engine_only_task='구현을 시작하기 전에 관련 코드와 영향 범위를 먼저 모아줘. ENGINE-ONLY-SESSION'
  output="$(run_installed_work_start "$target_b" "$home_dir/.local/bin/oh-my-ai" "$engine_only_task" "$invocation_log" claude "$session_a")"
  output="$(run_installed_prompt_hook "$target_b" "$home_dir/.local/bin/oh-my-ai" claude "$engine_only_task" __missing__)"
  assert_post_execution_hook_not_suppressed "$output" "Claude missing Hook Session"
  rm -f -- "$state_b_sugg"

  no_session_task='구현을 시작하기 전에 관련 코드와 영향 범위를 먼저 모아줘. NO-SESSION'
  output="$(run_installed_work_start "$target_b" "$home_dir/.local/bin/oh-my-ai" "$no_session_task" "$invocation_log")"
  output="$(run_installed_prompt_hook "$target_b" "$home_dir/.local/bin/oh-my-ai" claude "$no_session_task" __missing__)"
  assert_post_execution_hook_not_suppressed "$output" "Claude missing Hook and Engine Session"
  rm -f -- "$state_b_sugg"

  expired_task='구현을 시작하기 전에 관련 코드와 영향 범위를 먼저 모아줘. EXPIRED-POST-EXECUTION-BOUNDARY'
  node - "$state_b_exec" "$expired_task" <<'NODE'
const crypto = require("crypto");
const fs = require("fs");
const [statePath, task] = process.argv.slice(2);
const normalized = task.replace(/\s+/g, " ").trim();
fs.mkdirSync(require("path").dirname(statePath), { recursive: true, mode: 0o700 });
fs.writeFileSync(statePath, `${JSON.stringify({
  version: 1,
  executions: [{
    runtime: "claude",
    task_hash: crypto.createHash("sha256").update(normalized).digest("hex"),
    session_hash: crypto.createHash("sha256").update("claude-session-a").digest("hex"),
    executed_at: "2000-01-01T00:00:00.000Z",
  }],
})}\n`);
NODE
  expired_output="$(run_installed_prompt_hook "$target_b" "$home_dir/.local/bin/oh-my-ai" claude "$expired_task" "$session_a")"
  assert_post_execution_hook_not_suppressed "$expired_output" "Claude expired marker"
  rm -f -- "$state_b_sugg"

  rm -f -- "$state_b_exec"
  mkdir -p "$(dirname "$legacy_b_exec")"
  printf '%s\n' '{ malformed state' >"$legacy_b_exec"
  output="$(run_installed_prompt_hook "$target_b" "$home_dir/.local/bin/oh-my-ai" claude "$other_task" "$session_a")"
  assert_post_execution_hook_not_suppressed "$output" "Claude malformed state"
  grep -q -F -- 'state_error_code=state_legacy_corrupt' <<<"$output" \
    || fail "malformed legacy state did not produce a sanitized warning"
  rm -f -- "$state_b_sugg"
  output="$(run_installed_work_start "$target_b" "$home_dir/.local/bin/oh-my-ai" "$other_task" "$invocation_log" claude "$session_a" 2>"$engine_state_error_log")"
  grep -q -F -- 'state_error_code=state_legacy_corrupt' "$engine_state_error_log" \
    || fail "Engine state failure was not reported"
  [ ! -e "$state_b_exec" ] || fail "Engine overwrote corrupt legacy state with a new primary"
  [ "$(cat "$legacy_b_exec")" = '{ malformed state' ] || fail "Engine modified corrupt legacy state"

  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" codex "\$work-start $task" "$session_codex")"
  assert_post_execution_hook_suppressed "$output" "Codex explicit payload"
  # Strip an ambient Claude session (this fixture may itself run inside
  # Claude Code) so it cannot outrank the Codex runtime this call simulates.
  output="$(cd "$target_a" && unset CLAUDE_CODE_SESSION_ID CLAUDE_CODE_CHILD_SESSION && HOME="$home_dir" OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" OH_MY_AI_WORK_START_SESSION_ID="$session_codex" "$clone/scripts/codex-work-start-entry.sh" "\$work-start $task")"
  [ "$(engine_invocation_count "$invocation_log")" = "6" ] || fail "new explicit Codex invocation was permanently suppressed"
  [ "$(artifact_directory_count "$target_a/.oh-my-ai/work-start")" = "3" ] || fail "new explicit Codex invocation did not create its own artifact"
  output="$(run_installed_prompt_hook "$target_a" "$home_dir/.local/bin/oh-my-ai" codex "$task" "$session_codex")"
  assert_post_execution_hook_suppressed "$output" "Codex transformed explicit payload"

  external_state="$TEMP_ROOT/work-start-post-execution-boundary/external state"
  mkdir -p "$target_symlink/.oh-my-ai" "$external_state"
  ln -s "$external_state" "$target_symlink/.oh-my-ai/state"
  output="$(run_installed_work_start "$target_symlink" "$home_dir/.local/bin/oh-my-ai" "$task" "$invocation_log" claude "$session_a")"
  [ ! -e "$external_state/work-start-execution-state.json" ] || fail "execution state followed a repository state symlink"
  [ ! -e "$state_symlink_exec" ] || fail "unsafe legacy state path was silently replaced"
  output="$(run_installed_prompt_hook "$target_symlink" "$home_dir/.local/bin/oh-my-ai" claude "$task" "$session_a")"
  assert_post_execution_hook_not_suppressed "$output" "Claude state symlink"

  echo "passed: FX-WS-E2E-007 post-execution Human Review boundary"
}

check_work_start_public_entry_parser() {
  local clone home_dir target invocation_log task output status

  clone="$(clone_fixture_repo work-start-public-entry-parser)"
  home_dir="$TEMP_ROOT/work-start-public-entry-parser/home"
  target="$TEMP_ROOT/work-start-public-entry-parser/target repository"
  invocation_log="$TEMP_ROOT/work-start-public-entry-parser/engine-invocations.log"
  make_target_repo "$target"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null

  for case_name in missing-separator unknown-option empty-task multiple-task-arguments; do
    set +e
    case "$case_name" in
      missing-separator) (cd "$target" && OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" "$home_dir/.local/bin/oh-my-ai" work-start task) >/dev/null 2>&1 ;;
      unknown-option) (cd "$target" && OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" "$home_dir/.local/bin/oh-my-ai" work-start --bogus) >/dev/null 2>&1 ;;
      empty-task) (cd "$target" && OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" "$home_dir/.local/bin/oh-my-ai" work-start -- "") >/dev/null 2>&1 ;;
      multiple-task-arguments) (cd "$target" && OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" "$home_dir/.local/bin/oh-my-ai" work-start -- first second) >/dev/null 2>&1 ;;
    esac
    status=$?
    set -e
    [ "$status" -eq 2 ] || fail "public entry $case_name exit was $status, expected 2"
    [ "$(artifact_directory_count "$target/.oh-my-ai/work-start")" = "0" ] || fail "public entry $case_name created an artifact"
    [ "$(engine_invocation_count "$invocation_log")" = "0" ] || fail "public entry $case_name invoked the Engine"
  done

  task='single task: preserve "quotes" $ dollar ; semicolon * star 한글 work-start'
  output="$(run_installed_work_start "$target" "$home_dir/.local/bin/oh-my-ai" "$task" "$invocation_log")"
  assert_work_start_artifact "$target" "$clone" "$output" "$invocation_log"
  grep -r -q -F -- "$task" "$target/.oh-my-ai/work-start" || fail "public entry did not preserve the exact single task argument"
  echo "passed: Work-start public entry parser and argv preservation"
}

check_work_start_engine_failure_modes() {
  local clone home_dir fixture output status

  fixture="$FIXTURE_ROOT/FX-WS-E2E-003-missing-public-engine-entry"
  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo work-start-missing-entry)"
  home_dir="$TEMP_ROOT/work-start-missing-entry/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  rm -f -- "$home_dir/.local/bin/oh-my-ai"
  set +e
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "missing public engine entry did not fail doctor-strict"
  require_fixed "Claude: incomplete" "$output"
  require_fixed "Codex: incomplete" "$output"
  echo "passed: FX-WS-E2E-003 missing public engine entry"

  fixture="$FIXTURE_ROOT/FX-WS-E2E-004-missing-common-engine"
  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo work-start-missing-engine)"
  home_dir="$TEMP_ROOT/work-start-missing-engine/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  rm -f -- "$clone/scripts/work-start.sh"
  set +e
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "missing common Engine did not fail install-shared"
  require_fixed "Claude: incomplete" "$output"
  require_fixed "Codex: incomplete" "$output"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "missing common Engine did not fail doctor-strict"
  echo "passed: FX-WS-E2E-004 missing common engine"
}

check_work_start_source_relocation() {
  local fixture clone relocated home_dir target output before status invocation_log

  fixture="$FIXTURE_ROOT/FX-WS-E2E-005-source-relocation-reinstall"
  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo work-start-source-relocation)"
  relocated="$TEMP_ROOT/work-start-source-relocation/relocated source"
  home_dir="$TEMP_ROOT/work-start-source-relocation/home"
  target="$TEMP_ROOT/work-start-source-relocation/target repository"
  make_target_repo "$target"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  mv "$clone" "$relocated"
  set +e
  before="$(run_setup "$relocated" "$home_dir" --doctor --strict 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "relocated source did not leave stale managed entry incomplete"
  require_fixed "Claude: incomplete" "$before"
  if run_setup "$relocated" "$home_dir" --install-shared >/dev/null; then fail "relocation links were accepted without resolution"; fi
  # The fixture knows these were created by its own initial install.
  while IFS= read -r -d '' link; do
    case "$(readlink "$link")" in "$clone"/*) rm -- "$link" ;; esac
  done < <(find "$home_dir" -type l -print0)
  run_setup "$relocated" "$home_dir" --install-shared >/dev/null
  assert_link "$home_dir/.local/bin/oh-my-ai" "$relocated/scripts/oh-my-ai.mjs"
  [ "$(doctor_strict_status "$relocated" "$home_dir")" = "0" ] || fail "reinstall did not recover relocated source"
  invocation_log="$TEMP_ROOT/work-start-source-relocation/engine-invocations.log"
  output="$(run_installed_work_start "$target" "$home_dir/.local/bin/oh-my-ai" 'relocation recovery' "$invocation_log")"
  assert_work_start_artifact "$target" "$relocated" "$output" "$invocation_log"
  echo "passed: FX-WS-E2E-005 source relocation/reinstall"
}

# work-start Source를 skills/library/work-start로 옮긴 뒤: 옛 flat 링크는 stale-source로 보고·보존하고,
# 사용자가 옛 링크를 제거한 뒤 재설치하면 같은 Skill 경로가 새 Source를 가리켜야 한다.
check_work_start_skill_moved_source() {
  local clone home_dir output status

  clone="$(clone_fixture_repo work-start-skill-moved)"
  home_dir="$TEMP_ROOT/work-start-skill-moved/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  assert_link "$home_dir/.claude/skills/work-start" "$clone/skills/work-start"
  assert_link "$home_dir/.agents/skills/work-start" "$clone/skills/work-start"

  mkdir -p "$clone/skills/library"
  mv "$clone/skills/work-start" "$clone/skills/library/work-start"

  set +e
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)"
  status=$?
  set -e
  [ "$status" -ne 0 ] || fail "moved work-start install over a stale old-path link must fail"
  require_fixed "stale-source: Claude work-start skill" "$output"
  require_fixed "stale-source: Codex work-start skill" "$output"
  [ "$(readlink "$home_dir/.claude/skills/work-start")" = "$clone/skills/work-start" ] \
    || fail "stale old-path Claude link was overwritten"
  [ "$(readlink "$home_dir/.agents/skills/work-start")" = "$clone/skills/work-start" ] \
    || fail "stale old-path Codex link was overwritten"

  rm -f -- "$home_dir/.claude/skills/work-start" "$home_dir/.agents/skills/work-start"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  assert_link "$home_dir/.claude/skills/work-start" "$clone/skills/library/work-start"
  assert_link "$home_dir/.agents/skills/work-start" "$clone/skills/library/work-start"
  echo "passed: work-start moved Source: stale old-path reported and preserved, re-install links the new Source"
}

check_work_start_consent_boundary() {
  local fixture clone home_dir target before after payload output invocation_log

  fixture="$FIXTURE_ROOT/FX-WS-E2E-006-consent-boundary"
  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo work-start-consent-boundary)"
  home_dir="$TEMP_ROOT/work-start-consent-boundary/home"
  target="$TEMP_ROOT/work-start-consent-boundary/target repository"
  make_target_repo "$target"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  invocation_log="$TEMP_ROOT/work-start-consent-boundary/engine-invocations.log"
  before="$(artifact_directory_count "$target/.oh-my-ai/work-start")"
  payload='{"prompt":"구현 전에 관련 코드와 영향 범위를 먼저 모아서 정리해줘."}'
  output="$(cd "$target" && printf '%s' "$payload" | OH_MY_AI_WORK_START_INVOCATION_LOG="$invocation_log" "$home_dir/.local/bin/oh-my-ai" hook claude UserPromptSubmit)"
  after="$(artifact_directory_count "$target/.oh-my-ai/work-start")"
  [ "$before" = "$after" ] || fail "natural-language suggestion crossed the Work-start consent boundary"
  [ "$(engine_invocation_count "$invocation_log")" = "0" ] || fail "natural-language suggestion invoked the Engine"
  grep -q -F -- "Suggested by oh-my-ai: Work-start" <<<"$output" \
    || fail "natural-language prompt did not produce a Work-start suggestion"
  echo "passed: FX-WS-E2E-006 consent boundary"
}

# Skill Source가 skills/<id>에서 skills/library/<id>로 옮겨져도 노출 경로(<id>)와 설치 결과가 같은 규칙을 따르는지 본다.
# 옛 flat 경로를 가리키는 기존 링크는 자동으로 다시 연결하지 않고 stale-source로 보고·보존해야 한다.
check_dev_main_flow_moved_source() {
  local base home_dir clone agents_dir output status

  base="$TEMP_ROOT/dev-main-flow-moved"
  home_dir="$base/home with spaces"
  clone="$base/repo"
  mkdir -p "$clone/scripts/lib"
  cp -R "$REPO/skills" "$clone/skills"
  cp "$REPO/setup.sh" "$clone/setup.sh"
  cp "$REPO/scripts/lib/skill-discovery.mjs" "$clone/scripts/lib/skill-discovery.mjs"

  # 1. 현재 flat 트리: 기존과 같은 링크(회귀)
  agents_dir="$base/flat agents"
  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" "$clone/setup.sh" --install-dev-main-flow 2>&1)" \
    || fail "flat dev-main-flow install failed: $output"
  assert_link "$agents_dir/skills/adaptive-goal-closure" "$clone/skills/adaptive-goal-closure"

  # 2. 옛 flat 경로를 옮긴 뒤 설치: 같은 노출 경로, 새 Source
  mkdir -p "$clone/skills/library"
  mv "$clone/skills/adaptive-goal-closure" "$clone/skills/library/adaptive-goal-closure"
  agents_dir="$base/moved agents"
  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" "$clone/setup.sh" --install-dev-main-flow 2>&1)" \
    || fail "moved-source dev-main-flow install failed: $output"
  assert_link "$agents_dir/skills/adaptive-goal-closure" "$clone/skills/library/adaptive-goal-closure"
  require_fixed "linked: adaptive-goal-closure -> $clone/skills/library/adaptive-goal-closure" "$output"
  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" "$clone/setup.sh" --doctor-dev-main-flow 2>&1)" \
    || fail "doctor after moved install must be ready: $output"
  require_fixed "adaptive-goal-closure: ready" "$output"

  # 3. 옛 flat 경로 링크가 남아 있으면 stale-source로 보고하고 덮어쓰지 않는다
  agents_dir="$base/stale agents"
  mkdir -p "$agents_dir/skills"
  ln -s "$clone/skills/adaptive-goal-closure" "$agents_dir/skills/adaptive-goal-closure"
  set +e
  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" "$clone/setup.sh" --install-dev-main-flow 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "stale old-path link install exit was $status, expected 1"
  require_fixed "stale-source: adaptive-goal-closure" "$output"
  [ "$(readlink "$agents_dir/skills/adaptive-goal-closure")" = "$clone/skills/adaptive-goal-closure" ] \
    || fail "stale old-path link was overwritten"
  set +e
  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" "$clone/setup.sh" --doctor-dev-main-flow 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "doctor with stale-source exit was $status, expected 1"
  require_fixed "adaptive-goal-closure: stale-source:" "$output"

  # 4. 같은 이름이 flat과 library에 둘 다 있으면 Source가 모호하므로 링크를 만들지 않는다
  cp -R "$clone/skills/library/adaptive-goal-closure" "$clone/skills/adaptive-goal-closure"
  agents_dir="$base/ambiguous agents"
  set +e
  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" "$clone/setup.sh" --install-dev-main-flow 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "ambiguous source install exit was $status, expected 1"
  require_fixed "blocked: adaptive-goal-closure source is missing; no target changed" "$output"
  [ ! -e "$agents_dir/skills/adaptive-goal-closure" ] && [ ! -L "$agents_dir/skills/adaptive-goal-closure" ] \
    || fail "ambiguous Source created a link"
  echo "passed: dev-main-flow moved-source install, stale-source report, ambiguous-source fail-closed"
}

check_dev_main_flow_codex_installer() {
  local home_dir agents_dir output status target_root clone optional_flag option_home

  home_dir="$TEMP_ROOT/dev-main-flow-install/home with spaces"
  agents_dir="$TEMP_ROOT/dev-main-flow-install/agents root with spaces"

  set +e
  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" make --no-print-directory -C "$REPO" doctor-dev-main-flow 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 2 ] || fail "fresh Codex Skill Make doctor exit was $status, expected make's nonzero status 2"
  require_fixed "dev-main-flow: missing" "$output"
  require_fixed "adaptive-goal-closure: missing" "$output"
  require_fixed "engineering-communication-ko: missing" "$output"
  require_fixed "Native Skill loading/invocation: NOT_RUN" "$output"
  [ ! -e "$agents_dir" ] || fail "doctor created the Codex skills root"

  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" make --no-print-directory -C "$REPO" install-dev-main-flow 2>&1)" \
    || fail "default dev-main-flow Make install failed: $output"
  for skill_name in dev-main-flow adaptive-goal-closure engineering-communication-ko; do
    assert_link "$agents_dir/skills/$skill_name" "$REPO/skills/$skill_name"
  done
  [ ! -e "$agents_dir/skills/handoff-prompt" ] || fail "optional Handoff Skill installed without opt-in"
  [ ! -e "$agents_dir/skills/work-record-sync" ] || fail "optional record Skill installed without opt-in"
  [ ! -e "$home_dir/.claude" ] && [ ! -e "$home_dir/.codex" ] && [ ! -e "$home_dir/.local/bin" ] \
    || fail "dev-main-flow target performed shared Runtime or CLI installation"
  grep -q -F -- "render-instructions.sh" <<<"$output" \
    && fail "dev-main-flow Make target invoked instruction generation"
  grep -q -F -- "install-shared" <<<"$output" \
    && fail "dev-main-flow Make target invoked the shared installer"

  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" make --no-print-directory -C "$REPO" install-dev-main-flow 2>&1)" \
    || fail "idempotent dev-main-flow Make install failed: $output"
  require_fixed "ready: dev-main-flow already links to this source" "$output"
  require_fixed "ready: adaptive-goal-closure already links to this source" "$output"

  output="$(env HOME="$home_dir" AGENT_DIR="$agents_dir" make --no-print-directory -C "$REPO" doctor-dev-main-flow 2>&1)" \
    || fail "doctor failed when required links were ready: $output"
  require_fixed "dev-main-flow: ready" "$output"
  require_fixed "handoff-prompt: not installed (optional)" "$output"
  require_fixed "Native Skill loading/invocation: NOT_RUN" "$output"

  target_root="$TEMP_ROOT/dev-main-flow-install/handoff-only agents"
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" make --no-print-directory -C "$REPO" install-dev-main-flow WITH_HANDOFF=1 2>&1)" \
    || fail "Handoff-only Skill install failed: $output"
  assert_link "$target_root/skills/handoff-prompt" "$REPO/skills/handoff-prompt"
  [ ! -e "$target_root/skills/work-record-sync" ] || fail "record-sync Skill installed with Handoff-only opt-in"

  target_root="$TEMP_ROOT/dev-main-flow-install/record-sync-only agents"
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" make --no-print-directory -C "$REPO" install-dev-main-flow WITH_RECORD_SYNC=1 2>&1)" \
    || fail "record-sync-only Skill install failed: $output"
  assert_link "$target_root/skills/work-record-sync" "$REPO/skills/work-record-sync"
  [ ! -e "$target_root/skills/handoff-prompt" ] || fail "Handoff Skill installed with record-sync-only opt-in"

  [ ! -e "$target_root/skills/spec-to-implementation" ] || fail "spec Skill installed without opt-in"
  target_root="$TEMP_ROOT/dev-main-flow-install/spec-only agents"
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" "$REPO/setup.sh" --install-dev-main-flow --with-spec --dry-run 2>&1)" \
    || fail "spec Skill dry-run failed: $output"
  [ ! -e "$target_root" ] || fail "spec Skill dry-run created its target root"
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" "$REPO/setup.sh" --install-dev-main-flow --with-spec 2>&1)" \
    || fail "spec Skill install failed: $output"
  assert_link "$target_root/skills/spec-to-implementation" "$REPO/skills/spec-to-implementation"

  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" make --no-print-directory -C "$REPO" doctor-dev-main-flow 2>&1)" \
    || fail "doctor failed after spec Skill install: $output"
  require_fixed "spec-to-implementation: ready" "$output"
  target_root="$TEMP_ROOT/dev-main-flow-install/spec-make agents"
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" make --no-print-directory -C "$REPO" install-dev-main-flow WITH_SPEC=1 2>&1)" \
    || fail "spec Skill install through Make failed: $output"
  assert_link "$target_root/skills/spec-to-implementation" "$REPO/skills/spec-to-implementation"

  # These flags must be tied to the new explicit install mode. In particular,
  # an option by itself must not fall through to the legacy default installer.
  for optional_flag in --with-handoff --with-record-sync --with-spec; do
    option_home="$TEMP_ROOT/dev-main-flow-install/option alone ${optional_flag#--with-}"
    set +e
    output="$(run_setup "$REPO" "$option_home" "$optional_flag" 2>&1)"
    status=$?
    set -e
    [ "$status" -eq 2 ] || fail "standalone $optional_flag exit was $status, expected 2"
    require_fixed "require --install-dev-main-flow" "$output"
    [ ! -e "$option_home/.claude" ] \
      || fail "standalone $optional_flag fell through to legacy shared installation"
    [ ! -e "$option_home/.agents" ] \
      || fail "standalone $optional_flag created an Agent directory"
  done

  # A dry-run may report planned links, but must not create either parent or link.
  target_root="$TEMP_ROOT/dev-main-flow-install/dry-run agents"
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" make --no-print-directory -C "$REPO" install-dev-main-flow DRY_RUN=1 2>&1)" \
    || fail "dev-main-flow dry-run failed: $output"
  require_fixed "dry-run complete: no directories or links were created" "$output"
  [ ! -e "$target_root" ] || fail "dry-run created its target root"

  # Conflicts are preserved and do not roll back successful independent links.
  target_root="$TEMP_ROOT/dev-main-flow-install/conflict agents"
  mkdir -p "$target_root/skills/dev-main-flow" "$TEMP_ROOT/dev-main-flow-install/external"
  printf '%s\n' "user content" >"$target_root/skills/dev-main-flow/keep.txt"
  ln -s "$TEMP_ROOT/dev-main-flow-install/external/missing" "$target_root/skills/adaptive-goal-closure"
  ln -s "$TEMP_ROOT/dev-main-flow-install/external" "$target_root/skills/handoff-prompt"
  set +e
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" "$REPO/setup.sh" --install-dev-main-flow --with-handoff 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "conflicting dev-main-flow install exit was $status, expected 1"
  [ "$(cat "$target_root/skills/dev-main-flow/keep.txt")" = "user content" ] \
    || fail "existing Skill directory content was changed"
  [ "$(readlink "$target_root/skills/adaptive-goal-closure")" = "$TEMP_ROOT/dev-main-flow-install/external/missing" ] \
    || fail "dangling Skill symlink was replaced"
  [ "$(readlink "$target_root/skills/handoff-prompt")" = "$TEMP_ROOT/dev-main-flow-install/external" ] \
    || fail "foreign Skill symlink was replaced"
  [ -L "$target_root/skills/engineering-communication-ko" ] && [ "$(readlink "$target_root/skills/engineering-communication-ko")" = "$REPO/skills/engineering-communication-ko" ] \
    || fail "partial install did not create the independent safe links"

  target_root="$TEMP_ROOT/dev-main-flow-install/linked root"
  mkdir -p "$TEMP_ROOT/dev-main-flow-install/real root"
  ln -s "$TEMP_ROOT/dev-main-flow-install/real root" "$target_root"
  set +e
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" "$REPO/setup.sh" --install-dev-main-flow 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "symlinked Agent root install exit was $status, expected 1"
  [ ! -e "$TEMP_ROOT/dev-main-flow-install/real root/skills" ] \
    || fail "installer traversed a symlinked Agent root"
  [ -L "$target_root" ] && [ "$(readlink "$target_root")" = "$TEMP_ROOT/dev-main-flow-install/real root" ] \
    || fail "installer replaced the symlinked Agent root"

  clone="$TEMP_ROOT/dev-main-flow-install/missing-source-repo"
  mkdir -p "$clone/scripts/lib"
  cp -R "$REPO/skills" "$clone/skills"
  cp "$REPO/setup.sh" "$clone/setup.sh"
  cp "$REPO/scripts/lib/skill-discovery.mjs" "$clone/scripts/lib/skill-discovery.mjs"
  rm -f -- "$clone/skills/work-record-sync/SKILL.md"
  target_root="$TEMP_ROOT/dev-main-flow-install/missing-source-agents"
  set +e
  output="$(env HOME="$home_dir" AGENT_DIR="$target_root" "$clone/setup.sh" --install-dev-main-flow --with-record-sync 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "selected missing optional Source exit was $status, expected 1"
  require_fixed "work-record-sync source is missing" "$output"
  assert_link "$target_root/skills/dev-main-flow" "$clone/skills/dev-main-flow"
  [ ! -e "$target_root/skills/work-record-sync" ] || fail "missing optional source created a target link"
  echo "passed: Codex dev-main-flow opt-in install, doctor, dry-run, and conflict preservation"
}

require_file "setup.sh"
require_file "Makefile"

check_skill_doctor_per_skill() {
  local fixture="$FIXTURE_ROOT/FX-INS-110-skill-doctor-per-skill"
  local clone home_dir output dangling_target stale_target

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo skill-doctor-per-skill)"
  home_dir="$TEMP_ROOT/skill-doctor-per-skill/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null

  output="$(run_setup "$clone" "$home_dir" --doctor)"
  require_fixed "Claude skill links ($home_dir/.claude/skills):" "$output"
  require_fixed "Codex skill links ($home_dir/.agents/skills):" "$output"
  require_fixed "  work-start: ready" "$output"
  require_fixed "not installed:" "$output"
  if grep -q -F "legacy-dir-link" <<<"$output"; then
    fail "per-skill install reported a legacy directory link"
  fi
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] || fail "healthy per-skill install failed strict doctor"

  # Dangling per-skill link: reported, counted as a strict failure, and left untouched.
  dangling_target="$clone/skills/no-such-skill"
  ln -s "$dangling_target" "$home_dir/.claude/skills/postgres"
  output="$(run_setup "$clone" "$home_dir" --doctor)"
  require_fixed "  postgres: dangling" "$output"
  [ "$(readlink "$home_dir/.claude/skills/postgres")" = "$dangling_target" ] || fail "doctor changed a dangling per-skill link"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "strict doctor accepted a dangling per-skill link"
  rm -f -- "$home_dir/.claude/skills/postgres"

  # Old flat path after a move: reported as stale-source, counted as a strict failure, and left untouched.
  stale_target="$clone/skills/postgres"
  ln -s "$stale_target" "$home_dir/.agents/skills/postgres"
  mkdir -p "$clone/skills/library"
  mv "$clone/skills/postgres" "$clone/skills/library/postgres"
  output="$(run_setup "$clone" "$home_dir" --doctor)"
  require_fixed "  postgres: stale-source" "$output"
  [ "$(readlink "$home_dir/.agents/skills/postgres")" = "$stale_target" ] || fail "doctor changed a stale-source link"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "1" ] || fail "strict doctor accepted a stale-source link"

  echo "passed: FX-INS-110 skill-doctor-per-skill"
}

check_legacy_dir_link_warning() {
  local fixture="$FIXTURE_ROOT/FX-INS-120-legacy-dir-link"
  local clone home_dir output

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo legacy-dir-link)"
  home_dir="$TEMP_ROOT/legacy-dir-link/home"
  mkdir -p "$home_dir/.claude" "$home_dir/.agents"
  ln -s "$clone/skills" "$home_dir/.claude/skills"
  ln -s "$clone/skills" "$home_dir/.agents/skills"

  output="$(run_setup "$clone" "$home_dir" --doctor)"
  require_fixed "legacy-dir-link: $home_dir/.claude/skills -> $clone/skills" "$output"
  require_fixed "legacy-dir-link: $home_dir/.agents/skills -> $clone/skills" "$output"
  require_fixed "grouped dirs core/ and library/ would be exposed as bogus skills" "$output"
  if grep -q -F "installed:" <<<"$output"; then
    fail "doctor listed per-skill statuses under a legacy directory link"
  fi
  [ "$(readlink "$home_dir/.claude/skills")" = "$clone/skills" ] || fail "doctor changed the Claude legacy directory link"
  [ "$(readlink "$home_dir/.agents/skills")" = "$clone/skills" ] || fail "doctor changed the Codex legacy directory link"
  # A bare home is runtime-incomplete, so strict fails there too. The legacy link must add no failure of its own.
  local bare_home="$TEMP_ROOT/legacy-dir-link/bare-home"
  mkdir -p "$bare_home"
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "$(doctor_strict_status "$clone" "$bare_home")" ] \
    || fail "legacy directory link changed strict doctor status; it must be a warning only"

  # RPL-259: 안내만 하지 않고 사람이 실행할 조치 명령까지 출력해야 한다.
  require_fixed "fix (직접 실행): rm \"$home_dir/.claude/skills\"" "$output"
  require_fixed "mkdir -p \"$home_dir/.claude/skills\"" "$output"
  require_fixed "mkdir -p \"$home_dir/.agents/skills\"" "$output"

  echo "passed: FX-INS-120 legacy-dir-link"
}

check_discovery_blocked_guidance() {
  local fixture="$FIXTURE_ROOT/FX-INS-130-discovery-blocked-by-non-skill-dir"
  local clone home_dir output status

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo discovery-blocked-guidance)"
  mkdir -p "$clone/skills/synced"
  printf '%s\n' 'desktop sync placeholder' >"$clone/skills/synced/note.txt"
  home_dir="$TEMP_ROOT/discovery-blocked-guidance/home"
  mkdir -p "$home_dir"

  set +e
  output="$(run_setup "$clone" "$home_dir" --install-core 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "discovery-blocked install exit code was $status, expected 1"
  require_fixed "FAIL: skill discovery failed" "$output"
  require_fixed "원인: skills/synced/ 에 SKILL.md가 없어 Skill 탐색이 여기서 멈춤" "$output"
  require_fixed "mv \"$clone/skills/synced\" \"$home_dir/oh-my-ai-moved/synced\"" "$output"
  # 안내만 한다: 원본 폴더는 그대로 있어야 하고 이동 대상 폴더는 만들어지지 않아야 한다.
  [ -f "$clone/skills/synced/note.txt" ] || fail "installer moved or removed the non-skill directory"
  [ ! -e "$home_dir/oh-my-ai-moved" ] || fail "installer created the move target"

  echo "passed: FX-INS-130 discovery-blocked guidance"
}

check_conflict_guidance() {
  local fixture="$FIXTURE_ROOT/FX-INS-140-conflict-guidance"
  local clone home_dir output status

  check_fixture_metadata "$fixture"
  clone="$(clone_fixture_repo conflict-guidance)"
  home_dir="$TEMP_ROOT/conflict-guidance/home"
  # 같은 이름의 하네스 Skill 예전 복사본(SKILL.md name 일치)
  mkdir -p "$home_dir/.claude/skills/work-start"
  printf '%s\n' '---' 'name: work-start' '---' 'old copy' >"$home_dir/.claude/skills/work-start/SKILL.md"
  # 외부 폴더(이름만 하네스 ID와 같고 SKILL.md 없음)
  mkdir -p "$home_dir/.claude/skills/senior"
  printf '%s\n' 'external notes' >"$home_dir/.claude/skills/senior/notes.txt"

  set +e
  output="$(run_setup "$clone" "$home_dir" --install-owner-skills 2>&1)"
  status=$?
  set -e
  [ "$status" -eq 1 ] || fail "conflict install exit code was $status, expected 1"
  require_fixed "CONFLICT: Claude work-start exists as a real directory" "$output"
  require_fixed "구분: 하네스 Skill과 같은 이름의 예전 복사본으로 보임" "$output"
  require_fixed "mv \"$home_dir/.claude/skills/work-start\" \"$home_dir/oh-my-ai-backup/Claude-work-start\"" "$output"
  require_fixed "CONFLICT: Claude senior exists as a real directory" "$output"
  require_fixed "구분: 외부 스킬로 보임" "$output"
  # 둘 다 그대로 보존되어야 한다.
  require_fixed "old copy" "$(cat "$home_dir/.claude/skills/work-start/SKILL.md")"
  require_fixed "external notes" "$(cat "$home_dir/.claude/skills/senior/notes.txt")"

  echo "passed: FX-INS-140 conflict guidance"
}

# RPL-205: 커밋 전 훅(.git/hooks/pre-commit) 연결. 아래 검사는 임시 clone·임시 HOME 만 바꾼다.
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
  git -C "$clone" -c user.name=fixture -c user.email=fixture@example.invalid commit --quiet -a --allow-empty -m "fixture snapshot"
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
  local clone home_dir hook output status=0

  clone="$(clone_fixture_repo git-hook-missing)"
  home_dir="$TEMP_ROOT/git-hook-missing/home"
  hook="$clone/.git/hooks/pre-commit"
  # 훅만 빠진 상태: 설치한 뒤 링크를 지운다.
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  rm -f -- "$hook"
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" = "1" ] || fail "missing git hook: strict doctor exited $status, expected 1"
  require_fixed "missing: $hook" "$output"
  [ "$(setup_status "$clone" "$home_dir" --doctor)" = "0" ] || fail "non-strict doctor must stay report-only"

  # 훅 폴더를 만들 수 없다: 중간에 멈추지 않고 끝까지 간 뒤 경고로 끝난다.
  mv "$clone/.git/hooks" "$TEMP_ROOT/git-hook-missing/hooks-backup"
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
  require_fixed "hooks folder outside this checkout" "$output"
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

GIT_HOOK_CHECKS="check_git_hook_links_in_clone check_git_hook_preserves_user_hook check_git_hook_dangling_link check_git_hook_skips_linked_worktree check_git_hook_missing_is_not_success check_git_hook_outside_own_hooks_folder check_git_hook_without_relative_realpath"

# --git-hook-only [검사 이름]: 훅 연결 검사만 돌린다.
if [ "${1:-}" = "--git-hook-only" ]; then
  for git_hook_check in ${2:-$GIT_HOOK_CHECKS}; do
    run_isolated_check "$git_hook_check"
  done
  echo "git hook install fixtures passed"
  exit 0
fi

if [ "${1:-}" = "--dev-main-flow-only" ]; then
  run_isolated_check check_dev_main_flow_codex_installer
  run_isolated_check check_dev_main_flow_moved_source
  echo "dev-main-flow install fixtures passed"
  exit 0
fi

for fixture in "$FIXTURE_ROOT"/FX-INS-*; do
  [ -d "$fixture" ] || fail "no install fixtures found"
  check_fixture_metadata "$fixture"
done

run_isolated_check check_fresh_install
run_isolated_check check_reinstall_idempotency
run_isolated_check check_healthy_doctor
run_isolated_check check_broken_install
run_isolated_check check_dangling_link_recovery
run_isolated_check check_existing_claude_settings_merge
run_isolated_check check_existing_skill_directories
run_isolated_check check_work_start_conflict
run_isolated_check check_invalid_existing_json
run_isolated_check check_semantic_hook_dedup
run_isolated_check check_legacy_customization_preservation
run_isolated_check check_runtime_strict_readiness
run_isolated_check check_disabled_runtime_states
run_isolated_check check_core_requirement_matrix
run_isolated_check check_work_start_runtime_contracts
run_isolated_check check_installed_work_start_e2e
run_isolated_check check_installed_external_repository_notice_e2e
run_isolated_check check_work_start_post_execution_boundary
run_isolated_check check_work_start_public_entry_parser
run_isolated_check check_work_start_engine_failure_modes
run_isolated_check check_work_start_source_relocation
run_isolated_check check_work_start_skill_moved_source
run_isolated_check check_work_start_consent_boundary
check_default_shared_install_links_work_assignment() {
  local clone home_dir
  clone="$(clone_fixture_repo default-shared-work-assignment)"
  home_dir="$TEMP_ROOT/default-shared-work-assignment/home"
  # 기본 설치(install-shared, setup.sh 기본 모드)는 작업 착수 전 게이트인 work-assignment를 work-start와 함께 연결해야 한다.
  run_setup "$clone" "$home_dir" --install-shared >/dev/null
  assert_link "$home_dir/.claude/skills/work-assignment" "$clone/skills/work-assignment"
  assert_link "$home_dir/.agents/skills/work-assignment" "$clone/skills/work-assignment"

  # RPL-334: CI 대기 스킬(ci-watch)도 기본 설치로 새 세션에 노출돼야 한다.
  assert_link "$home_dir/.claude/skills/ci-watch" "$clone/skills/ci-watch"
  assert_link "$home_dir/.agents/skills/ci-watch" "$clone/skills/ci-watch"

  echo "passed: default shared install links work-assignment and ci-watch for Claude and Codex"
}

check_default_core_install_includes_work_assignment() {
  local clone home_dir output

  clone="$(clone_fixture_repo default-core-work-assignment)"
  home_dir="$TEMP_ROOT/default-core-work-assignment/home"
  # 기본 설치(install-core)는 skill-discovery의 Core tier 전부를 링크해야 한다. work-assignment가 빠지면 FAIL.
  output="$(run_setup "$clone" "$home_dir" --install-core)"
  require_fixed "work-assignment" "$output"
  assert_link "$home_dir/.claude/skills/work-assignment" "$clone/skills/work-assignment"
  assert_link "$home_dir/.agents/skills/work-assignment" "$clone/skills/work-assignment"

  echo "passed: default Core install links work-assignment for Claude and Codex"
}

check_shared_install_exposes_core_skills_to_both() {
  local clone home_dir output id core_ids user_dir codex_user_dir codex_other status manifest

  clone="$(clone_fixture_repo shared-core-exposure)"
  home_dir="$TEMP_ROOT/shared-core-exposure/home"
  core_ids="$(node "$clone/scripts/lib/skill-discovery.mjs" --list --tier core --format names --root "$clone")"
  # RPL-205: 사용자가 같은 이름의 Skill을 이미 갖고 있으면 덮어쓰지 않고 보존해야 한다.
  user_dir="$home_dir/.claude/skills/f1"
  mkdir -p "$user_dir"
  printf 'user skill\n' >"$user_dir/SKILL.md"
  # Codex 쪽도 같은 이름의 사용자 Skill과 무관한 사용자 Skill을 보존해야 한다.
  codex_user_dir="$home_dir/.agents/skills/senior"
  codex_other="$home_dir/.agents/skills/my-own-skill"
  mkdir -p "$codex_user_dir" "$codex_other"
  printf 'user codex skill\n' >"$codex_user_dir/SKILL.md"
  printf 'user other skill\n' >"$codex_other/SKILL.md"

  status=0
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || status=$?
  # 사용자 스킬 충돌은 경고로만 남기고 install-shared 는 성공(exit 0)해야 한다(클라우드 setup script 보호).
  [ "$status" -eq 0 ] || fail "install-shared exited $status with a conflicting user skill: $output"
  for id in $core_ids; do
    [ "$id" = "f1" ] && continue
    [ -f "$home_dir/.claude/skills/$id/SKILL.md" ] || fail "Core skill $id is not reachable in ~/.claude/skills after install-shared"
  done
  [ ! -L "$user_dir" ] && grep -q 'user skill' "$user_dir/SKILL.md" || fail "existing user f1 skill was not preserved"
  require_fixed "warn: Claude f1" "$output"
  # RPL-481: 신규 설치만으로 Codex(~/.agents/skills)에도 Core 전부가 연결돼야 한다. 사용자 Skill은 덮어쓰지 않는다.
  for id in $core_ids; do
    [ "$id" = "senior" ] && continue
    assert_link "$home_dir/.agents/skills/$id" "$clone/skills/$id"
  done
  [ ! -L "$codex_user_dir" ] && [ "$(cat "$codex_user_dir/SKILL.md")" = "user codex skill" ] || fail "existing user Codex senior skill was not preserved"
  [ ! -L "$codex_other" ] && [ "$(cat "$codex_other/SKILL.md")" = "user other skill" ] || fail "unrelated user Codex skill was not preserved"
  require_fixed "warn: Codex senior" "$output"
  # 연결하지 못한 필수 Skill이 있으면 요약이 전부 성공한 것처럼 보이면 안 된다.
  require_fixed "Core skills: incomplete" "$output"
  require_not_fixed "=== done:" "$output"
  manifest="$(link_manifest "$home_dir")"

  # 멱등: 두 번째 실행에서 새로 링크하거나 기존 링크를 바꾸지 않는다.
  status=0
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || status=$?
  [ "$status" -eq 0 ] || fail "second install-shared exited $status"
  if grep -q '^linked: Claude \(dev-main-flow\|senior\|batch-report\)' <<<"$output"; then
    fail "second install-shared relinked Core skills (not idempotent)"
  fi
  [ ! -L "$user_dir" ] || fail "user f1 skill replaced on re-run"
  [ "$(cat "$codex_user_dir/SKILL.md")" = "user codex skill" ] || fail "user Codex senior skill changed on re-run"
  if grep -q '^linked:' <<<"$output"; then fail "second install-shared created new links (not idempotent)"; fi
  [ "$(link_manifest "$home_dir")" = "$manifest" ] || fail "second install-shared changed the link set"

  echo "passed: install-shared links Core skills for Claude and Codex, preserves user skills, idempotent"
}

check_shared_reinstall_links_new_core_skill() {
  local clone home_dir output root

  clone="$(clone_fixture_repo shared-core-new-skill)"
  home_dir="$TEMP_ROOT/shared-core-new-skill/home"
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || fail "install-shared failed on a clean home"
  # 설치 뒤 저장소에 새 Core Skill이 추가된 상황. doctor 가 누락을 잡고, 같은 명령을 다시 실행하면 양쪽에 연결돼야 한다.
  mkdir -p "$clone/skills/brand-new-core"
  printf '%s\n' '---' 'name: brand-new-core' 'description: fixture core skill' 'metadata:' '  source: born-here' '  summary: fixture' '  tier: core' '---' 'body' \
    >"$clone/skills/brand-new-core/SKILL.md"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null 2>&1 || fail "re-install after a new Core skill failed"
  for root in "$home_dir/.claude/skills" "$home_dir/.agents/skills"; do
    assert_link "$root/brand-new-core" "$clone/skills/brand-new-core"
  done
  [ "$(doctor_strict_status "$clone" "$home_dir")" = "0" ] || fail "strict doctor failed after linking the new Core skill"
  require_fixed "Core skills: linked for Claude and Codex" "$output"

  echo "passed: re-running install-shared links a newly added Core skill for Claude and Codex"
}

check_doctor_codex_core_exposure() {
  local clone home_dir output status

  clone="$(clone_fixture_repo doctor-codex-core)"
  home_dir="$TEMP_ROOT/doctor-codex-core/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null 2>&1 || fail "install-shared failed in Codex doctor fixture"
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || fail "doctor --strict failed on a healthy install: $output"

  # Codex 쪽만 빠져도 --strict 는 실패해야 한다.
  rm -f -- "$home_dir/.agents/skills/knowledge-resolve"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" -ne 0 ] || fail "doctor --strict passed although Codex misses a Core skill"
  require_fixed "missing: Codex Core skills not reachable from new sessions: knowledge-resolve" "$output"
  require_fixed "core: all required Core skills linked for Claude" "$output"
  require_not_fixed "linked for Codex" "$output"
  require_fixed "runtime discovery is not checked here (verify: codex debug prompt-input)" "$output"

  # 충돌·끊어진 링크가 있으면 "전부 연결됨"이라고 쓰지 않는다.
  ln -s "$clone/skills/no-such-skill" "$home_dir/.agents/skills/knowledge-resolve"
  rm -f -- "$home_dir/.claude/skills/f1"
  mkdir -p "$home_dir/.claude/skills/f1"
  printf 'user skill\n' >"$home_dir/.claude/skills/f1/SKILL.md"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" -ne 0 ] || fail "doctor --strict passed with conflicting and dangling Core skills"
  require_not_fixed "all required Core skills linked" "$output"
  require_fixed "not linked to this repo: Claude Core skills (see their state above; resolve those paths yourself): f1" "$output"
  require_fixed "not linked to this repo: Codex Core skills (see their state above; resolve those paths yourself): knowledge-resolve" "$output"

  echo "passed: doctor --strict fails when only Codex misses a Core skill and never reports blocked skills as linked"
}

check_codex_policy_gap_is_not_missing() {
  local clone home_dir output

  clone="$(clone_fixture_repo codex-policy-gap)"
  home_dir="$TEMP_ROOT/codex-policy-gap/home"
  # 명시 전용 Core 중 하나(adaptive-goal-closure)의 정책 파일을 없애 공백을 만든다.
  rm -f -- "$clone/skills/adaptive-goal-closure/agents/openai.yaml"
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || fail "install-shared failed with a policy gap: $output"
  require_fixed "skip: Codex adaptive-goal-closure not linked" "$output"
  require_fixed "Core skills: linked for Claude and Codex" "$output"
  [ ! -L "$home_dir/.agents/skills/adaptive-goal-closure" ] || fail "policy-gap skill was linked for Codex"
  assert_link "$home_dir/.claude/skills/adaptive-goal-closure" "$clone/skills/adaptive-goal-closure"
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || fail "policy-gap skip failed doctor --strict: $output"
  require_fixed "skipped: Codex Core skills left out on purpose (no explicit-only policy file): adaptive-goal-closure" "$output"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  [ -z "$output" ] || fail "session notice reported a policy-gap skill: $output"

  echo "passed: a Codex policy-gap skip is shown but is not a doctor failure"
}

# SessionStart 안내 문구. $2 = 이 실행의 HOME, $3 = 호출자가 넘기는 claudeDir (scripts/oh-my-ai.mjs 와 같은 호출 형태).
core_skill_notice() {
  env -u CLAUDE_DIR -u CODEX_DIR -u AGENT_DIR HOME="$2" node -e '
    import(process.argv[1]).then((m) => { process.stdout.write(m.coreSkillNotice({ repoRoot: process.argv[2], claudeDir: process.argv[3] })); });
  ' "$1/scripts/lib/core-skill-exposure.mjs" "$1" "$3"
}

check_core_skill_notice_runtimes() {
  local clone home_dir other_home output

  clone="$(clone_fixture_repo core-notice)"
  home_dir="$TEMP_ROOT/core-notice/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null 2>&1 || fail "install-shared failed in notice fixture"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  [ -z "$output" ] || fail "notice shown on a healthy install: $output"

  # Codex만 빠져도 알리고, 안내한 명령을 실행하면 사라진다.
  rm -f -- "$home_dir/.agents/skills/knowledge-resolve"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  require_fixed "Codex ~/.agents/skills 1개(knowledge-resolve)" "$output"
  require_not_fixed "Claude ~/.claude/skills" "$output"
  require_fixed "setup.sh --install-shared" "$output"

  # 격리: 다른 claudeDir 만 넘기면 이 HOME 의 Codex 누락을 읽지 않는다.
  other_home="$TEMP_ROOT/core-notice/other-home"
  mkdir -p "$other_home"
  cp -R "$home_dir/.claude" "$other_home/.claude"
  output="$(core_skill_notice "$clone" "$home_dir" "$other_home/.claude")"
  [ -z "$output" ] || fail "notice read Codex state outside the given claudeDir: $output"
  # Codex를 쓰지 않는 환경(~/.codex 와 ~/.agents/skills 없음)에는 Codex 안내를 내지 않는다.
  output="$(core_skill_notice "$clone" "$other_home" "$other_home/.claude")"
  [ -z "$output" ] || fail "notice mentioned Codex on a home that does not use it: $output"

  run_setup "$clone" "$home_dir" --install-shared >/dev/null 2>&1 || fail "install-shared failed while following the notice"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  [ -z "$output" ] || fail "notice remained after running the advised command: $output"

  # 설치로 풀리지 않는 끊어진 링크에는 설치 명령을 안내하지 않는다.
  rm -f -- "$home_dir/.agents/skills/senior"
  ln -s "$clone/skills/no-such-skill" "$home_dir/.agents/skills/senior"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  require_fixed "Codex ~/.agents/skills 1개(senior)" "$output"
  require_fixed "setup.sh --doctor" "$output"
  require_not_fixed "setup.sh --install-shared" "$output"

  echo "passed: session notice covers Codex, stays isolated, and clears after the advised command"
}

check_doctor_flags_missing_core_skill() {
  local clone home_dir output status

  clone="$(clone_fixture_repo doctor-core-missing)"
  home_dir="$TEMP_ROOT/doctor-core-missing/home"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null 2>&1 || fail "install-shared failed in doctor fixture"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" -eq 0 ] || fail "doctor --strict failed on a healthy install: $output"
  require_not_fixed "Claude Core skills not reachable" "$output"
  rm -f "$home_dir/.claude/skills/senior"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  require_fixed "Claude Core skills not reachable from new sessions: senior" "$output"
  [ "$status" -ne 0 ] || fail "doctor --strict must fail when a Core skill is missing"

  # SessionStart 안내: 빠진 Core Skill이 있으면 한 줄 알림, 없으면 조용하다.
  output="$(HOME="$home_dir" CLAUDE_DIR="$home_dir/.claude" node -e '
    import(process.argv[1]).then((m) => { process.stdout.write(m.coreSkillNotice({ repoRoot: process.argv[2], claudeDir: process.argv[3] })); });
  ' "$clone/scripts/lib/core-skill-exposure.mjs" "$clone" "$home_dir/.claude")"
  require_fixed "senior" "$output"

  echo "passed: doctor reports a missing Core skill as failure and session notice names it"
}

# RPL-205: 필수 Skill의 원본이 체크아웃에서 사라지면 요약·점검·세션 안내가 "모두 연결됨"이라고 하면 안 된다.
check_missing_core_source_is_reported() {
  local clone home_dir output status

  clone="$(clone_fixture_repo missing-core-source)"
  home_dir="$TEMP_ROOT/missing-core-source/home"
  mv "$clone/skills/senior" "$TEMP_ROOT/missing-core-source/senior-moved"

  # 신규 설치: 세션 시작을 막지 않도록 exit 0 이지만, 요약은 incomplete 와 빠진 이름을 보여 준다.
  status=0
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || status=$?
  [ "$status" -eq 0 ] || fail "install-shared exited $status with a missing Core source: $output"
  require_fixed "Core skills: incomplete" "$output"
  require_fixed "Core skills with no source in this checkout: senior" "$output"
  require_fixed "git -C \"$clone\" status -- skills" "$output"
  require_not_fixed "Core skills: linked for Claude and Codex" "$output"
  require_not_fixed "=== done:" "$output"
  [ ! -e "$clone/skills/senior" ] || fail "installer restored a source the user moved"
  assert_link "$home_dir/.claude/skills/f1" "$clone/skills/f1"

  # 점검: 알리기만 하면 exit 0, --strict 는 실패.
  output="$(run_setup "$clone" "$home_dir" --doctor 2>&1)" || fail "non-strict doctor must stay exit 0"
  require_fixed "missing source: Core skills not in this checkout: senior" "$output"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" -ne 0 ] || fail "doctor --strict passed although a Core skill source is missing"
  require_not_fixed "all required Core skills linked" "$output"
  require_fixed "git -C \"$clone\" status -- skills" "$output"
  [ ! -e "$clone/skills/senior" ] || fail "doctor restored a source the user moved"

  # 세션 시작 안내: 설치로는 풀리지 않으므로 설치 명령을 권하지 않는다.
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  require_fixed "Core Skill 원본이 없습니다: 1개(senior)" "$output"
  require_not_fixed "setup.sh --install-shared" "$output"

  # 원본을 되돌리고 다시 설치하면 모두 정상으로 돌아온다.
  mv "$TEMP_ROOT/missing-core-source/senior-moved" "$clone/skills/senior"
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || fail "install-shared failed after restoring the source"
  require_fixed "Core skills: linked for Claude and Codex" "$output"
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || fail "doctor --strict failed after restoring the source: $output"
  require_not_fixed "missing source:" "$output"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  [ -z "$output" ] || fail "session notice remained after restoring the source: $output"

  # 설치 뒤에 원본이 사라져 링크가 끊어진 경우도 같다.
  mv "$clone/skills/senior" "$TEMP_ROOT/missing-core-source/senior-moved"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" -ne 0 ] || fail "doctor --strict passed although an installed Core skill lost its source"
  require_fixed "missing source: Core skills not in this checkout: senior" "$output"

  mv "$TEMP_ROOT/missing-core-source/senior-moved" "$clone/skills/senior"

  # SKILL.md 의 metadata.tier 로만 Core 인 Skill도 원본이 통째로 사라지면 잡아야 한다.
  mv "$clone/skills/knowledge-resolve" "$TEMP_ROOT/missing-core-source/moved"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" -ne 0 ] || fail "doctor --strict passed although knowledge-resolve lost its source"
  require_fixed "missing source: Core skills not in this checkout: knowledge-resolve" "$output"
  output="$(run_setup "$clone" "$home_dir" --install-shared 2>&1)" || fail "install-shared must stay exit 0 when knowledge-resolve has no source"
  require_fixed "Core skills: incomplete" "$output"
  require_fixed "Core skills with no source in this checkout: knowledge-resolve" "$output"
  mv "$TEMP_ROOT/missing-core-source/moved" "$clone/skills/knowledge-resolve"
  mv "$clone/skills/work-assignment" "$TEMP_ROOT/missing-core-source/moved"
  status=0
  output="$(run_setup "$clone" "$home_dir" --doctor --strict 2>&1)" || status=$?
  [ "$status" -ne 0 ] || fail "doctor --strict passed although work-assignment lost its source"
  require_fixed "missing source: Core skills not in this checkout: work-assignment" "$output"

  echo "passed: a Core skill without a source is reported by install summary, doctor and session notice"
}

# RPL-205: 같은 이름의 사용자 Skill에 SKILL.md 가 있어도 세션 안내가 doctor 와 같은 기준으로 충돌을 알려야 한다.
check_session_notice_reports_name_conflict() {
  local clone home_dir other_home output manifest

  clone="$(clone_fixture_repo notice-conflict)"
  home_dir="$TEMP_ROOT/notice-conflict/home"
  mkdir -p "$home_dir/.claude/skills/f1" "$home_dir/.agents/skills/senior"
  printf 'user skill\n' >"$home_dir/.claude/skills/f1/SKILL.md"
  printf 'user codex skill\n' >"$home_dir/.agents/skills/senior/SKILL.md"
  run_setup "$clone" "$home_dir" --install-shared >/dev/null 2>&1 || fail "install-shared failed in notice conflict fixture"
  manifest="$(link_manifest "$home_dir")"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  require_fixed "Claude ~/.claude/skills 1개(f1)" "$output"
  require_fixed "Codex ~/.agents/skills 1개(senior)" "$output"
  require_fixed "setup.sh --doctor" "$output"
  require_not_fixed "setup.sh --install-shared" "$output"
  [ "$(cat "$home_dir/.claude/skills/f1/SKILL.md")" = "user skill" ] || fail "session notice changed the user skill"
  [ "$(cat "$home_dir/.agents/skills/senior/SKILL.md")" = "user codex skill" ] || fail "session notice changed the user Codex skill"
  [ "$(link_manifest "$home_dir")" = "$manifest" ] || fail "session notice changed links"

  # 같은 원본을 가리키는 상대 링크는 충돌이 아니다.
  rm -r -- "$home_dir/.claude/skills/f1" "$home_dir/.agents/skills/senior"
  ln -s "../../../repo/skills/f1" "$home_dir/.claude/skills/f1"
  ln -s "$clone/skills/senior" "$home_dir/.agents/skills/senior"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  [ -z "$output" ] || fail "notice reported a relative link to the same source: $output"

  # 다른 체크아웃을 가리키는 링크는 doctor 와 같이 이 저장소 원본이 아닌 것으로 본다.
  mkdir -p "$TEMP_ROOT/notice-conflict/other-repo/skills"
  cp -R "$clone/skills/f1" "$TEMP_ROOT/notice-conflict/other-repo/skills/f1"
  rm -f -- "$home_dir/.claude/skills/f1"
  ln -s "$TEMP_ROOT/notice-conflict/other-repo/skills/f1" "$home_dir/.claude/skills/f1"
  require_fixed "f1: conflict" "$(run_setup "$clone" "$home_dir" --doctor 2>&1)"
  output="$(core_skill_notice "$clone" "$home_dir" "$home_dir/.claude")"
  require_fixed "이 저장소 원본이 아닌 같은 이름의 항목이 있습니다: Claude ~/.claude/skills 1개(f1)" "$output"

  # 루트 전체가 저장소 skills 를 가리키는 옛 설치와 Codex 를 쓰지 않는 환경에는 충돌 안내를 내지 않는다.
  other_home="$TEMP_ROOT/notice-conflict/legacy-home"
  mkdir -p "$other_home/.claude" "$other_home/.agents"
  ln -s "$clone/skills" "$other_home/.claude/skills"
  output="$(core_skill_notice "$clone" "$other_home" "$other_home/.claude")"
  [ -z "$output" ] || fail "notice shown for a legacy directory link without Codex: $output"
  ln -s "$clone/skills" "$other_home/.agents/skills"
  output="$(core_skill_notice "$clone" "$other_home" "$other_home/.claude")"
  [ -z "$output" ] || fail "notice shown for a legacy Codex directory link: $output"

  echo "passed: session notice reports same-name conflicts like doctor and keeps user files"
}

check_install_core_links_knowledge_resolve() {
  local clone home_dir

  clone="$(clone_fixture_repo knowledge-resolve-fresh)"
  home_dir="$TEMP_ROOT/knowledge-resolve-fresh/home"
  # 빈 HOME에 --install-core 를 실행하면 Claude(~/.claude/skills)와 Codex(~/.agents/skills) 양쪽에 knowledge-resolve 링크가 생겨야 한다.
  run_setup "$clone" "$home_dir" --install-core >/dev/null
  assert_link "$home_dir/.claude/skills/knowledge-resolve" "$clone/skills/knowledge-resolve"
  assert_link "$home_dir/.agents/skills/knowledge-resolve" "$clone/skills/knowledge-resolve"

  echo "passed: fresh --install-core links knowledge-resolve for Claude and Codex"
}

check_install_core_adds_only_missing_knowledge_resolve() {
  local clone home_dir senior_before user_file output

  clone="$(clone_fixture_repo kr-partial-install)"
  home_dir="$TEMP_ROOT/kr-partial-install/home"
  run_setup "$clone" "$home_dir" --install-core >/dev/null
  # 예전 설치 흉내: knowledge-resolve 링크만 Claude·Codex 양쪽에서 빠진 상태. 다른 링크와 사용자 Skill은 남긴다.
  rm -f "$home_dir/.claude/skills/knowledge-resolve" "$home_dir/.agents/skills/knowledge-resolve"
  user_file="$home_dir/.claude/skills/my-own-skill/SKILL.md"
  mkdir -p "$(dirname "$user_file")"
  printf 'user skill\n' >"$user_file"
  senior_before="$(readlink "$home_dir/.claude/skills/senior")"

  # doctor 는 빠진 Claude 링크를 이름과 갱신 명령으로 알려야 한다(읽기 전용).
  output="$(run_setup "$clone" "$home_dir" --doctor 2>&1)" || true
  # doctor 가 실제로 출력하는 문구(setup.sh 의 missing 줄)와 정확히 같아야 한다. 이름만 우연히 들어 있는 출력은 통과시키지 않는다.
  require_fixed "missing: Claude Core skills not reachable from new sessions: knowledge-resolve" "$output"
  require_fixed "fix: setup.sh --install-core" "$output"

  run_setup "$clone" "$home_dir" --install-core >/dev/null
  assert_link "$home_dir/.claude/skills/knowledge-resolve" "$clone/skills/knowledge-resolve"
  assert_link "$home_dir/.agents/skills/knowledge-resolve" "$clone/skills/knowledge-resolve"
  [ "$(readlink "$home_dir/.claude/skills/senior")" = "$senior_before" ] || fail "existing senior link changed on partial install"
  grep -q 'user skill' "$user_file" || fail "user skill was overwritten on partial install"
  [ ! -L "$user_file" ] || fail "user skill file was replaced with a link"

  echo "passed: partial --install-core adds only the missing knowledge-resolve links and keeps other links and user files"
}

run_isolated_check check_skill_doctor_per_skill
run_isolated_check check_legacy_dir_link_warning
run_isolated_check check_discovery_blocked_guidance
run_isolated_check check_conflict_guidance
run_isolated_check check_default_core_install_includes_work_assignment
run_isolated_check check_default_shared_install_links_work_assignment
run_isolated_check check_shared_install_exposes_core_skills_to_both
run_isolated_check check_shared_reinstall_links_new_core_skill
run_isolated_check check_doctor_codex_core_exposure
run_isolated_check check_codex_policy_gap_is_not_missing
run_isolated_check check_core_skill_notice_runtimes
run_isolated_check check_doctor_flags_missing_core_skill
run_isolated_check check_missing_core_source_is_reported
run_isolated_check check_session_notice_reports_name_conflict
run_isolated_check check_install_core_links_knowledge_resolve
run_isolated_check check_install_core_adds_only_missing_knowledge_resolve
for git_hook_check in $GIT_HOOK_CHECKS; do
  run_isolated_check "$git_hook_check"
done

echo "all install fixtures passed"
