#!/usr/bin/env bash
# RPL-205 fixture: Owner 프로필 Skill 링크(install-owner-skills / doctor-owner-skills)를 임시 HOME/AGENT_DIR 에서만 검증한다.
# 실제 ~/.claude, ~/.agents 는 건드리지 않는다.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/oh-my-ai-owner-skills.XXXXXX")"
cleanup() { rm -rf -- "$TEMP_ROOT"; }
trap cleanup EXIT

fail() { echo "owner-skills fixture failure: $*" >&2; exit 1; }

# 임시 저장소 사본을 만든다(skills/ 를 바꾸는 사례용). $1 = 이름. 경로를 stdout 으로 낸다. 실제 저장소는 건드리지 않는다.
new_repo_copy() {
  local d="$TEMP_ROOT/$1/repo"
  mkdir -p "$d/scripts"
  cp -R "$REPO/skills" "$d/skills"
  cp -R "$REPO/scripts/lib" "$d/scripts/lib"
  cp "$REPO/setup.sh" "$d/setup.sh"
  printf '%s\n' "$d"
}

# 임시 홈 하나를 만든다. $1 = 이름. 경로를 stdout 으로 낸다.
new_home() {
  local h="$TEMP_ROOT/$1"
  mkdir -p "$h/home"
  printf '%s\n' "$h/home"
}

# setup.sh 를 임시 경로 환경으로 실행한다. 나머지 인자는 setup.sh 인자.
run_setup() {
  local home_dir="$1"; shift
  local extra=()
  [ -n "${CONTINUE_ON_CONFLICT:-}" ] && extra+=("CONTINUE_ON_CONFLICT=$CONTINUE_ON_CONFLICT")
  [ -n "${OWNER_SKILLS_ALLOW_OUTSIDE_HOME:-}" ] && extra+=("OWNER_SKILLS_ALLOW_OUTSIDE_HOME=$OWNER_SKILLS_ALLOW_OUTSIDE_HOME")
  # 상속된 원자성 캐시 변수 시뮬레이션용: env -i 가 지우지 않도록 명시적으로 전달한다.
  [ -n "${OWNER_ATOMIC_OK:-}" ] && extra+=("OWNER_ATOMIC_OK=$OWNER_ATOMIC_OK")
  # TEST_SHIM_PATH 는 테스트 전용: PATH 앞에 래퍼 디렉터리를 끼워 넣는다(setup.sh 에는 테스트 훅이 없다).
  env -i PATH="${TEST_SHIM_PATH:-$PATH}" HOME="$home_dir" \
    CLAUDE_DIR="$home_dir/.claude" \
    CODEX_DIR="$home_dir/.codex" \
    AGENT_DIR="$home_dir/.agents" \
    LOCAL_BIN="$home_dir/.local/bin" \
    ${extra[@]+"${extra[@]}"} \
    "${FIXTURE_REPO:-$REPO}/setup.sh" "$@"
}

# 테스트 전용 PATH 래퍼. make_shim DIR TOOL TRIGGER ACTION:
# TOOL 호출 인자 중 TRIGGER 와 같은 것이 있으면 최초 1회 ACTION 을 실행한 뒤 실제 명령을 exec 한다(점검과 동작 사이 경쟁 재현).
make_shim() {
  local dir="$1" tool="$2" trigger="$3" action="$4" real
  real="$(command -v "$tool")"
  mkdir -p "$dir"
  cat > "$dir/$tool" <<SHIM
#!/usr/bin/env bash
for a in "\$@"; do
  if [ "\$a" = "$trigger" ] && [ ! -e "$dir/.fired-$tool" ]; then
    : > "$dir/.fired-$tool"
    $action
  fi
done
exec "$real" "\$@"
SHIM
  chmod +x "$dir/$tool"
}

# 테스트 전용 PATH 래퍼: mv·ln 이 -T 옵션을 거부한다(원자적 rename 이 없는 환경 시뮬레이션).
make_nongnu_shims() {
  local dir="$1" t real
  mkdir -p "$dir"
  for t in mv ln; do
    real="$(command -v "$t")"
    cat > "$dir/$t" <<SHIM
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in
    -*T*) echo "$t: illegal option -- T" >&2; exit 1 ;;
  esac
