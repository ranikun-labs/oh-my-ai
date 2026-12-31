#!/usr/bin/env bash
set -euo pipefail

repository=""
canonical_repository=""
push_remote=""
expected_base_branch=""
expected_base_sha=""
expected_branch_name=""
issue_key=""
execution_policy=""
consumer=""
provided_evidence=""

repository_verification='NOT_VERIFIABLE'
canonical_repository_verification='NOT_CHECKED'
push_remote_verification='NOT_CHECKED'
configured_fetch_url='NOT_CHECKED'
configured_push_url='NOT_CHECKED'
fetch_repository_relation='NOT_CHECKED'
push_repository_relation='NOT_CHECKED'
actual_feature_push_target='NOT_CHECKED'
remote_verification='NOT_CHECKED'
feature_remote_verification='NOT_CHECKED'
current_branch='NOT_CHECKED'
current_head='NOT_CHECKED'
cached_remote_tracking_base_sha='NOT_CHECKED'
actual_remote_base_sha='NOT_CHECKED'
cached_remote_tracking_feature_sha='NOT_CHECKED'
actual_remote_feature_sha='NOT_CHECKED'
feature_integration_point='NOT_CHECKED'
local_base_sha='NOT_CHECKED'
remote_base_sha='NOT_CHECKED'
working_tree_status='NOT_CHECKED'
tracked_status='NOT_CHECKED'
staged_status='NOT_CHECKED'
unmerged_status='NOT_CHECKED'
untracked_local_state='NOT_CHECKED'
ignored_local_state='NOT_CHECKED'
local_branch_status='NOT_CHECKED'
remote_branch_status='NOT_CHECKED'
pr_status='NOT_CHECKED'
pr_head_ref='NOT_CHECKED'
pr_base_ref='NOT_CHECKED'
pr_head_sha='NOT_CHECKED'
issue_association_status='NOT_REQUIRED'
ancestry_status='NOT_CHECKED'
local_branch_tip='NOT_CHECKED'
remote_branch_tip='NOT_CHECKED'
candidate_tip_evidence='NOT_CHECKED'
unique_feature_commits='NOT_CHECKED'
existing_work_state='NONE'
executed_evidence='NOT_CHECKED'
unexecuted_checks='Required checks not reached; per-field status is authoritative'
base_gate_status='NOT_CHECKED'
base_gate_blocking_item='NONE'
working_tree_gate_status='NOT_CHECKED'
working_tree_gate_blocking_item='NONE'

usage() {
  cat <<'USAGE'
usage: scripts/git-work-preflight.sh \
  --repository <path> \
  --canonical-repository <owner/repo> \
  --push-remote <name> \
  --expected-base-branch <name> \
  --execution-policy <suggest-only|patch-with-approval|auto-apply> \
  --consumer <work-start|jira-work|manual-review> \
  [--expected-base-sha <sha>] \
  [--expected-branch-name <candidate>] \
  [--issue-key <key>] \
  [--provided-evidence <reference>]
USAGE
}

# Keep every caller-supplied value on one physical report line.  Escaping
# control characters, headings, and field separators prevents evidence from
# manufacturing report fields while preserving enough text for review.
safe_report_value() {
  local value="${1:-}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\n'/\\n}"
  value="${value//:/\\:}"
  value="${value//#/\\#}"
  printf '%s' "$value" | LC_ALL=C tr '\000-\037\177' '?'
}

sanitize_remote_url() {
  printf '%s' "$1" | sed -E \
    -e 's#([Hh][Tt][Tt][Pp][Ss]?://)[^/@]+:[^/@]+@#\1#' \
    -e 's#([Hh][Tt][Tt][Pp][Ss]?://)[^/@]+@#\1#' \
    -e 's#(://[^/@:]*):[^/@]*@#\1@#' \
    -e 's#[?#].*$##'
}

# Display form: an ssh user other than git may be a token. The unmasked value is used only to run git itself.
mask_remote_user() {
  printf '%s' "$1" | sed -E \
    -e '/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)?git@/b' \
    -e 's#^([A-Za-z][A-Za-z0-9+.-]*://)?[^/@:]+@#\1#'
}

# RPL-608: a URL whose credentials end at an ambiguous point cannot be sanitized. Same rule as knowledge resolve.
# The URL goes through stdin, not argv. If the check itself cannot run, the URL counts as ambiguous (fail-closed).
remote_url_is_ambiguous() {
  ! printf '%s' "$1" | node -e '
const { pathToFileURL } = require("node:url");
const url = require("node:fs").readFileSync(0, "utf8");
import(pathToFileURL(require("node:path").resolve(process.argv[1])).href)
  .then((m) => { process.exitCode = m.isAmbiguousRemote(url) ? 1 : 0; }, () => { process.exitCode = 1; });
' "$(dirname -- "${BASH_SOURCE[0]}")/lib/remote-redaction.mjs" >/dev/null 2>&1
}

# RPL-685: GitHub reads use REST GET (gh api) to save the shared API budget.
# The body goes to GH_API_BODY, not stdout, so a rate-limit flag survives into the caller.
# Error text is only inspected for the limit signal and is never printed.
GH_API_BODY=''
GH_API_LIMIT_HIT='false'
gh_api_get() {
  local host="$1" path="$2" out_file err_text
  local -a api_args=()
  GH_API_BODY=''
  GH_API_LIMIT_HIT='false'
  if [ -n "$host" ] && [ "$host" != 'github.com' ]; then api_args=(--hostname "$host"); fi
  out_file="$(mktemp)" || return 1
  if err_text="$(cd "$repository" && gh api ${api_args[@]+"${api_args[@]}"} "$path" 2>&1 >"$out_file")"; then
    GH_API_BODY="$(cat "$out_file")"
    rm -f "$out_file"
    return 0
  fi
  rm -f "$out_file"
  if grep -Eq 'HTTP 429' <<< "$err_text" || { grep -Eq 'HTTP 403' <<< "$err_text" && grep -Eiq 'rate limit' <<< "$err_text"; }; then
    GH_API_LIMIT_HIT='true'
  fi
  return 1
}

# Only a GitHub limit signal gets the GitHub 한도 wording; a plain 403 keeps the original reason.
github_query_failed() {
  if [ "$GH_API_LIMIT_HIT" = 'true' ]; then
    hard_stop NOT_VERIFIABLE "GitHub API rate limit reached (GitHub 한도 소진): $1"
  fi
  hard_stop NOT_VERIFIABLE "$1"
}

# REST repository JSON -> the field shape the existing identity checks already read.
REPO_SHAPE_JS='
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const r = JSON.parse(input);
    if (!r || typeof r.node_id !== "string" || typeof r.full_name !== "string" || typeof r.html_url !== "string" || typeof r.default_branch !== "string" || typeof r.fork !== "boolean") throw new Error("incomplete repository response");
    const parent = r.parent && typeof r.parent.node_id === "string" ? { id: r.parent.node_id, nameWithOwner: r.parent.full_name } : null;
    process.stdout.write(JSON.stringify({ id: r.node_id, nameWithOwner: r.full_name, isFork: r.fork, parent, defaultBranchRef: { name: r.default_branch }, url: r.html_url }));
  } catch (_) {
    process.exitCode = 1;
  }
});
'

