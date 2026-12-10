#!/usr/bin/env bash
# RPL-414: cloud session start. Installs the Owner-approved model policy without a TTY.
# Never fails the session start: every problem is reported as a skip and the script exits 0.
# Fail-closed still holds: a skip leaves the active policy unchanged, and the guard denies execution
# when no active policy exists. Approval = the file committed on the trusted source's branch
# (see docs/contracts/model-policy.md, "Non-interactive approved install").
# Trusted source: registered with `model-policy.mjs trust-source` or set by OH_MY_AI_POLICY_TRUSTED_SOURCE.
# Approved commit (RPL-475): OH_MY_AI_POLICY_APPROVED_SHA or approved_sha in policy-source.json. Without a matching
# full SHA the install is denied (INSTALL_SHA_MISSING / INSTALL_SHA_MISMATCH) and the active policy is kept.
# No trusted source -> skip. The branch comes from that source only; no caller picks the ref.
# Overrides: AI_INSTRUCTIONS_DIR (default: sibling ai-instructions checkout), AI_INSTRUCTIONS_POLICY_FILE.
set -u
export GIT_TERMINAL_PROMPT=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
POLICY_REPO="${AI_INSTRUCTIONS_DIR:-$(dirname "$ROOT")/ai-instructions}"
POLICY_FILE="${AI_INSTRUCTIONS_POLICY_FILE:-policy/model-policy.v5.3.json}"

skip() {
  echo "[model-policy] skip: $*"
  exit 0
}

[ -d "$POLICY_REPO" ] || skip "policy repo not found at $POLICY_REPO"
git -C "$POLICY_REPO" rev-parse --git-dir >/dev/null 2>&1 || skip "not a git repository: $POLICY_REPO"
command -v node >/dev/null 2>&1 || skip "node not found"

# The trusted source and the registered origin are checked first (above). Only then is anything fetched.
# Explicit refspec: the trusted branch lands in its remote-tracking ref, nothing else is updated.
BRANCH_OUT="$(node "$ROOT/scripts/model-policy.mjs" trusted-source --policy-repo "$POLICY_REPO" --field branch 2>&1)"
BRANCH_RC=$?
[ "$BRANCH_RC" -eq 0 ] || skip "no usable trusted policy source (exit $BRANCH_RC): $BRANCH_OUT; active policy unchanged"
BRANCH="$BRANCH_OUT"

FETCH=(git -C "$POLICY_REPO" fetch --quiet origin "+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}")
if command -v timeout >/dev/null 2>&1; then FETCH=(timeout 60 "${FETCH[@]}"); fi
"${FETCH[@]}" >/dev/null 2>&1 || skip "git fetch origin +refs/heads/${BRANCH} failed (offline or no access); active policy unchanged"

OUT="$(node "$ROOT/scripts/model-policy.mjs" install-approved --policy-repo "$POLICY_REPO" --file "$POLICY_FILE" 2>&1)"
RC=$?
echo "$OUT"
if [ "$RC" -eq 0 ]; then
  echo "[model-policy] install-approved: ok (installed; runtime ACTIVE is the runtime block in the JSON above, not implied by install)"
else
  echo "[model-policy] install-approved: denied (exit $RC); active policy unchanged"
fi
node "$ROOT/scripts/model-policy.mjs" status 2>&1 || true
exit 0
