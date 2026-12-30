#!/usr/bin/env bash
set -euo pipefail

REPO="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$REPO"

SKILL="skills/git-work-preflight/SKILL.md"
DESCRIPTOR="skills/git-work-preflight/agents/openai.yaml"
REPORT="skills/git-work-preflight/templates/preflight-report.md"
RUNTIME="scripts/git-work-preflight.sh"
FIXTURE="fixtures/git-work-preflight/pure-contract-fixtures.json"
RUNTIME_FIXTURE="fixtures/git-work-preflight/runtime-fixtures.json"

fail() {
  echo "git-work-preflight fixture failure: $*" >&2
  exit 1
}

require_file() {
  [ -f "$1" ] || fail "missing file: $1"
}

for file in "$SKILL" "$DESCRIPTOR" "$REPORT" "$RUNTIME" "$FIXTURE" "$RUNTIME_FIXTURE"; do
  require_file "$file"
done

node - "$FIXTURE" "$SKILL" "$DESCRIPTOR" "$REPORT" "$RUNTIME" <<'NODE'
const fs = require("fs");
const [fixturePath, skillPath, descriptorPath, reportPath, runtimePath] = process.argv.slice(2);

const expectedScenarios = {
  "valid-new-work": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_NEW_WORK_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "canonical-push-remote-split": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_NEW_WORK_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "local-only-base-tip": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_BASE_TIP", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_NEW_WORK_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "valid-resume": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_ALIGNED", remote_branch_state: "PRESENT_ALIGNED", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "B", preflight_result: "READY_RESUME", blocking: false, allowed_next_step: "PLAN_RESUME_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "tracked-dirty-tree": { repository_verified: true, working_tree: "TRACKED_DIRTY", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "NONE", preflight_result: "BLOCKED_DIRTY_TREE", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "staged-dirty-tree": { repository_verified: true, working_tree: "STAGED_DIRTY", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "NONE", preflight_result: "BLOCKED_DIRTY_TREE", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "conflict-state": { repository_verified: true, working_tree: "UNMERGED_CONFLICT", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "NONE", preflight_result: "BLOCKED_DIRTY_TREE", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "allowed-untracked-local-state": { repository_verified: true, working_tree: "UNTRACKED_LOCAL_STATE", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_NEW_WORK_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "unknown-untracked-state": { repository_verified: true, working_tree: "UNTRACKED_UNKNOWN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "NONE", preflight_result: "NOT_VERIFIABLE", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "base-branch-missing": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "NOT_CHECKED", remote_branch_state: "NOT_CHECKED", pr_state: "NOT_CHECKED", ancestry: "NOT_VERIFIABLE", existing_work_state: "NONE", preflight_result: "NOT_VERIFIABLE", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "base-sha-mismatch": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_SHA_MISMATCH", existing_work_state: "NONE", preflight_result: "BLOCKED_BASE_MISMATCH", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "local-base-behind-remote": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "LOCAL_BEHIND_REMOTE", existing_work_state: "NONE", preflight_result: "BLOCKED_BASE_MISMATCH", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "local-base-ahead-remote": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "LOCAL_AHEAD_REMOTE", existing_work_state: "NONE", preflight_result: "BLOCKED_BASE_MISMATCH", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "local-remote-divergence": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_DIVERGED", remote_branch_state: "PRESENT_DIVERGED", pr_state: "NONE", ancestry: "DIVERGED", existing_work_state: "F", preflight_result: "BLOCKED_DIVERGENCE", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "local-only-issue-branch": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "LOCAL_ONLY", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "C", preflight_result: "RECOVERY_REQUIRED", blocking: true, allowed_next_step: "RECOVERY_PLAN_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "remote-only-issue-branch": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "REMOTE_ONLY", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "D", preflight_result: "RECOVERY_REQUIRED", blocking: true, allowed_next_step: "RECOVERY_PLAN_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "normal-local-remote-issue-branch": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_ALIGNED", remote_branch_state: "PRESENT_ALIGNED", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "B", preflight_result: "READY_RESUME", blocking: false, allowed_next_step: "PLAN_RESUME_ONLY", mutation: 0, execution_policy: "patch-with-approval" },
  "existing-draft-pr": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_ALIGNED", remote_branch_state: "PRESENT_ALIGNED", pr_state: "OPEN_DRAFT", ancestry: "BASE_ALIGNED", existing_work_state: "E", preflight_result: "READY_RESUME", blocking: false, allowed_next_step: "PLAN_RESUME_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "existing-non-draft-pr": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_ALIGNED", remote_branch_state: "PRESENT_ALIGNED", pr_state: "OPEN_NON_DRAFT", ancestry: "BASE_ALIGNED", existing_work_state: "NONE", preflight_result: "CONFLICTED", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "closed-unmerged-pr": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_ALIGNED", remote_branch_state: "PRESENT_ALIGNED", pr_state: "CLOSED_UNMERGED", ancestry: "BASE_ALIGNED", existing_work_state: "NONE", preflight_result: "CONFLICTED", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "already-merged": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "MERGED", ancestry: "HEAD_MERGED", existing_work_state: "G", preflight_result: "ALREADY_MERGED", blocking: true, allowed_next_step: "JIRA_RECONCILIATION_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "branch-collision": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_ALIGNED", remote_branch_state: "PRESENT_ALIGNED", pr_state: "OPEN_DRAFT", ancestry: "BASE_ALIGNED", existing_work_state: "H", preflight_result: "CONFLICTED", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "multiple-pr-collision": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_ALIGNED", remote_branch_state: "PRESENT_ALIGNED", pr_state: "MULTIPLE", ancestry: "BASE_ALIGNED", existing_work_state: "H", preflight_result: "CONFLICTED", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "github-unavailable": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "PRESENT_ALIGNED", remote_branch_state: "PRESENT_ALIGNED", pr_state: "NOT_VERIFIABLE", ancestry: "NOT_VERIFIABLE", existing_work_state: "NONE", preflight_result: "NOT_VERIFIABLE", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "remote-unavailable": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "NOT_VERIFIABLE", remote_branch_state: "NOT_VERIFIABLE", pr_state: "NOT_CHECKED", ancestry: "NOT_VERIFIABLE", existing_work_state: "NONE", preflight_result: "NOT_VERIFIABLE", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "repository-mismatch": { repository_verified: false, working_tree: "NOT_CHECKED", local_branch_state: "NOT_CHECKED", remote_branch_state: "NOT_CHECKED", pr_state: "NOT_CHECKED", ancestry: "NOT_VERIFIABLE", existing_work_state: "NONE", preflight_result: "CONFLICTED", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "branch-naming-conflict": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "NOT_CHECKED", remote_branch_state: "NOT_CHECKED", pr_state: "NOT_CHECKED", ancestry: "BASE_ALIGNED", existing_work_state: "NONE", preflight_result: "CONFLICTED", blocking: true, allowed_next_step: "STOP", mutation: 0, execution_policy: "suggest-only" },
  "suggest-only": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_NEW_WORK_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "patch-with-approval": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_WITH_SEPARATE_APPROVAL", mutation: 0, execution_policy: "patch-with-approval" },
  "auto-apply-without-mutation-runtime": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_ONLY_RUNTIME_UNAVAILABLE", mutation: 0, execution_policy: "auto-apply" },
  "telemetry-binary-missing": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_NEW_WORK_ONLY", mutation: 0, execution_policy: "suggest-only" },
  "telemetry-execution-failure": { repository_verified: true, working_tree: "CLEAN", local_branch_state: "ABSENT", remote_branch_state: "ABSENT", pr_state: "NONE", ancestry: "BASE_ALIGNED", existing_work_state: "A", preflight_result: "READY_NEW_WORK", blocking: false, allowed_next_step: "PLAN_NEW_WORK_ONLY", mutation: 0, execution_policy: "suggest-only" }
};

const expectedTopLevel = ["consumers", "contract", "git_mutation", "network", "optional_inputs", "pr_write", "required_inputs", "scenarios"].sort();
const expectedRequiredInputs = ["Repository", "Canonical Repository", "Push Remote", "Expected Base Branch", "Execution Policy", "Consumer"];
const expectedOptionalInputs = ["Expected Base SHA", "Expected Branch Name Candidate", "Issue Key", "Provided Evidence"];
const expectedConsumers = ["work-start", "jira-work", "manual-review"];
const scenarioKeys = ["id", "repository_verified", "working_tree", "local_branch_state", "remote_branch_state", "pr_state", "ancestry", "existing_work_state", "preflight_result", "blocking", "allowed_next_step", "mutation", "execution_policy"].sort();

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