# Remote URL -> host, owner, repo. Unknown shapes exit 1 (fail-closed). Non-github.com hosts keep their host.
REMOTE_TARGET_JS='
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const raw = input.trim();
  const m = /^(?:https?|ssh):\/\/(?:[^\/@]+@)?([^\/:@]+)\/([^\/]+)\/([^\/]+?)(?:\.git)?\/?$/i.exec(raw)
    || /^(?:[^\/@:]+@)?([^\/:@]+):([^\/]+)\/([^\/]+?)(?:\.git)?\/?$/.exec(raw);
  const name = /^[A-Za-z0-9_.-]+$/;
  if (!m) { process.exitCode = 1; return; }
  const host = m[1].toLowerCase(), owner = m[2], repo = m[3];
  if (!/^[A-Za-z0-9.-]+$/.test(host) || !name.test(owner) || !name.test(repo) || owner === "." || owner === ".." || repo === "." || repo === "..") { process.exitCode = 1; return; }
  process.stdout.write(`${host}\t${owner}\t${repo}`);
});
'

# Same relation rule as before; the third field is nameWithOwner, used for the PR owner query.
REPO_RELATION_JS='
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const repo = JSON.parse(input);
    const canonicalId = process.argv[1];
    if (!repo || typeof repo.id !== "string" || typeof repo.nameWithOwner !== "string" || typeof repo.isFork !== "boolean") throw new Error("incomplete repository response");
    let relation = "UNRELATED_REPOSITORY";
    if (repo.id === canonicalId) relation = "SAME_CANONICAL_REPOSITORY";
    else if (repo.isFork === true && repo.parent && repo.parent.id === canonicalId) relation = "VERIFIED_FORK_OF_CANONICAL";
    process.stdout.write(`${relation}\t${repo.id}\t${repo.nameWithOwner}`);
  } catch (_) {
    process.exitCode = 1;
  }
});
'

# Array of REST PR-list pages -> one record per PR number in the shape the PR parser reads.
# Exit 3 when a page holds 100 records: more may exist, so the state cannot be confirmed (fail-closed).
PR_SHAPE_JS='
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const pages = JSON.parse(input);
    if (!Array.isArray(pages)) throw new Error("PR pages are not an array");
    const seen = new Map();
    for (const records of pages) {
      if (!Array.isArray(records)) throw new Error("PR response is not an array");
      if (records.length >= 100) { process.exitCode = 3; return; }
      for (const r of records) {
        if (!r || typeof r.number !== "number") throw new Error("PR number missing");
        const state = r.merged_at ? "MERGED" : r.state === "closed" ? "CLOSED" : r.state === "open" ? "OPEN" : "UNKNOWN";
        seen.set(r.number, {
          state,
          isDraft: r.draft,
          headRefName: r.head ? r.head.ref : undefined,
          baseRefName: r.base ? r.base.ref : undefined,
          headRefOid: r.head ? r.head.sha : undefined,
          headRepository: r.head && r.head.repo ? { id: r.head.repo.node_id } : null,
        });
      }
    }
    process.stdout.write(JSON.stringify([...seen.values()]));
  } catch (_) {
    process.exitCode = 1;
  }
});
'

report_field() {
  printf '%s: %s\n' "$1" "$(safe_report_value "$2")"
}

append_executed() {
  if [ "$executed_evidence" = 'NOT_CHECKED' ]; then
    executed_evidence="$1"
  else
    executed_evidence="${executed_evidence}; $1"
  fi
}

# This is the sole status -> Blocking -> process-exit mapping.  Only a READY
# result may exit successfully; every recovery, conflict, or unverifiable
# result is intentionally non-zero.
result_policy() {
  case "$1" in
    READY_NEW_WORK|READY_RESUME) printf '%s\n' 'false 0' ;;
    RECOVERY_REQUIRED|BLOCKED_DIRTY_TREE|BLOCKED_BASE_MISMATCH|BLOCKED_DIVERGENCE|ALREADY_MERGED|CONFLICTED|NOT_VERIFIABLE) printf '%s\n' 'true 2' ;;
    *) printf '%s\n' 'true 2' ;;
  esac
}

report() {
  local result="$1" blocking="$2" next_step="$3" blocking_items="$4" exit_code="$5"
  printf '%s\n' '# Git Work Preflight Report'
  report_field 'Consumer' "${consumer:-NOT_PROVIDED}"
  report_field 'Issue Key' "${issue_key:-NOT_PROVIDED}"
  report_field 'Execution Policy' "${execution_policy:-NOT_PROVIDED}"
  report_field 'Repository' "${repository:-NOT_PROVIDED}"
  report_field 'Repository Verification' "$repository_verification"
  report_field 'Canonical Repository' "${canonical_repository:-NOT_PROVIDED}"
  report_field 'Canonical Repository Verification' "$canonical_repository_verification"
  report_field 'Push Remote' "${push_remote:-NOT_PROVIDED}"
  report_field 'Push Remote Verification' "$push_remote_verification"
  report_field 'Configured Fetch URL' "$(mask_remote_user "$configured_fetch_url")"
  report_field 'Configured Push URL' "$(mask_remote_user "$configured_push_url")"
  report_field 'Fetch Repository Relation' "$fetch_repository_relation"
  report_field 'Push Repository Relation' "$push_repository_relation"
  report_field 'Actual Feature Push Target' "$actual_feature_push_target"
  report_field 'Canonical Base Verification' "$remote_verification"
  report_field 'Push Remote Feature Verification' "$feature_remote_verification"
  report_field 'Current Branch' "$current_branch"
  report_field 'Current HEAD' "$current_head"
  report_field 'Expected Base Branch' "${expected_base_branch:-NOT_PROVIDED}"
  report_field 'Expected Base SHA' "${expected_base_sha:-NOT_PROVIDED}"
  report_field 'Cached Fetch-remote Base SHA' "$cached_remote_tracking_base_sha"
  report_field 'Authoritative Base SHA' "$actual_remote_base_sha"
  report_field 'Cached Fetch-remote Feature SHA' "$cached_remote_tracking_feature_sha"
  report_field 'Actual Push-remote Feature SHA' "$actual_remote_feature_sha"
  report_field 'Feature Integration Point' "$feature_integration_point"
  report_field 'Local Base SHA' "$local_base_sha"
  report_field 'Working Tree Status' "$working_tree_status"
  report_field 'Tracked Status' "$tracked_status"
  report_field 'Staged Status' "$staged_status"
  report_field 'Unmerged Status' "$unmerged_status"
  report_field 'Untracked Local State' "$untracked_local_state"
  report_field 'Ignored Local State' "$ignored_local_state"
  report_field 'Expected Branch Candidate' "${expected_branch_name:-NOT_PROVIDED}"
  report_field 'Local Branch Status' "$local_branch_status"
  report_field 'Remote Branch Status' "$remote_branch_status"
  report_field 'PR Status' "$pr_status"
  report_field 'Issue Association Status' "$issue_association_status"
  report_field 'Candidate Tip Evidence' "$candidate_tip_evidence"
  report_field 'Unique Feature Commits' "$unique_feature_commits"
  report_field 'Ancestry Status' "$ancestry_status"
  report_field 'Executed Evidence' "$executed_evidence"
  report_field 'Provided Evidence' "${provided_evidence:-NONE}"
  report_field 'Supplied Evidence' "${provided_evidence:-NONE}"
  report_field 'Unexecuted Checks' "$unexecuted_checks"
  report_field 'Mutation Safety' 'Read-only / Mutation 0'
  report_field 'Existing Work A-H' "$existing_work_state"
  report_field 'Preflight Result' "$result"
  report_field 'Blocking' "$blocking"
  report_field 'Blocking Items' "$blocking_items"
  report_field 'Allowed Next Step' "$next_step"
  report_field 'Mutation' '0'
  report_field 'Process Exit Code' "$exit_code"
  report_field 'Prohibited Actions' 'Branch Creation; Checkout; Reset; Restore; Stash; Clean; Merge; Rebase; Pull; Commit and Push; Draft PR; PR Edit; PR Merge; Release; Tag; Deploy; Migration; Secret change'
  report_field 'Unavailable Capabilities' 'Branch Creation; Checkout; Implementation; Verification Execution; Commit and Push; Draft PR; Jira Comment and Transition; Merge; Release; Tag; Deploy; Migration; Secret change'
}