done
exec "$real" "\$@"
SHIM
    chmod +x "$dir/$t"
  done
}

# 기대 목록: 발견된 모든 Skill (repo 의 discovery 가 단일 원본).
EXPECTED="$(node "$REPO/scripts/lib/skill-discovery.mjs" --list --format names --root "$REPO")"
EXPECTED_COUNT="$(printf '%s\n' "$EXPECTED" | sed '/^$/d' | wc -l | tr -d ' ')"
[ "$EXPECTED_COUNT" -ge 40 ] || fail "discovery returned too few skills: $EXPECTED_COUNT"

assert_all_linked() {
  local root="$1"
  local id
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    [ -L "$root/$id" ] || fail "expected symlink $root/$id"
    [ "$(readlink "$root/$id")" = "$(node "$REPO/scripts/lib/skill-discovery.mjs" --resolve "$id" --root "$REPO")" ] \
      || fail "unexpected target for $root/$id"
  done <<< "$EXPECTED"
}

# 1) 빈 홈에 설치: 모든 Skill 이 Claude·Codex 양쪽에 링크된다.
H1="$(new_home fresh)"
out="$(run_setup "$H1" --install-owner-skills)" || fail "fresh install failed: $out"
LINK_TOTAL=$((EXPECTED_COUNT * 2))
grep -q "OWNER-SKILL-LINKS: skills=$EXPECTED_COUNT linked=$LINK_TOTAL " <<< "$out" || fail "fresh summary mismatch: $out"
assert_all_linked "$H1/.claude/skills"
assert_all_linked "$H1/.agents/skills"
echo "ok: fresh install links all $EXPECTED_COUNT skills into Claude and Codex"

# 2) 두 번째 실행: 변경 없음(idempotent).
out="$(run_setup "$H1" --install-owner-skills)" || fail "second run failed: $out"
grep -q "linked=0 (forced=0) unchanged=$LINK_TOTAL conflict=0 skipped=0 failed=0" <<< "$out" || fail "second run not idempotent: $out"
echo "ok: second run is a no-op (unchanged=$LINK_TOTAL)"

# 3) 실제 디렉터리는 보존되고 CONFLICT 로 보고된다. 나머지는 계속 처리된다.
H2="$(new_home real-dir)"
mkdir -p "$H2/.claude/skills/f1"
echo "user-owned" > "$H2/.claude/skills/f1/SKILL.md"
set +e
out="$(run_setup "$H2" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "real dir conflict should exit 1, got $rc"
grep -q "CONFLICT: Claude f1 exists as a real directory" <<< "$out" || fail "real dir not reported as CONFLICT: $out"
[ -d "$H2/.claude/skills/f1" ] && [ ! -L "$H2/.claude/skills/f1" ] || fail "real dir was replaced"
[ "$(cat "$H2/.claude/skills/f1/SKILL.md")" = "user-owned" ] || fail "real dir content changed"
[ -L "$H2/.agents/skills/f1" ] || fail "Codex f1 should still link when Claude side conflicts"
set +e
out="$(run_setup "$H2" --install-owner-skills --force)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "FORCE must not replace a real directory (rc=$rc)"
[ "$(cat "$H2/.claude/skills/f1/SKILL.md")" = "user-owned" ] || fail "FORCE replaced a real directory"
echo "ok: real directory preserved and reported as CONFLICT, even with FORCE=1"

# 4) 다른 대상의 심링크는 FORCE 없이는 보존, FORCE=1 이면 심링크만 교체한다.
H3="$(new_home foreign-link)"
mkdir -p "$H3/.agents/skills" "$TEMP_ROOT/foreign-target"
ln -s "$TEMP_ROOT/foreign-target" "$H3/.agents/skills/senior"
set +e
out="$(run_setup "$H3" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "foreign symlink conflict should exit 1, got $rc"
grep -q "CONFLICT: Codex senior is a symlink to" <<< "$out" || fail "foreign symlink not reported: $out"
[ "$(readlink "$H3/.agents/skills/senior")" = "$TEMP_ROOT/foreign-target" ] || fail "foreign symlink changed without FORCE"
out="$(run_setup "$H3" --install-owner-skills --force)" || fail "FORCE replace failed: $out"
grep -q "linked (forced): Codex senior" <<< "$out" || fail "FORCE did not report replacement: $out"
[ "$(readlink "$H3/.agents/skills/senior")" = "$REPO/skills/senior" ] || fail "FORCE did not relink senior to repo source"
echo "ok: foreign symlink kept without FORCE, replaced with FORCE=1"