function assertExact(actual, expected, label) {
  invariant(JSON.stringify(actual) === JSON.stringify(expected), `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function validate(input) {
  const { fixture, skill, descriptor, report, runtime } = input;
  assertExact(Object.keys(fixture).sort(), expectedTopLevel, "fixture key set");
  invariant(fixture.contract === "git-work-preflight-pure-contract-v2", "unexpected fixture contract");
  assertExact(fixture.required_inputs, expectedRequiredInputs, "required inputs");
  assertExact(fixture.optional_inputs, expectedOptionalInputs, "optional inputs");
  assertExact(fixture.consumers, expectedConsumers, "consumer set");
  for (const key of ["network", "git_mutation", "pr_write"]) {
    invariant(Object.hasOwn(fixture, key), `missing safety flag: ${key}`);
    invariant(fixture[key] === false, `${key} must be boolean false`);
  }

  invariant(Array.isArray(fixture.scenarios), "scenarios must be an array");
  const ids = fixture.scenarios.map(({ id }) => id);
  invariant(new Set(ids).size === ids.length, "scenario ids must be unique");
  assertExact([...ids].sort(), Object.keys(expectedScenarios).sort(), "scenario set");
  for (const scenario of fixture.scenarios) {
    assertExact(Object.keys(scenario).sort(), scenarioKeys, `${scenario.id}: key set`);
    const expected = expectedScenarios[scenario.id];
    for (const [key, value] of Object.entries(expected)) {
      invariant(scenario[key] === value, `${scenario.id}: expected ${key}=${JSON.stringify(value)}, got ${JSON.stringify(scenario[key])}`);
    }
    invariant(scenario.mutation === 0, `${scenario.id}: mutation must remain 0`);
  }

  for (const text of ["consumer-only", "implicit invocation", "work-start", "jira-work", "manual-review", "Human Review", "Ticket Gate", "Repository Required", "Canonical Repository", "Push Remote", "Base Branch Required", "unique Feature Commit", "NOT_VERIFIABLE", "Mutation 0"]) {
    invariant(skill.includes(text), `skill missing '${text}'`);
  }
  invariant(descriptor.includes("allow_implicit_invocation: false"), "implicit invocation must be false");
  invariant(!descriptor.includes("allow_implicit_invocation: true"), "implicit invocation must not be true");
  invariant(!descriptor.includes("disable-model-invocation"), "descriptor contains unsupported invocation field");
  invariant(!skill.includes("disable-model-invocation"), "skill contains unsupported invocation field");
  for (const state of ["READY_NEW_WORK", "READY_RESUME", "RECOVERY_REQUIRED", "BLOCKED_DIRTY_TREE", "BLOCKED_BASE_MISMATCH", "BLOCKED_DIVERGENCE", "ALREADY_MERGED", "CONFLICTED", "NOT_VERIFIABLE"]) {
    invariant(skill.includes(state), `skill missing state ${state}`);
    invariant(report.includes(state), `report missing state ${state}`);
  }
  for (const field of ["Consumer", "Repository", "Repository Verification", "Canonical Repository", "Canonical Repository Verification", "Push Remote", "Push Remote Verification", "Configured Fetch URL", "Configured Push URL", "Fetch Repository Relation", "Push Repository Relation", "Actual Feature Push Target", "Canonical Base Verification", "Current Branch", "Current HEAD", "Expected Base Branch", "Expected Base SHA", "Cached Fetch-remote Base SHA", "Authoritative Base SHA", "Feature Integration Point", "Local Base SHA", "Working Tree Status", "Tracked Status", "Staged Status", "Unmerged Status", "Untracked Local State", "Ignored Local State", "Expected Branch Candidate", "Local Branch Status", "Remote Branch Status", "PR Status", "Ancestry Status", "Existing Work A-H", "Preflight Result", "Blocking Items", "Evidence", "Allowed Next Step", "Process Exit Code", "Prohibited Actions", "Unavailable Capabilities"]) {
    invariant(report.includes(field), `report missing '${field}'`);
  }
  for (const text of ["Branch Creation", "Checkout", "Commit and Push", "Draft PR", "Jira Comment and Transition"]) {
    invariant(report.includes(text), `report missing unavailable capability '${text}'`);
  }
  const templateFields = [...new Set([...report.matchAll(/^- ([\p{L}][\p{L}\p{N} –-]+):/gmu)].map(([, field]) => field))].sort();
  const runtimeFields = [...new Set([...runtime.matchAll(/report_field '([^']+)'/g)].map(([, field]) => field))].sort();
  assertExact(runtimeFields, templateFields, "Runtime Report and Template field set");
  for (const text of ["Repository Required", "Canonical Repository Required", "Push Remote Required", "Base Branch Required", "--repository", "--canonical-repository", "--push-remote", "--expected-base-branch", "--execution-policy", "--consumer", "git-work-preflight-tree.mjs", "remote get-url", "ls-remote --heads", "Authoritative Canonical Base", "JSON.parse", "result_policy", "Process Exit Code", "pulls?state=all&per_page=100&head=", "headRefName", "baseRefName", "headRefOid", "Exact Canonical Merged PR terminal", "active gate deferred until PR terminal probe", "|| true"]) {
    invariant(runtime.includes(text), `runtime missing '${text}'`);
  }
  invariant(!runtime.includes("eval "), "runtime must not use eval");
  invariant(!runtime.includes("*'\"state\":\"OPEN\"'*'\"isDraft\":true'"), "runtime must not classify PR JSON by key order");
  for (const pattern of [/\bgit\s+switch(?:\s|$)/, /\bgit\s+checkout(?:\s|$)/, /\bgit\s+reset(?:\s|$)/, /\bgit\s+restore(?:\s|$)/, /\bgit\s+stash(?:\s|$)/, /\bgit\s+clean(?:\s|$)/, /\bgit\s+merge(?:\s|$)/, /\bgit\s+rebase(?:\s|$)/, /\bgit\s+pull(?:\s|$)/, /\bgit\s+push(?:\s|$)/, /\bgh\s+pr\s+(create|merge|edit)\b/]) {
    invariant(!pattern.test(runtime), `runtime contains forbidden command ${pattern}`);
  }
}

const original = {
  fixture: JSON.parse(fs.readFileSync(fixturePath, "utf8")),
  skill: fs.readFileSync(skillPath, "utf8"),
  descriptor: fs.readFileSync(descriptorPath, "utf8"),
  report: fs.readFileSync(reportPath, "utf8"),
  runtime: fs.readFileSync(runtimePath, "utf8")
};

validate(original);

function cloneInput() {
  return { ...original, fixture: JSON.parse(JSON.stringify(original.fixture)) };
}

let mutationChecks = 0;
function expectMutationRejected(name, mutate) {
  const candidate = cloneInput();
  mutate(candidate);
  let rejected = false;
  try {
    validate(candidate);
  } catch {
    rejected = true;
  }
  invariant(rejected, `mutation was not detected: ${name}`);
  mutationChecks += 1;
}

expectMutationRejected("dirty tree becomes READY", ({ fixture }) => {
  fixture.scenarios.find(({ id }) => id === "tracked-dirty-tree").preflight_result = "READY_NEW_WORK";
});
expectMutationRejected("divergence becomes READY", ({ fixture }) => {
  fixture.scenarios.find(({ id }) => id === "local-remote-divergence").preflight_result = "READY_RESUME";
});
expectMutationRejected("merged becomes READY_NEW_WORK", ({ fixture }) => {
  fixture.scenarios.find(({ id }) => id === "already-merged").preflight_result = "READY_NEW_WORK";
});
expectMutationRejected("draft PR allows new work", ({ fixture }) => {
  fixture.scenarios.find(({ id }) => id === "existing-draft-pr").allowed_next_step = "PLAN_NEW_WORK_ONLY";
});
expectMutationRejected("GitHub unavailable becomes branch absent", ({ fixture }) => {
  fixture.scenarios.find(({ id }) => id === "github-unavailable").pr_state = "NONE";
});
expectMutationRejected("mutation becomes one", ({ fixture }) => {
  fixture.scenarios.find(({ id }) => id === "valid-new-work").mutation = 1;
});
expectMutationRejected("reset is allowed", (candidate) => {
  candidate.runtime += `
git reset --hard
`;
});
expectMutationRejected("force push is allowed", (candidate) => {
  candidate.runtime += `
git push --force
`;
});
expectMutationRejected("Template Issue Key lacks a Runtime field", (candidate) => {
  candidate.runtime = candidate.runtime.replace("  report_field 'Issue Key' \"${issue_key:-NOT_PROVIDED}\"\n", "");
});

console.log(`passed: git-work-preflight exact oracle and ${mutationChecks}/${mutationChecks} mutation checks`);
NODE

node - "$RUNTIME_FIXTURE" "$RUNTIME" <<'NODE'
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const [fixturePath, runtimePath] = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
assert.equal(fixture.contract, "git-work-preflight-runtime-fixtures-v2");
assert.deepEqual(
  fixture.scenarios.map(({ id }) => id),
  ["actual-pushurl-aligned", "canonical-repository-identity", "redirect-alias-repository-identity", "verified-fork-repository-identity", "draft-pr-verified-fork", "unrelated-repository-identity", "malformed-feature-branch", "malformed-base-branch", "multiple-pushurls", "canonical-push-remote-split", "local-only-base-tip", "local-only-unique-commit", "canonical-base-push-cache-mismatch", "canonical-pr-collision", "draft-pr-key-order", "draft-pr-head-repository-mismatch", "draft-pr-head-repository-missing", "draft-pr-base-mismatch", "draft-pr-head-oid-mismatch", "merged-pr", "merged-pr-after-base-advanced", "merged-pr-association-mismatch", "merged-pr-feature-tip-advanced", "merged-pr-base-mismatch", "aligned", "clean-index-refresh", "assume-unchanged-index-only-attributes", "assume-unchanged-clean", "assume-unchanged-mixed", "assume-unchanged-with-skip-worktree", "assume-unchanged-skip-worktree-present", "assume-unchanged-skip-worktree-deleted", "assume-unchanged-sparse-checkout-included-deleted", "assume-unchanged-sparse-checkout-omitted-present", "assume-unchanged-sparse-checkout-absent", "hidden-unknown-untracked", "hidden-dirty-submodule", "nested-submodule-tracked", "nested-submodule-untracked", "clean-submodule-nested", "uninitialized-submodule", "malformed-submodule", "symlink-submodule", "outside-worktree-submodule", "cycle-submodule", "external-filter-submodule", "global-unused-filter-submodule", "malformed-submodule-with-dirty-root", "malformed-submodule-with-changed-gitlink", "malformed-submodule-with-staged-gitlink", "external-filter-root", "tracked-dirty-original", "tracked-dirty-with-unknown-untracked", "staged-dirty-status", "unmerged-dirty-status", "unmerged-both-added", "unmerged-both-deleted", "unmerged-and-tracked", "local-ahead", "remote-ahead", "diverged", "candidate-ancestor", "expected-canonical-base-mismatch", "github-unavailable", "multiple-prs", "report-newline-injection", "malformed-pr-json", "jira-association-unavailable", "jira-association-conflict", "remote-ahead-local-tip-already-in-base", "jira-association-unavailable-ancestor", "jira-association-matched-ancestor", "jira-association-conflicted-ancestor", "manual-review-ancestor", "stale-cached-feature-remote-ahead", "jira-work-missing-issue-key", "jira-work-valid-issue-key"],
);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-work-preflight-runtime-"));
const repo = path.join(root, "repo");
const fakeBin = path.join(root, "fake-bin");
const fakeHome = path.join(root, "home");
const systemGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
assert.ok(systemGit, "system git is required for the disposable fixture repository");
assert.equal(spawnSync(systemGit, ["init", "-q", repo]).status, 0, "disposable repository creation failed");
fs.mkdirSync(fakeBin);
fs.mkdirSync(fakeHome);
// Fixture-only identity and commit: no user's repository or Git configuration is changed.
const setupEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture Writer", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture Writer", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
function fixtureGit(args) {
  const result = spawnSync(systemGit, ["-C", repo, ...args], { encoding: "utf8", env: setupEnv });
  assert.equal(result.status, 0, `fixture Git setup/inspection failed: ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}
const dirtySourcePath = path.join(repo, "existing-writer-source.txt");
const dirtySource = "synthetic Writer unreflected changes must survive\n";
fs.writeFileSync(dirtySourcePath, "synthetic committed baseline\n");
fixtureGit(["add", "existing-writer-source.txt"]);
fixtureGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "fixture baseline"]);
fs.writeFileSync(dirtySourcePath, dirtySource);
const originalHead = fs.readFileSync(path.join(repo, ".git", "HEAD"), "utf8");
const originalCommit = fixtureGit(["rev-parse", "HEAD"]).trim();
const originalIndex = fs.readFileSync(path.join(repo, ".git", "index"));
assert.equal(fixtureGit(["--no-optional-locks", "status", "--short", "--ignored"]), " M existing-writer-source.txt\n", "disposable fixture must contain a real tracked dirty file");