finish() {
  local result="$1" next_step="$2" blocking_items="$3" blocking exit_code
  read -r blocking exit_code <<< "$(result_policy "$result")"
  report "$result" "$blocking" "$next_step" "$blocking_items" "$exit_code"
  exit "$exit_code"
}

hard_stop() {
  finish "$1" STOP "$2"
}

require_value() {
  [ "$#" -ge 2 ] && [ -n "$2" ] || { usage >&2; exit 2; }
}

# 증거 항목 판정. 콤마와 줄바꿈으로 나눈 항목이 marker와 완전히 같으면 참이다(고정 문자열, 정규식 아님).
# 외부 파이프(printf | tr | grep -q)를 쓰지 않는다. pipefail 아래에서 grep -q가 먼저 끝나면 tr이 SIGPIPE(141)로
# 죽고, 파이프라인 상태가 실패로 바뀌어 증거가 있는데도 "없음"으로 판정했다(RPL-472 CI 재현).
evidence_has_marker() {
  local marker="$1" item
  [ -n "$provided_evidence" ] || return 1
  while IFS= read -r item; do
    [ "$item" = "$marker" ] && return 0
  done <<< "${provided_evidence//,/$'\n'}"
  return 1
}

# 증거 문자열 어디든 fragment가 부분 문자열로 있으면 참이다(기존 grep -F -q 의미 그대로). 역시 파이프를 쓰지 않는다.
evidence_contains_fragment() {
  [ -n "$provided_evidence" ] || return 1
  [[ "$provided_evidence" == *"$1"* ]]
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repository)
      require_value "$@"
      [ -z "$repository" ] || hard_stop NOT_VERIFIABLE 'Multiple Repository values are not supported'
      repository="$2"
      shift 2
      ;;
    --canonical-repository)
      require_value "$@"
      [ -z "$canonical_repository" ] || hard_stop NOT_VERIFIABLE 'Canonical Repository was supplied more than once'
      canonical_repository="$2"
      shift 2
      ;;
    --push-remote)
      require_value "$@"
      [ -z "$push_remote" ] || hard_stop NOT_VERIFIABLE 'Push Remote was supplied more than once'
      push_remote="$2"
      shift 2
      ;;
    --expected-base-branch)
      require_value "$@"
      [ -z "$expected_base_branch" ] || hard_stop NOT_VERIFIABLE 'Expected Base Branch was supplied more than once'
      expected_base_branch="$2"
      shift 2
      ;;
    --expected-base-sha)
      require_value "$@"
      [ -z "$expected_base_sha" ] || hard_stop NOT_VERIFIABLE 'Expected Base SHA was supplied more than once'
      expected_base_sha="$2"
      shift 2
      ;;
    --expected-branch-name)
      require_value "$@"
      [ -z "$expected_branch_name" ] || hard_stop NOT_VERIFIABLE 'Expected Branch Candidate was supplied more than once'
      expected_branch_name="$2"
      shift 2
      ;;
    --issue-key)
      require_value "$@"
      [ -z "$issue_key" ] || hard_stop NOT_VERIFIABLE 'Issue Key was supplied more than once'
      issue_key="$2"
      shift 2
      ;;
    --execution-policy)
      require_value "$@"
      [ -z "$execution_policy" ] || hard_stop NOT_VERIFIABLE 'Execution Policy was supplied more than once'
      execution_policy="$2"
      shift 2
      ;;
    --consumer)
      require_value "$@"
      [ -z "$consumer" ] || hard_stop NOT_VERIFIABLE 'Consumer was supplied more than once'
      consumer="$2"
      shift 2
      ;;
    --provided-evidence)
      require_value "$@"
      [ -z "$provided_evidence" ] || hard_stop NOT_VERIFIABLE 'Provided Evidence was supplied more than once'
      provided_evidence="$2"
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
done

if [ -x "$HOME/.local/bin/harness-event" ]; then
  "$HOME/.local/bin/harness-event" emit skill-start \
    --skill git-work-preflight \
    --runtime "${HARNESS_RUNTIME:-codex}" \
    || true
fi

[ -n "$repository" ] || hard_stop NOT_VERIFIABLE 'Repository Required'
[ -n "$canonical_repository" ] || hard_stop NOT_VERIFIABLE 'Canonical Repository Required'
[ -n "$push_remote" ] || hard_stop NOT_VERIFIABLE 'Push Remote Required'
[ -n "$expected_base_branch" ] || hard_stop NOT_VERIFIABLE 'Base Branch Required'
[ -n "$execution_policy" ] || hard_stop NOT_VERIFIABLE 'Execution Policy Required'
[ -n "$consumer" ] || hard_stop NOT_VERIFIABLE 'Consumer Required'

case "$execution_policy" in
  suggest-only|patch-with-approval|auto-apply) ;;
  *) hard_stop NOT_VERIFIABLE 'Execution Policy is not supported' ;;
esac
case "$consumer" in
  work-start|jira-work|manual-review) ;;
  *) hard_stop NOT_VERIFIABLE 'Consumer is not supported' ;;
esac
if [ "$consumer" = 'jira-work' ] && [ -z "$issue_key" ]; then
  issue_association_status='MISSING_ISSUE_KEY'
  unexecuted_checks='Jira Issue-to-Branch association=NOT_EXECUTED (Issue Key not supplied); Git and GitHub checks=NOT_EXECUTED'
  hard_stop NOT_VERIFIABLE 'Issue Key is required for jira-work'