# 5) DRY_RUN: 아무것도 만들지 않는다.
H4="$(new_home dry-run)"
out="$(run_setup "$H4" --install-owner-skills --dry-run)" || fail "dry-run failed: $out"
[ ! -e "$H4/.claude/skills" ] && [ ! -e "$H4/.agents/skills" ] || fail "dry-run created directories"
grep -q "plan: Claude dev-main-flow" <<< "$out" || fail "dry-run did not print plan lines"
grep -q "dry-run complete: no directories or links were created" <<< "$out" || fail "dry-run completion line missing"
echo "ok: DRY_RUN prints plan and creates nothing"

# 6) Doctor: 필수 Skill 하나 제거 시 strict 는 실패, 모두 있으면 통과.
H5="$(new_home doctor)"
run_setup "$H5" --install-owner-skills >/dev/null || fail "doctor fixture install failed"
set +e
out="$(run_setup "$H5" --doctor-owner-skills --strict)"; rc=$?
set -e
[ "$rc" -eq 0 ] || fail "doctor strict should pass when all required present (rc=$rc): $out"
grep -q "required=18 ready=18 not-ready=0" <<< "$out" || fail "doctor all-present summary mismatch: $out"
rm -- "$H5/.agents/skills/f1"
set +e
out="$(run_setup "$H5" --doctor-owner-skills --strict)"; rc=$?
set -e
[ "$rc" -ne 0 ] || fail "doctor strict should fail when f1 is missing"
grep -q "MISSING: Codex f1" <<< "$out" || fail "doctor did not name missing f1: $out"
out="$(run_setup "$H5" --doctor-owner-skills)" || fail "doctor non-strict must exit 0"
grep -q "WARN: required Owner skills" <<< "$out" || fail "doctor non-strict must warn"
echo "ok: doctor strict fails on a missing required skill, passes when all present, warns without --strict"

# 7) 루트 자체가 심링크(예: repo skills/ 전체 링크)면 링크하지 않고 실패한다.
H6="$(new_home legacy-root)"
mkdir -p "$H6/.claude"
ln -s "$REPO/skills" "$H6/.claude/skills"
set +e
out="$(run_setup "$H6" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "symlinked skills root must fail (rc=$rc)"
grep -q "FAIL: Claude skills root is a symlink" <<< "$out" || fail "symlinked root not reported: $out"
[ "$(readlink "$H6/.claude/skills")" = "$REPO/skills" ] || fail "symlinked root was modified"
[ -L "$H6/.agents/skills/work-start" ] || [ -L "$H6/.agents/skills/f1" ] || fail "Codex side should still link when Claude root is blocked"
echo "ok: symlinked skills root is preserved and reported; the other runtime still links"

# 8) 상대 심링크가 같은 Source를 가리키면 unchanged (절대경로 비교 실패로 CONFLICT가 되던 문제).
H7="$(new_home relative-same)"
mkdir -p "$H7/.agents/skills"
rel="$(node -e 'process.stdout.write(require("path").relative(process.argv[1], process.argv[2]))' "$H7/.agents/skills" "$REPO/skills/senior")"
ln -s "$rel" "$H7/.agents/skills/senior"
out="$(run_setup "$H7" --install-owner-skills)" || fail "relative same-target link must not conflict: $out"
grep -q "unchanged: Codex senior already linked" <<< "$out" || fail "relative same-target link not reported unchanged: $out"
[ "$(readlink "$H7/.agents/skills/senior")" = "$rel" ] || fail "relative link was rewritten"
echo "ok: relative symlink to the same source is unchanged, not a conflict"