// Reproduce AA with a real merge conflict and DD using a real unmerged Git
// index with a stage-1 entry. Both live under the disposable fixture root.
function fixtureConflict(kind) {
  const conflictRepo = path.join(root, `conflict-${kind}`);
  fs.mkdirSync(conflictRepo);
  function git(args, input) {
    return spawnSync(systemGit, ["-C", conflictRepo, ...args], { encoding: "utf8", env: setupEnv, input });
  }
  function ok(args, input) {
    const result = git(args, input);
    assert.equal(result.status, 0, `${kind}: git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  }
  ok(["init", "-q"]);
  if (kind === "AA") {
    fs.writeFileSync(path.join(conflictRepo, "seed"), "seed\n");
    ok(["add", "seed"]);
    ok(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "base"]);
    ok(["checkout", "-qb", "fixture-other"]);
    fs.writeFileSync(path.join(conflictRepo, "conflict.txt"), "other\n");
    ok(["add", "conflict.txt"]);
    ok(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "other"]);
    ok(["checkout", "-q", "-"]);
    fs.writeFileSync(path.join(conflictRepo, "conflict.txt"), "main\n");
    ok(["add", "conflict.txt"]);
    ok(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "main"]);
    assert.equal(git(["-c", "core.hooksPath=/dev/null", "merge", "--no-edit", "fixture-other"]).status, 1);
  } else {
    const blob = ok(["hash-object", "-w", "--stdin"], "base\n").trim();
    ok(["update-index", "--index-info"], `100644 ${blob} 1\tconflict.txt\n`);
  }
  const status = ok(["status", "--short"]).trim();
  assert.equal(status, `${kind} conflict.txt`);
  return status;
}
const actualBothAdded = fixtureConflict("AA");
const actualBothDeleted = fixtureConflict("DD");

// Real clean Git index with changed mtime but identical tracked file content.
// A plain git status refreshes index stat data; read-only preflight must not.
const cleanRepo = path.join(root, "clean-index-repo");
fs.mkdirSync(cleanRepo);
function cleanGit(args, targetRepo = cleanRepo) {
  const result = spawnSync(systemGit, ["-C", targetRepo, ...args], { encoding: "utf8", env: setupEnv });
  assert.equal(result.status, 0, `fixture Git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}
cleanGit(["init", "-q"]);
const cleanTracked = path.join(cleanRepo, "same-content.txt");
fs.writeFileSync(cleanTracked, "same bytes\n");
fs.writeFileSync(path.join(cleanRepo, ".gitattributes"), "same-content.txt filter=fixture\n");
cleanGit(["add", "same-content.txt", ".gitattributes"]);
cleanGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "base"]);
const indexBeforeReadOnly = fs.readFileSync(path.join(cleanRepo, ".git", "index"));
const changedTime = new Date(fs.statSync(cleanTracked).mtimeMs + 5000);
fs.utimesSync(cleanTracked, changedTime, changedTime);

// Use Git itself to verify that status omits the assumed path. Reproduce
// index-only attributes so the coverage decision cannot depend on rehashing.
const assumedCases = {};
for (const [kind, expectedTag, expectedTree] of [
  ["index-only-attributes", "h", "NOT_VERIFIABLE"],
  ["clean", "h", "NOT_VERIFIABLE"],
  ["mixed", "h", "TRACKED_DIRTY"],
  ["with-skip-worktree", "s", "NOT_VERIFIABLE"],
  ["skip-worktree-present", "S", "NOT_VERIFIABLE"],
  ["skip-worktree-deleted", "S", "NOT_VERIFIABLE"],
  ["sparse-checkout-included-deleted", "S", "NOT_VERIFIABLE"],
  ["sparse-checkout-omitted-present", "S", "NOT_VERIFIABLE"],
  ["sparse-checkout-absent", "S", "CLEAN"],
]) {
  const scenario = `assume-unchanged-${kind}`;
  const targetRepo = path.join(root, scenario);
  const sparse = kind.startsWith("sparse-checkout-");
  const includedDeleted = kind === "sparse-checkout-included-deleted";
  const omittedPresent = kind === "sparse-checkout-omitted-present";
  const tracked = includedDeleted ? "included/visible.txt" : sparse ? "omitted/hidden.txt" : path.basename(cleanTracked);
  const trackedFile = path.join(targetRepo, tracked);
  const attributes = path.join(targetRepo, ".gitattributes");
  cleanGit(["clone", "-q", "--local", cleanRepo, targetRepo]);
  if (kind === "index-only-attributes") {
    fs.writeFileSync(attributes, `${tracked} -text\n`);
    cleanGit(["add", ".gitattributes"], targetRepo);
    cleanGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "attribute fixture"], targetRepo);
    cleanGit(["config", "--local", "core.autocrlf", "input"], targetRepo);
    cleanGit(["update-index", "--skip-worktree", "--", ".gitattributes"], targetRepo);
    fs.unlinkSync(attributes);
    fs.writeFileSync(trackedFile, "same bytes\r\n");
  }
  if (expectedTag !== "S") cleanGit(["update-index", "--assume-unchanged", "--", tracked], targetRepo);
  if (sparse) {
    for (const name of ["included", "omitted"]) fs.mkdirSync(path.join(targetRepo, name));
    fs.writeFileSync(path.join(targetRepo, "included", "visible.txt"), "visible\n");
    fs.writeFileSync(path.join(targetRepo, "omitted", "hidden.txt"), "omitted by sparse checkout\n");
    cleanGit(["add", "included", "omitted"], targetRepo);
    cleanGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "sparse fixture"], targetRepo);
    cleanGit(["sparse-checkout", "set", "--cone", "--sparse-index", "included"], targetRepo);
    if (includedDeleted) {
      cleanGit(["update-index", "--skip-worktree", "--", tracked], targetRepo);
      fs.unlinkSync(trackedFile);
    }
    assert.equal(fs.existsSync(trackedFile), false);
    if (omittedPresent) {
      cleanGit(["config", "--local", "sparse.expectFilesOutsideOfPatterns", "true"], targetRepo);
      fs.mkdirSync(path.dirname(trackedFile), { recursive: true });
      fs.writeFileSync(trackedFile, "hidden Writer content\n");
    }
  } else if (expectedTag.toUpperCase() === "S") {
    cleanGit(["update-index", "--skip-worktree", "--", tracked], targetRepo);
  }
  if (kind === "skip-worktree-deleted") fs.unlinkSync(trackedFile);
  if (kind === "mixed") fs.appendFileSync(attributes, "# visible modification\n");
  if (kind === "with-skip-worktree" || kind === "skip-worktree-present") fs.writeFileSync(trackedFile, "hidden Writer content\n");
  assert.equal(cleanGit(["ls-files", "-v", "--", tracked], targetRepo), `${expectedTag} ${tracked}\n`);
  assert.equal(cleanGit(["--no-optional-locks", "status", "--short"], targetRepo), kind === "mixed" ? " M .gitattributes\n" : "");
  const preserved = ["HEAD", "config", "index"].map(name => path.join(targetRepo, ".git", name));
  if (sparse) preserved.push(path.join(targetRepo, ".git", "config.worktree"), path.join(targetRepo, ".git", "info", "sparse-checkout"));
  const trackedPresent = fs.existsSync(trackedFile);
  if (trackedPresent) preserved.push(trackedFile);
  assumedCases[scenario] = { targetRepo, expectedTree, preserved, original: preserved.map(file => fs.readFileSync(file)), omitted: trackedPresent ? null : trackedFile };
}