fi
git check-ref-format --branch "$expected_base_branch" >/dev/null 2>&1 || hard_stop NOT_VERIFIABLE 'Expected Base Branch is not a valid Git branch name'
[[ "$canonical_repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || hard_stop NOT_VERIFIABLE 'Canonical Repository is unsafe'
[[ "$push_remote" =~ ^[A-Za-z0-9._-]+$ ]] || hard_stop NOT_VERIFIABLE 'Push Remote is unsafe'
if [ -n "$expected_branch_name" ]; then
  git check-ref-format --branch "$expected_branch_name" >/dev/null 2>&1 || hard_stop NOT_VERIFIABLE 'Expected Branch Candidate is not a valid Git branch name'
fi
case "$repository" in -*) hard_stop NOT_VERIFIABLE 'Repository path is unsafe' ;; esac

repo_root="$(git -C "$repository" rev-parse --show-toplevel 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Repository cannot be verified'
repository="$repo_root"
append_executed 'Local Repository path=VERIFIED'
current_branch="$(git -C "$repository" rev-parse --abbrev-ref HEAD 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Current Branch cannot be verified'
current_head="$(git -C "$repository" rev-parse HEAD 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Current HEAD cannot be verified'
append_executed 'Current branch and HEAD=VERIFIED'

gh_api_get '' "repos/${canonical_repository}" || github_query_failed 'Canonical Repository cannot be queried'
canonical_repository_json="$(printf '%s' "$GH_API_BODY" | node -e "$REPO_SHAPE_JS")" || hard_stop NOT_VERIFIABLE 'Canonical Repository cannot be queried'
canonical_repository_meta="$(printf '%s' "$canonical_repository_json" | node -e '
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const repo = JSON.parse(input);
    if (!repo || typeof repo.id !== "string" || typeof repo.nameWithOwner !== "string" || typeof repo.url !== "string" || typeof repo.defaultBranchRef?.name !== "string") throw new Error("incomplete repository response");
    process.stdout.write(`${repo.id}\t${repo.nameWithOwner}\t${repo.defaultBranchRef.name}\t${repo.url}`);
  } catch (_) {
    process.exitCode = 1;
  }
});
')" || hard_stop NOT_VERIFIABLE 'Canonical Repository response is malformed'
IFS=$'\t' read -r canonical_repository_id resolved_canonical_repository canonical_default_branch canonical_repository_url <<< "$canonical_repository_meta"
if [ "$resolved_canonical_repository" != "$canonical_repository" ]; then
  canonical_repository_verification='MISMATCH'
  hard_stop CONFLICTED 'Canonical Repository identity does not match the supplied Repository'
fi
canonical_repository_verification='VERIFIED'
append_executed 'Canonical Repository identity=VERIFIED'

fetch_url_output="$(git -C "$repository" remote get-url --all "$push_remote" 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Configured Fetch URL cannot be resolved'
fetch_url_count="$(printf '%s\n' "$fetch_url_output" | sed '/^$/d' | wc -l | tr -d ' ')"
[ "$fetch_url_count" -eq 1 ] || hard_stop NOT_VERIFIABLE 'Configured Fetch URL must resolve to exactly one destination'
fetch_remote_url="$fetch_url_output"
remote_url_is_ambiguous "$fetch_remote_url" && hard_stop NOT_VERIFIABLE 'Configured Fetch URL has ambiguous credentials (value not shown)'
configured_fetch_url="$(sanitize_remote_url "$fetch_remote_url")"

push_url_output="$(git -C "$repository" remote get-url --push --all "$push_remote" 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Configured Push URL cannot be resolved'
push_url_count="$(printf '%s\n' "$push_url_output" | sed '/^$/d' | wc -l | tr -d ' ')"
if [ "$push_url_count" -ne 1 ]; then
  push_repository_relation='NOT_VERIFIABLE'
  hard_stop NOT_VERIFIABLE 'Configured Push URL must resolve to exactly one destination'
fi
push_remote_url="$push_url_output"
remote_url_is_ambiguous "$push_remote_url" && hard_stop NOT_VERIFIABLE 'Configured Push URL has ambiguous credentials (value not shown)'
configured_push_url="$(sanitize_remote_url "$push_remote_url")"

repository_relation() {
  local target="$1" target_parts host owner repo
  REL_META=''
  target_parts="$(printf '%s' "$target" | node -e "$REMOTE_TARGET_JS")" || return 1
  IFS=$'\t' read -r host owner repo <<< "$target_parts"
  gh_api_get "$host" "repos/${owner}/${repo}" || return 1
  REL_META="$(printf '%s' "$GH_API_BODY" | node -e "$REPO_SHAPE_JS" | node -e "$REPO_RELATION_JS" "$canonical_repository_id")" || return 1
}

if ! repository_relation "$(mask_remote_user "$configured_fetch_url")"; then
  github_query_failed 'Configured Fetch Repository relation cannot be verified'
fi
IFS=$'\t' read -r fetch_repository_relation fetch_repository_id _ <<< "$REL_META"
if [ "$fetch_repository_relation" = 'UNRELATED_REPOSITORY' ]; then
  repository_verification='UNRELATED_REPOSITORY'
  hard_stop CONFLICTED 'Configured Fetch Repository is unrelated to the Canonical Repository'
fi
repository_verification="$fetch_repository_relation"
append_executed "Local Repository identity=${repository_verification}"

if ! repository_relation "$(mask_remote_user "$configured_push_url")"; then
  github_query_failed 'Configured Push Repository relation cannot be verified'
fi
IFS=$'\t' read -r push_repository_relation push_repository_id push_repository_full_name <<< "$REL_META"
if [ "$push_repository_relation" = 'UNRELATED_REPOSITORY' ]; then
  repository_verification='UNRELATED_REPOSITORY'
  hard_stop CONFLICTED 'Configured Push Repository is unrelated to the Canonical Repository'
fi

push_remote_verification='VERIFIED'
append_executed 'Configured Fetch and Push destinations=VERIFIED'
if [ "$fetch_repository_id" = "$push_repository_id" ]; then
  fetch_push_same_repository='true'
else
  fetch_push_same_repository='false'
fi

if cached_remote_tracking_base_sha="$(git -C "$repository" rev-parse --verify "${push_remote}/${expected_base_branch}^{commit}" 2>/dev/null)"; then
  append_executed 'Cached Push Remote Base=QUERIED'
else
  cached_remote_tracking_base_sha='NOT_FOUND'
  append_executed 'Cached Push Remote Base=NOT_FOUND'
fi
base_gate_status='READY'
if actual_base_output="$(git -C "$repository" ls-remote --heads "$canonical_repository_url" "refs/heads/${expected_base_branch}" 2>/dev/null)"; then
  append_executed 'Authoritative Canonical Base=QUERIED'
  if [ -z "$actual_base_output" ] || [ "$(printf '%s\n' "$actual_base_output" | wc -l | tr -d ' ')" -ne 1 ]; then
    remote_verification='NOT_VERIFIABLE'
    base_gate_status='NOT_VERIFIABLE'
    base_gate_blocking_item='Authoritative Canonical Base must resolve to exactly one ref'
  else
    actual_remote_base_sha="${actual_base_output%%$'\t'*}"
    actual_base_ref="${actual_base_output#*$'\t'}"
    if ! [[ "$actual_remote_base_sha" =~ ^[0-9a-fA-F]{40,64}$ ]] || [ "$actual_base_ref" != "refs/heads/${expected_base_branch}" ]; then
      remote_verification='NOT_VERIFIABLE'
      base_gate_status='NOT_VERIFIABLE'
      base_gate_blocking_item='Authoritative Canonical Base response is malformed'
    else
      remote_verification='VERIFIED'
      remote_base_sha="$actual_remote_base_sha"
      if feature_integration_point="$(git -C "$repository" merge-base HEAD "$actual_remote_base_sha" 2>/dev/null)"; then
        local_base_sha="$feature_integration_point"
        append_executed 'Feature integration point=VERIFIED'
      else
        feature_integration_point='NOT_VERIFIABLE'
        local_base_sha='NOT_VERIFIABLE'
        ancestry_status='NOT_VERIFIABLE'
        base_gate_status='NOT_VERIFIABLE'
        base_gate_blocking_item='Current HEAD and Actual Remote Base have no verified merge base'
      fi
    fi
  fi