# 9) 점검 후 실제 디렉터리가 끼어드는 경쟁(없던 경로): ln 호출 직전에 디렉터리가 생긴다.
#    링크가 그 디렉터리 안에 생기거나 성공으로 보고되면 안 된다.
H8="$(new_home race-absent-dir)"
SHIM8="$TEMP_ROOT/shim-race-absent"
make_shim "$SHIM8" ln "$H8/.agents/skills/senior" "mkdir -p \"$H8/.agents/skills/senior\" && echo user-owned > \"$H8/.agents/skills/senior/SKILL.md\""
set +e
out="$(TEST_SHIM_PATH="$SHIM8:$PATH" run_setup "$H8" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "absent-path race must exit 1 (rc=$rc): $out"
[ -d "$H8/.agents/skills/senior" ] && [ ! -L "$H8/.agents/skills/senior" ] || fail "race directory was replaced"
[ "$(cat "$H8/.agents/skills/senior/SKILL.md")" = "user-owned" ] || fail "race directory content changed"
[ ! -e "$H8/.agents/skills/senior/senior" ] && [ ! -L "$H8/.agents/skills/senior/senior" ] || fail "link created inside the user directory"
grep -q "CONFLICT: Codex senior appeared" <<< "$out" || fail "absent-path race not reported as CONFLICT: $out"
! grep -q "linked: Codex senior" <<< "$out" || fail "absent-path race falsely reported as linked"
echo "ok: directory appearing during link creation is preserved, no link inside it, reported as CONFLICT"