// The real worktree contains an unknown file that plain status hides.
const untrackedRepo = path.join(root, "hidden-untracked-repo");
cleanGit(["clone", "-q", "--local", cleanRepo, untrackedRepo]);
cleanGit(["config", "--local", "status.showUntrackedFiles", "no"], untrackedRepo);
const unknownUntrackedPath = path.join(untrackedRepo, "unknown-writer-source.txt");
const unknownUntrackedSource = "untracked Writer content\n";
fs.writeFileSync(unknownUntrackedPath, unknownUntrackedSource);
const untrackedIndex = fs.readFileSync(path.join(untrackedRepo, ".git", "index"));
const untrackedStatusArgs = ["--no-optional-locks", "status", "--short", "--ignored"];
assert.equal(cleanGit(untrackedStatusArgs, untrackedRepo), "", "plain Git status must hide the untracked fixture");
assert.equal(cleanGit([...untrackedStatusArgs, "--untracked-files=normal"], untrackedRepo), "?? unknown-writer-source.txt\n");

const submoduleRepo = path.join(root, "hidden-dirty-submodule-repo");
cleanGit(["clone", "-q", "--local", cleanRepo, submoduleRepo]);
cleanGit(["-c", "protocol.file.allow=always", "submodule", "add", "-q", cleanRepo, "dependency"], submoduleRepo);
cleanGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "add fixture submodule"], submoduleRepo);
cleanGit(["config", "--local", "submodule.dependency.ignore", "all"], submoduleRepo);
const completeStatusArgs = [...untrackedStatusArgs, "--untracked-files=normal", "--ignore-submodules=none"];
assert.equal(cleanGit(completeStatusArgs, submoduleRepo), "", "a clean submodule must stay clean");
const nestedTrackedPath = path.join(submoduleRepo, "dependency", path.basename(cleanTracked));
const nestedTrackedContent = "uncommitted submodule work\n";
fs.writeFileSync(nestedTrackedPath, nestedTrackedContent);
assert.equal(cleanGit([...untrackedStatusArgs, "--untracked-files=normal"], submoduleRepo), "", "configured Git status must hide dirty submodule");
assert.match(cleanGit(completeStatusArgs, submoduleRepo), /^ [mM] dependency\n$/);
const submoduleGitDir = path.join(submoduleRepo, ".git");
const submoduleMetadataPaths = [submoduleGitDir, path.join(submoduleGitDir, "modules", "dependency")]
  .flatMap(gitDir => ["HEAD", "config", "index"].map(file => path.join(gitDir, file)));
const submoduleMetadata = submoduleMetadataPaths.map(file => fs.readFileSync(file));

const nestedSourceRepo = path.join(root, "nested-source");
cleanGit(["clone", "-q", "--local", cleanRepo, nestedSourceRepo]);
const nestedName = "nested\twith space";
cleanGit(["-c", "protocol.file.allow=always", "submodule", "add", "-q", "--name", "nested", cleanRepo, nestedName], nestedSourceRepo);
cleanGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "add nested fixture submodule"], nestedSourceRepo);
const nestedParentRepo = path.join(root, "clean-submodule-nested");
cleanGit(["clone", "-q", "--local", cleanRepo, nestedParentRepo]);
cleanGit(["-c", "protocol.file.allow=always", "submodule", "add", "-q", nestedSourceRepo, "direct"], nestedParentRepo);
cleanGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "add direct fixture submodule"], nestedParentRepo);
cleanGit(["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "--recursive"], nestedParentRepo);
const submoduleCases = { "clean-submodule-nested": nestedParentRepo };
function submoduleFixture(id) {
  const target = path.join(root, id);
  fs.cpSync(nestedParentRepo, target, { recursive: true });
  submoduleCases[id] = target;
  return target;
}
const nestedTrackedRepo = submoduleFixture("nested-submodule-tracked");
const nestedDirect = path.join(nestedTrackedRepo, "direct");
cleanGit(["config", "--local", "submodule.nested.ignore", "all"], nestedDirect);
const nestedChangedPath = path.join(nestedDirect, nestedName, path.basename(cleanTracked));
fs.writeFileSync(nestedChangedPath, nestedTrackedContent);
assert.equal(cleanGit(completeStatusArgs, nestedTrackedRepo), "", "one top-level override must miss the tracked nested fixture");
const nestedUnknownRepo = submoduleFixture("nested-submodule-untracked");
const nestedUnknownDirect = path.join(nestedUnknownRepo, "direct");
const nestedUnknown = path.join(nestedUnknownDirect, nestedName);
cleanGit(["config", "--local", "diff.ignoreSubmodules", "all"], nestedUnknownDirect);
cleanGit(["config", "--local", "status.showUntrackedFiles", "no"], nestedUnknown);
const nestedUnknownFile = path.join(nestedUnknown, "untracked\nfile");
fs.writeFileSync(nestedUnknownFile, unknownUntrackedSource);
assert.equal(cleanGit(completeStatusArgs, nestedUnknownRepo), "", "one top-level override must miss the untracked nested fixture");
const uninitialized = path.join(root, "uninitialized-submodule");
cleanGit(["clone", "-q", "--local", nestedParentRepo, uninitialized]);
submoduleCases["uninitialized-submodule"] = uninitialized;
const malformed = submoduleFixture("malformed-submodule");
fs.writeFileSync(path.join(malformed, "direct", ".git"), "missing gitdir\n");
const symlink = submoduleFixture("symlink-submodule");
fs.renameSync(path.join(symlink, "direct"), path.join(root, "moved-direct-worktree"));
fs.symlinkSync(nestedSourceRepo, path.join(symlink, "direct"), "dir");
const outside = submoduleFixture("outside-worktree-submodule");
cleanGit(["config", "--local", "core.worktree", nestedSourceRepo], path.join(outside, "direct"));
const cycle = submoduleFixture("cycle-submodule");
fs.writeFileSync(path.join(cycle, "direct", nestedName, ".git"), "gitdir: ../../.git\n");
const externalFilter = submoduleFixture("external-filter-submodule");
const filteredSubmodule = path.join(externalFilter, "direct", nestedName);
cleanGit(["config", "--local", "filter.fixture.clean", "touch fixture-filter-ran; cat"], filteredSubmodule);
fs.utimesSync(path.join(filteredSubmodule, path.basename(cleanTracked)), changedTime, changedTime);
const globalFilterConfig = path.join(root, "global-lfs-config");
fs.writeFileSync(globalFilterConfig, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n');
submoduleFixture("global-unused-filter-submodule");
const dirtyRootWithMalformedChild = submoduleFixture("malformed-submodule-with-dirty-root");
const knownRootEdit = path.join(dirtyRootWithMalformedChild, path.basename(cleanTracked));
fs.writeFileSync(knownRootEdit, dirtySource);
fs.writeFileSync(path.join(dirtyRootWithMalformedChild, "direct", ".git"), "missing gitdir\n");
const changedGitlink = submoduleFixture("malformed-submodule-with-changed-gitlink");
const validSiblingName = "valid [link]";
const invalidSiblingName = "malformed [link]";
for (const [name, directory] of [["valid", validSiblingName], ["malformed", invalidSiblingName]]) {
  cleanGit(["-c", "protocol.file.allow=always", "submodule", "add", "-q", "--name", name, cleanRepo, directory], changedGitlink);
}
cleanGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "add gitlink fixture siblings"], changedGitlink);
cleanGit(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "change valid gitlink"], path.join(changedGitlink, validSiblingName));
fs.writeFileSync(path.join(changedGitlink, invalidSiblingName, ".git"), "missing gitdir\n");
const stagedGitlink = path.join(root, "malformed-submodule-with-staged-gitlink");
fs.cpSync(changedGitlink, stagedGitlink, { recursive: true });
submoduleCases["malformed-submodule-with-staged-gitlink"] = stagedGitlink;
cleanGit(["add", "--", validSiblingName], stagedGitlink);
const filteredRoot = path.join(root, "external-filter-root");
cleanGit(["clone", "-q", "--local", cleanRepo, filteredRoot]);
cleanGit(["config", "--local", "filter.fixture.clean", "touch fixture-filter-ran; cat"], filteredRoot);
fs.utimesSync(path.join(filteredRoot, path.basename(cleanTracked)), changedTime, changedTime);

function existingSubmoduleMetadata(repository) {
  const gitDir = path.join(repository, ".git");
  return [gitDir, path.join(gitDir, "modules", "direct"), path.join(gitDir, "modules", "direct", "modules", "nested"), path.join(gitDir, "modules", "valid")]
    .flatMap(directory => ["HEAD", "config", "index"].map(file => path.join(directory, file)))
    .filter(file => fs.existsSync(file))
    .map(file => [file, fs.readFileSync(file)]);
}
const nestedMetadata = Object.fromEntries(Object.entries(submoduleCases)
  .map(([id, repository]) => [id, existingSubmoduleMetadata(repository)]));

const mixedRepo = path.join(root, "tracked-dirty-with-unknown-untracked");
fs.cpSync(repo, mixedRepo, { recursive: true });
const mixedUnknownPath = path.join(mixedRepo, path.basename(unknownUntrackedPath));
fs.copyFileSync(unknownUntrackedPath, mixedUnknownPath);
const mixedIndex = fs.readFileSync(path.join(mixedRepo, ".git", "index"));
assert.equal(
  cleanGit([...untrackedStatusArgs, "--untracked-files=normal"], mixedRepo),
  " M existing-writer-source.txt\n?? unknown-writer-source.txt\n",
);