else
  remote_verification='NOT_VERIFIABLE'
  base_gate_status='NOT_VERIFIABLE'
  base_gate_blocking_item='Authoritative Canonical Base cannot be queried'
  append_executed 'Authoritative Canonical Base=NOT_VERIFIABLE'
fi

if [ "$base_gate_status" = 'READY' ] && [ -n "$expected_base_sha" ] && { [ "$expected_base_sha" != "$feature_integration_point" ] || [ "$expected_base_sha" != "$actual_remote_base_sha" ]; }; then
  ancestry_status='BASE_SHA_MISMATCH'
  base_gate_status='BLOCKED_BASE_MISMATCH'
  base_gate_blocking_item='Expected Base SHA does not match Feature Integration Point and Actual Remote Base'
  append_executed 'Expected Base SHA comparison=MISMATCH (active gate deferred until PR terminal probe)'
fi

if [ "$base_gate_status" = 'READY' ]; then
  if base_counts="$(git -C "$repository" rev-list --left-right --count "${feature_integration_point}...${actual_remote_base_sha}" 2>/dev/null)"; then
    read -r local_ahead remote_ahead <<< "$base_counts"
    if [ "$local_ahead" != 0 ] || [ "$remote_ahead" != 0 ]; then
      ancestry_status='BASE_MISMATCH'
      base_gate_status='BLOCKED_BASE_MISMATCH'
      base_gate_blocking_item='Feature Integration Point and Actual Remote Base are not aligned'
      append_executed 'Base ancestry=MISMATCH (active gate deferred until PR terminal probe)'
    else
      ancestry_status='BASE_ALIGNED'
      append_executed 'Base ancestry=ALIGNED'
    fi
  else
    ancestry_status='NOT_VERIFIABLE'
    base_gate_status='NOT_VERIFIABLE'
    base_gate_blocking_item='Base ancestry cannot be verified'
    append_executed 'Base ancestry=NOT_VERIFIABLE (active gate deferred until PR terminal probe)'
  fi
fi

# Inspect initialized submodules separately so their own config cannot hide changes.
tree_observation="$(node "$(dirname -- "${BASH_SOURCE[0]}")/lib/git-work-preflight-tree.mjs" "$repository" 2>/dev/null)" || tree_observation='UNAVAILABLE'
status_output=''
if [[ "$tree_observation" = *$'\n'* ]]; then
  status_output="${tree_observation#*$'\n'}"
fi
if [ "${tree_observation%%$'\n'*}" = 'VERIFIED' ]; then
  working_tree_gate_status='READY'
else
  working_tree_status='NOT_VERIFIABLE'
  working_tree_gate_status='NOT_VERIFIABLE'
  working_tree_gate_blocking_item='Working Tree cannot be verified'
