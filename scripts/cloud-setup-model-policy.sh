#!/usr/bin/env bash
# RPL-414: cloud session start. Installs the Owner-approved model policy without a TTY.
# Never fails the session start: every problem is reported as a skip and the script exits 0.
# Fail-closed still holds: a skip leaves the active policy unchanged, and the guard denies execution
# when no active policy exists. Approval = the exact commit SHA the Owner approved on the trusted source's branch
# (see docs/contracts/model-policy.md, "Non-interactive approved install").
# Trusted source: registered with `model-policy.mjs trust-source` or set by OH_MY_AI_POLICY_TRUSTED_SOURCE.
# No trusted source -> skip. The branch comes from that source only; no caller picks the ref.
# Approved commit (RPL-475): OH_MY_AI_POLICY_APPROVED_SHA or approved_sha in policy-source.json. This script only reads
# it. Missing or different from the trusted tip -> denied (INSTALL_SHA_MISSING / INSTALL_SHA_MISMATCH), active policy kept.
# Policy repo: AI_INSTRUCTIONS_DIR (when set, only that), else the first git repository among the sibling
# ai-instructions, $CLAUDE_PROJECT_DIR/ai-instructions and /home/user/ai-instructions.
# Policy file: AI_INSTRUCTIONS_POLICY_FILE, else policy/model-policy.json when the approved commit has it, else the v5.3 file.
# RPL-502: the install reads a temporary detached worktree of the approved commit, because the user's checkout can be on
# a branch without the approved file. That checkout, its branch and its index are never touched.
# Output goes to a log at session start, so the declared approver is masked in everything this script prints.
set -u
export GIT_TERMINAL_PROMPT=0
# A git hook or tool that started the session must not redirect the git calls below to its own repository.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

skip() {
  echo "[model-policy] skip: $*"
  exit 0
}

mask_approver() {
  sed 's/\("approved_by": "\).*"/\1***"/'
}

is_repo() {
  [ -d "$1" ] && git -C "$1" rev-parse --git-dir >/dev/null 2>&1
}

POLICY_REPO="${AI_INSTRUCTIONS_DIR:-}"
if [ -z "$POLICY_REPO" ]; then
  for CANDIDATE in "$(dirname "$ROOT")/ai-instructions" "${CLAUDE_PROJECT_DIR:+$CLAUDE_PROJECT_DIR/ai-instructions}" "/home/user/ai-instructions"; do
    if [ -n "$CANDIDATE" ] && is_repo "$CANDIDATE"; then POLICY_REPO="$CANDIDATE"; break; fi
  done
  [ -n "$POLICY_REPO" ] || skip "policy repo ai-instructions not found"
fi
[ -d "$POLICY_REPO" ] || skip "policy repo not found at $POLICY_REPO"
is_repo "$POLICY_REPO" || skip "not a git repository: $POLICY_REPO"
command -v node >/dev/null 2>&1 || skip "node not found"

# The trusted source and the registered origin are checked first (above). Only then is anything fetched.
# Explicit refspec: the trusted branch lands in its remote-tracking ref, nothing else is updated.
BRANCH_OUT="$(node "$ROOT/scripts/model-policy.mjs" trusted-source --policy-repo "$POLICY_REPO" --field branch 2>&1)"
BRANCH_RC=$?
[ "$BRANCH_RC" -eq 0 ] || skip "no usable trusted policy source (exit $BRANCH_RC): $BRANCH_OUT; active policy unchanged"
BRANCH="$BRANCH_OUT"
REF="refs/remotes/origin/${BRANCH}"

FETCH=(git -C "$POLICY_REPO" fetch --quiet origin "+refs/heads/${BRANCH}:${REF}")
if command -v timeout >/dev/null 2>&1; then FETCH=(timeout 60 "${FETCH[@]}"); fi
"${FETCH[@]}" >/dev/null 2>&1 || skip "git fetch origin +refs/heads/${BRANCH} failed (offline or no access); active policy unchanged"

# No worktree and no install before the fetched tip is exactly the approved commit. install-approved checks it again.
APPROVED_SHA="$(node "$ROOT/scripts/model-policy.mjs" approved-commit --policy-repo "$POLICY_REPO" 2>&1)" \
  || skip "install denied: $APPROVED_SHA; active policy unchanged"

POLICY_FILE="${AI_INSTRUCTIONS_POLICY_FILE:-}"
if [ -z "$POLICY_FILE" ]; then
  POLICY_FILE="policy/model-policy.v5.3.json"
  if git -C "$POLICY_REPO" cat-file -e "${APPROVED_SHA}:policy/model-policy.json" 2>/dev/null; then POLICY_FILE="policy/model-policy.json"; fi
fi

# The unique directory name is also the worktree's name in the repository, so concurrent runs do not share one.
# The trap is set first, so an interrupted run leaves nothing behind.
TMP_DIR=""
WORKTREE=""
cleanup() {
  [ -n "$TMP_DIR" ] || return 0
  git -C "$POLICY_REPO" worktree remove --force "${WORKTREE:-$TMP_DIR}" >/dev/null 2>&1
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
trap 'exit 0' HUP INT TERM
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oh-my-ai-policy.XXXXXXXX")" || skip "cannot create a temporary directory; active policy unchanged"
WORKTREE="$TMP_DIR/$(basename "$TMP_DIR")"
# The repository's own post-checkout hook is for the user's checkouts, not for this internal copy.
git -C "$POLICY_REPO" -c core.hooksPath=/dev/null worktree add --quiet --detach "$WORKTREE" "$APPROVED_SHA" >/dev/null 2>&1 \
  || skip "cannot create a temporary worktree of ${APPROVED_SHA}; active policy unchanged"

OUT="$(node "$ROOT/scripts/model-policy.mjs" install-approved --policy-repo "$WORKTREE" --file "$POLICY_FILE" 2>&1)"
RC=$?
echo "$OUT" | mask_approver
if [ "$RC" -eq 0 ]; then
  echo "[model-policy] install-approved: ok"
else
  echo "[model-policy] install-approved: denied (exit $RC); active policy unchanged"
fi
node "$ROOT/scripts/model-policy.mjs" status 2>&1 | mask_approver
exit 0