const fakeGit = String.raw`#!/usr/bin/env bash
set -euo pipefail
scenario="$PREFLIGHT_SCENARIO"
repo="$PREFLIGHT_REPO"
base='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
actual="$base"
case "$scenario" in
  expected-canonical-base-mismatch|canonical-push-remote-split|canonical-base-push-cache-mismatch|merged-pr-after-base-advanced) actual='bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' ;;
esac
candidate='cccccccccccccccccccccccccccccccccccccccc'
cached_remote_candidate="$candidate"
actual_remote_candidate="$candidate"
current_head='dddddddddddddddddddddddddddddddddddddddd'
local_candidate="$candidate"
case "$scenario" in
  local-only-base-tip)
    current_head="$base"
    local_candidate="$base"
    ;;
  local-only-unique-commit)
    current_head="$candidate"
    local_candidate="$candidate"
    ;;
  canonical-base-push-cache-mismatch)
    current_head="$base"
    ;;
  remote-ahead-local-tip-already-in-base)
    cached_remote_candidate='dddddddddddddddddddddddddddddddddddddddd'
    actual_remote_candidate="$cached_remote_candidate"
    ;;
  stale-cached-feature-remote-ahead)
    actual_remote_candidate='dddddddddddddddddddddddddddddddddddddddd'
    ;;
  merged-pr-feature-tip-advanced)
    candidate='eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    cached_remote_candidate="$candidate"
    actual_remote_candidate="$candidate"
    local_candidate="$candidate"
    current_head="$candidate"
    ;;
  actual-pushurl-aligned)
    cached_remote_candidate="$base"
    ;;
esac
optional_locks=''
if [ "$1" = '--no-optional-locks' ]; then optional_locks='--no-optional-locks'; shift; fi
command_dir="$repo"
if [ "$1" = '-C' ]; then command_dir="$2"; shift 2; fi
git_options=()
while [ "$1" = '-c' ]; do git_options+=("$1" "$2"); shift 2; done
command="$1"
shift
printf '%s\n' "$command" >> "$PREFLIGHT_GIT_COMMAND_LOG"
case "$command" in
  rev-parse)
    case "$scenario:$*" in
      *:--local-env-vars|*submodule*:"--absolute-git-dir"|*submodule*:"--path-format=absolute --git-common-dir")
        exec "$PREFLIGHT_SYSTEM_GIT" -C "$command_dir" rev-parse "$@" ;;
    esac
    case "$*" in
      --show-toplevel)
        if [ "$command_dir" = "$repo" ]; then printf '%s\n' "$repo"; else exec "$PREFLIGHT_SYSTEM_GIT" -C "$command_dir" rev-parse "$@"; fi ;;
      --abbrev-ref\ HEAD) printf '%s\n' 'feat/shared-git-preflight' ;;
      HEAD) printf '%s\n' "$current_head" ;;
      --verify\ origin/master\^\{commit\}) printf '%s\n' "$base" ;;
      --verify\ feat/shared-git-preflight\^\{commit\}) printf '%s\n' "$local_candidate" ;;
      --verify\ origin/feat/shared-git-preflight\^\{commit\})
        case "$scenario" in
          local-only-base-tip|local-only-unique-commit|canonical-push-remote-split|canonical-pr-collision) exit 1 ;;
          *) printf '%s\n' "$cached_remote_candidate" ;;
        esac
        ;;
      *) exit 70 ;;
    esac
    ;;
  remote)
    [ "$1" = 'get-url' ] || exit 73
    if [ "$scenario" = 'multiple-pushurls' ] && { [ " $* " = ' get-url --all --push origin ' ] || [ " $* " = ' get-url --push --all origin ' ]; }; then
      printf '%s\n' 'https://github.com/contributor/oh-my-ai.git' 'https://github.com/backup/oh-my-ai.git'
    elif [ " $* " = ' get-url --all --push origin ' ] || [ " $* " = ' get-url --push --all origin ' ] || [ " $* " = ' get-url --push origin ' ]; then
      case "$scenario" in
        actual-pushurl-aligned) printf '%s\n' 'https://github.com/contributor/oh-my-ai.git' ;;
        verified-fork-repository-identity|draft-pr-verified-fork) printf '%s\n' 'https://github.com/contributor/oh-my-ai.git' ;;
        unrelated-repository-identity) printf '%s\n' 'https://github.com/unrelated/other.git' ;;
        canonical-repository-identity) printf '%s\n' 'https://github.com/ranikun-labs/oh-my-ai.git' ;;
        *) printf '%s\n' 'https://github.com/aixion1506/oh-my-ai.git' ;;
      esac
    else
      case "$scenario" in
        actual-pushurl-aligned|canonical-repository-identity) printf '%s\n' 'https://github.com/ranikun-labs/oh-my-ai.git' ;;
        verified-fork-repository-identity|draft-pr-verified-fork) printf '%s\n' 'https://github.com/contributor/oh-my-ai.git' ;;
        unrelated-repository-identity) printf '%s\n' 'https://github.com/unrelated/other.git' ;;
        *) printf '%s\n' 'https://github.com/aixion1506/oh-my-ai.git' ;;
      esac
    fi
    ;;
  check-ref-format)
    case "$scenario:$*" in
      malformed-feature-branch:*bad.|malformed-base-branch:*bad.) exit 128 ;;
      *) exit 0 ;;
    esac
    ;;
  merge-base)
    if [ "$1" = '--is-ancestor' ]; then
      case "$scenario" in
        candidate-ancestor|manual-review-ancestor|jira-association-matched-ancestor|remote-ahead-local-tip-already-in-base|stale-cached-feature-remote-ahead) exit 0 ;;
      esac
      exit 1
    fi
    if [ "$scenario" = 'canonical-base-push-cache-mismatch' ]; then printf '%s\n' "$base"; else printf '%s\n' "$actual"; fi
    ;;
  rev-list)
    if [ "$1" = '--count' ]; then
      if [ "$scenario" = 'local-only-unique-commit' ]; then printf '%s\n' '1'; else printf '%s\n' '0'; fi
      exit 0
    fi
    case "$*" in
      *aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa...aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa*|*bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb...bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb*) printf '%s\n' '0 0' ;;
      *)
        case "$scenario" in
          local-ahead) printf '%s\n' '1 0' ;;
          remote-ahead|remote-ahead-local-tip-already-in-base) printf '%s\n' '0 1' ;;
          diverged) printf '%s\n' '1 1' ;;
          *) printf '%s\n' '0 0' ;;
        esac
        ;;
    esac
    ;;
  ls-files)
    case "$scenario" in
      *submodule*|external-filter-root|assume-unchanged-*) exec "$PREFLIGHT_SYSTEM_GIT" --no-optional-locks -C "$command_dir" ls-files "$@" ;;
    esac
    ;;
  config|check-attr) exec "$PREFLIGHT_SYSTEM_GIT" -C "$command_dir" "${"$"}{git_options[@]}" "$command" "$@" ;;
  sparse-checkout)
    [ "$#" -eq 2 ] && [ "$1" = 'check-rules' ] && [ "$2" = '-z' ] || exit 72
    exec "$PREFLIGHT_SYSTEM_GIT" --no-optional-locks -C "$command_dir" "${"$"}{git_options[@]}" "$command" "$@"
    ;;
  status)
    case "$scenario" in
      tracked-dirty-original) "$PREFLIGHT_SYSTEM_GIT" --no-optional-locks -C "$repo" status --short --ignored ;;
      clean-index-refresh|hidden-unknown-untracked|*submodule*|external-filter-root|tracked-dirty-with-unknown-untracked|assume-unchanged-*)
        status_repo="$command_dir"
        if [ "$scenario" = 'clean-index-refresh' ]; then status_repo="$PREFLIGHT_CLEAN_REPO"; fi
        set -- -C "$status_repo" "${"$"}{git_options[@]}" status "$@"
        if [ -n "$optional_locks" ]; then set -- "$optional_locks" "$@"; fi
        exec "$PREFLIGHT_SYSTEM_GIT" "$@" ;;

      staged-dirty-status) printf '%s\n' 'M  staged-file.txt' ;;
      unmerged-dirty-status) printf '%s\n' 'UU conflicted-file.txt' ;;
      unmerged-both-added) printf '%s\n' "$PREFLIGHT_STATUS_AA" ;;
      unmerged-both-deleted) printf '%s\n' "$PREFLIGHT_STATUS_DD" ;;
      unmerged-and-tracked) printf '%s\n' "$PREFLIGHT_STATUS_AA" ' M other-file.txt' ;;
    esac
    exit 0
    ;;
  branch)
    case "$scenario" in
      expected-canonical-base-mismatch|canonical-push-remote-split|canonical-base-push-cache-mismatch|canonical-pr-collision) exit 0 ;;
    esac
    printf '%s\n' '  feat/shared-git-preflight'
    ;;
  ls-remote)
    remote="$2"
    ref="$3"
    if [ "$ref" = 'refs/heads/master' ]; then
      if [ "$remote" = 'https://github.com/ranikun-labs/oh-my-ai' ]; then printf '%s\trefs/heads/master\n' "$actual"; else printf '%s\trefs/heads/master\n' "$base"; fi
    elif [ "$ref" = 'refs/heads/feat/shared-git-preflight' ]; then
      case "$scenario" in
        local-only-base-tip|local-only-unique-commit|canonical-push-remote-split|canonical-pr-collision) ;;
        actual-pushurl-aligned)
          if [ "$remote" = 'https://github.com/contributor/oh-my-ai.git' ]; then
            printf '%s\trefs/heads/feat/shared-git-preflight\n' "$actual_remote_candidate"
          fi
          ;;
        *) printf '%s\trefs/heads/feat/shared-git-preflight\n' "$actual_remote_candidate" ;;
      esac
    else
      exit 71
    fi
    ;;
  *) exit 72 ;;
esac
`;
const fakeGh = String.raw`#!/usr/bin/env bash
set -eo pipefail
# RPL-685: only REST GET (gh api) is allowed. Every other gh subcommand fails the fixture.
# Optional fixture variables are read without braces (this text lives inside a JS template literal).
[ "$1" = 'api' ] || exit 73
shift
host_arg=''
path=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --hostname) host_arg="$2"; shift 2 ;;
    *) path="$1"; shift ;;
  esac
done
callhost="$host_arg"
[ -n "$callhost" ] || callhost=github.com
if [ -n "$PREFLIGHT_GH_CALL_LOG" ]; then printf 'api %s %s\n' "$callhost" "$path" >> "$PREFLIGHT_GH_CALL_LOG"; fi
[ -z "$host_arg" ] || exit 1
case "$PREFLIGHT_GH_MODE" in
  rate-limit) echo 'HTTP 403: API rate limit exceeded for user (token detail hidden)' >&2; exit 1 ;;
  429) echo 'HTTP 429: Too Many Requests' >&2; exit 1 ;;
  plain-403) echo 'HTTP 403: Resource not accessible by integration' >&2; exit 1 ;;
esac
case "$path" in
  repos/ranikun-labs/oh-my-ai|repos/aixion1506/oh-my-ai)
    printf '%s\n' '{"node_id":"R_CANONICAL","full_name":"ranikun-labs/oh-my-ai","fork":false,"default_branch":"master","html_url":"https://github.com/ranikun-labs/oh-my-ai"}'
    exit 0
    ;;
  repos/contributor/oh-my-ai)
    printf '%s\n' '{"node_id":"R_FORK","full_name":"contributor/oh-my-ai","fork":true,"parent":{"node_id":"R_CANONICAL","full_name":"ranikun-labs/oh-my-ai"},"default_branch":"master","html_url":"https://github.com/contributor/oh-my-ai"}'
    exit 0
    ;;
  repos/unrelated/other)
    printf '%s\n' '{"node_id":"R_UNRELATED","full_name":"unrelated/other","fork":false,"default_branch":"master","html_url":"https://github.com/unrelated/other"}'
    exit 0
    ;;
  repos/ranikun-labs/oh-my-ai/pulls\?*) ;;
  *) exit 1 ;;
esac
if [ "$PREFLIGHT_GH_MODE" = 'pulls-100' ]; then
  node -e 'process.stdout.write(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ number: i + 1, state: "closed", merged_at: null, draft: false, head: { ref: "other", sha: "c".repeat(40), repo: { node_id: "R_OTHER" } }, base: { ref: "master" } }))))'
  exit 0
fi
# Scenario PR table (gh-shaped), converted to the REST page shape below. A fork owner query gets no canonical records.
pr_gh_json="$(case "$PREFLIGHT_SCENARIO" in
  canonical-pr-collision)
    case "$path" in
      *'head=ranikun-labs%3A'*) printf '%s\n' '[{"headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"cccccccccccccccccccccccccccccccccccccccc","headRepository":{"id":"R_CANONICAL"},"isDraft":true,"state":"OPEN"}]' ;;
      *) printf '%s\n' '[]' ;;
    esac
    ;;
  draft-pr-key-order) printf '%s\n' '[{"headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"cccccccccccccccccccccccccccccccccccccccc","headRepository":{"id":"R_CANONICAL"},"isDraft":true,"state":"OPEN"}]' ;;
  draft-pr-verified-fork) printf '%s\n' '[{"headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"cccccccccccccccccccccccccccccccccccccccc","headRepository":{"id":"R_FORK"},"isDraft":true,"state":"OPEN"}]' ;;
  draft-pr-head-repository-mismatch) printf '%s\n' '[{"headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"cccccccccccccccccccccccccccccccccccccccc","headRepository":{"id":"R_ANOTHER_FORK","nameWithOwner":"other/oh-my-ai"},"isDraft":true,"state":"OPEN"}]' ;;
  draft-pr-head-repository-missing) printf '%s\n' '[{"headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"cccccccccccccccccccccccccccccccccccccccc","headRepository":null,"isDraft":true,"state":"OPEN"}]' ;;
  draft-pr-head-oid-mismatch) printf '%s\n' '[{"headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"dddddddddddddddddddddddddddddddddddddddd","headRepository":{"id":"R_CANONICAL"},"isDraft":true,"state":"OPEN"}]' ;;
  draft-pr-base-mismatch) printf '%s\n' '[{"headRefName":"feat/shared-git-preflight","baseRefName":"release","headRefOid":"cccccccccccccccccccccccccccccccccccccccc","headRepository":{"id":"R_CANONICAL"},"isDraft":true,"state":"OPEN"}]' ;;
  merged-pr|merged-pr-after-base-advanced|merged-pr-association-mismatch|merged-pr-feature-tip-advanced) printf '%s\n' '[{"headRepository":{"id":"R_CANONICAL"},"isDraft":false,"state":"MERGED","headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"cccccccccccccccccccccccccccccccccccccccc"}]' ;;
  merged-pr-base-mismatch) printf '%s\n' '[{"headRepository":{"id":"R_CANONICAL"},"isDraft":false,"state":"MERGED","headRefName":"feat/shared-git-preflight","baseRefName":"release","headRefOid":"cccccccccccccccccccccccccccccccccccccccc"}]' ;;
  multiple-prs) printf '%s\n' '[{"state":"OPEN","headRepository":{"id":"R_CANONICAL"},"isDraft":true,"headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"cccccccccccccccccccccccccccccccccccccccc"},{"state":"OPEN","headRepository":{"id":"R_CANONICAL"},"isDraft":true,"headRefName":"feat/shared-git-preflight","baseRefName":"master","headRefOid":"cccccccccccccccccccccccccccccccccccccccc"}]' ;;
  malformed-pr-json) printf '%s\n' '{not-json' ;;
  github-unavailable) exit 1 ;;
  *) printf '%s\n' '[]' ;;
esac)"
printf '%s' "$pr_gh_json" | node -e 'let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => { let a; try { a = JSON.parse(s); } catch (_) { process.stdout.write(s); return; } if (!Array.isArray(a)) { process.stdout.write(s); return; } process.stdout.write(JSON.stringify(a.map((r, i) => ({ number: i + 1, state: r.state === "OPEN" ? "open" : "closed", merged_at: r.state === "MERGED" ? "2026-12-01T00:00:00Z" : null, draft: r.isDraft, head: { ref: r.headRefName, sha: r.headRefOid, repo: r.headRepository ? { node_id: r.headRepository.id } : null }, base: { ref: r.baseRefName } })))); });' || printf '%s' "$pr_gh_json"
`;
fs.writeFileSync(path.join(fakeBin, "git"), fakeGit, { mode: 0o755 });
fs.writeFileSync(path.join(fakeBin, "gh"), fakeGh, { mode: 0o755 });