fi
tracked_count=0
staged_count=0
unmerged_count=0
unknown_untracked_count=0
local_state_count=0
ignored_count=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  code="${line:0:2}"
  path="${line:3}"
  case "$code" in
    '??')
      case "$path" in
        .DS_Store|.oh-my-ai|.oh-my-ai/*) local_state_count=$((local_state_count + 1)) ;;
        *) unknown_untracked_count=$((unknown_untracked_count + 1)) ;;
      esac
      ;;
    '!!') ignored_count=$((ignored_count + 1)) ;;
    *U*|AA|DD) unmerged_count=$((unmerged_count + 1)) ;;
    *)
      [ "${code:0:1}" = ' ' ] || staged_count=$((staged_count + 1))
      [ "${code:1:1}" = ' ' ] || tracked_count=$((tracked_count + 1))
      ;;
  esac
done <<< "$status_output"

tracked_status="COUNT=${tracked_count}"
staged_status="COUNT=${staged_count}"
unmerged_status="COUNT=${unmerged_count}"
untracked_local_state="LOCAL_GENERATED=${local_state_count}; UNKNOWN=${unknown_untracked_count}"
ignored_local_state="COUNT=${ignored_count}"
if [ "$working_tree_gate_status" = 'READY' ]; then
  append_executed 'Working Tree=VERIFIED'
else
  append_executed 'Working Tree=NOT_VERIFIABLE'
fi
if [ "$unmerged_count" -gt 0 ]; then
  working_tree_status='UNMERGED_CONFLICT'
  working_tree_gate_status='BLOCKED_DIRTY_TREE'
  working_tree_gate_blocking_item='Unmerged conflict is present'
elif [ "$staged_count" -gt 0 ]; then
  working_tree_status='STAGED_DIRTY'
  working_tree_gate_status='BLOCKED_DIRTY_TREE'
  working_tree_gate_blocking_item='Staged modification is present'
elif [ "$tracked_count" -gt 0 ]; then
  working_tree_status='TRACKED_DIRTY'
  working_tree_gate_status='BLOCKED_DIRTY_TREE'
  working_tree_gate_blocking_item='Tracked modification is present'
elif [ "$unknown_untracked_count" -gt 0 ]; then
  working_tree_status='UNTRACKED_UNKNOWN'
  working_tree_gate_status='NOT_VERIFIABLE'
  working_tree_gate_blocking_item='Unknown untracked state requires Repository policy evidence'
fi
if [ "$working_tree_gate_status" = 'NOT_VERIFIABLE' ]; then
  working_tree_status='NOT_VERIFIABLE'
elif [ "$working_tree_gate_status" = 'BLOCKED_DIRTY_TREE' ]; then
  : # Preserve the specific dirty state selected above.
elif [ "$local_state_count" -gt 0 ]; then
  working_tree_status='UNTRACKED_LOCAL_STATE'
else
  working_tree_status='CLEAN'
fi

if [ -z "$expected_branch_name" ]; then
  hard_stop NOT_VERIFIABLE 'Expected Branch Candidate is not supplied; Branch and PR state were not queried'
fi
if ! evidence_has_marker 'repository-naming-rule-verified'; then
  hard_stop NOT_VERIFIABLE 'Repository naming rule evidence is not verified'
fi

local_branch_output="$(git -C "$repository" branch --list -- "$expected_branch_name" 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Local Branch cannot be queried'
actual_feature_push_target="$(mask_remote_user "$configured_push_url") refs/heads/${expected_branch_name}"
remote_branch_output="$(git -C "$repository" ls-remote --heads "$configured_push_url" "refs/heads/${expected_branch_name}" 2>/dev/null)" || {
  feature_remote_verification='NOT_VERIFIABLE'
  hard_stop NOT_VERIFIABLE 'Remote Branch cannot be queried'
}
append_executed 'Local and remote Branch presence=VERIFIED'
if [ -n "$local_branch_output" ]; then
  local_branch_status='PRESENT'
else
  local_branch_status='ABSENT'
fi
if [ -n "$remote_branch_output" ]; then
  remote_branch_status='PRESENT'
else
  remote_branch_status='ABSENT'
  actual_remote_feature_sha='NOT_FOUND'
fi

if [ "$local_branch_status" = 'PRESENT' ]; then
  local_branch_tip="$(git -C "$repository" rev-parse --verify "${expected_branch_name}^{commit}" 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Local candidate Branch tip cannot be verified'
fi
if [ "$remote_branch_status" = 'PRESENT' ]; then
  if [ "$(printf '%s\n' "$remote_branch_output" | wc -l | tr -d ' ')" -ne 1 ]; then
    feature_remote_verification='NOT_VERIFIABLE'
    hard_stop NOT_VERIFIABLE 'Actual Remote Issue Branch must resolve to exactly one ref'
  fi
  remote_branch_tip="${remote_branch_output%%$'\t'*}"
  remote_branch_ref="${remote_branch_output#*$'\t'}"
  if ! [[ "$remote_branch_tip" =~ ^[0-9a-fA-F]{40,64}$ ]] || [ "$remote_branch_ref" != "refs/heads/${expected_branch_name}" ]; then
    feature_remote_verification='NOT_VERIFIABLE'
    hard_stop NOT_VERIFIABLE 'Actual Remote Issue Branch response is malformed'
  fi
  actual_remote_feature_sha="$remote_branch_tip"
fi

# Jira evidence is a mandatory gate for jira-work with an Issue Key.  Do not
# let a Branch, PR, or ancestry conclusion bypass a missing association.
if [ "$consumer" = 'jira-work' ] && [ -n "$issue_key" ]; then
  association_marker="issue-association-verified:${issue_key}:${expected_branch_name}"
  if evidence_has_marker "$association_marker"; then
    issue_association_status='MATCHED'
    append_executed 'Supplied Jira Issue-to-Branch association=MATCHED_BY_CONSUMER'
  elif evidence_contains_fragment 'issue-association-verified:'; then
    issue_association_status='CONFLICTED'
    existing_work_state='H'
    hard_stop CONFLICTED 'Supplied Jira Issue association conflicts with the expected Branch'
  else
    issue_association_status='NOT_PROVIDED'
    hard_stop NOT_VERIFIABLE 'Jira Issue association evidence is not supplied'
  fi
fi

# RPL-685: a fork PR is listed under the canonical repository with head=<fork owner>:<branch>,
# so query both owners when the push owner differs, then de-duplicate by PR number.
[ -n "$push_repository_full_name" ] || hard_stop NOT_VERIFIABLE 'Configured Push Repository owner cannot be verified'
canonical_owner="${canonical_repository%%/*}"
push_owner="${push_repository_full_name%%/*}"
pr_owners=("$canonical_owner")
if [ "$push_owner" != "$canonical_owner" ]; then pr_owners+=("$push_owner"); fi
pr_bodies=()
for pr_owner in "${pr_owners[@]}"; do
  pr_head_query="$(printf '%s' "${pr_owner}:${expected_branch_name}" | node -e 'process.stdout.write(encodeURIComponent(require("node:fs").readFileSync(0, "utf8")))')" || hard_stop NOT_VERIFIABLE 'GitHub PR query cannot be encoded'
  if ! gh_api_get '' "repos/${canonical_repository}/pulls?state=all&per_page=100&head=${pr_head_query}"; then
    pr_status='NOT_VERIFIABLE'
    github_query_failed 'Canonical GitHub PR state cannot be queried'
  fi
  pr_bodies+=("$GH_API_BODY")
done
pr_pages_json="[$(IFS=,; printf '%s' "${pr_bodies[*]}")]"
if pr_json="$(printf '%s' "$pr_pages_json" | node -e "$PR_SHAPE_JS")"; then
  :
else
  pr_rc=$?
  pr_status='NOT_VERIFIABLE'
  if [ "$pr_rc" -eq 3 ]; then hard_stop NOT_VERIFIABLE 'GitHub PR query returned 100 or more records; a partial list cannot confirm the PR state'; fi
  hard_stop NOT_VERIFIABLE 'GitHub PR response is malformed or unsupported'
fi
append_executed 'GitHub PR metadata JSON=QUERIED (state, headRefName, baseRefName, headRefOid, headRepository)'
pr_metadata="$(printf '%s' "$pr_json" | node -e '
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const records = JSON.parse(input);
    if (!Array.isArray(records)) throw new Error("PR response is not an array");
    const emit = (status, head = "NOT_FOUND", base = "NOT_FOUND", oid = "NOT_FOUND") => process.stdout.write([status, head, base, oid].join("\t"));
    if (records.length === 0) return emit("NONE");
    if (records.length !== 1) return emit("MULTIPLE");
    const pr = records[0];
    if (!pr || typeof pr.state !== "string" || typeof pr.isDraft !== "boolean" || typeof pr.headRefName !== "string" || typeof pr.baseRefName !== "string" || typeof pr.headRefOid !== "string") throw new Error("PR record is incomplete");
    if (!pr.headRepository || typeof pr.headRepository.id !== "string" || !pr.headRepository.id) throw new Error("PR head repository identity unavailable");
    if (pr.headRepository.id !== process.argv[3]) return emit("HEAD_REPOSITORY_MISMATCH", pr.headRefName, pr.baseRefName, pr.headRefOid);
    if (!/^[0-9a-fA-F]{40,64}$/.test(pr.headRefOid)) throw new Error("PR headRefOid is malformed");
    if (pr.headRefName !== process.argv[1]) return emit("HEAD_MISMATCH", pr.headRefName, pr.baseRefName, pr.headRefOid);
    if (pr.state === "MERGED") {
      if (pr.baseRefName !== process.argv[2]) return emit("MERGED_BASE_MISMATCH", pr.headRefName, pr.baseRefName, pr.headRefOid);
      return emit("MERGED", pr.headRefName, pr.baseRefName, pr.headRefOid);
    }
    if (pr.state === "CLOSED") return emit("CLOSED_UNMERGED", pr.headRefName, pr.baseRefName, pr.headRefOid);
    if (pr.state === "OPEN" && pr.baseRefName !== process.argv[2]) return emit("OPEN_BASE_MISMATCH", pr.headRefName, pr.baseRefName, pr.headRefOid);
    if (pr.state === "OPEN") return emit(pr.isDraft ? "OPEN_DRAFT" : "OPEN_NON_DRAFT", pr.headRefName, pr.baseRefName, pr.headRefOid);
    throw new Error("PR state is unsupported");
  } catch (_) {
    process.exitCode = 1;
  }
});
' "$expected_branch_name" "$expected_base_branch" "$push_repository_id")" || { pr_status='NOT_VERIFIABLE'; hard_stop NOT_VERIFIABLE 'GitHub PR response is malformed or unsupported'; }
IFS=$'\t' read -r pr_status pr_head_ref pr_base_ref pr_head_sha <<< "$pr_metadata"

if [ "$pr_status" = 'MERGED' ]; then
  if [ "$local_branch_status" = 'PRESENT' ] && [ "$local_branch_tip" != "$pr_head_sha" ]; then
    pr_status='MERGED_TIP_MISMATCH'
  elif [ "$remote_branch_status" = 'PRESENT' ] && [ "$remote_branch_tip" != "$pr_head_sha" ]; then
    pr_status='MERGED_TIP_MISMATCH'
  else
    existing_work_state='G'
    ancestry_status='HEAD_MERGED'
    candidate_tip_evidence="MERGED_PR_HEAD SHA=${pr_head_sha}; LOCAL SHA=${local_branch_tip}; PUSH REMOTE SHA=${actual_remote_feature_sha}"
    append_executed 'Exact Canonical Merged PR terminal=VERIFIED (repository, association, head, base, and tip aligned)'
    finish ALREADY_MERGED JIRA_RECONCILIATION_ONLY 'Exact merged PR terminal state forbids a new implementation plan'
  fi
fi

# A merged PR with unverifiable branch/base identity or a post-merge feature
# tip is a conflict, never an implementation-ready or terminal success state.
if [ "$pr_status" = 'MERGED_TIP_MISMATCH' ]; then
  existing_work_state='H'
  hard_stop CONFLICTED 'Current Local or Push Remote Feature tip differs from the merged PR head'
fi
if [ "$pr_status" = 'HEAD_REPOSITORY_MISMATCH' ]; then
  existing_work_state='H'
  hard_stop CONFLICTED 'PR head repository does not match the configured Push Repository'
fi

if [ "$pr_status" = 'OPEN_BASE_MISMATCH' ]; then
  existing_work_state='H'
  hard_stop CONFLICTED 'Open PR base branch does not match the expected Canonical Base Branch'
fi

if [ "$pr_status" = 'MERGED_BASE_MISMATCH' ]; then
  existing_work_state='H'
  hard_stop CONFLICTED 'Merged PR base branch does not match the expected Canonical Base Branch'
fi

# Active-work gates run only after the Canonical PR terminal probe.  This keeps
# an exact merged lifecycle outcome ahead of the historical execution-start
# Base Snapshot and current working-tree readiness checks.
if [ "$base_gate_status" = 'BLOCKED_BASE_MISMATCH' ]; then
  hard_stop BLOCKED_BASE_MISMATCH "$base_gate_blocking_item"
fi
if [ "$base_gate_status" = 'NOT_VERIFIABLE' ]; then
  hard_stop NOT_VERIFIABLE "$base_gate_blocking_item"
fi
if [ "$working_tree_gate_status" = 'BLOCKED_DIRTY_TREE' ]; then
  hard_stop BLOCKED_DIRTY_TREE "$working_tree_gate_blocking_item"
fi
if [ "$working_tree_gate_status" = 'NOT_VERIFIABLE' ]; then
  hard_stop NOT_VERIFIABLE "$working_tree_gate_blocking_item"
fi

# PR metadata and the independently observed push ref can be read at different
# times.  A stale or moving Draft HEAD must never be advertised as resumable.
if [ "$pr_status" = 'OPEN_DRAFT' ] && [ "$remote_branch_status" = 'PRESENT' ] && [ "$remote_branch_tip" != "$pr_head_sha" ]; then
  pr_status='OPEN_HEAD_OID_MISMATCH'
  existing_work_state='H'
  hard_stop CONFLICTED 'Open Draft PR HEAD differs from the observed Push Remote Feature tip'
fi

if [ "$pr_status" = 'OPEN_DRAFT' ] && { [ "$local_branch_status" != 'PRESENT' ] || [ "$remote_branch_status" != 'PRESENT' ]; }; then
  existing_work_state='H'
  unique_feature_commits='0'
  hard_stop CONFLICTED 'Canonical Draft PR exists without an aligned Local and Push Remote Issue Branch'
fi

unexecuted_checks='NONE'
if cached_remote_branch_tip="$(git -C "$repository" rev-parse --verify "${push_remote}/${expected_branch_name}^{commit}" 2>/dev/null)"; then
  cached_remote_tracking_feature_sha="$cached_remote_branch_tip"
else
  cached_remote_branch_tip=''
  cached_remote_tracking_feature_sha='NOT_FOUND'
fi
append_executed 'Cached Fetch remote-tracking Feature=QUERIED'

if [ "$fetch_push_same_repository" = 'false' ]; then
  if [ "$remote_branch_status" = 'ABSENT' ]; then
    feature_remote_verification='VERIFIED_ABSENT'
  else
    feature_remote_verification='VERIFIED'
  fi
  append_executed 'Actual Push Feature ref=VERIFIED independently of Fetch remote-tracking cache'
elif [ "$remote_branch_status" = 'ABSENT' ] && [ -z "$cached_remote_branch_tip" ]; then
  feature_remote_verification='VERIFIED_ABSENT'
elif [ "$remote_branch_status" = 'ABSENT' ]; then
  feature_remote_verification='CACHED_REF_REMOTE_ABSENT'
  candidate_tip_evidence="LOCAL SHA=${local_branch_tip}; CACHED_REMOTE SHA=${cached_remote_tracking_feature_sha}; ACTUAL_REMOTE SHA=NOT_FOUND"
  unexecuted_checks='Feature relation and ancestry=NOT_EXECUTED (actual Remote Feature ref absent)'
  [ "$local_branch_status" = 'PRESENT' ] && existing_work_state='C'
  finish RECOVERY_REQUIRED RECOVERY_PLAN_ONLY 'Cached Remote-tracking Feature exists while Actual Remote Feature is absent'
elif [ -z "$cached_remote_branch_tip" ]; then
  feature_remote_verification='CACHED_REF_NOT_FOUND'
  candidate_tip_evidence="LOCAL SHA=${local_branch_tip}; CACHED_REMOTE SHA=NOT_FOUND; ACTUAL_REMOTE SHA=${actual_remote_feature_sha}"
  unexecuted_checks='Feature relation and ancestry=NOT_EXECUTED (cached Remote-tracking Feature ref absent)'
  [ "$local_branch_status" = 'ABSENT' ] && existing_work_state='D'
  finish RECOVERY_REQUIRED RECOVERY_PLAN_ONLY 'Actual Remote Feature exists without a cached Remote-tracking Feature'
elif [ "$cached_remote_branch_tip" != "$remote_branch_tip" ]; then
  feature_remote_verification='CACHED_ACTUAL_MISMATCH'
  candidate_tip_evidence="LOCAL SHA=${local_branch_tip}; CACHED_REMOTE SHA=${cached_remote_tracking_feature_sha}; ACTUAL_REMOTE SHA=${actual_remote_feature_sha}"
  append_executed 'Cached and actual Remote Feature comparison=MISMATCH'
  unexecuted_checks='Feature relation and ancestry=NOT_EXECUTED (cached and actual Remote Feature refs differ)'
  existing_work_state='B'
  finish RECOVERY_REQUIRED RECOVERY_PLAN_ONLY 'Cached Remote-tracking Feature differs from Actual Remote Feature'
else
  feature_remote_verification='VERIFIED'
  append_executed 'Cached and actual Remote Feature comparison=ALIGNED'
fi

if [ "$local_branch_status" = 'PRESENT' ] && [ "$remote_branch_status" = 'PRESENT' ]; then
  branch_counts="$(git -C "$repository" rev-list --left-right --count "${local_branch_tip}...${remote_branch_tip}" 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Issue Branch ancestry cannot be verified'
  read -r branch_local_ahead branch_remote_ahead <<< "$branch_counts"
  if [ "$branch_local_ahead" != 0 ] && [ "$branch_remote_ahead" != 0 ]; then
    local_branch_status='PRESENT_DIVERGED'
    remote_branch_status='PRESENT_DIVERGED'
    existing_work_state='F'
    ancestry_status='DIVERGED'
    hard_stop BLOCKED_DIVERGENCE 'Local and Remote Issue Branches diverge'
  elif [ "$branch_local_ahead" != 0 ]; then
    local_branch_status='PRESENT_LOCAL_AHEAD'
    remote_branch_status='PRESENT_LOCAL_AHEAD'
  elif [ "$branch_remote_ahead" != 0 ]; then
    local_branch_status='PRESENT_REMOTE_AHEAD'
    remote_branch_status='PRESENT_REMOTE_AHEAD'
  else
    local_branch_status='PRESENT_ALIGNED'
    remote_branch_status='PRESENT_ALIGNED'
  fi
  append_executed 'Issue Branch relation=VERIFIED'
fi

if [ "$local_branch_status" = 'PRESENT_LOCAL_AHEAD' ] || [ "$remote_branch_status" = 'PRESENT_LOCAL_AHEAD' ] || [ "$local_branch_status" = 'PRESENT_REMOTE_AHEAD' ] || [ "$remote_branch_status" = 'PRESENT_REMOTE_AHEAD' ]; then
  if [ "$pr_status" = 'OPEN_DRAFT' ]; then
    existing_work_state='E'
  else
    existing_work_state='B'
  fi
  finish RECOVERY_REQUIRED RECOVERY_PLAN_ONLY 'Local and Remote Issue Branches are not aligned'
fi
if [ "$local_branch_status" = 'PRESENT' ] && [ "$remote_branch_status" = 'ABSENT' ]; then
  unique_feature_commits="$(git -C "$repository" rev-list --count "${actual_remote_base_sha}..${local_branch_tip}" 2>/dev/null)" || hard_stop NOT_VERIFIABLE 'Local-only Feature commit count cannot be verified'
  [[ "$unique_feature_commits" =~ ^[0-9]+$ ]] || hard_stop NOT_VERIFIABLE 'Local-only Feature commit count is malformed'
  candidate_tip_evidence="LOCAL_ONLY SHA=${local_branch_tip}; AUTHORITATIVE_BASE SHA=${actual_remote_base_sha}; UNIQUE_COMMITS=${unique_feature_commits}"
  append_executed 'Candidate tip source=LOCAL_ONLY'
  append_executed 'Local-only unique Feature commits=VERIFIED'
  if [ "$consumer" = 'jira-work' ] \
    && [ "$issue_association_status" = 'MATCHED' ] \
    && [ "$current_branch" = "$expected_branch_name" ] \
    && [ "$current_head" = "$local_branch_tip" ] \
    && [ "$local_branch_tip" = "$actual_remote_base_sha" ] \
    && [ "$unique_feature_commits" = '0' ] \
    && [ "$pr_status" = 'NONE' ]; then
    local_branch_status='PRESENT_BASE_TIP'
    existing_work_state='A'
    case "$execution_policy" in
      suggest-only) next_step='PLAN_NEW_WORK_ONLY' ;;
      patch-with-approval) next_step='PLAN_WITH_SEPARATE_APPROVAL' ;;
      auto-apply) next_step='PLAN_ONLY_RUNTIME_UNAVAILABLE' ;;
    esac
    finish READY_NEW_WORK "$next_step" 'NONE'
  fi
  local_branch_status='PRESENT_UNPUBLISHED'
  existing_work_state='C'
  finish RECOVERY_REQUIRED RECOVERY_PLAN_ONLY 'Local-only Issue Branch requires recovery planning'
fi
if [ "$local_branch_status" = 'ABSENT' ] && [ "$remote_branch_status" = 'PRESENT' ]; then
  candidate_tip_evidence="REMOTE_ONLY SHA=${remote_branch_tip}"
  append_executed 'Candidate tip source=REMOTE_ONLY'
  existing_work_state='D'
  finish RECOVERY_REQUIRED RECOVERY_PLAN_ONLY 'Remote-only Issue Branch requires recovery planning'
fi

if [ "$pr_status" = 'MULTIPLE' ]; then
  existing_work_state='H'
  hard_stop CONFLICTED 'Multiple PRs reference the expected Branch'
fi
if [ "$pr_status" = 'HEAD_MISMATCH' ]; then
  existing_work_state='H'
  hard_stop CONFLICTED 'GitHub PR head does not match the expected Branch'
fi
if [ "$pr_status" = 'OPEN_NON_DRAFT' ] || [ "$pr_status" = 'CLOSED_UNMERGED' ]; then
  hard_stop CONFLICTED 'Existing non-Draft or closed PR requires human judgment'
fi

if [ "$local_branch_status" = 'PRESENT_ALIGNED' ] && [ "$remote_branch_status" = 'PRESENT_ALIGNED' ]; then
  candidate_tip="$local_branch_tip"
  candidate_tip_evidence="LOCAL_AND_REMOTE_ALIGNED SHA=${candidate_tip}"
  append_executed 'Candidate tip source=LOCAL_AND_REMOTE_ALIGNED'
  if git -C "$repository" merge-base --is-ancestor "$candidate_tip" "$actual_remote_base_sha" 2>/dev/null; then
    existing_work_state='G'
    ancestry_status='CANDIDATE_ANCESTOR_OF_ACTUAL_REMOTE_BASE'
    append_executed 'Candidate ancestry=ALREADY_MERGED'
    finish ALREADY_MERGED JIRA_RECONCILIATION_ONLY 'Aligned Candidate Branch tip is already included in Actual Remote Base'
  else
    merge_base_status=$?
    [ "$merge_base_status" -eq 1 ] || hard_stop NOT_VERIFIABLE 'Candidate Branch ancestry cannot be verified'
  fi
  append_executed 'Candidate ancestry=NOT_ANCESTOR'
  if [ "$pr_status" = 'OPEN_DRAFT' ]; then
    existing_work_state='E'
  else
    existing_work_state='B'
  fi
  finish READY_RESUME PLAN_RESUME_ONLY 'NONE'
fi

existing_work_state='A'
unique_feature_commits='0'
case "$execution_policy" in
  suggest-only) next_step='PLAN_NEW_WORK_ONLY' ;;
  patch-with-approval) next_step='PLAN_WITH_SEPARATE_APPROVAL' ;;
  auto-apply) next_step='PLAN_ONLY_RUNTIME_UNAVAILABLE' ;;
esac
finish READY_NEW_WORK "$next_step" 'NONE'