# 10) FORCE 교체 직전(mv 호출 직전)에 실제 파일이 끼어드는 경쟁: 실제 파일을 지우지 않고 CONFLICT로 보고한다.
H9="$(new_home race-force)"
mkdir -p "$H9/.agents/skills" "$TEMP_ROOT/race-force-target"
ln -s "$TEMP_ROOT/race-force-target" "$H9/.agents/skills/senior"
SHIM9="$TEMP_ROOT/shim-race-force"
make_shim "$SHIM9" mv "$H9/.agents/skills/senior" "rm -- \"$H9/.agents/skills/senior\" && echo user-owned > \"$H9/.agents/skills/senior\""
set +e
out="$(TEST_SHIM_PATH="$SHIM9:$PATH" run_setup "$H9" --install-owner-skills --force)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "FORCE race must exit 1 (rc=$rc): $out"
[ -f "$H9/.agents/skills/senior" ] && [ ! -L "$H9/.agents/skills/senior" ] || fail "FORCE race deleted or replaced the real file"
[ "$(cat "$H9/.agents/skills/senior")" = "user-owned" ] || fail "FORCE race changed the real file"
grep -q "CONFLICT: Codex senior changed to a non-symlink" <<< "$out" || fail "FORCE race not reported as CONFLICT: $out"
! grep -q "linked (forced): Codex senior" <<< "$out" || fail "FORCE race falsely reported as replaced"
! ls "$H9/.agents/skills"/*.tmp.* "$H9/.agents/skills"/*.bak.* >/dev/null 2>&1 || fail "temp or backup link left behind"
echo "ok: FORCE never deletes a real file that appears during replacement"

# 11) 부모 심링크가 HOME 밖을 가리키면 거부한다(DRY_RUN 아님). 명시 허용 시에만 링크한다.
H10="$(new_home parent-escape)"
mkdir -p "$TEMP_ROOT/outside-agents"
ln -s "$TEMP_ROOT/outside-agents" "$H10/.agents"
set +e
out="$(run_setup "$H10" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "parent symlink escaping HOME must fail (rc=$rc): $out"
grep -q "resolves outside HOME" <<< "$out" || fail "escape not reported: $out"
[ -z "$(ls -A "$TEMP_ROOT/outside-agents")" ] || fail "linked outside HOME"
[ -L "$H10/.claude/skills/f1" ] || fail "Claude side should still link"
out="$(OWNER_SKILLS_ALLOW_OUTSIDE_HOME=1 run_setup "$H10" --install-owner-skills)" || fail "explicit allow should link: $out"
[ -L "$TEMP_ROOT/outside-agents/skills/f1" ] || fail "explicit allow did not link outside HOME"
echo "ok: parent symlink escaping HOME is refused; OWNER_SKILLS_ALLOW_OUTSIDE_HOME=1 allows it explicitly"

# 12) CLAUDE_DIR=/ 는 DRY_RUN 에서도 거부한다(실제 경로 /skills).
H11="$(new_home root-slash)"
set +e
out="$(env -i PATH="$PATH" HOME="$H11" CLAUDE_DIR=/ CODEX_DIR="$H11/.codex" AGENT_DIR="$H11/.agents" LOCAL_BIN="$H11/.local/bin" "$REPO/setup.sh" --install-owner-skills --dry-run 2>&1)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "CLAUDE_DIR=/ must be refused even in DRY_RUN (rc=$rc): $out"
grep -q "resolves to /skills; refusing" <<< "$out" || fail "CLAUDE_DIR=/ refusal not reported: $out"
[ ! -e /skills ] || fail "/skills must not exist as a result"
echo "ok: CLAUDE_DIR=/ is refused even in DRY_RUN"

# 13) PROFILE=/ 는 DRY_RUN 에서도 거부한다.
set +e
out="$(run_setup "$H11" --install-profile --profile / --dry-run 2>&1)"; rc=$?
set -e
[ "$rc" -eq 2 ] || fail "PROFILE=/ must be rejected with exit 2 (rc=$rc): $out"
grep -q "invalid PROFILE name" <<< "$out" || fail "PROFILE=/ rejection not reported: $out"
echo "ok: PROFILE=/ is rejected even in DRY_RUN"

# 14) CONTINUE_ON_CONFLICT=1: 충돌만 있으면 exit 0 이지만 CONFLICT 줄은 그대로 출력한다. 루트 차단(FAIL)은 여전히 1.
H12="$(new_home continue)"
mkdir -p "$H12/.claude/skills/f1"
echo "user-owned" > "$H12/.claude/skills/f1/SKILL.md"
set +e
out="$(CONTINUE_ON_CONFLICT=1 run_setup "$H12" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 0 ] || fail "CONTINUE_ON_CONFLICT=1 with conflicts only must exit 0 (rc=$rc): $out"
grep -q "CONFLICT: Claude f1 exists as a real directory" <<< "$out" || fail "conflict line missing under CONTINUE_ON_CONFLICT: $out"
[ "$(cat "$H12/.claude/skills/f1/SKILL.md")" = "user-owned" ] || fail "conflict target changed"
H13="$(new_home continue-root-blocked)"
mkdir -p "$H13/.claude"
ln -s "$REPO/skills" "$H13/.claude/skills"
set +e
out="$(CONTINUE_ON_CONFLICT=1 run_setup "$H13" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "CONTINUE_ON_CONFLICT must not hide a blocked root (FAIL) (rc=$rc): $out"
echo "ok: CONTINUE_ON_CONFLICT=1 exits 0 on conflicts only; FAIL still exits 1"

# 15) 테스트 훅 환경변수는 설치 경로에서 실행되지 않는다(eval 금지). 명령을 넣어도 아무 일도 없어야 한다.
H15="$(new_home no-eval)"
MARK15="$TEMP_ROOT/pwn-marker-no-eval"
set +e
out="$(env -i PATH="$PATH" HOME="$H15" CLAUDE_DIR="$H15/.claude" CODEX_DIR="$H15/.codex" AGENT_DIR="$H15/.agents" LOCAL_BIN="$H15/.local/bin" OWNER_SKILLS_TEST_RACE_HOOK="touch $MARK15" "$REPO/setup.sh" --install-owner-skills 2>&1)"; rc=$?
set -e
[ "$rc" -eq 0 ] || fail "normal install must pass with a stray test-hook variable (rc=$rc): $out"
[ ! -e "$MARK15" ] || fail "setup.sh executed the OWNER_SKILLS_TEST_RACE_HOOK value"
echo "ok: OWNER_SKILLS_TEST_RACE_HOOK is not executed by setup.sh"

# 16) '..' 이 섞인 미존재 경로: 문자열 정리 후 경계 검사. HOME 밖이면 DRY_RUN 에서도 거부한다.
H16="$(new_home dotdot)"
set +e
out="$(env -i PATH="$PATH" HOME="$H16" CLAUDE_DIR="$H16/nonexist/../../dotdot-outside/.claude" CODEX_DIR="$H16/.codex" AGENT_DIR="$H16/.agents" LOCAL_BIN="$H16/.local/bin" "$REPO/setup.sh" --install-owner-skills --dry-run 2>&1)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "'..' escape must be refused in DRY_RUN (rc=$rc): $out"
grep -q "resolves outside HOME" <<< "$out" || fail "'..' escape not reported as outside HOME: $out"
[ ! -e "$TEMP_ROOT/dotdot/dotdot-outside" ] || fail "'..' escape path was created"
echo "ok: '..' in a non-existent path is normalised before the HOME boundary check"

# 17) 원자적 rename 이 없는 환경: FORCE 는 교체하지 않고 CONFLICT 로 보고한다(심링크 보존, ln -sfn 금지).
NG="$TEMP_ROOT/shim-nongnu"
make_nongnu_shims "$NG"
H17="$(new_home nongnu-force-symlink)"
mkdir -p "$H17/.agents/skills" "$TEMP_ROOT/nongnu-foreign"
ln -s "$TEMP_ROOT/nongnu-foreign" "$H17/.agents/skills/senior"
set +e
out="$(TEST_SHIM_PATH="$NG:$PATH" run_setup "$H17" --install-owner-skills --force)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "non-atomic FORCE must exit 1 (rc=$rc): $out"
grep -q "CONFLICT: Codex senior FORCE unsupported on this platform (no atomic rename)" <<< "$out" || fail "FORCE unsupported not reported: $out"
[ "$(readlink "$H17/.agents/skills/senior")" = "$TEMP_ROOT/nongnu-foreign" ] || fail "non-atomic FORCE replaced the symlink"
! grep -q "linked (forced)" <<< "$out" || fail "non-atomic FORCE falsely reported as forced"
echo "ok: non-atomic platform: FORCE reports CONFLICT and keeps the symlink"

# 18) 원자적 rename 이 없는 환경: FORCE 여도 실제 파일은 그대로 둔다.
H18="$(new_home nongnu-force-file)"
mkdir -p "$H18/.agents/skills"
echo "user-owned" > "$H18/.agents/skills/senior"
set +e
out="$(TEST_SHIM_PATH="$NG:$PATH" run_setup "$H18" --install-owner-skills --force)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "non-atomic FORCE over a real file must exit 1 (rc=$rc): $out"
grep -q "CONFLICT: Codex senior exists as a real file" <<< "$out" || fail "real file not reported as CONFLICT: $out"
[ "$(cat "$H18/.agents/skills/senior")" = "user-owned" ] && [ ! -L "$H18/.agents/skills/senior" ] || fail "real file changed under non-atomic FORCE"
echo "ok: non-atomic platform: real file is preserved under FORCE"

# 19) 원자적 rename 이 없는 환경: 링크 생성 직전 디렉터리가 끼어들면 그 안에 링크를 남기지 않고 CONFLICT 로 보고한다.
H19="$(new_home nongnu-race-dir)"
SHIM19="$TEMP_ROOT/shim-race-nongnu"
make_shim "$SHIM19" ln "$H19/.agents/skills/senior" "mkdir -p \"$H19/.agents/skills/senior\" && echo user-owned > \"$H19/.agents/skills/senior/SKILL.md\""
set +e
out="$(TEST_SHIM_PATH="$SHIM19:$NG:$PATH" run_setup "$H19" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "non-atomic link-into-dir race must exit 1 (rc=$rc): $out"
[ ! -L "$H19/.agents/skills/senior/senior" ] && [ ! -e "$H19/.agents/skills/senior/senior" ] || fail "link left inside the user directory"
[ "$(cat "$H19/.agents/skills/senior/SKILL.md")" = "user-owned" ] || fail "user directory content changed"
grep -q "CONFLICT: Codex senior appeared" <<< "$out" || fail "non-atomic race not reported as CONFLICT: $out"
echo "ok: non-atomic platform: link-into-directory race is CONFLICT, nothing left inside"

# 20) '..' 이 섞인 미존재 경로가 HOME 안의 심링크를 거쳐 밖으로 나가는 경우(실제 설치 모드): 만들지 않고 거부한다.
H20="$(new_home dotdot-symlink-escape)"
mkdir -p "$TEMP_ROOT/dotdot-outside-target"
ln -s "$TEMP_ROOT/dotdot-outside-target" "$H20/link"
set +e
out="$(env -i PATH="$PATH" HOME="$H20" CLAUDE_DIR="$H20/missing/../link/claude" CODEX_DIR="$H20/.codex" AGENT_DIR="$H20/.agents" LOCAL_BIN="$H20/.local/bin" "$REPO/setup.sh" --install-owner-skills 2>&1)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "'..' + symlink escape must exit 1 (rc=$rc): $out"
grep -q "FAIL: Claude skills root contains '..' under a missing directory" <<< "$out" || fail "'..' escape not reported as FAIL: $out"
[ -z "$(ls -A "$TEMP_ROOT/dotdot-outside-target")" ] || fail "'..' + symlink escape linked outside HOME"
[ ! -e "$TEMP_ROOT/dotdot-outside-target/claude" ] || fail "'..' + symlink escape created a directory outside HOME"
echo "ok: '..' under a missing directory that escapes HOME through a symlink is refused, nothing created outside"

# 21) 상속된 OWNER_ATOMIC_OK=1 은 무시된다: 원자 rename 이 없는 환경에서 FORCE 는 여전히 CONFLICT 로 보고한다.
H21="$(new_home inherited-atomic-cache)"
mkdir -p "$H21/.agents/skills" "$TEMP_ROOT/inherited-foreign"
ln -s "$TEMP_ROOT/inherited-foreign" "$H21/.agents/skills/senior"
set +e
out="$(OWNER_ATOMIC_OK=1 TEST_SHIM_PATH="$NG:$PATH" run_setup "$H21" --install-owner-skills --force)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "inherited OWNER_ATOMIC_OK=1 must not bypass the atomic probe (rc=$rc): $out"
grep -q "CONFLICT: Codex senior FORCE unsupported on this platform (no atomic rename)" <<< "$out" || fail "inherited OWNER_ATOMIC_OK=1 not ignored: $out"
[ "$(readlink "$H21/.agents/skills/senior")" = "$TEMP_ROOT/inherited-foreign" ] || fail "inherited OWNER_ATOMIC_OK=1 replaced the symlink"
echo "ok: inherited OWNER_ATOMIC_OK=1 is ignored; FORCE on a non-atomic platform stays CONFLICT"

# 22) 사례 1: skills/synced/ 처럼 SKILL.md 없는 폴더가 있으면 원인과 옮기는 명령을 안내한다.
#     안내대로 저장소 밖으로 옮기면 재실행이 성공한다. 설치기는 그 폴더를 지우거나 옮기지 않는다.
R22="$(new_repo_copy synced-guidance)"
mkdir -p "$R22/skills/synced"
echo "desktop sync leftover" > "$R22/skills/synced/notes.txt"
H22="$(new_home synced-guidance)"
set +e
out="$(FIXTURE_REPO="$R22" run_setup "$H22" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "synced dir must fail (rc=$rc): $out"
grep -q "원인: skills/synced/: directory has no SKILL.md" <<< "$out" || fail "synced cause not printed: $out"
grep -q "mv skills/synced ~/oh-my-ai-synced-backup" <<< "$out" || fail "synced move command not printed: $out"
[ -f "$R22/skills/synced/notes.txt" ] || fail "installer moved or deleted skills/synced"
mv "$R22/skills/synced" "$H22/oh-my-ai-synced-backup"
out="$(FIXTURE_REPO="$R22" run_setup "$H22" --install-owner-skills)" || fail "rerun after moving synced failed: $out"
grep -q "OWNER-SKILL-LINKS: skills=$EXPECTED_COUNT " <<< "$out" || fail "rerun summary mismatch after moving synced: $out"
echo "ok: skills/synced without SKILL.md prints cause and move command; rerun after the move succeeds"

# 23) 사례 2: ~/.claude/skills 가 저장소 skills/ 전체를 가리키는 심링크면 조치 명령(rm, mkdir -p, 재실행)을 출력한다.
H23="$(new_home root-symlink-guidance)"
mkdir -p "$H23/.claude"
ln -s "$REPO/skills" "$H23/.claude/skills"
set +e
out="$(run_setup "$H23" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "symlinked root must exit 1 (rc=$rc): $out"
grep -q "FAIL: Claude skills root is a symlink" <<< "$out" || fail "symlinked root FAIL line missing: $out"
grep -q "rm $H23/.claude/skills" <<< "$out" || fail "rm command for the root link not printed: $out"
grep -q "mkdir -p $H23/.claude/skills" <<< "$out" || fail "mkdir -p command for the root not printed: $out"
grep -q "make install-owner-skills" <<< "$out" || fail "rerun instruction not printed: $out"
grep -q "데스크톱 동기화 폴더" <<< "$out" || fail "desktop sync leftover note not printed: $out"
[ -L "$H23/.claude/skills" ] && [ "$(readlink "$H23/.claude/skills")" = "$REPO/skills" ] || fail "root symlink was changed by the installer"
rm "$H23/.claude/skills"
mkdir -p "$H23/.claude/skills"
out="$(run_setup "$H23" --install-owner-skills)" || fail "rerun after rm + mkdir -p failed: $out"
[ -L "$H23/.claude/skills/f1" ] || fail "f1 not linked after following the guidance"
echo "ok: symlinked skills root prints rm / mkdir -p / rerun guidance and the desktop sync note; following it succeeds"

# 24) 사례 3: CONFLICT 분류. 같은 이름(SKILL.md name 일치) 실제 폴더는 "예전 복사본"으로 백업 후 재실행을 안내하고,
#     이름이 다르면 "외부 스킬"로 보고 CONTINUE_ON_CONFLICT=1 을 안내한다.
H24="$(new_home conflict-kinds)"
mkdir -p "$H24/.claude/skills/f1" "$H24/.agents/skills/senior"
cp -R "$REPO/skills/f1/." "$H24/.claude/skills/f1/"
printf -- '---\nname: my-own-senior\ndescription: external\n---\n' > "$H24/.agents/skills/senior/SKILL.md"
set +e
out="$(run_setup "$H24" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "two conflicts must exit 1 (rc=$rc): $out"
grep -q "CONFLICT: Claude f1 exists as a real directory" <<< "$out" || fail "same-name conflict line missing: $out"
grep -q "예전 복사본일 수 있습니다" <<< "$out" || fail "same-name conflict not classified as old copy: $out"
grep -q "내용도 저장소와 같음" <<< "$out" || fail "identical content not noted: $out"
grep -q "mv $H24/.claude/skills/f1 ~/oh-my-ai-claude-f1-backup" <<< "$out" || fail "backup move for old copy not printed: $out"
grep -q "CONFLICT: Codex senior exists as a real directory" <<< "$out" || fail "external conflict line missing: $out"
grep -q "외부 스킬로 보입니다" <<< "$out" || fail "external conflict not classified as external: $out"
grep -q "CONTINUE_ON_CONFLICT=1 make install-owner-skills" <<< "$out" || fail "CONTINUE_ON_CONFLICT guidance not printed: $out"
[ -f "$H24/.agents/skills/senior/SKILL.md" ] && [ ! -L "$H24/.agents/skills/senior" ] || fail "external conflict dir was changed"
out="$(CONTINUE_ON_CONFLICT=1 run_setup "$H24" --install-owner-skills)" || fail "CONTINUE_ON_CONFLICT=1 with conflicts only must exit 0: $out"
mv "$H24/.claude/skills/f1" "$H24/oh-my-ai-claude-f1-backup"
set +e
out="$(run_setup "$H24" --install-owner-skills)"; rc=$?
set -e
[ "$rc" -eq 1 ] || fail "external conflict must keep exit 1 without CONTINUE_ON_CONFLICT (rc=$rc)"
grep -q "linked: Claude f1" <<< "$out" || fail "f1 not linked after moving the old copy: $out"
echo "ok: same-name real dir is classified as an old copy (backup guidance); other-name dir as external (CONTINUE_ON_CONFLICT guidance)"

echo "owner-skills fixtures: all passed (skills=$EXPECTED_COUNT)"