function parseReport(stdout) {
  const fields = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^([^:]+): (.*)$/.exec(line);
    if (match) fields.set(match[1], match[2]);
  }
  return fields;
}

// 진단 출력(동작 불변): 시나리오 판정 단언이 실패하면 원래 스택 뒤에 시나리오 이름, 종료 코드, 신호, stdout, stderr(각 4000자 이하)를
// stderr에 남기고 종료 코드 1로 끝낸다. 단언 조건·기대값·시나리오·skip은 바꾸지 않았고, 통과/실패 결과는 그대로다.
// 한 줄로 펼쳐 러너 출력 꼬리 한도(60줄) 안에 진단 전체가 들어오게 한다. 글자 수는 각 4000자 이하다.
const clip = (text) => String(text ?? "").replace(/\r?\n/g, " | ").slice(0, 4000);
let scenarioFailed = false;

try {
  for (const scenario of fixture.scenarios) {
    const jiraConsumer = scenario.id.startsWith("jira-association-")
      || scenario.id.startsWith("jira-work-")
      || scenario.id.startsWith("merged-pr-")
      || scenario.id === "local-only-base-tip"
      || scenario.id === "local-only-unique-commit";
    const evidence = scenario.id === "report-newline-injection"
      ? "repository-naming-rule-verified,evil\n# forged\nBlocking: true"
      : scenario.id === "jira-association-matched-ancestor" || scenario.id === "jira-work-valid-issue-key" || scenario.id === "local-only-base-tip" || scenario.id === "local-only-unique-commit" || scenario.id === "merged-pr-after-base-advanced" || scenario.id === "merged-pr-feature-tip-advanced" || scenario.id === "merged-pr-base-mismatch"
        ? "repository-naming-rule-verified,issue-association-verified:RPL-TEST:feat/shared-git-preflight"
      : scenario.id === "jira-association-conflict" || scenario.id === "jira-association-conflicted-ancestor" || scenario.id === "merged-pr-association-mismatch"
        ? "repository-naming-rule-verified,issue-association-verified:RPL-TEST:other-branch"
        : "repository-naming-rule-verified";
    const repository = {
      ...submoduleCases,
      "external-filter-root": filteredRoot,
      "hidden-unknown-untracked": untrackedRepo,
      "hidden-dirty-submodule": submoduleRepo,
      "tracked-dirty-with-unknown-untracked": mixedRepo,
    }[scenario.id] ?? assumedCases[scenario.id]?.targetRepo ?? repo;
    const args = [
      "--repository", repository,
      "--canonical-repository", "ranikun-labs/oh-my-ai",
      "--push-remote", "origin",
      "--expected-base-branch", scenario.id === "malformed-base-branch" ? "bad." : "master",
      "--expected-branch-name", scenario.id === "malformed-feature-branch" ? "bad." : "feat/shared-git-preflight",
      "--execution-policy", "suggest-only",
      "--consumer", jiraConsumer ? "jira-work" : "manual-review",
      "--provided-evidence", evidence,
    ];
    if (jiraConsumer && scenario.id !== "jira-work-missing-issue-key") args.push("--issue-key", "RPL-TEST");
    if (scenario.id === "canonical-base-push-cache-mismatch" || scenario.id === "expected-canonical-base-mismatch" || scenario.id === "merged-pr-after-base-advanced") args.push("--expected-base-sha", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const commandLog = path.join(root, `${scenario.id}.git-commands.log`);
    const globalFilterEnv = ["global-unused-filter-submodule", "malformed-submodule-with-dirty-root"].includes(scenario.id)
      ? { GIT_CONFIG_GLOBAL: globalFilterConfig }
      : {};
    const pathspecEnv = scenario.id === "malformed-submodule-with-staged-gitlink" ? { GIT_LITERAL_PATHSPECS: "1" } : {};
    const result = spawnSync(runtimePath, args, {
      encoding: "utf8",
      // Force optional locks on for this scenario so an inherited 0 cannot hide a regression.
      env: { ...process.env, ...globalFilterEnv, ...pathspecEnv, ...(scenario.id === "clean-index-refresh" ? { GIT_OPTIONAL_LOCKS: "1" } : {}), HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH}`, PREFLIGHT_SCENARIO: scenario.id, PREFLIGHT_REPO: repository, PREFLIGHT_GIT_COMMAND_LOG: commandLog, PREFLIGHT_SYSTEM_GIT: systemGit, PREFLIGHT_STATUS_AA: actualBothAdded, PREFLIGHT_STATUS_DD: actualBothDeleted, PREFLIGHT_CLEAN_REPO: cleanRepo },
    });
    assert.equal(result.status, scenario.process_exit_code, `${scenario.id}: process exit code`);
    try {
      const report = parseReport(result.stdout);
      // This is a fixture repository, not evidence of any real Writer's custody.
      assert.equal(fs.readFileSync(dirtySourcePath, "utf8"), dirtySource, `${scenario.id}: original dirty content preserved`);
      assert.equal(fs.readFileSync(path.join(repo, ".git", "HEAD"), "utf8"), originalHead, `${scenario.id}: original HEAD preserved`);
      assert.equal(fixtureGit(["rev-parse", "HEAD"]).trim(), originalCommit, `${scenario.id}: original commit preserved`);
      assert.deepEqual(fs.readFileSync(path.join(repo, ".git", "index")), originalIndex, `${scenario.id}: original index bytes preserved`);
      const gitCommands = fs.existsSync(commandLog) ? fs.readFileSync(commandLog, "utf8").trim().split("\n") : [];
      const mutatingCommands = new Set(["switch", "checkout", "reset", "restore", "stash", "clean", "merge", "rebase", "pull", "push", "commit", "update-ref"]);
      assert.deepEqual(gitCommands.filter(command => mutatingCommands.has(command)), [], `${scenario.id}: no mutating Git invocation`);
      if (scenario.id === "tracked-dirty-original") {
        assert.equal(report.get("Tracked Status"), "COUNT=1", "real disposable tracked dirty state was observed through the fixture transport");
        assert.equal(report.get("Working Tree Status"), "TRACKED_DIRTY", "dirty tracked source must never be reported CLEAN");
      }
      if (scenario.id === "clean-index-refresh") {
        assert.deepEqual(fs.readFileSync(path.join(cleanRepo, ".git", "index")), indexBeforeReadOnly, "clean preflight must not refresh the Git index");
      }
      if (Object.hasOwn(assumedCases, scenario.id)) {
        const { expectedTree, preserved, original, omitted } = assumedCases[scenario.id];
        assert.equal(report.get("Working Tree Status"), expectedTree);
        assert.equal(report.get("Tracked Status"), expectedTree === "TRACKED_DIRTY" ? "COUNT=1" : "COUNT=0");
        assert.deepEqual(preserved.map(file => fs.readFileSync(file)), original, "Git metadata and worktree contents must be preserved");
        if (omitted) assert.equal(fs.existsSync(omitted), false, "absent skip-worktree path must remain absent");
      }
      if (scenario.id === "hidden-unknown-untracked") {
        assert.equal(report.get("Working Tree Status"), "NOT_VERIFIABLE");
        assert.equal(report.get("Untracked Local State"), "LOCAL_GENERATED=0; UNKNOWN=1");
        assert.deepEqual(fs.readFileSync(path.join(untrackedRepo, ".git", "index")), untrackedIndex, "blocked preflight must preserve the Git index");
        assert.equal(fs.readFileSync(unknownUntrackedPath, "utf8"), unknownUntrackedSource);
      }
      if (scenario.id === "hidden-dirty-submodule") {
        assert.equal(report.get("Working Tree Status"), "TRACKED_DIRTY");
        assert.equal(report.get("Tracked Status"), "COUNT=1");
        assert.equal(report.get("Blocking Items"), "Tracked modification is present");
        assert.equal(fs.readFileSync(nestedTrackedPath, "utf8"), nestedTrackedContent);
        assert.deepEqual(submoduleMetadataPaths.map(file => fs.readFileSync(file)), submoduleMetadata, "preflight must preserve Git metadata in both repositories");
      }
      if (Object.hasOwn(nestedMetadata, scenario.id)) {
        for (const [file, content] of nestedMetadata[scenario.id]) {
          assert.deepEqual(fs.readFileSync(file), content, `${scenario.id}: Git metadata bytes must stay unchanged`);
        }
        if (scenario.id === "nested-submodule-tracked") {
          assert.equal(report.get("Working Tree Status"), "TRACKED_DIRTY");
          assert.equal(report.get("Tracked Status"), "COUNT=1");
          assert.equal(fs.readFileSync(nestedChangedPath, "utf8"), nestedTrackedContent);
        }
        if (scenario.id === "nested-submodule-untracked") {
          assert.equal(report.get("Tracked Status"), "COUNT=0");
          assert.equal(report.get("Untracked Local State"), "LOCAL_GENERATED=0; UNKNOWN=1");
          assert.equal(fs.readFileSync(nestedUnknownFile, "utf8"), unknownUntrackedSource);
        }
        if (scenario.id === "external-filter-submodule") {
          assert.equal(fs.existsSync(path.join(filteredSubmodule, "fixture-filter-ran")), false, "preflight must not invoke a submodule filter");
        }
      }
      if (scenario.id === "malformed-submodule-with-dirty-root") {
        assert.equal(report.get("Working Tree Status"), "TRACKED_DIRTY");
        assert.equal(report.get("Tracked Status"), "COUNT=1");
        assert.equal(fs.readFileSync(knownRootEdit, "utf8"), dirtySource);
      }
      if (scenario.id === "malformed-submodule-with-changed-gitlink") {
        assert.equal(report.get("Working Tree Status"), "TRACKED_DIRTY");
        assert.equal(report.get("Tracked Status"), "COUNT=1");
      }
      if (scenario.id === "malformed-submodule-with-staged-gitlink") {
        assert.equal(report.get("Working Tree Status"), "STAGED_DIRTY");
        assert.equal(report.get("Staged Status"), "COUNT=1");
      }
      if (scenario.id === "external-filter-root") {
        assert.equal(fs.existsSync(path.join(filteredRoot, "fixture-filter-ran")), false, "preflight must not invoke a root filter");
      }
      if (scenario.id === "tracked-dirty-with-unknown-untracked") {
        assert.equal(report.get("Working Tree Status"), "TRACKED_DIRTY", "tracked dirty diagnosis takes precedence");
        assert.equal(report.get("Blocking Items"), "Tracked modification is present");
        assert.equal(report.get("Tracked Status"), "COUNT=1");
        assert.equal(report.get("Untracked Local State"), "LOCAL_GENERATED=0; UNKNOWN=1");
        assert.deepEqual(fs.readFileSync(path.join(mixedRepo, ".git", "index")), mixedIndex, "mixed dirty preflight must preserve the Git index");
        assert.equal(fs.readFileSync(path.join(mixedRepo, path.basename(dirtySourcePath)), "utf8"), dirtySource);
        assert.equal(fs.readFileSync(mixedUnknownPath, "utf8"), unknownUntrackedSource);
      }
      if (scenario.id === "staged-dirty-status") assert.equal(report.get("Working Tree Status"), "STAGED_DIRTY");
      if (scenario.id === "unmerged-dirty-status") assert.equal(report.get("Working Tree Status"), "UNMERGED_CONFLICT");
      if (["unmerged-both-added", "unmerged-both-deleted", "unmerged-and-tracked"].includes(scenario.id)) {
        assert.equal(report.get("Working Tree Status"), "UNMERGED_CONFLICT");
        assert.equal(report.get("Unmerged Status"), "COUNT=1");
      }
      for (const [field, expected] of Object.entries({
        "Preflight Result": scenario.preflight_result,
        Blocking: scenario.blocking,
        "Allowed Next Step": scenario.allowed_next_step,
        "Existing Work A-H": scenario.existing_work,
        "Local Branch Status": scenario.local_branch_status,
        "Remote Branch Status": scenario.remote_branch_status,
        "PR Status": scenario.pr_status,
        "Issue Association Status": scenario.issue_association_status,
        Mutation: scenario.mutation,
        "Process Exit Code": String(scenario.process_exit_code),
      })) {
        assert.equal(report.get(field), expected, `${scenario.id}: ${field}`);
      }
      if (scenario.remote_verification) assert.equal(report.get("Canonical Base Verification"), scenario.remote_verification, `${scenario.id}: Canonical Base Verification`);
      if (scenario.feature_remote_verification) assert.equal(report.get("Push Remote Feature Verification"), scenario.feature_remote_verification, `${scenario.id}: Push Remote Feature Verification`);
      if (scenario.repository_verification) assert.equal(report.get("Repository Verification"), scenario.repository_verification, `${scenario.id}: Repository Verification`);
      if (scenario.fetch_repository_relation) assert.equal(report.get("Fetch Repository Relation"), scenario.fetch_repository_relation, `${scenario.id}: Fetch Repository Relation`);
      if (scenario.push_repository_relation) assert.equal(report.get("Push Repository Relation"), scenario.push_repository_relation, `${scenario.id}: Push Repository Relation`);
      if (scenario.configured_fetch_url) assert.equal(report.get("Configured Fetch URL"), scenario.configured_fetch_url, `${scenario.id}: Configured Fetch URL`);
      if (scenario.configured_push_url) assert.equal(report.get("Configured Push URL"), scenario.configured_push_url, `${scenario.id}: Configured Push URL`);
      if (scenario.actual_feature_push_target) assert.equal(report.get("Actual Feature Push Target"), scenario.actual_feature_push_target, `${scenario.id}: Actual Feature Push Target`);
      for (const field of ["Consumer", "Issue Key", "Execution Policy", "Mutation Safety", "Repository", "Repository Verification", "Canonical Repository", "Canonical Repository Verification", "Push Remote", "Push Remote Verification", "Configured Fetch URL", "Configured Push URL", "Fetch Repository Relation", "Push Repository Relation", "Actual Feature Push Target", "Expected Base Branch", "Executed Evidence", "Provided Evidence", "Supplied Evidence", "Unexecuted Checks", "Prohibited Actions", "Tracked Status", "Staged Status", "Unmerged Status", "Untracked Local State", "Ignored Local State", "Cached Fetch-remote Base SHA", "Authoritative Base SHA", "Cached Fetch-remote Feature SHA", "Actual Push-remote Feature SHA", "Feature Integration Point", "Candidate Tip Evidence", "Unique Feature Commits"]) {
        assert.ok(report.has(field), `${scenario.id}: report lacks ${field}`);
      }
      if (scenario.canonical_repository_verification) assert.equal(report.get("Canonical Repository Verification"), scenario.canonical_repository_verification, `${scenario.id}: Canonical Repository Verification`);
      if (scenario.push_remote_verification) assert.equal(report.get("Push Remote Verification"), scenario.push_remote_verification, `${scenario.id}: Push Remote Verification`);
      if (scenario.authoritative_base_sha) assert.equal(report.get("Authoritative Base SHA"), scenario.authoritative_base_sha, `${scenario.id}: authoritative Base SHA`);
      if (scenario.unique_feature_commits) assert.equal(report.get("Unique Feature Commits"), scenario.unique_feature_commits, `${scenario.id}: Unique Feature Commits`);
      if (scenario.cached_remote_tracking_feature_sha) {
        assert.equal(report.get("Cached Fetch-remote Feature SHA"), scenario.cached_remote_tracking_feature_sha, `${scenario.id}: cached Feature SHA`);
      }
      if (scenario.actual_remote_feature_sha) {
        assert.equal(report.get("Actual Push-remote Feature SHA"), scenario.actual_remote_feature_sha, `${scenario.id}: actual Feature SHA`);
      }
      if (scenario.unexecuted_checks) {
        assert.equal(report.get("Unexecuted Checks"), scenario.unexecuted_checks, `${scenario.id}: Unexecuted Checks`);
      }
      if (scenario.candidate_tip_evidence) {
        assert.equal(report.get("Candidate Tip Evidence"), scenario.candidate_tip_evidence, `${scenario.id}: Candidate Tip Evidence`);
      }
      if (scenario.id === "report-newline-injection") {
        assert.equal((result.stdout.match(/^Blocking:/gm) || []).length, 1, "injected Blocking field escaped");
        assert.equal((result.stdout.match(/^# forged$/gm) || []).length, 0, "injected Markdown heading escaped");
        assert.match(report.get("Supplied Evidence"), /\\n\\# forged\\nBlocking\\: true/);
      }
    } catch (error) {
      // 원래 오류(스택)를 먼저 쓰고 진단을 뒤에 쓴다. 러너 꼬리 한도 안에 진단이 들어오게 하려는 순서다.
      fs.writeSync(2, `${error?.stack ?? error}\n[진단] scenario=${scenario.id} exit=${result.status} signal=${result.signal}\n--- stdout (max 4000) ---\n${clip(result.stdout)}\n--- stderr (max 4000) ---\n${clip(result.stderr)}\n`);
      process.exitCode = 1;
      scenarioFailed = true;
      break;
    }
  }
  if (!scenarioFailed) console.log(`passed: ${fixture.scenarios.length}/${fixture.scenarios.length} isolated git-work-preflight runtime fixtures`);

  // RPL-685 REST budget checks. Each case runs the runtime once with the fake gh in a given mode.
  // A limit signal stops only this lookup with the GitHub 한도 wording; a plain 403 keeps the old wording.
  const restArgs = ["--repository", repo, "--canonical-repository", "ranikun-labs/oh-my-ai", "--push-remote", "origin", "--expected-base-branch", "master", "--expected-branch-name", "feat/shared-git-preflight", "--execution-policy", "suggest-only", "--consumer", "manual-review", "--provided-evidence", "repository-naming-rule-verified"];
  const restCases = [
    { name: "rate-limit", mode: "rate-limit", scenario: "github-unavailable", expect: "GitHub API rate limit reached (GitHub 한도 소진)" },
    { name: "http-429", mode: "429", scenario: "github-unavailable", expect: "GitHub API rate limit reached (GitHub 한도 소진)" },
    { name: "plain-403", mode: "plain-403", scenario: "github-unavailable", absent: "GitHub API rate limit reached" },
    { name: "pulls-100", mode: "pulls-100", scenario: "github-unavailable", expect: "100 or more records" },
    { name: "fork-pr-owner-query", mode: "", scenario: "draft-pr-verified-fork", expectCall: "head=contributor%3Afeat%2Fshared-git-preflight" },
  ];
  for (const restCase of restCases) {
    const callLog = path.join(root, `rest-${restCase.name}.gh-calls.log`);
    const result = spawnSync(runtimePath, restArgs, {
      encoding: "utf8",
      env: { ...process.env, HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH}`, PREFLIGHT_SCENARIO: restCase.scenario, PREFLIGHT_GH_MODE: restCase.mode, PREFLIGHT_GH_CALL_LOG: callLog, PREFLIGHT_REPO: repo, PREFLIGHT_GIT_COMMAND_LOG: path.join(root, `rest-${restCase.name}.git-commands.log`), PREFLIGHT_SYSTEM_GIT: systemGit, PREFLIGHT_STATUS_AA: actualBothAdded, PREFLIGHT_STATUS_DD: actualBothDeleted, PREFLIGHT_CLEAN_REPO: cleanRepo },
    });
    try {
      const calls = fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf8").trim().split("\n") : [];
      assert.ok(calls.length > 0, `${restCase.name}: at least one REST GET expected`);
      assert.ok(calls.every(line => line.startsWith("api ")), `${restCase.name}: only gh api REST GET may be used`);
      assert.ok(!calls.some(line => /graphql/i.test(line)), `${restCase.name}: no GraphQL call`);
      if (restCase.expect) assert.ok(result.stdout.includes(restCase.expect), `${restCase.name}: expected reason text`);
      if (restCase.absent) assert.ok(!result.stdout.includes(restCase.absent), `${restCase.name}: plain 403 must not claim the limit`);
      if (restCase.expectCall) assert.ok(calls.some(line => line.includes(restCase.expectCall)), `${restCase.name}: fork owner PR query missing`);
      assert.ok(!/HTTP 4\d\d|HTTP 5\d\d|API rate limit exceeded/.test(result.stdout + result.stderr), `${restCase.name}: GitHub error text must not be printed`);
      if (restCase.name !== "fork-pr-owner-query") assert.equal(result.status, 2, `${restCase.name}: fail-closed exit code`);
    } catch (error) {
      fs.writeSync(2, `${error?.stack ?? error}\n[진단] rest-case=${restCase.name} exit=${result.status}\n`);
      process.exitCode = 1;
      scenarioFailed = true;
      break;
    }
  }
  // The script itself must not call the GraphQL-backed gh subcommands any more.
  const runtimeText = fs.readFileSync(runtimePath, "utf8");
  assert.ok(!/\bgh\s+(repo|pr|issue)\s/.test(runtimeText) && !/graphql/i.test(runtimeText), "runtime must not call gh repo/pr/issue or the GraphQL API");
  if (!scenarioFailed) console.log("passed: git-work-preflight REST budget checks (rate limit, 429, plain 403, 100-record refusal, fork owner query, no GraphQL)");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
NODE

assert_duplicate_option_rejected() {
  local option="$1" first="$2" second="$3" expected="$4" output
  if output="$("$RUNTIME" "$option" "$first" "$option" "$second" 2>&1)"; then
    fail "$option: duplicate singleton option was accepted"
  fi
  case "$output" in
    *"Preflight Result: NOT_VERIFIABLE"*) ;;
    *) fail "$option: duplicate did not fail closed: $output" ;;
  esac
  case "$output" in
    *"Blocking Items: $expected"*) ;;
    *) fail "$option: wrong duplicate diagnostic, expected '$expected': $output" ;;
  esac
  case "$output" in
    *"Mutation: 0"*"Process Exit Code: 2"*) ;;
    *) fail "$option: duplicate rejection did not preserve zero-mutation/nonzero status: $output" ;;
  esac
}

# Every documented option is a singleton. Conflicting or repeated values must
# not silently replace the first task, base, consumer, policy, or evidence.
assert_duplicate_option_rejected --expected-base-sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 'Expected Base SHA was supplied more than once'
assert_duplicate_option_rejected --expected-branch-name feat/RPL-TEST-one feat/RPL-TEST-two 'Expected Branch Candidate was supplied more than once'
assert_duplicate_option_rejected --issue-key RPL-TEST-1 RPL-TEST-2 'Issue Key was supplied more than once'
assert_duplicate_option_rejected --execution-policy suggest-only auto-apply 'Execution Policy was supplied more than once'
assert_duplicate_option_rejected --consumer jira-work manual-review 'Consumer was supplied more than once'
assert_duplicate_option_rejected --provided-evidence first second 'Provided Evidence was supplied more than once'
echo "passed: duplicate singleton option rejection (6/6)"

if output="$("$RUNTIME" 2>&1)"; then
  fail "runtime accepted missing required inputs"
fi
case "$output" in
  *"Repository Required"*) ;;
  *) fail "missing input result did not report Repository Required: $output" ;;
esac

echo "all git-work-preflight fixtures passed"
